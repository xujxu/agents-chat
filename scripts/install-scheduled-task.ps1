# Installs Agents-Chat as a Scheduled Task (default: the current account).
# This uses the service-watchdog.ps1 wrapper, so start.ps1 is restarted if it exits.
# scripts\deploy.ps1 calls this with -ProjectDir <deploy dir>\current.

param(
    [string]$TaskName = 'Agents-Chat-Startup',
    [string]$ProjectDir = (Split-Path -Parent $PSScriptRoot),
    [string]$UserId = [Security.Principal.WindowsIdentity]::GetCurrent().Name,
    [ValidateSet('Interactive', 'S4U')]
    [string]$LogonType = 'Interactive',
    [ValidateSet('AtLogOn', 'AtStartup')]
    [string]$TriggerType = 'AtLogOn',
    [ValidateSet('DevTunnel', 'Cloudflare', 'None')]
    [string]$Tunnel = 'DevTunnel',
    [int]$Port = 3000
)

$ErrorActionPreference = 'Stop'

function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if (-not (Test-IsAdministrator)) {
    throw "install-scheduled-task.ps1 registers a highest-privilege Scheduled Task and must be run from an elevated PowerShell session. Run PowerShell as Administrator and try again."
}

$WatchdogScript = Join-Path $PSScriptRoot 'service-watchdog.ps1'
if (-not (Test-Path $WatchdogScript)) {
    throw "Watchdog script not found: $WatchdogScript"
}

# Do not let a previous graceful-stop marker prevent the watchdog loop.
Remove-Item (Join-Path $ProjectDir '.service-stop') -Force -ErrorAction SilentlyContinue

$Action = New-ScheduledTaskAction `
    -Execute 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$WatchdogScript`" -Tunnel $Tunnel -Port $Port" `
    -WorkingDirectory $ProjectDir

# The primary trigger must stay first: deploy reads Triggers[0] to keep AtLogOn vs AtStartup.
$Trigger = @(if ($TriggerType -eq 'AtStartup') {
    New-ScheduledTaskTrigger -AtStartup
} else {
    New-ScheduledTaskTrigger -AtLogOn -User $UserId
})
# If a sign-out (or anything else) kills the watchdog tree, bring it back without waiting for the
# next sign-in. MultipleInstances IgnoreNew makes these no-ops while the watchdog is running, and
# deploy/restart disable the task while stopping it, so these never undo a deliberate stop.
$Trigger += New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)
if ($LogonType -eq 'Interactive') {
    $SessionTriggerClass = Get-CimClass -Namespace 'Root/Microsoft/Windows/TaskScheduler' -ClassName 'MSFT_TaskSessionStateChangeTrigger'
    foreach ($StateChange in 1, 3, 8) { # ConsoleConnect, RemoteConnect, SessionUnlock
        $Trigger += New-CimInstance -CimClass $SessionTriggerClass -ClientOnly -Property @{ StateChange = $StateChange; UserId = $UserId }
    }
}

# Interactive runs on demand without storing a password when the user is logged in.
# S4U can run without an interactive login, but may not start reliably for Entra-backed users.
$Principal = New-ScheduledTaskPrincipal -UserId $UserId -LogonType $LogonType -RunLevel Highest

$Settings = New-ScheduledTaskSettingsSet `
    -MultipleInstances IgnoreNew `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit (New-TimeSpan -Days 365) `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger $Trigger `
    -Principal $Principal `
    -Settings $Settings `
    -Description "Start Agents-Chat as $UserId and watchdog start.ps1." `
    -Force | Out-Null

$Task = Get-ScheduledTask -TaskName $TaskName
$Info = Get-ScheduledTaskInfo -TaskName $TaskName
[pscustomobject]@{
    TaskName = $Task.TaskName
    State = $Task.State.ToString()
    UserId = $Task.Principal.UserId
    LogonType = $Task.Principal.LogonType.ToString()
    RunLevel = $Task.Principal.RunLevel.ToString()
    Trigger = $TriggerType
    Execute = $Task.Actions[0].Execute
    Arguments = $Task.Actions[0].Arguments
    WorkingDirectory = $Task.Actions[0].WorkingDirectory
    LastRunTime = if ($Info.LastRunTime) { $Info.LastRunTime.ToString('s') } else { '' }
    NextRunTime = if ($Info.NextRunTime) { $Info.NextRunTime.ToString('s') } else { '' }
    LastTaskResult = $Info.LastTaskResult
} | ConvertTo-Json -Compress
