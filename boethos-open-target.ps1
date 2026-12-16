# boethos-open-target.ps1 - 解析并打开任意应用 / 系统位置 / 文件夹 / URI（无应用白名单）。
# 供 open_app / open_folder 使用；-NoLaunch 只做解析不启动（测试用）。
param(
  [string]$Target,
  [string]$OutFile,
  [switch]$NoLaunch
)
$ErrorActionPreference = 'Stop'
$script:lastError = ''

function Try-Start([string]$file, [string]$arguments = '') {
  try {
    if ($arguments) { Start-Process -FilePath $file -ArgumentList $arguments -ErrorAction Stop }
    else { Start-Process -FilePath $file -ErrorAction Stop }
    return $true
  } catch { $script:lastError = $_.Exception.Message; return $false }
}

function Set-Opened($r, [string]$used, [string]$file, [string]$arguments = '') {
  if ($NoLaunch) { $r.ok = $true; $r.used = $used; return $true }
  if (Try-Start $file $arguments) { $r.ok = $true; $r.used = $used; return $true }
  return $false
}

function Resolve-Exe([string]$name) {
  if ([string]::IsNullOrWhiteSpace($name)) { return '' }
  $keys = @(
    "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$name",
    "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths\$name",
    "HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$name"
  )
  foreach ($k in $keys) {
    try {
      $v = $null
      try { $v = Get-ItemPropertyValue -LiteralPath $k -Name '(default)' -ErrorAction Stop }
      catch { try { $v = (Get-ItemProperty -LiteralPath $k -ErrorAction Stop).'(default)' } catch { } }
      if ($v) {
        $v = [string]$v
        if (Test-Path -LiteralPath $v) { return $v }
      }
    } catch { }
  }
  $g = Get-Command $name -ErrorAction SilentlyContinue
  if ($g -and $g.Source) { return $g.Source }
  return ''
}

function Find-Steam {
  foreach ($k in @('HKCU:\Software\Valve\Steam', 'HKLM:\SOFTWARE\Valve\Steam', 'HKLM:\SOFTWARE\WOW6432Node\Valve\Steam')) {
    try {
      $p = Get-ItemProperty -LiteralPath $k -ErrorAction Stop
      if ($p.SteamExe -and (Test-Path -LiteralPath $p.SteamExe)) { return [string]$p.SteamExe }
      if ($p.InstallPath) {
        $e = Join-Path ([string]$p.InstallPath) 'steam.exe'
        if (Test-Path -LiteralPath $e) { return $e }
      }
    } catch { }
  }
  if ($env:ProgramFiles) {
    $e = Join-Path $env:ProgramFiles 'Steam\steam.exe'
    if (Test-Path -LiteralPath $e) { return $e }
  }
  $pf86 = ${env:ProgramFiles(x86)}
  if ($pf86) {
    $e = Join-Path $pf86 'Steam\steam.exe'
    if (Test-Path -LiteralPath $e) { return $e }
  }
  foreach ($e in @('D:\Steam\steam.exe', 'D:\steam\steam.exe', 'E:\Steam\steam.exe', 'E:\steam\steam.exe')) {
    if (Test-Path -LiteralPath $e) { return $e }
  }
  return ''
}

