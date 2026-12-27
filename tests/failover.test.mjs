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
import { createBlobStore } from '../scripts/failover/blob.mjs';
import { ConfigError, loadConfig, parseEnvFile, resolvePaths } from '../scripts/failover/config.mjs';
import { GuardError, listSnapshots, pruneSnapshots, restoreSnapshot, takeSnapshot } from '../scripts/failover/snapshots.mjs';

// A small stand-in for Azure Blob Storage: PUT/GET/DELETE blobs and a paged List Blobs.
function fakeBlobService({ pageSize = 1000 } = {}) {
  const blobs = new Map();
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
      blobs.set(name, body);
      res.writeHead(201).end();
    } else if (req.method === 'GET') {
      if (!blobs.has(name)) { res.writeHead(404).end('<Error><Code>BlobNotFound</Code></Error>'); return; }
      res.writeHead(200).end(blobs.get(name));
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
      subscription: '7f31cba8-b597-4129-b158-8f21a7395bd0', snapshotMinutes: 15, keepDays: 7, keepCount: 20,
    });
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

