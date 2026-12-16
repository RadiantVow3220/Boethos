param(
  [int]$X, [int]$Y,
  [string]$Before, [string]$After,
  [string]$Label = '',
  [int]$MoveMs = 280,
  [int]$HoldMs = 260,
  [switch]$NoClick,
  [switch]$NoOverlay
)

# Boethos Auto Computer Use (Beta): 可见虚拟鼠标点击（单次调用完成全部动作）。
# 流程：DPI aware -> 截屏 Before（无覆盖层）-> 置顶透明覆盖层动画（亮黄箭头 + 点击涟漪 + 可选标签）
#       -> 关闭覆盖层 -> SetCursorPos + mouse_event 左键点击（除非 -NoClick）-> 等 250ms -> 截屏 After。
# 坐标：主屏幕物理像素（与 [System.Windows.Forms.Screen]::PrimaryScreen.Bounds 一致）。
# 兼容计划任务 Medium IL / PowerShell 5.1；只用 PS 5.1 语法。
# stdout 只输出最后一行 JSON：{"ok":..,"x":..,"y":..,"before":"..","after":"..","clicked":..,"label":"..","error":""}

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }

$Root = 'D:\AI\boethos'
if ($PSScriptRoot) { $Root = $PSScriptRoot }
$AcuDir = Join-Path (Join-Path $Root 'shots') 'acu'

$Res = [ordered]@{
  ok = $false
  x = $X
  y = $Y
  before = ''
  after = ''
  clicked = $false
  label = [string]$Label
  error = ''
}

$timePeriodSet = $false
$ScreenBounds = $null

function Save-AcuScreenshot([string]$path) {
  $dir = [IO.Path]::GetDirectoryName($path)
  if ($dir) { [void][IO.Directory]::CreateDirectory($dir) }
  $bmp = New-Object System.Drawing.Bitmap $script:ScreenBounds.Width, $script:ScreenBounds.Height
  try {
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $g.CopyFromScreen($script:ScreenBounds.Left, $script:ScreenBounds.Top, 0, 0, $bmp.Size)
    } finally {
      $g.Dispose()
    }
    $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally {
    $bmp.Dispose()
  }
  if (-not (Test-Path -LiteralPath $path)) { throw ('截图未生成: ' + $path) }
  $len = (Get-Item -LiteralPath $path).Length
  if ($len -le 0) { throw ('截图为空: ' + $path) }
  return $len
}

