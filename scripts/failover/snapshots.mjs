// Take consistent snapshots of the SQLite databases, upload them, and restore them on another server.
//
// Blob layout in the container:
//   snapshots/<id>/<name>.db.gz    one gzip per database in the data folder
//   snapshots/<id>/manifest.json   written after the databases, so a half-finished upload is never used
//   latest.json                    a copy of the newest manifest; written last
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { ConflictError } from './blob.mjs';

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);
const SNAPSHOT_ID = /^\d{8}T\d{9}Z$/;
const DB_NAME = /^[A-Za-z0-9._-]+\.db$/;
const SIDECARS = ['', '-wal', '-shm', '-journal'];

export class GuardError extends Error {}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export function snapshotId(date = new Date()) {
  return date.toISOString().replace(/[-:.]/g, '');
}

function idTime(id) {
  const m = id.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/);
  return m ? Date.UTC(m[1], m[2] - 1, m[3], m[4], m[5], m[6], m[7]) : NaN;
}

function freshDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function moveFile(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    fs.copyFileSync(from, to);
    fs.rmSync(from);
  }
}

// Loaded only to take or check a snapshot, so status, list and the enable-auto/disable-auto phases also run from a
// checkout without node_modules (failover.sh and rollout.sh run the checkout's cli.mjs).
const require = createRequire(import.meta.url);
let Database;
function openDatabase(file) {
  Database ??= require('better-sqlite3');
  return new Database(file, { readonly: true, fileMustExist: true });
}

function checkDatabase(file, pragma) {
  const db = openDatabase(file);
  try {
    const rows = db.pragma(pragma, { simple: false });
    const result = rows.map((r) => Object.values(r)[0]).join('; ');
    if (result !== 'ok') throw new Error(`${path.basename(file)} failed ${pragma}: ${result.slice(0, 500)}`);
  } finally {
    db.close();
  }
}

/** Reads and validates a manifest, so names that came from storage cannot point outside the data folder. */
export function parseManifest(buf) {
  const m = JSON.parse(buf.toString('utf8'));
  if (m?.format !== 1 || !SNAPSHOT_ID.test(m.id) || !Array.isArray(m.files) || !m.files.length) {
    throw new Error('The snapshot manifest is not valid.');
  }
  for (const f of m.files) {
    if (!DB_NAME.test(f.name) || f.blob !== `snapshots/${m.id}/${f.name}.gz` || !/^[0-9a-f]{64}$/.test(f.sha256) || !Number.isInteger(f.size)) {
      throw new Error(`The snapshot manifest has an invalid entry: ${JSON.stringify(f).slice(0, 200)}`);
    }
  }
  return m;
}

export async function readLatest(store) {
  const buf = await store.get('latest.json');
  return buf ? parseManifest(buf) : null;
}

/**
 * Snapshot every *.db in dataDir and upload it unless nothing changed since the latest snapshot.
 * Reads the databases through SQLite (VACUUM INTO), so it is safe while the app is running and writing.
 * Automatic failover passes the lease `epoch` (recorded in the manifest) and a `confirm` check that runs
 * after the databases are uploaded and before the manifest, so a server that lost the lease publishes nothing.
 * latest.json is then replaced only if it is still the version read at the start (and not from a newer
 * epoch), so a delayed write from an old holder cannot replace a newer holder's snapshot. `expectLatest`
 * refuses to publish unless latest.json still points at that snapshot (the one just restored here).
 */
