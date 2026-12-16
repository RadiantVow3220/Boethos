$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$port = 8787
$integrity = 'unknown'
try {
  $g = whoami /groups 2>$null | Select-String 'Mandatory Label'
  if ($g) { $integrity = ($g -split '\s{2,}')[2] }
} catch { }
$procId = $null
try {
  $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($conn) { $procId = $conn.OwningProcess }
} catch { }
if ($procId) { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 800 }
Start-Process -FilePath 'node' -ArgumentList ('"' + (Join-Path $root 'boethos-server.mjs') + '"') -WindowStyle Hidden
$ok = $false
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Milliseconds 250
  try { $r = Invoke-WebRequest "http://127.0.0.1:$port/api/health" -TimeoutSec 1 -UseBasicParsing; if ($r.StatusCode -eq 200) { $ok = $true; break } } catch { }
}
Write-Host ('boethos server restarted: ' + $ok + '  |  integrity: ' + $integrity)
if (-not $ok) { exit 1 }