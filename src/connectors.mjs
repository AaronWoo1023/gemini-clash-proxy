import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { Duplex } from 'node:stream';

function encodeSocksAddress(host, port) {
  const family = net.isIP(host);
  let addrBuf;
  if (family === 4) {
    addrBuf = Buffer.concat([Buffer.from([0x01]), Buffer.from(host.split('.').map(Number))]);
  } else if (family === 6) {
    // Expand IPv6 (including IPv4-mapped tail & optional zone id) to 16 bytes
    const addrOnly = host.split('%')[0];
    const halves = addrOnly.split('::');
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const expandTailV4 = (arr) => {
      if (arr.length > 0 && arr[arr.length - 1].includes('.')) {
        const octets = arr.pop().split('.').map(Number);
        arr.push(((octets[0] << 8) | octets[1]).toString(16));
        arr.push(((octets[2] << 8) | octets[3]).toString(16));
      }
    };
    if (right.length > 0) expandTailV4(right);
    else if (halves.length === 1) expandTailV4(left);

    const missing = Math.max(0, 8 - (left.length + right.length));
    const full = [...left, ...Array(missing).fill('0'), ...right];
    const bytes = Buffer.alloc(16);
    for (let i = 0; i < 8; i++) {
      bytes.writeUInt16BE(parseInt(full[i] || '0', 16), i * 2);
    }
    addrBuf = Buffer.concat([Buffer.from([0x04]), bytes]);
  } else {
    const hostBuf = Buffer.from(host, 'utf8');
    if (hostBuf.length > 255) throw new Error(`Hostname too long: ${host}`);
    addrBuf = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
  }
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port, 0);
  return Buffer.concat([addrBuf, portBuf]);
}

