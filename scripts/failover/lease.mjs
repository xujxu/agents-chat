// Automatic failover (FAILOVER_ROLE=auto). See docs/deploy-windows.md "Automatic failover".
//
// Both servers run this agent. They share lease.json in the snapshot container and change it only with
// conditional writes (ETags), so only one server holds it at a time. The holder serves and uploads
// snapshots; the other server keeps the app stopped. The standby takes the lease when the holder releases
// it (handover), or when the holder stops renewing it while the public URL is down. Before serving, a
// server restores the latest snapshot if another server uploaded it.
//
// The agent only decides. scripts/service-watchdog.ps1 starts or stops the app to match `decision`.
import { FAILOVER, FORCE } from './platform.mjs';
import { ConflictError } from './blob.mjs';
import { GuardError, readLatest } from './snapshots.mjs';

export const LEASE_BLOB = 'lease.json';
const PUBLIC_FAILURES = 3;

/** The lease and its ETag, or null when no server has claimed it yet. */
export async function readLease(store) {
  const got = await store.getWithEtag(LEASE_BLOB);
  if (!got) return null;
  let lease;
  try {
    lease = JSON.parse(got.data.toString('utf8'));
  } catch {
    lease = null;
  }
  if (lease?.format !== 1 || typeof lease.holder !== 'string' || !lease.holder || !Number.isInteger(lease.epoch) || lease.epoch < 1) {
    throw new Error(`${LEASE_BLOB} is not valid.`);
  }
  return { lease, etag: got.etag };
}

/** Replace the lease version `etag` (or create it when `etag` is null). Throws ConflictError if it changed. */
export async function writeLease(store, lease, etag) {
  const body = Buffer.from(JSON.stringify({ ...lease, format: 1 }, null, 2));
  return store.put(LEASE_BLOB, body, 'application/json', etag ? { ifMatch: etag } : { ifNoneMatch: '*' });
}

/** First-time setup: make this server the holder when no server holds the lease yet. */
export async function claimLease({ store, host, now = () => new Date() }) {
  const cur = await readLease(store);
  if (cur) {
    if (cur.lease.holder === host && !cur.lease.released) return { status: 'held', lease: cur.lease };
    throw new GuardError(`${cur.lease.holder} already holds the lease${cur.lease.released ? ' (released)' : ''}. ` +
      `To move it to this server, run "${FAILOVER} takeover" here.`);
  }
  const lease = { holder: host, epoch: 1, previousHolder: null, seq: 0, renewedAt: now().toISOString(), released: false };
  try {
    await writeLease(store, lease, null);
  } catch (err) {
    if (err instanceof ConflictError) throw new GuardError(`Another server created the lease at the same moment. Run "${FAILOVER} status".`);
    throw err;
  }
  return { status: 'claimed', lease };
}

/**
 * The decision loop. Everything that touches the outside world is passed in, so tests can run two agents
 * against one fake store with fake clocks.
 *
 * checkLocal()  -> { listening, ok, activeReplies } for the app on this server
 * checkPublic() -> true when the public URL answers /api/health with ok: true (omit when not configured)
 * restore({ id }), snapshot({ force, epoch, confirm }) -> the snapshots.mjs operations for this server
 * mono() is a monotonic clock in ms. Durations are measured on it, never on another server's timestamps.
 */
