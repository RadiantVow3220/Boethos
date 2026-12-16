# boethos-autostart.ps1 - 开机自启开关（只启动后台服务，不弹窗口）。
param([ValidateSet('on', 'off', 'status')][string]$Action = 'status')

$startup = [Environment]::GetFolderPath('Startup')
$lnkPath = Join-Path $startup 'boethos services.lnk'
$target = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
$args = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "D:\AI\boethos\boethos-services.ps1"'

switch ($Action) {
  'on' {
    $ws = New-Object -ComObject WScript.Shell
    $l = $ws.CreateShortcut($lnkPath)
    $l.TargetPath = $target
    $l.Arguments = $args
    $l.WorkingDirectory = 'D:\AI\boethos'
    $l.IconLocation = 'D:\AI\boethos\ui\boethos.ico'
    $l.Description = 'boethos background services (llama-server + local UI server)'
    $l.WindowStyle = 7
    $l.Save()
    "autostart ON  $lnkPath"
  }
  'off' {
    if (Test-Path $lnkPath) { Remove-Item $lnkPath -Force }
    "autostart OFF"
  }
  'status' {
    if (Test-Path $lnkPath) { "autostart: ON  $lnkPath" } else { "autostart: OFF  $lnkPath" }
  }
}
