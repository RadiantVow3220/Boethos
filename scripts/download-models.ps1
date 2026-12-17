# boethos 模型下载：Qwen3.5-4B / 0.8B 基础模型 + boethos v3 Q4_K_M 微调模型。
# v3 的 GitHub Release 附件是 <2GiB 的分卷；下载后合并并校验 SHA-256。
# Qwen4（Ollama）和 Basalt 模型包体积更大，不在此脚本里；见 docs/MODELS.md。
param(
  [string]$ModelsRoot = 'D:\AI\Models',
  [string]$TunedPath = '',
  [string]$ReleaseTag = 'v0.1.1-basalt.1',
  [switch]$SkipBase,
  [switch]$SkipTuned,
  [switch]$NoVerify
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not $TunedPath) { $TunedPath = Join-Path $repoRoot 'train\out-boethos-v3-Q4_K_M.gguf' }

$curl = Get-Command curl.exe -ErrorAction SilentlyContinue
if (-not $curl) { throw '需要 curl.exe（Windows 10/11 自带；或在 PATH 中安装 curl）' }

$baseModels = @(
  @{ Name = 'Qwen3.5-4B-Q4_K_M.gguf'; Url = 'https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf'; Sha256 = '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4'; Dest = (Join-Path $ModelsRoot 'qwen3.5-4b\Qwen3.5-4B-Q4_K_M.gguf') },
  @{ Name = 'Qwen3.5-0.8B-Q4_K_M.gguf'; Url = 'https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/main/Qwen3.5-0.8B-Q4_K_M.gguf'; Sha256 = 'bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517'; Dest = (Join-Path $ModelsRoot 'qwen3.5-0.8b\Qwen3.5-0.8B-Q4_K_M.gguf') }
)
$tunedSha = '065f861052857bd77c7ffb62e14ae334a5b7219f8c78ac35fcbb47f3ae6160db'
$releaseBase = 'https://github.com/RadiantVow3220/Boethos/releases/download/' + $ReleaseTag
$v3Parts = @(
  @{ Url = $releaseBase + '/boethos-v3-Q4_K_M.gguf.part1'; Sha256 = '60cf0d0ecefc169ab7c1817bed6b188610745721870fb5f08c23a9c21f387c52' },
  @{ Url = $releaseBase + '/boethos-v3-Q4_K_M.gguf.part2'; Sha256 = 'c0a2c8afb833f516fa2b1d850aacda46d027054d9fcc122c7da7feb290998fe7' }
)

function Test-Sha([string]$Path, [string]$Sha) {
  if ($NoVerify -or -not $Sha) { return $true }
  if (-not (Test-Path -LiteralPath $Path)) { return $false }
  return ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -eq $Sha.ToUpperInvariant())
}

function Get-RemoteFile([string]$Url, [string]$Dest, [string]$Sha = '') {
  if (Test-Path -LiteralPath $Dest) {
    if (Test-Sha $Dest $Sha) { Write-Output ('已存在，跳过：' + $Dest); return }
    Write-Output ('现有文件校验不符，重新下载：' + $Dest)
    Remove-Item -LiteralPath $Dest -Force
  }
  $parent = Split-Path -Parent $Dest
  if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
  $tmp = $Dest + '.downloading'
  if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
  Write-Output ('下载：' + $Url)
  & $curl.Source -L --fail --retry 3 --retry-delay 2 --progress-bar -o $tmp $Url
  if ($LASTEXITCODE -ne 0) {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    throw ('下载失败（curl exit ' + $LASTEXITCODE + '）：' + $Url)
  }
  if (-not (Test-Sha $tmp $Sha)) {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    throw ('SHA-256 校验失败：' + $Url)
  }
  Move-Item -LiteralPath $tmp -Destination $Dest -Force
  Write-Output ('完成：' + $Dest)
}

function Install-Tuned {
  $partFiles = @()
  for ($i = 0; $i -lt $v3Parts.Count; $i++) {
    $part = $v3Parts[$i]
    $partDest = $TunedPath + '.part' + ($i + 1)
    Get-RemoteFile $part.Url $partDest $part.Sha256
    $partFiles += $partDest
  }
  $tmp = $TunedPath + '.downloading'
  if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
  $out = [IO.File]::Open($tmp, [IO.FileMode]::Create, [IO.FileAccess]::Write)
  try {
    foreach ($p in $partFiles) {
      $in = [IO.File]::OpenRead($p)
      try { $in.CopyTo($out, 1048576) } finally { $in.Dispose() }
    }
  } finally { $out.Dispose() }
  if (-not (Test-Sha $tmp $tunedSha)) {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    throw 'v3 合并后 SHA-256 校验失败'
  }
  Move-Item -LiteralPath $tmp -Destination $TunedPath -Force
  foreach ($p in $partFiles) { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
  Write-Output ('v3 完成：' + $TunedPath)
}

if (-not $SkipBase) {
  foreach ($m in $baseModels) {
    Write-Output ('--- ' + $m.Name + ' ---')
    Get-RemoteFile $m.Url $m.Dest $m.Sha256
  }
}

if (-not $SkipTuned) {
  Write-Output '--- boethos v3 Q4_K_M ---'
  if (Test-Path -LiteralPath $TunedPath) {
    if (Test-Sha $TunedPath $tunedSha) {
      Write-Output ('已存在，跳过：' + $TunedPath)
    } else {
      Write-Output ('现有 v3 校验不符，重新下载：' + $TunedPath)
      Remove-Item -LiteralPath $TunedPath -Force
      Install-Tuned
    }
  } else {
    Install-Tuned
  }
}

Write-Output ''
Write-Output '模型准备完成。'
Write-Output ('  4B 主脑：' + (Join-Path $ModelsRoot 'qwen3.5-4b\Qwen3.5-4B-Q4_K_M.gguf'))
Write-Output ('  0.8B 手脚：' + (Join-Path $ModelsRoot 'qwen3.5-0.8b\Qwen3.5-0.8B-Q4_K_M.gguf'))
Write-Output ('  v3 微调：' + $TunedPath)
Write-Output ''
Write-Output '还需要：llama.cpp llama-server（仓库不附带；默认路径 D:\AI\tools\llama.cpp\dist-b12722\llama-server.exe）。'
Write-Output '重载需要 Qwen4：按 docs/MODELS.md 用 Ollama 拉取 qwen4:35b-a3b-q4_K_M；Basalt 分支则按 docs/BASALT.md 安装 Basalt 与 STQ 8GB 包。'
