#!/usr/bin/env node
// Linux service entry for automatic failover and scheduled snapshots (docs/deploy-linux.md "Automatic failover").
// scripts/run-release.sh runs it instead of server.js when FAILOVER_ROLE is auto or backup; with other roles the
// service runs server.js directly, as before. It does what scripts/service-watchdog.ps1 does on Windows:
// - re-reads FAILOVER_ROLE from .env.local every few seconds, so enable-auto and disable-auto need no restart. If
//   the file is missing or unreadable, it keeps the last role it read, and starts nothing until it has read one;
// - auto: trusts the agent's decision only while it is fresh (updatedAt within staleMs). An agent whose heartbeat
//   (aliveAt) is older than staleMs is frozen and restarted. Without a fresh 'serve' for the takeover period minus
//   a minute, the app is stopped, because the other server may have taken over by then;
// - auto: keeps `failover/cli.mjs agent` running, and runs the app only while the agent's decision is 'serve';
//   on 'standby' it stops it;
// - backup: runs the app, and `cli.mjs snapshot --scheduled` every FAILOVER_SNAPSHOT_MINUTES;
// - any other role: runs the app.
// With DEV_TUNNEL_NAME set, it also hosts the dev tunnel while the app runs, as start.ps1 does on Windows, so the
// public URL stays up when disable-auto changes the holder's role from auto to backup.
// It restarts children that exit, with backoff, and stops them all when systemd stops the service.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnvFile, resolvePaths } from './failover/config.mjs';

const STOP_GRACE_MS = 15_000;

// One child process, started in its own process group so stopping it also stops whatever it started
// (the app starts the agents' processes). systemd still sees them all: they stay in the service's cgroup.
function createChild(name, log) {
  let proc = null;
  let exited = null;
  const c = {
    name,
    startedAt: 0,
    exitedAt: 0,
    exitCode: null,
    // Set when the child exited by itself, not because stop() was called.
    crashed: false,
    get pid() {
      return proc?.pid ?? null;
    },
    get running() {
      return Boolean(proc);
    },
    start([cmd, args, opts = {}]) {
      const child = spawn(cmd, args, { stdio: 'inherit', detached: true, ...opts });
      proc = child;
      c.startedAt = Date.now();
      c.crashed = false;
      exited = new Promise((resolve) => {
        const done = (code, signal) => {
          if (proc !== child) return resolve();
          proc = null;
          c.exitedAt = Date.now();
          c.exitCode = code ?? signal;
          c.crashed = !child.stopping;
          // It exited by itself: stop what it started too (systemd did this when server.js was the main process),
          // so nothing from this run keeps going after a restart or on standby.
          if (c.crashed && child.pid) {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch { /* the group is already empty */ }
          }
          resolve();
        };
        child.once('exit', done);
        child.once('error', (err) => {
          log(`${name} could not start: ${err.message}`);
          done(null, 'error');
        });
      });
      log(`${name} started. PID=${child.pid ?? '?'}`);
    },
    async stop() {
      const child = proc;
      if (!child) return;
      child.stopping = true;
      log(`Stopping ${name} (PID ${child.pid}).`);
      const signal = (sig) => {
        try {
          process.kill(-child.pid, sig);
        } catch {
          try {
            child.kill(sig);
          } catch { /* already gone */ }
        }
      };
      signal('SIGTERM');
      const timer = setTimeout(() => signal('SIGKILL'), STOP_GRACE_MS);
      await exited;
      clearTimeout(timer);
      // Children of the group that ignored SIGTERM.
      signal('SIGKILL');
    },
  };
  return c;
}

/**
 * Runs the service loop until stop() is called. Commands are [cmd, args, spawnOptions] (injectable for tests).
 * Returns { stop, done }.
 */
