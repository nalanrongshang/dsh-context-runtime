param([Parameter(Mandatory=$true)][string]$OutDir,[int]$CaseLimit=0)
$ErrorActionPreference = 'Stop'
$exe = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe'
$script = Join-Path $PSScriptRoot '..\experiment\live.cjs'
if ($CaseLimit -gt 0) { $argsList = @($script, $OutDir, [string]$CaseLimit) } else { $argsList = @($script, $OutDir) }
$previous = [Environment]::GetEnvironmentVariable('ELECTRON_RUN_AS_NODE', 'Process')
try {
  [Environment]::SetEnvironmentVariable('ELECTRON_RUN_AS_NODE', '1', 'Process')
  & $exe @argsList 2>&1 | Out-Host
  if ($LASTEXITCODE -ne 0) { throw ('dsh-context-runtime live study failed (' + $LASTEXITCODE + ')') }
} finally {
  [Environment]::SetEnvironmentVariable('ELECTRON_RUN_AS_NODE', $previous, 'Process')
}
