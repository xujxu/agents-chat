import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';

export type ContentEncoding = 'br' | 'gzip';

/**
 * Bodies below this size are sent uncompressed. A new connection delivers about
 * 14 KB (the initial TCP window of 10 packets) in its first round trip, so
 * compressing a smaller body saves no time.
 */
export const COMPRESSION_THRESHOLD_BYTES = 14 * 1024;
/** Quality 4 compressed a 30 MB chat to 8.5 MB in about 340 ms; higher levels cost several times more CPU for little gain. */
const BROTLI_QUALITY = 4;
const GZIP_LEVEL = 6;
/** Only large bodies are worth caching; smaller ones compress in a few milliseconds. */
const CACHE_MIN_BYTES = 1024 * 1024;
const CACHE_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

// Keyed by encoding and a hash of the exact JSON text, so a changed chat never gets a stale body.
const cache = new Map<string, Buffer>();
let cachedBytes = 0;

export function clearCompressionCache(): void {
  cache.clear();
  cachedBytes = 0;
}

/** Picks the encoding to use from an Accept-Encoding header, preferring brotli. */
export function pickEncoding(acceptEncoding: string | null): ContentEncoding | null {
  if (!acceptEncoding) return null;
  const q = new Map<string, number>();
  for (const part of acceptEncoding.toLowerCase().split(',')) {
    const [name, ...params] = part.trim().split(';');
    if (!name) continue;
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    const value = qParam ? Number(qParam.slice(2)) : 1;
    q.set(name.trim(), Number.isFinite(value) ? value : 0);
  }
  const accepts = (name: ContentEncoding) => (q.get(name) ?? q.get('*') ?? 0) > 0;
  if (accepts('br')) return 'br';
  if (accepts('gzip')) return 'gzip';
  return null;
}

async function compress(text: Buffer, encoding: ContentEncoding): Promise<Buffer> {
  if (encoding === 'br') {
    return brotliCompressAsync(text, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: text.length,
      },
    });
  }
  return gzipAsync(text, { level: GZIP_LEVEL });
}

async function compressCached(text: Buffer, encoding: ContentEncoding): Promise<Buffer> {
  if (text.length < CACHE_MIN_BYTES) return compress(text, encoding);
  const key = `${encoding}:${createHash('sha1').update(text).digest('base64')}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const body = await compress(text, encoding);
  if (body.length > CACHE_MAX_TOTAL_BYTES) return body;
  cache.set(key, body);
  cachedBytes += body.length;
  for (const [oldKey, oldBody] of cache) {
    if (cachedBytes <= CACHE_MAX_TOTAL_BYTES) break;
    cache.delete(oldKey);
    cachedBytes -= oldBody.length;
  }
  return body;
}

/**
 * Like NextResponse.json, but compresses the body with brotli (or gzip) when the
 * client accepts it and the body is at least COMPRESSION_THRESHOLD_BYTES.
 * Browsers decompress it transparently before fetch() sees the body.
 */
export async function compressedJson(req: Request, data: unknown, init: ResponseInit = {}): Promise<Response> {
  const text = Buffer.from(JSON.stringify(data), 'utf8');
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json');
  headers.append('vary', 'Accept-Encoding');
  const encoding = text.length >= COMPRESSION_THRESHOLD_BYTES ? pickEncoding(req.headers.get('accept-encoding')) : null;
  const body = encoding ? await compressCached(text, encoding) : text;
  if (encoding) headers.set('content-encoding', encoding);
  headers.set('content-length', String(body.length));
  return new Response(new Uint8Array(body.buffer, body.byteOffset, body.byteLength), { ...init, headers });
}
