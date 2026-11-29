import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeBucket, server } from './r2-harness.mjs';

const config = '---\ntitle: "T"\ndate: "2026-11-02"\n---\n';
const auth = { authorization: 'Bearer test-token' };

test('every route requires the exact bearer token; failures never touch the bucket', async () => {
  const bucket = new FakeBucket(); bucket.seed({ 'albums/t/index.md': config });
  const s = server(bucket);
  for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: 'Basic test-token' }, { authorization: 'Bearer test-token-extra' }]) {
    for (const [method, path] of [['GET', '/api/check'], ['GET', '/api/albums'], ['GET', '/api/albums/t'], ['PUT', '/api/albums/t'], ['DELETE', '/api/albums/t'], ['GET', '/api/rebuild'], ['POST', '/api/rebuild/retry'], ['POST', '/api/rebuild/build']]) {
      const response = await s.request(path, { method, headers });
      assert.equal(response.status, 401);
      const denied = await response.json();
      assert.deepEqual(Object.keys(denied), ['message']);
      assert.ok(!JSON.stringify(denied).includes('test-token'));
    }
  }
  assert.equal(bucket.calls.length, 0);
  assert.equal(bucket.queueCalls.length, 0);
  await s.settle();
});

test('album listing paginates the whole bucket once and sums configs, originals and non-album objects', async () => {
  const files = {
    'albums/t/index.md': config,
    'albums/t/a.jpg': 'original A',
    'albums/t/照片.HEIC': '原图',
    'albums/t/nested/hidden.jpg': 'nested original',
    'albums/t/notes.txt': 'album notes',
    'albums/t-other/index.md': config,
    'albums/t-other/b.webp': 'original B',
    'albums/orphan/a.jpg': 'orphan original',
    'backups/data.bin': 'not an album',
    'root.txt': '',
  };
  const bucket = new FakeBucket(2); bucket.seed(files);
  const s = server(bucket);
  try {
    const response = await s.request('/api/albums', { headers: auth });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const data = await response.json();
    assert.deepEqual(data.usage, { bytes: Object.values(files).reduce((n, value) => n + Buffer.byteLength(value), 0), objects: 10, referenceBytes: 10000000000, scope: 'bucket' });
    assert.deepEqual(data.albums.map(a => a.slug).sort(), ['t', 't-other']);
    assert.deepEqual(data.albums.find(a => a.slug === 't').photos.map(p => p.name), ['a.jpg', '照片.HEIC']);
    assert.equal(data.albums.find(a => a.slug === 't-other').photos[0].name, 'b.webp');
    assert.ok(data.albums.every(a => a.config === config));
    assert.deepEqual(bucket.calls.filter(c => c.method === 'LIST'), [undefined, '2', '4', '6', '8'].map(cursor => ({ method: 'LIST', prefix: '', cursor })));
    assert.deepEqual(bucket.calls.filter(c => c.method === 'GET').map(c => c.key).sort(), ['albums/t-other/index.md', 'albums/t/index.md']);
    assert.equal(bucket.writes().length, 0);
    assert.ok(!JSON.stringify(data).includes('test-token'));
    assert.ok(!JSON.stringify(data).includes(s.env.DEPLOY_HOOK));
  } finally { await s.settle(); }
});

test('empty buckets return zero usage and configs removed after listing do not hide listed usage', async () => {
  const bucket = new FakeBucket(), s = server(bucket);
  try {
    assert.deepEqual(await (await s.request('/api/albums', { headers: auth })).json(), { albums: [], usage: { bytes: 0, objects: 0, referenceBytes: 10000000000, scope: 'bucket' } });
    bucket.seed({ 'albums/t/index.md': config, 'albums/t/a.jpg': 'original' });
    bucket.get = async () => null;
    const data = await (await s.request('/api/albums', { headers: auth })).json();
    assert.deepEqual(data.albums, []);
    assert.equal(data.usage.bytes, Buffer.byteLength(config) + Buffer.byteLength('original'));
    assert.equal(data.usage.objects, 2);
    assert.equal(bucket.writes().length, 0);
  } finally { await s.settle(); }
});

test('CORS preflight answers without a token and echoes the requesting origin', async () => {
  const s = server(new FakeBucket());
  const response = await s.request('/api/albums', { method: 'OPTIONS', headers: { origin: 'http://localhost:4321' } });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), 'http://localhost:4321');
  assert.match(response.headers.get('access-control-allow-methods'), /PUT/);
  assert.match(response.headers.get('access-control-allow-headers'), /if-match/);
  const denied = await s.request('/api/albums', { headers: { origin: 'https://evil.example' } });
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get('access-control-allow-origin'), 'https://evil.example');
  await s.settle();
});

test('the write probe proves writability without creating, changing or deleting any object', async () => {
  const bucket = new FakeBucket(); bucket.seed({ 'albums/t/index.md': config });
  const before = [...bucket.objects.keys()];
  const s = server(bucket);
  const response = await s.request('/api/check', { headers: auth });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, storage: 'cloudflare-r2' });
  assert.deepEqual([...bucket.objects.keys()], before);
  assert.equal(bucket.calls[0].options.onlyIf.etagMatches, '00000000000000000000000000000000');
  assert.ok(bucket.calls.every(c => c.method !== 'DELETE'));
  await s.settle();
});