export function supervise({
  envFile,
  // What systemd loaded (as root) from the same EnvironmentFile lines; see readSettings.
  startEnv = process.env,
  stateFile,
  appCommand,
  agentCommand,
  snapshotCommand,
  tunnelCommand = (name, settings) => [String(settings.DEV_TUNNEL_BIN || '').trim() || 'devtunnel', ['host', name]],
  pollMs = 5000,
  snapshotCheckMs = 60_000,
  restartDelayMs = 10_000,
  maxBackoffMs = 120_000,
  quickRestartMs = 2000,
  staleMs = 5 * 60_000,
  // How long the app keeps running without a fresh 'serve' from the agent, from the FAILOVER_TAKEOVER_MINUTES setting.
  serveHoldMs = (settings) => {
    const n = Number(settings.FAILOVER_TAKEOVER_MINUTES);
    return ((Number.isInteger(n) && n >= 3 ? n : 10) - 1) * 60_000;
  },
  log = (msg) => process.stdout.write(`[${new Date().toISOString()}] [supervisor] ${msg}\n`),
}) {
  const app = createChild('The app', log);
  const agent = createChild('The failover agent', log);
  const tunnel = createChild('The dev tunnel', log);
  const snapshot = createChild('The scheduled snapshot', log);
  let stopping = false;
  let wake = null;
  let role = null;
  let env = {};
  let standingBy = false;
  let appDelay = restartDelayMs;
  let appNextStart = 0;
  let agentDelay = restartDelayMs;
  let agentNextStart = 0;
  let tunnelNextStart = 0;
  let snapshotNextCheck = Date.now() + snapshotCheckMs;
  let snapshotLastRun = 0;
  let settingsMissing = false;
  let lastServeAt = 0;
  // The last heartbeat read for the running agent, so a state file that can't be read for a moment isn't a hang.
  let heartbeat = { pid: null, at: 0 };

  const backoff = (d) => Math.min(Math.max(d * 2, restartDelayMs), maxBackoffMs);

  // Returns false while no settings have been read yet.
  function readSettings() {
    try {
      env = parseEnvFile(fs.readFileSync(envFile, 'utf8'));
      settingsMissing = false;
    } catch (err) {
      // Not readable by the service user (root-only) but read by systemd: use what it loaded until the file can
      // be read. Without a role there (the file was missing then too), start nothing.
      const fallback = role === null && String(startEnv.FAILOVER_ROLE ?? '').trim() !== '';
      if (!settingsMissing) {
        const what = role !== null ? `keeping the failover role ${role}`
          : fallback ? 'using the settings the service started with' : 'starting nothing until it can be read';
        log(`Could not read ${envFile} (${err.code ?? err.message}); ${what}.`);
      }
      settingsMissing = true;
      if (role !== null) return true;
      if (!fallback) return false;
      env = { ...startEnv };
    }
    const next = String(env.FAILOVER_ROLE || 'off').trim().toLowerCase();
    if (next !== role) {
      role = next;
      // A server already serving (backup to auto on the holder) keeps the app while its new agent starts.
      lastServeAt = Date.now();
      log(['off', 'backup', 'auto'].includes(role) ? `Failover role: ${role}` : `Failover role '${role}' is not supported; it works as off.`);
    }
    return true;
  }

  // 'serve', 'standby', or 'unknown' (no fresh answer from this supervisor's agent yet: keep things as they are).
  async function decision() {
    if (role !== 'auto') return 'serve';
    if (!agent.running) return 'unknown';
    let s = null;
    try {
      s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch { /* not written yet */ }
    const mine = s?.pid === agent.pid;
    if (heartbeat.pid !== agent.pid || heartbeat.at < agent.startedAt) heartbeat = { pid: agent.pid, at: agent.startedAt };
    const aliveAt = mine ? Date.parse(s.aliveAt) : NaN;
    if (Number.isFinite(aliveAt) && aliveAt > heartbeat.at) heartbeat.at = aliveAt;
    // A frozen agent: no heartbeat since it started or since its last one.
    const since = heartbeat.at;
    if (Date.now() - since > staleMs) {
      log(`The failover agent (PID ${agent.pid}) has not written a heartbeat for ${Math.round((Date.now() - since) / 1000)} seconds; restarting it.`);
      await agent.stop();
      agent.crashed = true;
      return 'unknown';
    }
    if (mine && Date.now() - Date.parse(s.updatedAt) <= staleMs && (s.decision === 'serve' || s.decision === 'standby')) {
      if (s.decision === 'serve') lastServeAt = Date.now();
      return s.decision;
    }
    return 'unknown';
  }

  async function updateAgent() {
    if (role !== 'auto') {
      await agent.stop();
      return;
    }
    if (agent.running) return;
    if (agent.crashed && agent.exitedAt > (agent.handledExit ?? 0)) {
      // A run longer than 5 minutes resets the backoff; exit code 0 is a planned restart (.env.local changed).
      if (agent.exitedAt - agent.startedAt > 5 * 60_000) agentDelay = agent.exitCode === 0 ? quickRestartMs : restartDelayMs;
      log(`The failover agent exited (ExitCode=${agent.exitCode}); restarting it in ${Math.round(agentDelay / 1000)} seconds.`);
      agentNextStart = Date.now() + agentDelay;
      agentDelay = backoff(agentDelay);
      agent.handledExit = agent.exitedAt;
    }
    if (Date.now() < agentNextStart) return;
    agent.start(agentCommand());
  }

  async function updateApp(d) {
    if (d === 'standby') {
      if (!standingBy) log('Automatic failover: this server does not hold the lease; the app stays stopped. See logs/failover.log.');
      standingBy = true;
      if (app.running || tunnel.running) {
        await app.stop();
        await tunnel.stop();
        appDelay = restartDelayMs;
        appNextStart = 0;
      }
      return;
    }
    if (d !== 'serve') {
      if (role === 'auto' && (app.running || tunnel.running) && Date.now() - lastServeAt > serveHoldMs(env)) {
        log(`Automatic failover: no fresh decision from the failover agent for ${Math.round((Date.now() - lastServeAt) / 1000)} seconds; ` +
          'stopping the app, because the other server may have taken over. See logs/failover.log.');
        standingBy = true;
        await app.stop();
        await tunnel.stop();
        appDelay = restartDelayMs;
        appNextStart = 0;
        return;
      }
      if (!app.running && !standingBy) {
        log('Automatic failover: waiting for the failover agent before starting the app. See logs/failover.log.');
        standingBy = true;
      }
      return;
    }
    if (standingBy) {
      log(role === 'auto' ? 'Automatic failover: this server holds the lease; starting the app.' : 'Starting the app.');
      standingBy = false;
    }
    if (!app.running) {
      if (app.crashed && app.exitedAt > (app.handledExit ?? 0)) {
        if (app.exitedAt - app.startedAt > 5 * 60_000) appDelay = restartDelayMs;
        log(`The app exited (ExitCode=${app.exitCode}); restarting it in ${Math.round(appDelay / 1000)} seconds.`);
        appNextStart = Date.now() + appDelay;
        appDelay = backoff(appDelay);
        app.handledExit = app.exitedAt;
      }
      if (Date.now() >= appNextStart) app.start(appCommand());
    }
    const tunnelName = String(env.DEV_TUNNEL_NAME || '').trim();
    if (!tunnelName) {
      await tunnel.stop();
    } else if (!tunnel.running && app.running) {
      if (tunnel.crashed && tunnel.exitedAt > (tunnel.handledExit ?? 0)) {
        log(`The dev tunnel exited (ExitCode=${tunnel.exitCode}); restarting it in ${Math.round(restartDelayMs / 1000)} seconds.`);
        tunnelNextStart = Date.now() + restartDelayMs;
        tunnel.handledExit = tunnel.exitedAt;
      }
      if (Date.now() >= tunnelNextStart) tunnel.start(tunnelCommand(tunnelName, env));
    }
  }

  function updateSnapshots() {
    if (Date.now() < snapshotNextCheck) return;
    snapshotNextCheck = Date.now() + snapshotCheckMs;
    if (role !== 'backup' || !app.running || snapshot.running) return;
    const configured = Number(env.FAILOVER_SNAPSHOT_MINUTES);
    const minutes = Number.isInteger(configured) && configured >= 5 ? configured : 15;
    if (snapshotLastRun && Date.now() < snapshotLastRun + minutes * 60_000) return;
    snapshotLastRun = Date.now();
    // cli.mjs writes its own results to logs/failover.log.
    snapshot.start(snapshotCommand());
  }

  async function loop() {
    log(`Starting (PID ${process.pid}). Settings: ${envFile}`);
    while (!stopping) {
      try {
        if (readSettings()) {
          await updateAgent();
          if (stopping) break;
          await updateApp(await decision());
          updateSnapshots();
        }
      } catch (err) {
        log(`Unexpected error: ${err.stack || err.message}`);
      }
      if (stopping) break;
      await new Promise((r) => {
        wake = r;
        setTimeout(r, pollMs);
      });
    }
    await Promise.all([app.stop(), tunnel.stop(), snapshot.stop()]);
    await agent.stop();
    log('Stopped.');
  }

  const done = loop();
  return {
    done,
    async stop() {
      stopping = true;
      wake?.();
      await done;
    },
  };
}

async function main() {
  const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
  const releaseDir = path.dirname(scriptsDir);
  const paths = resolvePaths({ scriptsDir });
  const node = process.execPath;
  const cli = path.join(scriptsDir, 'failover', 'cli.mjs');
  const opts = { cwd: releaseDir };
  const s = supervise({
    envFile: paths.envFile,
    stateFile: paths.stateFile,
    appCommand: () => [node, ['server.js'], opts],
    agentCommand: () => [node, [cli, 'agent', '--project-dir', paths.root, '--parent-pid', String(process.pid)], opts],
    snapshotCommand: () => [node, [cli, 'snapshot', '--scheduled', '--project-dir', paths.root], opts],
  });
  let signals = 0;
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      if (++signals > 1) process.exit(1);
      s.stop();
    });
  }
  await s.done;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    () => process.exit(0),
    (err) => {
      process.stderr.write(`[supervisor] ${err.stack || err.message}\n`);
      process.exit(1);
    },
  );
}
