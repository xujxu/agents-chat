import { test } from 'node:test';
import assert from 'node:assert/strict';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { clearCompressionCache, COMPRESSION_THRESHOLD_BYTES, compressedJson, pickEncoding } from '../lib/httpCompression';

const bigBody = { ok: true, chat: { messages: Array.from({ length: 400 }, (_, i) => ({ id: `m${i}`, content: `message ${i} `.repeat(10) })) } };

function decode(res: Response, body: Buffer): unknown {
  const encoding = res.headers.get('content-encoding');
  const raw = encoding === 'br' ? brotliDecompressSync(body) : encoding === 'gzip' ? gunzipSync(body) : body;
  return JSON.parse(raw.toString('utf8'));
}

async function send(body: unknown, acceptEncoding: string | null) {
  const headers = new Headers();
  if (acceptEncoding !== null) headers.set('accept-encoding', acceptEncoding);
  const res = await compressedJson(new Request('http://localhost/api/chats?id=c1', { headers }), body);
  const bytes = Buffer.from(await res.arrayBuffer());
  return { res, bytes };
}

test('pickEncoding prefers brotli, falls back to gzip, and honours q=0', () => {
  assert.equal(pickEncoding('gzip, deflate, br, zstd'), 'br');
  assert.equal(pickEncoding('gzip, deflate'), 'gzip');
  assert.equal(pickEncoding('br;q=0, gzip'), 'gzip');
  assert.equal(pickEncoding('GZIP;Q=0.5'), 'gzip');
  assert.equal(pickEncoding('*'), 'br');
  assert.equal(pickEncoding('*;q=0, gzip'), 'gzip');
  assert.equal(pickEncoding('identity'), null);
  assert.equal(pickEncoding(''), null);
  assert.equal(pickEncoding(null), null);
});

test('large JSON bodies are brotli-compressed with matching headers', async () => {
  clearCompressionCache();
  const { res, bytes } = await send(bigBody, 'gzip, deflate, br');
  const plainLength = Buffer.byteLength(JSON.stringify(bigBody));
  assert.ok(plainLength >= COMPRESSION_THRESHOLD_BYTES);
  assert.equal(res.headers.get('content-encoding'), 'br');
  assert.match(res.headers.get('vary') || '', /accept-encoding/i);
  assert.match(res.headers.get('content-type') || '', /^application\/json/);
  assert.equal(Number(res.headers.get('content-length')), bytes.length);
  assert.ok(bytes.length < plainLength / 2, `expected compression, got ${bytes.length} of ${plainLength}`);
  assert.deepEqual(decode(res, bytes), bigBody);
});

test('gzip is used when the client does not accept brotli', async () => {
  const { res, bytes } = await send(bigBody, 'gzip');
  assert.equal(res.headers.get('content-encoding'), 'gzip');
  assert.deepEqual(decode(res, bytes), bigBody);
});

test('bodies under the threshold and clients without Accept-Encoding get plain JSON', async () => {
  const small = { ok: true, chat: { id: 'c1', messages: [] } };
  for (const [body, accept] of [[small, 'gzip, br'], [bigBody, null], [bigBody, 'identity']] as const) {
    const { res, bytes } = await send(body, accept);
    assert.equal(res.headers.get('content-encoding'), null);
    assert.match(res.headers.get('vary') || '', /accept-encoding/i);
    assert.deepEqual(JSON.parse(bytes.toString('utf8')), body);
  }
});

test('cached compression of a large chat never returns a stale body after it changes', async () => {
  clearCompressionCache();
  const chat = { ok: true, chat: { messages: Array.from({ length: 3000 }, (_, i) => ({ id: `m${i}`, content: `reply ${i} `.repeat(40) })) } };
  assert.ok(Buffer.byteLength(JSON.stringify(chat)) > 1024 * 1024);
  const first = await send(chat, 'br');
  const second = await send(chat, 'br');
  assert.deepEqual(second.bytes, first.bytes);
  chat.chat.messages.push({ id: 'new', content: 'a new reply' });
  const third = await send(chat, 'br');
  assert.deepEqual(decode(third.res, third.bytes), chat);
});

test('the status code and extra headers are preserved', async () => {
  const req = new Request('http://localhost/x', { headers: { 'accept-encoding': 'br' } });
  const res = await compressedJson(req, bigBody, { status: 201, headers: { 'x-test': '1' } });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get('x-test'), '1');
  assert.equal(res.headers.get('content-encoding'), 'br');
});
