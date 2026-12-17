# boethos 全自动安装：llama.cpp、基础模型 + v3、以及重载后端（Basalt 或 Ollama/Qwen4）。
# 默认按当前分支和 GPU 自动选择：basalt 分支 + Blackwell -> Basalt；否则 -> Ollama。
# 用法示例：
#   powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -Backend ollama
#   powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -SkipQwen4 -NoPersistEnv
param(
  [ValidateSet('auto', 'basalt', 'ollama')] [string]$Backend = 'auto',
  [string]$InstallRoot = 'D:\AI',
  [switch]$SkipLlamaCpp,
  [switch]$SkipModels,
  [switch]$SkipBasalt,
  [switch]$SkipBasaltModel,
  [switch]$SkipOllama,
  [switch]$SkipQwen4,
  [switch]$NoPersistEnv,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$InstallRoot = [IO.Path]::GetFullPath($InstallRoot)
$modelsRoot = Join-Path $InstallRoot 'Models'
$toolsRoot = Join-Path $InstallRoot 'tools'
$llamaDl = Join-Path $toolsRoot 'llama.cpp\dl'
$llamaRoot = Join-Path $toolsRoot 'llama.cpp\dist-b12722'
$llamaExe = Join-Path $llamaRoot 'llama-server.exe'
$baseModel = Join-Path $modelsRoot 'qwen3.5-4b\Qwen3.5-4B-Q4_K_M.gguf'
$handsModel = Join-Path $modelsRoot 'qwen3.5-0.8b\Qwen3.5-0.8B-Q4_K_M.gguf'
$tunedModel = Join-Path $root 'train\out-boethos-v3-Q4_K_M.gguf'
$basaltBase = Join-Path $toolsRoot 'basalt-v0.8.0-windows-x64'
$basaltRoot = Join-Path $basaltBase 'basalt-v0.8.0-windows-x64'
$basaltExe = Join-Path $basaltRoot 'bin\basalt.exe'
$basaltConfig = Join-Path $basaltBase 'qwen4-stq8.json'
$basaltModel = Join-Path $basaltBase 'models\Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt'
$ollamaRoot = Join-Path $toolsRoot 'ollama-04022'
$ollamaExe = Join-Path $ollamaRoot 'ollama.exe'
$qwenProfile = Join-Path $modelsRoot 'Qwen4-local'
$startQwen = Join-Path $InstallRoot 'Start-Qwen4.cmd'
$basaltModelSha = '7479a2b8cad09a63312976c144fd13777f98747ab4bb749369c2ee0bf977c5c9'
$curl = Get-Command curl.exe -ErrorAction SilentlyContinue

function Write-Step([string]$Text) { Write-Output ('=== ' + $Text + ' ===') }
function Write-Info([string]$Text) { Write-Output ('  ' + $Text) }
function Write-Warn([string]$Text) { Write-Warning $Text }

function Test-Sha([string]$Path, [string]$Sha) {
  if (-not $Sha) { return $true }
  if (-not (Test-Path -LiteralPath $Path)) { return $false }
  return ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -eq $Sha.ToUpperInvariant())
}

function Get-RemoteFile([string]$Url, [string]$Dest, [string]$Sha = '') {
  if (Test-Path -LiteralPath $Dest) {
    if (Test-Sha $Dest $Sha) { Write-Info ('已存在，跳过：' + $Dest); return }
    Write-Info ('现有文件校验不符，重新下载：' + $Dest)
    Remove-Item -LiteralPath $Dest -Force
  }
  $parent = Split-Path -Parent $Dest
  if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
  $tmp = $Dest + '.downloading'
  Write-Info ('下载：' + $Url)
  if (Test-Path -LiteralPath $tmp) {
    Write-Info '发现未完成下载，尝试续传。'
    & $curl.Source -L --fail --retry 3 --retry-delay 3 --progress-bar -C - -o $tmp $Url
  } else {
    & $curl.Source -L --fail --retry 3 --retry-delay 3 --progress-bar -o $tmp $Url
  }
  if ($LASTEXITCODE -ne 0) {
    throw ('下载失败（curl exit ' + $LASTEXITCODE + '）：' + $Url + '；半成品保留在 ' + $tmp + '，重新运行本脚本可续传。')
  }
  if (-not (Test-Sha $tmp $Sha)) {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    throw ('SHA-256 校验失败：' + $Url)
  }
  Move-Item -LiteralPath $tmp -Destination $Dest -Force
  Write-Info ('完成：' + $Dest)
}

