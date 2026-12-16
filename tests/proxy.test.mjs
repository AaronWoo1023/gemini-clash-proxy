import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProxyCore } from '../src/proxy-core.mjs';

function startTargetHttpServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, url: req.url, via: 'target' }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function startUpstreamHttpProxy() {
  let connectCount = 0;
  const server = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on('connect', (req, clientSocket, head) => {
    connectCount++;
    const [host, portStr] = req.url.split(':');
    const upstream = net.connect(Number(portStr), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, port: server.address().port, getConnectCount: () => connectCount })
    );
  });
}

test('ProxyCore routes through upstream HTTP proxy when rule forces PROXY and records decision', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcp-proxy-'));
  const target = await startTargetHttpServer();
  const upstream = await startUpstreamHttpProxy();

  const core = new ProxyCore({ dataDir: tmpDir });
  core.store.writeSubscriptionRaw(
    `proxies:\n  - { name: local-http, type: http, server: 127.0.0.1, port: ${upstream.port} }\n`
  );
  core._reloadSubscriptionFromDisk();
  core.updateSettings({
    enabled: true,
    mode: 'rule',
    extraRules: ['IP-CIDR,127.0.0.1/32,PROXY'],
  });

  try {
    const res = await core.proxyFetch(`http://127.0.0.1:${target.port}/hello`);
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.equal(body.url, '/hello');
    assert.equal(upstream.getConnectCount(), 1);
    assert.equal(core.decisionLogs[0].action, 'PROXY');
  } finally {
    await core.stopInbound();
    target.server.close();
    upstream.server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ProxyCore preserves runtimeMeta panelUrl across inbound restart and rejects invalid CONNECT port', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcp-runtime-'));
  const core = new ProxyCore({ dataDir: tmpDir });
  core.updateSettings({ listenPort: 0 });
  const port1 = await core.startInbound();
  core._writeRuntimeFile({ panelUrl: 'http://127.0.0.1:7898/' });

  try {
    // Restart inbound and verify panelUrl is preserved in runtime.json
    await core.stopInbound();
    const port2 = await core.startInbound();
    const runtime = JSON.parse(fs.readFileSync(path.join(tmpDir, 'runtime.json'), 'utf8'));
    assert.equal(runtime.inboundPort, port2);
    assert.equal(runtime.panelUrl, 'http://127.0.0.1:7898/');
    assert.ok(port1 > 0 && port2 > 0);

    // Send invalid CONNECT port to inbound HTTP proxy -> 400 Bad Request
    const resp = await new Promise((resolve, reject) => {
      const sock = net.connect(port2, '127.0.0.1', () => {
        sock.write('CONNECT example.com:notaport HTTP/1.1\r\nHost: example.com:notaport\r\n\r\n');
      });
      let data = '';
      sock.on('data', (c) => { data += c.toString('latin1'); });
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
    assert.ok(resp.startsWith('HTTP/1.1 400 Bad Request'));
  } finally {
    await core.stopInbound();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ProxyCore obeys rules in both modes and applies mode fallback only when unmatched', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcp-modes-'));
  const core = new ProxyCore({ dataDir: tmpDir });

  try {
    // 1. 规则模式：命中 PROXY / DIRECT / REJECT 都按规则执行
    core.updateSettings({
      enabled: true,
      mode: 'rule',
      extraRules: [
        'DOMAIN-SUFFIX,rule-proxy.invalid,PROXY',
        'DOMAIN-SUFFIX,rule-direct.invalid,DIRECT',
        'DOMAIN-SUFFIX,rule-reject.invalid,REJECT',
      ],
    });

    let res = await core.decide('a.rule-proxy.invalid', 443, 'test');
    assert.equal(res.action, 'PROXY');

    res = await core.decide('a.rule-direct.invalid', 443, 'test');
    assert.equal(res.action, 'DIRECT');

    res = await core.decide('a.rule-reject.invalid', 443, 'test');
    assert.equal(res.action, 'REJECT');

    // 2. 规则模式：未命中任何规则 -> DIRECT
    res = await core.decide('unmatched-rule.invalid', 443, 'test');
    assert.equal(res.action, 'DIRECT');
    assert.equal(res.reason, 'mode=rule:direct');

    // 3. 代理模式：命中自定义 DIRECT / REJECT 仍必须遵守
    core.updateSettings({
      enabled: true,
      mode: 'proxy',
      extraRules: [
        'DOMAIN-SUFFIX,proxy-direct.invalid,DIRECT',
        'DOMAIN-SUFFIX,proxy-reject.invalid,REJECT',
      ],
    });

    res = await core.decide('a.proxy-direct.invalid', 443, 'test');
    assert.equal(res.action, 'DIRECT');

    res = await core.decide('a.proxy-reject.invalid', 443, 'test');
    assert.equal(res.action, 'REJECT');

    // 4. 代理模式：内置国内/内网规则 -> DIRECT
    core.updateSettings({
      enabled: true,
      mode: 'proxy',
      extraRules: [],
    });

    res = await core.decide('192.168.1.1', 443, 'test');
    assert.equal(res.action, 'DIRECT');
    assert.match(res.reason, /^builtin:/);

    // 5. 代理模式：未命中任何规则 -> PROXY
    res = await core.decide('unmatched-proxy.invalid', 443, 'test');
    assert.equal(res.action, 'PROXY');
    assert.equal(res.reason, 'mode=proxy');

    // 6. 总开关关闭：两种模式都 DIRECT
    for (const mode of ['rule', 'proxy']) {
      core.updateSettings({
        enabled: false,
        mode,
        extraRules: ['DOMAIN-SUFFIX,should-not-proxy.invalid,PROXY'],
      });

      res = await core.decide('should-not-proxy.invalid', 443, 'test');
      assert.equal(res.action, 'DIRECT');
      assert.equal(res.reason, 'disabled');
    }
  } finally {
    await core.stopInbound();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
