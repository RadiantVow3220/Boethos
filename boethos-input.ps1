# boethos-input.ps1 - boethos 的键盘/滚轮执行器（best-effort）。
# 与 ui-find 的点击一样，Low IL 沙箱里可能被拒绝或静默无效；结果写 JSON。
param(
  [ValidateSet('type', 'key', 'scroll')][string]$Action,
  [string]$Text,
  [string]$Key,
  [string]$Direction = 'down',
  [int]$Amount = 600,
  [string]$OutFile,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$result = @{ ok = $false; action = $Action }
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Namespace BoInput -Name N -MemberDefinition @'
[DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, uint data, IntPtr extra);
'@

# 键名归一化：去空格、按 + 拆分，兼容大小写与 "Ctrl + C" 这类写法。
function Get-NormalizedKeyName([string]$raw) {
  if ([string]::IsNullOrWhiteSpace($raw)) { return '' }
  $parts = $raw.Trim() -split '\s*\+\s*'
  $norm = @()
  foreach ($p in $parts) {
    $t = ($p -replace '\s+', '')
    if (-not $t) { return '' }
    $norm += $t.ToLowerInvariant()
  }
  return ($norm -join '+')
}

# 归一化键名 -> @(规范显示名, SendKeys 发送串)
$keyMap = @{
  'enter' = @('Enter', '{ENTER}'); 'return' = @('Enter', '{ENTER}');
  'tab' = @('Tab', '{TAB}');
  'escape' = @('Escape', '{ESC}'); 'esc' = @('Escape', '{ESC}');
  'up' = @('Up', '{UP}'); 'down' = @('Down', '{DOWN}'); 'left' = @('Left', '{LEFT}'); 'right' = @('Right', '{RIGHT}');
  'backspace' = @('Backspace', '{BACKSPACE}'); 'back' = @('Backspace', '{BACKSPACE}');
  'delete' = @('Delete', '{DELETE}'); 'del' = @('Delete', '{DELETE}');
  'home' = @('Home', '{HOME}'); 'end' = @('End', '{END}');
  'pageup' = @('PageUp', '{PGUP}'); 'pagedown' = @('PageDown', '{PGDN}');
  'space' = @('Space', ' ');
  'f2' = @('F2', '{F2}'); 'f4' = @('F4', '{F4}'); 'f5' = @('F5', '{F5}'); 'f11' = @('F11', '{F11}'); 'f12' = @('F12', '{F12}');
  'ctrl+a' = @('Ctrl+A', '^a');
  'ctrl+c' = @('Ctrl+C', '^c');
  'ctrl+v' = @('Ctrl+V', '^v');
  'ctrl+x' = @('Ctrl+X', '^x');
  'ctrl+z' = @('Ctrl+Z', '^z');
  'ctrl+s' = @('Ctrl+S', '^s');
  'ctrl+f' = @('Ctrl+F', '^f');
  'ctrl+w' = @('Ctrl+W', '^w');
  'ctrl+t' = @('Ctrl+T', '^t');
  'ctrl+y' = @('Ctrl+Y', '^y');
  'ctrl+p' = @('Ctrl+P', '^p');
  'alt+tab' = @('Alt+Tab', '%{TAB}');
  'alt+f4' = @('Alt+F4', '%{F4}');
  'ctrl+shift+esc' = @('Ctrl+Shift+Esc', '^+{ESC}');
  'ctrl+shift+escape' = @('Ctrl+Shift+Esc', '^+{ESC}');
}

try {
  switch ($Action) {
    'type' {
      if ([string]::IsNullOrEmpty($Text)) { throw 'empty text' }
      $safe = [regex]::Replace($Text, '([+^%~(){}\[\]])', '{$1}')
      [System.Windows.Forms.SendKeys]::SendWait($safe)
      $result.ok = $true
    }
    'key' {
      $normKey = Get-NormalizedKeyName $Key
      if (-not $normKey -or -not $keyMap.ContainsKey($normKey)) { throw "key not allowed: $Key" }
      $entry = $keyMap[$normKey]
      if ($DryRun) {
        $result.key = $entry[0]
        $result.ok = $true
      } else {
        [System.Windows.Forms.SendKeys]::SendWait($entry[1])
        $result.ok = $true
      }
    }
    'scroll' {
      $delta = if ($Direction -eq 'up') { $Amount } else { -$Amount }
      [BoInput.N]::mouse_event(0x0800, 0, 0, [uint32]$delta, [IntPtr]::Zero)
      Start-Sleep -Milliseconds 80
      $result.ok = $true
    }
  }
}
catch { $result.error = $_.Exception.Message }

$json = $result | ConvertTo-Json -Compress
if ($OutFile) { [System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false))) }
$json
