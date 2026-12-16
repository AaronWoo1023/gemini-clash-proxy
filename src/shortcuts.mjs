import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile, readJsonSafe } from './config.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

const INVALID_NAME_RE = /[\\/:*?"<>|\r\n\0]/;
const INVALID_ARG_RE = /[\r\n\0]/;
const RESERVED_WIN_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

export class ShortcutValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ShortcutValidationError';
  }
}

export function normalizeShortcutName(rawName) {
  const name = String(rawName ?? '').trim();
  if (!name) {
    throw new ShortcutValidationError('快捷方式名称不能为空');
  }
  if (name.length > 80) {
    throw new ShortcutValidationError('快捷方式名称不能超过 80 个字符');
  }
  if (name === '.' || name === '..' || name.includes('..')) {
    throw new ShortcutValidationError('快捷方式名称不能包含 ".."');
  }
  if (INVALID_NAME_RE.test(name)) {
    throw new ShortcutValidationError('快捷方式名称不能包含 \\ / : * ? " < > | 等非法字符');
  }
  if (name.endsWith('.') || name.endsWith(' ')) {
    throw new ShortcutValidationError('快捷方式名称不能以空格或点号结尾');
  }
  if (RESERVED_WIN_NAMES.has(name.toUpperCase())) {
    throw new ShortcutValidationError(`快捷方式名称不能使用系统保留名: ${name}`);
  }
  return name;
}

export async function normalizeExePath(rawExePath) {
  let cleaned = String(rawExePath ?? '').trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (!cleaned) {
    throw new ShortcutValidationError('目标应用路径不能为空');
  }
  if (INVALID_ARG_RE.test(cleaned)) {
    throw new ShortcutValidationError('目标应用路径不能包含换行或空字符');
  }
  if (!path.isAbsolute(cleaned)) {
    throw new ShortcutValidationError('目标应用路径必须是绝对路径');
  }

  let stat;
  try {
    stat = await fs.stat(cleaned);
  } catch {
    throw new ShortcutValidationError(`目标应用不存在: ${cleaned}`);
  }
  if (!stat.isFile()) {
    throw new ShortcutValidationError(`目标路径不是可执行文件: ${cleaned}`);
  }
  const ext = path.extname(cleaned).toLowerCase();
  if (process.platform === 'win32' && !['.exe', '.cmd', '.bat'].includes(ext)) {
    throw new ShortcutValidationError('仅支持选择 .exe / .bat / .cmd 可执行文件');
  }
  return path.resolve(cleaned);
}

export function vbsString(val) {
  const str = String(val ?? '');
  if (INVALID_ARG_RE.test(str)) {
    throw new ShortcutValidationError('脚本参数不能包含换行或空字符');
  }
  return `"${str.replace(/"/g, '""')}"`;
}

