$ErrorActionPreference = 'Stop'
$root = 'D:\AI\boethos'
$reqPath = Join-Path $root 'gui-request.json'
$respPath = Join-Path $root 'gui-response.json'
$resp = [ordered]@{ ok = $false; action = ''; title = ''; error = '' }
try {
  $raw = [IO.File]::ReadAllText($reqPath, [Text.Encoding]::UTF8)
  $req = $raw | ConvertFrom-Json
  $resp.action = [string]$req.action
  if ($req.action -eq 'music_play') {
    $want = [string]$req.title
    $query = [string]$req.song
    $proc = Get-Process cloudmusic -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if (-not $proc) {
      Start-Process 'C:\Program Files\NetEase\CloudMusic\cloudmusic.exe'
      Start-Sleep -Seconds 10
      $proc = Get-Process cloudmusic -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    }
    if (-not $proc) { throw 'CloudMusic 未运行或没有窗口' }
    Add-Type -Namespace GuiWin -Name N -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd,int n); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool alt);'
    [void][GuiWin.N]::ShowWindow($proc.MainWindowHandle, 9)
    Start-Sleep -Milliseconds 400
    [void][GuiWin.N]::SetForegroundWindow($proc.MainWindowHandle)
    Start-Sleep -Milliseconds 400
    if ([GuiWin.N]::GetForegroundWindow() -ne $proc.MainWindowHandle) { throw '无法把网易云切到前台' }
    $ocrScript = Join-Path $root 'music-ocr.ps1'
    $ocrOut = & powershell -NoProfile -ExecutionPolicy Bypass -File $ocrScript -Query $query -Title $want 2>$null | Out-String
    $ocrJson = $null
    try { $ocrJson = $ocrOut.Trim() | ConvertFrom-Json } catch { }
    if ($ocrJson) {
      $resp.ok = [bool]$ocrJson.ok
      $resp.title = [string]$ocrJson.title
      if ($ocrJson.steps) { $resp.steps = @($ocrJson.steps) }
      if (-not $resp.ok) { $resp.error = [string]$ocrJson.error }
    } else {
      $resp.error = 'music-ocr 无输出'
    }  } elseif ($req.action -eq 'foreground') {
    $name = [string]$req.process
    if (-not $name) { throw '缺少 process' }
    $p = Get-Process $name -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if (-not $p) { throw '窗口不存在：' + $name }
    Add-Type -Namespace GuiFg -Name N -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd,int n); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int count);'
    [void][GuiFg.N]::ShowWindow($p.MainWindowHandle, 9)
    Start-Sleep -Milliseconds 400
    $ok = [GuiFg.N]::SetForegroundWindow($p.MainWindowHandle)
    Start-Sleep -Milliseconds 300
    if (-not $ok) {
      try { (New-Object -ComObject WScript.Shell).AppActivate($p.Id) | Out-Null } catch { }
      Start-Sleep -Milliseconds 700
    }
    $fgHwnd = [GuiFg.N]::GetForegroundWindow()
    $sb = New-Object System.Text.StringBuilder 256
    [void][GuiFg.N]::GetWindowText($fgHwnd, $sb, 256)
    $fg = $sb.ToString()
    $resp.fg = $fg
    $resp.ok = [bool]($fgHwnd -eq $p.MainWindowHandle)
    if (-not $resp.ok) { $resp.error = '前台窗口是：' + $fg }
  } elseif ($req.action -eq 'virtual_click') {
    if ($null -eq $req.x -or $null -eq $req.y) { throw '缺少 x 或 y' }
    $x = [int]$req.x
    $y = [int]$req.y
    $label = ''
    if ($null -ne $req.label) { $label = [string]$req.label }
    $before = ''
    if ($null -ne $req.before) { $before = [string]$req.before }
    $after = ''
    if ($null -ne $req.after) { $after = [string]$req.after }
    $acuDir = Join-Path $root 'shots\acu'
    if (-not $before -or -not $after) {
      $stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
      if (-not $before) { $before = Join-Path $acuDir ($stamp + '-before.png') }
      if (-not $after) { $after = Join-Path $acuDir ($stamp + '-after.png') }
    }
    if (-not [IO.Path]::IsPathRooted($before)) { $before = Join-Path $root $before }
    if (-not [IO.Path]::IsPathRooted($after)) { $after = Join-Path $root $after }
    $resp.clicked = $false
    $resp.before = ''
    $resp.after = ''
    $resp.x = $x
    $resp.y = $y
    $vc = Join-Path $root 'boethos-virtual-click.ps1'
    $vcOut = (& $vc -X $x -Y $y -Before $before -After $after -Label $label 2>$null | Out-String).Trim()
    $vcJson = $null
    try {
      $vcLines = @($vcOut -split '\r?\n' | Where-Object { $_.Trim() })
      if ($vcLines.Count -gt 0) { $vcJson = $vcLines[$vcLines.Count - 1] | ConvertFrom-Json }
    } catch { }
    if ($vcJson) {
      $resp.ok = [bool]$vcJson.ok
      $resp.clicked = [bool]$vcJson.clicked
      $resp.before = [string]$vcJson.before
      $resp.after = [string]$vcJson.after
      $resp.x = [int]$vcJson.x
      $resp.y = [int]$vcJson.y
      $resp.error = [string]$vcJson.error
    } else {
      $resp.ok = $false
      $resp.error = 'virtual-click 无输出'
    }
  } else {
    $resp.error = '未知动作'
  }
} catch {
  $resp.error = $_.Exception.Message
}
$json = $resp | ConvertTo-Json -Compress
[IO.File]::WriteAllText($respPath, $json, (New-Object Text.UTF8Encoding($false)))