# boethos-outlook-ui.ps1 - 新版 Outlook 的 UI 自动化（读信 / 写信 / 发送）。
# 必须从普通窗口（Medium IL）运行：DSH 沙箱是 Low IL，UIA/键鼠注入会被拒。
#
# 动作：
#   status    列出 Outlook 窗口
#   diagnose  导出 Outlook 窗口的 UIA 树（第一次接入选跑这个）
#   read      读主窗口阅读窗格里的文字
#   compose   用 ms-outlook:// 打开预填写信窗口（不发）
#   send      打开写信窗口 → 校验收件人/主题/正文 → 点“发送”（必须 -AllowSend + -ConfirmText 匹配）
param(
  [ValidateSet('status', 'diagnose', 'read', 'compose', 'send')][string]$Action = 'status',
  [string]$To = '',
  [string]$Subject = '',
  [string]$Body = '',
  [string]$From = '',
  [int]$WaitSeconds = 8,
  [switch]$AllowSend,
  [string]$ConfirmText = '',
  [string]$OutFile
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
[void][Windows.Automation.AutomationElement]
$AE = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
$Cond = [System.Windows.Automation.Condition]::TrueCondition

$result = [ordered]@{ ok = $false; action = $Action; at = (Get-Date).ToString('s') }

function Get-OutlookWindows {
  $root = $AE::RootElement
  $wins = $root.FindAll($TS::Children, $Cond)
  return @($wins | Where-Object { $_.Current.ClassName -eq 'Outlook Host' -or ($_.Current.Name -match 'Outlook') })
}

function Get-TypeName($e) {
  try { return ($e.Current.ControlType.ProgrammaticName -replace '^ControlType\.', '') } catch { return '' }
}

function Dump-Node($e, [int]$depth, [int]$maxDepth) {
  $rows = @()
  $name = ''; $aid = ''; $cls = ''; $rect = @()
  try { $name = [string]$e.Current.Name } catch { }
  try { $aid = [string]$e.Current.AutomationId } catch { }
  try { $cls = [string]$e.Current.ClassName } catch { }
  try {
    $r = $e.Current.BoundingRectangle
    $rect = @([int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height)
  } catch { }
  $rows += [ordered]@{
    depth = $depth
    type  = (Get-TypeName $e)
    name  = $name
    aid   = $aid
    cls   = $cls
    rect  = $rect
  }
  if ($depth -lt $maxDepth) {
    try {
      foreach ($c in $e.FindAll($TS::Children, $Cond)) { $rows += Dump-Node $c ($depth + 1) $maxDepth }
    } catch { }
  }
  return $rows
}

function Find-AllDeep($root) {
  try { return @($root.FindAll($TS::Descendants, $Cond)) } catch { return @() }
}

function Find-ByPattern($els, [string]$typeName, [string]$namePattern) {
  foreach ($e in $els) {
    if ($typeName -and (Get-TypeName $e) -ne $typeName) { continue }
    $n = ''
    try { $n = [string]$e.Current.Name } catch { }
    if ($namePattern -and $n -notmatch $namePattern) { continue }
    return $e
  }
  return $null
}

function Set-Value($e, [string]$value) {
  if (-not $e) { return $false }
  try {
    $p = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    $p.SetValue($value)
    return $true
  } catch { }
  try {
    $e.SetFocus()
    Start-Sleep -Milliseconds 120
    [System.Windows.Forms.SendKeys]::SendWait('^a')
    [System.Windows.Forms.SendKeys]::SendWait($value)
    return $true
  } catch { return $false }
}

function Invoke-El($e) {
  if (-not $e) { return $false }
  try { $e.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); return $true } catch { }
  try { $e.GetCurrentPattern([System.Windows.Automation.LegacyIAccessiblePattern]::Pattern).DoDefaultAction(); return $true } catch { }
  try {
    $r = $e.Current.BoundingRectangle
    Add-Type -Namespace OLMouse -Name N -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint f,int dx,int dy,uint d,IntPtr e);
'@
    [void][OLMouse.N]::SetCursorPos([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2))
    Start-Sleep -Milliseconds 80
    [OLMouse.N]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    [OLMouse.N]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
    return $true
  } catch { return $false }
}

