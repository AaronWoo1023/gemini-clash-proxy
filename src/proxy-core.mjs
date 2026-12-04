import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns/promises';
import { ConfigStore, atomicWriteFile } from './config.mjs';
import { parseSubscription } from './yaml.mjs';
import { RuleEngine, normalizeHost } from './rules.mjs';
import { connectTcp, connectUpstream } from './connectors.mjs';

const APP_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return pkg.version || '1.0.0';
  } catch {
    return '1.0.0';
  }
})();

export class ProxyCore {
  constructor({ dataDir } = {}) {
    this.store = new ConfigStore(dataDir);
    this.nodes = [];
    this.subscriptionRules = [];
    this.ruleEngine = new RuleEngine({
      extraRules: this.store.panel.extraRules,
      excludeRules: this.store.panel.excludeRules,
    });
    this.rttCache = new Map(); // host -> { action, rttMs, expiresAt }
    this.decisionLogs = [];
    this.nodeStats = new Map(); // nodeName -> { latencyMs, bandwidthMbps, testedAt, error }
    this.inboundServer = null;
    this.inboundPort = 0;
    this.runtimeMeta = {};

    this._reloadSubscriptionFromDisk();
  }

  _reloadSubscriptionFromDisk() {
    const raw = this.store.readSubscriptionRaw();
    if (raw) {
      const { proxies, rules } = parseSubscription(raw);
      this.nodes = proxies;
      this.subscriptionRules = rules;
    } else {
      this.nodes = [];
      this.subscriptionRules = [];
    }
    this._rebuildRuleEngine();
    this._ensureSelectedNode();
  }

  _rebuildRuleEngine() {
    this.ruleEngine = new RuleEngine({
      extraRules: this.store.panel.extraRules || [],
      subscriptionRules: this.subscriptionRules || [],
      excludeRules: this.store.panel.excludeRules || [],
    });
  }

  _ensureSelectedNode() {
    if (this.nodes.length === 0) {
      this.store.state.selectedNode = null;
      return;
    }
    const found = this.nodes.find((n) => n.name === this.store.state.selectedNode);
    if (!found) {
      this.store.state.selectedNode = this.nodes[0].name;
      this.store.saveState();
    }
  }

  getSelectedNode() {
    if (!this.store.state.selectedNode) return this.nodes[0] || null;
    return this.nodes.find((n) => n.name === this.store.state.selectedNode) || this.nodes[0] || null;
  }

  setEnabled(enabled) {
    this.store.panel.enabled = Boolean(enabled);
    this.store.savePanel();
  }

  setMode(mode) {
    if (!['auto', 'on', 'off'].includes(mode)) {
      throw new Error(`Invalid mode: ${mode}`);
    }
    this.store.panel.mode = mode;
    this.store.savePanel();
  }

  selectNode(name) {
    const found = this.nodes.find((n) => n.name === name);
    if (!found) throw new Error(`Node not found: ${name}`);
    this.store.state.selectedNode = found.name;
    this.store.saveState();
    return found;
  }

  updateSettings(patch) {
    if (typeof patch.enabled === 'boolean') this.store.panel.enabled = patch.enabled;
    if (patch.mode && ['auto', 'on', 'off'].includes(patch.mode)) this.store.panel.mode = patch.mode;
    if (patch.auto && typeof patch.auto === 'object') {
      if (Number.isFinite(Number(patch.auto.directThresholdMs))) {
        this.store.panel.auto.directThresholdMs = Math.max(50, Number(patch.auto.directThresholdMs));
      }
      if (Number.isFinite(Number(patch.auto.cacheSeconds))) {
        this.store.panel.auto.cacheSeconds = Math.max(0, Number(patch.auto.cacheSeconds));
      }
    }
    if (Array.isArray(patch.extraRules)) {
      this.store.panel.extraRules = patch.extraRules.map(String);
    }
    if (Array.isArray(patch.excludeRules)) {
      this.store.panel.excludeRules = patch.excludeRules.map(String);
    }
    if (typeof patch.latencyTestUrl === 'string' && patch.latencyTestUrl.trim()) {
      this.store.panel.latencyTestUrl = patch.latencyTestUrl.trim();
    }
    if (patch.listenPort !== undefined) {
      const portNum = Number(patch.listenPort);
      if (!Number.isInteger(portNum) || portNum < 0 || portNum > 65535) {
        throw new Error('listenPort must be an integer between 0 and 65535');
      }
      this.store.panel.listenPort = portNum;
    }
    this.store.savePanel();
    this._rebuildRuleEngine();
    this.rttCache.clear();
  }

