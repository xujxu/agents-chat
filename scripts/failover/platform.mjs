// Wording that differs between Windows (failover.ps1, the Scheduled Task) and Linux (failover.sh, systemd).
const isWin = process.platform === 'win32';

export const FAILOVER = isWin ? 'failover.ps1' : 'failover.sh';
export const ADMIN_SHELL = isWin ? 'an elevated PowerShell' : 'a root shell (sudo)';
export const SERVICE = isWin ? 'the Agents-Chat task' : 'the agents-chat service';
export const FAILOVER_LOG = isWin ? 'logs\\failover.log' : 'shared/logs/failover.log';
export const SERVICE_LOG = isWin ? 'logs\\service-watchdog.log' : '"journalctl -u agents-chat"';
export const START_SERVICE = isWin ? 'scripts\\restart.ps1, or Start-ScheduledTask Agents-Chat-Startup' : 'sudo systemctl start agents-chat';
export const RESTART_SERVICE = isWin ? 'restart.ps1' : '"sudo systemctl restart agents-chat"';
export const SKIP_UPDATE = isWin ? '-SkipUpdate' : '--skip-update';
export const UPDATE_SCRIPT = isWin ? 'update.ps1' : 'update.sh';
export const FORCE = isWin ? '-Force' : '--force';
