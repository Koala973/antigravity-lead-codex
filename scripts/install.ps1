#Requires -Version 5.1
$ErrorActionPreference = 'Stop'

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Error "Node.js >= 22.5 is required. Install via 'winget install OpenJS.NodeJS.LTS' and re-run."
  exit 1
}

& $nodeCmd.Source "$PSScriptRoot\install.mjs" @args
exit $LASTEXITCODE
