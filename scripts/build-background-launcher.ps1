param([Parameter(Mandatory=$true)][string]$OutputPath)
$ErrorActionPreference = 'Stop'
$Compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $Compiler -PathType Leaf)) { throw 'Windows .NET Framework compiler unavailable' }
$OutputPath = [IO.Path]::GetFullPath($OutputPath)
New-Item -ItemType Directory -Path (Split-Path -Parent $OutputPath) -Force | Out-Null
& $Compiler /nologo /target:winexe /reference:System.Web.Extensions.dll "/out:$OutputPath" (Join-Path $PSScriptRoot 'background-launcher.cs')
if ($LASTEXITCODE -ne 0) { throw 'Background launcher build failed' }
