param([string]$Query = '周杰伦 稻香', [string]$Title = '稻香')
$ErrorActionPreference = 'Stop'
$root = 'D:\AI\boethos'
$result = [ordered]@{ ok = $false; title = ''; error = ''; steps = @() }
function Out-Result { $result | ConvertTo-Json -Compress | Write-Output }
try {
  Add-Type -Namespace MOcr -Name N -MemberDefinition @"
[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h, bool alt);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
[DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
public struct RECT { public int Left, Top, Right, Bottom; }
"@
  [void][MOcr.N]::SetProcessDpiAwarenessContext([IntPtr](-4))
  $p = Get-Process cloudmusic -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if (-not $p) { throw 'CloudMusic 未运行' }
  [void][MOcr.N]::ShowWindow($p.MainWindowHandle, 9)
  Start-Sleep -Milliseconds 400
  [void][MOcr.N]::SetForegroundWindow($p.MainWindowHandle)
  Start-Sleep -Milliseconds 400
  if ([MOcr.N]::GetForegroundWindow() -ne $p.MainWindowHandle) {
    [MOcr.N]::SwitchToThisWindow($p.MainWindowHandle, $true)
    Start-Sleep -Milliseconds 600
  }
  if ([MOcr.N]::GetForegroundWindow() -ne $p.MainWindowHandle) { throw '无法把网易云切到前台' }
  $rect = New-Object MOcr.N+RECT
  [void][MOcr.N]::GetWindowRect($p.MainWindowHandle, [ref]$rect)
  $scale = [double][MOcr.N]::GetDpiForWindow($p.MainWindowHandle) / 96.0
  if ($scale -le 0) { $scale = 1.0 }
  $rect.Left = [int]($rect.Left * $scale); $rect.Top = [int]($rect.Top * $scale)
  $rect.Right = [int]($rect.Right * $scale); $rect.Bottom = [int]($rect.Bottom * $scale)
  function In-Rect($x, $y) { return ($x -ge $rect.Left -and $x -le $rect.Right -and $y -ge $rect.Top -and $y -le $rect.Bottom) }
  function Get-OcrWords {
    $dump = Join-Path $root 'music-ocr-dump.json'
    if (Test-Path $dump) { Remove-Item $dump -Force -ErrorAction SilentlyContinue }
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'ui-find.ps1') -OcrDump -OutFile $dump | Out-Null
    if (-not (Test-Path $dump)) { return @() }
    $j = Get-Content $dump -Raw -Encoding UTF8 | ConvertFrom-Json
    $list = @()
    foreach ($line in $j.lines) { foreach ($w in $line.words) { $list += [pscustomobject]@{ text = $w.text; x = [int]$w.x; y = [int]$w.y; w = [int]$w.w; h = [int]$w.h } } }
    return $list
  }
  function Find-Word($words, $pattern) {
    $hits = @($words | Where-Object { $_.text -match $pattern -and (In-Rect ($_.x + $_.w / 2) ($_.y + $_.h / 2)) })
    if ($hits.Count -eq 0) { return $null }
    return $hits[0]
  }
  function Click-Word($w) {
    if (-not $w) { throw '没找到可点击的文字' }
    $cx = [int]($w.x + $w.w / 2); $cy = [int]($w.y + $w.h / 2)
    [void][MOcr.N]::SetCursorPos($cx, $cy)
    Start-Sleep -Milliseconds 150
    [MOcr.N]::mouse_event(2, 0, 0, 0, [IntPtr]::Zero)
    [MOcr.N]::mouse_event(4, 0, 0, 0, [IntPtr]::Zero)
    $result.steps += "click $($w.text) @ $cx,$cy"
  }
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class MOType {
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr extra; }
  [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] p, int cb);
  static void Send(ushort scan, uint flags) { var i = new INPUT(); i.type = 1; i.ki.wScan = scan; i.ki.dwFlags = flags; SendInput(1, new[] { i }, Marshal.SizeOf(i)); }
  public static void TypeText(string s) { foreach (char c in s) { Send((ushort)c, 4); Send((ushort)c, 6); } }
  public static void Enter() { Send(0x0D, 0); Send(0x0D, 2); }
  public static void Back() { Send(0x08, 0); Send(0x08, 2); }
}
"@
  $words = Get-OcrWords
  $search = Find-Word $words 'Hollywood|Anime|Slayer|搜索|搜 索|搜索音乐|Q 搜'
  if (-not $search) {
    $cands = @(
      @{ x = $rect.Left + [int](($rect.Right - $rect.Left) * 0.45); y = $rect.Top + 55 },
      @{ x = $rect.Left + [int](($rect.Right - $rect.Left) * 0.55); y = $rect.Top + 55 },
      @{ x = $rect.Left + [int](($rect.Right - $rect.Left) * 0.65); y = $rect.Top + 55 }
    )
    $focused = $false
    foreach ($pt in $cands) {
      [void][MOcr.N]::SetCursorPos($pt.x, $pt.y)
      Start-Sleep -Milliseconds 150
      [MOcr.N]::mouse_event(2, 0, 0, 0, [IntPtr]::Zero)
      [MOcr.N]::mouse_event(4, 0, 0, 0, [IntPtr]::Zero)
      Start-Sleep -Milliseconds 400
      [MOType]::TypeText('qqq')
      Start-Sleep -Milliseconds 500
      $probe = Get-OcrWords
      if (@($probe | Where-Object { $_.text -match 'qqq|qq' }).Count -gt 0) { $focused = $true; break }
      [MOType]::Back(); [MOType]::Back(); [MOType]::Back()
      Start-Sleep -Milliseconds 200
    }
    if (-not $focused) { throw '窗口内没找到可输入的搜索框（尝试了 3 个位置）' }
    [MOType]::Back(); [MOType]::Back(); [MOType]::Back()
    Start-Sleep -Milliseconds 200
  } else { Click-Word $search }
  Start-Sleep -Milliseconds 700
  [MOType]::TypeText($Query)
  Start-Sleep -Milliseconds 500
  [MOType]::Enter()
  Start-Sleep -Seconds 3
  $words2 = Get-OcrWords
  $song = Find-Word $words2 ([regex]::Escape($Title))
  if ($song) { Click-Word $song; Start-Sleep -Seconds 3 }
  $titleNow = (Get-Process cloudmusic -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle } | Select-Object -First 1).MainWindowTitle
  if ($titleNow -notlike ('*' + $Title + '*')) {
    [MOType]::Enter()
    Start-Sleep -Seconds 3
    $titleNow = (Get-Process cloudmusic -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle } | Select-Object -First 1).MainWindowTitle
  }
  $result.title = [string]$titleNow
  $result.ok = [bool]($titleNow -and $titleNow.Contains($Title))
  if (-not $result.ok) { $result.error = '窗口标题未切换：' + $titleNow }
} catch {
  $result.error = $_.Exception.Message
}
Out-Result