try {
  # ---------- Win32 P/Invoke（不依赖 WinForms，先设 DPI 再加载 WinForms） ----------
  if (-not ('AcuWin.Native' -as [type])) {
    Add-Type -Namespace AcuWin -Name Native -MemberDefinition @'
[DllImport("user32.dll", SetLastError = true)] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll", SetLastError = true)] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, uint data, IntPtr extra);
[DllImport("winmm.dll")] public static extern uint timeBeginPeriod(uint ms);
[DllImport("winmm.dll")] public static extern uint timeEndPeriod(uint ms);
'@
  }
  $dpiOk = $false
  try { $dpiOk = [AcuWin.Native]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch { }
  if (-not $dpiOk) {
    try { [void][AcuWin.Native]::SetProcessDPIAware() } catch { }
  }

  Add-Type -AssemblyName System.Drawing
  Add-Type -AssemblyName System.Windows.Forms
  try { [void][AcuWin.Native]::timeBeginPeriod(1); $timePeriodSet = $true } catch { }
  $script:ScreenBounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds

  # ---------- 默认输出路径 ----------
  if ([string]::IsNullOrWhiteSpace($Before) -or [string]::IsNullOrWhiteSpace($After)) {
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
    if ([string]::IsNullOrWhiteSpace($Before)) { $Before = Join-Path $AcuDir ($stamp + '-before.png') }
    if ([string]::IsNullOrWhiteSpace($After)) { $After = Join-Path $AcuDir ($stamp + '-after.png') }
  }
  $Before = [IO.Path]::GetFullPath($Before)
  $After = [IO.Path]::GetFullPath($After)

  # ---------- 坐标校验（物理像素、主屏范围内） ----------
  $sb = $script:ScreenBounds
  $inBounds = ($X -ge $sb.Left) -and ($X -lt ($sb.Left + $sb.Width)) -and ($Y -ge $sb.Top) -and ($Y -lt ($sb.Top + $sb.Height))
  if (-not $inBounds) {
    throw ('坐标不在主屏幕范围内: ' + $X + ',' + $Y + ' (主屏 ' + $sb.Left + ',' + $sb.Top + ' ' + $sb.Width + 'x' + $sb.Height + ')')
  }

  # ---------- 1) 点击前截屏（此时还没有覆盖层） ----------
  [void](Save-AcuScreenshot $Before)
  $Res.before = $Before

  # ---------- 2) 可见虚拟鼠标覆盖层：置顶、无边框、TransparencyKey、不激活、不挡鼠标 ----------
  if (-not $NoOverlay) {
    if (-not ('AcuOverlayForm' -as [type])) {
      $overlayCode = @'
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public class AcuOverlayForm : Form
{
    [DllImport("user32.dll", EntryPoint = "GetWindowLongA")]
    private static extern int GetWindowLong32(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongA")]
    private static extern int SetWindowLong32(IntPtr hWnd, int nIndex, int dwNewLong);
    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")]
    private static extern bool SetLayeredWindowAttributes(IntPtr hWnd, uint crKey, byte bAlpha, uint dwFlags);
    [DllImport("winmm.dll")]
    private static extern uint timeBeginPeriod(uint ms);
    [DllImport("winmm.dll")]
    private static extern uint timeEndPeriod(uint ms);

    private const int GWL_EXSTYLE = -20;
    private const int WS_EX_TRANSPARENT = 0x00000020;
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private const int WS_EX_LAYERED = 0x00080000;
    private const int WS_EX_NOACTIVATE = 0x08000000;
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOMOVE = 0x0002;
    private const uint SWP_NOACTIVATE = 0x0010;
    private const uint SWP_SHOWWINDOW = 0x0040;
    private const uint LWA_COLORKEY = 0x00000001;

    // 颜色键用近乎纯黑的 (1,0,1)：透明区域在屏幕上完全不可见，
    // 抗锯齿边缘与颜色键混合后也只会有很暗的描边，不会出现品红毛边。
    private static readonly Color KeyColor = Color.FromArgb(1, 0, 1);
    private static readonly Color ArrowFill = Color.FromArgb(253, 253, 31);    // #FDFD1F
    private static readonly Color ArrowEdge = Color.FromArgb(20, 20, 24);
    private static readonly Color RippleOuter = Color.FromArgb(255, 90, 77);   // #FF5A4D
    private static readonly Color RippleInner = Color.FromArgb(0, 255, 162);   // #00FFA2
    private static readonly Color LabelBack = Color.FromArgb(16, 16, 20);
    private static readonly Color LabelEdge = Color.FromArgb(253, 253, 31);
    private static readonly Color LabelText = Color.FromArgb(255, 255, 255);

    private int originScreenX;
    private int originScreenY;
    private int targetScreenX;
    private int targetScreenY;
    private double arrowScreenX;
    private double arrowScreenY;
    private string labelText = "";
    private int phase = 0;        // 0 = 移动阶段, 1 = 点击涟漪/停留阶段
    private double rippleT = 0.0; // 停留阶段进度 0..1

    public AcuOverlayForm()
    {
        this.AutoScaleMode = AutoScaleMode.None;
        this.FormBorderStyle = FormBorderStyle.None;
        this.ShowInTaskbar = false;
        this.TopMost = true;
        this.StartPosition = FormStartPosition.Manual;
        this.BackColor = KeyColor;
        this.TransparencyKey = KeyColor;
        this.DoubleBuffered = true;
        this.SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.SupportsTransparentBackColor, true);
        this.UpdateStyles();
        this.Text = "BoethosVirtualMouse";
    }

    // 显示时不激活窗口（配合 WS_EX_NOACTIVATE，覆盖层不会抢焦点）。
    protected override bool ShowWithoutActivation { get { return true; } }

    protected override CreateParams CreateParams
    {
        get
        {
            CreateParams cp = base.CreateParams;
            cp.ExStyle |= WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT | WS_EX_LAYERED;
            return cp;
        }
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        ApplyNoActivateStyle();
    }

    // 在窗口句柄上强制补 WS_EX_NOACTIVATE/TOOLWINDOW/TRANSPARENT/LAYERED，并重新确认颜色键。
    private void ApplyNoActivateStyle()
    {
        IntPtr h = this.Handle;
        int ex = GetWindowLong32(h, GWL_EXSTYLE);
        int want = ex | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT | WS_EX_LAYERED;
        if (want != ex) { SetWindowLong32(h, GWL_EXSTYLE, want); }
        uint key = (uint)(KeyColor.R | (KeyColor.G << 8) | (KeyColor.B << 16));
        SetLayeredWindowAttributes(h, key, 0, LWA_COLORKEY);
    }

    private void ApplyTopMost()
    {
        SetWindowPos(this.Handle, new IntPtr(-1), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
    }

    private void RenderFrame()
    {
        this.Invalidate();
        this.Update();
        Application.DoEvents();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        Graphics g = e.Graphics;
        g.Clear(KeyColor);
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
        g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;

        float tx = (float)(targetScreenX - originScreenX);
        float ty = (float)(targetScreenY - originScreenY);
        float ax = (float)(arrowScreenX - originScreenX);
        float ay = (float)(arrowScreenY - originScreenY);

        if (phase == 1)
        {
            DrawRipple(g, tx, ty);
        }
        DrawArrow(g, ax, ay);
        if (labelText != null && labelText.Length > 0)
        {
            DrawLabel(g, tx, ty);
        }
    }

    private void DrawArrow(Graphics g, float x, float y)
    {
        // 约 27 x 41 物理像素（4K/150% 下也清晰可见）
        PointF[] pts = new PointF[] {
            new PointF(x, y),
            new PointF(x, y + 35f),
            new PointF(x + 8.6f, y + 27.2f),
            new PointF(x + 14.8f, y + 40.5f),
            new PointF(x + 21.4f, y + 37.8f),
            new PointF(x + 15.2f, y + 25.4f),
            new PointF(x + 27.0f, y + 24.6f)
        };
        using (GraphicsPath path = new GraphicsPath())
        {
            path.AddPolygon(pts);
            using (SolidBrush fill = new SolidBrush(ArrowFill))
            {
                g.FillPath(fill, path);
            }
            using (Pen edge = new Pen(ArrowEdge, 2.4f))
            {
                edge.LineJoin = LineJoin.Round;
                g.DrawPath(edge, path);
            }
        }
    }

    private void DrawRipple(Graphics g, float cx, float cy)
    {
        double t = rippleT;
        if (t < 0.0) { t = 0.0; }
        if (t > 1.0) { t = 1.0; }
        float eo = (float)(1.0 - Math.Pow(1.0 - t, 3.0));

        // 外环扩散：半径 7 -> 42，线宽 5.5 -> 1.8
        float r1 = 7.0f + 35.0f * eo;
        float w1 = 5.5f - 3.7f * (float)t;
        using (Pen p1 = new Pen(RippleOuter, w1))
        {
            p1.Alignment = PenAlignment.Center;
            g.DrawEllipse(p1, cx - r1, cy - r1, r1 * 2f, r1 * 2f);
        }

        // 内环收缩：半径 24 -> 5（#00FFA2）
        float r2 = 24.0f - 19.0f * eo;
        if (r2 < 3.0f) { r2 = 3.0f; }
        using (Pen p2 = new Pen(RippleInner, 2.8f))
        {
            g.DrawEllipse(p2, cx - r2, cy - r2, r2 * 2f, r2 * 2f);
        }

        // 中心点
        float r3 = 4.6f - 2.2f * (float)t;
        using (SolidBrush b = new SolidBrush(RippleOuter))
        {
            g.FillEllipse(b, cx - r3, cy - r3, r3 * 2f, r3 * 2f);
        }
    }

    private static Font CreateLabelFont()
    {
        try
        {
            return new Font("Microsoft YaHei UI", 12.5f, FontStyle.Bold, GraphicsUnit.Point);
        }
        catch
        {
            return new Font(FontFamily.GenericSansSerif, 12.5f, FontStyle.Bold, GraphicsUnit.Point);
        }
    }

    private void DrawLabel(Graphics g, float tx, float ty)
    {
        using (Font font = CreateLabelFont())
        using (StringFormat sf = new StringFormat(StringFormat.GenericTypographic))
        {
            sf.Alignment = StringAlignment.Near;
            sf.LineAlignment = StringAlignment.Near;
            sf.FormatFlags = sf.FormatFlags | StringFormatFlags.NoWrap;
            sf.Trimming = StringTrimming.None;
            SizeF sz = g.MeasureString(labelText, font, 1000, sf);
            float padX = 12f;
            float padY = 7f;
            float w = sz.Width + padX * 2f;
            float h = sz.Height + padY * 2f;
            float areaW = (float)this.ClientSize.Width;
            float areaH = (float)this.ClientSize.Height;

            float bx = tx + 34f;
            float by = ty + 24f;
            if (bx + w > areaW - 8f) { bx = tx - 34f - w; }
            if (by + h > areaH - 8f) { by = ty - 24f - h; }
            if (bx < 8f) { bx = 8f; }
            if (by < 8f) { by = 8f; }
            if (bx + w > areaW - 8f) { bx = Math.Max(8f, areaW - 8f - w); }
            if (by + h > areaH - 8f) { by = Math.Max(8f, areaH - 8f - h); }

            RectangleF box = new RectangleF(bx, by, w, h);
            using (GraphicsPath path = RoundRect(box, 9f))
            {
                using (SolidBrush back = new SolidBrush(LabelBack))
                {
                    g.FillPath(back, path);
                }
                using (Pen edge = new Pen(LabelEdge, 2.0f))
                {
                    g.DrawPath(edge, path);
                }
            }
            using (SolidBrush tb = new SolidBrush(LabelText))
            {
                g.DrawString(labelText, font, tb, new RectangleF(bx + padX, by + padY, sz.Width + 2f, sz.Height + 2f), sf);
            }
        }
    }

    private static GraphicsPath RoundRect(RectangleF r, float radius)
    {
        GraphicsPath p = new GraphicsPath();
        float d = radius * 2f;
        if (d > r.Width) { d = r.Width; }
        if (d > r.Height) { d = r.Height; }
        p.AddArc(r.X, r.Y, d, d, 180f, 90f);
        p.AddArc(r.Right - d, r.Y, d, d, 270f, 90f);
        p.AddArc(r.Right - d, r.Bottom - d, d, d, 0f, 90f);
        p.AddArc(r.X, r.Bottom - d, d, d, 90f, 90f);
        p.CloseFigure();
        return p;
    }

    private static double EaseInOut(double t)
    {
        if (t < 0.0) { t = 0.0; }
        if (t > 1.0) { t = 1.0; }
        // smoothstep：缓入缓出
        return t * t * (3.0 - 2.0 * t);
    }

    private static double EaseOut(double t)
    {
        if (t < 0.0) { t = 0.0; }
        if (t > 1.0) { t = 1.0; }
        return 1.0 - Math.Pow(1.0 - t, 3.0);
    }

    // 显示覆盖层并播放完整动画（移动 -> 到点涟漪停留），结束后隐藏并释放窗口。
    // 动画期间不激活任何窗口、不移动真实光标、不拦截鼠标。
    public static void Flash(int fromX, int fromY, int toX, int toY, string label, int moveMs, int holdMs)
    {
        if (moveMs < 0) { moveMs = 0; }
        if (holdMs < 0) { holdMs = 0; }

        // 覆盖层只覆盖「起点->终点」包围盒 + 内边距（而不是整块虚拟屏）：
        // 透明窗口更小、每帧重绘更快，动画能贴合 MoveMs/HoldMs 时长。
        int padLeft = 72;
        int padTop = 72;
        int padRight = 600;
        int padBottom = 190;
        int rx1 = Math.Min(fromX, toX) - padLeft;
        int ry1 = Math.Min(fromY, toY) - padTop;
        int rx2 = Math.Max(fromX, toX) + padRight;
        int ry2 = Math.Max(fromY, toY) + padBottom;
        Rectangle vs = SystemInformation.VirtualScreen;
        Rectangle win = Rectangle.Intersect(vs, new Rectangle(rx1, ry1, rx2 - rx1, ry2 - ry1));
        if (win.Width < 8 || win.Height < 8) { win = vs; }

        timeBeginPeriod(1);
        AcuOverlayForm form = new AcuOverlayForm();
        try
        {
            form.originScreenX = win.Left;
            form.originScreenY = win.Top;
            form.targetScreenX = toX;
            form.targetScreenY = toY;
            form.arrowScreenX = fromX;
            form.arrowScreenY = fromY;
            form.labelText = label == null ? "" : label;
            form.Location = win.Location;
            form.Size = win.Size;
            form.Show();
            form.ApplyNoActivateStyle();
            form.ApplyTopMost();
            Application.DoEvents();

            Stopwatch sw = Stopwatch.StartNew();
            double moveMsD = (double)moveMs;
            double holdMsD = (double)holdMs;

            // 移动阶段：约 12ms 一帧，总帧数限制在 8..30（默认 280ms -> 约 23 帧）。
            // 进度按真实经过时间计算：即使某帧渲染偏慢，也会在 moveMs 内到达终点。
            int moveFrames = (int)Math.Round(Math.Max(1, moveMs) / 12.0);
            if (moveFrames < 8) { moveFrames = 8; }
            if (moveFrames > 30) { moveFrames = 30; }
            if (moveMs <= 0) { moveFrames = 1; }

            form.phase = 0;
            for (int i = 0; i <= moveFrames; i++)
            {
                if (i > 0 && moveMsD > 0.0)
                {
                    double due = moveMsD * ((double)i / (double)moveFrames);
                    double wait = due - sw.Elapsed.TotalMilliseconds;
                    if (wait > 0.5) { Thread.Sleep((int)Math.Round(wait)); }
                }
                double elapsed = sw.Elapsed.TotalMilliseconds;
                double progress = 1.0;
                if (moveMsD > 0.0)
                {
                    progress = elapsed / moveMsD;
                    if (progress > 1.0) { progress = 1.0; }
                }
                double e = EaseInOut(progress);
                form.arrowScreenX = fromX + (toX - fromX) * e;
                form.arrowScreenY = fromY + (toY - fromY) * e;
                form.RenderFrame();
                if (moveMsD > 0.0 && sw.Elapsed.TotalMilliseconds >= moveMsD) { break; }
            }
            form.arrowScreenX = toX;
            form.arrowScreenY = toY;

            // 点击/停留阶段：涟漪扩散/收缩，持续 holdMs。
            long holdStart = sw.ElapsedMilliseconds;
            int holdFrames = (int)Math.Round(Math.Max(1, holdMs) / 12.0);
            if (holdFrames < 6) { holdFrames = 6; }
            if (holdFrames > 24) { holdFrames = 24; }
            if (holdMs <= 0) { holdFrames = 1; }

            form.phase = 1;
            for (int i = 0; i <= holdFrames; i++)
            {
                if (i > 0 && holdMsD > 0.0)
                {
                    double due = holdMsD * ((double)i / (double)holdFrames);
                    double wait = due - (double)(sw.ElapsedMilliseconds - holdStart);
                    if (wait > 0.5) { Thread.Sleep((int)Math.Round(wait)); }
                }
                double elapsed = (double)(sw.ElapsedMilliseconds - holdStart);
                double progress = 1.0;
                if (holdMsD > 0.0)
                {
                    progress = elapsed / holdMsD;
                    if (progress > 1.0) { progress = 1.0; }
                }
                form.rippleT = progress;
                form.RenderFrame();
                if (holdMsD > 0.0 && elapsed >= holdMsD) { break; }
            }
            double holdLeft = holdMsD - (double)(sw.ElapsedMilliseconds - holdStart);
            if (holdLeft > 0.5) { Thread.Sleep((int)Math.Round(holdLeft)); }
        }
        finally
        {
            try { form.Hide(); } catch { }
            try { form.Close(); } catch { }
            try { form.Dispose(); } catch { }
            timeEndPeriod(1);
        }
    }
}
'@
      Add-Type -TypeDefinition $overlayCode -ReferencedAssemblies @('System.dll', 'System.Core.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll')
    }
    $cursor = [System.Windows.Forms.Cursor]::Position
    $mv = $MoveMs
    if ($mv -lt 0) { $mv = 0 }
    $hd = $HoldMs
    if ($hd -lt 0) { $hd = 0 }
    [AcuOverlayForm]::Flash($cursor.X, $cursor.Y, $X, $Y, [string]$Label, $mv, $hd)
  }

  # ---------- 3) 真正点击（覆盖层此刻已隐藏；-NoClick 时跳过） ----------
  if (-not $NoClick) {
    $moved = $false
    try { $moved = [AcuWin.Native]::SetCursorPos($X, $Y) } catch { $moved = $false }
    if (-not $moved) {
      throw ('SetCursorPos 失败（可能被低完整性沙箱或权限策略拒绝）: ' + $X + ',' + $Y)
    }
    Start-Sleep -Milliseconds 60
    $pos = [System.Windows.Forms.Cursor]::Position
    if ($pos.X -ne $X -or $pos.Y -ne $Y) {
      throw ('光标未到达目标位置: 期望 ' + $X + ',' + $Y + ' 实际 ' + $pos.X + ',' + $pos.Y)
    }
    [AcuWin.Native]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)  # LEFTDOWN
    Start-Sleep -Milliseconds 40
    [AcuWin.Native]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)  # LEFTUP
    $Res.clicked = $true
  }

  # ---------- 4) 点击后等待约 250ms 再截屏（覆盖层已关闭） ----------
  Start-Sleep -Milliseconds 250
  [void](Save-AcuScreenshot $After)
  $Res.after = $After
  $Res.ok = $true
} catch {
  $Res.ok = $false
  $Res.error = $_.Exception.Message
} finally {
  if ($timePeriodSet) {
    try { [void][AcuWin.Native]::timeEndPeriod(1) } catch { }
  }
}

# stdout 只输出这一行 JSON
$json = $Res | ConvertTo-Json -Compress
Write-Output $json
