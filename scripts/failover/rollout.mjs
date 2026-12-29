// "failover.ps1 enable-auto" and "disable-auto": turn automatic failover on or off on one server, in the
// safe order. See docs/deploy-windows.md "Automatic failover". scripts/failover.ps1 runs the elevated
// steps (update.ps1, the Scheduled Task) between the phases here.
//
// Order matters because the watchdog starts the app whenever FAILOVER_ROLE is not auto:
// - on: the primary first (it claims the lease and keeps serving), then the standby (auto before its task starts);
// - off: the standby first (stop its task before changing its role), then the primary (back to backup).
import { FAILOVER, FAILOVER_LOG, FORCE, SERVICE_LOG } from './platform.mjs';
import fs from 'node:fs';
import { loadConfig } from './config.mjs';
import { readLease } from './lease.mjs';
import { GuardError, readLatest } from './snapshots.mjs';

// Each server records its own role here, so the lease holder can tell whether the other server is still on auto.
export const HOSTS_PREFIX = 'hosts/';

/** `text` (.env.local) with every `key=` line set to `value`, or the line added at the end. Other lines are kept as they are. */
export function setEnvValue(text, key, value) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let found = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq > 0 && line.slice(0, eq).trim() === key) {
      lines[i] = `${key}=${value}`;
      found = true;
    }
  }
  if (found) return lines.join(eol);
  const body = text && !text.endsWith('\n') ? `${text}${eol}` : text;
  return `${body}${key}=${value}${eol}`;
}

