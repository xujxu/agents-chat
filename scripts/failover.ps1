# Warm-standby snapshots: upload the databases to Azure Blob Storage, or restore them on a standby.
# See docs/deploy-windows.md "Warm standby (failover)". Examples:
#   .\scripts\failover.ps1 list
#   .\scripts\failover.ps1 snapshot
#   .\scripts\failover.ps1 restore -DryRun
#   .\scripts\failover.ps1 restore                 # stop the service first
# Automatic failover (FAILOVER_ROLE=auto):
#   .\scripts\failover.ps1 status
#   .\scripts\failover.ps1 claim                   # first-time setup, on the primary
#   .\scripts\failover.ps1 handover                # on the primary: move service to the standby
#   .\scripts\failover.ps1 takeover                # on the standby, when the primary is down
#   .\scripts\failover.ps1 enable-auto             # turn it on: the primary first, then the standby
#   .\scripts\failover.ps1 disable-auto            # turn it off: the standby first, then the primary
param(
    [Parameter(Position = 0)][string]$Command,
    [string]$ProjectDir = $env:AGENTS_CHAT_PROJECT_DIR,
    [string]$Snapshot,
    [switch]$DryRun,
    [switch]$Force,
    [switch]$TakeOver,
    [int]$DrainSeconds = -1,
    [switch]$SkipUpdate,
    [switch]$Help
)

if (-not $Help -and $Command -in @('enable-auto', 'disable-auto')) {
    & (Join-Path $PSScriptRoot 'failover\rollout.ps1') -Command $Command -ProjectDir $ProjectDir -Force:$Force -SkipUpdate:$SkipUpdate
    exit $LASTEXITCODE
}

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
    if ($DrainSeconds -ge 0) { $cliArgs += @('--drain-seconds', $DrainSeconds) }
}

& $node.Source (Join-Path $PSScriptRoot 'failover\cli.mjs') @cliArgs
exit $LASTEXITCODE