export async function takeSnapshot({ store, dataDir, workDir, host, takeOver = false, force = false, epoch, confirm, expectLatest, keepDays = 7, keepCount = 20, log = () => {}, now = () => new Date() }) {
  const names = fs.existsSync(dataDir) ? fs.readdirSync(dataDir).filter((n) => DB_NAME.test(n)).sort() : [];
  if (!names.length) throw new Error(`No databases found in ${dataDir}.`);

  // Refuse before doing any work if another server owns the snapshots.
  // With a lease epoch (automatic failover), keep the ETag so latest.json is only replaced if nobody
  // published in the meantime: a holder that lost the lease must never overwrite the new holder's pointer.
  const fenced = epoch !== undefined;
  const got = fenced ? await store.getWithEtag('latest.json') : null;
  const latest = fenced ? (got ? parseManifest(got.data) : null) : await readLatest(store);
  if (latest && latest.host !== host && !takeOver) {
    throw new GuardError(`The latest snapshot (${latest.id}) came from ${latest.host}, not ${host}. ` +
      'Only one server should upload snapshots. If this server is now the primary, run the snapshot once with --take-over.');
  }
  if (fenced && Number.isInteger(latest?.epoch) && latest.epoch > epoch) {
    throw new GuardError(`The latest snapshot (${latest.id}) is from a newer lease (epoch ${latest.epoch}, this server's is ${epoch}).`);
  }
  if (expectLatest && latest?.id !== expectLatest) {
    throw new GuardError(`The latest snapshot changed from ${expectLatest} to ${latest?.id ?? 'none'} after it was restored here.`);
  }

  // Each run gets its own folder, so a manual snapshot during a scheduled one cannot mix their files.
  fs.mkdirSync(workDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(workDir, 'snapshot-'));
  try {
    const files = [];
    for (const name of names) {
      const out = path.join(tmp, name);
      const db = openDatabase(path.join(dataDir, name));
      try {
        db.prepare('VACUUM INTO ?').run(out);
      } finally {
        db.close();
      }
      checkDatabase(out, 'quick_check');
      const bytes = fs.readFileSync(out);
      files.push({ name, bytes, size: bytes.length, sha256: sha256(bytes) });
    }

    const same = latest && latest.files.length === files.length &&
      files.every((f) => latest.files.some((l) => l.name === f.name && l.sha256 === f.sha256));
    if (same && !force && latest.host === host) {
      log(`Unchanged since snapshot ${latest.id}; nothing uploaded.`);
      return { status: 'unchanged', id: latest.id };
    }

    const id = snapshotId(now());
    let uploaded = 0;
    for (const f of files) {
      // Compress the exact bytes that were hashed.
      const gz = await gzip(f.bytes, { level: 6 });
      await store.put(`snapshots/${id}/${f.name}.gz`, gz, 'application/gzip');
      f.gzipSize = gz.length;
      uploaded += gz.length;
    }
    if (confirm) await confirm();
    const manifest = Buffer.from(JSON.stringify({
      format: 1,
      id,
      host,
      ...(epoch === undefined ? {} : { epoch }),
      createdAt: now().toISOString(),
      files: files.map(({ name, size, gzipSize, sha256: hash }) => ({ name, blob: `snapshots/${id}/${name}.gz`, size, gzipSize, sha256: hash })),
    }, null, 2));
    await store.put(`snapshots/${id}/manifest.json`, manifest, 'application/json');
    try {
      await store.put('latest.json', manifest, 'application/json',
        fenced ? (got ? { ifMatch: got.etag } : { ifNoneMatch: '*' }) : undefined);
    } catch (err) {
      if (!(err instanceof ConflictError)) throw err;
      // A retried write can report a conflict with itself; only give up if someone else's snapshot is there.
      if ((await readLatest(store))?.id !== id) {
        await store.delete(`snapshots/${id}/manifest.json`).catch(() => {});
        throw new GuardError('Another snapshot was published while this one was uploading, so this one was not published.');
      }
    }
    log(`Uploaded snapshot ${id} (${files.map((f) => `${f.name} ${f.size} bytes`).join(', ')}; ${uploaded} bytes compressed).`);

    const pruned = await pruneSnapshots({ store, keep: id, keepDays, keepCount, now });
    if (pruned.length) log(`Deleted ${pruned.length} old snapshot(s): ${pruned.join(', ')}.`);
    return { status: 'uploaded', id, bytes: uploaded, pruned };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Snapshot ids in storage, newest first, with whether each has a manifest (is complete). */
export async function listSnapshots(store) {
  const byId = new Map();
  for (const name of await store.list('snapshots/')) {
    const [, id, file] = name.split('/');
    if (!SNAPSHOT_ID.test(id ?? '')) continue;
    const entry = byId.get(id) ?? { id, blobs: [], complete: false };
    entry.blobs.push(name);
    if (file === 'manifest.json') entry.complete = true;
    byId.set(id, entry);
  }
  return [...byId.values()].sort((a, b) => b.id.localeCompare(a.id));
}

/** Deletes snapshots older than keepDays, but always keeps the newest keepCount complete ones and `keep`. */
export async function pruneSnapshots({ store, keep, keepDays, keepCount, now = () => new Date() }) {
  const cutoff = now().getTime() - keepDays * 24 * 60 * 60 * 1000;
  const snapshots = await listSnapshots(store);
  const newest = new Set(snapshots.filter((s) => s.complete).slice(0, keepCount).map((s) => s.id));
  const deleted = [];
  for (const s of snapshots) {
    if (s.id === keep || newest.has(s.id) || !(idTime(s.id) < cutoff)) continue;
    // Manifest first, so a partly deleted snapshot is never mistaken for a complete one.
    const blobs = [...s.blobs].sort((a, b) => b.endsWith('/manifest.json') - a.endsWith('/manifest.json'));
    for (const blob of blobs) await store.delete(blob);
    deleted.push(s.id);
  }
  return deleted;
}

/**
 * Download a snapshot (the latest, or `id`), verify it, and swap it into dataDir.
 * The current databases are moved to <workDir>/pre-restore-<time>, never deleted.
 */
export async function restoreSnapshot({ store, dataDir, workDir, id, dryRun = false, isServiceRunning = async () => false, log = () => {}, now = () => new Date() }) {
  if (id && !SNAPSHOT_ID.test(id)) throw new Error(`Not a snapshot id: ${id}`);
  const buf = await store.get(id ? `snapshots/${id}/manifest.json` : 'latest.json');
  if (!buf) throw Object.assign(new Error(id ? `Snapshot ${id} was not found (or is incomplete).` : 'No snapshot has been uploaded yet.'), { code: 'NO_SNAPSHOT' });
  const manifest = parseManifest(buf);
  log(`Restoring snapshot ${manifest.id} from ${manifest.host}, taken ${manifest.createdAt}.`);

  const staging = path.join(workDir, `restore-${manifest.id}`);
  freshDir(staging);
  try {
    for (const f of manifest.files) {
      const gz = await store.get(f.blob);
      if (!gz) throw new Error(`${f.blob} is missing from storage.`);
      const bytes = await gunzip(gz);
      if (bytes.length !== f.size || sha256(bytes) !== f.sha256) throw new Error(`${f.name} does not match the manifest checksum.`);
      fs.writeFileSync(path.join(staging, f.name), bytes);
      checkDatabase(path.join(staging, f.name), 'integrity_check');
      log(`Verified ${f.name} (${bytes.length} bytes).`);
    }
    if (dryRun) {
      log('Dry run: the snapshot is valid; the data folder was not changed.');
      return { status: 'verified', id: manifest.id };
    }
    if (await isServiceRunning()) {
      throw new GuardError('Agents-Chat is running. Stop it before restoring, so it does not overwrite the restored data.');
    }

    fs.mkdirSync(dataDir, { recursive: true });
    const aside = path.join(workDir, `pre-restore-${snapshotId(now())}`);
    fs.mkdirSync(aside, { recursive: true });
    const moved = [];
    const placed = [];
    try {
      // On Windows a database the app still has open cannot be moved, which stops the restore here.
      for (const f of manifest.files) {
        for (const suffix of SIDECARS) {
          const name = f.name + suffix;
          if (!fs.existsSync(path.join(dataDir, name))) continue;
          moveFile(path.join(dataDir, name), path.join(aside, name));
          moved.push(name);
        }
      }
      for (const f of manifest.files) {
        moveFile(path.join(staging, f.name), path.join(dataDir, f.name));
        placed.push(f.name);
      }
    } catch (err) {
      const stuck = [];
      for (const name of placed) {
        try { fs.rmSync(path.join(dataDir, name), { force: true }); } catch { stuck.push(name); }
      }
      for (const name of moved.reverse()) {
        try { moveFile(path.join(aside, name), path.join(dataDir, name)); } catch { stuck.push(name); }
      }
      const state = stuck.length
        ? `Some files could not be put back (${stuck.join(', ')}); the originals are in ${aside}.`
        : 'The previous files were put back.';
      if (!stuck.length) try { fs.rmdirSync(aside); } catch { /* not empty; keep it */ }
      throw new Error(`Could not swap in the restored databases (${err.code ?? err.message}). ${state} Is the app still running?`);
    }
    log(`Restored snapshot ${manifest.id} into ${dataDir}. The previous databases are in ${aside}.`);
    return { status: 'restored', id: manifest.id, aside };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