function Resolve-Open([string]$t) {
  $r = @{ ok = $false; used = ''; error = '' }
  $low = $t.ToLowerInvariant()

  $locations = @{
    '回收站' = 'shell:RecycleBinFolder'; '垃圾桶' = 'shell:RecycleBinFolder'; 'recycle bin' = 'shell:RecycleBinFolder'; 'recyclebin' = 'shell:RecycleBinFolder'; 'recycle' = 'shell:RecycleBinFolder';
    '此电脑' = 'shell:MyComputerFolder'; '我的电脑' = 'shell:MyComputerFolder'; 'this pc' = 'shell:MyComputerFolder'; 'computer' = 'shell:MyComputerFolder';
    '控制面板' = 'shell:ControlPanelFolder'; 'control panel' = 'shell:ControlPanelFolder';
    '网络' = 'shell:NetworkPlacesFolder'; 'network' = 'shell:NetworkPlacesFolder';
    '用户文件夹' = 'shell:UsersFilesFolder'; '个人文件夹' = 'shell:UsersFilesFolder';
    '设置' = 'ms-settings:'; 'settings' = 'ms-settings:';
    '下载' = (Join-Path $env:USERPROFILE 'Downloads'); 'downloads' = (Join-Path $env:USERPROFILE 'Downloads');
    '文档' = (Join-Path $env:USERPROFILE 'Documents'); 'documents' = (Join-Path $env:USERPROFILE 'Documents');
    '桌面' = (Join-Path $env:USERPROFILE 'Desktop'); 'desktop' = (Join-Path $env:USERPROFILE 'Desktop');
    '图片' = (Join-Path $env:USERPROFILE 'Pictures'); 'pictures' = (Join-Path $env:USERPROFILE 'Pictures');
    '音乐' = (Join-Path $env:USERPROFILE 'Music'); 'music' = (Join-Path $env:USERPROFILE 'Music');
    '视频' = (Join-Path $env:USERPROFILE 'Videos'); 'videos' = (Join-Path $env:USERPROFILE 'Videos')
  }
  if ($locations.ContainsKey($low)) {
    $loc = [string]$locations[$low]
    if ($loc.StartsWith('shell:')) {
      if (Set-Opened $r $loc 'explorer.exe' $loc) { return $r }
    } elseif ($loc.StartsWith('ms-settings:')) {
      if (Set-Opened $r $loc $loc '') { return $r }
    } elseif (Test-Path -LiteralPath $loc) {
      if (Set-Opened $r $loc 'explorer.exe' ('"' + $loc + '"')) { return $r }
    }
  }

  if ($low -eq 'steam' -or $low -eq '蒸汽' -or $low -eq 'steam.exe') {
    $steam = Find-Steam
    if ($steam -and (Set-Opened $r $steam $steam '')) { return $r }
    if (Set-Opened $r 'steam://open/main' 'steam://open/main' '') { return $r }
  }

  $aliases = @{
    '资源管理器' = 'explorer.exe'; 'explorer' = 'explorer.exe'; '文件资源管理器' = 'explorer.exe';
    '记事本' = 'notepad.exe'; 'notepad' = 'notepad.exe';
    '计算器' = 'calc.exe'; 'calc' = 'calc.exe'; 'calculator' = 'calc.exe';
    '画图' = 'mspaint.exe'; 'paint' = 'mspaint.exe'; 'mspaint' = 'mspaint.exe';
    '任务管理器' = 'taskmgr.exe'; 'task manager' = 'taskmgr.exe'; 'taskmgr' = 'taskmgr.exe';
    '命令提示符' = 'cmd.exe'; 'cmd' = 'cmd.exe'; '终端' = 'wt.exe'; 'terminal' = 'wt.exe'; 'wt' = 'wt.exe'; 'windows terminal' = 'wt.exe';
    'powershell' = 'powershell.exe'; '控制台' = 'powershell.exe';
    '浏览器' = 'msedge.exe'; 'edge' = 'msedge.exe'; 'msedge' = 'msedge.exe';
    '谷歌浏览器' = 'chrome.exe'; 'chrome' = 'chrome.exe'; '火狐' = 'firefox.exe'; 'firefox' = 'firefox.exe';
    '网易云音乐' = 'cloudmusic.exe'; '网易云' = 'cloudmusic.exe'; 'cloudmusic' = 'cloudmusic.exe';
    '微信' = 'Weixin.exe'; 'wechat' = 'Weixin.exe'; 'weixin' = 'Weixin.exe';
    'outlook' = 'outlook.exe'; '邮件' = 'outlook.exe'; '邮箱' = 'outlook.exe';
    'qq' = 'QQ.exe'; '腾讯qq' = 'QQ.exe'
  }
  $candidates = @()
  if ($aliases.ContainsKey($low)) { $candidates += [string]$aliases[$low] }
  if ($t -match '(?i)\.exe$') { $candidates += $t } else { $candidates += ($t + '.exe') }

  # URI / 协议（如 steam://、https://、ms-settings:、shell:）
  if ($t -match '^[A-Za-z][A-Za-z0-9+.-]*://' -or $t -match '^(?i)ms-settings:' -or $t -match '^(?i)shell:') {
    if ($t -match '^(?i)shell:') {
      if (Set-Opened $r $t 'explorer.exe' $t) { return $r }
    } else {
      if (Set-Opened $r $t $t '') { return $r }
    }
  }

  if (Test-Path -LiteralPath $t) {
    if ((Get-Item -LiteralPath $t).PSIsContainer) {
      if (Set-Opened $r $t 'explorer.exe' ('"' + $t + '"')) { return $r }
    } else {
      if (Set-Opened $r $t $t '') { return $r }
    }
  }

  # 明显是路径但不存在：不再拿它当应用名查找
  if ($t -match '^[A-Za-z]:\\' -or $t -match '^\\\\') {
    $r.error = '路径不存在：' + $t
    return $r
  }

  # 1) App Paths / PATH
  foreach ($cand in $candidates) {
    $p = Resolve-Exe $cand
    if ($p -and (Set-Opened $r $p $p '')) { return $r }
  }

  # 2) 常见安装位置（按候选 exe 名字匹配文件名）
  $common = @()
  $pf = $env:ProgramFiles
  $pf86 = ${env:ProgramFiles(x86)}
  if ($pf86) {
    $common += (Join-Path $pf86 'Microsoft\Edge\Application\msedge.exe')
    $common += (Join-Path $pf86 'Google\Chrome\Application\chrome.exe')
    $common += (Join-Path $pf86 'Mozilla Firefox\firefox.exe')
    $common += (Join-Path $pf86 'NetEase\CloudMusic\cloudmusic.exe')
    $common += (Join-Path $pf86 'Microsoft Office\root\Office16\OUTLOOK.EXE')
  }
  if ($pf) {
    $common += (Join-Path $pf 'Microsoft\Edge\Application\msedge.exe')
    $common += (Join-Path $pf 'Google\Chrome\Application\chrome.exe')
    $common += (Join-Path $pf 'Mozilla Firefox\firefox.exe')
    $common += (Join-Path $pf 'NetEase\CloudMusic\cloudmusic.exe')
    $common += (Join-Path $pf 'Tencent\Weixin\Weixin.exe')
    $common += (Join-Path $pf 'Tencent\WeChat\WeChat.exe')
    $common += (Join-Path $pf 'Microsoft Office\root\Office16\OUTLOOK.EXE')
  }
  foreach ($c in $common) {
    if ($c -and (Test-Path -LiteralPath $c)) {
      $leaf = [IO.Path]::GetFileName($c).ToLowerInvariant()
      foreach ($cand in $candidates) {
        if ($cand.ToLowerInvariant() -eq $leaf) {
          if (Set-Opened $r $c $c '') { return $r }
        }
      }
    }
  }

  # 3) 开始菜单快捷方式（精确名优先，其次包含）
  $dirs = @("$env:ProgramData\Microsoft\Windows\Start Menu\Programs", "$env:APPDATA\Microsoft\Windows\Start Menu\Programs")
  $lnk = $null
  try {
    $lnk = Get-ChildItem -Path $dirs -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue |
      Where-Object { $_.BaseName -ieq $t -or $_.BaseName -like ('*' + $t + '*') } |
      Sort-Object @{ Expression = { if ($_.BaseName -ieq $t) { 0 } else { 1 } } } |
      Select-Object -First 1
  } catch { }
  if ($lnk) {
    if (Set-Opened $r $lnk.FullName $lnk.FullName '') { return $r }
  }

  # 4) UWP / Get-StartApps
  $sa = $null
  try {
    $sa = Get-StartApps -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -ieq $t -or $_.Name -like ('*' + $t + '*') } |
      Select-Object -First 1
  } catch { }
  if ($sa) {
    $appid = 'shell:AppsFolder\' + [string]$sa.AppID
    if (Set-Opened $r $appid 'explorer.exe' $appid) { return $r }
  }

  if ($script:lastError) { $r.error = $script:lastError }
  else { $r.error = '找不到名为 ' + $t + ' 的应用或位置' }
  return $r
}

try {
  if ([string]::IsNullOrWhiteSpace($Target)) { throw 'empty target' }
  $t = [string]$Target
  $t = $t.Trim()
  if (($t.StartsWith('"') -and $t.EndsWith('"')) -or ($t.StartsWith("'") -and $t.EndsWith("'"))) {
    $t = $t.Substring(1, $t.Length - 2).Trim()
  }
  if ([string]::IsNullOrWhiteSpace($t)) { throw 'empty target' }
  $result = Resolve-Open $t
} catch {
  $result = @{ ok = $false; used = ''; error = $_.Exception.Message }
}

$json = $result | ConvertTo-Json -Compress
if ($OutFile) {
  [IO.File]::WriteAllText($OutFile, $json, (New-Object Text.UTF8Encoding($false)))
} else {
  Write-Output $json
}