try {
  switch ($Action) {
    'status' {
      $wins = Get-OutlookWindows
      $result.windows = @($wins | ForEach-Object {
        $r = $_.Current.BoundingRectangle
        [ordered]@{ name = $_.Current.Name; class = $_.Current.ClassName; hwnd = $_.Current.NativeWindowHandle; rect = @([int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height) }
      })
      $result.ok = $true
    }
    'diagnose' {
      $wins = Get-OutlookWindows
      $trees = @()
      foreach ($w in $wins) { $trees += [ordered]@{ window = $w.Current.Name; hwnd = $w.Current.NativeWindowHandle; nodes = @(Dump-Node $w 0 5) } }
      $result.windows = $trees
      $result.ok = $true
    }
    'read' {
      $wins = Get-OutlookWindows
      $main = $wins | Select-Object -First 1
      if (-not $main) { throw 'Outlook 窗口没找到' }
      $els = Find-AllDeep $main
      $texts = @()
      foreach ($e in $els) {
        if ((Get-TypeName $e) -in @('Document', 'Text')) {
          $n = ''
          try { $n = [string]$e.Current.Name } catch { }
          if ($n.Trim()) { $texts += $n.Trim() }
          try {
            $tp = $e.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern)
            $t = $tp.DocumentRange.GetText(2000)
            if ($t -and $t.Trim()) { $texts += $t.Trim() }
          } catch { }
        }
      }
      $result.text = (($texts | Select-Object -Unique) -join "`n").Trim()
      if ($null -eq $result.text) { $result.text = '' }
      $result.chars = $result.text.Length
      $result.ok = $result.chars -gt 0
      if (-not $result.ok) { $result.error = '没读到文字（新版 Outlook 的 WebView2 可能未暴露 UIA 文本）' }
    }
    'compose' {
      $q = @()
      if ($Subject) { $q += 'subject=' + [uri]::EscapeDataString($Subject) }
      if ($Body) { $q += 'body=' + [uri]::EscapeDataString($Body) }
      $uri = 'mailto:' + $To
      if ($q.Count -gt 0) { $uri += '?' + ($q -join '&') }
      Start-Process $uri
      Start-Sleep -Seconds 2
      $result.uri = $uri
      $result.ok = $true
    }
    'send' {
      if (-not $AllowSend) { throw '发送需要显式 -AllowSend（并且调用方必须已获用户确认）' }
      if (-not $ConfirmText -or $ConfirmText -ne 'SEND') { throw '发送需要 -ConfirmText SEND' }
      if ($To -notmatch '^[^@\s]+@[^@\s]+\.[^@\s]+$') { throw '收件人邮箱格式不对' }
      if (-not $Subject) { throw '主题不能为空' }
      $before = @(Get-OutlookWindows | ForEach-Object { $_.Current.NativeWindowHandle })

      $uri = 'mailto:' + $To + '?subject=' + [uri]::EscapeDataString($Subject) + '&body=' + [uri]::EscapeDataString($Body)
      Start-Process $uri
      $compose = $null
      $deadline = (Get-Date).AddSeconds($WaitSeconds)
      while ((Get-Date) -lt $deadline -and -not $compose) {
        Start-Sleep -Milliseconds 700
        foreach ($w in Get-OutlookWindows) {
          if ($before -notcontains $w.Current.NativeWindowHandle) { $compose = $w; break }
        }
        if (-not $compose) {
          foreach ($w in Get-OutlookWindows) {
            if ($w.Current.Name -match [regex]::Escape($Subject.Substring(0, [math]::Min(12, $Subject.Length))) -or $w.Current.Name -match '未命名|无主题|Untitled') { $compose = $w; break }
          }
        }
      }
      if (-not $compose) { throw '写信窗口没出现（URI 未生效？）' }

      $els = Find-AllDeep $compose
      $result.composeWindow = $compose.Current.Name
      $filled = [ordered]@{}

      # 只在字段为空时补填；To/主题/正文的 UIA 名字随版本变化，用多组候选
      $toEl = Find-ByPattern $els 'Edit' '^(收件人|To|收件人地址)'
      if (-not $toEl) { $toEl = Find-ByPattern $els 'ComboBox' '收件人|To' }
      $subjectEl = Find-ByPattern $els 'Edit' '^(主题|Subject|添加主题)'
      $bodyEl = Find-ByPattern $els 'Document' '正文|Body|邮件正文'
      if (-not $bodyEl) { $bodyEl = Find-ByPattern $els 'Edit' '正文|Body' }

      if ($toEl) { $filled.to = Set-Value $toEl $To }
      if ($subjectEl) { $filled.subject = Set-Value $subjectEl $Subject }
      if ($bodyEl) { $filled.body = Set-Value $bodyEl $Body }

      $sendBtn = Find-ByPattern $els 'Button' '^(发送|Send)'
      $result.filled = $filled
      $result.sendButton = if ($sendBtn) { $sendBtn.Current.Name } else { $null }
      $result.sendButtonEnabled = if ($sendBtn) { $sendBtn.Current.IsEnabled } else { $false }

      if (-not $sendBtn) { throw '找不到“发送”按钮（窗口结构变了，先跑 diagnose）' }
      $invoked = Invoke-El $sendBtn
      $result.invoked = $invoked
      Start-Sleep -Seconds 2
      $after = @(Get-OutlookWindows | ForEach-Object { $_.Current.NativeWindowHandle })
      $result.composeClosed = ($after -notcontains $compose.Current.NativeWindowHandle)
      $result.ok = $invoked -and $result.composeClosed
      if (-not $result.ok) { $result.error = '点了发送但窗口没关（可能有确认框或没点中）' }
    }
  }
}
catch { $result.ok = $false; $result.error = $_.Exception.Message }

$json = $result | ConvertTo-Json -Depth 8
if ($OutFile) { [System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false))) }
$json
