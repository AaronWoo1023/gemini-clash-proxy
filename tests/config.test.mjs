import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonSafe, DEFAULT_PANEL } from '../src/config.mjs';

test('readJsonSafe quarantines corrupted JSON files instead of silently overwriting', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcp-config-'));
  const filePath = path.join(tmpDir, 'panel.json');
  fs.writeFileSync(filePath, '{ invalid json', 'utf8');

  try {
    const res = readJsonSafe(filePath, DEFAULT_PANEL);
    assert.equal(res.enabled, DEFAULT_PANEL.enabled);
    assert.equal(fs.existsSync(filePath), false);
    const files = fs.readdirSync(tmpDir);
    assert.ok(files.some((f) => f.startsWith('panel.json.corrupt-')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
