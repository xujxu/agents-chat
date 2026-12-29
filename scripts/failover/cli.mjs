#!/usr/bin/env node
// Warm-standby snapshots: upload consistent copies of the databases to Azure Blob Storage, and restore
// them on a standby server. See docs/deploy-windows.md#warm-standby-failover.
//
// Run it through scripts/failover.ps1. The service watchdog runs `snapshot --scheduled` when
// FAILOVER_ROLE=backup is set in .env.local, and keeps `agent` running when FAILOVER_ROLE=auto.
import { ADMIN_SHELL, FAILOVER, FAILOVER_LOG, RESTART_SERVICE, SERVICE, SKIP_UPDATE, START_SERVICE, UPDATE_SCRIPT } from './platform.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { azTokenProvider, createBlobStore } from './blob.mjs';
import { ConfigError, loadConfig, readEnvFile, resolvePaths } from './config.mjs';
import { claimLease, createAgent, readLease } from './lease.mjs';
import { planDisable, planEnable, readHosts, recordHost, setRoleInEnvFile, waitSettled, writeFileAtomic } from './rollout.mjs';
import { GuardError, listSnapshots, readLatest, restoreSnapshot, takeSnapshot } from './snapshots.mjs';

const SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const TICK_MS = 30_000;
// The service loop restarts an agent whose aliveAt is older than 5 minutes (a frozen process).
const HEARTBEAT_MS = 15_000;
const COMMANDS = ['snapshot', 'restore', 'list', 'status', 'claim', 'handover', 'takeover', 'agent', 'enable-auto', 'disable-auto'];
const USAGE = `Usage: scripts/${FAILOVER} <command> [options]

  snapshot   Upload a snapshot of the databases now (skipped when nothing changed).
  restore    Download the latest snapshot (or --snapshot <id>), verify it, and replace the
             databases. Stop the service first. The old files are kept in <root>/failover.
  list       Show the snapshots in storage.

Automatic failover (FAILOVER_ROLE=auto):
  status     Show which server holds the lease and what this server is doing.
  claim      First-time setup: make this server the primary (only when no server is yet).
  handover   On the primary: let running replies finish, stop the app, upload a final
             snapshot and release the lease, so the standby takes over.
  takeover   On the standby: take the lease now. Refused while the primary answers the
             public URL, unless --force.
  enable-auto   Turn automatic failover on here: run it on the primary first, then on the
                standby. Updates this server, then claims the lease (primary) or checks
                that the primary renews it (standby), sets FAILOVER_ROLE=auto and waits
                until this server serves or stands by. Run it from ${ADMIN_SHELL}.
  disable-auto  Turn it off here: on the standby first (stops and disables its service, sets
                FAILOVER_ROLE=off), then on the primary (FAILOVER_ROLE=backup; it keeps
                serving). Run it from ${ADMIN_SHELL}.

Options (in PowerShell: -ProjectDir, -Snapshot, -DryRun, -Force, -TakeOver, -DrainSeconds, -SkipUpdate):
  --project-dir <dir>  Deployment root that contains shared/ (default: the root this script
                       was deployed into), or a plain checkout.
  --snapshot <id>      restore: a specific snapshot id (default: the latest).
  --dry-run            restore: download and verify only; change nothing.
  --force              snapshot: upload even when nothing changed.
                       takeover: take the lease even though the primary looks healthy.
                       enable-auto: become the primary although the latest snapshot came
                       from another server. disable-auto: turn the primary off although
                       another server still has auto on.
  --skip-update        enable-auto: don't run ${UPDATE_SCRIPT} first.
  --drain-seconds <n>  handover: how long to wait for running replies (default 600).
  --take-over          snapshot: upload even though the latest snapshot came from another
                       server (use once after this server became the primary).

Settings come from .env.local: FAILOVER_STORAGE_ACCOUNT (required), FAILOVER_CONTAINER,
FAILOVER_SUBSCRIPTION, FAILOVER_KEEP_DAYS, FAILOVER_KEEP_COUNT, FAILOVER_TAKEOVER_MINUTES.`;