  _logDecision(entry) {
    this.decisionLogs.unshift({
      ts: new Date().toISOString(),
      ...entry,
    });
    if (this.decisionLogs.length > 200) {
      this.decisionLogs.length = 200;
    }
  }

  clearDecisions() {
    this.decisionLogs = [];
  }

  async _probeDirectRtt(host, port, timeoutMs) {
    const start = Date.now();
    try {
      const sock = await connectTcp(host, port, timeoutMs);
      const rttMs = Date.now() - start;
      sock.destroy();
      return { ok: true, rttMs };
    } catch {
      return { ok: false, rttMs: Date.now() - start };
    }
  }

  async decide(rawHost, port = 443, channel = 'inbound') {
    const host = normalizeHost(rawHost);
    if (!this.store.panel.enabled || this.store.panel.mode === 'off') {
      const res = { action: 'DIRECT', reason: 'disabled/off', rttMs: null };
      this._logDecision({ host, port, channel, ...res });
      return res;
    }

    let resolvedIp = null;
    if (host && !net.isIP(host)) {
      try {
        const lookup = await dns.lookup(host);
        resolvedIp = lookup.address;
      } catch {
        // Ignore DNS failure; rule engine / proxy will handle
      }
    }

    const ruleRes = this.ruleEngine.evaluate(host, resolvedIp);
    if (ruleRes.action) {
      const res = { action: ruleRes.action, reason: ruleRes.matched, rttMs: null };
      this._logDecision({ host, port, channel, ...res });
      return res;
    }

    if (this.store.panel.mode === 'on') {
      const res = { action: 'PROXY', reason: 'mode=on', rttMs: null };
      this._logDecision({ host, port, channel, ...res });
      return res;
    }

    // auto mode: check RTT cache
    const cached = this.rttCache.get(host);
    if (cached && cached.expiresAt > Date.now()) {
      const res = { action: cached.action, reason: 'auto:cache', rttMs: cached.rttMs };
      this._logDecision({ host, port, channel, ...res });
      return res;
    }

    const threshold = this.store.panel.auto?.directThresholdMs ?? 1500;
    const ttlMs = (this.store.panel.auto?.cacheSeconds ?? 600) * 1000;
    const probe = await this._probeDirectRtt(host, port, threshold);
    const action = probe.ok && probe.rttMs <= threshold ? 'DIRECT' : 'PROXY';
    const reason = probe.ok ? `auto:rtt(${probe.rttMs}ms<=${threshold}ms)` : 'auto:probe-failed';

    if (ttlMs > 0) {
      this.rttCache.set(host, {
        action,
        rttMs: probe.rttMs,
        expiresAt: Date.now() + ttlMs,
      });
    }

    const res = { action, reason, rttMs: probe.rttMs };
    this._logDecision({ host, port, channel, ...res });
    return res;
  }

  async openTunnel(targetHost, targetPort, channel = 'inbound') {
    const decision = await this.decide(targetHost, targetPort, channel);
    if (decision.action === 'REJECT') {
      throw new Error(`Connection rejected by rule (${decision.reason}) for ${targetHost}:${targetPort}`);
    }
    if (decision.action === 'PROXY') {
      const node = this.getSelectedNode();
      if (!node) {
        throw new Error('Proxy mode active but no proxy node is configured');
      }
      const socket = await connectUpstream(node, targetHost, targetPort, 10000);
      return { socket, decision, node: node.name };
    }
    const socket = await connectTcp(targetHost, targetPort, 10000);
    return { socket, decision, node: null };
  }

  async startInbound() {
    if (this.inboundServer) return this.inboundPort;
    const desiredPort = Number(this.store.panel.listenPort ?? 7897);

    const createInboundServer = () =>
      net.createServer((clientSocket) => {
        clientSocket.once('error', () => {});
        clientSocket.once('data', (firstChunk) => {
          if (firstChunk.length === 0) {
            clientSocket.destroy();
            return;
          }
          if (firstChunk[0] === 0x05) {
            this._handleSocks5Client(clientSocket, firstChunk);
          } else {
            this._handleHttpClient(clientSocket, firstChunk);
          }
        });
      });

    const tryListen = (port) =>
      new Promise((resolve, reject) => {
        const srv = createInboundServer();
        srv.once('error', (err) => {
          srv.close();
          reject(err);
        });
        srv.listen(port, '127.0.0.1', () => {
          this.inboundServer = srv;
          this.inboundPort = srv.address().port;
          this._writeRuntimeFile();
          resolve(this.inboundPort);
        });
      });

    try {
      return await tryListen(desiredPort);
    } catch (err) {
      if (desiredPort !== 0 && err?.code === 'EADDRINUSE') {
        return await tryListen(0);
      }
      throw err;
    }
  }

