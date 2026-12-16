# boethos-outlook.ps1 - 通过 URI 唤起新版 Outlook 写草稿/打开应用（不发信）。
# 新版 Outlook（olk.exe，WebView2）没有 COM 接口，只能走协议激活：
#   ms-outlook://compose?to=...&subject=...&body=...
param(
  [ValidateSet('draft', 'open')][string]$Action = 'draft',
  [string]$To = '',
  [string]$Subject = '',
  [string]$Body = '',
  [string]$OutFile
)

$ErrorActionPreference = 'Stop'
$result = @{ ok = $false; action = $Action }

try {
  if ($Action -eq 'open') {
    Start-Process 'shell:AppsFolder\Microsoft.OutlookForWindows_8wekyb3d8bbwe!Microsoft.OutlookforWindows'
    $result.ok = $true
    $result.launched = 'outlook'
  }
  else {
    if ($To -and $To -notmatch '^[^@\s]+@[^@\s]+\.[^@\s]+$') { throw 'invalid to address' }
    # 新版 Outlook 桌面端实测：mailto: 能稳定唤起预填写信窗口；ms-outlook://compose 在桌面端不生效
    $q = @()
    if ($Subject) { $q += 'subject=' + [uri]::EscapeDataString($Subject) }
    if ($Body) { $q += 'body=' + [uri]::EscapeDataString($Body) }
    $uri = 'mailto:' + $To
    if ($q.Count -gt 0) { $uri += '?' + ($q -join '&') }
    Start-Process $uri
    $result.ok = $true
    $result.uri = $uri
    $result.launched = 'compose'
  }
}
catch { $result.error = $_.Exception.Message }

$json = $result | ConvertTo-Json -Compress
if ($OutFile) { [System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false))) }
$json
