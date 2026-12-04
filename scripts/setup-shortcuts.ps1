<#
.SYNOPSIS
  Generate local proxy launcher VBS scripts and Desktop shortcuts for Antigravity / Antigravity IDE.
.DESCRIPTION
  Automatically detects Node.js, the repository path, and installed Antigravity executables,
  writes launcher scripts into ~/.clash-proxy (or $env:CLASH_PROXY_DATA_DIR), and creates Desktop shortcuts.
#>
[CmdletBinding()]
param(
  [string]$NodePath,
  [string]$DataDir,
  [string]$AntigravityExe,
  [string]$AntigravityIdeExe,
  [switch]$PanelOnly
)

$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$panelScript = Join-Path $repoRoot 'src\panel-cli.mjs'
if (-not (Test-Path -LiteralPath $panelScript)) {
  throw "Cannot find panel-cli.mjs at: $panelScript"
}

if (-not $DataDir) {
  $DataDir = if ($env:CLASH_PROXY_DATA_DIR) { $env:CLASH_PROXY_DATA_DIR } else { Join-Path $HOME '.clash-proxy' }
}
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

if (-not $NodePath) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $NodePath = $cmd.Source }
}
if (-not $NodePath -or -not (Test-Path -LiteralPath $NodePath)) {
  throw 'Node.js (>= 20) was not found on PATH. Pass -NodePath "C:\path\to\node.exe".'
}

function Find-FirstExisting([string[]]$Candidates) {
  foreach ($p in $Candidates) {
    if ($p -and (Test-Path -LiteralPath $p)) { return $p }
  }
  return $null
}

