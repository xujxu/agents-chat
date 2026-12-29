import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { ConflictError, createBlobStore } from '../scripts/failover/blob.mjs';
import { ConfigError, loadConfig, parseEnvFile, resolvePaths } from '../scripts/failover/config.mjs';
import { claimLease, createAgent, readLease, writeLease } from '../scripts/failover/lease.mjs';
import { planDisable, planEnable, readHosts, recordHost, setEnvValue, setRoleInEnvFile, waitSettled } from '../scripts/failover/rollout.mjs';
import { GuardError, listSnapshots, pruneSnapshots, restoreSnapshot, snapshotId, takeSnapshot } from '../scripts/failover/snapshots.mjs';

// A small stand-in for Azure Blob Storage: PUT/GET/DELETE blobs (with ETags and conditional PUT) and a paged List Blobs.
function fakeBlobService({ pageSize = 1000 } = {}) {
  const blobs = new Map();
  const etags = new Map();
  let version = 0;
  const state = { blobs, failNext: 0, requests: [] };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://x');
    state.requests.push({ method: req.method, url: req.url, headers: req.headers });
    if (req.headers.authorization !== 'Bearer test-token' || !req.headers['x-ms-version']) {
      res.writeHead(401).end('<Error><Code>NoAuthenticationInformation</Code></Error>');
      return;
    }
    if (state.failNext > 0) {
      state.failNext--;
      res.writeHead(503).end('<Error><Code>ServerBusy</Code></Error>');
      return;
    }
    const [, container, ...rest] = url.pathname.split('/');
    if (container !== 'snaps') { res.writeHead(404).end(); return; }
    const name = rest.map(decodeURIComponent).join('/');
    if (req.method === 'GET' && url.searchParams.get('comp') === 'list') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const all = [...blobs.keys()].filter((n) => n.startsWith(prefix)).sort();
      const start = url.searchParams.get('marker') ? all.indexOf(url.searchParams.get('marker')) : 0;
      const page = all.slice(start, start + pageSize);
      const next = all[start + pageSize] ?? '';
      const xml = `<?xml version="1.0"?><EnumerationResults><Blobs>${page.map((n) => `<Blob><Name>${n.replace(/&/g, '&amp;')}</Name></Blob>`).join('')}</Blobs><NextMarker>${next}</NextMarker></EnumerationResults>`;
      res.writeHead(200, { 'Content-Type': 'application/xml' }).end(xml);
    } else if (req.method === 'PUT') {
      if (req.headers['x-ms-blob-type'] !== 'BlockBlob') { res.writeHead(400).end(); return; }
      if (req.headers['content-md5'] !== crypto.createHash('md5').update(body).digest('base64')) {
        res.writeHead(400).end('<Error><Code>Md5Mismatch</Code></Error>');
        return;
      }
      if (req.headers['if-none-match'] === '*' && blobs.has(name)) {
        res.writeHead(409).end('<Error><Code>BlobAlreadyExists</Code></Error>');
        return;
      }
      if (req.headers['if-match'] && (!blobs.has(name) || req.headers['if-match'] !== etags.get(name))) {
        res.writeHead(412).end('<Error><Code>ConditionNotMet</Code></Error>');
        return;
      }
      blobs.set(name, body);
      etags.set(name, `"0x${++version}"`);
      res.writeHead(201, { ETag: etags.get(name) }).end();
    } else if (req.method === 'GET') {
      if (!blobs.has(name)) { res.writeHead(404).end('<Error><Code>BlobNotFound</Code></Error>'); return; }
      if (!etags.has(name)) etags.set(name, `"0x${++version}"`);
      res.writeHead(200, { ETag: etags.get(name) }).end(blobs.get(name));
    } else if (req.method === 'DELETE') {
      const existed = blobs.delete(name);
      res.writeHead(existed ? 202 : 404).end();
    } else {
      res.writeHead(405).end();
    }
  });
  return { server, state };
}

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let service;
let endpoint;
let tmp;
const store = () => createBlobStore({ container: 'snaps', endpoint, getToken: async () => 'test-token', retryDelayMs: 1 });

function makeDb(file, rows, { wal = true } = {}) {
  const db = new Database(file);
  if (wal) db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v TEXT)');
  const ins = db.prepare('INSERT INTO t (v) VALUES (?)');
  for (const v of rows) ins.run(v);
  return db;
}

const rows = (file) => {
  const db = new Database(file, { readonly: true });
  try { return db.prepare('SELECT v FROM t ORDER BY id').all().map((r) => r.v); } finally { db.close(); }
};

before(async () => {
  service = fakeBlobService({ pageSize: 2 });
  await new Promise((r) => service.server.listen(0, '127.0.0.1', r));
  endpoint = `http://127.0.0.1:${service.server.address().port}`;
});
after(() => service.server.close());
beforeEach(() => {
  service.state.blobs.clear();
  service.state.failNext = 0;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'failover-test-'));
});

describe('failover config', () => {
  test('is off by default and needs no storage settings when only the role is read', () => {
    assert.equal(loadConfig({}, { requireStorage: false }).role, 'off');
    assert.throws(() => loadConfig({}), /FAILOVER_STORAGE_ACCOUNT/);
  });

  test('parses .env.local like start.ps1 and applies defaults', () => {
    const env = parseEnvFile('# c\nFAILOVER_ROLE = Backup\nFAILOVER_STORAGE_ACCOUNT="xujxstgagent"\nbroken line\nFAILOVER_SUBSCRIPTION=\'7f31cba8-b597-4129-b158-8f21a7395bd0\'\r\n');
    const cfg = loadConfig(env);
    assert.deepEqual(cfg, {
      role: 'backup', account: 'xujxstgagent', container: 'agents-chat-snapshots',
      subscription: '7f31cba8-b597-4129-b158-8f21a7395bd0', publicUrl: '', snapshotMinutes: 15, takeoverMinutes: 10, keepDays: 7, keepCount: 20,
    });
  });

  test('automatic failover reads the takeover time and checks the public URL from DEV_TUNNEL_URL', () => {
    const base = { FAILOVER_ROLE: 'auto', FAILOVER_STORAGE_ACCOUNT: 'acct1' };
    const cfg = loadConfig({ ...base, FAILOVER_TAKEOVER_MINUTES: '4', DEV_TUNNEL_URL: 'https://x-3000.inc1.devtunnels.ms/' });
    assert.equal(cfg.role, 'auto');
    assert.equal(cfg.takeoverMinutes, 4);
    assert.equal(cfg.publicUrl, 'https://x-3000.inc1.devtunnels.ms');
    assert.throws(() => loadConfig({ ...base, DEV_TUNNEL_URL: 'not a url' }), /DEV_TUNNEL_URL/);
    assert.throws(() => loadConfig(base), /DEV_TUNNEL_URL/);
    assert.equal(loadConfig({ FAILOVER_ROLE: 'backup', FAILOVER_STORAGE_ACCOUNT: 'acct1' }).publicUrl, '');
    assert.throws(() => loadConfig({ ...base, DEV_TUNNEL_URL: 'https://x.ms', FAILOVER_TAKEOVER_MINUTES: '1' }), /at least 3/);
  });

  test('rejects unknown roles and values that would reach a shell or a URL', () => {
    const base = { FAILOVER_STORAGE_ACCOUNT: 'acct1' };
    assert.throws(() => loadConfig({ ...base, FAILOVER_ROLE: 'primary' }), ConfigError);
    assert.throws(() => loadConfig({ ...base, FAILOVER_SUBSCRIPTION: 'ASAUXTeam & calc' }), /GUID/);
    assert.throws(() => loadConfig({ FAILOVER_STORAGE_ACCOUNT: 'acct/../x' }), /storage account/);
    assert.throws(() => loadConfig({ ...base, FAILOVER_CONTAINER: 'Bad_Name' }), /container/);
    assert.throws(() => loadConfig({ ...base, FAILOVER_SNAPSHOT_MINUTES: '1' }), /at least 5/);
  });

  test('finds shared/ data from a deployed release and the project folder in a checkout', () => {
    const root = path.join(tmp, 'deploy');
    fs.mkdirSync(path.join(root, 'shared'), { recursive: true });
    fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify({ service: { port: 3100 } }));
    for (const scriptsDir of [path.join(root, 'current', 'scripts'), path.join(root, 'releases', 'abc', 'scripts')]) {
      const p = resolvePaths({ scriptsDir });
      assert.equal(p.dataDir, path.join(root, 'shared', '.data'));
      assert.equal(p.envFile, path.join(root, 'shared', '.env.local'));
      assert.equal(p.workDir, path.join(root, 'failover'));
      assert.equal(p.port, 3100);
    }
    const checkout = path.join(tmp, 'checkout');
    const p = resolvePaths({ projectDir: undefined, scriptsDir: path.join(checkout, 'scripts') });
    assert.equal(p.dataDir, path.join(checkout, '.data'));
    assert.equal(p.workDir, path.join(checkout, '.failover'));
  });
});

