param([string]$Url, [string]$Title, [string]$StateFile)
$ErrorActionPreference = 'Stop'
[void][Windows.Media.Playback.MediaPlayer, Windows.Media, ContentType = WindowsRuntime]
[void][Windows.Media.Core.MediaSource, Windows.Media.Core, ContentType = WindowsRuntime]
$player = New-Object Windows.Media.Playback.MediaPlayer
$player.Source = [Windows.Media.Core.MediaSource]::CreateFromUri([Uri]$Url)
$player.Play()
$stopFile = $StateFile + '.stop'
for ($i = 0; $i -lt 900; $i++) {
  Start-Sleep -Seconds 1
  $s = [ordered]@{
    playing = ($player.PlaybackSession.PlaybackState -eq 'Playing')
    title = $Title
    position = [double]$player.PlaybackSession.Position.TotalSeconds
    pid = $PID
    at = (Get-Date).ToString('o')
  }
  [IO.File]::WriteAllText($StateFile, ($s | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))
  if (Test-Path $stopFile) { break }
  if ($player.PlaybackSession.PlaybackState -eq 'Paused' -and $i -gt 5) { break }
}
$player.Pause()
$player.Dispose()