function Expand-ZipTo([string]$Zip, [string]$Dest) {
  New-Item -ItemType Directory -Force -Path $Dest | Out-Null
  Expand-Archive -LiteralPath $Zip -DestinationPath $Dest -Force
}

function Start-Detached([string]$FilePath, [string]$Arguments, [string]$WorkingDirectory, [hashtable]$ExtraEnv = @{}) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FilePath
  $psi.Arguments = $Arguments
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.WindowStyle = 'Hidden'
  if ($WorkingDirectory) { $psi.WorkingDirectory = $WorkingDirectory }
  foreach ($k in $ExtraEnv.Keys) { $psi.EnvironmentVariables[$k] = [string]$ExtraEnv[$k] }
  [System.Diagnostics.Process]::Start($psi) | Out-Null
}

function Set-UserEnv([string]$Name, [string]$Value) {
  if ($NoPersistEnv) { return }
  [Environment]::SetEnvironmentVariable($Name, $Value, 'User')
  Set-Item -Path ('Env:' + $Name) -Value $Value
}

function Get-OllamaTags {
  try {
    return Invoke-RestMethod 'http://127.0.0.1:11434/api/tags' -TimeoutSec 3
  } catch { return $null }
}

function Resolve-Uv {
  $u = Get-Command uv -ErrorAction SilentlyContinue
  if ($u) { return $u.Source }
  $uvDir = Join-Path $toolsRoot 'uv'
  $uvZip = Join-Path $uvDir 'uv-x86_64-pc-windows-msvc.zip'
  Get-RemoteFile 'https://github.com/astral-sh/uv/releases/download/0.13.17/uv-x86_64-pc-windows-msvc.zip' $uvZip
  Expand-ZipTo $uvZip $uvDir
  $found = Get-ChildItem -LiteralPath $uvDir -Recurse -Filter 'uv.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $found) { throw 'uv 安装后未找到 uv.exe' }
  return $found.FullName
}

if ($root -and -not (Test-Path -LiteralPath (Join-Path $root 'boethos-services.ps1'))) {
  throw ('脚本不在 boethos 仓库内：' + $root)
}

# 基础环境检查
Write-Step '环境检查'
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw '未找到 Node.js 22+；请先安装：https://nodejs.org/' }
$nodeVer = (& node --version).Trim()
$nodeMajor = 0
if ($nodeVer -match '^v(\d+)') { $nodeMajor = [int]$Matches[1] }
if ($nodeMajor -lt 22) { throw ('Node.js 版本过低：' + $nodeVer + '，需要 22+：https://nodejs.org/') }
Write-Info ('Node ' + $nodeVer)

if (-not $curl) { throw '未找到 curl.exe（Windows 10/11 自带；请确认 PATH）' }

$branch = ''
try {
  $branch = (& git -C $root rev-parse --abbrev-ref HEAD 2>$null)
  if ($LASTEXITCODE -ne 0) { $branch = '' }
} catch { $branch = '' }

$basaltSupported = (Test-Path -LiteralPath (Join-Path $root 'docs\BASALT.md')) -and
  [bool](Select-String -LiteralPath (Join-Path $root 'boethos-services.ps1') -Pattern 'BOETHOS_BASALT_EXE' -Quiet -ErrorAction SilentlyContinue)

