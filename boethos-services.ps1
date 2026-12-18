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
$uiPort = if ($env:BOETHOS_PORT) { [int]$env:BOETHOS_PORT } else { 8787 }
if ($uiPort -lt 1 -or $uiPort -gt 65535) { throw 'Invalid BOETHOS_PORT' }

# 重载（Qwen4）低显存默认：让 Ollama 的 llama.cpp runner 把 MoE 专家权重放系统内存，
# 显存只放注意力/共享层与 KV。runner 与 boethos-server 都继承这里的变量；BOETHOS_QWEN4_CPU_MOE=0 可关闭。
if ($env:BOETHOS_QWEN4_CPU_MOE -eq '0') {
  $env:BOETHOS_QWEN4_CPU_MOE = '0'
  $env:LLAMA_ARG_CPU_MOE = '0'
} else {
  $env:BOETHOS_QWEN4_CPU_MOE = '1'
  $env:LLAMA_ARG_CPU_MOE = '1'
}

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
# 用 .NET Process.Start（UseShellExecute=false）启动后台进程：
# 不经过 ShellExecute，窗口脚本/后台任务里也不会被 Start-Process 卡住；子进程继承当前环境变量。
function Start-Detached {
  param([string]$FilePath, [string]$Arguments = '', [string]$WorkingDirectory = '', [hashtable]$ExtraEnv = @{})
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FilePath
  $psi.Arguments = $Arguments
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.WindowStyle = 'Hidden'
  if ($WorkingDirectory) { $psi.WorkingDirectory = $WorkingDirectory }
  foreach ($k in $ExtraEnv.Keys) { $psi.EnvironmentVariables[$k] = [string]$ExtraEnv[$k] }
  try {
    [System.Diagnostics.Process]::Start($psi) | Out-Null
    return $true
  } catch {
    Write-Warning ('启动失败：' + $FilePath + ' — ' + $_.Exception.Message)
    return $false
  }
}
function Start-Llama {
  param([string]$Model, [int]$Port, [int]$Ctx, [int]$Tries)
  $slots = if ($Port -eq $handsPort) { 3 } else { 1 }
  $llamaArgs = @('-m', "`"$Model`"", '-ngl', '99', '-fa', 'on', '-c', "$Ctx", '--parallel', "$slots", '--host', '127.0.0.1', '--port', "$Port")
  if ($Port -eq $tunedPort -and $env:BOETHOS_QWEN4_ENABLED -ne '0' -and $env:BOETHOS_ROUTING -ne '0') {
    $llamaArgs += @('--sleep-idle-seconds', '20')
  }
  [void](Start-Detached $llama ($llamaArgs -join ' ') $root)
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

# ===== 可选 Basalt 重载后端（NVIDIA Blackwell / RTX 50 系）=====
# BOETHOS_QWEN4_BACKEND=auto（默认）：检测到 Basalt 就启动/复用它，否则回退 Ollama。
# basalt：强制 Basalt（不可用时不回退，重载会明确报错）；ollama：只用 Ollama。
$qwenBackend = if ($env:BOETHOS_QWEN4_BACKEND) { $env:BOETHOS_QWEN4_BACKEND.Trim().ToLower() } else { 'auto' }
if ($qwenBackend -notin @('auto', 'ollama', 'basalt')) { $qwenBackend = 'auto' }
$basaltUrl = if ($env:BOETHOS_BASALT_URL) { $env:BOETHOS_BASALT_URL.TrimEnd('/') } else { 'http://127.0.0.1:8091' }
$basaltModel = if ($env:BOETHOS_BASALT_MODEL) { $env:BOETHOS_BASALT_MODEL } else { 'qwen4' }
$basaltExe = if ($env:BOETHOS_BASALT_EXE) { $env:BOETHOS_BASALT_EXE } else { 'D:\AI\tools\basalt-v0.8.0-windows-x64\basalt-v0.8.0-windows-x64\bin\basalt.exe' }
$basaltConfig = if ($env:BOETHOS_BASALT_CONFIG) { $env:BOETHOS_BASALT_CONFIG } else { 'D:\AI\tools\basalt-v0.8.0-windows-x64\qwen4-stq8.json' }
$basaltHome = if ($env:BOETHOS_BASALT_HOME) { $env:BOETHOS_BASALT_HOME } else { Join-Path $root 'tmp\basalt-home' }
$useBasalt = $false
function Test-Basalt {
  try {
    $r = Invoke-RestMethod ($basaltUrl + '/health') -TimeoutSec 2
    return ($r.service -eq 'basalt')
  } catch { return $false }
}
if ($qwenBackend -in @('auto', 'basalt') -and (Test-Path -LiteralPath $basaltExe -PathType Leaf) -and (Test-Path -LiteralPath $basaltConfig -PathType Leaf)) {
  if (-not (Test-Basalt)) {
    try {
      New-Item -ItemType Directory -Force -Path (Join-Path $basaltHome '.cache\basalt') | Out-Null
      $basaltRoot = Split-Path (Split-Path $basaltExe -Parent) -Parent
      $basaltArgs = 'serve --config "' + $basaltConfig + '" --lazy'
      [void](Start-Detached $basaltExe $basaltArgs $basaltRoot @{ USERPROFILE = $basaltHome; HOME = $basaltHome })
      for ($i = 0; $i -lt 120; $i++) {
        Start-Sleep -Milliseconds 500
        if (Test-Basalt) { break }
      }
    } catch { Write-Warning ('Basalt start failed: ' + $_.Exception.Message) }
  }
  if (Test-Basalt) { $useBasalt = $true }
}
if (-not $useBasalt -and $qwenBackend -eq 'auto' -and (Test-Basalt)) { $useBasalt = $true }
if ($useBasalt) {
  $env:BOETHOS_QWEN4_BACKEND = 'basalt'
  $env:BOETHOS_BASALT_URL = $basaltUrl
  $env:BOETHOS_BASALT_MODEL = $basaltModel
} elseif ($qwenBackend -eq 'basalt') {
  Write-Warning ('Basalt backend forced but unavailable: exe=' + $basaltExe + ' config=' + $basaltConfig + ' url=' + $basaltUrl)
  $env:BOETHOS_QWEN4_BACKEND = 'basalt'
  $env:BOETHOS_BASALT_URL = $basaltUrl
  $env:BOETHOS_BASALT_MODEL = $basaltModel
} else {
  $env:BOETHOS_QWEN4_BACKEND = 'ollama'
}

# 启动守护进程而非预加载模型；已有 Ollama 监听时不替换，也不拉取权重。
if ($env:BOETHOS_QWEN4_BACKEND -ne 'basalt' -and $env:BOETHOS_ROUTING -ne '0' -and $env:BOETHOS_QWEN4_ENABLED -ne '0' -and
    (-not $env:BOETHOS_QWEN4_PORT -or $env:BOETHOS_QWEN4_PORT -eq '11434')) {
  $startQwen = $env:BOETHOS_QWEN4_START
  if (-not $startQwen -or -not (Test-Path -LiteralPath $startQwen -PathType Leaf)) {
    $startQwen = @(
      (Join-Path $root 'Start-Qwen4.cmd'),
      'D:\AI\Start-Qwen4.cmd',
      'D:\AI\organized\other\Start-Qwen4.cmd'
    ) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
  }
  if ($startQwen -and (Test-Path -LiteralPath $startQwen -PathType Leaf)) {
    try { $null = Invoke-RestMethod 'http://127.0.0.1:11434/api/version' -TimeoutSec 2 }
    catch {
      try {
        $comspec = if ($env:ComSpec) { $env:ComSpec } else { 'cmd.exe' }
        [void](Start-Detached $comspec ('/d /s /c "' + $startQwen + '"') '')
      }
      catch { Write-Warning 'Optional Qwen4 service unavailable' }
    }
  } else {
    Write-Warning 'Start-Qwen4.cmd not found; start Ollama manually for 重载 (set LLAMA_ARG_CPU_MOE=1)'
  }
}

if (-not (Test-UiService)) {
  $env:BOETHOS_UPSTREAM = "http://127.0.0.1:$llamaPort/v1/chat/completions"
  $env:BOETHOS_TUNED_UPSTREAM = if ($tunedOk) { "http://127.0.0.1:$tunedPort/v1/chat/completions" } else { $env:BOETHOS_UPSTREAM }
  $nodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $nodeExe) { $nodeExe = 'node' }
  [void](Start-Detached $nodeExe ('"' + $root + '\boethos-server.mjs"') $root)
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
