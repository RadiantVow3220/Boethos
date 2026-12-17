# boethos-ps.ps1 - boethos 的 PowerShell 命令执行器（白名单）。
# 优先用程序化方式完成任务，避免坐标点击误点；只放行只读命令和少量启动命令。
param(
  [string]$Command,
  [string]$OutFile
)

$ErrorActionPreference = 'Stop'
$result = @{ ok = $false; command = $Command }
$workspace = if ($env:BOETHOS_WORKSPACE) { $env:BOETHOS_WORKSPACE } else { 'D:\AI' }
$workspaceNorm = ([IO.Path]::GetFullPath($workspace)).TrimEnd('\')
$workspaceRe = [regex]::Escape($workspaceNorm)

try {
  if ([string]::IsNullOrWhiteSpace($Command)) { throw 'empty command' }
  if ($Command.Length -gt 300) { throw 'command too long' }
  if ($Command -match '[;|&><`]' -or $Command -match '\$\(') { throw 'chaining/redirect not allowed' }

  $blocked = '(?i)\b(remove|set|stop|restart|format|invoke|reg|del|rd|taskkill|shutdown|schtasks|net|sc|icacls|takeown|diskpart|bcdedit|vssadmin|mountvol|wevtutil|powershell)\b'
  if ($Command -match $blocked) { throw 'command not in allowlist' }

  $m = [regex]::Match($Command, '^(Get-[A-Za-z]+|Test-Path|Resolve-Path|Copy-Item|Move-Item|Rename-Item|New-Item|Start-Process)\b(.*)$')
  if (-not $m.Success) { throw 'command not in allowlist (Get-*/Test-Path/Resolve-Path/Copy/Move/Rename/New-Item/Start-Process)' }

  if ($Command -match '(?i)(copy-item|move-item|rename-item|new-item|get-childitem|get-content)') {
    $paths = [regex]::Matches($Command, '(?i)[a-z]:[\\/][^\s''"]+') | ForEach-Object { $_.Value }
    if ($paths.Count -eq 0) { throw 'file operations need an absolute path under the workspace' }
    foreach ($pp in $paths) {
      $norm = $pp -replace '/', '\'
      if ($norm -notmatch ('(?i)^' + $workspaceRe + '(\\|$)')) { throw "path outside workspace: $pp" }
    }
  }

  if ($m.Groups[1].Value -ieq 'Start-Process') {
    $app = $m.Groups[2].Value.Trim().Trim('"')
    if ($app -match '(?i)^https?://') {
      # 允许用默认浏览器打开网址
    }
    else {
      $app = $app -replace '(?i)\.exe$', ''
      if ($app -notmatch '(?i)^(notepad|calc|mspaint|explorer|winver|charmap|msedge|chrome|firefox|cloudmusic|wechat|qq|code|vlc)$') { throw 'app not in whitelist' }
    }
  }

  $output = & ([scriptblock]::Create($Command)) 2>&1 | Out-String
  if ($output.Length -gt 4000) { $output = $output.Substring(0, 4000) }
  $result.ok = $true
  $result.output = $output
}
catch { $result.error = $_.Exception.Message }

$json = $result | ConvertTo-Json -Compress
if ($OutFile) { [System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false))) }
$json