test('path traversal, encoded separators and non-photo names are rejected before storage access', async () => {
  const bucket = new FakeBucket();
  const s = server(bucket);
  for (const path of ['/api/albums/..', '/api/albums/%2e%2e', '/api/albums/a%2fb', '/api/albums/t/..%2fa.jpg', '/api/albums/t/notes.txt', '/api/albums/t/.hidden.jpg', '/api/albums/t/a.jpg%3fx', '/api/other', '/elsewhere']) {
    const response = await s.request(path, { headers: auth });
    assert.ok([400, 404].includes(response.status), path + ' -> ' + response.status);
  }
  assert.equal(bucket.calls.length, 0);
  await s.settle();
});

test('photo uploads are create-only, size-limited and keep the uploaded content type', async () => {
  const bucket = new FakeBucket();
  const s = server(bucket);
  const created = await s.request('/api/albums/t/a.jpg', { method: 'PUT', headers: { ...auth, 'content-type': 'image/jpeg' }, body: new Blob(['bytes'], { type: 'image/jpeg' }) });
  assert.equal(created.status, 201);
  assert.equal(bucket.objects.get('albums/t/a.jpg').contentType, 'image/jpeg');
  const conflict = await s.request('/api/albums/t/a.jpg', { method: 'PUT', headers: auth, body: new Blob(['other']) });
  assert.equal(conflict.status, 409);
  assert.equal(bucket.text('albums/t/a.jpg'), 'bytes');
  const empty = await s.request('/api/albums/t/b.jpg', { method: 'PUT', headers: auth, body: new Blob([]) });
  assert.equal(empty.status, 413);
  await s.settle();
});

test('config writes demand If-Match and valid front matter; create and update use distinct conditions', async () => {
  const bucket = new FakeBucket();
  const s = server(bucket);
  const missing = await s.request('/api/albums/t', { method: 'PUT', headers: auth, body: config });
  assert.equal(missing.status, 428);
  const badBody = await s.request('/api/albums/t', { method: 'PUT', headers: { ...auth, 'if-match': '*' }, body: 'title: no front matter' });
  assert.equal(badBody.status, 400);
  const created = await s.request('/api/albums/t', { method: 'PUT', headers: { ...auth, 'if-match': '*' }, body: config });
  assert.equal(created.status, 200);
  const { etag, rebuild } = await created.json();
  assert.deepEqual(rebuild, { revision: 1 });
  const again = await s.request('/api/albums/t', { method: 'PUT', headers: { ...auth, 'if-match': '*' }, body: config });
  assert.equal(again.status, 409);
  const stale = await s.request('/api/albums/t', { method: 'PUT', headers: { ...auth, 'if-match': '"0'.padEnd(33, '0') + '"' }, body: config });
  assert.equal(stale.status, 409);
  const updated = await s.request('/api/albums/t', { method: 'PUT', headers: { ...auth, 'if-match': etag }, body: config + 'more' });
  assert.equal(updated.status, 200);
  assert.deepEqual((await updated.json()).rebuild, { revision: 2 });
  const queued = await (await s.request('/api/rebuild', { headers: auth })).json();
  assert.equal(queued.requestedRevision, 2);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.active, null);
  assert.equal(s.hooks.length, 0);
  await s.settle();
  assert.equal(s.hooks.length, 1);
  assert.equal(JSON.parse(bucket.text('publisher/rebuild-state.json')).active.revision, 2);
});

test('original downloads are no-store with etags; deletes verify If-Match and scope', async () => {
  const bucket = new FakeBucket();
  bucket.seed({ 'albums/t/index.md': config, 'albums/t/a.jpg': 'original', 'albums/t/b.jpg': 'other', 'albums/sibling/index.md': config });
  const s = server(bucket);
  const response = await s.request('/api/albums/t/a.jpg', { headers: auth });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('etag'), bucket.objects.get('albums/t/a.jpg').etag);
  assert.equal(await response.text(), 'original');
  const stale = await s.request('/api/albums/t/a.jpg', { method: 'DELETE', headers: { ...auth, 'if-match': '"0'.padEnd(33, '0') + '"' } });
  assert.equal(stale.status, 409);
  assert.ok(bucket.text('albums/t/a.jpg'));
  const gone = await s.request('/api/albums/t/a.jpg', { method: 'DELETE', headers: { ...auth, 'if-match': bucket.objects.get('albums/t/a.jpg').etag } });
  assert.equal(gone.status, 200);
  const missing = await s.request('/api/albums/t/a.jpg', { method: 'DELETE', headers: auth });
  assert.equal(missing.status, 404);
  const album = await s.request('/api/albums/t', { method: 'DELETE', headers: { ...auth, 'if-match': bucket.objects.get('albums/t/index.md').etag } });
  const deleted = await album.json();
  assert.equal(deleted.deleted, 2);
  assert.deepEqual(deleted.rebuild, { revision: 1 });
  assert.equal(s.hooks.length, 0);
  assert.ok(bucket.text('albums/sibling/index.md'));
  assert.ok([...bucket.objects.keys()].every(k => !k.startsWith('albums/t/')));
  await s.settle();
});

test('invalid UTF-8 configs and missing albums fail cleanly', async () => {
  const bucket = new FakeBucket();
  const s = server(bucket);
  const invalid = await s.request('/api/albums/t', { method: 'PUT', headers: { ...auth, 'if-match': '*' }, body: new Uint8Array([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0xfe, 0x0a, 0x2d, 0x2d, 0x2d]) });
  assert.equal(invalid.status, 400);
  const missing = await s.request('/api/albums/nope', { headers: auth });
  assert.equal(missing.status, 404);
  assert.equal(bucket.objects.size, 0);
  await s.settle();
});