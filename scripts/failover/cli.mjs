#!/usr/bin/env node
// Warm-standby snapshots: upload consistent copies of the databases to Azure Blob Storage, and restore
// them on a standby server. See docs/deploy-windows.md#warm-standby-failover.
//
// Run it through scripts/failover.ps1. The service watchdog runs `snapshot --scheduled` when
// FAILOVER_ROLE=backup is set in .env.local.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { azTokenProvider, createBlobStore } from './blob.mjs';
import { ConfigError, loadConfig, readEnvFile, resolvePaths } from './config.mjs';
import { GuardError, listSnapshots, restoreSnapshot, takeSnapshot } from './snapshots.mjs';

const SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const USAGE = `Usage: scripts/failover.ps1 <snapshot|restore|list> [options]

  snapshot   Upload a snapshot of the databases now (skipped when nothing changed).
  restore    Download the latest snapshot (or --snapshot <id>), verify it, and replace the
             databases. Stop the service first. The old files are kept in <root>/failover.
  list       Show the snapshots in storage.

Options (in PowerShell: -ProjectDir, -Snapshot, -DryRun, -Force, -TakeOver):
  --project-dir <dir>  Deployment root that contains shared/ (default: the root this script
                       was deployed into), or a plain checkout.
  --snapshot <id>      restore: a specific snapshot id (default: the latest).
  --dry-run            restore: download and verify only; change nothing.
  --force              snapshot: upload even when nothing changed.
  --take-over          snapshot: upload even though the latest snapshot came from another
                       server (use once after this server became the primary).

Settings come from .env.local: FAILOVER_STORAGE_ACCOUNT (required), FAILOVER_CONTAINER,
FAILOVER_SUBSCRIPTION, FAILOVER_KEEP_DAYS, FAILOVER_KEEP_COUNT.`;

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
      scheduled: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const command = positionals[0];
  if (values.help || !['snapshot', 'restore', 'list'].includes(command) || positionals.length > 1) {
    process.stdout.write(`${USAGE}\n`);
    return values.help ? 0 : 2;
  }

  const paths = resolvePaths({ projectDir: values['project-dir'], scriptsDir: SCRIPTS_DIR });
  const log = makeLogger(values.scheduled ? path.join(paths.logsDir, 'failover.log') : null);
  const config = loadConfig(readEnvFile(paths.envFile));
  // The watchdog checks the role too; re-check in case .env.local changed in between.
  if (values.scheduled && config.role !== 'backup') return 0;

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

  if (command === 'snapshot') {
    await takeSnapshot({
      store,
      dataDir: paths.dataDir,
      workDir: paths.workDir,
      host: os.hostname(),
      takeOver: values['take-over'],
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
  if (!values['dry-run']) log('Start the service when ready (scripts\\restart.ps1, or Start-ScheduledTask Agents-Chat-Startup).');
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    const scheduled = process.argv.includes('--scheduled');
    const log = makeLogger(scheduled ? path.join(resolvePaths({ scriptsDir: SCRIPTS_DIR }).logsDir, 'failover.log') : null);
    log(scheduled ? `Snapshot failed: ${err.message}` : err.message);
    process.exit(err instanceof GuardError ? 3 : err instanceof ConfigError || err.code?.startsWith?.('ERR_PARSE_ARGS') ? 2 : 1);
  },
);
