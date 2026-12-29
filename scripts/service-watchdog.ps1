# Agents-Chat Windows Service Watchdog
# Runs from the Scheduled Task and keeps start.ps1 alive.
# In a deployed release (server.js present) start.ps1 runs with -NoBuild.
param(
    [ValidateSet('DevTunnel', 'Cloudflare', 'None')]
    [string]$Tunnel = 'DevTunnel',
    [int]$Port = 3000
)

$ErrorActionPreference = 'Continue'

$ProjectDir = Split-Path -Parent $PSScriptRoot
$StartScript = Join-Path $PSScriptRoot 'start.ps1'
$LogDir = Join-Path $ProjectDir 'logs'
$LogFile = Join-Path $LogDir 'service-watchdog.log'
$StopFile = Join-Path $ProjectDir '.service-stop'
$RestartDelaySeconds = 10
$MaxBackoffSeconds = 120

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Write-ServiceLog {
    param([string]$Message)
    $timestamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    "[$timestamp] $Message" | Tee-Object -FilePath $LogFile -Append
}

function Stop-PortProcesses {
    try {
        $oldPids = Get-NetTCPConnection -LocalPort $Port -ErrorAction SilentlyContinue |
            Select-Object -ExpandProperty OwningProcess -Unique |
            Where-Object { $_ -and $_ -ne 0 }
        foreach ($p in $oldPids) {
            Write-ServiceLog "Stopping leftover process on port $Port`: PID $p"
            Stop-Process -Id $p -Force -ErrorAction SilentlyContinue
        }
    } catch {
        Write-ServiceLog "Failed to inspect/stop port $Port processes: $($_.Exception.Message)"
    }
}

# Not $Pid: that is PowerShell's read-only automatic variable, so binding it throws and nothing is stopped.
function Stop-ProcessTree {
    param([int]$ProcessId)
    if (-not $ProcessId) { return }
    try {
        $children = Get-CimInstance Win32_Process -Filter "ParentProcessId=$ProcessId" -ErrorAction SilentlyContinue
        foreach ($child in $children) { Stop-ProcessTree -ProcessId ([int]$child.ProcessId) }
        Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue
    } catch {
        Write-ServiceLog "Failed to stop process tree at PID $ProcessId`: $($_.Exception.Message)"
    }
}

# Warm-standby snapshots (docs/deploy-windows.md "Warm standby (failover)"). Off unless .env.local sets
# FAILOVER_ROLE=backup; the setting is re-read every minute, so no restart or re-registration is needed.
$FailoverCli = Join-Path $PSScriptRoot 'failover\cli.mjs'
$script:FailoverRole = 'off'
$script:FailoverProc = $null
$script:FailoverNextCheck = (Get-Date).AddSeconds(60)
$script:FailoverLastRun = [datetime]::MinValue

# Throws when .env.local is missing or unreadable, so callers can tell that apart from a file without FAILOVER_ settings.
function Get-FailoverSettings {
    $values = @{}
    $envFile = Join-Path $ProjectDir '.env.local'
    if (-not (Test-Path $envFile)) { throw "$envFile was not found." }
    foreach ($raw in (Get-Content $envFile -ErrorAction Stop)) {
        $line = $raw.Trim()
        if (-not $line.StartsWith('FAILOVER_')) { continue }
        $parts = $line -split '=', 2
        if ($parts.Count -ne 2) { continue }
        $value = $parts[1].Trim()
        if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
            $value = $value.Substring(1, $value.Length - 2)
        }
        $values[$parts[0].Trim()] = $value
    }
    return $values
}

function Get-NodeExe {
    $nodePathFile = Join-Path $ProjectDir 'node-path.txt'
    if (Test-Path $nodePathFile) { return (Get-Content $nodePathFile -Raw).Trim() }
    return 'node'
}