export function connectTcp(host, port, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy(new Error(`TCP connect timeout (${timeoutMs}ms) to ${host}:${port}`));
    }, timeoutMs);

    socket.once('connect', () => {
      clearTimeout(timer);
      socket.setNoDelay(true);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function connectTls(host, port, opts = {}, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host,
      port,
      servername: opts.servername || host,
      rejectUnauthorized: opts.rejectUnauthorized ?? true,
      ALPNProtocols: opts.alpn,
    });
    const timer = setTimeout(() => {
      socket.destroy(new Error(`TLS connect timeout (${timeoutMs}ms) to ${host}:${port}`));
    }, timeoutMs);

    socket.once('secureConnect', () => {
      clearTimeout(timer);
      socket.setNoDelay(true);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function connectHttpProxy(node, targetHost, targetPort, timeoutMs) {
  const socket = node.tls
    ? await connectTls(
        node.server,
        node.port,
        {
          servername: node.sni || node.server,
          rejectUnauthorized: !node['skip-cert-verify'],
        },
        timeoutMs
      )
    : await connectTcp(node.server, node.port, timeoutMs);

  const lines = [`CONNECT ${targetHost}:${targetPort} HTTP/1.1`, `Host: ${targetHost}:${targetPort}`];
  if (node.username || node.password) {
    const token = Buffer.from(`${node.username || ''}:${node.password || ''}`).toString('base64');
    lines.push(`Proxy-Authorization: Basic ${token}`);
  }
  lines.push('Proxy-Connection: Keep-Alive', '', '');

  return new Promise((resolve, reject) => {
    let headerBuf = Buffer.alloc(0);
    const timer = setTimeout(() => {
      cleanup();
      socket.destroy();
      reject(new Error(`HTTP proxy CONNECT timeout to ${node.server}:${node.port}`));
    }, timeoutMs);

    function cleanup() {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    }

    function onError(err) {
      cleanup();
      reject(err);
    }

    function onClose() {
      cleanup();
      reject(new Error('HTTP proxy closed before CONNECT completed'));
    }

    function onData(chunk) {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const idx = headerBuf.indexOf('\r\n\r\n');
      if (idx === -1) {
        if (headerBuf.length > 16384) {
          cleanup();
          socket.destroy();
          reject(new Error('HTTP proxy response header too large'));
        }
        return;
      }
      const head = headerBuf.subarray(0, idx).toString('latin1');
      const rest = headerBuf.subarray(idx + 4);
      const statusLine = head.split('\r\n')[0] || '';
      const match = /^HTTP\/\d\.\d\s+(\d+)/.exec(statusLine);
      const code = match ? Number(match[1]) : 0;
      cleanup();
      if (code !== 200) {
        socket.destroy();
        reject(new Error(`HTTP proxy CONNECT failed: ${statusLine}`));
        return;
      }
      if (rest.length > 0) socket.unshift(rest);
      resolve(socket);
    }

    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.write(lines.join('\r\n'));
  });
}

async function connectSocks5Proxy(node, targetHost, targetPort, timeoutMs) {
  const socket = await connectTcp(node.server, node.port, timeoutMs);

  function readExactly(n) {
    return new Promise((resolve, reject) => {
      let buf = Buffer.alloc(0);
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('SOCKS5 handshake timeout'));
      }, timeoutMs);

      function cleanup() {
        clearTimeout(timer);
        socket.removeListener('data', onData);
        socket.removeListener('error', onErr);
        socket.removeListener('close', onClose);
      }
      function onErr(err) {
        cleanup();
        reject(err);
      }
      function onClose() {
        cleanup();
        reject(new Error('SOCKS5 connection closed during handshake'));
      }
      function onData(chunk) {
        buf = Buffer.concat([buf, chunk]);
        if (buf.length >= n) {
          cleanup();
          const out = buf.subarray(0, n);
          const rest = buf.subarray(n);
          if (rest.length > 0) socket.unshift(rest);
          resolve(out);
        }
      }
      socket.on('data', onData);
      socket.once('error', onErr);
      socket.once('close', onClose);
    });
  }

  try {
    const hasAuth = Boolean(node.username || node.password);
    socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    const greet = await readExactly(2);
    if (greet[0] !== 0x05) throw new Error('Invalid SOCKS5 greeting');
    if (greet[1] === 0x02) {
      const u = Buffer.from(node.username || '', 'utf8');
      const p = Buffer.from(node.password || '', 'utf8');
      socket.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
      const authRes = await readExactly(2);
      if (authRes[1] !== 0x00) throw new Error('SOCKS5 authentication failed');
    } else if (greet[1] !== 0x00) {
      throw new Error(`SOCKS5 unsupported auth method: ${greet[1]}`);
    }

    const req = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00]),
      encodeSocksAddress(targetHost, targetPort),
    ]);
    socket.write(req);

    const head = await readExactly(4);
    if (head[0] !== 0x05 || head[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT failed with code ${head[1]}`);
    }
    const atyp = head[3];
    if (atyp === 0x01) await readExactly(6);
    else if (atyp === 0x04) await readExactly(18);
    else if (atyp === 0x03) {
      const lenBuf = await readExactly(1);
      await readExactly(lenBuf[0] + 2);
    }
    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

async function connectTrojanProxy(node, targetHost, targetPort, timeoutMs) {
  const socket = await connectTls(
    node.server,
    node.port,
    {
      servername: node.sni || node.server,
      rejectUnauthorized: !node['skip-cert-verify'],
    },
    timeoutMs
  );
  const hashHex = crypto.createHash('sha224').update(String(node.password || ''), 'utf8').digest('hex');
  const header = Buffer.concat([
    Buffer.from(hashHex + '\r\n', 'ascii'),
    Buffer.from([0x01]),
    encodeSocksAddress(targetHost, targetPort),
    Buffer.from('\r\n', 'ascii'),
  ]);
  socket.write(header);
  return socket;
}

// Shadowsocks AEAD helpers
const SS_CIPHERS = {
  'aes-128-gcm': { keyLen: 16, saltLen: 16, alg: 'aes-128-gcm' },
  'aes-256-gcm': { keyLen: 32, saltLen: 32, alg: 'aes-256-gcm' },
  'chacha20-ietf-poly1305': { keyLen: 32, saltLen: 32, alg: 'chacha20-poly1305' },
};

function evpBytesToKey(password, keyLen) {
  const passBuf = Buffer.from(password, 'utf8');
  const blocks = [];
  let prev = Buffer.alloc(0);
  let total = 0;
  while (total < keyLen) {
    prev = crypto.createHash('md5').update(Buffer.concat([prev, passBuf])).digest();
    blocks.push(prev);
    total += prev.length;
  }
  return Buffer.concat(blocks).subarray(0, keyLen);
}

function hkdfSha1(masterKey, salt, info, keyLen) {
  return Buffer.from(crypto.hkdfSync('sha1', masterKey, salt, Buffer.from(info, 'ascii'), keyLen));
}

function incNonce(nonce) {
  for (let i = 0; i < nonce.length; i++) {
    nonce[i] = (nonce[i] + 1) & 0xff;
    if (nonce[i] !== 0) break;
  }
}

class ShadowsocksAeadStream extends Duplex {
  constructor(socket, cipherSpec, masterKey, initialTargetBuf) {
    super();
    this.socket = socket;
    this.spec = cipherSpec;
    this.masterKey = masterKey;
    this.encSalt = crypto.randomBytes(cipherSpec.saltLen);
    this.encKey = hkdfSha1(masterKey, this.encSalt, 'ss-subkey', cipherSpec.keyLen);
    this.encNonce = Buffer.alloc(12, 0);
    this.sentSalt = false;

    this.decSalt = null;
    this.decKey = null;
    this.decNonce = Buffer.alloc(12, 0);
    this.recvBuf = Buffer.alloc(0);
    this.expectedLen = null;

    socket.on('data', (chunk) => this._onSocketData(chunk));
    socket.on('error', (err) => this.destroy(err));
    socket.on('end', () => this.push(null));
    socket.on('close', () => {
      if (!this.destroyed) this.destroy();
    });

    // Send salt + initial target address
    this.write(initialTargetBuf);
  }

  _sealChunk(plaintext) {
    const outParts = [];
    if (!this.sentSalt) {
      outParts.push(this.encSalt);
      this.sentSalt = true;
    }
    let offset = 0;
    while (offset < plaintext.length) {
      const slice = plaintext.subarray(offset, offset + 0x3fff);
      offset += slice.length;

      const lenBuf = Buffer.alloc(2);
      lenBuf.writeUInt16BE(slice.length, 0);
      const lenCipher = crypto.createCipheriv(this.spec.alg, this.encKey, this.encNonce);
      const encLen = Buffer.concat([lenCipher.update(lenBuf), lenCipher.final(), lenCipher.getAuthTag()]);
      incNonce(this.encNonce);

      const payCipher = crypto.createCipheriv(this.spec.alg, this.encKey, this.encNonce);
      const encPay = Buffer.concat([payCipher.update(slice), payCipher.final(), payCipher.getAuthTag()]);
      incNonce(this.encNonce);

      outParts.push(encLen, encPay);
    }
    return Buffer.concat(outParts);
  }

  _write(chunk, _encoding, callback) {
    try {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) {
        callback();
        return;
      }
      const sealed = this._sealChunk(buf);
      this.socket.write(sealed, callback);
    } catch (err) {
      callback(err);
    }
  }

  _final(callback) {
    this.socket.end(callback);
  }

  _read() {
    // Driven by socket 'data'
  }

  _destroy(err, callback) {
    this.socket.destroy(err || undefined);
    callback(err);
  }

  _onSocketData(chunk) {
    this.recvBuf = Buffer.concat([this.recvBuf, chunk]);
    try {
      if (!this.decKey) {
        if (this.recvBuf.length < this.spec.saltLen) return;
        this.decSalt = this.recvBuf.subarray(0, this.spec.saltLen);
        this.recvBuf = this.recvBuf.subarray(this.spec.saltLen);
        this.decKey = hkdfSha1(this.masterKey, this.decSalt, 'ss-subkey', this.spec.keyLen);
      }

      while (true) {
        if (this.expectedLen === null) {
          if (this.recvBuf.length < 18) break;
          const encLen = this.recvBuf.subarray(0, 2);
          const tag = this.recvBuf.subarray(2, 18);
          const decipher = crypto.createDecipheriv(this.spec.alg, this.decKey, this.decNonce);
          decipher.setAuthTag(tag);
          const lenBuf = Buffer.concat([decipher.update(encLen), decipher.final()]);
          incNonce(this.decNonce);
          this.expectedLen = lenBuf.readUInt16BE(0) & 0x3fff;
          this.recvBuf = this.recvBuf.subarray(18);
        }
        if (this.recvBuf.length < this.expectedLen + 16) break;
        const encPay = this.recvBuf.subarray(0, this.expectedLen);
        const tag = this.recvBuf.subarray(this.expectedLen, this.expectedLen + 16);
        const decipher = crypto.createDecipheriv(this.spec.alg, this.decKey, this.decNonce);
        decipher.setAuthTag(tag);
        const plain = Buffer.concat([decipher.update(encPay), decipher.final()]);
        incNonce(this.decNonce);
        this.recvBuf = this.recvBuf.subarray(this.expectedLen + 16);
        this.expectedLen = null;
        this.push(plain);
      }
    } catch (err) {
      this.destroy(err);
    }
  }
}

async function connectShadowsocksProxy(node, targetHost, targetPort, timeoutMs) {
  const cipherName = String(node.cipher || '').toLowerCase();
  const spec = SS_CIPHERS[cipherName];
  if (!spec) {
    throw new Error(`Unsupported Shadowsocks cipher: ${node.cipher}`);
  }
  const masterKey = evpBytesToKey(String(node.password || ''), spec.keyLen);
  const socket = await connectTcp(node.server, node.port, timeoutMs);
  const targetBuf = encodeSocksAddress(targetHost, targetPort);
  return new ShadowsocksAeadStream(socket, spec, masterKey, targetBuf);
}

export async function connectUpstream(node, targetHost, targetPort, timeoutMs = 8000) {
  if (!node) throw new Error('No proxy node selected');
  const type = String(node.type || '').toLowerCase();
  switch (type) {
    case 'http':
    case 'https':
      return connectHttpProxy(node, targetHost, targetPort, timeoutMs);
    case 'socks5':
    case 'socks':
      return connectSocks5Proxy(node, targetHost, targetPort, timeoutMs);
    case 'trojan':
      return connectTrojanProxy(node, targetHost, targetPort, timeoutMs);
    case 'ss':
      return connectShadowsocksProxy(node, targetHost, targetPort, timeoutMs);
    default:
      throw new Error(`Unsupported proxy node type: ${node.type}`);
  }
}
