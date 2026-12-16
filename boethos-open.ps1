# boethos-open.ps1 - 确保后台服务（llama-server + UI 服务）就绪，再用 Edge 应用模式打开窗口。
param([switch]$CheckOnly)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

& "$root\boethos-services.ps1"
if ($LASTEXITCODE -ne 0) { Write-Warning 'boethos services not fully ready, opening UI anyway' }

if ($CheckOnly) {
  Write-Output 'services ready'
  exit 0
}

$edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
if (-not (Test-Path $edge)) {
  $cmd = Get-Command msedge -ErrorAction SilentlyContinue
  if ($cmd) { $edge = $cmd.Source } else { Write-Error 'Microsoft Edge not found'; exit 1 }
}

Start-Process -FilePath $edge -ArgumentList "--app=http://127.0.0.1:8787", "--window-size=1360,900"
