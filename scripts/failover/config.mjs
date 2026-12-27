// Settings and paths for warm-standby snapshots. See docs/deploy-windows.md#warm-standby-failover.
import fs from 'node:fs';
import path from 'node:path';

// Roles: 'off' (the default; nothing runs), 'backup' (the service watchdog uploads snapshots) and
// 'auto' (the servers share a lease; the holder serves and uploads snapshots, the other takes over).
export const ROLES = ['off', 'backup', 'auto'];
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT = /^[a-z0-9]{3,24}$/;
const CONTAINER = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,62}$/;

export class ConfigError extends Error {}

// Same rules as Read-DotEnvFile in scripts/start.ps1.
export function parseEnvFile(text) {
  const values = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

export function readEnvFile(file) {
  try {
    return parseEnvFile(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}

function positiveInt(env, key, fallback, min) {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new ConfigError(`${key} must be a whole number of at least ${min} (got "${raw}").`);
  return n;
}

/** Validated failover settings from .env.local values. Storage is only required when `requireStorage` is set. */
export function loadConfig(env, { requireStorage = true } = {}) {
  const role = (env.FAILOVER_ROLE || 'off').trim().toLowerCase();
  if (!ROLES.includes(role)) throw new ConfigError(`FAILOVER_ROLE must be one of ${ROLES.join(', ')} (got "${env.FAILOVER_ROLE}").`);
  const account = (env.FAILOVER_STORAGE_ACCOUNT || '').trim();
  const container = (env.FAILOVER_CONTAINER || 'agents-chat-snapshots').trim();
  const subscription = (env.FAILOVER_SUBSCRIPTION || '').trim();
  if (requireStorage && !account) throw new ConfigError('Set FAILOVER_STORAGE_ACCOUNT in .env.local.');
  if (account && !ACCOUNT.test(account)) throw new ConfigError(`FAILOVER_STORAGE_ACCOUNT is not a valid storage account name: "${account}".`);
  if (!CONTAINER.test(container)) throw new ConfigError(`FAILOVER_CONTAINER is not a valid container name: "${container}".`);
  // Passed to `az` through a shell on Windows, so only a subscription id is accepted.
  if (subscription && !GUID.test(subscription)) throw new ConfigError('FAILOVER_SUBSCRIPTION must be a subscription id (a GUID).');
  let publicUrl = '';
  const rawUrl = (env.DEV_TUNNEL_URL || '').trim();
  if (rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (u.protocol === 'https:' || u.protocol === 'http:') publicUrl = u.origin;
    } catch { /* not a URL */ }
  }
  // The standby takes over only when the public URL fails, so automatic failover can't run without it.
  if (role === 'auto' && !publicUrl) throw new ConfigError('FAILOVER_ROLE=auto needs DEV_TUNNEL_URL (the public URL both servers serve) in .env.local.');
  return {
    role,
    account,
    container,
    subscription,
    publicUrl,
    snapshotMinutes: positiveInt(env, 'FAILOVER_SNAPSHOT_MINUTES', 15, 5),
    takeoverMinutes: positiveInt(env, 'FAILOVER_TAKEOVER_MINUTES', 10, 3),
    keepDays: positiveInt(env, 'FAILOVER_KEEP_DAYS', 7, 1),
    keepCount: positiveInt(env, 'FAILOVER_KEEP_COUNT', 20, 1),
  };
}

/**
 * Where the data, settings and logs live. A deployment root (scripts/deploy.ps1) keeps them in shared/;
 * a plain checkout keeps them in the project folder.
 */
export function resolvePaths({ projectDir, scriptsDir }) {
  let root = projectDir ?? process.env.AGENTS_CHAT_PROJECT_DIR;
  if (!root) {
    // Deployed copies live in <root>/releases/<id>/scripts (reached through <root>/current).
    const release = path.dirname(scriptsDir);
    if (path.basename(release) === 'current') root = path.dirname(release);
    else if (path.basename(path.dirname(release)) === 'releases') root = path.dirname(path.dirname(release));
    else root = release;
  }
  root = path.resolve(root);
  const shared = path.join(root, 'shared');
  if (fs.existsSync(shared)) {
    let port = 3000;
    try {
      port = Number(JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8')).service?.port) || 3000;
    } catch { /* no state.json yet */ }
    return {
      root,
      dataDir: path.join(shared, '.data'),
      envFile: path.join(shared, '.env.local'),
      logsDir: path.join(shared, 'logs'),
      workDir: path.join(root, 'failover'),
      stateFile: path.join(root, 'failover', 'agent-state.json'),
      requestFile: path.join(root, 'failover', 'agent-request.json'),
      deployLock: path.join(root, 'deploy.lock'),
      port,
    };
  }
  return {
    root,
    dataDir: path.join(root, '.data'),
    envFile: path.join(root, '.env.local'),
    logsDir: path.join(root, 'logs'),
    workDir: path.join(root, '.failover'),
    stateFile: path.join(root, '.failover', 'agent-state.json'),
    requestFile: path.join(root, '.failover', 'agent-request.json'),
    deployLock: null,
    port: 3000,
  };
}