function makeLogger(file) {
  return (msg) => {
    const line = `[${new Date().toISOString()}] [failover] ${msg}`;
    process.stderr.write(`${line}\n`);
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (fs.existsSync(file) && fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`);
      fs.appendFileSync(file, `${line}\n`);
    } catch { /* logging must never fail the run */ }
  };
}

async function isHealthy(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3000) });
    return true;
  } catch {
    return false;
  }
}

/** The app on this server: listening at all, healthy (HTTP 200), and how many replies are running. */
async function localHealth(port) {
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(5000) });
  } catch {
    return { listening: false, ok: false };
  }
  const body = await res.json().catch(() => ({}));
  return { listening: true, ok: res.ok, activeReplies: body?.activeReplies };
}

/** Whoever serves the public URL (this server or the other one) answers /api/health with ok: true. */
async function publicHealth(url) {
  const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(10_000), redirect: 'manual' });
  if (!res.ok) return false;
  const body = await res.json().catch(() => null);
  return body?.ok === true;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(value, null, 2));
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The agent's state, or null when no agent is running for this deployment. */
function liveAgentState(paths) {
  const state = readJson(paths.stateFile);
  if (!state || !processAlive(state.pid)) return null;
  if (!(Date.now() - Date.parse(state.updatedAt) < 4 * TICK_MS)) return null;
  return state;
}

function deployLockHeld(file) {
  if (!file || !fs.existsSync(file)) return false;
  try {
    process.kill(JSON.parse(fs.readFileSync(file, 'utf8')).pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'project-dir': { type: 'string' },
      snapshot: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
      'take-over': { type: 'boolean', default: false },
      'drain-seconds': { type: 'string' },
      'parent-pid': { type: 'string' },
      scheduled: { type: 'boolean', default: false },
      // enable-auto and disable-auto run in phases; scripts/failover.ps1 runs elevated steps in between.
      phase: { type: 'string' },
      as: { type: 'string' },
      'skip-update': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const command = positionals[0];
  if (values.help || !COMMANDS.includes(command) || positionals.length > 1) {
    process.stdout.write(`${USAGE}\n`);
    return values.help ? 0 : 2;
  }

  const paths = resolvePaths({ projectDir: values['project-dir'], scriptsDir: SCRIPTS_DIR });
  const toFile = values.scheduled || command === 'agent';
  const log = makeLogger(toFile ? path.join(paths.logsDir, 'failover.log') : null);
  const config = loadConfig(readEnvFile(paths.envFile));
  // The watchdog checks the role too; re-check in case .env.local changed in between.
  if (values.scheduled && config.role !== 'backup') return 0;
  if (command === 'agent' && config.role !== 'auto') return 0;
  // AGENTS_CHAT_FAILOVER_HOST lets one machine run two test servers; real servers use their host name.
  const host = process.env.AGENTS_CHAT_FAILOVER_HOST || os.hostname();

  const store = createBlobStore({
    account: config.account,
    container: config.container,
    getToken: azTokenProvider({ subscription: config.subscription }),
  });

  if (command === 'list') {
    const latest = await store.get('latest.json');
    const latestId = latest ? JSON.parse(latest.toString('utf8')).id : null;
    for (const s of await listSnapshots(store)) {
      process.stdout.write(`${s.id}${s.id === latestId ? '  (latest)' : ''}${s.complete ? '' : '  (incomplete)'}\n`);
    }
    return 0;
  }

  if (command === 'enable-auto' || command === 'disable-auto') {
    return rollout({ command, values, paths, config, env: readEnvFile(paths.envFile), store, host });
  }
  if (command === 'agent') return runAgent({ paths, config, store, host, log, parentPid: Number(values['parent-pid']) || null });
  if (command === 'status') return showStatus({ paths, config, store, host });
  if (command === 'claim') {
    const { status, lease } = await claimLease({ store, host });
    process.stdout.write(status === 'held'
      ? `This server (${host}) already holds the lease (epoch ${lease.epoch}).\n`
      : `This server (${host}) now holds the lease (epoch 1). Set FAILOVER_ROLE=auto here, then on the other server.\n`);
    return 0;
  }
  if (command === 'handover' || command === 'takeover') {
    if (config.role !== 'auto') throw new GuardError(`FAILOVER_ROLE is ${config.role}, not auto, on this server.`);
    let drainSeconds;
    if (values['drain-seconds'] !== undefined) {
      drainSeconds = Number(values['drain-seconds']);
      if (!Number.isInteger(drainSeconds) || drainSeconds < 0) throw new ConfigError('--drain-seconds must be a whole number of seconds.');
    }
    return sendRequest({ paths, action: command, force: values.force, drainSeconds });
  }

  if (command === 'snapshot') {
    let epoch;
    let confirm;
    if (config.role === 'auto') {
      // Only the lease holder publishes snapshots; one from the standby would be restored at the next takeover.
      const cur = await readLease(store);
      if (cur && (cur.lease.holder !== host || cur.lease.released)) {
        throw new GuardError(`${cur.lease.holder} holds the lease, so this server must not upload snapshots.`);
      }
      epoch = cur?.lease.epoch;
      if (cur && readJson(paths.stateFile)?.dataEpoch !== epoch) {
        throw new GuardError(`This server holds the lease but is not serving yet (restoring), so its data is not current. See "${FAILOVER} status".`);
      }
      if (cur) {
        confirm = async () => {
          const now = await readLease(store);
          if (!now || now.lease.holder !== host || now.lease.epoch !== epoch || now.lease.released) {
            throw new GuardError('This server no longer holds the lease, so the snapshot was not published.');
          }
        };
      }
    }
    await takeSnapshot({
      store,
      dataDir: paths.dataDir,
      workDir: paths.workDir,
      host,
      epoch,
      confirm,
      takeOver: values['take-over'] || config.role === 'auto',
      force: values.force,
      keepDays: config.keepDays,
      keepCount: config.keepCount,
      log,
    });
    return 0;
  }

  if (deployLockHeld(paths.deployLock)) throw new GuardError('A deployment is running (deploy.lock is held). Retry when it finishes.');
  await restoreSnapshot({
    store,
    dataDir: paths.dataDir,
    workDir: paths.workDir,
    id: values.snapshot,
    dryRun: values['dry-run'],
    isServiceRunning: () => isHealthy(paths.port),
    log,
  });
  if (!values['dry-run']) log(`Start the service when ready (${START_SERVICE}).`);
  return 0;
}

async function runAgent({ paths, config, store, host, log, parentPid }) {
  const envStamp = () => {
    try {
      return fs.statSync(paths.envFile).mtimeMs;
    } catch {
      return 0;
    }
  };
  const stamp = envStamp();
  const persisted = readJson(paths.stateFile) ?? {};
  let lastState = null;
  const writeState = () => {
    try {
      writeJsonAtomic(paths.stateFile, { pid: process.pid, ...lastState, aliveAt: new Date().toISOString() });
    } catch (err) {
      log(`Could not write ${paths.stateFile}: ${err.message}`);
    }
  };
  const agent = createAgent({
    store,
    host,
    takeoverMs: config.takeoverMinutes * 60_000,
    snapshotMs: config.snapshotMinutes * 60_000,
    tickMs: TICK_MS,
    checkLocal: () => localHealth(paths.port),
    checkPublic: () => publicHealth(config.publicUrl),
    restore: async ({ id }) => {
      if (deployLockHeld(paths.deployLock)) throw new GuardError('A deployment is running (deploy.lock is held).');
      return restoreSnapshot({
        store, dataDir: paths.dataDir, workDir: paths.workDir, id, log,
        isServiceRunning: async () => (await localHealth(paths.port)).listening,
      });
    },
    snapshot: ({ force, epoch, confirm, expectLatest }) => takeSnapshot({
      store, dataDir: paths.dataDir, workDir: paths.workDir, host, takeOver: true, force, epoch, confirm, expectLatest,
      keepDays: config.keepDays, keepCount: config.keepCount, log,
    }),
    persisted,
    saveState: (state) => {
      lastState = state;
      writeState();
    },
    log,
  });
  log(`Agent started (pid ${process.pid}) on ${host}: takeover after ${config.takeoverMinutes} minutes; public URL ${config.publicUrl}.`);

  // updatedAt only moves when a tick finishes; aliveAt shows the process still runs while a tick waits on storage.
  const heartbeat = setInterval(() => {
    if (lastState) writeState();
  }, HEARTBEAT_MS);
  let nextTick = 0;
  for (;;) {
    if (parentPid && !processAlive(parentPid)) {
      log('The service watchdog exited; stopping the agent.');
      break;
    }
    if (envStamp() !== stamp) {
      log('.env.local changed; restarting the agent.');
      break;
    }
    const request = readJson(paths.requestFile);
    if (request) {
      fs.rmSync(paths.requestFile, { force: true });
      // Ignore a request left behind by a CLI that gave up long ago.
      if (typeof request.id === 'string' && Date.now() - Date.parse(request.at) < 10 * 60_000) {
        await agent.handle(request);
      }
    }
    if (performance.now() >= nextTick) {
      await agent.tick();
      nextTick = performance.now() + TICK_MS;
    }
    await sleep(1000);
  }
  clearInterval(heartbeat);
  await agent.idle();
  return 0;
}

async function sendRequest({ paths, action, force, drainSeconds }) {
  const agent = liveAgentState(paths);
  if (!agent) throw new GuardError(`The failover agent is not running here. Is ${SERVICE} running with FAILOVER_ROLE=auto?`);
  const id = crypto.randomUUID();
  writeJsonAtomic(paths.requestFile, { id, action, force, drainSeconds, at: new Date().toISOString() });
  process.stdout.write(`Asked the failover agent (pid ${agent.pid}) to ${action === 'handover' ? 'hand over' : 'take over'}...\n`);
  const limit = Date.now() + ((drainSeconds ?? 600) + 15 * 60) * 1000;
  let shown = '';
  while (Date.now() < limit) {
    await sleep(1000);
    const state = readJson(paths.stateFile);
    if (state?.lastRequest?.id === id) {
      process.stdout.write(`${state.lastRequest.message}\n`);
      return state.lastRequest.ok ? 0 : 3;
    }
    if (state?.message && state.message !== shown) {
      shown = state.message;
      process.stdout.write(`  ${shown}\n`);
    }
    if (state && (state.pid !== agent.pid || !processAlive(state.pid))) {
      throw new Error(`The failover agent stopped or restarted before answering. Run "${FAILOVER} status", and see ${FAILOVER_LOG}.`);
    }
  }
  throw new Error(`Timed out waiting for the failover agent. See ${FAILOVER_LOG}.`);
}

// enable-auto / disable-auto, one phase per run (see rollout.mjs). scripts/failover/rollout.ps1 shows each
// line of output, except the last, which is JSON for it (messages never start with "{").
async function rollout({ command, values, paths, config, env, store, host }) {
  const say = (s) => process.stdout.write(`${s}\n`);
  const reply = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
    return 0;
  };
  const { phase, as } = values;
  if (!['check', 'apply', 'wait'].includes(phase)) throw new ConfigError(`Run "${FAILOVER} ${command}" from ${ADMIN_SHELL}.`);
  if (phase !== 'check' && !['primary', 'standby'].includes(as)) throw new ConfigError('--as must be primary or standby.');
  if (phase !== 'wait' && deployLockHeld(paths.deployLock)) throw new GuardError('A deployment is running (deploy.lock is held). Retry when it finishes.');
  const localOk = async () => (await localHealth(paths.port)).ok;
  const publicOk = async () => {
    try {
      return Boolean(config.publicUrl) && (await publicHealth(config.publicUrl));
    } catch {
      return false;
    }
  };
  const setRole = async (role) => {
    // Recorded first: if the .env.local change then fails, the other server errs on the safe side.
    await recordHost(store, host, role);
    const { changed, backup } = setRoleInEnvFile(paths.envFile, role);
    say(changed ? `Set FAILOVER_ROLE=${role} in ${paths.envFile} (the old file is ${backup}).` : `FAILOVER_ROLE=${role} was already set.`);
  };
  const settle = async (want) => {
    const message = await waitSettled({
      want, since: Date.now(), agentState: () => liveAgentState(paths), localHealth: () => localHealth(paths.port), publicOk,
    });
    say(message);
    return reply({ ok: true });
  };

  if (phase === 'wait') {
    if (command === 'disable-auto' && as === 'standby') return reply({ ok: true });
    return settle(command === 'disable-auto' ? 'primary-off' : as);
  }

  if (command === 'enable-auto') {
    const plan = await planEnable({ store, host, env, force: values.force, localOk, publicOk, quick: phase !== 'check', progress: say });
    if (phase === 'check') {
      say(plan.as === 'primary'
        ? `This server (${host}) ${plan.claim ? 'claims the lease and becomes' : 'holds the lease and stays'} the primary.`
        : `This server (${host}) becomes the standby; ${plan.holder} holds the lease and serves.`);
      return reply({ ...plan, root: paths.root, port: paths.port });
    }
    if (plan.as !== as) throw new GuardError(`The lease changed after the check (this server would now be the ${plan.as}). Run enable-auto again.`);
    // Without the update first, the release that runs here must already support automatic failover.
    if (as === 'primary' || values['skip-update']) {
      const scripts = paths.deployLock ? path.join(paths.root, 'current', 'scripts') : path.join(paths.root, 'scripts');
      if (!fs.existsSync(path.join(scripts, 'failover', 'lease.mjs'))) {
        throw new GuardError(`The release in ${scripts} has no automatic failover. Run enable-auto without ${SKIP_UPDATE}.`);
      }
    }
    if (plan.claim) {
      const { status, lease } = await claimLease({ store, host });
      say(status === 'held' ? `This server already holds the lease (epoch ${lease.epoch}).` : 'This server now holds the lease (epoch 1).');
    }
    await setRole('auto');
    return reply({ as });
  }

  if (phase === 'check' || as === 'primary') {
    const plan = await planDisable({ store, host, role: config.role, force: values.force });
    if (phase === 'apply') {
      if (plan.as !== 'primary') throw new GuardError('This server no longer holds the lease. Run disable-auto again.');
      await setRole('backup');
      return reply({ as });
    }
    say(plan.as === 'none' ? `FAILOVER_ROLE is ${config.role} here, not auto; nothing to do.`
      : plan.as === 'primary' ? `This server (${host}) holds the lease: FAILOVER_ROLE becomes backup, and the app keeps serving here.`
        : `This server (${host}) is the standby: its task is stopped and disabled, and FAILOVER_ROLE becomes off.`);
    return reply({ ...plan, root: paths.root, port: paths.port });
  }
  // scripts/failover.ps1 stopped the task; the agent exits within a second of its watchdog.
  const until = Date.now() + 30_000;
  while (liveAgentState(paths) || (await localHealth(paths.port)).listening) {
    if (Date.now() > until) {
      throw new GuardError(`The failover agent or the app still runs here, so FAILOVER_ROLE was not changed. Stop the task's processes, then run disable-auto again.`);
    }
    await sleep(1000);
  }
  const cur = await readLease(store);
  if (cur?.lease.holder === host && !cur.lease.released) {
    throw new GuardError('This server took the lease just before its task stopped, so it is not serving now. ' +
      `To serve again, run ${RESTART_SERVICE} here (FAILOVER_ROLE is still auto). Run disable-auto on the other server first.`);
  }
  await setRole('off');
  return reply({ as });
}