$gpuName = ''
$compute = ''
$isBlackwell = $false
$smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if ($smi) {
  try {
    $g = & $smi.Source --query-gpu=name,compute_cap --format=csv,noheader 2>$null | Select-Object -First 1
    if ($g) {
      $parts = ($g -split ',')
      if ($parts.Count -ge 2) { $gpuName = $parts[0].Trim(); $compute = $parts[1].Trim(); $isBlackwell = ($compute -match '^12\.') }
    }
  } catch { }
}

$chosen = $Backend
if ($chosen -eq 'auto') {
  if ($basaltSupported -and ($isBlackwell -or (Test-Path -LiteralPath $basaltExe))) { $chosen = 'basalt' } else { $chosen = 'ollama' }
}
if ($chosen -eq 'basalt') {
  if (-not $basaltSupported) { throw '当前分支不支持 Basalt。请 git switch basalt，或使用 -Backend ollama。' }
  if (-not $isBlackwell -and -not (Test-Path -LiteralPath $basaltExe)) {
    throw ('Basalt 只支持 NVIDIA Blackwell（compute 12.x）。本机检测到：' + $gpuName + ' / ' + $compute + '；请使用 -Backend ollama。')
  }
  if (-not $isBlackwell) { Write-Warn ('检测到非 Blackwell GPU（' + $gpuName + ' / ' + $compute + '），但已有 Basalt 安装，继续。') }
}

Write-Info ('分支：' + $(if ($branch) { $branch } else { '(未知/无 git)' }))
Write-Info ('GPU：' + $(if ($gpuName) { $gpuName + ' (compute ' + $compute + ')' } else { '未检测到 NVIDIA GPU（nvidia-smi 不可用）' }))
Write-Info ('重载后端：' + $chosen + $(if ($Backend -eq 'auto') { '（自动选择）' } else { '（手动指定）' }))
Write-Info ('安装根目录：' + $InstallRoot)

