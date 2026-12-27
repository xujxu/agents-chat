# Warm-standby snapshots: upload the databases to Azure Blob Storage, or restore them on a standby.
# See docs/deploy-windows.md "Warm standby (failover)". Examples:
#   .\scripts\failover.ps1 list
#   .\scripts\failover.ps1 snapshot
#   .\scripts\failover.ps1 restore -DryRun
#   .\scripts\failover.ps1 restore                 # stop the service first
param(
    [Parameter(Position = 0)][string]$Command,
    [string]$ProjectDir = $env:AGENTS_CHAT_PROJECT_DIR,
    [string]$Snapshot,
    [switch]$DryRun,
    [switch]$Force,
    [switch]$TakeOver,
    [switch]$Help
)

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Write-Error 'Node.js 24 was not found on PATH.'; exit 2 }

$cliArgs = @()
if ($Help -or -not $Command) { $cliArgs += '--help' }
else {
    $cliArgs += $Command
    if ($ProjectDir) { $cliArgs += @('--project-dir', $ProjectDir) }
    if ($Snapshot) { $cliArgs += @('--snapshot', $Snapshot) }
    if ($DryRun) { $cliArgs += '--dry-run' }
    if ($Force) { $cliArgs += '--force' }
    if ($TakeOver) { $cliArgs += '--take-over' }
}

& $node.Source (Join-Path $PSScriptRoot 'failover\cli.mjs') @cliArgs
exit $LASTEXITCODE
