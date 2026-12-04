import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpProxyServer } from '../src/mcp-server.mjs';

test('McpProxyServer handles initialize, tools/list, and proxy_control calls', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcp-mcp-'));
  const mcp = new McpProxyServer({ dataDir: tmpDir });

  try {
    const init = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(init.result.serverInfo.name, 'gemini-clash-proxy');

    const list = await mcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const names = list.result.tools.map((t) => t.name);
    assert.deepEqual(names, ['proxy_control', 'proxy_fetch', 'proxy_test']);

    const onRes = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'proxy_control', arguments: { action: 'on' } },
    });
    const onPayload = JSON.parse(onRes.result.content[0].text);
    assert.equal(onPayload.enabled, true);
    assert.ok(onPayload.env.HTTP_PROXY.startsWith('http://127.0.0.1:'));

    const panelRes = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'proxy_control', arguments: { action: 'panel' } },
    });
    const panelPayload = JSON.parse(panelRes.result.content[0].text);
    assert.ok(panelPayload.panelUrl.startsWith('http://127.0.0.1:'));
  } finally {
    await mcp.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