export function buildLauncherVbs({
  dataDir,
  repoRoot = DEFAULT_REPO_ROOT,
  nodePath = process.execPath,
  exePath,
  extraArgs = '',
  passProxyFlag = true,
}) {
  const panelScript = path.join(repoRoot, 'src', 'panel-cli.mjs');
  const safeExtraArgs = String(extraArgs ?? '').trim();
  if (INVALID_ARG_RE.test(safeExtraArgs)) {
    throw new ShortcutValidationError('附加启动参数不能包含换行或空字符');
  }

  const lines = [
    'Option Explicit',
    '',
    'Function ReadJsonInt(filePath, keyName)',
    '  Dim fso, f, content, re, matches',
    '  ReadJsonInt = 0',
    '  Set fso = CreateObject("Scripting.FileSystemObject")',
    '  If Not fso.FileExists(filePath) Then Exit Function',
    '  Set f = fso.OpenTextFile(filePath, 1, False)',
    '  content = f.ReadAll',
    '  f.Close',
    '  Set re = New RegExp',
    '  re.Pattern = """" & keyName & """\\s*:\\s*(\\d+)"',
    '  Set matches = re.Execute(content)',
    '  If matches.Count > 0 Then',
    '    ReadJsonInt = CLng(matches(0).SubMatches(0))',
    '  End If',
    'End Function',
    '',
    'Function IsPidRunning(pid)',
    '  Dim wmi, procs',
    '  IsPidRunning = False',
    '  If pid <= 0 Then Exit Function',
    '  On Error Resume Next',
    '  Set wmi = GetObject("winmgmts:\\\\.\\root\\cimv2")',
    '  Set procs = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE ProcessId = " & CStr(pid))',
    '  If procs.Count > 0 Then IsPidRunning = True',
    '  On Error GoTo 0',
    'End Function',
    '',
    'Function EnsureProxyRunning(dataDir, nodeExe, panelScript)',
    '  Dim runtimeFile, pid, port, fso, sh, i, p',
    '  runtimeFile = dataDir & "\\runtime.json"',
    '  pid = ReadJsonInt(runtimeFile, "pid")',
    '  port = ReadJsonInt(runtimeFile, "inboundPort")',
    '  If port > 0 And IsPidRunning(pid) Then',
    '    EnsureProxyRunning = port',
    '    Exit Function',
    '  End If',
    '',
    '  Set fso = CreateObject("Scripting.FileSystemObject")',
    '  If fso.FileExists(runtimeFile) Then',
    '    On Error Resume Next',
    '    fso.DeleteFile runtimeFile, True',
    '    On Error GoTo 0',
    '  End If',
    '',
    '  Set sh = CreateObject("WScript.Shell")',
    '  sh.Run """" & nodeExe & """ """ & panelScript & """", 0, False',
    '',
    '  For i = 1 To 50',
    '    WScript.Sleep 100',
    '    port = ReadJsonInt(runtimeFile, "inboundPort")',
    '    pid = ReadJsonInt(runtimeFile, "pid")',
    '    If port > 0 And IsPidRunning(pid) Then',
    '      EnsureProxyRunning = port',
    '      Exit Function',
    '    End If',
    '  Next',
    '',
    '  p = ReadJsonInt(dataDir & "\\panel.json", "listenPort")',
    '  If p > 0 Then',
    '    EnsureProxyRunning = p',
    '  Else',
    '    EnsureProxyRunning = 7897',
    '  End If',
    'End Function',
    '',
    'Dim dataDir, nodeExe, panelScript, exePath, extraArgs, port, proxyUrl, socksUrl, sh, env, cmd',
    `dataDir = ${vbsString(dataDir)}`,
    `nodeExe = ${vbsString(nodePath)}`,
    `panelScript = ${vbsString(panelScript)}`,
    `exePath = ${vbsString(exePath)}`,
    `extraArgs = ${vbsString(safeExtraArgs)}`,
    'port = EnsureProxyRunning(dataDir, nodeExe, panelScript)',
    'proxyUrl = "http://127.0.0.1:" & CStr(port)',
    'socksUrl = "socks5://127.0.0.1:" & CStr(port)',
    '',
    'Set sh = CreateObject("WScript.Shell")',
    'Set env = sh.Environment("PROCESS")',
    'env("HTTP_PROXY") = proxyUrl',
    'env("HTTPS_PROXY") = proxyUrl',
    'env("ALL_PROXY") = socksUrl',
    'env("NO_PROXY") = "localhost,127.0.0.1,::1"',
    '',
    'cmd = """" & exePath & """"',
  ];

  if (passProxyFlag) {
    lines.push('cmd = cmd & " --proxy-server=" & proxyUrl');
  }
  lines.push('If Len(extraArgs) > 0 Then cmd = cmd & " " & extraArgs');
  lines.push('sh.Run cmd, 1, False');
  lines.push('');

  return lines.join('\r\n');
}

const PS_GET_DESKTOP = String.raw`
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::Out.Write([Environment]::GetFolderPath('Desktop'))
`;

const PS_CREATE_LNKS = String.raw`
$ErrorActionPreference = 'Stop'
$payloadPath = $env:CLASH_PROXY_SHORTCUT_JSON
if (-not $payloadPath) { throw 'missing shortcut payload' }

$payload = Get-Content -LiteralPath $payloadPath -Raw -Encoding UTF8 | ConvertFrom-Json
$ws = New-Object -ComObject WScript.Shell

foreach ($t in @($payload.targets)) {
  $dir = Split-Path -Parent $t.path
  if ($dir -and -not (Test-Path -LiteralPath $dir)) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
  }
  $sc = $ws.CreateShortcut($t.path)
  $sc.TargetPath = $t.targetPath
  $sc.Arguments = $t.arguments
  $sc.WorkingDirectory = $t.workingDirectory
  $sc.IconLocation = $t.iconLocation
  $sc.Description = $t.description
  $sc.Save()
}
`;