describe('blob store', () => {
  test('uploads with a checksum, pages through listings, retries busy responses, and treats missing blobs as null', async () => {
    const s = store();
    for (const n of ['a/1', 'a/2', 'a/3', 'b/1', 'a/x&y']) await s.put(n, Buffer.from(n));
    assert.deepEqual(await s.list('a/'), ['a/1', 'a/2', 'a/3', 'a/x&y']);
    service.state.failNext = 2;
    assert.equal((await s.get('a/2')).toString(), 'a/2');
    assert.equal(await s.get('nope'), null);
    await s.delete('a/1');
    await s.delete('a/1');
    assert.deepEqual(await s.list('a/'), ['a/2', 'a/3', 'a/x&y']);
    service.state.failNext = 3;
    await assert.rejects(s.get('a/2'), /HTTP 503 ServerBusy/);
  });

  test('conditional writes return ETags and fail with ConflictError when the blob changed or exists', async () => {
    const s = store();
    const first = await s.put('lease.json', Buffer.from('1'), 'application/json', { ifNoneMatch: '*' });
    assert.ok(first);
    await assert.rejects(s.put('lease.json', Buffer.from('x'), 'application/json', { ifNoneMatch: '*' }), ConflictError);
    const got = await s.getWithEtag('lease.json');
    assert.deepEqual([got.data.toString(), got.etag], ['1', first]);
    const second = await s.put('lease.json', Buffer.from('2'), 'application/json', { ifMatch: first });
    assert.notEqual(second, first);
    await assert.rejects(s.put('lease.json', Buffer.from('3'), 'application/json', { ifMatch: first }), ConflictError);
    assert.equal((await s.get('lease.json')).toString(), '2');
    assert.equal(await s.getWithEtag('missing'), null);
  });

  test('reports authentication failures without retrying', async () => {
    const s = createBlobStore({ container: 'snaps', endpoint, getToken: async () => 'wrong', retryDelayMs: 1 });
    const before = service.state.requests.length;
    await assert.rejects(s.put('x', Buffer.from('x')), /HTTP 401 NoAuthenticationInformation/);
    assert.equal(service.state.requests.length - before, 1);
  });
});

