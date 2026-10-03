# PowerShell 7 background children must not create a console. WindowStyle alone
# is insufficient when Windows Terminal owns console delegation. Keep real PID,
# streams, arguments and caller's Job Object; do not wrap the provider process.
function Start-NoConsoleProcess {
  param([string]$FilePath, [string[]]$Arguments, [string]$WorkingDirectory,
    [string]$InputPath, [string]$OutputPath, [string]$ErrorPath)
  $Info = [Diagnostics.ProcessStartInfo]::new()
  $Info.FileName = $FilePath
  $Info.WorkingDirectory = $WorkingDirectory
  $Info.UseShellExecute = $false
  $Info.CreateNoWindow = $true
  $Info.RedirectStandardInput = $true
  $Info.RedirectStandardOutput = $true
  $Info.RedirectStandardError = $true
  foreach ($Argument in $Arguments) { $Info.ArgumentList.Add($Argument) }
  $Child = [Diagnostics.Process]::new()
  $Child.StartInfo = $Info
  $OutStream = $null; $ErrStream = $null; $Started = $false
  try {
    $OutStream = [IO.File]::Create($OutputPath)
    $ErrStream = [IO.File]::Create($ErrorPath)
    if (-not $Child.Start()) { throw 'Background child failed to start' }
    $Started = $true
    $OutTask = $Child.StandardOutput.BaseStream.CopyToAsync($OutStream)
    $ErrTask = $Child.StandardError.BaseStream.CopyToAsync($ErrStream)
    $Child | Add-Member -NotePropertyName StarforgeStreams -NotePropertyValue @($OutStream, $ErrStream, $OutTask, $ErrTask)
    if ($InputPath) {
      $InStream = [IO.File]::OpenRead($InputPath)
      try { $InStream.CopyTo($Child.StandardInput.BaseStream) } finally { $InStream.Dispose() }
    }
    $Child.StandardInput.Close()
    return $Child
  } catch {
    if ($Started -and -not $Child.HasExited) { $Child.Kill() }
    if ($OutStream) { $OutStream.Dispose() }
    if ($ErrStream) { $ErrStream.Dispose() }
    $Child.Dispose()
    throw
  }
}
function Wait-NoConsoleProcess {
  param([Diagnostics.Process]$Child)
  try {
    $Child.WaitForExit()
    $Child.StarforgeStreams[2].GetAwaiter().GetResult() | Out-Null
    $Child.StarforgeStreams[3].GetAwaiter().GetResult() | Out-Null
  } finally {
    $Child.StarforgeStreams[0].Dispose()
    $Child.StarforgeStreams[1].Dispose()
  }
}
