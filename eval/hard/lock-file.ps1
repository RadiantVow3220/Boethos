param([string]$Path, [int]$Seconds = 60, [string]$Marker = '')
$ErrorActionPreference = 'Stop'
if ($Marker) { Set-Content -Path $Marker -Value $PID }
$fs = [System.IO.File]::Open($Path, 'Open', 'ReadWrite', 'None')
Start-Sleep -Seconds $Seconds
$fs.Close()
