// Test harness: an in-memory R2 bucket with real conditional-write semantics,
// driving the actual Worker so client tests exercise the full request path.
import { createHash } from 'node:crypto';
import worker from '../../worker/storage-api.mjs';
import { storage } from '../public/publish/core.mjs';

const bytesOf = value => typeof value === 'string' ? Buffer.from(value) : Buffer.from(value);

export function deploymentIdentity(attempt = 1) {
  const suffix = attempt.toString(16);
  const prefix = 'a' + suffix.padStart(7, '0');
  return { id: `${prefix}-0000-4000-8000-${suffix.padStart(12, '0')}`, deploymentUrl: `https://${prefix}.life-hyper.pages.dev` };
}
export const acceptedHook = (attempt = 1) => Response.json({ success: true, result: { id: deploymentIdentity(attempt).id } });

export class FakeBucket {
  // Preserve the album-only inspection surface used by storage client tests;
  // queue traffic has its own inspection surface but shares list/get semantics.
  constructor(pageSize = 3) { this.objects = new Map(); this.calls = []; this.queueObjects = new Map(); this.queueCalls = []; this.pageSize = pageSize; this.hook = null; }
  records(key) { return key === 'publisher/rebuild-state.json' ? this.queueObjects : this.objects; }
  record(call) { (call.key === 'publisher/rebuild-state.json' ? this.queueCalls : this.calls).push(call); }
  seed(files) { for (const [key, value] of Object.entries(files)) this.records(key).set(key, { bytes: bytesOf(value), etag: '"' + createHash('md5').update(bytesOf(value)).digest('hex') + '"', contentType: 'application/octet-stream' }); }
  text(key) { return this.records(key).get(key)?.bytes.toString(); }
  bump(key, value = 'changed elsewhere') { this.seed({ [key]: value + Math.random() }); }
  async put(key, value, options = {}) {
    this.record({ method: 'PUT', key, options });
    if (this.hook) await this.hook('PUT', key);
    const existing = this.records(key).get(key);
    const conditional = options.onlyIf;
    const onlyIf = conditional instanceof Headers ? {
      etagMatches: conditional.get('if-match')?.replace(/^"|"$/g, ''),
      etagDoesNotMatch: conditional.get('if-none-match')?.replace(/^"|"$/g, ''),
    } : conditional;
    if (!(conditional instanceof Headers)) {
      for (const value of [onlyIf?.etagMatches, onlyIf?.etagDoesNotMatch]) {
        if (value?.includes('"')) throw Error('Conditional ETag should not be wrapped in quotes');
      }
    }
    if (onlyIf?.etagDoesNotMatch === '*' && existing) return null;
    if (onlyIf?.etagMatches && (!existing || existing.etag.slice(1, -1) !== onlyIf.etagMatches)) return null;
    const bytes = bytesOf(value);
    const etag = '"' + createHash('md5').update(bytes).digest('hex') + '"';
    this.records(key).set(key, { bytes, etag, contentType: options.httpMetadata?.contentType ?? 'application/octet-stream' });
    return { key, etag: etag.slice(1, -1), httpEtag: etag, size: bytes.length };
  }
  async get(key) {
    this.record({ method: 'GET', key });
    const object = this.records(key).get(key);
    if (!object) return null;
    return {
      key, size: object.bytes.length, etag: object.etag.slice(1, -1), httpEtag: object.etag, httpMetadata: { contentType: object.contentType },
      body: new Blob([object.bytes]).stream(),
      text: async () => object.bytes.toString(),
      arrayBuffer: async () => object.bytes.buffer.slice(object.bytes.byteOffset, object.bytes.byteOffset + object.bytes.length),
    };
  }
  async list({ prefix = '', cursor } = {}) {
    this.calls.push({ method: 'LIST', prefix, cursor });
    const keys = [...this.objects.keys(), ...this.queueObjects.keys()].filter(k => k.startsWith(prefix)).sort();
    const start = cursor ? Number(cursor) : 0;
    const page = keys.slice(start, start + this.pageSize);
    const truncated = start + this.pageSize < keys.length;
    return {
      objects: page.map(key => ({ key, size: this.records(key).get(key).bytes.length, httpEtag: this.records(key).get(key).etag })),
      truncated, ...(truncated && { cursor: String(start + this.pageSize) }),
    };
  }
  async delete(keys) {
    const list = Array.isArray(keys) ? keys : [keys];
    this.calls.push({ method: 'DELETE', keys: list });
    for (const key of list) this.records(key).delete(key);
  }
  writes() { return this.calls.filter(c => c.method === 'PUT' || c.method === 'DELETE'); }
}

export function server(bucket, { token = 'test-token', hook = 'https://hooks.test/deploy', callbackSecret = 'test-build-secret' } = {}) {
  const env = { AUTH_TOKEN: token, BUCKET: bucket, ...(hook && { DEPLOY_HOOK: hook }), ...(callbackSecret && { BUILD_CALLBACK_SECRET: callbackSecret }) };
  const hooks = [], pending = [];
  const ctx = { waitUntil: promise => pending.push(promise) };
  const previousFetch = globalThis.fetch;
  let deployments = 0;
  globalThis.fetch = async (url, options) => {
    hooks.push({ url: String(url), options });
    return options?.method === 'POST' ? acceptedHook(++deployments) : new Response('missing', { status: 404 });
  };
  const request = (path, options) => worker.fetch(new Request('https://api.test' + path, options), env, ctx);
  const createXHR = () => ({
    upload: {}, headers: {},
    open(method, path) { this.method = method; this.path = path; },
    setRequestHeader(name, value) { this.headers[name] = value; },
    getAllResponseHeaders() { return [...this.responseHeaders].map(([name, value]) => `${name}: ${value}`).join('\r\n'); },
    async send(body) {
      try {
        this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
        const response = await request(this.path, { method: this.method, headers: this.headers, body });
        this.status = response.status; this.responseHeaders = response.headers;
        this.response = await response.arrayBuffer(); this.onload?.();
      } catch { this.onerror?.(); }
    },
  });
  return {
    env, hooks, request,
    api: storage(token, request, createXHR),
    scheduled: async () => { worker.scheduled({}, env, ctx); await Promise.all(pending); },
    // Client tests finish with one explicit simulated cron, not a PUT-side hook.
    settle: async () => { try { worker.scheduled({}, env, ctx); await Promise.all(pending); } finally { globalThis.fetch = previousFetch; } },
  };
}