describe('snapshots', () => {
  test('a snapshot taken while another process writes restores to a consistent database', async () => {
    const data = path.join(tmp, 'data');
    fs.mkdirSync(data);
    makeDb(path.join(data, 'chats.db'), ['seed']).close();
    makeDb(path.join(data, 'config.db'), ['cfg']).close();

    // Keep writing from another process, like the running app does.
    const writer = spawn(process.execPath, ['-e', `
      const Database = require('better-sqlite3');
      const db = new Database(${JSON.stringify(path.join(data, 'chats.db'))});
      db.pragma('journal_mode = WAL');
      const ins = db.prepare('INSERT INTO t (v) VALUES (?)');
      process.stdout.write('ready\\n');
      const end = Date.now() + 1500;
      let i = 0;
      while (Date.now() < end) db.transaction(() => { for (let k = 0; k < 50; k++) ins.run('row' + i++); })();
      db.close();
    `], { cwd: REPO, stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((r) => writer.stdout.once('data', r));
    await new Promise((r) => setTimeout(r, 300));

    const logs = [];
    const result = await takeSnapshot({ store: store(), dataDir: data, workDir: path.join(tmp, 'work'), host: 'A', log: (m) => logs.push(m) });
    await new Promise((r) => writer.once('exit', r));
    assert.equal(result.status, 'uploaded');
    assert.deepEqual([...service.state.blobs.keys()].sort(), [
      'latest.json', `snapshots/${result.id}/chats.db.gz`, `snapshots/${result.id}/config.db.gz`, `snapshots/${result.id}/manifest.json`,
    ]);
    assert.deepEqual(fs.readdirSync(path.join(tmp, 'work')), [], 'temporary copies are removed');

    const target = path.join(tmp, 'standby');
    const restored = await restoreSnapshot({ store: store(), dataDir: target, workDir: path.join(tmp, 'work-b') });
    assert.equal(restored.status, 'restored');
    const got = rows(path.join(target, 'chats.db'));
    assert.equal(got[0], 'seed');
    assert.equal(got.length % 50, 1, 'only whole write transactions are in the snapshot');
    assert.ok(got.length > 1 && got.length < rows(path.join(data, 'chats.db')).length);
    assert.deepEqual(rows(path.join(target, 'config.db')), ['cfg']);
  });

  test('skips unchanged data, uploads changes, and refuses to overwrite another server unless taking over', async () => {
    const data = path.join(tmp, 'data');
    fs.mkdirSync(data);
    const db = makeDb(path.join(data, 'chats.db'), ['one']);
    const opts = { store: store(), dataDir: data, workDir: path.join(tmp, 'work') };
    let t = Date.UTC(2026, 0, 1);
    const now = () => new Date(t += 1000);

    const first = await takeSnapshot({ ...opts, host: 'A', now });
    assert.equal((await takeSnapshot({ ...opts, host: 'A', now })).status, 'unchanged');
    assert.equal((await takeSnapshot({ ...opts, host: 'A', now, force: true })).status, 'uploaded');
    db.prepare('INSERT INTO t (v) VALUES (?)').run('two');
    const changed = await takeSnapshot({ ...opts, host: 'A', now });
    assert.equal(changed.status, 'uploaded');
    assert.notEqual(changed.id, first.id);
    assert.equal(JSON.parse(service.state.blobs.get('latest.json')).id, changed.id);

    const before = service.state.blobs.size;
    await assert.rejects(takeSnapshot({ ...opts, host: 'B', now }), (err) => err instanceof GuardError && /came from A/.test(err.message));
    assert.equal(service.state.blobs.size, before, 'nothing uploaded when refused');
    const taken = await takeSnapshot({ ...opts, host: 'B', now, takeOver: true });
    assert.equal(taken.status, 'uploaded', 'taking over uploads even when the data is the same');
    assert.equal(JSON.parse(service.state.blobs.get('latest.json')).host, 'B');
    db.close();
  });

  test('a manual snapshot during a scheduled upload does not break either one', async () => {
    const data = path.join(tmp, 'data');
    fs.mkdirSync(data);
    makeDb(path.join(data, 'chats.db'), ['one']).close();
    makeDb(path.join(data, 'config.db'), ['cfg']).close();
    const opts = { dataDir: data, workDir: path.join(tmp, 'work'), host: 'A', force: true };
    let t = Date.UTC(2026, 0, 1);
    const now = () => new Date(t += 1000);

    // Pause the first run at its first upload, and run the second one to completion meanwhile.
    let paused;
    const reachedUpload = new Promise((r) => { paused = r; });
    let release;
    const gate = new Promise((r) => { release = r; });
    const slow = { ...store(), put: async (...args) => { paused(); await gate; return store().put(...args); } };
    const first = takeSnapshot({ ...opts, store: slow, now });
    await reachedUpload;
    const second = await takeSnapshot({ ...opts, store: store(), now });
    release();
    const results = [await first, second];

    assert.deepEqual(results.map((r) => r.status), ['uploaded', 'uploaded']);
    for (const r of results) {
      const target = path.join(tmp, `r-${r.id}`);
      await restoreSnapshot({ store: store(), dataDir: target, workDir: path.join(tmp, 'wr'), id: r.id });
      assert.deepEqual(rows(path.join(target, 'chats.db')), ['one']);
    }
    assert.deepEqual(fs.readdirSync(path.join(tmp, 'work')), []);
  });

  test('restore verifies first, keeps the old files, and leaves data alone on any failure', async () => {
    const source = path.join(tmp, 'source');
    fs.mkdirSync(source);
    makeDb(path.join(source, 'chats.db'), ['from-a']).close();
    const { id } = await takeSnapshot({ store: store(), dataDir: source, workDir: path.join(tmp, 'wa'), host: 'A' });

    const data = path.join(tmp, 'data');
    const work = path.join(tmp, 'work');
    fs.mkdirSync(data);
    const local = makeDb(path.join(data, 'chats.db'), ['local']);
    local.pragma('wal_checkpoint(TRUNCATE)');
    local.close();
    fs.writeFileSync(path.join(data, 'chats.db-wal'), '');
    makeDb(path.join(data, 'other.db'), ['untouched']).close();
    const opts = { store: store(), dataDir: data, workDir: work };

    assert.equal((await restoreSnapshot({ ...opts, dryRun: true })).status, 'verified');
    assert.deepEqual(rows(path.join(data, 'chats.db')), ['local']);

    await assert.rejects(restoreSnapshot({ ...opts, isServiceRunning: async () => true }), GuardError);
    assert.deepEqual(rows(path.join(data, 'chats.db')), ['local']);

    const blob = `snapshots/${id}/chats.db.gz`;
    const good = service.state.blobs.get(blob);
    service.state.blobs.set(blob, (await import('node:zlib')).gzipSync(Buffer.from('not a database')));
    await assert.rejects(restoreSnapshot(opts), /checksum/);
    assert.deepEqual(rows(path.join(data, 'chats.db')), ['local']);
    service.state.blobs.set(blob, good);
    assert.deepEqual(fs.readdirSync(work).filter((n) => n.startsWith('restore-')), [], 'staging is cleaned up');

    const done = await restoreSnapshot({ ...opts, id });
    assert.deepEqual(rows(path.join(data, 'chats.db')), ['from-a']);
    assert.ok(!fs.existsSync(path.join(data, 'chats.db-wal')), 'a stale WAL is not replayed over the restored file');
    assert.deepEqual(rows(path.join(done.aside, 'chats.db')), ['local']);
    assert.ok(fs.existsSync(path.join(done.aside, 'chats.db-wal')));
    assert.deepEqual(rows(path.join(data, 'other.db')), ['untouched']);
  });

  test('rejects manifests whose names would escape the data folder', async () => {
    const id = '20260101T000000000Z';
    const manifest = { format: 1, id, host: 'A', files: [{ name: '../evil.db', blob: `snapshots/${id}/../evil.db.gz`, size: 1, sha256: 'a'.repeat(64) }] };
    service.state.blobs.set('latest.json', Buffer.from(JSON.stringify(manifest)));
    await assert.rejects(restoreSnapshot({ store: store(), dataDir: path.join(tmp, 'd'), workDir: path.join(tmp, 'w') }), /invalid entry/);
    assert.ok(!fs.existsSync(path.join(tmp, 'evil.db')));
    await assert.rejects(restoreSnapshot({ store: store(), dataDir: path.join(tmp, 'd'), workDir: path.join(tmp, 'w'), id: '../x' }), /Not a snapshot id/);
  });

  test('pruning deletes old snapshots but always keeps the newest ones and the current one', async () => {
    const s = store();
    const ids = ['20260101T000000000Z', '20260102T000000000Z', '20260103T000000000Z', '20260110T000000000Z'];
    for (const id of ids) {
      await s.put(`snapshots/${id}/chats.db.gz`, Buffer.from('x'));
      await s.put(`snapshots/${id}/manifest.json`, Buffer.from('{}'));
    }
    await s.put('snapshots/20251231T000000000Z/chats.db.gz', Buffer.from('partial'));
    const now = () => new Date(Date.UTC(2026, 0, 20));
    const deleted = await pruneSnapshots({ store: s, keep: ids[0], keepDays: 7, keepCount: 2, now });
    assert.deepEqual(deleted.sort(), ['20251231T000000000Z', '20260102T000000000Z']);
    assert.deepEqual((await listSnapshots(s)).map((x) => x.id), ['20260110T000000000Z', '20260103T000000000Z', '20260101T000000000Z']);
  });
});


describe('snapshots for automatic failover', () => {
  test('record the lease epoch, and publish nothing when the confirm check fails', async () => {
    const data = path.join(tmp, 'data');
    fs.mkdirSync(data);
    makeDb(path.join(data, 'chats.db'), ['one']).close();
    const opts = { store: store(), dataDir: data, workDir: path.join(tmp, 'work'), host: 'A', takeOver: true };
    const ok = await takeSnapshot({ ...opts, epoch: 3, confirm: async () => {} });
    assert.equal(JSON.parse(service.state.blobs.get('latest.json')).epoch, 3);
    await assert.rejects(
      takeSnapshot({ ...opts, force: true, epoch: 3, confirm: async () => { throw new GuardError('lost the lease'); } }),
      /lost the lease/);
    assert.equal(JSON.parse(service.state.blobs.get('latest.json')).id, ok.id, 'latest.json still points at the earlier snapshot');
    assert.equal((await listSnapshots(store())).filter((s) => s.complete).length, 1, 'no manifest for the refused snapshot');
  });

  test('an old holder cannot replace a newer holder\'s latest.json, even after its own check passed', async () => {
    const dataA = path.join(tmp, 'a');
    const dataB = path.join(tmp, 'b');
    fs.mkdirSync(dataA);
    fs.mkdirSync(dataB);
    makeDb(path.join(dataA, 'chats.db'), ['from A']).close();
    makeDb(path.join(dataB, 'chats.db'), ['from B']).close();
    const work = path.join(tmp, 'work');
    const a = { store: store(), dataDir: dataA, workDir: work, host: 'A', takeOver: true };
    const b = { store: store(), dataDir: dataB, workDir: work, host: 'B', takeOver: true, now: () => new Date(Date.now() + 60_000) };
    await takeSnapshot({ ...a, epoch: 1, confirm: async () => {} });

    // A passes its lease check, then B takes over and publishes before A's latest.json write lands.
    let fromB;
    await assert.rejects(takeSnapshot({ ...a, force: true, epoch: 1, confirm: async () => {
      fromB = await takeSnapshot({ ...b, epoch: 2, confirm: async () => {} });
    } }), /Another snapshot was published/);
    const latest = JSON.parse(service.state.blobs.get('latest.json'));
    assert.deepEqual([latest.id, latest.host, latest.epoch], [fromB.id, 'B', 2]);
    assert.equal((await listSnapshots(store())).filter((s) => s.complete).length, 2, 'A\'s refused snapshot left no manifest');

    await assert.rejects(takeSnapshot({ ...a, force: true, epoch: 1, confirm: async () => {} }), /newer lease \(epoch 2/);
    await assert.rejects(takeSnapshot({ ...b, force: true, epoch: 2, expectLatest: 'other' }), /latest snapshot changed/);
  });

  test('a latest.json write whose retry reports a conflict with itself still counts as published', async () => {
    const data = path.join(tmp, 'data');
    fs.mkdirSync(data);
    makeDb(path.join(data, 'chats.db'), ['one']).close();
    const real = store();
    let once = true;
    const flaky = { ...real, put: async (name, ...rest) => {
      const etag = await real.put(name, ...rest);
      if (name === 'latest.json' && once) {
        once = false;
        throw new ConflictError('HTTP 412 on the retry of a write that succeeded');
      }
      return etag;
    } };
    const r = await takeSnapshot({ store: flaky, dataDir: data, workDir: path.join(tmp, 'work'), host: 'A', takeOver: true, epoch: 1, confirm: async () => {} });
    assert.equal(r.status, 'uploaded');
    assert.equal(JSON.parse(service.state.blobs.get('latest.json')).id, r.id);
    assert.ok((await listSnapshots(real)).find((s) => s.id === r.id).complete, 'its manifest is kept');
  });
});

// An in-memory blob store with the same conditional-write rules as Azure, so the agent tests run fast.
function memoryStore() {
  const blobs = new Map();
  let version = 0;
  const s = { blobs, down: false };
  const up = () => { if (s.down) throw new Error('getaddrinfo ENOTFOUND'); };
  s.getWithEtag = async (name) => { up(); const b = blobs.get(name); return b ? { data: b.data, etag: b.etag } : null; };
  s.get = async (name) => (await s.getWithEtag(name))?.data ?? null;
  s.put = async (name, data, type, { ifMatch, ifNoneMatch } = {}) => {
    up();
    const cur = blobs.get(name);
    if (ifNoneMatch === '*' && cur) throw new ConflictError('exists');
    if (ifMatch && cur?.etag !== ifMatch) throw new ConflictError('changed');
    const etag = '"' + ++version + '"';
    blobs.set(name, { data: Buffer.from(data), etag });
    return etag;
  };
  s.list = async (prefix) => { up(); return [...blobs.keys()].filter((n) => n.startsWith(prefix)).sort(); };
  s.delete = async (name) => { up(); blobs.delete(name); };
  return s;
}

const MIN = 60_000;

// Two (or more) servers sharing one store and one fake clock. Each server's "watchdog" runs the app exactly
// when its agent says serve; checkPublic is healthy when any running app is healthy.
function cluster() {
  const c = { store: memoryStore(), t: 0, hosts: {}, publicOverride: null };
  c.latest = () => JSON.parse(c.store.blobs.get('latest.json')?.data ?? 'null');
  c.lease = () => JSON.parse(c.store.blobs.get('lease.json').data);
  c.add = (host, opts = {}) => {
    const h = { host, dead: false, healthy: true, running: false, activeReplies: 0, restores: [], snapshots: [], logs: [] };
    const watchdog = () => {
      const d = h.agent?.state().decision;
      if (h.dead || d === 'standby') h.running = false;
      else if (d === 'serve') h.running = true;
    };
    h.agent = createAgent({
      store: c.store, host, takeoverMs: 10 * MIN, snapshotMs: 15 * MIN, tickMs: 30_000, pollMs: 1000,
      mono: () => c.t, now: () => new Date(Date.UTC(2026, 0, 1) + c.t), sleep: async (ms) => { c.t += ms; },
      checkLocal: async () => {
        watchdog();
        return { listening: h.running, ok: h.running && h.healthy, activeReplies: h.running ? h.activeReplies : undefined };
      },
      checkPublic: async () => c.publicOverride ?? Object.values(c.hosts).some((x) => x.running && x.healthy && !x.dead),
      restore: async ({ id }) => {
        watchdog();
        if (h.running) throw new GuardError('Agents-Chat is running.');
        h.restores.push(id);
      },
      snapshot: async ({ epoch, confirm, expectLatest }) => {
        // The same publication rules as takeSnapshot: no newer epoch, and latest.json replaced by ETag.
        const st = opts.store ?? c.store;
        const got = await st.getWithEtag('latest.json');
        const latest = got ? JSON.parse(got.data) : null;
        if (latest?.epoch > epoch) throw new GuardError('newer lease');
        if (expectLatest && latest?.id !== expectLatest) throw new GuardError('The latest snapshot changed after it was restored here.');
        const id = snapshotId(new Date(Date.UTC(2026, 0, 1) + c.t + h.snapshots.length));
        await confirm();
        const manifest = { format: 1, id, host, epoch, createdAt: new Date().toISOString(),
          files: [{ name: 'chats.db', blob: 'snapshots/' + id + '/chats.db.gz', size: 1, sha256: '0'.repeat(64) }] };
        await st.put('latest.json', Buffer.from(JSON.stringify(manifest)), 'application/json', got ? { ifMatch: got.etag } : { ifNoneMatch: '*' });
        h.snapshots.push(id);
      },
      log: (m) => h.logs.push(m),
      ...opts,
    });
    h.tick = async () => {
      if (h.dead) return;
      await h.agent.tick();
      await h.agent.idle();
      watchdog();
    };
    h.decision = () => h.agent.state().decision;
    c.hosts[host] = h;
    return h;
  };
  // Advance the clock in 30-second ticks, ticking every live server.
  c.run = async (ms) => {
    for (const end = c.t + ms; c.t < end;) {
      c.t += 30_000;
      for (const h of Object.values(c.hosts)) await h.tick();
    }
  };
  return c;
}

async function startPair(bOpts = {}) {
  const c = cluster();
  const a = c.add('A');
  const b = c.add('B', bOpts);
  await claimLease({ store: c.store, host: 'A' });
  await a.tick();
  await b.tick();
  return { c, a, b };
}

describe('automatic failover agent', () => {
  test('claim makes one server primary; the other stands by, and a second claim is refused', async () => {
    const { c, a, b } = await startPair();
    assert.equal(a.decision(), 'serve');
    assert.equal(b.decision(), 'standby');
    assert.deepEqual(a.restores, [], 'the first primary keeps its own data');
    assert.equal(c.latest().host, 'A', 'the primary uploads a snapshot');
    await assert.rejects(claimLease({ store: c.store, host: 'B' }), /A already holds the lease/);
    assert.equal((await claimLease({ store: c.store, host: 'A' })).status, 'held');

    await c.run(30 * MIN);
    assert.equal(b.decision(), 'standby', 'a renewed lease is never taken over');
    assert.equal(c.lease().holder, 'A');
  });

  test('the standby takes over only when the lease is stale and the public URL is down, restoring first', async () => {
    const { c, a, b } = await startPair();
    const snapshotOfA = c.latest().id;

    // A loses storage but keeps serving: the lease goes stale, yet the public URL is healthy.
    c.store.down = true;
    await a.tick();
    c.store.down = false;
    a.tick = async () => {};
    await c.run(20 * MIN);
    assert.equal(b.decision(), 'standby');
    assert.match(b.agent.state().message, /public URL is healthy/);

    // A's server dies.
    a.dead = true;
    a.running = false;
    await c.run(60_000);
    assert.equal(b.decision(), 'standby', 'one failed check is not enough');
    await c.run(60_000);
    assert.equal(b.decision(), 'serve');
    assert.deepEqual(b.restores, [snapshotOfA]);
    assert.equal(c.latest().host, 'B', 'B publishes the restored data before serving');
    assert.deepEqual([c.lease().holder, c.lease().epoch, c.lease().previousHolder], ['B', 2, 'A']);

    // A comes back and is fenced: it sees B's lease and stops.
    a.dead = false;
    a.running = true;
    a.tick = async () => { await a.agent.tick(); await a.agent.idle(); };
    await a.tick();
    assert.equal(a.decision(), 'standby');
    assert.ok(a.logs.some((m) => /B took the lease \(epoch 2\)/.test(m)));
  });

  test('handover drains, stops, uploads a final snapshot and releases; the standby restores it and serves', async () => {
    const { c, a, b } = await startPair();
    a.activeReplies = 1;
    const request = a.agent.handle({ id: 'r1', action: 'handover', drainSeconds: 60 });
    const result = await request;
    assert.equal(result.ok, true, result.message);
    assert.ok(a.logs.some((m) => /1 running agent reply will be interrupted/.test(m)), 'gives up waiting after the drain time');
    assert.equal(a.decision(), 'standby');
    assert.equal(c.lease().released, true);
    const finalSnapshot = c.latest();
    assert.equal(finalSnapshot.host, 'A');

    await b.tick();
    assert.equal(b.decision(), 'serve');
    assert.deepEqual(b.restores, [finalSnapshot.id]);
    assert.deepEqual([c.lease().holder, c.lease().epoch, c.lease().released], ['B', 2, false]);
    await a.tick();
    assert.equal(a.decision(), 'standby');

    // And back again.
    assert.equal((await b.agent.handle({ id: 'r2', action: 'handover' })).ok, true);
    await a.tick();
    assert.equal(a.decision(), 'serve');
    assert.equal(a.restores.length, 1);
    assert.equal(c.lease().epoch, 3);
  });

  test('a released lease that nobody takes is taken back without a restore', async () => {
    const { c, a, b } = await startPair();
    b.dead = true;
    const result = await a.agent.handle({ id: 'r1', action: 'handover' });
    assert.equal(result.ok, true);
    assert.match(result.message, /if it doesn't within 2 minutes, this server serves again/);
    await c.run(90_000);
    assert.equal(a.decision(), 'standby');
    await c.run(60_000);
    assert.equal(a.decision(), 'serve', 'taken back after 2 minutes, well before the 10-minute takeover time');
    assert.deepEqual(a.restores, []);
    assert.deepEqual([c.lease().holder, c.lease().epoch, c.lease().previousHolder], ['A', 2, 'A']);
  });

  test('handover is refused on the standby, and a failed final snapshot keeps the primary serving', async () => {
    const { c, a, b } = await startPair();
    assert.match((await b.agent.handle({ id: 'r1', action: 'handover' })).message, /does not hold the lease/);
    const realPut = c.store.put;
    c.store.put = async (name, ...rest) => {
      if (name === 'latest.json') throw new Error('HTTP 500');
      return realPut(name, ...rest);
    };
    const result = await a.agent.handle({ id: 'r2', action: 'handover' });
    assert.equal(result.ok, false);
    assert.match(result.message, /final snapshot failed/);
    c.store.put = realPut;
    await a.tick();
    assert.equal(a.decision(), 'serve');
    assert.equal(c.lease().released, false);
  });

  test('takeover is refused while the primary answers the public URL, unless forced', async () => {
    const { c, a, b } = await startPair();
    const refused = await b.agent.handle({ id: 'r1', action: 'takeover' });
    assert.equal(refused.ok, false);
    assert.match(refused.message, /A holds the lease and the public URL is healthy/);
    assert.equal(c.lease().holder, 'A');

    const forced = await b.agent.handle({ id: 'r2', action: 'takeover', force: true });
    assert.equal(forced.ok, true, forced.message);
    assert.equal(b.decision(), 'serve');
    assert.equal(b.restores.length, 1);
    await a.tick();
    assert.equal(a.decision(), 'standby');
  });

  test('a primary whose app stays unhealthy stops renewing, so the standby takes over', async () => {
    const { c, a, b } = await startPair();
    a.healthy = false;
    await c.run(6 * MIN);
    assert.equal(c.lease().holder, 'A');
    assert.match(a.agent.state().message, /not renewing the lease/);
    await c.run(12 * MIN);
    assert.equal(b.decision(), 'serve');
    assert.equal(a.decision(), 'standby');
  });

  test('when storage is unreachable nothing changes, except that the last holder serves if everything is down', async () => {
    const { c, a, b } = await startPair();
    c.store.down = true;
    await c.run(60 * MIN);
    assert.equal(a.decision(), 'serve', 'the primary keeps serving');
    assert.equal(b.decision(), 'standby', 'the standby cannot take over without storage');

    // The primary restarts (say, a reboot) while storage is still down: it does not know it holds the lease.
    const persisted = { host: 'A', ...a.agent.state() };
    a.running = false;
    const a2 = c.add('A', { persisted });
    await c.run(19 * MIN);
    assert.equal(a2.decision(), 'unknown');
    await c.run(3 * MIN);
    assert.equal(a2.decision(), 'serve');
    assert.equal(b.decision(), 'standby');
  });

  test('a lost race for the lease is re-read, not retried blindly', async () => {
    const { c, b } = await startPair();
    const { lease, etag } = await readLease(c.store);
    await writeLease(c.store, { ...lease, seq: 99 }, etag);
    await assert.rejects(writeLease(c.store, { ...lease, holder: 'B' }, etag), ConflictError);
    c.store.blobs.set('lease.json', { data: Buffer.from('{"format":1}'), etag: '"x"' });
    await assert.rejects(readLease(c.store), /lease.json is not valid/);
    await b.tick();
    assert.equal(b.decision(), 'standby', 'an unreadable lease changes nothing');
  });

  test('claim keeps the claiming server\'s data even when another server uploaded the latest snapshot', async () => {
    const c = cluster();
    const b = c.add('B');
    const id = snapshotId(new Date(Date.UTC(2025, 0, 1)));
    const stale = { format: 1, id, host: 'B', createdAt: '2025-01-01T00:00:00.000Z',
      files: [{ name: 'chats.db', blob: `snapshots/${id}/chats.db.gz`, size: 1, sha256: '0'.repeat(64) }] };
    await c.store.put('latest.json', Buffer.from(JSON.stringify(stale)));
    const a = c.add('A');
    await claimLease({ store: c.store, host: 'A' });
    await a.tick();
    assert.equal(a.decision(), 'serve');
    assert.deepEqual(a.restores, [], 'a stale snapshot from B never overwrites the primary\'s data');
    assert.equal(c.latest().host, 'A', 'the primary publishes its own snapshot right away');
    await b.tick();
    assert.equal(b.decision(), 'standby');
  });

  test('with no lease, both servers wait for "claim" and run nothing', async () => {
    const c = cluster();
    const a = c.add('A');
    const b = c.add('B');
    c.publicOverride = false;
    await c.run(30 * MIN);
    assert.deepEqual([a.decision(), b.decision()], ['unknown', 'unknown']);
    assert.match(a.agent.state().message, /failover\.(ps1|sh) claim/);
    const refused = await b.agent.handle({ id: 'r1', action: 'takeover', force: true });
    assert.equal(refused.ok, false);
    assert.match(refused.message, /No server holds the lease yet/);
  });

  test('a restarted agent on the holder serves at once without restoring', async () => {
    const { c, a } = await startPair();
    await c.run(5 * MIN);
    const a2 = c.add('A', { persisted: { host: 'A', holder: 'A', decision: 'serve' } });
    assert.equal(a2.decision(), 'unknown', 'a persisted decision is not trusted before reading the lease');
    await a2.tick();
    assert.equal(a2.decision(), 'serve');
    assert.deepEqual([...a.restores, ...a2.restores], []);
  });

  test('a failed restore keeps the new holder stopped and unrenewed; it retries and serves once it works', async () => {
    let failures = 1;
    const { c, a, b } = await startPair({
      restore: async ({ id }) => {
        if (failures-- > 0) throw new Error('disk full');
        c.hosts.B.restores.push(id);
      },
    });
    const r = await b.agent.handle({ id: 'r1', action: 'takeover', force: true });
    assert.equal(r.ok, true, r.message);
    assert.equal(b.decision(), 'standby', 'not serving without the data');
    assert.match(b.agent.state().message, /Restore failed; retrying/);
    const seq = c.lease().seq;
    await b.tick();
    assert.equal(b.decision(), 'serve');
    assert.equal(b.restores.length, 1);
    assert.equal(c.latest().host, 'B');
    assert.ok(c.lease().seq > seq, 'renews once serving');
    await a.tick();
    assert.equal(a.decision(), 'standby');
  });

  test('a new holder whose restore keeps failing is replaced by the other server, which keeps its own data', async () => {
    const { c, a, b } = await startPair({ restore: async () => { throw new Error('disk full'); } });
    assert.equal((await b.agent.handle({ id: 'r1', action: 'takeover', force: true })).ok, true);
    await a.tick();
    assert.equal(a.decision(), 'standby', 'fenced by the forced takeover');
    await c.run(9 * MIN);
    assert.equal(c.lease().holder, 'B');
    await c.run(3 * MIN);
    assert.deepEqual([c.lease().holder, a.decision(), b.decision()], ['A', 'serve', 'standby']);
    assert.deepEqual(a.restores, [], 'A\'s snapshot is still the latest, so A keeps its data');
  });

  test('the first snapshot after a restore must succeed before the new holder serves', async () => {
    const { c, b } = await startPair();
    const realPut = c.store.put;
    let failures = 1;
    c.store.put = async (name, ...rest) => {
      if (name === 'latest.json' && failures-- > 0) throw new Error('HTTP 503');
      return realPut(name, ...rest);
    };
    assert.equal((await b.agent.handle({ id: 'r1', action: 'takeover', force: true })).ok, true);
    assert.equal(b.decision(), 'standby');
    assert.match(b.agent.state().message, /first snapshot failed/);
    await b.tick();
    assert.equal(b.decision(), 'serve');
    assert.equal(c.latest().host, 'B');
    assert.equal(b.restores.length, 2, 'restoring again is harmless and keeps the retry simple');
  });

  test('handover proceeds as soon as running replies finish, renewing the lease while it waits', async () => {
    const { c, a, b } = await startPair();
    const t0 = c.t;
    Object.defineProperty(a, 'activeReplies', { get: () => (c.t - t0 < 8 * MIN ? 2 : 0) });
    const seq = c.lease().seq;
    const result = await a.agent.handle({ id: 'r1', action: 'handover', drainSeconds: 3600 });
    assert.equal(result.ok, true, result.message);
    assert.ok(c.t - t0 < 9 * MIN, 'did not wait for the full drain time');
    assert.ok(!a.logs.some((m) => /will be interrupted/.test(m)));
    assert.ok(c.lease().seq >= seq + 15, 'renewed about every 30 seconds during the 8-minute drain');
    await b.tick();
    assert.equal(b.decision(), 'serve');
  });

  test('handover fails and the primary serves again when the app does not stop', async () => {
    const { c, a } = await startPair();
    Object.defineProperty(a, 'running', { get: () => true, set: () => {}, configurable: true });
    const result = await a.agent.handle({ id: 'r1', action: 'handover' });
    assert.equal(result.ok, false);
    assert.match(result.message, /did not stop within 120s/);
    assert.equal(c.lease().released, false);
    await a.tick();
    assert.equal(a.decision(), 'serve');
  });

  test('handover stops if the lease is taken during the drain, and releases nothing', async () => {
    const { c, a } = await startPair();
    const t0 = c.t;
    let taken = false;
    Object.defineProperty(a, 'activeReplies', {
      get: () => {
        if (!taken && c.t - t0 >= 10_000) {
          // A forced takeover by B lands while A waits for replies.
          taken = true;
          const lease = c.lease();
          c.store.blobs.set('lease.json', { data: Buffer.from(JSON.stringify({ ...lease, holder: 'B', epoch: lease.epoch + 1 })), etag: '"forced"' });
        }
        return 1;
      },
    });
    const result = await a.agent.handle({ id: 'r1', action: 'handover', drainSeconds: 600 });
    assert.equal(result.ok, false);
    assert.equal(c.lease().holder, 'B');
    assert.notEqual(c.lease().released, true);
    await a.tick();
    assert.equal(a.decision(), 'standby');
  });

  test('takeover on the holder is a no-op, and a released lease is taken back on request without a restore', async () => {
    const { c, a, b } = await startPair();
    const held = await a.agent.handle({ id: 'r1', action: 'takeover' });
    assert.equal(held.ok, true);
    assert.match(held.message, /already holds the lease/);
    b.dead = true;
    assert.equal((await a.agent.handle({ id: 'r2', action: 'handover' })).ok, true);
    const back = await a.agent.handle({ id: 'r3', action: 'takeover' });
    assert.equal(back.ok, true, back.message);
    assert.equal(a.decision(), 'serve');
    assert.deepEqual(a.restores, []);
    assert.deepEqual([c.lease().holder, c.lease().epoch, c.lease().released], ['A', 2, false]);
  });

  test('a short unhealthy spell on the primary is ridden out without a takeover', async () => {
    const { c, a, b } = await startPair();
    c.publicOverride = false;
    a.healthy = false;
    await c.run(4 * MIN);
    a.healthy = true;
    await c.run(30 * MIN);
    assert.deepEqual([c.lease().holder, a.decision(), b.decision()], ['A', 'serve', 'standby']);
  });

  test('the standby needs three public URL failures in a row; one success starts the count again', async () => {
    const { c, a, b } = await startPair();
    a.tick = async () => {};
    c.publicOverride = true;
    await c.run(11 * MIN);
    assert.equal(b.decision(), 'standby');
    for (const up of [false, false, true, false, false]) {
      c.publicOverride = up;
      await c.run(30_000);
      assert.equal(b.decision(), 'standby');
    }
    c.publicOverride = false;
    await c.run(30_000);
    assert.equal(b.decision(), 'serve');
  });

  test('a holder cut off from storage keeps serving while healthy, and steps down once the other server could have taken over', async () => {
    const c = cluster();
    const aStore = cutOff(c.store);
    const a = c.add('A', { store: aStore });
    const b = c.add('B');
    await claimLease({ store: c.store, host: 'A' });
    await a.tick();
    await b.tick();

    aStore.down = true;
    await c.run(30 * MIN);
    assert.equal(a.decision(), 'serve', 'healthy and the public URL answers, so nothing changes');
    assert.equal(b.decision(), 'standby');

    a.healthy = false;
    await c.run(15 * MIN);
    assert.equal(b.decision(), 'serve', 'B took over once A\'s app went down');
    assert.equal(a.decision(), 'serve');
    await c.run(2 * MIN);
    assert.equal(a.decision(), 'standby', 'A steps down after the grace time plus the takeover time');
    a.healthy = true;
    await c.run(30 * MIN);
    assert.equal(a.decision(), 'standby', 'B answers the public URL, so A does not fall back to serving');

    aStore.down = false;
    await c.run(60_000);
    assert.deepEqual([a.decision(), b.decision(), c.lease().holder], ['standby', 'serve', 'B']);
  });

  test('a restarted server cut off from storage does not serve while the other server answers the public URL', async () => {
    const { c, a, b } = await startPair();
    const saved = { host: 'A', ...a.agent.state() };
    a.dead = true;
    a.running = false;
    await c.run(12 * MIN);
    assert.equal(b.decision(), 'serve');

    const aStore = cutOff(c.store);
    aStore.down = true;
    const a2 = c.add('A', { store: aStore, persisted: saved });
    await c.run(60 * MIN);
    assert.equal(a2.decision(), 'unknown');
    assert.equal(b.decision(), 'serve');
  });

  test('state persisted by another server is ignored', async () => {
    const c = cluster();
    c.store.down = true;
    c.publicOverride = false;
    const a = c.add('A', { persisted: { host: 'B', holder: 'A', lastRequest: { id: 'old' } } });
    assert.equal(a.agent.state().lastRequest, null);
    await c.run(60 * MIN);
    assert.equal(a.decision(), 'unknown', 'never falls back to serving on another server\'s record');
  });

  test('an agent that loses a write race re-reads the lease and acts on the winner', async () => {
    const { c, a, b } = await startPair();
    const cStore = Object.create(c.store);
    const third = c.add('C', { store: cStore });
    assert.equal((await a.agent.handle({ id: 'r1', action: 'handover' })).ok, true);

    // B's write lands first; C's conditional write, based on the same read, conflicts.
    const realPut = c.store.put;
    cStore.put = async (name, data, type, cond) => {
      if (name === 'lease.json' && !third.raced) {
        third.raced = true;
        await b.agent.tick();
      }
      return realPut(name, data, type, cond);
    };
    await third.agent.tick();
    assert.ok(third.logs.some((m) => /Another server changed the lease first/.test(m)));
    assert.equal(third.decision(), 'standby');
    assert.equal(b.decision(), 'serve');
    assert.deepEqual([c.lease().holder, c.lease().epoch], ['B', 2]);

    // A holder whose renewal conflicts with a forced takeover re-reads and stands down in the same tick.
    let forced = false;
    const bStore = Object.create(c.store);
    const b2 = c.add('B', { store: bStore });
    bStore.put = async (name, data, type, cond) => {
      if (name === 'lease.json' && !forced) {
        forced = true;
        await third.agent.handle({ id: 'r2', action: 'takeover', force: true });
      }
      return realPut(name, data, type, cond);
    };
    await b2.agent.tick();
    assert.equal(b2.decision(), 'standby');
    assert.equal(c.lease().holder, 'C');
  });

  test('a holder whose restore never finished does not serve its stale data when storage goes down, even after a restart', async () => {
    const { c, a, b } = await startPair({ restore: async () => { throw new Error('disk full'); } });
    assert.equal((await b.agent.handle({ id: 'r1', action: 'takeover', force: true })).ok, true);
    await a.tick();
    assert.deepEqual([a.decision(), b.decision(), c.lease().holder], ['standby', 'standby', 'B']);

    c.store.down = true;
    c.publicOverride = false;
    await c.run(60 * MIN);
    assert.equal(b.decision(), 'standby', 'B never had current data for its epoch');
    const b2 = c.add('B', { persisted: { host: 'B', ...b.agent.state() } });
    await c.run(60 * MIN);
    assert.equal(b2.decision(), 'unknown');
    assert.equal(a.decision(), 'standby', 'A was fenced, so it does not serve either');
  });

  test('a holder that stepped down without storage serves again only after it reads the lease', async () => {
    const c = cluster();
    const aStore = cutOff(c.store);
    const a = c.add('A', { store: aStore });
    const b = c.add('B');
    await claimLease({ store: c.store, host: 'A' });
    await a.tick();
    await b.tick();
    b.dead = true;

    aStore.down = true;
    a.healthy = false;
    c.publicOverride = false;
    await c.run(17 * MIN);
    assert.equal(a.decision(), 'standby');
    a.healthy = true;
    await c.run(60 * MIN);
    assert.equal(a.decision(), 'standby', 'no offline fallback after stepping down: the other server may hold the lease');

    aStore.down = false;
    await c.run(30_000);
    assert.equal(a.decision(), 'serve', 'the lease is still A\'s, so A serves again');
    assert.deepEqual(a.restores, []);
  });

  test('a server that released the lease does not serve offline', async () => {
    const { c, a, b } = await startPair();
    b.dead = true;
    assert.equal((await a.agent.handle({ id: 'r1', action: 'handover' })).ok, true);
    c.store.down = true;
    c.publicOverride = false;
    await c.run(60 * MIN);
    assert.equal(a.decision(), 'standby', 'the other server may have taken the released lease');
    const a2 = c.add('A', { persisted: { host: 'A', ...a.agent.state() } });
    await c.run(60 * MIN);
    assert.equal(a2.decision(), 'unknown');
  });

  test('if the old holder publishes a snapshot while the new holder restores, the new holder restores again', async () => {
    let c;
    const { b, c: cl } = await startPair({
      restore: async ({ id }) => {
        if (!c.hosts.B.restores.length) {
          // The fenced old holder's last snapshot lands while B is restoring the previous one.
          const old = c.latest();
          const newer = snapshotId(new Date(Date.UTC(2026, 0, 2)));
          c.store.blobs.set('latest.json', { data: Buffer.from(JSON.stringify({ ...old, id: newer,
            files: [{ ...old.files[0], blob: `snapshots/${newer}/chats.db.gz` }] })), etag: '"late"' });
        }
        c.hosts.B.restores.push(id);
      },
    });
    c = cl;
    const first = c.latest().id;
    assert.equal((await b.agent.handle({ id: 'r1', action: 'takeover', force: true })).ok, true);
    assert.equal(b.decision(), 'standby');
    assert.match(b.agent.state().message, /latest snapshot changed after it was restored/);
    const newer = c.latest().id;
    await b.tick();
    assert.equal(b.decision(), 'serve');
    assert.deepEqual(b.restores, [first, newer]);
    assert.equal(c.latest().host, 'B');
  });
});

// A view of the shared store that can lose its connection on its own, like one server losing its network.
function cutOff(store) {
  const view = { down: false };
  for (const k of ['getWithEtag', 'get', 'put', 'list', 'delete']) {
    view[k] = async (...args) => {
      if (view.down) throw new Error('connect ETIMEDOUT');
      return store[k](...args);
    };
  }
  return view;
}

describe('enable-auto and disable-auto', () => {
  const ENV = { FAILOVER_STORAGE_ACCOUNT: 'acct', DEV_TUNNEL_URL: 'https://x.devtunnels.ms' };
  const yes = async () => true;
  const no = async () => false;

  test('setEnvValue replaces every active line for the key and keeps everything else', () => {
    const text = '# FAILOVER_ROLE=off\r\nA=1\r\nFAILOVER_ROLE=backup\r\n FAILOVER_ROLE = off \r\nB=2\r\n';
    assert.equal(setEnvValue(text, 'FAILOVER_ROLE', 'auto'), '# FAILOVER_ROLE=off\r\nA=1\r\nFAILOVER_ROLE=auto\r\nFAILOVER_ROLE=auto\r\nB=2\r\n');
    assert.equal(parseEnvFile(setEnvValue(text, 'FAILOVER_ROLE', 'auto')).FAILOVER_ROLE, 'auto');
    assert.equal(setEnvValue('A=1', 'FAILOVER_ROLE', 'auto'), 'A=1\nFAILOVER_ROLE=auto\n');
    assert.equal(setEnvValue('A=1\r\n', 'FAILOVER_ROLE', 'auto'), 'A=1\r\nFAILOVER_ROLE=auto\r\n');
    assert.equal(setEnvValue('', 'FAILOVER_ROLE', 'off'), 'FAILOVER_ROLE=off\n');
  });

  test('setRoleInEnvFile backs up the old file only when the role changes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'failover-env-'));
    try {
      const file = path.join(dir, '.env.local');
      fs.writeFileSync(file, 'SECRET=x\r\nFAILOVER_ROLE=backup\r\n');
      const first = setRoleInEnvFile(file, 'auto', { now: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)) });
      assert.equal(first.changed, true);
      assert.equal(path.basename(first.backup), '.env.local.bak-20260102-030405');
      assert.equal(fs.readFileSync(first.backup, 'utf8'), 'SECRET=x\r\nFAILOVER_ROLE=backup\r\n');
      assert.equal(fs.readFileSync(file, 'utf8'), 'SECRET=x\r\nFAILOVER_ROLE=auto\r\n');
      assert.deepEqual(setRoleInEnvFile(file, 'auto'), { changed: false, backup: null });
      assert.equal(fs.readdirSync(dir).length, 2);
      assert.throws(() => setRoleInEnvFile(path.join(dir, 'missing'), 'auto'), GuardError);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the first server becomes the primary, unless its app is down or another server has newer data', async () => {
    const store = memoryStore();
    assert.deepEqual(await planEnable({ store, host: 'A', env: ENV, localOk: yes, publicOk: no }), { as: 'primary', claim: true });
    await assert.rejects(planEnable({ store, host: 'A', env: ENV, localOk: no, publicOk: yes }), /app on this server is not healthy/);
    await assert.rejects(planEnable({ store, host: 'A', env: { FAILOVER_STORAGE_ACCOUNT: 'acct' }, localOk: yes, publicOk: yes }), ConfigError);

    const id = snapshotId(new Date(Date.UTC(2026, 0, 1)));
    await store.put('latest.json', Buffer.from(JSON.stringify({ format: 1, id, host: 'B', createdAt: '2026-01-01T00:00:00Z',
      files: [{ name: 'chats.db', blob: `snapshots/${id}/chats.db.gz`, size: 1, sha256: '0'.repeat(64) }] })), 'application/json');
    await assert.rejects(planEnable({ store, host: 'A', env: ENV, localOk: yes, publicOk: yes }), /came from B, so B may have newer data.*add (-Force|--force)/);
    assert.equal((await planEnable({ store, host: 'A', env: ENV, force: true, localOk: yes, publicOk: yes })).as, 'primary');

    // Once A holds the lease, re-running it there keeps A the primary (no claim), even with B's snapshot latest.
    await claimLease({ store, host: 'A' });
    assert.deepEqual(await planEnable({ store, host: 'A', env: ENV, localOk: yes, publicOk: yes }), { as: 'primary', claim: false });
  });

  test('the second server becomes the standby only while the holder serves and renews the lease', async () => {
    const c = cluster();
    const a = c.add('A');
    await claimLease({ store: c.store, host: 'A' });
    await a.tick();
    assert.equal(a.decision(), 'serve');
    // sleep() runs A's agent, so A renews the lease while B watches it.
    const opts = { store: c.store, host: 'B', env: ENV, localOk: no, publicOk: yes, pollMs: 5000, renewWaitMs: 90_000,
      mono: () => c.t, sleep: (ms) => c.run(ms) };
    assert.deepEqual(await planEnable(opts), { as: 'standby', holder: 'A' });

    await assert.rejects(planEnable({ ...opts, publicOk: no }), /public URL is not healthy/);

    // A on another role (or its task stopped): the lease is not renewed.
    a.dead = true;
    await assert.rejects(planEnable(opts), /did not renew it within 90 seconds.*enable-auto" on A first/);
    assert.deepEqual(await planEnable({ ...opts, quick: true }), { as: 'standby', holder: 'A' });

    // A handover in progress.
    await writeLease(c.store, { ...c.lease(), released: true }, c.store.blobs.get('lease.json').etag);
    await assert.rejects(planEnable(opts), /released the lease/);
    await assert.rejects(planEnable({ ...opts, host: 'A', localOk: yes }), /released the lease/);
  });

  test('the standby stops first: the holder refuses while another server still records auto', async () => {
    const store = memoryStore();
    assert.deepEqual(await planDisable({ store, host: 'A', role: 'backup' }), { as: 'none' });
    assert.deepEqual(await planDisable({ store, host: 'A', role: 'auto' }), { as: 'standby', holder: null });
    await claimLease({ store, host: 'A' });
    assert.deepEqual(await planDisable({ store, host: 'B', role: 'auto' }), { as: 'standby', holder: 'A' });

    await recordHost(store, 'A', 'auto');
    await recordHost(store, 'B', 'auto');
    await assert.rejects(planDisable({ store, host: 'A', role: 'auto' }), /B may still have automatic failover on.*disable-auto" there first/);
    assert.deepEqual(await planDisable({ store, host: 'A', role: 'auto', force: true }), { as: 'primary' });
    await recordHost(store, 'B', 'off');
    assert.deepEqual(await planDisable({ store, host: 'A', role: 'auto' }), { as: 'primary' });
    assert.deepEqual((await readHosts(store)).map((r) => `${r.host}=${r.role}`), ['A=auto', 'B=off']);

    // Set up by hand, before these commands: B has no record, but the lease shows it.
    const manual = memoryStore();
    await writeLease(manual, { holder: 'A', epoch: 2, previousHolder: 'B', seq: 0, renewedAt: new Date().toISOString(), released: false });
    await assert.rejects(planDisable({ store: manual, host: 'A', role: 'auto' }), /B may still have automatic failover on/);
    await recordHost(manual, 'B', 'off');
    assert.deepEqual(await planDisable({ store: manual, host: 'A', role: 'auto' }), { as: 'primary' });

    // A record that can't be read (a storage error or a damaged blob) fails closed; -Force overrides.
    const orig = manual.get;
    manual.get = async (name) => { if (name.endsWith('B.json')) throw new Error('HTTP 503'); return orig(name); };
    await assert.rejects(planDisable({ store: manual, host: 'A', role: 'auto' }), /Can't read the server records.*HTTP 503/);
    assert.deepEqual(await planDisable({ store: manual, host: 'A', role: 'auto', force: true }), { as: 'primary' });
    manual.get = orig;
    await manual.put('hosts/B.json', Buffer.from('{"format":1}'), 'application/json');
    await assert.rejects(planDisable({ store: manual, host: 'A', role: 'auto' }), /hosts\/B.json is not a valid server record/);

    // A standby set up by hand that never held the lease nor uploaded a snapshot leaves no trace: refused.
    const hidden = memoryStore();
    await claimLease({ store: hidden, host: 'A' });
    await recordHost(hidden, 'A', 'auto');
    await assert.rejects(planDisable({ store: hidden, host: 'A', role: 'auto' }), /No other server has recorded.*disable-auto" on the standby first/);
    assert.deepEqual(await planDisable({ store: hidden, host: 'A', role: 'auto', force: true }), { as: 'primary' });
  });

  test('waitSettled waits for the agent, the app and the public URL, and times out with the reason', async () => {
    let t = 0;
    const clock = { mono: () => t, sleep: async (ms) => { t += ms; }, pollMs: 1000, waitMs: 10_000 };
    const since = Date.parse('2026-01-01T00:00:00Z');
    const state = (decision, at = '2026-01-01T00:00:01Z') => ({ decision, updatedAt: at, message: `agent ${decision}` });

    // An old answer (from before the change) doesn't count; then the app and the public URL must be healthy.
    let n = 0;
    const msg = await waitSettled({ ...clock, want: 'primary', since,
      agentState: () => (n++ < 2 ? state('serve', '2025-12-31T23:59:00Z') : state('serve')),
      localHealth: async () => ({ listening: true, ok: n > 3 }), publicOk: async () => n > 5 });
    assert.equal(msg, 'agent serve');
    assert.ok(n > 5);

    await assert.rejects(waitSettled({ ...clock, want: 'standby', since, agentState: () => state('standby'),
      localHealth: async () => ({ listening: true, ok: true }), publicOk: yes }), /app here is still running/);
    assert.equal(await waitSettled({ ...clock, want: 'standby', since, agentState: () => state('standby'),
      localHealth: async () => ({ listening: false, ok: false }), publicOk: no }), 'agent standby');

    await assert.rejects(waitSettled({ ...clock, want: 'primary-off', since, agentState: () => state('serve'),
      localHealth: async () => ({ listening: true, ok: true }), publicOk: yes }), /agent is still running/);
    assert.match(await waitSettled({ ...clock, want: 'primary-off', since, agentState: () => null,
      localHealth: async () => ({ listening: true, ok: true }), publicOk: yes }), /app keeps running/);
  });
});