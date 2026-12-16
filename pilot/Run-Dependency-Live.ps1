$ErrorActionPreference = 'Stop'
$exe = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe'
$script = Join-Path $PSScriptRoot '..\experiment\dependency-live.cjs'
$previous = [Environment]::GetEnvironmentVariable('ELECTRON_RUN_AS_NODE', 'Process')
try {
  [Environment]::SetEnvironmentVariable('ELECTRON_RUN_AS_NODE', '1', 'Process')
  & $exe $script 2>&1 | Out-Host
  if ($LASTEXITCODE -ne 0) { throw ('dsh-context-runtime dependency live failed (' + $LASTEXITCODE + ')') }
} finally {
  [Environment]::SetEnvironmentVariable('ELECTRON_RUN_AS_NODE', $previous, 'Process')
}
