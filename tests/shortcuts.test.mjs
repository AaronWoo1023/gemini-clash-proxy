import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ShortcutValidationError,
  normalizeShortcutName,
  normalizeExePath,
  buildLauncherVbs,
  createAppShortcut,
  listAppShortcuts,
  deleteAppShortcut,
} from '../src/shortcuts.mjs';

test('normalizeShortcutName validates illegal characters, traversal, and reserved names', () => {
  assert.equal(normalizeShortcutName('  Chrome (代理)  '), 'Chrome (代理)');
  assert.throws(() => normalizeShortcutName(''), ShortcutValidationError);
  assert.throws(() => normalizeShortcutName('a/b'), ShortcutValidationError);
  assert.throws(() => normalizeShortcutName('..\\evil'), ShortcutValidationError);
  assert.throws(() => normalizeShortcutName('bad:name'), ShortcutValidationError);
  assert.throws(() => normalizeShortcutName('CON'), ShortcutValidationError);
});

test('buildLauncherVbs generates safe VBS with proxy env vars, optional flag, and quote escaping', () => {
  const vbsWithFlag = buildLauncherVbs({
    dataDir: 'C:\\Users\\demo\\.clash-proxy',
    repoRoot: 'E:\\ai-tools\\gemini-clash-proxy',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    exePath: 'C:\\Apps\\Chrome\\chrome.exe',
    extraArgs: '--user-data-dir="C:\\Temp\\p" & WScript.Echo "pwn',
    passProxyFlag: true,
  });

  assert.ok(vbsWithFlag.includes('env("HTTP_PROXY") = proxyUrl'));
  assert.ok(vbsWithFlag.includes('env("HTTPS_PROXY") = proxyUrl'));
  assert.ok(vbsWithFlag.includes('env("ALL_PROXY") = socksUrl'));
  assert.ok(vbsWithFlag.includes('env("NO_PROXY") = "localhost,127.0.0.1,::1"'));
  assert.ok(vbsWithFlag.includes('--proxy-server='));
  // Quotes inside extraArgs must be doubled inside the VBS string literal
  assert.ok(vbsWithFlag.includes('extraArgs = "--user-data-dir=""C:\\Temp\\p"" & WScript.Echo ""pwn"'));

  const vbsWithoutFlag = buildLauncherVbs({
    dataDir: 'C:\\Users\\demo\\.clash-proxy',
    repoRoot: 'E:\\ai-tools\\gemini-clash-proxy',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    exePath: 'C:\\Apps\\Demo\\demo.exe',
    extraArgs: '',
    passProxyFlag: false,
  });
  assert.equal(vbsWithoutFlag.includes('--proxy-server='), false);
});

test('createAppShortcut, listAppShortcuts, and deleteAppShortcut manage desktop shortcut and store cleanly', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gcp-shortcuts-'));
  const dataDir = path.join(tmpRoot, 'data');
  const desktopDir = path.join(tmpRoot, 'desktop');
  const fakeExe = path.join(tmpRoot, 'DemoApp.exe');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(desktopDir, { recursive: true });
  fs.writeFileSync(fakeExe, 'stub');

  const createdTargets = [];
  const stubCreateLnk = async (targets) => {
    for (const t of targets) {
      createdTargets.push(t);
      fs.writeFileSync(t.path, 'LNK-STUB');
    }
  };

  try {
    await assert.rejects(
      () => normalizeExePath(path.join(tmpRoot, 'missing.exe')),
      ShortcutValidationError
    );

    const rec = await createAppShortcut({
      dataDir,
      name: 'Demo App 代理',
      exePath: `"${fakeExe}"`,
      extraArgs: '--flag',
      passProxyFlag: true,
      desktopDir,
      createLnkImpl: stubCreateLnk,
    });

    assert.equal(createdTargets.length, 1);
    assert.ok(fs.existsSync(path.join(dataDir, 'launchers', `${rec.id}.vbs`)));
    assert.ok(fs.existsSync(path.join(desktopDir, 'Demo App 代理.lnk')));

    const listed = await listAppShortcuts(dataDir, { desktopDir });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].desktopExists, true);
    assert.equal(listed[0].launcherExists, true);
    assert.equal('startMenuExists' in listed[0], false);

    await deleteAppShortcut(dataDir, rec.id, { desktopDir });
    assert.equal(fs.existsSync(path.join(dataDir, 'launchers', `${rec.id}.vbs`)), false);
    assert.equal(fs.existsSync(path.join(desktopDir, 'Demo App 代理.lnk')), false);

    const afterDelete = await listAppShortcuts(dataDir, { desktopDir });
    assert.equal(afterDelete.length, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