const PS_PICK_EXE = String.raw`
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms

$exitCode = 2
$owner = $null
$dialog = $null

try {
  $owner = New-Object System.Windows.Forms.Form
  $owner.Text = '选择需要走代理运行的应用'
  $owner.TopMost = $true
  $owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
  $owner.Opacity = 0
  $owner.ShowInTaskbar = $true
  $owner.Width = 1
  $owner.Height = 1

  $owner.Show()
  $owner.Activate()
  $owner.BringToFront()

  $dialog = New-Object System.Windows.Forms.OpenFileDialog
  $dialog.Title = '选择需要走代理运行的应用 (.exe)'
  $dialog.Filter = '应用程序 (*.exe)|*.exe|批处理脚本 (*.bat;*.cmd)|*.bat;*.cmd|所有文件 (*.*)|*.*'
  $dialog.Multiselect = $false
  $dialog.CheckFileExists = $true
  $dialog.CheckPathExists = $true
  $dialog.RestoreDirectory = $true

  $result = $dialog.ShowDialog($owner)
  if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Out.Write($dialog.FileName)
    $exitCode = 0
  }
} finally {
  if ($null -ne $dialog) { $dialog.Dispose() }
  if ($null -ne $owner) { $owner.Dispose() }
}

exit $exitCode
`;

let cachedDesktopDir = null;

export async function getWindowsDesktopDir() {
  if (cachedDesktopDir) return cachedDesktopDir;
  if (process.platform !== 'win32') {
    return '';
  }
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_GET_DESKTOP],
    { windowsHide: true, timeout: 10000, encoding: 'utf8' }
  );
  cachedDesktopDir = stdout.trim();
  return cachedDesktopDir;
}

async function createLnkFilesWithPowerShell(dataDir, targets) {
  const tmpDir = path.join(dataDir, 'tmp');
  await fs.mkdir(tmpDir, { recursive: true });

  const payloadPath = path.join(tmpDir, `shortcut-${randomUUID()}.json`);
  await fs.writeFile(payloadPath, JSON.stringify({ targets }, null, 2), 'utf8');

  try {
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_CREATE_LNKS],
      {
        windowsHide: true,
        timeout: 15000,
        maxBuffer: 1024 * 1024,
        encoding: 'utf8',
        env: {
          ...process.env,
          CLASH_PROXY_SHORTCUT_JSON: payloadPath,
        },
      }
    );
  } finally {
    await fs.unlink(payloadPath).catch(() => {});
  }
}

let pickInFlight = false;

export async function pickExeFile() {
  if (process.platform !== 'win32') {
    throw new ShortcutValidationError('文件浏览仅支持 Windows 系统');
  }
  if (pickInFlight) {
    throw new ShortcutValidationError('文件选择框已打开，请先完成或取消当前选择');
  }
  pickInFlight = true;
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-STA', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_PICK_EXE],
      { windowsHide: true, timeout: 120000, encoding: 'utf8' }
    );
    const value = stdout.trim();
    return value || null;
  } catch (err) {
    if (err && err.code === 2) return null;
    if (err && err.killed) {
      throw new ShortcutValidationError('文件选择超时，请重新点击选择');
    }
    throw err;
  } finally {
    pickInFlight = false;
  }
}

function getShortcutsStorePath(dataDir) {
  return path.join(dataDir, 'shortcuts.json');
}

function readShortcutsStore(dataDir) {
  const data = readJsonSafe(getShortcutsStorePath(dataDir), { shortcuts: [] });
  return Array.isArray(data.shortcuts) ? data.shortcuts : [];
}

function writeShortcutsStore(dataDir, shortcuts) {
  atomicWriteFile(
    getShortcutsStorePath(dataDir),
    JSON.stringify({ shortcuts }, null, 2) + '\n'
  );
}

function buildLnkTargetPayload(lnkPath, launcherPath, exePath, name) {
  return {
    path: lnkPath,
    targetPath: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe'),
    arguments: `"${launcherPath}"`,
    workingDirectory: path.dirname(exePath),
    iconLocation: `${exePath},0`,
    description: `通过本地 Clash Proxy 启动 ${name}`,
  };
}

function writeUtf16LeWithBom(filePath, text) {
  const bom = Buffer.from([0xff, 0xfe]);
  const body = Buffer.from(text, 'utf16le');
  return fs.writeFile(filePath, Buffer.concat([bom, body]));
}

