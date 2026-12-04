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
    mode: 'auto',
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