async function showStatus({ paths, config, store, host }) {
  const out = (s) => process.stdout.write(`${s}\n`);
  out(`This server:     ${host} (FAILOVER_ROLE=${config.role})`);
  try {
    const cur = await readLease(store);
    if (!cur) out(`Lease:           none yet (run "${FAILOVER} claim" on the primary)`);
    else {
      const l = cur.lease;
      out(`Lease:           ${l.holder}${l.holder === host ? ' (this server)' : ''}, epoch ${l.epoch}, ` +
        (l.released ? `released at ${l.releasedAt}` : `renewed at ${l.renewedAt}`));
    }
    const latest = await readLatest(store);
    out(`Latest snapshot: ${latest ? `${latest.id} from ${latest.host}` : 'none'}`);
    const hosts = await readHosts(store);
    if (hosts.length) out(`Servers:         ${hosts.map((r) => `${r.host} ${r.role} (since ${r.at})`).join(', ')}`);
  } catch (err) {
    out(`Storage:         ${err.message}`);
  }
  const agent = liveAgentState(paths);
  if (agent) {
    out(`Agent:           ${agent.decision} (pid ${agent.pid}, updated ${agent.updatedAt})`);
    out(`                 ${agent.message}`);
    if (agent.lastRequest) out(`Last request:    ${agent.lastRequest.action} at ${agent.lastRequest.at}: ${agent.lastRequest.message}`);
  } else {
    out(`Agent:           not running${config.role === 'auto' ? ' (the service watchdog starts it)' : ''}`);
  }
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    const scheduled = process.argv.includes('--scheduled');
    const agent = process.argv.includes('agent');
    const log = makeLogger(scheduled || agent ? path.join(resolvePaths({ scriptsDir: SCRIPTS_DIR }).logsDir, 'failover.log') : null);
    log(scheduled ? `Snapshot failed: ${err.message}` : agent ? `Agent stopped: ${err.message}` : err.message);
    process.exit(err instanceof GuardError ? 3 : err instanceof ConfigError || err.code?.startsWith?.('ERR_PARSE_ARGS') ? 2 : 1);
  },
);
