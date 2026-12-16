import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProxyCore } from '../src/proxy-core.mjs';
import { PanelServer } from '../src/panel-server.mjs';

test('PanelServer security guards: token, Host, cross-site, OPTIONS, and path traversal', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcp-panel-'));
  const core = new ProxyCore({ dataDir: tmpDir });
  const panel = new PanelServer(core);
  const port = await panel.start();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. HTML injects random token
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes(panel.token));
    assert.equal(html.includes('__CLASH_PROXY_TOKEN__'), false);

    // 2. Missing token -> 403
    const unauth = await fetch(`${base}/api/state`);
    assert.equal(unauth.status, 403);

    // 3. Valid token -> 200
    const auth = await fetch(`${base}/api/state`, {
      headers: { 'x-clash-proxy-token': panel.token },
    });
    assert.equal(auth.status, 200);
    const json = await auth.json();
    assert.equal(json.ok, true);
    assert.equal(json.state.version, '1.2.0');
    assert.equal(json.state.enabled, false);

    // 4. Cross-site Sec-Fetch-Site -> 403 even with valid token
    const cross = await fetch(`${base}/api/state`, {
      headers: {
        'x-clash-proxy-token': panel.token,
        'sec-fetch-site': 'cross-site',
      },
    });
    assert.equal(cross.status, 403);

    // 5. OPTIONS -> 405
    const opt = await fetch(`${base}/api/state`, { method: 'OPTIONS' });
    assert.equal(opt.status, 405);

    // 6. Path traversal -> 403 or 404
    const trav = await fetch(`${base}/../package.json`);
    assert.ok(trav.status === 403 || trav.status === 404);

    // 6.5. Latency test API: empty body -> 200, missing node -> 400
    const latAll = await fetch(`${base}/api/test/latency`, {
      method: 'POST',
      headers: { 'x-clash-proxy-token': panel.token, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(latAll.status, 200);
    const latMissing = await fetch(`${base}/api/test/latency`, {
      method: 'POST',
      headers: { 'x-clash-proxy-token': panel.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ node: 'non-existent-node' }),
    });
    assert.equal(latMissing.status, 400);

    // 7. Shutdown endpoint requires token and invokes onShutdown
    let shutdownCalled = false;
    panel.onShutdown = () => { shutdownCalled = true; };
    const unauthShut = await fetch(`${base}/api/shutdown`, { method: 'POST' });
    assert.equal(unauthShut.status, 403);
    const okShut = await fetch(`${base}/api/shutdown`, {
      method: 'POST',
      headers: { 'x-clash-proxy-token': panel.token, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(okShut.status, 200);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(shutdownCalled, true);
  } finally {
    await panel.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