export function createAgent({
  store, host, takeoverMs, snapshotMs, checkLocal, checkPublic, restore, snapshot,
  persisted = {}, saveState = () => {}, log = () => {},
  tickMs = 30_000, pollMs = 1000, localGraceMs = 5 * 60_000, drainMs = 600_000, stopWaitMs = 120_000, releaseWaitMs = 2 * 60_000,
  mono = () => performance.now(), now = () => new Date(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const mine = persisted.host === host;
  const s = {
    decision: 'unknown',
    // The holder and epoch this server saw last. Only used when storage is unreachable.
    holder: mine ? (persisted.holder ?? null) : null,
    epoch: mine && Number.isInteger(persisted.epoch) ? persisted.epoch : null,
    // The epoch this server's data is current for (it served in it, and has not released it or stepped
    // down). Only then may it serve without storage.
    dataEpoch: mine && Number.isInteger(persisted.dataEpoch) ? persisted.dataEpoch : null,
    readyEpoch: null,
    message: 'Starting.',
    lastRequest: mine ? (persisted.lastRequest ?? null) : null,
  };
  let seenEtag = null;
  let etagSince = mono();
  let publicBad = 0;
  let storageDownSince = null;
  let localOkAt = mono();
  let snapAt = -Infinity;
  let snapRunning = null;
  let lastSaid = '';

  const minutes = (ms) => `${Math.round(ms / 60_000)} minute${Math.round(ms / 60_000) === 1 ? '' : 's'}`;
  const save = () => saveState({ host, ...s, updatedAt: now().toISOString() });
  function say(message) {
    s.message = message;
    if (message !== lastSaid) log(message);
    lastSaid = message;
  }
  function setDecision(decision, message) {
    if (decision === 'serve' && s.decision !== 'serve') localOkAt = mono();
    s.decision = decision;
    say(message);
  }
  async function publicHealthy() {
    if (!checkPublic) return false;
    try {
      return Boolean(await checkPublic());
    } catch {
      return false;
    }
  }

  async function acquire(lease, etag, why) {
    const next = { holder: host, epoch: lease.epoch + 1, previousHolder: lease.holder, seq: 0, renewedAt: now().toISOString(), released: false };
    try {
      seenEtag = await writeLease(store, next, etag);
    } catch (err) {
      if (err instanceof ConflictError) {
        say('Another server changed the lease first; re-reading it.');
        return false;
      }
      throw err;
    }
    etagSince = mono();
    publicBad = 0;
    s.holder = host;
    s.epoch = next.epoch;
    s.readyEpoch = null;
    say(`${why} This server now holds the lease (epoch ${next.epoch}).`);
    save();
    return true;
  }

  async function renew(cur) {
    const lease = { ...cur.lease, seq: (cur.lease.seq ?? 0) + 1, renewedAt: now().toISOString() };
    const etag = await writeLease(store, lease, cur.etag);
    seenEtag = etag;
    etagSince = mono();
    return { lease, etag };
  }

  async function confirmHolder(epoch) {
    const cur = await readLease(store);
    if (!cur || cur.lease.holder !== host || cur.lease.epoch !== epoch || cur.lease.released) {
      throw new GuardError('This server no longer holds the lease, so the snapshot was not published.');
    }
  }

  async function runSnapshot(epoch, force, expectLatest) {
    await snapshot({ force, epoch, confirm: () => confirmHolder(epoch), ...(expectLatest ? { expectLatest } : {}) });
  }

  function maybeSnapshot(epoch) {
    if (snapRunning || mono() - snapAt < snapshotMs) return;
    snapAt = mono();
    snapRunning = runSnapshot(epoch, false)
      .catch((err) => log(`Snapshot failed: ${err.message}`))
      .finally(() => { snapRunning = null; });
  }

  // Make the data current for this epoch. Returns false to retry on the next tick.
  async function prepare(lease) {
    const latest = await readLatest(store);
    if (latest && latest.host !== host && !lease.previousHolder) {
      // Epoch from "failover.ps1 claim": the claiming server is the primary and its data is current.
      say(`Claimed the lease; serving with the data on this server, not snapshot ${latest.id} from ${latest.host}.`);
    } else if (latest && latest.host !== host) {
      setDecision('standby', `Holding the lease (epoch ${lease.epoch}); restoring snapshot ${latest.id} from ${latest.host} before serving.`);
      save();
      try {
        await restore({ id: latest.id });
      } catch (err) {
        say(`Restore failed; retrying in ${Math.round(tickMs / 1000)}s: ${err.message}`);
        return false;
      }
      // Publish the restored data as this server's, so a later takeover restores from here, not from the old holder.
      // If the old holder published a newer snapshot meanwhile, this fails and the next tick restores that one.
      await snapRunning;
      try {
        await runSnapshot(lease.epoch, true, latest.id);
      } catch (err) {
        say(`Restored, but the first snapshot failed; retrying before serving: ${err.message}`);
        return false;
      }
    } else if (!latest) {
      say('No snapshot in storage yet; serving with the data on this server.');
    }
    s.readyEpoch = lease.epoch;
    return true;
  }

  async function asHolder({ lease, etag }) {
    if (lease.released) {
      s.dataEpoch = null;
      setDecision('standby', `Released the lease (epoch ${lease.epoch}); waiting for the other server to take over.`);
      // A running standby takes a released lease within a tick, so don't wait the full takeover time.
      const waitMs = Math.min(takeoverMs, releaseWaitMs);
      if (mono() - etagSince >= waitMs) {
        return acquire(lease, etag, `No server took over within ${minutes(waitMs)}; taking the lease back.`);
      }
      return false;
    }
    if (s.readyEpoch !== lease.epoch && !(await prepare(lease))) return false;
    if (s.decision !== 'serve') setDecision('serve', `Serving: this server holds the lease (epoch ${lease.epoch}).`);
    if (s.dataEpoch !== lease.epoch) {
      s.dataEpoch = lease.epoch;
      save();
    }

    const local = await checkLocal();
    if (local.ok) localOkAt = mono();
    if (mono() - localOkAt <= localGraceMs) {
      try {
        await renew({ lease, etag });
        if (local.ok) say(`Serving: this server holds the lease (epoch ${lease.epoch}).`);
      } catch (err) {
        if (!(err instanceof ConflictError)) throw err;
        return true; // Someone else changed it; re-read now.
      }
    } else {
      say(`The app here has not been healthy for ${minutes(localGraceMs)}; not renewing the lease, so the other server can take over.`);
    }
    maybeSnapshot(lease.epoch);
    return false;
  }

  async function asStandby({ lease, etag }) {
    if (s.decision === 'serve') {
      log(`${lease.holder} took the lease (epoch ${lease.epoch}); stopping the app here. ` +
        `Changes made here after this server's last snapshot are not on ${lease.holder}.`);
    }
    s.readyEpoch = null;
    s.dataEpoch = null;
    if (lease.released) {
      s.decision = 'standby';
      return acquire(lease, etag, `${lease.holder} released the lease; taking over.`);
    }
    const quietMs = mono() - etagSince;
    if (quietMs < takeoverMs) {
      publicBad = 0;
      setDecision('standby', `Standing by: ${lease.holder} holds the lease (epoch ${lease.epoch}).`);
      return false;
    }
    publicBad = (await publicHealthy()) ? 0 : publicBad + 1;
    if (publicBad < PUBLIC_FAILURES) {
      setDecision('standby', publicBad
        ? `${lease.holder} has not renewed the lease for ${minutes(takeoverMs)} and the public URL is failing; confirming.`
        : `${lease.holder} has not renewed the lease for ${minutes(takeoverMs)}, but the public URL is healthy; not taking over.`);
      return false;
    }
    return acquire(lease, etag, `${lease.holder} has not renewed the lease for ${minutes(quietMs)} and the public URL is down; taking over.`);
  }

  async function onStorageError(err) {
    storageDownSince ??= mono();
    say(`Cannot read the lease; keeping the current state: ${err.message}`);
    if (s.decision === 'serve') {
      // The holder stops renewing once its app is unhealthy for localGraceMs, and the other server may take
      // over takeoverMs later. If storage is unreachable only from here, this server would never see that,
      // so it steps down rather than start serving alongside the new holder when its app recovers.
      const local = await checkLocal();
      if (local.ok) localOkAt = mono();
      if (mono() - localOkAt > localGraceMs + takeoverMs) {
        // Never serve again without storage: only a successful read of the lease can show it is still ours.
        s.dataEpoch = null;
        setDecision('standby', `Cannot read the lease and the app here has not been healthy for ${minutes(mono() - localOkAt)}; ` +
          'the other server may have taken over, so stopping the app here.');
      }
      return;
    }
    // Storage is the referee, so without it nothing moves, with one exception: when this server served
    // last for the epoch it saw last (and has not released it or stepped down), and nothing answers the
    // public URL for twice the takeover time, serve rather than leave both servers down. If the other
    // server took over meanwhile, it answers the public URL.
    if (s.holder !== host || s.epoch === null || s.dataEpoch !== s.epoch || mono() - storageDownSince < 2 * takeoverMs) return;
    publicBad = (await publicHealthy()) ? 0 : publicBad + 1;
    if (publicBad >= PUBLIC_FAILURES) {
      setDecision('serve', `Storage has been unreachable for ${minutes(mono() - storageDownSince)}, this server held the lease last, and the public URL is down; serving with the data on this server.`);
    }
  }

  async function step() {
    let cur;
    try {
      cur = await readLease(store);
    } catch (err) {
      await onStorageError(err);
      return false;
    }
    storageDownSince = null;
    if (!cur) {
      say(`No server holds the lease yet. Run "${FAILOVER} claim" on the server that should serve.`);
      return false;
    }
    if (cur.etag !== seenEtag) {
      seenEtag = cur.etag;
      etagSince = mono();
    }
    s.holder = cur.lease.holder;
    s.epoch = cur.lease.epoch;
    return cur.lease.holder === host ? asHolder(cur) : asStandby(cur);
  }

  async function tick() {
    try {
      // A lease change (taking over, a lost race) is acted on at once rather than on the next tick.
      for (let i = 0; i < 3 && (await step()); i++);
    } catch (err) {
      say(`Error: ${err.message}`);
    }
    save();
  }

  async function handover({ drainSeconds }) {
    const drainFor = Number.isFinite(drainSeconds) && drainSeconds >= 0 ? drainSeconds * 1000 : drainMs;
    let cur = await readLease(store);
    if (!cur || cur.lease.holder !== host || cur.lease.released) throw new GuardError('This server does not hold the lease, so there is nothing to hand over.');
    if (s.decision !== 'serve' || s.readyEpoch !== cur.lease.epoch) throw new GuardError('This server is not serving yet. Try again in a minute.');
    const epoch = cur.lease.epoch;

    const deadline = mono() + drainFor;
    let renewedAt = mono();
    for (;;) {
      const active = (await checkLocal()).activeReplies;
      if (!(active > 0)) break;
      if (mono() >= deadline) {
        log(`Handover: proceeding; ${active} running agent ${active === 1 ? 'reply' : 'replies'} will be interrupted.`);
        break;
      }
      say(`Handover: waiting for ${active} running agent ${active === 1 ? 'reply' : 'replies'} to finish (waiting up to ${Math.round(drainFor / 1000)}s).`);
      save();
      if (mono() - renewedAt >= tickMs) {
        cur = await renew(cur);
        renewedAt = mono();
      }
      await sleep(pollMs);
    }

    setDecision('standby', 'Handover: stopping the app here.');
    save();
    const stopBy = mono() + stopWaitMs;
    while ((await checkLocal()).listening) {
      if (mono() >= stopBy) throw new Error(`The app here did not stop within ${Math.round(stopWaitMs / 1000)}s; still serving.`);
      await sleep(pollMs);
    }
    await snapRunning;
    try {
      await runSnapshot(epoch, true);
    } catch (err) {
      throw new Error(`The final snapshot failed, so the lease was not released and this server serves again: ${err.message}`);
    }
    cur = await readLease(store);
    if (!cur || cur.lease.holder !== host || cur.lease.epoch !== epoch) throw new GuardError('The lease changed during the handover.');
    // Cleared before the release, so an agent restarted after it never serves this epoch offline.
    s.dataEpoch = null;
    save();
    seenEtag = await writeLease(store, { ...cur.lease, released: true, releasedAt: now().toISOString() }, cur.etag);
    etagSince = mono();
    s.readyEpoch = null;
    const done = `Handed over: uploaded a final snapshot and released the lease (epoch ${epoch}). The other server takes over within a minute; ` +
      `if it doesn't within ${minutes(Math.min(takeoverMs, releaseWaitMs))}, this server serves again.`;
    say(done);
    return done;
  }

  async function takeover({ force }) {
    const cur = await readLease(store);
    if (!cur) throw new GuardError(`No server holds the lease yet. Run "${FAILOVER} claim" on the server that should serve.`);
    const { lease, etag } = cur;
    if (lease.holder === host && !lease.released) return `This server already holds the lease (epoch ${lease.epoch}).`;
    if (lease.holder !== host && !lease.released && !force && (await publicHealthy())) {
      throw new GuardError(`${lease.holder} holds the lease and the public URL is healthy. Run "${FAILOVER} handover" on ${lease.holder} instead, ` +
        `or add ${FORCE} to take over anyway (changes on ${lease.holder} since its last snapshot are lost).`);
    }
    const why = lease.holder === host ? 'Takeover requested; taking back the released lease.' : `Takeover requested${force ? ' (forced)' : ''}; taking the lease from ${lease.holder}.`;
    if (!(await acquire(lease, etag, why))) throw new GuardError('The lease changed at the same moment. Run takeover again.');
    await tick();
    return s.decision === 'serve' ? `This server holds the lease (epoch ${lease.epoch + 1}) and is starting the app.` : `This server holds the lease (epoch ${lease.epoch + 1}). ${s.message}`;
  }

  /** Runs one request from the CLI and records the result in the state file. */
  async function handle(req) {
    let ok = true;
    let message;
    try {
      if (req.action === 'handover') message = await handover(req);
      else if (req.action === 'takeover') message = await takeover(req);
      else throw new GuardError(`Unknown request: ${req.action}`);
    } catch (err) {
      ok = false;
      message = err.message;
      log(`${req.action} failed: ${message}`);
    }
    s.lastRequest = { id: req.id, action: req.action, ok, message, at: now().toISOString() };
    save();
    return s.lastRequest;
  }

  return { tick, handle, state: () => ({ ...s }), idle: () => snapRunning ?? Promise.resolve() };
}
