# organize-downloads.ps1 - 按类型整理一个文件夹（默认只预览，-Apply 才真的移动）。
# 用法：
#   powershell -File organize-downloads.ps1 -Path D:\AI\_downloads -DryRun
#   powershell -File organize-downloads.ps1 -Path D:\AI\_downloads -Apply
param(
  [string]$Path = 'D:\AI\_downloads',
  [switch]$DryRun,
  [switch]$Apply
)

$ErrorActionPreference = 'Stop'
if (-not $DryRun -and -not $Apply) { $DryRun = $true }
if (-not (Test-Path -LiteralPath $Path)) { throw "path not found: $Path" }

$cats = [ordered]@{
  '图片'  = '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg', '.ico', '.tif', '.tiff'
  '文档'  = '.pdf', '.doc', '.docx', '.txt', '.md', '.rtf', '.odt', '.xls', '.xlsx', '.csv', '.ppt', '.pptx', '.epub'
  '音频'  = '.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac', '.wma'
  '视频'  = '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.webm', '.flv'
  '压缩包' = '.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz'
  '代码'  = '.py', '.js', '.mjs', '.ts', '.json', '.ps1', '.cmd', '.bat', '.sh', '.c', '.cpp', '.cs', '.h', '.html', '.css'
}
$map = @{}
foreach ($k in $cats.Keys) { foreach ($e in $cats[$k]) { $map[$e.ToLower()] = $k } }

$files = Get-ChildItem -LiteralPath $Path -File | Where-Object { $_.Name -notlike '~$*' -and $_.Name -notlike '*.tmp' }
$plan = New-Object System.Collections.ArrayList
foreach ($f in $files) {
  $ext = $f.Extension.ToLower()
  $cat = if ($map.ContainsKey($ext)) { $map[$ext] } else { '其他' }
  $destDir = Join-Path $Path $cat
  $dest = Join-Path $destDir $f.Name
  $i = 1
  while (Test-Path -LiteralPath $dest) {
    $dest = Join-Path $destDir ('{0} ({1}){2}' -f $f.BaseName, $i, $f.Extension)
    $i++
  }
  [void]$plan.Add([pscustomobject]@{ file = $f.Name; category = $cat; dest = $dest })
}

if ($DryRun) {
  @{ ok = $true; mode = 'dry-run'; path = $Path; count = $plan.Count; plan = @($plan) } | ConvertTo-Json -Depth 4
  exit 0
}

$moved = 0
foreach ($p in $plan) {
  $dir = Split-Path $p.dest -Parent
  New-Item -ItemType Directory -Force $dir | Out-Null
  Move-Item -LiteralPath (Join-Path $Path $p.file) -Destination $p.dest
  $moved++
}
$groups = $plan | Group-Object category | ForEach-Object { @{ name = $_.Name; count = $_.Count } }
@{ ok = $true; mode = 'apply'; path = $Path; moved = $moved; categories = @($groups) } | ConvertTo-Json -Depth 4