function Invoke-FailoverSnapshotIfDue {
    if ((Get-Date) -lt $script:FailoverNextCheck) { return }
    $script:FailoverNextCheck = (Get-Date).AddSeconds(60)
    $settings = $null
    try { $settings = Get-FailoverSettings } catch { }
    # Unreadable: keep the last role; Update-FailoverAgent logs it.
    if ($null -eq $settings) { return }
    try {
        $role = if ($settings['FAILOVER_ROLE']) { $settings['FAILOVER_ROLE'].Trim().ToLower() } else { 'off' }
        if ($role -ne $script:FailoverRole) {
            $script:FailoverRole = $role
            if ($role -in @('backup', 'off', 'auto')) { Write-ServiceLog "Failover role: $role" }
            else { Write-ServiceLog "Failover role '$role' is not supported; snapshots are off." }
        }
        if ($role -ne 'backup') { return }
        if ($script:FailoverProc -and -not $script:FailoverProc.HasExited) { return }

        $minutes = 15
        $configured = 0
        if ([int]::TryParse("$($settings['FAILOVER_SNAPSHOT_MINUTES'])", [ref]$configured) -and $configured -ge 5) { $minutes = $configured }
        if ((Get-Date) -lt $script:FailoverLastRun.AddMinutes($minutes)) { return }
        $script:FailoverLastRun = Get-Date

        $nodeExe = Get-NodeExe
        # cli.mjs writes its own results to logs\failover.log.
        $script:FailoverProc = Start-Process -FilePath $nodeExe `
            -ArgumentList @("`"$FailoverCli`"", 'snapshot', '--scheduled') `
            -WorkingDirectory $ProjectDir `
            -WindowStyle Hidden `
            -PassThru
    } catch {
        Write-ServiceLog "Failover snapshot could not start: $($_.Exception.Message)"
    }
}

# Automatic failover (docs/deploy-windows.md "Automatic failover"). With FAILOVER_ROLE=auto the watchdog
# keeps `cli.mjs agent` running. The agent shares a lease with the other server and writes its decision
# to agent-state.json; the app runs only while the decision is 'serve'. Other roles: the app always runs.
# The decision counts only while it is fresh, an agent without a heartbeat for 5 minutes is restarted, and the
# app stops when no fresh 'serve' came for the takeover period minus a minute (the other server may take over).
# $null until .env.local has been read once; if it can't be read later, the last role is kept.
$script:AutoFailover = $null
$script:SettingsUnreadable = $false
$script:LastServeAt = [datetime]::MinValue
$script:ServeHoldMinutes = 9
# The last heartbeat read for the running agent, so a state file that can't be read for a moment isn't a hang.
$script:AgentAliveAt = [datetime]::MinValue
$AgentStaleMinutes = 5
$script:AgentProc = $null
$script:AgentStartedAt = [datetime]::MinValue
$script:AgentNextStart = [datetime]::MinValue
$script:AgentDelay = $RestartDelaySeconds

# Mirrors resolvePaths in failover\config.mjs, and the agent gets the same root, so both use one state file.
function Get-FailoverRoot {
    $parent = Split-Path -Parent $ProjectDir
    if ((Split-Path -Leaf $ProjectDir) -eq 'current') { return $parent }
    if ((Split-Path -Leaf $parent) -eq 'releases') { return (Split-Path -Parent $parent) }
    return $ProjectDir
}
$FailoverRoot = Get-FailoverRoot
# Deploy layout (scripts\deploy): .env.local is required there, so a missing file is never "no settings".
$DeployLayout = Test-Path (Join-Path $FailoverRoot 'shared')
$AgentStateFile = if ($DeployLayout) {
    Join-Path $FailoverRoot 'failover\agent-state.json'
} else {
    Join-Path $FailoverRoot '.failover\agent-state.json'
}

function Stop-FailoverAgent {
    if ($script:AgentProc -and -not $script:AgentProc.HasExited) {
        $null = Write-ServiceLog "Stopping the failover agent (PID $($script:AgentProc.Id))."
        $null = Stop-ProcessTree -ProcessId $script:AgentProc.Id
    }
    $script:AgentProc = $null
}