export async function createAppShortcut({
  dataDir,
  repoRoot = DEFAULT_REPO_ROOT,
  nodePath = process.execPath,
  name,
  exePath,
  extraArgs = '',
  passProxyFlag = true,
  desktopDir = null,
  createLnkImpl = null,
}) {
  if (!createLnkImpl && process.platform !== 'win32') {
    throw new ShortcutValidationError('快捷方式创建仅支持 Windows 系统');
  }

  const safeName = normalizeShortcutName(name);
  const safeExePath = await normalizeExePath(exePath);
  const safeExtraArgs = String(extraArgs ?? '').trim();
  if (INVALID_ARG_RE.test(safeExtraArgs)) {
    throw new ShortcutValidationError('附加启动参数不能包含换行或空字符');
  }

  const id = randomUUID().replace(/-/g, '');
  const launcherDir = path.join(dataDir, 'launchers');
  const launcherPath = path.join(launcherDir, `${id}.vbs`);
  await fs.mkdir(launcherDir, { recursive: true });

  const vbs = buildLauncherVbs({
    dataDir,
    repoRoot,
    nodePath,
    exePath: safeExePath,
    extraArgs: safeExtraArgs,
    passProxyFlag: Boolean(passProxyFlag),
  });
  await writeUtf16LeWithBom(launcherPath, vbs);

  const resolvedDesktop = desktopDir || (await getWindowsDesktopDir());
  if (!resolvedDesktop) {
    throw new ShortcutValidationError('无法获取当前用户桌面目录');
  }

  const lnkName = `${safeName}.lnk`;
  const targets = [
    buildLnkTargetPayload(path.join(resolvedDesktop, lnkName), launcherPath, safeExePath, safeName),
  ];

  const executor = createLnkImpl || ((t) => createLnkFilesWithPowerShell(dataDir, t));
  await executor(targets);

  const record = {
    id,
    name: safeName,
    exePath: safeExePath,
    extraArgs: safeExtraArgs,
    passProxyFlag: Boolean(passProxyFlag),
    desktopLnkName: lnkName,
    createdAt: new Date().toISOString(),
  };

  const list = readShortcutsStore(dataDir);
  const existingIdx = list.findIndex((item) => item.name.toLowerCase() === safeName.toLowerCase());
  if (existingIdx !== -1) {
    const old = list[existingIdx];
    const oldLauncher = path.join(launcherDir, `${old.id}.vbs`);
    if (oldLauncher !== launcherPath) {
      await fs.unlink(oldLauncher).catch(() => {});
    }
    list.splice(existingIdx, 1);
  }
  list.unshift(record);
  writeShortcutsStore(dataDir, list);

  return record;
}

export async function listAppShortcuts(dataDir, { desktopDir = null } = {}) {
  const list = readShortcutsStore(dataDir);
  const resolvedDesktop = desktopDir || (await getWindowsDesktopDir());
  const launcherDir = path.join(dataDir, 'launchers');

  return list.map((item) => {
    const safeId = String(item.id || '').replace(/[^a-f0-9]/gi, '');
    const launcherExists = safeId ? fsSync.existsSync(path.join(launcherDir, `${safeId}.vbs`)) : false;
    const desktopExists = Boolean(
      item.desktopLnkName && resolvedDesktop && fsSync.existsSync(path.join(resolvedDesktop, path.basename(item.desktopLnkName)))
    );
    return {
      id: item.id,
      name: item.name,
      exePath: item.exePath,
      extraArgs: item.extraArgs || '',
      passProxyFlag: Boolean(item.passProxyFlag),
      desktopLnkName: item.desktopLnkName || null,
      createdAt: item.createdAt,
      launcherExists,
      desktopExists,
    };
  });
}

export async function deleteAppShortcut(dataDir, rawId, { desktopDir = null } = {}) {
  const id = String(rawId ?? '').trim();
  if (!id || !/^[a-f0-9-]+$/i.test(id)) {
    throw new ShortcutValidationError('无效的快捷方式 ID');
  }

  const list = readShortcutsStore(dataDir);
  const idx = list.findIndex((item) => item.id === id);
  if (idx === -1) {
    throw new ShortcutValidationError('未找到对应的快捷方式记录');
  }

  const [record] = list.splice(idx, 1);
  const resolvedDesktop = desktopDir || (await getWindowsDesktopDir());

  const launcherPath = path.join(dataDir, 'launchers', `${record.id}.vbs`);
  await fs.unlink(launcherPath).catch(() => {});

  if (record.desktopLnkName && resolvedDesktop) {
    await fs.unlink(path.join(resolvedDesktop, path.basename(record.desktopLnkName))).catch(() => {});
  }

  writeShortcutsStore(dataDir, list);
  return record;
}
