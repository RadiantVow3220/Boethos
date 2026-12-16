# ui-find.ps1 - locate a clickable control by its visible text, then optionally click it.
# Attempt order:
#   1) Windows UI Automation  (exact element Name + rect, no model, instant)
#   2) Windows.Media.Ocr      (word boxes from a screenshot, built into Windows, ~0.5s)
#   3) local Qwen3.5-VL       (screenshot + mmproj, best-effort, low confidence)
# All coordinates are PHYSICAL pixels (per-monitor DPI aware v2).
#
[CmdletBinding()]
param(
  [Parameter(Position = 0)][string]$Text,
  [switch]$Click,
  [switch]$Json,
  [string]$Window,
  [switch]$ListWindows,
  [switch]$VisionOnly,
  [switch]$OcrOnly,
  [switch]$OcrDump,
  [switch]$NoOcr,
  [switch]$NoVision,
  [string]$VisionImage,
  [string]$OutFile,
  [string]$OcrLanguage,
  [string]$VisionModel,
  [string]$VisionMmproj,
  [int]$GridStep = 200,
  [int]$VisionTimeoutSec = 180,
  [int]$VisionPasses = 2
)

$ErrorActionPreference = 'Stop'
$Root = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
if (-not $VisionModel)  { $VisionModel  = Join-Path $Root 'Qwen3.5-0.8B-Q4_K_M.gguf' }
if (-not $VisionMmproj) { $VisionMmproj = Join-Path $Root 'mmproj-F16.gguf' }
$ShotsDir = Join-Path $Root 'shots'
$LlamaCli = 'D:\AI\tools\llama.cpp\dist-b12722\llama-mtmd-cli.exe'

# ---------- Win32 ----------
Add-Type -Namespace UiWin -Name Native -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, uint data, IntPtr extra);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("winmm.dll")] public static extern uint timeBeginPeriod(uint ms);
'@
[void][UiWin.Native]::SetProcessDpiAwarenessContext([IntPtr](-4))   # PER_MONITOR_AWARE_V2
[void][UiWin.Native]::timeBeginPeriod(1)

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$Screen = [System.Windows.Forms.SystemInformation]::VirtualScreen

# DSH's tool shell runs at Low integrity (S-1-16-4096). Modern apps (Chromium, Explorer's
# DirectUI, new Notepad) then expose only Win32 HWND panes to UIA, and mouse injection is
# refused. Detect it and tell the caller.
$LowIL = $false
try { $LowIL = ((whoami /groups 2>$null | Out-String) -match 'S-1-16-4096') } catch { }