if (-not $AntigravityExe) {
  $AntigravityExe = Find-FirstExisting @(
    (Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe'),
    (Join-Path $env:ProgramFiles 'Antigravity\Antigravity.exe')
  )
}

if (-not $AntigravityIdeExe) {
  $AntigravityIdeExe = Find-FirstExisting @(
    (Join-Path $env:LOCALAPPDATA 'Programs\Antigravity IDE\Antigravity IDE.exe'),
    (Join-Path $env:ProgramFiles 'Antigravity IDE\Antigravity IDE.exe'),
    'E:\Antigravity IDE\Antigravity IDE.exe',
    'D:\Antigravity IDE\Antigravity IDE.exe'
  )
}

$commonHelpers = @'
Function ReadJsonInt(filePath, keyName)
  ReadJsonInt = 0
  Set fso = CreateObject("Scripting.FileSystemObject")
  If Not fso.FileExists(filePath) Then Exit Function
  Set f = fso.OpenTextFile(filePath, 1, False)
  content = f.ReadAll
  f.Close
  Set re = New RegExp
  re.Pattern = """" & keyName & """\s*:\s*(\d+)"
  Set matches = re.Execute(content)
  If matches.Count > 0 Then
    ReadJsonInt = CLng(matches(0).SubMatches(0))
  End If
End Function

Function ReadJsonStr(filePath, keyName)
  ReadJsonStr = ""
  Set fso = CreateObject("Scripting.FileSystemObject")
  If Not fso.FileExists(filePath) Then Exit Function
  Set f = fso.OpenTextFile(filePath, 1, False)
  content = f.ReadAll
  f.Close
  Set re = New RegExp
  re.Pattern = """" & keyName & """\s*:\s*""([^""]+)"""
  Set matches = re.Execute(content)
  If matches.Count > 0 Then
    ReadJsonStr = matches(0).SubMatches(0)
  End If
End Function

Function IsPidRunning(pid)
  IsPidRunning = False
  If pid <= 0 Then Exit Function
  On Error Resume Next
  Set wmi = GetObject("winmgmts:\\.\root\cimv2")
  Set procs = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE ProcessId = " & CStr(pid))
  If procs.Count > 0 Then IsPidRunning = True
  On Error GoTo 0
End Function

Function EnsureProxyRunning(dataDir, nodeExe, panelScript)
  runtimeFile = dataDir & "\runtime.json"
  pid = ReadJsonInt(runtimeFile, "pid")
  port = ReadJsonInt(runtimeFile, "inboundPort")
  If port > 0 And IsPidRunning(pid) Then
    EnsureProxyRunning = port
    Exit Function
  End If

  Set fso = CreateObject("Scripting.FileSystemObject")
  If fso.FileExists(runtimeFile) Then
    On Error Resume Next
    fso.DeleteFile runtimeFile, True
    On Error GoTo 0
  End If

  Set sh = CreateObject("WScript.Shell")
  sh.Run """" & nodeExe & """ """ & panelScript & """", 0, False

  For i = 1 To 50
    WScript.Sleep 100
    port = ReadJsonInt(runtimeFile, "inboundPort")
    pid = ReadJsonInt(runtimeFile, "pid")
    If port > 0 And IsPidRunning(pid) Then
      EnsureProxyRunning = port
      Exit Function
    End If
  Next

  p = ReadJsonInt(dataDir & "\panel.json", "listenPort")
  If p > 0 Then
    EnsureProxyRunning = p
  Else
    EnsureProxyRunning = 7897
  End If
End Function
'@

$desktop = [Environment]::GetFolderPath('Desktop')
$wsh = New-Object -ComObject WScript.Shell

# 1. Panel shortcut
$openPanelVbs = @"
$commonHelpers

dataDir = "$DataDir"
nodeExe = "$NodePath"
panelScript = "$panelScript"
Call EnsureProxyRunning(dataDir, nodeExe, panelScript)
panelUrl = ReadJsonStr(dataDir & "\runtime.json", "panelUrl")
If panelUrl = "" Then panelUrl = "http://127.0.0.1:7898/"

Set sh = CreateObject("WScript.Shell")
sh.Run panelUrl, 1, False
"@

$openPanelVbsPath = Join-Path $DataDir 'open-panel.vbs'
Set-Content -Path $openPanelVbsPath -Value $openPanelVbs -Encoding Unicode

$panelLnk = $wsh.CreateShortcut((Join-Path $desktop 'Clash Proxy 面板.lnk'))
$panelLnk.TargetPath = 'wscript.exe'
$panelLnk.Arguments = "`"$openPanelVbsPath`""
$panelLnk.IconLocation = 'shell32.dll,13'
$panelLnk.Save()
Write-Output "Created shortcut: $(Join-Path $desktop 'Clash Proxy 面板.lnk')"

if ($PanelOnly) {
  exit 0
}

function New-AppProxyShortcut([string]$ShortcutName, [string]$VbsName, [string]$ExePath) {
  if (-not $ExePath -or -not (Test-Path -LiteralPath $ExePath)) {
    Write-Warning "Skipped ${ShortcutName}: executable not found."
    return
  }

  $appVbs = @"
$commonHelpers

dataDir = "$DataDir"
nodeExe = "$NodePath"
panelScript = "$panelScript"
port = EnsureProxyRunning(dataDir, nodeExe, panelScript)
proxyUrl = "http://127.0.0.1:" & CStr(port)

Set sh = CreateObject("WScript.Shell")
Set env = sh.Environment("PROCESS")
env("HTTP_PROXY") = proxyUrl
env("HTTPS_PROXY") = proxyUrl
env("NO_PROXY") = "localhost,127.0.0.1,::1"
sh.Run """$ExePath"" --proxy-server=" & proxyUrl, 1, False
"@

  $vbsPath = Join-Path $DataDir $VbsName
  Set-Content -Path $vbsPath -Value $appVbs -Encoding Unicode

  $lnkPath = Join-Path $desktop "$ShortcutName.lnk"
  $lnk = $wsh.CreateShortcut($lnkPath)
  $lnk.TargetPath = 'wscript.exe'
  $lnk.Arguments = "`"$vbsPath`""
  $lnk.WorkingDirectory = Split-Path -Parent $ExePath
  $lnk.IconLocation = "$ExePath,0"
  $lnk.Save()
  Write-Output "Created shortcut: $lnkPath -> $ExePath"
}

New-AppProxyShortcut -ShortcutName 'Antigravity' -VbsName 'start-antigravity.vbs' -ExePath $AntigravityExe
New-AppProxyShortcut -ShortcutName 'Antigravity IDE' -VbsName 'start-antigravity-ide.vbs' -ExePath $AntigravityIdeExe
