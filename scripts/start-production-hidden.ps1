$ErrorActionPreference = 'Stop'
# Task Scheduler must wait for the actual server, not a detached launcher.
# Launch this script with PowerShell -WindowStyle Hidden. The Node child inherits
# that hidden console; closing an unrelated terminal cannot send it Ctrl+C.
$NodeExecutable = 'C:\Program Files\nodejs\node.exe'
$ProductionEnv = 'C:\Starforge\shared\production.env'
$Runner = 'C:\Starforge\shared\service-runner.mjs'
foreach ($Required in @($NodeExecutable, $ProductionEnv, $Runner)) {
  if (-not (Test-Path -LiteralPath $Required -PathType Leaf)) { throw "Missing production file: $Required" }
}
& $NodeExecutable "--env-file=$ProductionEnv" $Runner
exit $LASTEXITCODE
