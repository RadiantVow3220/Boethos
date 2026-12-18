# boethos-open.ps1 - 启动本地服务并打开应用窗口。
# 生命周期：通过 boethos.lnk / boethos-ui.cmd 启动时，把本次新增的服务 PID 写入状态文件；
# 关闭最后一个应用窗口后，服务端（BOETHOS_LIFECYCLE=1）会自动停止这些服务并退出。
# 手动直接运行 node boethos-server.mjs 不受影响。
param([switch]$CheckOnly)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

if ($CheckOnly) {
  & "$root\boethos-services.ps1"
  if ($LASTEXITCODE -ne 0) { Write-Warning 'boethos services not fully ready'; exit 1 }
  Write-Output 'services ready'
  exit 0
}

$basaltUrl = if ($env:BOETHOS_BASALT_URL) { $env:BOETHOS_BASALT_URL } else { 'http://127.0.0.1:8091' }
$basaltPort = 8091
try { $basaltUri = [uri]$basaltUrl; if ($basaltUri.Port -gt 0) { $basaltPort = $basaltUri.Port } } catch { }
$uiPort = if ($env:BOETHOS_PORT) { [int]$env:BOETHOS_PORT } else { 8787 }
if ($uiPort -lt 1 -or $uiPort -gt 65535) { throw 'Invalid BOETHOS_PORT' }
$uiUrl = "http://127.0.0.1:$uiPort"
$ports = @(11711, 11710, 11714, 11434, $uiPort, $basaltPort) | Sort-Object -Unique
$stateDir = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'boethos' } else { Join-Path $root 'tmp' }
$statePath = Join-Path $stateDir 'lifecycle.json'

function Get-PortPid([int]$port) {
  try {
    $c = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction Stop | Select-Object -First 1
    if ($c) { return [int]$c.OwningProcess }
  } catch { }
  return 0
}

$before = @{}
foreach ($p in $ports) { $before[$p] = Get-PortPid $p }

$env:BOETHOS_LIFECYCLE = '1'
$env:BOETHOS_LIFECYCLE_STATE = $statePath
& "$root\boethos-services.ps1"
if ($LASTEXITCODE -ne 0) { Write-Warning 'boethos services not fully ready, opening UI anyway' }

# 如果 Ollama 之前没在跑、这次由 Start-Qwen4.cmd 拉起，稍等它监听，这样关闭窗口时也能一起停掉。
if ($before[11434] -eq 0) {
  for ($i = 0; $i -lt 20; $i++) {
    if ((Get-PortPid 11434) -ne 0) { break }
    Start-Sleep -Milliseconds 300
  }
}

# 记录本次使用的端口进程（与旧记录合并，按 PID 去重；服务端退出时读取此文件停止服务）。
# 11710/11711/11714 是 boethos 的模型端口：即使启动前已在运行也纳入（例如上一次没清理干净、
# 开机自启或快速双击启动器造成的竞态），保证关窗后不会留下 llama-server。
# 11434 可能被其它应用共用，只记录本次由无到有启动的 Ollama。
# Basalt（可选重载后端，默认端口 8091）同样只记录本次启动的进程；你自己先开的 Basalt 不会因关窗被杀。
$adoptPorts = @(11711, 11710, 11714)
$owned = @()
foreach ($p in $ports) {
  $cur = Get-PortPid $p
  if ($cur -eq 0) { continue }
  if (($adoptPorts -contains $p) -or $before[$p] -eq 0) {
    $proc = Get-Process -Id $cur -ErrorAction SilentlyContinue
    $owned += [pscustomobject]@{ pid = $cur; port = $p; name = if ($proc) { $proc.ProcessName } else { '' } }
  }
}
$startedUi = ($before[$uiPort] -eq 0) -and ((Get-PortPid $uiPort) -ne 0)

function Stop-Owned {
  foreach ($o in $owned) {
    try { Stop-Process -Id ([int]$o.pid) -Force -ErrorAction SilentlyContinue } catch { }
  }
  try { Remove-Item -LiteralPath $statePath -ErrorAction SilentlyContinue } catch { }
}

if ($owned.Count -gt 0) {
  try {
    $all = @()
    if (Test-Path -LiteralPath $statePath) {
      try {
        $old = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($o in @($old.owned)) {
          if ($o -and $o.pid -and (Get-Process -Id ([int]$o.pid) -ErrorAction SilentlyContinue)) { $all += $o }
        }
      } catch { }
    }
    foreach ($o in $owned) {
      $dup = $all | Where-Object { [int]$_.pid -eq [int]$o.pid } | Select-Object -First 1
      if (-not $dup) { $all += $o }
    }
    New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
    $json = @{ owned = @($all); createdAt = (Get-Date).ToString('o') } | ConvertTo-Json -Depth 5
    [IO.File]::WriteAllText($statePath, $json, (New-Object Text.UTF8Encoding($false)))
  } catch {
    Write-Warning ('无法写入生命周期状态：' + $_.Exception.Message)
  }
}

$edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
if (-not (Test-Path $edge)) {
  $cmd = Get-Command msedge -ErrorAction SilentlyContinue
  if ($cmd) { $edge = $cmd.Source } else {
    if ($startedUi) { Stop-Owned }
    Write-Error 'Microsoft Edge not found'
    exit 1
  }
}

Start-Process -FilePath $edge -ArgumentList "--app=$uiUrl", "--window-size=1360,900"

# 确认界面至少连上过一次；之后由服务端在最后一个界面断开后清理本次启动的服务。
for ($i = 0; $i -lt 60; $i++) {
  try {
    $st = Invoke-RestMethod "$uiUrl/api/ui/status" -TimeoutSec 2
    if ($st -and $st.active -gt 0) { exit 0 }
  } catch { }
  Start-Sleep -Milliseconds 500
}

# 30 秒内没有任何界面连接（例如浏览器没打开）：若本次启动了服务，就清理掉，避免留下僵尸进程。
if ($startedUi) {
  Write-Warning 'boethos UI did not connect within 30s, stopping services'
  Stop-Owned
}
exit 0