# 磁盘空间预估（按缺失的模型粗略计算）
$rootDrive = ([IO.Path]::GetPathRoot($InstallRoot)).TrimEnd('\').TrimEnd(':')
$drive = Get-PSDrive -Name $rootDrive -ErrorAction SilentlyContinue
if ($drive) {
  $freeGB = [math]::Round($drive.Free / 1GB, 1)
  $needGB = 0
  if ($chosen -eq 'basalt' -and ((-not (Test-Path -LiteralPath $basaltExe)) -or (-not (Test-Path -LiteralPath $basaltModel)))) { $needGB += 27 }
  if ($chosen -eq 'ollama' -and ((-not $SkipOllama) -and (-not $SkipQwen4)) -and (-not (Test-Path -LiteralPath (Join-Path $qwenProfile 'weights\manifests\registry.ollama.ai\library\qwen4\35b-a3b-q4_K_M')))) { $needGB += 37 }
  if (-not $SkipModels) {
    foreach ($f in @($baseModel, $handsModel, $tunedModel)) { if (-not (Test-Path -LiteralPath $f)) { $needGB += 3 } }
  }
  Write-Info ('磁盘可用：' + $freeGB + ' GB' + $(if ($needGB -gt 0) { '；预计还需约 ' + $needGB + ' GB' } else { '' }))
  if ($needGB -gt 0 -and $freeGB -lt ($needGB + 4)) { throw ('磁盘空间不足：预计需要约 ' + ($needGB + 4) + ' GB，可用 ' + $freeGB + ' GB。') }
} else {
  Write-Warn ('无法读取安装盘 ' + $rootDrive + ' 的剩余空间')
}

if ($DryRun) {
  Write-Step 'DryRun：将执行以下步骤'
  Write-Info ('llama.cpp b12722 -> ' + $llamaRoot + $(if ($SkipLlamaCpp) { '（已跳过）' } else { '' }))
  Write-Info ('基础模型 + v3 -> ' + $modelsRoot + ' / ' + $tunedModel + $(if ($SkipModels) { '（已跳过）' } else { '' }))
  if ($chosen -eq 'basalt') {
    Write-Info ('Basalt v0.8.0 -> ' + $basaltRoot + $(if ($SkipBasalt) { '（已跳过）' } else { '' }))
    Write-Info ('Qwen4 STQ-2.500bpw-8GB -> ' + $basaltModel + $(if ($SkipBasaltModel) { '（已跳过）' } else { '' }))
    Write-Info ('配置 -> ' + $basaltConfig)
  } else {
    Write-Info ('Ollama v0.40.22 -> ' + $ollamaRoot + $(if ($SkipOllama) { '（已跳过）' } else { '' }))
    Write-Info ('Qwen4 Ollama 模型 -> ollama pull qwen4:35b-a3b-q4_K_M' + $(if ($SkipQwen4) { '（已跳过）' } else { '' }))
    Write-Info ('启动脚本 -> ' + $startQwen)
  }
  Write-Info 'DryRun 结束：未下载、未修改任何文件。'
  return
}

# 1. llama.cpp
Write-Step '1/4 llama.cpp (b12722, CUDA 13.5)'
if ($SkipLlamaCpp) {
  Write-Info '已跳过（-SkipLlamaCpp）'
} elseif (Test-Path -LiteralPath $llamaExe) {
  Write-Info ('已存在：' + $llamaExe)
} else {
  $zip1 = Join-Path $llamaDl 'llama-b12722-bin-win-cuda-13.5-x64.zip'
  $zip2 = Join-Path $llamaDl 'cudart-llama-bin-win-cuda-13.5-x64.zip'
  Get-RemoteFile 'https://github.com/ggml-org/llama.cpp/releases/download/b12722/llama-b12722-bin-win-cuda-13.5-x64.zip' $zip1 '917b602efa78fcb4f8c6f34e0cb65e0d31aacc50a86c54508d8caa4b7698c563'
  Get-RemoteFile 'https://github.com/ggml-org/llama.cpp/releases/download/b12722/cudart-llama-bin-win-cuda-13.5-x64.zip' $zip2 'c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba'
  Expand-ZipTo $zip1 $llamaRoot
  Expand-ZipTo $zip2 $llamaRoot
  if (-not (Test-Path -LiteralPath $llamaExe)) { throw ('llama.cpp 解压后未找到 llama-server.exe：' + $llamaRoot) }
  Write-Info ('已安装：' + $llamaExe)
}

# 2. 基础模型 + v3
Write-Step '2/4 基础模型 + boethos v3'
if ($SkipModels) {
  Write-Info '已跳过（-SkipModels）'
} else {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'scripts\download-models.ps1') -ModelsRoot $modelsRoot -TunedPath $tunedModel
  if ($LASTEXITCODE -ne 0) { throw '模型下载失败（download-models.ps1）' }
}

