# failover.ps1 enable-auto / disable-auto: the elevated steps (update.ps1, the Scheduled Task) between the
# phases in failover\cli.mjs. See failover\rollout.mjs for the order and the checks, and
# docs\deploy-windows.md "Automatic failover". Run it through scripts\failover.ps1.
param(
    [Parameter(Mandatory = $true)][ValidateSet('enable-auto', 'disable-auto')][string]$Command,
    [string]$ProjectDir,
    [switch]$Force,
    [switch]$SkipUpdate,
    [string]$TaskName = 'Agents-Chat-Startup'
)

$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host "failover.ps1 $Command must run from an elevated PowerShell."
    exit 2
}
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Write-Host 'Node.js 24 was not found on PATH.'; exit 2 }
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $task) {
    Write-Host "Scheduled Task '$TaskName' not found. Deploy this server first (docs\deploy-windows.md)."
    exit 2
}

# The deployment root comes from the installed task unless given, so running this from a git checkout
# can't change the checkout's .env.local by mistake.
$taskArgs = "$($task.Actions[0].Arguments)"
$watchdog = if ($taskArgs -match '-File\s+"([^"]+)"') { $Matches[1] } else { '' }
$port = if ($taskArgs -match '-Port\s+(\d+)') { [int]$Matches[1] } else { 3000 }
if (-not $watchdog) { Write-Host "Can't find the watchdog script in the arguments of '$TaskName'."; exit 2 }
if (-not $ProjectDir) {
    $release = Split-Path (Split-Path $watchdog)
    $ProjectDir = if ((Split-Path $release -Leaf) -eq 'current') { Split-Path $release } else { $release }
}

# Runs one phase. Shows its messages, and returns its last line (JSON). Exits on failure.
function Invoke-Phase([string]$Phase, [string]$As) {
    $a = @((Join-Path $PSScriptRoot 'cli.mjs'), $Command, '--phase', $Phase, '--project-dir', $ProjectDir)
    if ($As) { $a += @('--as', $As) }
    if ($Force) { $a += '--force' }
    if ($SkipUpdate) { $a += '--skip-update' }
    $script:reply = $null
    & $node.Source @a | ForEach-Object {
        if ("$_".StartsWith('{')) { $script:reply = "$_" | ConvertFrom-Json } else { Write-Host $_ }
    }
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    return $script:reply
}

function Invoke-Update([string]$IfFailed, [scriptblock]$OnFail) {
    if ($SkipUpdate) { return }
    Write-Host "Updating this server first (update.ps1 -ProjectDir $ProjectDir)..."
    & (Join-Path (Split-Path $PSScriptRoot) 'update.ps1') -ProjectDir $ProjectDir
    $code = $LASTEXITCODE
    if ($code -ne 0) {
        if ($OnFail) { & $OnFail }
        Write-Host "update.ps1 failed (exit code $code). $IfFailed"
        exit 1
    }
}

# Like restart.ps1, but leaves the task disabled. Exits if the task can't be disabled, before anything else
# changes: an enabled task would start the app at the next boot.
function Stop-AgentsChat {
    Write-Host "Stopping and disabling $TaskName..."
    try {
        Disable-ScheduledTask -TaskName $TaskName -ErrorAction Stop | Out-Null
    } catch {
        Write-Host "Couldn't disable ${TaskName}: $($_.Exception.Message). Disable it by hand (Disable-ScheduledTask -TaskName $TaskName), then run this again."
        exit 1
    }
    if ((Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop).State -ne 'Disabled') {
        Write-Host "$TaskName is still enabled. Disable it by hand (Disable-ScheduledTask -TaskName $TaskName), then run this again."
        exit 1
    }
    $needle = $watchdog.ToLower()
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe'" |
        Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.ToLower().Contains($needle) } |
        ForEach-Object { cmd.exe /c "taskkill /T /F /PID $($_.ProcessId) >nul 2>&1" }
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty OwningProcess -Unique | Where-Object { $_ } |
        ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }
}

$plan = Invoke-Phase 'check'
if (-not $plan) { Write-Host 'No answer from failover\cli.mjs.'; exit 1 }
if (-not $watchdog.ToLower().StartsWith(("$($plan.root)".TrimEnd('\') + '\').ToLower())) {
    Write-Host "'$TaskName' runs $watchdog, which is not in $($plan.root). Pass the deployment root with -ProjectDir."
    exit 2
}
if ($plan.as -eq 'none') { exit 0 }

if ($Command -eq 'enable-auto' -and $plan.as -eq 'primary') {
    Invoke-Update 'Nothing else was changed.'
    $null = Invoke-Phase 'apply' 'primary'
    $null = Invoke-Phase 'wait' 'primary'
    Write-Host 'Done: automatic failover is on, and this server is the primary.'
    Write-Host 'Next: run "failover.ps1 enable-auto" on the standby.'
    exit 0
}

if ($Command -eq 'enable-auto') {
    # The role first: with any other role the watchdog would start the app, and two servers would serve.
    $null = Invoke-Phase 'apply' 'standby'
    # A failed update rolls back and restarts the task, possibly on a release that ignores auto and would serve.
    Invoke-Update "$TaskName is stopped and disabled here. Fix the problem (see the output above and logs\service-watchdog.log), then run enable-auto again." { Stop-AgentsChat }
    Enable-ScheduledTask -TaskName $TaskName | Out-Null
    if ((Get-ScheduledTask -TaskName $TaskName).State -ne 'Running') { Start-ScheduledTask -TaskName $TaskName }
    $null = Invoke-Phase 'wait' 'standby'
    Write-Host "Done: automatic failover is on, and this server is the standby for $($plan.holder)."
    Write-Host "To test it, run ""failover.ps1 handover"" on $($plan.holder)."
    exit 0
}

if ($plan.as -eq 'standby') {
    # Stopped first: with FAILOVER_ROLE=off a running watchdog would start the app.
    Stop-AgentsChat
    $null = Invoke-Phase 'apply' 'standby'
    Write-Host "Done: automatic failover is off here, and $TaskName stays disabled."
    if ($plan.holder) { Write-Host "Next: run ""failover.ps1 disable-auto"" on $($plan.holder)." }
    exit 0
}

$null = Invoke-Phase 'apply' 'primary'
$null = Invoke-Phase 'wait' 'primary'
Write-Host 'Done: automatic failover is off. This server keeps serving and uploads snapshots (FAILOVER_ROLE=backup).'
exit 0