  _writeRuntimeFile(extra = {}) {
    if (extra && Object.keys(extra).length > 0) {
      this.runtimeMeta = { ...this.runtimeMeta, ...extra };
    }
    try {
      const runtimePath = path.join(this.store.dataDir, 'runtime.json');
      atomicWriteFile(
        runtimePath,
        JSON.stringify(
          { ...this.runtimeMeta, inboundPort: this.inboundPort, pid: process.pid, updatedAt: new Date().toISOString() },
          null,
          2
        ) + '\n'
      );
    } catch {
      // ignore runtime file write errors
    }
  }

  _removeRuntimeFile() {
    try {
      const runtimePath = path.join(this.store.dataDir, 'runtime.json');
      if (fs.existsSync(runtimePath)) fs.unlinkSync(runtimePath);
    } catch {
      // ignore
    }
  }

  async stopInbound() {
    if (!this.inboundServer) return;
    await new Promise((resolve) => this.inboundServer.close(() => resolve()));
    this.inboundServer = null;
    this.inboundPort = 0;
    this._removeRuntimeFile();
  }

  _handleHttpClient(clientSocket, firstChunk) {
    let buf = firstChunk;

    const tryParse = async () => {
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (buf.length > 32768) clientSocket.destroy();
        return;
      }
      clientSocket.removeListener('data', onData);
      const head = buf.subarray(0, headerEnd).toString('latin1');
      const rest = buf.subarray(headerEnd + 4);
      const lines = head.split('\r\n');
      const [method, target, version] = (lines[0] || '').split(' ');

      if (!method || !target) {
        clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }

      if (method.toUpperCase() === 'CONNECT') {
        const lastColon = target.lastIndexOf(':');
        const host = (lastColon !== -1 ? target.slice(0, lastColon) : target).replace(/^\[|\]$/g, '');
        const port = lastColon !== -1 ? Number(target.slice(lastColon + 1)) : 443;
        if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
          if (!clientSocket.destroyed && !clientSocket.writableEnded) {
            clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
          }
          return;
        }
        try {
          const { socket: upstream } = await this.openTunnel(host, port, 'http-connect');
          if (clientSocket.destroyed) {
            upstream.destroy();
            return;
          }
          upstream.on('error', () => clientSocket.destroy());
          upstream.on('close', () => clientSocket.destroy());
          clientSocket.on('error', () => upstream.destroy());
          clientSocket.on('close', () => upstream.destroy());
          clientSocket.write(`${version || 'HTTP/1.1'} 200 Connection Established\r\n\r\n`);
          if (rest.length > 0) upstream.write(rest);
          clientSocket.pipe(upstream);
          upstream.pipe(clientSocket);
        } catch (err) {
          if (!clientSocket.destroyed && !clientSocket.writableEnded) {
            clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n' + err.message);
          }
        }
        return;
      }

      // Plain HTTP absolute URL request
      let parsedUrl;
      try {
        parsedUrl = new URL(target);
      } catch {
        if (!clientSocket.destroyed && !clientSocket.writableEnded) {
          clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        }
        return;
      }

      if (parsedUrl.protocol === 'https:') {
        if (!clientSocket.destroyed && !clientSocket.writableEnded) {
          clientSocket.end('HTTP/1.1 501 Not Implemented\r\n\r\nUse CONNECT for HTTPS\r\n');
        }
        return;
      }

      const host = parsedUrl.hostname;
      const port = Number(parsedUrl.port || 80);
      const pathAndQuery = parsedUrl.pathname + parsedUrl.search;