# 3. 重载后端
if ($chosen -eq 'basalt') {
  Write-Step '3/4 Basalt v0.8.0 + Qwen4 STQ-8GB'
  if ($SkipBasalt) {
    Write-Info '已跳过（-SkipBasalt）'
  } else {
    if (-not (Test-Path -LiteralPath $basaltExe)) {
      $bzip = Join-Path $toolsRoot 'basalt-v0.8.0-windows-x64.zip'
      Get-RemoteFile 'https://github.com/jesdga95/basalt/releases/download/v0.8.0/basalt-v0.8.0-windows-x64.zip' $bzip '2fdcc6b2a0644152b075539fbabb11671398afb20a45163283024eed8b5a26bd'
      Expand-ZipTo $bzip $basaltBase
      if (-not (Test-Path -LiteralPath $basaltExe)) { throw ('Basalt 解压后未找到 bin\basalt.exe：' + $basaltExe) }
      Write-Info ('已安装：' + $basaltExe)
    } else {
      Write-Info ('已存在：' + $basaltExe)
    }

    # CUDA 13 cuBLAS / cudart：从 llama.cpp 或 Ollama 的 cuda_v13 复制；没有就下载 cudart 包。
    $cudaSrc = $null
    foreach ($cand in @($llamaRoot, (Join-Path $ollamaRoot 'lib\ollama\cuda_v13'))) {
      if ((Test-Path -LiteralPath (Join-Path $cand 'cublas64_13.dll')) -and (Test-Path -LiteralPath (Join-Path $cand 'cublasLt64_13.dll'))) { $cudaSrc = $cand; break }
    }
    if (-not $cudaSrc) {
      $cudartZip = Join-Path $llamaDl 'cudart-llama-bin-win-cuda-13.5-x64.zip'
      Get-RemoteFile 'https://github.com/ggml-org/llama.cpp/releases/download/b12722/cudart-llama-bin-win-cuda-13.5-x64.zip' $cudartZip 'c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba'
      $cudaSrc = Join-Path $toolsRoot 'llama.cpp\cuda-runtime'
      Expand-ZipTo $cudartZip $cudaSrc
    }
    foreach ($dll in @('cublas64_13.dll', 'cublasLt64_13.dll', 'cudart64_13.dll')) {
      $src = Join-Path $cudaSrc $dll
      $dst = Join-Path $basaltRoot ('bin\' + $dll)
      if ((Test-Path -LiteralPath $src) -and -not (Test-Path -LiteralPath $dst)) {
        Copy-Item -LiteralPath $src -Destination $dst -Force
        Write-Info ('CUDA DLL -> ' + $dst)
      }
    }
    if (-not (Test-Path -LiteralPath (Join-Path $basaltRoot 'bin\cublas64_13.dll')) -or -not (Test-Path -LiteralPath (Join-Path $basaltRoot 'bin\cublasLt64_13.dll'))) {
      throw '缺少 CUDA 13 的 cublas64_13.dll / cublasLt64_13.dll。请安装 CUDA 13，或先运行本脚本安装 llama.cpp，再重试。'
    }

    if (-not (Test-Path -LiteralPath (Join-Path $basaltRoot '.venv\Scripts\python.exe'))) {
      $uvExe = Resolve-Uv
      Write-Info ('uv sync（' + $basaltRoot + '）...')
      Push-Location $basaltRoot
      try { & $uvExe sync; $syncCode = $LASTEXITCODE } finally { Pop-Location }
      if ($syncCode -ne 0) { throw 'Basalt 的 uv sync 失败' }
    } else {
      Write-Info 'Basalt Python 环境已存在，跳过 uv sync。'
    }

    if ($SkipBasaltModel) {
      Write-Info '已跳过 STQ 模型包下载（-SkipBasaltModel）'
    } else {
      Write-Info '下载 Qwen4 STQ-2.500bpw-8GB（24.68 GiB，可续传；请耐心等待）...'
      Get-RemoteFile 'https://huggingface.co/florian862-art/Qwen4-35B-A3B-STQ-Basalt/resolve/main/Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt' $basaltModel $basaltModelSha
    }

    $configText = @'
{
  "version": 2,
  "models": [{
    "model": "models/Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt",
    "alias": "qwen4",
    "gpu": "0",
    "max-context": 32768,
    "kv": "nvfp4",
    "drafter": "mtp",
    "ple-io": "direct",
    "vision": "dynamic"
  }],
  "engine": { "vram-reserve-mib": 1024 },
  "server": { "host": "127.0.0.1", "port": 8091 }
}
'@
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $basaltConfig) | Out-Null
    [IO.File]::WriteAllText($basaltConfig, $configText, (New-Object Text.UTF8Encoding($false)))
    Write-Info ('配置已写入：' + $basaltConfig)

    Write-Info '运行 basalt doctor ...'
    $docTmp = Join-Path $env:TEMP ('basalt-doctor-' + [guid]::NewGuid().ToString('N') + '.log')
    Push-Location $basaltRoot
    try { & cmd.exe /c ('"' + $basaltExe + '" doctor > "' + $docTmp + '" 2>&1') | Out-Null } finally { Pop-Location }
    $doctorText = ''
    if (Test-Path -LiteralPath $docTmp) {
      $doctorText = [string](Get-Content -LiteralPath $docTmp -Raw -Encoding UTF8)
      Remove-Item -LiteralPath $docTmp -Force -ErrorAction SilentlyContinue
    }
    if ($doctorText.Trim()) { Write-Output $doctorText.TrimEnd() }
    if ($doctorText -match 'no problems') { Write-Info 'basalt doctor：未发现问题' } else { Write-Warn 'basalt doctor 报告了问题，请检查上面的输出。' }

    Set-UserEnv 'BOETHOS_BASALT_EXE' $basaltExe
    Set-UserEnv 'BOETHOS_BASALT_CONFIG' $basaltConfig
    Write-Info ('Basalt 就绪：' + $basaltExe)
  }
} else {
  Write-Step '3/4 Ollama v0.40.22 + Qwen4（可选回退后端）'
  if ($SkipOllama) {
    Write-Info '已跳过（-SkipOllama）'
  } else {
    if (-not (Test-Path -LiteralPath $ollamaExe)) {
      $ozip = Join-Path $toolsRoot 'ollama-windows-amd64.zip'
      Get-RemoteFile 'https://github.com/ollama/ollama/releases/download/v0.40.22/ollama-windows-amd64.zip' $ozip '8c07d3b7cdc20d8d5a5e129b44f2001e1bd55a06623c448ddcfa91673103f0a8'
      Expand-ZipTo $ozip $ollamaRoot
      if (-not (Test-Path -LiteralPath $ollamaExe)) { throw ('Ollama 解压后未找到 ollama.exe：' + $ollamaRoot) }
      Write-Info ('已安装：' + $ollamaExe)
    } else {
      Write-Info ('已存在：' + $ollamaExe)
    }

    New-Item -ItemType Directory -Force -Path $qwenProfile | Out-Null
    $startText = @(
      '@echo off',
      'setlocal',
      ('set "USERPROFILE=' + $qwenProfile + '"'),
      'set "HOME=%USERPROFILE%"',
      'set "OLLAMA_MODELS=%USERPROFILE%\weights"',
      'set "OLLAMA_HOST=127.0.0.1:11434"',
      'set "OLLAMA_CONTEXT_LENGTH=32768"',
      'if not defined LLAMA_ARG_CPU_MOE set "LLAMA_ARG_CPU_MOE=1"',
      ('"' + $ollamaExe + '" serve')
    ) -join "`r`n"
    [IO.File]::WriteAllText($startQwen, ($startText + "`r`n"), (New-Object Text.UTF8Encoding($false)))
    Write-Info ('已写入启动脚本：' + $startQwen)
    Set-UserEnv 'BOETHOS_QWEN4_START' $startQwen

    $env:USERPROFILE = $qwenProfile
    $env:HOME = $qwenProfile
    $env:OLLAMA_MODELS = (Join-Path $qwenProfile 'weights')
    $env:OLLAMA_HOST = '127.0.0.1:11434'
    $env:OLLAMA_CONTEXT_LENGTH = '32768'
    if (-not $env:LLAMA_ARG_CPU_MOE) { $env:LLAMA_ARG_CPU_MOE = '1' }

    $tags = Get-OllamaTags
    if (-not $tags) {
      Write-Info '启动 Ollama 服务 ...'
      $ollamaOutLog = Join-Path $toolsRoot 'ollama-serve.log'
      $ollamaErrLog = Join-Path $toolsRoot 'ollama-serve.err.log'
      Start-Process -FilePath $ollamaExe -ArgumentList 'serve' -WindowStyle Hidden -RedirectStandardOutput $ollamaOutLog -RedirectStandardError $ollamaErrLog | Out-Null
      for ($i = 0; $i -lt 120; $i++) {
        Start-Sleep -Milliseconds 500
        $tags = Get-OllamaTags
        if ($tags) { break }
      }
    }
    if (-not $tags) { throw 'Ollama 服务未能在 60 秒内启动（127.0.0.1:11434）' }

    if ($SkipQwen4) {
      Write-Info '已跳过 Qwen4 模型拉取（-SkipQwen4）'
    } else {
      $hasQwen = $false
      foreach ($m in @($tags.models)) {
        if ($m.name -eq 'qwen4:35b-a3b-q4_K_M' -or $m.model -eq 'qwen4:35b-a3b-q4_K_M') { $hasQwen = $true }
      }
      if ($hasQwen) {
        Write-Info 'Ollama 已有 qwen4:35b-a3b-q4_K_M，跳过拉取。'
      } else {
        Write-Info '拉取 qwen4:35b-a3b-q4_K_M（约 34.7GB；请耐心等待，Ollama 支持断点续传）...'
        & $ollamaExe pull 'qwen4:35b-a3b-q4_K_M'
        if ($LASTEXITCODE -ne 0) { throw 'ollama pull qwen4:35b-a3b-q4_K_M 失败' }
        $tags = Get-OllamaTags
        $hasQwen = $false
        if ($tags) {
          foreach ($m in @($tags.models)) { if ($m.name -eq 'qwen4:35b-a3b-q4_K_M' -or $m.model -eq 'qwen4:35b-a3b-q4_K_M') { $hasQwen = $true } }
        }
        if (-not $hasQwen) { throw 'Ollama 中未找到拉取后的 qwen4:35b-a3b-q4_K_M' }
      }
    }
    Write-Info 'Ollama/Qwen4 就绪：http://127.0.0.1:11434'
  }
}

