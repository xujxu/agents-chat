// Minimal Azure Blob Storage client over REST, signed in with this machine's `az login` (Entra ID, no keys).
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const API_VERSION = '2021-12-02';
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

/** Returns a function that yields a storage access token from the Azure CLI, refreshed before it expires. */
export function azTokenProvider({ subscription = '' } = {}) {
  let cached = null;
  return async () => {
    if (cached && cached.expiresAt - Date.now() > 5 * 60 * 1000) return cached.token;
    // `subscription` is validated as a GUID by loadConfig, so it is safe in this command line.
    const cmd = `az account get-access-token --resource https://storage.azure.com/ -o json${subscription ? ` --subscription ${subscription}` : ''}`;
    const res = spawnSync(cmd, { shell: true, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
    if (res.error || res.status !== 0) {
      const detail = (res.stderr || res.error?.message || '').trim().split(/\r?\n/).slice(-3).join(' ');
      throw new Error(`Could not get a storage token from the Azure CLI (run \`az login\`): ${detail}`);
    }
    const out = JSON.parse(res.stdout);
    const expiresAt = out.expires_on ? Number(out.expires_on) * 1000 : Date.parse(out.expiresOn);
    cached = { token: out.accessToken, expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 30 * 60 * 1000 };
    return cached.token;
  };
}

/** A conditional write lost: the blob changed (If-Match) or already exists (If-None-Match). */
export class ConflictError extends Error {}

const xmlDecode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const encodeName = (name) => name.split('/').map(encodeURIComponent).join('/');

/**
 * @param {{ account?: string, container: string, getToken: () => Promise<string>, endpoint?: string, retryDelayMs?: number }} opts
 * `endpoint` overrides https://<account>.blob.core.windows.net (used by tests).
 */
export function createBlobStore({ account, container, getToken, endpoint, retryDelayMs = 2000 }) {
  const base = `${endpoint ?? `https://${account}.blob.core.windows.net`}/${container}`;

  async function request(method, url, { headers = {}, body, ok = [200, 201, 202], conditional = false } = {}) {
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        res = await fetch(url, {
          method,
          body,
          headers: {
            Authorization: `Bearer ${await getToken()}`,
            'x-ms-version': API_VERSION,
            'x-ms-date': new Date().toUTCString(),
            ...headers,
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        if (attempt >= 3) throw new Error(`${method} ${url} failed: ${err.cause?.code ?? err.message}`);
        await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
        continue;
      }
      if (ok.includes(res.status)) return res;
      const text = await res.text().catch(() => '');
      if ((res.status >= 500 || res.status === 429) && attempt < 3) {
        await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
        continue;
      }
      const code = text.match(/<Code>([^<]+)<\/Code>/)?.[1] ?? '';
      const message = `${method} ${url} returned HTTP ${res.status}${code ? ` ${code}` : ''}`;
      if (conditional && [409, 412].includes(res.status)) throw new ConflictError(message);
      throw new Error(message);
    }
  }

  async function getWithEtag(name) {
    const res = await request('GET', `${base}/${encodeName(name)}`, { ok: [200, 404] });
    if (res.status === 404) return null;
    return { data: Buffer.from(await res.arrayBuffer()), etag: res.headers.get('etag') };
  }

  return {
    /**
     * Upload a blob and return its new ETag. `ifMatch` only replaces that version of the blob;
     * `ifNoneMatch: '*'` only creates it. Either way a lost race throws ConflictError.
     */
    async put(name, data, contentType = 'application/octet-stream', { ifMatch, ifNoneMatch } = {}) {
      const headers = {
        'x-ms-blob-type': 'BlockBlob',
        'Content-Type': contentType,
        // The service rejects the upload if the bytes it received do not match.
        'Content-MD5': crypto.createHash('md5').update(data).digest('base64'),
      };
      if (ifMatch) headers['If-Match'] = ifMatch;
      if (ifNoneMatch) headers['If-None-Match'] = ifNoneMatch;
      const res = await request('PUT', `${base}/${encodeName(name)}`, { body: data, headers, conditional: Boolean(ifMatch || ifNoneMatch) });
      return res.headers.get('etag');
    },

    /** The blob's bytes, or null when it does not exist. */
    async get(name) {
      return (await getWithEtag(name))?.data ?? null;
    },

    /** The blob's bytes and ETag, or null when it does not exist. */
    getWithEtag,

    async delete(name) {
      await request('DELETE', `${base}/${encodeName(name)}`, { ok: [202, 404] });
    },

    async list(prefix = '') {
      const names = [];
      let marker = '';
      do {
        const url = `${base}?restype=container&comp=list&prefix=${encodeURIComponent(prefix)}${marker ? `&marker=${encodeURIComponent(marker)}` : ''}`;
        const xml = await (await request('GET', url)).text();
        for (const m of xml.matchAll(/<Blob>[\s\S]*?<Name>([^<]*)<\/Name>/g)) names.push(xmlDecode(m[1]));
        marker = xmlDecode(xml.match(/<NextMarker>([^<]*)<\/NextMarker>/)?.[1] ?? '');
      } while (marker);
      return names;
    },
  };
}