function Write-Out($obj) {
  if ($OutFile) {
    [System.IO.File]::WriteAllText($OutFile, ($obj | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding($false)))
  }
  if ($Json) { $obj | ConvertTo-Json -Depth 6 }
  else {
    if ($obj.ok) {
      "FOUND  [{0}]  {1}" -f $obj.source, $obj.text
      foreach ($m in $obj.matches) {
        "  {0}  rect=({1},{2})-({3},{4})  center=({5},{6})  type={7}" -f `
          $m.name, $m.rect[0], $m.rect[1], $m.rect[2], $m.rect[3], $m.center[0], $m.center[1], $m.type
      }
      if ($obj.confidence) { "  confidence={0}" -f $obj.confidence }
      if ($obj.image) { "  evidence: {0}" -f $obj.image }
      if ($obj.clicked) { "CLICKED ({0},{1})" -f $obj.click[0], $obj.click[1] }
    }
    else { "NOT FOUND  {0}" -f $obj.reason }
    if ($LowIL) { "NOTE: 当前进程是 Low IL（DSH 沙箱内）——Chrome / 资源管理器 / 新版记事本的内部控件对 UIA 不可见，鼠标注入也会被拒；从普通 cmd 或双击运行本工具可获得完整能力。" }
  }
}

# ---------- UIA ----------
function Get-TargetRoot {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  if ($Window) {
    $all = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
    $hits = @($all | Where-Object { $_.Current.Name -and $_.Current.Name -match $Window })
    if ($hits.Count -eq 0) { throw "no top-level window matches '$Window'" }
    return $hits[0]
  }
  $hwnd = [UiWin.Native]::GetForegroundWindow()
  return [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
}

function Find-ByText([string]$needle) {
  $root = Get-TargetRoot
  $els = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $out = New-Object System.Collections.ArrayList
  foreach ($e in $els) {
    try {
      $name = $e.Current.Name
      if ([string]::IsNullOrWhiteSpace($name)) { continue }
      if ($name.IndexOf($needle, [System.StringComparison]::InvariantCultureIgnoreCase) -lt 0) { continue }
      $r = $e.Current.BoundingRectangle
      if ($r.IsEmpty -or $r.Width -lt 2 -or $r.Height -lt 2) { continue }
      if ($e.Current.IsOffscreen) { continue }
      $left = [int]$r.X; $top = [int]$r.Y; $right = [int]($r.X + $r.Width); $bottom = [int]($r.Y + $r.Height)
      if ($right -le $Screen.Left -or $left -ge $Screen.Right -or $bottom -le $Screen.Top -or $top -ge $Screen.Bottom) { continue }
      $cx = [int](($left + $right) / 2); $cy = [int](($top + $bottom) / 2)
      $score = if ($name -ieq $needle) { 0 } else { 1 }
      $type = $e.Current.ControlType.ProgrammaticName -replace '^ControlType\.', ''
      [void]$out.Add([pscustomobject]@{
          name   = $name
          type   = $type
          rect   = @($left, $top, $right, $bottom)
          center = @($cx, $cy)
          score  = $score
          area   = [int]($r.Width * $r.Height)
          elem   = $e
        })
    } catch { }
  }
  return @($out | Sort-Object score, area, { $_.rect[1] }, { $_.rect[0] })
}

# ---------- screenshots ----------
function Save-Screenshot([string]$path) {
  New-Item -ItemType Directory -Force (Split-Path $path) | Out-Null
  $bmp = New-Object System.Drawing.Bitmap $Screen.Width, $Screen.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($Screen.Left, $Screen.Top, 0, 0, $bmp.Size)
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
}

function Save-Gridded([string]$src, [string]$dst, [int]$step) {
  $img = [System.Drawing.Image]::FromFile($src)
  $bmp = New-Object System.Drawing.Bitmap $img.Width, $img.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.DrawImage($img, 0, 0, $img.Width, $img.Height)
  $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(210, 210, 210)), 1
  $br = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(110, 110, 110))
  $font = New-Object System.Drawing.Font 'Consolas', 14
  for ($x = 0; $x -lt $bmp.Width; $x += $step) { $g.DrawLine($pen, $x, 0, $x, $bmp.Height); $g.DrawString("$x", $font, $br, ($x + 3), 3) }
  for ($y = 0; $y -lt $bmp.Height; $y += $step) { $g.DrawLine($pen, 0, $y, $bmp.Width, $y); $g.DrawString("$y", $font, $br, 3, ($y + 2)) }
  $bmp.Save($dst, [System.Drawing.Imaging.ImageFormat]::Png)
  $pen.Dispose(); $br.Dispose(); $font.Dispose(); $g.Dispose(); $bmp.Dispose(); $img.Dispose()
}

# ---------- Windows OCR ----------
function Await-WinRT($Operation, [Type]$ResultType) {
  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and
    $_.GetGenericArguments().Count -eq 1 -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  } | Select-Object -First 1
  if ($null -eq $asTask) { throw 'WinRT async bridge unavailable' }
  $task = $asTask.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
  return $task.GetAwaiter().GetResult()
}

function Invoke-OcrLines([string]$imagePath, [string]$language) {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  [void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Graphics.Imaging.BitmapPixelFormat, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Graphics.Imaging.BitmapAlphaMode, Windows.Foundation, ContentType = WindowsRuntime]

  $engine = $null
  if ($language) {
    try { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language $language)) } catch { }
  }
  if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
  if (-not $engine) {
    foreach ($lang in @('zh-Hans', 'zh-CN', 'en-US')) {
      try { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language $lang)) } catch { }
      if ($engine) { break }
    }
  }
  if (-not $engine) { throw 'no OCR engine (language pack missing?)' }

  $fs = $null; $stream = $null; $bitmap = $null
  try {
    $fs = [System.IO.File]::Open($imagePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
    $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($fs)
    $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Await-WinRT ($decoder.GetSoftwareBitmapAsync(
        [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,
        [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied)) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $result = Await-WinRT ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $lines = New-Object System.Collections.ArrayList
    foreach ($line in $result.Lines) {
      $words = New-Object System.Collections.ArrayList
      foreach ($w in $line.Words) {
        $r = $w.BoundingRect
        [void]$words.Add([pscustomobject]@{ text = [string]$w.Text; x = [double]$r.X; y = [double]$r.Y; w = [double]$r.Width; h = [double]$r.Height })
      }
      [void]$lines.Add([pscustomobject]@{ text = [string]$line.Text; words = @($words); engine = [string]$engine.RecognizerLanguage.LanguageTag })
    }
    return @($lines)
  }
  finally {
    if ($null -ne $bitmap) { $bitmap.Dispose() }
    if ($null -ne $stream) { $stream.Dispose() }
    if ($null -ne $fs) { $fs.Dispose() }
  }
}

function Get-Levenshtein([string]$a, [string]$b) {
  $n = $a.Length; $m = $b.Length
  if ($n -eq 0) { return $m }
  if ($m -eq 0) { return $n }
  $prev = New-Object int[] ($m + 1)
  $cur = New-Object int[] ($m + 1)
  for ($j = 0; $j -le $m; $j++) { $prev[$j] = $j }
  for ($i = 1; $i -le $n; $i++) {
    $cur[0] = $i
    for ($j = 1; $j -le $m; $j++) {
      $cost = if ($a[$i - 1] -eq $b[$j - 1]) { 0 } else { 1 }
      $cur[$j] = [math]::Min([math]::Min($cur[$j - 1] + 1, $prev[$j] + 1), $prev[$j - 1] + $cost)
    }
    $t = $prev; $prev = $cur; $cur = $t
  }
  return $prev[$m]
}

function Find-OcrMatch($lines, [string]$needle) {
  $needleNorm = ($needle -replace '\s', '').ToLowerInvariant()
  if ($needleNorm.Length -eq 0) { return @() }
  $results = New-Object System.Collections.ArrayList
  for ($li = 0; $li -lt @($lines).Count; $li++) {
    $line = $lines[$li]
    if ([string]::IsNullOrWhiteSpace($line.text)) { continue }
    $norm = ''
    $wOfChar = New-Object System.Collections.ArrayList
    for ($wi = 0; $wi -lt @($line.words).Count; $wi++) {
      foreach ($ch in ([string]$line.words[$wi].text).ToCharArray()) {
        if ([char]::IsWhiteSpace($ch)) { continue }
        $norm += [char]::ToLowerInvariant($ch)
        [void]$wOfChar.Add($wi)
      }
    }
    if ($norm.Length -lt $needleNorm.Length) { continue }
    $idx = $norm.IndexOf($needleNorm)
    $dist = 0
    if ($idx -lt 0) {
      $maxDist = if ($needleNorm.Length -ge 3) { [math]::Min(2, [math]::Max(1, [int][math]::Floor($needleNorm.Length / 4))) } else { 0 }
      $best = 999; $bestIdx = -1
      for ($s = 0; $s -le ($norm.Length - $needleNorm.Length); $s++) {
        $sub = $norm.Substring($s, $needleNorm.Length)
        $d = Get-Levenshtein $needleNorm $sub
        if ($d -lt $best) { $best = $d; $bestIdx = $s; if ($best -eq 0) { break } }
      }
      if ($best -le $maxDist) { $idx = $bestIdx; $dist = $best }
    }
    if ($idx -lt 0) { continue }
    $wordIds = @()
    for ($k = $idx; $k -lt ($idx + $needleNorm.Length); $k++) { $wordIds += $wOfChar[$k] }
    $wordIds = @($wordIds | Sort-Object -Unique)
    $sel = @($wordIds | ForEach-Object { $line.words[$_] })
    if ($sel.Count -eq 0) { continue }
    $l = ($sel | ForEach-Object { $_.x } | Measure-Object -Minimum).Minimum
    $t = ($sel | ForEach-Object { $_.y } | Measure-Object -Minimum).Minimum
    $r = ($sel | ForEach-Object { $_.x + $_.w } | Measure-Object -Maximum).Maximum
    $b = ($sel | ForEach-Object { $_.y + $_.h } | Measure-Object -Maximum).Maximum
    $score = if ($dist -gt 0) { 2 } elseif (($line.text -replace '\s', '') -ieq ($needle -replace '\s', '')) { 0 } else { 1 }
    [void]$results.Add([pscustomobject]@{
        name   = $line.text.Trim()
        type   = 'OCR'
        rect   = @([int]$l, [int]$t, [int][math]::Ceiling($r), [int][math]::Ceiling($b))
        center = @([int](($l + $r) / 2), [int](($t + $b) / 2))
        score  = $score
        dist   = $dist
        area   = [int](($r - $l) * ($b - $t))
      })
  }
  return @($results | Sort-Object score, { $_.rect[1] }, { $_.rect[0] })
}

# ---------- vision fallback ----------
function Invoke-Mtmd([string]$imagePath, [string]$promptText, [string]$tag) {
  if (-not (Test-Path $LlamaCli)) { throw "vision cli missing: $LlamaCli" }
  if (-not (Test-Path $VisionModel)) { throw "vision model missing: $VisionModel" }
  if (-not (Test-Path $VisionMmproj)) { throw "vision mmproj missing: $VisionMmproj" }
  $promptFile = Join-Path $ShotsDir ".prompt-$tag.txt"
  $outFile = Join-Path $ShotsDir ".out-$tag.txt"
  $errFile = Join-Path $ShotsDir ".err-$tag.txt"
  $inFile = Join-Path $ShotsDir ".stdin-empty.txt"
  [System.IO.File]::WriteAllText($promptFile, $promptText, (New-Object System.Text.UTF8Encoding($false)))
  if (-not (Test-Path $inFile)) { [System.IO.File]::WriteAllText($inFile, '', (New-Object System.Text.UTF8Encoding($false))) }
  if (Test-Path $outFile) { Remove-Item $outFile -Force }
  $cliArgs = @(
    "-m `"$VisionModel`"", "-mm `"$VisionMmproj`"", "--image `"$imagePath`"",
    "-f `"$promptFile`"", "-n", "260", "--temp", "0", "-c", "8192", "-ngl", "99", "--no-warmup"
  )
  $p = Start-Process -FilePath $LlamaCli -ArgumentList $cliArgs -NoNewWindow -PassThru `
    -RedirectStandardInput $inFile -RedirectStandardOutput $outFile -RedirectStandardError $errFile
  if (-not $p.WaitForExit($VisionTimeoutSec * 1000)) {
    try { $p.Kill() } catch { }
    throw "vision timeout after ${VisionTimeoutSec}s"
  }
  if (Test-Path $outFile) { return (Get-Content $outFile -Encoding UTF8 -Raw) } else { return '' }
}

function Parse-Json([string]$txt) {
  $ms = [regex]::Matches($txt, '(?s)\{[^{}]*"found"[^{}]*\}')
  if ($ms.Count -eq 0) { return $null }
  try { return ($ms[$ms.Count - 1].Value | ConvertFrom-Json) } catch { return $null }
}

function Invoke-VisionLocate([string]$imagePath, [int]$origW, [int]$origH) {
  $prompt = @"
你在看一张 ${origW}x${origH} 的屏幕截图，图上有每 $GridStep 像素一条的坐标网格线，边缘标有坐标数字。
请找到包含文字「$Text」的控件/按钮/文字，给出它覆盖的范围，用最近的网格线数值表示。
只输出 JSON：{"found":true,"left":<数字>,"right":<数字>,"top":<数字>,"bottom":<数字>}
如果图里找不到这段文字，输出 {"found":false}
"@
  $raw1 = Invoke-Mtmd $imagePath $prompt 'p1'
  $j1 = Parse-Json $raw1
  if (-not $j1 -or -not $j1.found) { return $null }
  $l = [double]$j1.left; $r = [double]$j1.right; $t = [double]$j1.top; $b = [double]$j1.bottom
  if ($r -le $l) { $r = $l + $GridStep }
  if ($b -le $t) { $b = $t + $GridStep }
  $l = [math]::Max(0, [math]::Min($l, $origW - 1)); $r = [math]::Max(0, [math]::Min($r, $origW))
  $t = [math]::Max(0, [math]::Min($t, $origH - 1)); $b = [math]::Max(0, [math]::Min($b, $origH))
  $bw = $r - $l; $bh = $b - $t
  $plausible = ($bw -ge 50 -and $bh -ge 20 -and $bw -le 0.8 * $origW -and $bh -le 0.8 * $origH -and ($bw * $bh) -le 0.5 * $origW * $origH)
  if (-not $plausible) { return $null }
  $cx = [int](($l + $r) / 2); $cy = [int](($t + $b) / 2)

  if ($VisionPasses -ge 2) {
    $pad = [int][math]::Max(120, $GridStep)
    $cl = [int][math]::Max(0, $l - $pad); $ct = [int][math]::Max(0, $t - $pad)
    $cr = [int][math]::Min($origW, $r + $pad); $cb = [int][math]::Min($origH, $b + $pad)
    $cw = [int]($cr - $cl); $ch = [int]($cb - $ct)
    if ($cw -ge 80 -and $ch -ge 80) {
      $cropPath = Join-Path $ShotsDir '.crop.png'
      $src = [System.Drawing.Image]::FromFile($imagePath)
      $scale = [math]::Max(1.0, [math]::Min(2.0, 800.0 / [math]::Max($cw, $ch)))
      $bw2 = [int]($cw * $scale); $bh2 = [int]($ch * $scale)
      $crop = New-Object System.Drawing.Bitmap $bw2, $bh2
      $cg = [System.Drawing.Graphics]::FromImage($crop)
      $cg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $cg.DrawImage($src, (New-Object System.Drawing.Rectangle 0, 0, $bw2, $bh2), (New-Object System.Drawing.Rectangle $cl, $ct, $cw, $ch), [System.Drawing.GraphicsUnit]::Pixel)
      $cg.Dispose(); $crop.Save($cropPath, [System.Drawing.Imaging.ImageFormat]::Png); $crop.Dispose(); $src.Dispose()
      $prompt2 = @"
这是从屏幕截图里裁剪出来的一块区域（原始区域宽 $cw 高 $ch，已放大到 $bw2 x $bh2）。
请找到包含文字「$Text」的控件，输出它中心点在原始裁剪区域里的位置，用 0 到 1000 的归一化整数表示（x 相对宽度，y 相对高度）。
只输出 JSON：{"found":true,"x":<0-1000>,"y":<0-1000>}
"@
      $raw2 = Invoke-Mtmd $cropPath $prompt2 'p2'
      $j2 = Parse-Json $raw2
      if ($j2 -and $j2.found -and $null -ne $j2.x -and $null -ne $j2.y) {
        $cx = [int]($cl + ([double]$j2.x / 1000.0) * $cw)
        $cy = [int]($ct + ([double]$j2.y / 1000.0) * $ch)
      }
    }
  }
  return [pscustomobject]@{ center = @($cx, $cy); band = @([int]$l, [int]$t, [int]$r, [int]$b) }
}

# ---------- click ----------
function Invoke-Click([int[]]$pt) {
  $ok = [UiWin.Native]::SetCursorPos($pt[0], $pt[1])
  if (-not $ok) { return $false }   # Low IL sandbox: injection refused
  Start-Sleep -Milliseconds 60
  [UiWin.Native]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)  # LEFTDOWN
  Start-Sleep -Milliseconds 40
  [UiWin.Native]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)  # LEFTUP
  return $true
}

# Prefer programmatic invocation over coordinate clicking: UIA patterns cannot miss.
function Invoke-UiaDefault($el) {
  if ($null -eq $el) { return $null }
  try {
    $p = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $p.Invoke()
    return 'invoke'
  } catch { }
  try {
    $p = $el.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
    $p.Select()
    return 'select'
  } catch { }
  try {
    $p = $el.GetCurrentPattern([System.Windows.Automation.LegacyIAccessiblePattern]::Pattern)
    $p.DoDefaultAction()
    return 'legacy'
  } catch { }
  return $null
}

function Invoke-Target($match) {
  $method = $null
  if ($match -and $match.PSObject.Properties['elem'] -and $match.elem) {
    $method = Invoke-UiaDefault $match.elem
  }
  if (-not $method) {
    if (Invoke-Click $match.center) { $method = 'mouse' } else { $method = 'denied' }
  }
  return $method
}

# ================= main =================
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
New-Item -ItemType Directory -Force $ShotsDir | Out-Null

if ($OcrDump) {
  $img = $VisionImage
  if (-not $img) {
    $img = Join-Path $ShotsDir "raw-$stamp.png"
    Save-Screenshot $img
  }
  try {
    $lines = Invoke-OcrLines $img $OcrLanguage
    $data = @{ ok = $true; image = $img; engine = if (@($lines).Count -gt 0) { $lines[0].engine } else { $null }; lines = @($lines) }
    if ($OutFile) { [System.IO.File]::WriteAllText($OutFile, ($data | ConvertTo-Json -Depth 8), (New-Object System.Text.UTF8Encoding($false))) }
    if ($Json) { $data | ConvertTo-Json -Depth 8 }
    exit 0
  } catch {
    $err = @{ ok = $false; image = $img; error = $_.Exception.Message }
    if ($OutFile) { [System.IO.File]::WriteAllText($OutFile, ($err | ConvertTo-Json -Depth 4), (New-Object System.Text.UTF8Encoding($false))) }
    if ($Json) { $err | ConvertTo-Json -Depth 4 }
    exit 3
  }
}

if ($ListWindows) {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $all = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  $rows = foreach ($w in $all) {
    $r = $w.Current.BoundingRectangle
    [pscustomobject]@{ name = $w.Current.Name; class = $w.Current.ClassName; pid = $w.Current.ProcessId; rect = @([int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height) }
  }
  if ($Json) { @{ ok = $true; windows = @($rows) } | ConvertTo-Json -Depth 6 }
  else { $rows | Where-Object { $_.name } | Format-Table -AutoSize | Out-String -Width 220 }
  exit 0
}

if (-not $Text) { throw 'need -Text "<visible text>" (or -ListWindows / -OcrDump)' }

$ocrError = $null
$uiaError = $null

# ---------- 1) UIA ----------
if (-not $VisionOnly -and -not $OcrOnly) {
  $hits = @()
  try { $hits = @(Find-ByText $Text) } catch { $uiaError = $_.Exception.Message }
  if ($hits.Count -gt 0) {
    $first = $hits[0]
    $clicked = $false; $method = $null
    if ($Click) { $method = Invoke-Target $first; $clicked = ($method -ne 'denied') }
    $res = [pscustomobject]@{
      ok = $true; text = $Text; source = 'uia'; clicked = $clicked; method = $method; click = $first.center
      uiaError = $uiaError
      matches = @($hits | ForEach-Object { [pscustomobject]@{ name = $_.name; type = $_.type; rect = $_.rect; center = $_.center } })
    }
    Write-Out $res
    exit 0
  }
}

# one screenshot serves OCR and the vision fallback
$rawImage = $VisionImage
if (-not $rawImage) {
  $rawImage = Join-Path $ShotsDir "raw-$stamp.png"
  Save-Screenshot $rawImage
}

# ---------- 2) Windows OCR ----------
if (-not $VisionOnly -and -not $NoOcr) {
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    $lines = Invoke-OcrLines $rawImage $OcrLanguage
    $ocrHits = @(Find-OcrMatch $lines $Text)
    $sw.Stop()
    if ($ocrHits.Count -gt 0) {
      $first = $ocrHits[0]
      $clicked = $false; $method = 'mouse'
      if ($Click) { $method = Invoke-Target $first; $clicked = ($method -ne 'denied') }
      $res = [pscustomobject]@{
        ok = $true; text = $Text; source = 'ocr'
        confidence = if ($first.dist -eq 0) { 'high' } else { 'medium' }
        clicked = $clicked; method = $method; click = $first.center; image = $rawImage
        ocrLanguage = if (@($lines).Count -gt 0) { $lines[0].engine } else { $null }
        elapsedMs = [int]$sw.ElapsedMilliseconds
        matches = @($ocrHits | ForEach-Object { [pscustomobject]@{ name = $_.name; type = $_.type; rect = $_.rect; center = $_.center; dist = $_.dist } })
      }
      Write-Out $res
      exit 0
    }
  } catch {
    $ocrError = $_.Exception.Message
  }
}

# ---------- 3) local VL fallback ----------
if (-not $NoVision) {
  if (-not (Test-Path $LlamaCli)) {
    $res = [pscustomobject]@{ ok = $false; text = $Text; source = 'uia+ocr'; reason = "视觉兜底不可用（缺 $LlamaCli）"; image = $rawImage; ocrError = $ocrError }
    Write-Out $res
    exit 2
  }
  $gridImage = $rawImage
  if (-not $VisionImage) {
    $gridImage = Join-Path $ShotsDir "grid-$stamp.png"
    Save-Gridded $rawImage $gridImage $GridStep
  }

  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    $found = Invoke-VisionLocate $gridImage $Screen.Width $Screen.Height
  } catch {
    $res = [pscustomobject]@{ ok = $false; text = $Text; source = 'uia+ocr'; reason = "视觉兜底失败：$($_.Exception.Message)"; image = $gridImage; ocrError = $ocrError }
    Write-Out $res
    exit 3
  }
  $sw.Stop()

  if (-not $found) {
    $res = [pscustomobject]@{ ok = $false; text = $Text; source = 'uia+ocr+vision'; reason = 'UIA / OCR / 视觉模型都没找到'; image = $gridImage; ocrError = $ocrError }
    Write-Out $res
    exit 1
  }

  $clicked = $false; $method = 'mouse'
  if ($Click) { $method = Invoke-Target ([pscustomobject]@{ center = $found.center }); $clicked = ($method -ne 'denied') }
  $res = [pscustomobject]@{
    ok = $true; text = $Text; source = 'vision'; confidence = 'low'
    clicked = $clicked; method = $method; click = $found.center
    band = $found.band; image = $gridImage
    elapsedMs = [int]$sw.ElapsedMilliseconds
    ocrError = $ocrError
    matches = @([pscustomobject]@{ name = "(vision) $Text"; type = 'vision'; rect = $found.band; center = $found.center })
  }
  Write-Out $res
  exit 0
}

# ---------- nothing found ----------
$res = [pscustomobject]@{ ok = $false; text = $Text; source = 'uia+ocr'; reason = ('UIA 与 OCR 都没有命中（视觉兜底已禁用） needle=[' + $Text + '] len=' + $Text.Length + ' codes=' + (($Text.ToCharArray() | ForEach-Object { [int]$_ }) -join ',')); image = $rawImage; ocrError = $ocrError }
Write-Out $res
exit 1