# 4. 环境变量 / 收尾
Write-Step '4/4 配置与收尾'
if ($chosen -eq 'basalt') {
  Set-UserEnv 'BOETHOS_BASALT_EXE' $basaltExe
  Set-UserEnv 'BOETHOS_BASALT_CONFIG' $basaltConfig
} else {
  Set-UserEnv 'BOETHOS_QWEN4_START' $startQwen
}
Set-UserEnv 'BOETHOS_LLAMA_EXE' $llamaExe
Set-UserEnv 'BOETHOS_LLAMA_MODEL' $baseModel
Set-UserEnv 'BOETHOS_HANDS_MODEL' $handsModel
Set-UserEnv 'BOETHOS_TUNED_MODEL' $tunedModel
if ($Backend -ne 'auto') { Set-UserEnv 'BOETHOS_QWEN4_BACKEND' $chosen }
if ($NoPersistEnv) { Write-Info '未写入用户环境变量（-NoPersistEnv）' } else { Write-Info '已写入用户环境变量（新开终端/重新启动 boethos 后生效）' }

Write-Output ''
Write-Output '全自动安装完成。'
Write-Output ('  重载后端：' + $chosen)
Write-Output ('  4B：' + $baseModel)
Write-Output ('  0.8B：' + $handsModel)
Write-Output ('  v3：' + $tunedModel)
if ($chosen -eq 'basalt') {
  Write-Output ('  Basalt：' + $basaltExe)
  Write-Output ('  配置：' + $basaltConfig)
} else {
  Write-Output ('  Ollama：' + $ollamaExe)
  Write-Output ('  Start-Qwen4：' + $startQwen)
}
Write-Output ''
Write-Output '下一步：双击仓库根目录的 boethos.lnk（或 boethos-ui.cmd）启动。'
Write-Output '如果修改了环境变量，请先关闭旧的 boethos 窗口/服务，或重新打开终端。'
Write-Output '注意：boethos 界面/工具所需的 Python 包（requests、beautifulsoup4、lxml、openpyxl、python-docx、python-pptx）不由本脚本安装；缺失时请按 README 安装。'