# Returns $true when automatic failover is on, after making sure its agent is running, and $null while the
# role is not known yet. Write-ServiceLog also writes to the pipeline, so log calls here use $null = to keep
# the return value clean.
function Update-FailoverAgent {
    $auto = $script:AutoFailover
    try {
        $settings = Get-FailoverSettings
        $auto = ("$($settings['FAILOVER_ROLE'])".Trim().ToLower() -eq 'auto')
        $takeover = 0
        $script:ServeHoldMinutes = if ([int]::TryParse("$($settings['FAILOVER_TAKEOVER_MINUTES'])", [ref]$takeover) -and $takeover -ge 3) { $takeover - 1 } else { 9 }
        $script:SettingsUnreadable = $false
    } catch {
        if ($null -eq $script:AutoFailover -and -not $DeployLayout) {
            # Not a deployed install and no .env.local: no failover settings, as before.
            $auto = $false
        } elseif (-not $script:SettingsUnreadable) {
            $script:SettingsUnreadable = $true
            $null = Write-ServiceLog "Could not read .env.local ($($_.Exception.Message)); $(if ($null -eq $auto) { 'starting nothing until it can be read' } else { 'keeping the failover role' })."
        }
    }
    if ($null -eq $auto) { return $null }
    if ($auto -ne $script:AutoFailover) {
        $script:AutoFailover = $auto
        # A server already serving keeps the app while its new agent starts.
        $script:LastServeAt = Get-Date
        $null = Write-ServiceLog "Automatic failover: $(if ($auto) { 'on' } else { 'off' })"
    }
    if (-not $auto) {
        $null = Stop-FailoverAgent
        return $false
    }
    if ($script:AgentProc -and -not $script:AgentProc.HasExited) { return $true }
    if ($script:AgentProc) {
        $code = $null
        try { $code = $script:AgentProc.ExitCode } catch { }
        # A run longer than 5 minutes resets the backoff; exit code 0 is a planned restart (.env.local changed).
        if ((Get-Date) -gt $script:AgentStartedAt.AddMinutes(5)) { $script:AgentDelay = if ($code -eq 0) { 2 } else { $RestartDelaySeconds } }
        $null = Write-ServiceLog "Failover agent exited (ExitCode=$code); restarting it in $($script:AgentDelay) seconds."
        $script:AgentNextStart = (Get-Date).AddSeconds($script:AgentDelay)
        $script:AgentDelay = [Math]::Min([Math]::Max($script:AgentDelay * 2, $RestartDelaySeconds), $MaxBackoffSeconds)
        $script:AgentProc = $null
    }
    if ((Get-Date) -lt $script:AgentNextStart) { return $true }
    try {
        # The agent writes its own log to logs\failover.log, and exits when this watchdog does.
        $script:AgentProc = Start-Process -FilePath (Get-NodeExe) `
            -ArgumentList @("`"$FailoverCli`"", 'agent', '--project-dir', "`"$FailoverRoot`"", '--parent-pid', $PID) `
            -WorkingDirectory $ProjectDir `
            -WindowStyle Hidden `
            -PassThru
        $script:AgentStartedAt = Get-Date
        $script:AgentAliveAt = [datetime]::MinValue
        $null = Write-ServiceLog "Failover agent started. PID=$($script:AgentProc.Id)"
    } catch {
        $null = Write-ServiceLog "Failover agent could not start: $($_.Exception.Message)"
        $script:AgentNextStart = (Get-Date).AddSeconds($MaxBackoffSeconds)
    }
    return $true
}

# 'serve', 'standby', or 'unknown' (no fresh answer from this watchdog's agent yet: keep things as they are).
# ConvertFrom-Json returns ISO dates as strings in Windows PowerShell 5.1 and as DateTime in PowerShell 7.
function ConvertTo-UtcTime($value) {
    if ($value -is [datetime]) { return $value.ToUniversalTime() }
    $parsed = [datetime]::MinValue
    if ([datetime]::TryParse("$value", [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind, [ref]$parsed)) {
        return $parsed.ToUniversalTime()
    }
    return $null
}

function Get-FailoverDecision {
    $on = Update-FailoverAgent
    if ($null -eq $on) { return 'unknown' }
    if (-not $on) { return 'serve' }
    if (-not $script:AgentProc -or $script:AgentProc.HasExited) { return 'unknown' }
    $state = $null
    try { $state = Get-Content -Raw -Path $AgentStateFile -ErrorAction Stop | ConvertFrom-Json } catch { }
    $mine = $state -and ([int]$state.pid -eq $script:AgentProc.Id)
    $now = (Get-Date).ToUniversalTime()
    # A frozen agent: no heartbeat since it started or since its last one.
    $aliveAt = if ($mine) { ConvertTo-UtcTime $state.aliveAt } else { $null }
    if ($aliveAt -and $aliveAt -gt $script:AgentAliveAt) { $script:AgentAliveAt = $aliveAt }
    $since = $script:AgentStartedAt.ToUniversalTime()
    if ($script:AgentAliveAt -gt $since) { $since = $script:AgentAliveAt }
    if ($now -gt $since.AddMinutes($AgentStaleMinutes)) {
        $null = Write-ServiceLog "The failover agent (PID $($script:AgentProc.Id)) has not written a heartbeat for $([int]($now - $since).TotalSeconds) seconds; restarting it."
        # The process object stays, so Update-FailoverAgent restarts it with the usual backoff.
        $null = Stop-ProcessTree -ProcessId $script:AgentProc.Id
        return 'unknown'
    }
    $updatedAt = if ($mine) { ConvertTo-UtcTime $state.updatedAt } else { $null }
    if ($updatedAt -and $now -le $updatedAt.AddMinutes($AgentStaleMinutes) -and $state.decision -in @('serve', 'standby')) {
        if ($state.decision -eq 'serve') { $script:LastServeAt = Get-Date }
        return [string]$state.decision
    }
    return 'unknown'
}

# Under automatic failover: true when the app has gone too long without a fresh 'serve'.
function Test-ServeExpired {
    return ($script:AutoFailover -eq $true) -and ((Get-Date) -gt $script:LastServeAt.AddMinutes($script:ServeHoldMinutes))
}

Write-ServiceLog 'Agents-Chat service watchdog starting...'
Write-ServiceLog "User: $([Security.Principal.WindowsIdentity]::GetCurrent().Name)"
Write-ServiceLog "ProjectDir: $ProjectDir"

$env:PATH = "C:\Program Files\nodejs;$env:LOCALAPPDATA\Microsoft\WinGet\Links;$env:PATH"
$env:AGENTS_CHAT_SERVICE = '1'

$restartDelay = $RestartDelaySeconds
$standingBy = $false
while (-not (Test-Path $StopFile)) {
    if (-not (Test-Path $ProjectDir)) {
        Write-ServiceLog "Project directory missing: $ProjectDir. Retrying in $restartDelay seconds."
        Start-Sleep -Seconds $restartDelay
        $restartDelay = [Math]::Min($restartDelay * 2, $MaxBackoffSeconds)
        continue
    }
    if (-not (Test-Path $StartScript)) {
        Write-ServiceLog "start.ps1 missing: $StartScript. Retrying in $restartDelay seconds."
        Start-Sleep -Seconds $restartDelay
        $restartDelay = [Math]::Min($restartDelay * 2, $MaxBackoffSeconds)
        continue
    }

    # With automatic failover, start the app only once this server's agent says to serve.
    $decision = Get-FailoverDecision
    if ($decision -ne 'serve') {
        if (-not $standingBy) {
            Write-ServiceLog "Automatic failover: not serving ($decision). See logs\failover.log."
            $standingBy = $true
        }
        Start-Sleep -Seconds 5
        continue
    }
    if ($standingBy) {
        Write-ServiceLog 'Automatic failover: this server holds the lease; starting the app.'
        $standingBy = $false
    }

    Stop-PortProcesses
    Set-Location $ProjectDir
    Write-ServiceLog 'Launching start.ps1...'

    $childLog = Join-Path $LogDir 'start-service-child.log'
    $childErr = Join-Path $LogDir 'start-service-child.err.log'
    $args = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $StartScript, '-Port', $Port)
    if (Test-Path (Join-Path $ProjectDir 'server.js')) { $args += '-NoBuild' }
    if ($Tunnel -eq 'None') { $args += '-NoTunnel' } elseif ($Tunnel -eq 'Cloudflare') { $args += '-Cloudflare' }
    $proc = Start-Process -FilePath 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' `
        -ArgumentList $args `
        -WorkingDirectory $ProjectDir `
        -WindowStyle Hidden `
        -RedirectStandardOutput $childLog `
        -RedirectStandardError $childErr `
        -PassThru

    Write-ServiceLog "start.ps1 process launched. PID=$($proc.Id)"

    $toStandby = $false
    while (-not $proc.HasExited) {
        if (Test-Path $StopFile) {
            Write-ServiceLog 'Stop file detected; stopping child process tree.'
            Stop-ProcessTree -ProcessId $proc.Id
            break
        }
        Invoke-FailoverSnapshotIfDue
        $current = Get-FailoverDecision
        $expired = ($current -ne 'serve') -and (Test-ServeExpired)
        if ($current -eq 'standby' -or $expired) {
            if ($expired -and $current -ne 'standby') {
                Write-ServiceLog "Automatic failover: no fresh decision from the failover agent for $([int]((Get-Date) - $script:LastServeAt).TotalSeconds) seconds; stopping the app, because the other server may have taken over. See logs\failover.log."
            } else {
                Write-ServiceLog 'Automatic failover: this server no longer holds the lease; stopping the app.'
            }
            Stop-ProcessTree -ProcessId $proc.Id
            Stop-PortProcesses
            $toStandby = $true
            break
        }
        Start-Sleep -Seconds 5
        try { $proc.Refresh() } catch { break }
    }

    $exitCode = $null
    try { $exitCode = $proc.ExitCode } catch { }
    Write-ServiceLog "start.ps1 process exited. ExitCode=$exitCode"

    if (Test-Path $StopFile) { break }
    if ($toStandby) {
        $standingBy = $true
        $restartDelay = $RestartDelaySeconds
        continue
    }

    Write-ServiceLog "Watchdog restarting in $restartDelay seconds..."
    Start-Sleep -Seconds $restartDelay
    $restartDelay = [Math]::Min($restartDelay * 2, $MaxBackoffSeconds)
}

Stop-FailoverAgent
Write-ServiceLog 'Agents-Chat service watchdog exiting.'