      try {
        const { socket: upstream } = await this.openTunnel(host, port, 'http-forward');
        if (clientSocket.destroyed) {
          upstream.destroy();
          return;
        }
        upstream.on('error', () => clientSocket.destroy());
        upstream.on('close', () => clientSocket.destroy());
        clientSocket.on('error', () => upstream.destroy());
        clientSocket.on('close', () => upstream.destroy());

        const filteredHeaders = lines
          .slice(1)
          .filter(
            (l) =>
              !/^proxy-connection:/i.test(l) &&
              !/^proxy-authorization:/i.test(l) &&
              !/^connection:/i.test(l)
          );
        filteredHeaders.push('Connection: close');
        const rebuilt = `${method} ${pathAndQuery} ${version || 'HTTP/1.1'}\r\n${filteredHeaders.join('\r\n')}\r\n\r\n`;
        upstream.write(rebuilt);
        if (rest.length > 0) upstream.write(rest);
        clientSocket.pipe(upstream);
        upstream.pipe(clientSocket);
      } catch (err) {
        if (!clientSocket.destroyed && !clientSocket.writableEnded) {
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n' + err.message);
        }
      }
    };

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      tryParse();
    };
    clientSocket.on('data', onData);
    tryParse();
  }

  async _handleSocks5Client(clientSocket, firstChunk) {
    let buf = firstChunk;
    const readMore = () =>
      new Promise((resolve, reject) => {
        const onData = (chunk) => {
          cleanup();
          buf = Buffer.concat([buf, chunk]);
          resolve();
        };
        const onErr = (err) => {
          cleanup();
          reject(err);
        };
        const cleanup = () => {
          clientSocket.removeListener('data', onData);
          clientSocket.removeListener('error', onErr);
          clientSocket.removeListener('close', onErr);
        };
        clientSocket.on('data', onData);
        clientSocket.once('error', onErr);
        clientSocket.once('close', onErr);
      });

    const ensureBytes = async (n) => {
      while (buf.length < n) {
        await readMore();
      }
      const out = buf.subarray(0, n);
      buf = buf.subarray(n);
      return out;
    };

    try {
      const head = await ensureBytes(2);
      const nMethods = head[1];
      await ensureBytes(nMethods);
      clientSocket.write(Buffer.from([0x05, 0x00])); // No auth

      const reqHead = await ensureBytes(4);
      const cmd = reqHead[1];
      const atyp = reqHead[3];
      if (cmd !== 0x01) {
        clientSocket.end(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        return;
      }

      let targetHost;
      if (atyp === 0x01) {
        const ip = await ensureBytes(4);
        targetHost = `${ip[0]}.${ip[1]}.${ip[2]}.${ip[3]}`;
      } else if (atyp === 0x03) {
        const len = (await ensureBytes(1))[0];
        targetHost = (await ensureBytes(len)).toString('utf8');
      } else if (atyp === 0x04) {
        const ip6 = await ensureBytes(16);
        const groups = [];
        for (let i = 0; i < 16; i += 2) groups.push(ip6.readUInt16BE(i).toString(16));
        targetHost = groups.join(':');
      } else {
        clientSocket.destroy();
        return;
      }
      const portBuf = await ensureBytes(2);
      const targetPort = portBuf.readUInt16BE(0);
      if (!targetHost || targetPort < 1 || targetPort > 65535) {
        clientSocket.end(Buffer.from([0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        return;
      }

      const { socket: upstream } = await this.openTunnel(targetHost, targetPort, 'socks5');
      if (clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      upstream.on('error', () => clientSocket.destroy());
      upstream.on('close', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
      clientSocket.on('close', () => upstream.destroy());

      clientSocket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      if (buf.length > 0) upstream.write(buf);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    } catch {
      try {
        clientSocket.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      } catch {
        clientSocket.destroy();
      }
    }
  }

  async proxyFetch(urlStr, options = {}, redirectCount = 0) {
    const u = new URL(urlStr);
    const isHttps = u.protocol === 'https:';
    const port = Number(u.port || (isHttps ? 443 : 80));
    const { socket, decision, node } = await this.openTunnel(u.hostname, port, options.channel || 'fetch');

    const method = (options.method || 'GET').toUpperCase();
    const headers = { ...(options.headers || {}) };
    if (!headers['User-Agent'] && !headers['user-agent']) {
      headers['User-Agent'] = `gemini-clash-proxy/${APP_VERSION}`;
    }
    headers['Connection'] = 'close';

    const createConnection = () => {
      if (isHttps) {
        return tls.connect({
          socket,
          servername: u.hostname,
          rejectUnauthorized: options.rejectUnauthorized ?? true,
        });
      }
      return socket;
    };

    const client = isHttps ? https : http;
    const response = await new Promise((resolve, reject) => {
      const req = client.request(
        {
          hostname: u.hostname,
          port,
          path: u.pathname + u.search,
          method,
          headers,
          createConnection,
          timeout: options.timeoutMs || 15000,
        },
        (res) => {
          const chunks = [];
          let totalBytes = 0;
          const maxBytes = options.maxBytes || 2 * 1024 * 1024;
          res.on('data', (c) => {
            if (totalBytes < maxBytes) {
              chunks.push(c);
              totalBytes += c.length;
            }
          });
          res.on('end', () => {
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
              decision,
              node,
              url: urlStr,
            });
          });
        }
      );
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('Request timeout')));
      if (options.body) req.write(options.body);
      req.end();
    });

    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location && redirectCount < 5) {
      const nextUrl = new URL(response.headers.location, urlStr).toString();
      return this.proxyFetch(nextUrl, { ...options, method: response.status === 303 ? 'GET' : method }, redirectCount + 1);
    }

    return response;
  }

  async refreshSubscription(urlOverride) {
    const url = String(urlOverride || this.store.getSubscriptionUrl() || '').trim();
    if (!url) throw new Error('No subscription URL configured');
    if (urlOverride) this.store.setSubscriptionUrl(url);

    let text = '';
    let lastErr;
    // Try via proxy if enabled, then direct
    if (this.store.panel.enabled && this.getSelectedNode()) {
      try {
        const res = await this.proxyFetch(url, { channel: 'subscription' });
        if (res.status >= 200 && res.status < 300) text = res.body;
        else throw new Error(`HTTP ${res.status}`);
      } catch (err) {
        lastErr = err;
      }
    }
    if (!text) {
      const res = await fetch(url, { headers: { 'User-Agent': 'clash-verge/v1.0' } });
      if (!res.ok) throw new Error(`Subscription fetch failed: HTTP ${res.status} ${lastErr ? `(${lastErr.message})` : ''}`);
      text = await res.text();
    }

    const parsed = parseSubscription(text);
    if (parsed.proxies.length === 0) {
      throw new Error('Subscription parsed 0 valid proxy nodes');
    }
    this.store.writeSubscriptionRaw(text);
    this._reloadSubscriptionFromDisk();
    return {
      nodeCount: this.nodes.length,
      ruleCount: this.subscriptionRules.length,
      selectedNode: this.store.state.selectedNode,
    };
  }

  async _wrapTls(rawSock, servername, timeoutMs) {
    return new Promise((resolve, reject) => {
      const t = tls.connect({ socket: rawSock, servername });
      const timer = setTimeout(() => {
        t.destroy();
        rawSock.destroy();
        reject(new Error(`TLS handshake timeout (${timeoutMs}ms)`));
      }, timeoutMs);
      t.once('secureConnect', () => {
        clearTimeout(timer);
        resolve(t);
      });
      t.once('error', (err) => {
        clearTimeout(timer);
        rawSock.destroy();
        reject(err);
      });
    });
  }

  async testNodeLatency(node, testUrl) {
    const targetUrl = testUrl || this.store.panel.latencyTestUrl || 'http://cp.cloudflare.com/generate_204';
    const u = new URL(targetUrl);
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    const timeoutMs = this.store.panel.latencyTimeoutMs || 5000;
    const start = Date.now();
    let sock = null;
    try {
      const rawSock = await connectUpstream(node, u.hostname, port, timeoutMs);
      sock = u.protocol === 'https:' ? await this._wrapTls(rawSock, u.hostname, timeoutMs) : rawSock;

      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          sock.destroy();
          reject(new Error('Latency HTTP timeout'));
        }, timeoutMs);
        sock.once('data', () => {
          clearTimeout(timer);
          sock.destroy();
          resolve();
        });
        sock.once('error', (err) => {
          clearTimeout(timer);
          sock.destroy();
          reject(err);
        });
        sock.write(`GET ${u.pathname + u.search} HTTP/1.1\r\nHost: ${u.host}\r\nConnection: close\r\n\r\n`);
      });

      const latencyMs = Date.now() - start;
      const prev = this.nodeStats.get(node.name) || {};
      this.nodeStats.set(node.name, { ...prev, latencyMs, error: null, testedAt: new Date().toISOString() });
      return { name: node.name, ok: true, latencyMs };
    } catch (err) {
      sock?.destroy();
      const prev = this.nodeStats.get(node.name) || {};
      this.nodeStats.set(node.name, { ...prev, latencyMs: null, error: err.message, testedAt: new Date().toISOString() });
      return { name: node.name, ok: false, error: err.message };
    }
  }

  async testAllNodes() {
    const results = [];
    for (const node of this.nodes) {
      results.push(await this.testNodeLatency(node));
    }
    return results;
  }

  async testConnectivity(testUrl = 'http://cp.cloudflare.com/generate_204') {
    const u = new URL(testUrl);
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    const directStart = Date.now();
    let direct;
    try {
      const sock = await connectTcp(u.hostname, port, 5000);
      sock.destroy();
      direct = { ok: true, rttMs: Date.now() - directStart };
    } catch (err) {
      direct = { ok: false, error: err.message };
    }

    const node = this.getSelectedNode();
    let proxy = { ok: false, error: 'No node selected' };
    if (node) {
      proxy = await this.testNodeLatency(node, testUrl);
    }
    return { url: testUrl, direct, proxy };
  }

  async testBandwidth(nodeName) {
    const node = nodeName ? this.nodes.find((n) => n.name === nodeName) : this.getSelectedNode();
    if (!node) throw new Error('No node selected');
    const urls = this.store.panel.bandwidthTestUrls || ['https://speed.cloudflare.com/__down?bytes=10485760'];
    const timeoutMs = this.store.panel.bandwidthTimeoutMs || 8000;

    for (const targetUrl of urls) {
      let sock = null;
      try {
        const u = new URL(targetUrl);
        const isHttps = u.protocol === 'https:';
        const port = Number(u.port || (isHttps ? 443 : 80));
        const rawSock = await connectUpstream(node, u.hostname, port, 8000);
        sock = isHttps ? await this._wrapTls(rawSock, u.hostname, 8000) : rawSock;

        const start = Date.now();
        let bytes = 0;
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            sock.destroy();
            resolve();
          }, timeoutMs);
          sock.on('data', (chunk) => {
            bytes += chunk.length;
          });
          sock.once('end', () => {
            clearTimeout(timer);
            sock.destroy();
            resolve();
          });
          sock.once('error', () => {
            clearTimeout(timer);
            sock.destroy();
            resolve();
          });
          sock.write(`GET ${u.pathname + u.search} HTTP/1.1\r\nHost: ${u.host}\r\nConnection: close\r\n\r\n`);
        });

        const elapsedSec = Math.max(0.05, (Date.now() - start) / 1000);
        const mbps = Number(((bytes * 8) / (elapsedSec * 1_000_000)).toFixed(2));
        if (bytes > 0) {
          const prev = this.nodeStats.get(node.name) || {};
          this.nodeStats.set(node.name, { ...prev, bandwidthMbps: mbps, testedAt: new Date().toISOString() });
          return { name: node.name, ok: true, bytes, elapsedSec, mbps, url: targetUrl };
        }
      } catch {
        sock?.destroy();
        // try next URL
      }
    }
    return { name: node.name, ok: false, error: 'All bandwidth test targets failed' };
  }

  getProxyEnv() {
    if (!this.store.panel.enabled || !this.inboundPort) {
      return { enabled: false, env: {} };
    }
    const proxyUrl = `http://127.0.0.1:${this.inboundPort}`;
    return {
      enabled: true,
      proxyUrl,
      socksUrl: `socks5://127.0.0.1:${this.inboundPort}`,
      env: {
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        ALL_PROXY: `socks5://127.0.0.1:${this.inboundPort}`,
        NO_PROXY: 'localhost,127.0.0.1,::1',
      },
    };
  }

  getStateSnapshot() {
    return {
      version: APP_VERSION,
      enabled: this.store.panel.enabled,
      mode: this.store.panel.mode,
      listenPort: this.store.panel.listenPort,
      inboundPort: this.inboundPort,
      selectedNode: this.store.state.selectedNode,
      nodes: this.nodes.map((n) => ({
        name: n.name,
        type: n.type,
        server: n.server,
        port: n.port,
        stats: this.nodeStats.get(n.name) || null,
      })),
      auto: this.store.panel.auto,
      extraRules: this.store.panel.extraRules,
      excludeRules: this.store.panel.excludeRules,
      ruleDiagnostics: this.ruleEngine.diagnostics,
      subscriptionMeta: this.store.getSubscriptionMeta(),
      hasSubscriptionUrl: Boolean(this.store.getSubscriptionUrl()),
      decisions: this.decisionLogs,
      proxyEnv: this.getProxyEnv(),
    };
  }
}