// The watchdog and the agent read these files every few seconds; write a temp file and rename it into place.
export function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      // Windows refuses the rename while a reader has the file open; that lasts milliseconds.
      if (i >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) {
        fs.rmSync(tmp, { force: true });
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

/** Sets FAILOVER_ROLE in .env.local, after copying the old file to .env.local.bak-<time>. */
export function setRoleInEnvFile(envFile, role, { now = new Date() } = {}) {
  let text;
  try {
    text = fs.readFileSync(envFile, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') throw new GuardError(`${envFile} was not found. Is this the deployment root?`);
    throw err;
  }
  const next = setEnvValue(text, 'FAILOVER_ROLE', role);
  if (next === text) return { changed: false, backup: null };
  const backup = `${envFile}.bak-${now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}`;
  fs.copyFileSync(envFile, backup);
  writeFileAtomic(envFile, next);
  return { changed: true, backup };
}

export async function recordHost(store, host, role, now = new Date()) {
  const body = Buffer.from(JSON.stringify({ format: 1, host, role, at: now.toISOString() }, null, 2));
  await store.put(`${HOSTS_PREFIX}${host}.json`, body, 'application/json');
}

/**
 * The roles the servers recorded with enable-auto or disable-auto. By default a record that can't be read is
 * skipped (for status); with `strict`, any read failure or damaged record throws.
 */
export async function readHosts(store, { strict = false } = {}) {
  const hosts = [];
  for (const name of await store.list(HOSTS_PREFIX)) {
    let r = null;
    try {
      r = JSON.parse((await store.get(name))?.toString('utf8') ?? 'null');
    } catch (err) {
      if (strict) throw new Error(`can't read ${name}: ${err.message}`);
      continue;
    }
    if (r?.format === 1 && typeof r.host === 'string' && typeof r.role === 'string') hosts.push(r);
    else if (strict) throw new Error(`${name} is not a valid server record`);
  }
  return hosts;
}

/** Waits until the holder renews the lease (its agent runs). Returns false if it doesn't within `waitMs`. */
async function holderRenews({ store, cur, waitMs, pollMs, sleep, mono }) {
  const until = mono() + waitMs;
  while (mono() < until) {
    await sleep(pollMs);
    const now = await readLease(store);
    if (!now || now.lease.holder !== cur.lease.holder || now.lease.epoch !== cur.lease.epoch || now.lease.released) {
      throw new GuardError(`The lease changed while checking it (a handover or takeover is running). Run "${FAILOVER} status", then try again.`);
    }
    if (now.etag !== cur.etag) return true;
  }
  return false;
}

/**
 * enable-auto: decides whether this server becomes the primary (no lease yet, or it holds the lease) or the
 * standby (the other server holds the lease and its automatic failover runs). Throws GuardError with what to do
 * when neither is safe.
 *
 * localOk() -> the app on this server answers /api/health; publicOk() -> the public URL does.
 */
export async function planEnable({
  store, host, env, force = false, localOk, publicOk, quick = false,
  renewWaitMs = 90_000, pollMs = 5000, progress = () => {},
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), mono = () => performance.now(),
}) {
  // Same checks the agent makes at start: DEV_TUNNEL_URL and the storage settings.
  loadConfig({ ...env, FAILOVER_ROLE: 'auto' });
  const cur = await readLease(store);
  if (cur?.lease.released) {
    throw new GuardError(`${cur.lease.holder} released the lease (a handover is running). Wait a minute, check "${FAILOVER} status", then run this again.`);
  }
  if (!cur || cur.lease.holder === host) {
    if (!(await localOk())) {
      throw new GuardError(`The app on this server is not healthy, so it cannot be the primary. Fix it first (see ${SERVICE_LOG}), then run this again.`);
    }
    if (!cur && !force) {
      const latest = await readLatest(store);
      if (latest && latest.host !== host) {
        throw new GuardError(`The latest snapshot (${latest.id}) came from ${latest.host}, so ${latest.host} may have newer data. ` +
          `If ${latest.host} is serving, run enable-auto there first. To make this server the primary with its own data, add ${FORCE}.`);
      }
    }
    return { as: 'primary', claim: !cur };
  }

  const { holder } = cur.lease;
  if (quick) return { as: 'standby', holder };
  if (!(await publicOk())) {
    throw new GuardError(`The public URL is not healthy, so ${holder} may not be serving. Fix that first; this server must not start as the standby of a server that is down.`);
  }
  progress(`${holder} holds the lease; checking that it renews it (up to ${Math.round(renewWaitMs / 1000)} seconds)...`);
  if (!(await holderRenews({ store, cur, waitMs: renewWaitMs, pollMs, sleep, mono }))) {
    throw new GuardError(`${holder} holds the lease but did not renew it within ${Math.round(renewWaitMs / 1000)} seconds, so automatic failover is not running there. ` +
      `Run "${FAILOVER} enable-auto" on ${holder} first.`);
  }
  return { as: 'standby', holder };
}

/**
 * disable-auto: 'none' when this server isn't on auto, 'standby' when another server (or none) holds the lease,
 * 'primary' when this server holds it. The primary goes last: refused while another server still records auto.
 */
export async function planDisable({ store, host, role, force = false }) {
  if (role !== 'auto') return { as: 'none' };
  const cur = await readLease(store);
  if (!cur || cur.lease.holder !== host) return { as: 'standby', holder: cur?.lease.holder ?? null };
  if (cur.lease.released) {
    throw new GuardError(`This server released the lease (a handover is running). Wait a minute, check "${FAILOVER} status", then run this again on the server that holds it.`);
  }
  if (force) return { as: 'primary' };
  // Fail closed: the holder goes last only with proof that every other server turned automatic failover off.
  // A server set up by hand before these commands has no record and may never appear in the lease or the
  // snapshots, so at least one other server must have recorded off.
  let records;
  try {
    records = new Map((await readHosts(store, { strict: true })).map((r) => [r.host, r.role]));
  } catch (err) {
    throw new GuardError(`Can't read the server records in storage (${err.message}), so it isn't safe to turn automatic failover off here. ` +
      'Check storage access, then try again.');
  }
  const off = (h) => records.get(h) === 'off' || records.get(h) === 'backup';
  const seen = new Set([...records.keys(), cur.lease.previousHolder, (await readLatest(store))?.host]);
  const others = [...seen].filter((h) => h && h !== host);
  const on = others.filter((h) => !off(h));
  if (on.length) {
    throw new GuardError(`${on.join(', ')} may still have automatic failover on. Run "${FAILOVER} disable-auto" there first, then here. ` +
      `Otherwise that server would take over and both would serve. If it no longer exists, add ${FORCE}.`);
  }
  if (!others.length) {
    throw new GuardError(`No other server has recorded that automatic failover is off. Run "${FAILOVER} disable-auto" on the standby first, then here. ` +
      `Otherwise it would take over and both would serve. If there is no standby, add ${FORCE}.`);
  }
  return { as: 'primary' };
}

/**
 * Waits for this server to settle after a change. Returns a summary, or throws when it doesn't within `waitMs`.
 *  'primary'     agent serving, app healthy here and through the public URL
 *  'standby'     agent on standby (since `since`), and the app stopped here
 *  'primary-off' agent stopped, app still healthy here
 */
export async function waitSettled({
  want, since, agentState, localHealth, publicOk, waitMs = 180_000, pollMs = 2000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), mono = () => performance.now(),
}) {
  const until = mono() + waitMs;
  let last = 'no answer from the failover agent yet';
  for (;;) {
    const state = agentState();
    const fresh = state && Date.parse(state.updatedAt) >= since;
    const local = await localHealth();
    if (want === 'primary') {
      if (fresh && state.decision === 'serve') {
        if (!local.ok) last = 'the agent says serve, but the app here is not healthy yet';
        else if (!(await publicOk())) last = 'the app here is healthy, but the public URL is not yet';
        else return state.message;
      } else if (fresh) last = state.message;
    } else if (want === 'standby') {
      if (fresh && state.decision === 'standby') {
        if (local.listening) last = 'the agent is on standby, but the app here is still running';
        else return state.message;
      } else if (fresh) last = state.message;
    } else if (state) {
      last = 'the failover agent is still running';
    } else if (!local.ok) {
      last = 'the app here is not healthy';
    } else {
      return 'The failover agent stopped and the app keeps running.';
    }
    if (mono() >= until) throw new Error(`Not settled after ${Math.round(waitMs / 1000)} seconds: ${last}. See ${FAILOVER_LOG} and ${SERVICE_LOG}.`);
    await sleep(pollMs);
  }
}
