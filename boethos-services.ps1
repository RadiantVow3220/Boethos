# boethos-services.ps1 - 静默确保 llama-server(4B/0.8B/tuned) 与 boethos 本地服务在运行。
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$llama = $env:BOETHOS_LLAMA_EXE; if (-not $llama) { $llama = 'D:\AI\tools\llama.cpp\dist-b12722\llama-server.exe' }
$model = $env:BOETHOS_LLAMA_MODEL; if (-not $model) { $model = 'D:\AI\Models\qwen3.5-4b\Qwen3.5-4B-Q4_K_M.gguf' }
$tunedModel = $env:BOETHOS_TUNED_MODEL; if (-not $tunedModel) { $tunedModel = Join-Path $root 'train\out-boethos-v3-Q4_K_M.gguf' }
$handsModel = $env:BOETHOS_HANDS_MODEL; if (-not $handsModel) { $handsModel = 'D:\AI\Models\qwen3.5-0.8b\Qwen3.5-0.8B-Q4_K_M.gguf' }
$llamaPort = 11711
$tunedPort = 11714
$handsPort = 11710
$uiPort = 8787

function Test-Port {
  param([int]$Port)
  try {
    $r = Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 1
    return ($r.status -eq 'ok')
  } catch { return $false }
}
function Test-UiService {
  try {
    $r = Invoke-WebRequest "http://127.0.0.1:$uiPort/api/health" -TimeoutSec 1 -UseBasicParsing
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}
function Start-Llama {
  param([string]$Model, [int]$Port, [int]$Ctx, [int]$Tries)
  $slots = if ($Port -eq $handsPort) { 3 } else { 1 }
  $llamaArgs = @('-m', "`"$Model`"", '-ngl', '99', '-fa', 'on', '-c', "$Ctx", '--parallel', "$slots", '--host', '127.0.0.1', '--port', "$Port")
  if ($Port -eq $tunedPort -and $env:BOETHOS_QWEN4_ENABLED -ne '0' -and $env:BOETHOS_ROUTING -ne '0') {
    $llamaArgs += @('--sleep-idle-seconds', '20')
  }
  Start-Process -FilePath $llama -ArgumentList $llamaArgs -WindowStyle Hidden
  for ($i = 0; $i -lt $Tries; $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-Port $Port) { return $true }
  }
  return $false
}

if (-not (Test-Port $llamaPort)) { [void](Start-Llama $model $llamaPort 16384 240) }
$llamaOk = Test-Port $llamaPort

if (-not (Test-Port $handsPort)) { [void](Start-Llama $handsModel $handsPort 12288 120) }
$handsOk = Test-Port $handsPort

$tunedOk = $false
if (Test-Path $tunedModel) {
  if (-not (Test-Port $tunedPort)) { [void](Start-Llama $tunedModel $tunedPort 16384 240) }
  $tunedOk = Test-Port $tunedPort
}

# 启动守护进程而非预加载模型；已有 Ollama 监听时不替换，也不拉取权重。
if ($env:BOETHOS_ROUTING -ne '0' -and $env:BOETHOS_QWEN4_ENABLED -ne '0' -and
    (-not $env:BOETHOS_QWEN4_PORT -or $env:BOETHOS_QWEN4_PORT -eq '11434')) {
  $startQwen = 'D:\AI\Start-Qwen4.cmd'
  if (Test-Path -LiteralPath $startQwen -PathType Leaf) {
    try { $null = Invoke-RestMethod 'http://127.0.0.1:11434/api/version' -TimeoutSec 2 }
    catch {
      try { Start-Process -FilePath $startQwen -WindowStyle Hidden }
      catch { Write-Warning 'Optional Qwen4 service unavailable' }
    }
  }
}

if (-not (Test-UiService)) {
  $env:BOETHOS_UPSTREAM = "http://127.0.0.1:$llamaPort/v1/chat/completions"
  $env:BOETHOS_TUNED_UPSTREAM = if ($tunedOk) { "http://127.0.0.1:$tunedPort/v1/chat/completions" } else { $env:BOETHOS_UPSTREAM }
  Start-Process -FilePath 'node' -ArgumentList "`"$root\boethos-server.mjs`"" -WindowStyle Hidden
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 250
    if (Test-UiService) { break }
  }
}
$uiOk = Test-UiService

if (-not ($llamaOk -and $handsOk -and $uiOk)) {
  Write-Error "boethos services not ready (llama=$llamaOk hands=$handsOk tuned=$tunedOk ui=$uiOk)"
  exit 1
}
exit 0
