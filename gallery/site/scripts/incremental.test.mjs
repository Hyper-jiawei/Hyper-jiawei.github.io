import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fetchContent } from './fetch-r2-content.mjs';
import { hash, sourceHashes, pageStates, pageFiles } from './incremental-cache.mjs';
import { prepare, finish, rendererHash } from './album-pages.mjs';

const ORIGIN = 'https://abc123.life-hyper.pages.dev';
const KEY = '0123456789ab';
const xml = entries => `<ListBucketResult>${entries.map(e => `<Contents><Key>${e.key}</Key><Size>${e.size}</Size>${e.etag === undefined ? '' : `<ETag>${e.etag.replace(/"/g, '&quot;')}</ETag>`}${e.uploadedAt === undefined ? '' : `<LastModified>${e.uploadedAt}</LastModified>`}</Contents>`).join('')}<IsTruncated>false</IsTruncated></ListBucketResult>`;

function bucket(objects, etags = true, uploadTimes = new Map()) {
  const gets = [];
  const listing = () => [...objects].map(([key, bytes]) => ({ key, size: bytes.length, etag: etags ? `"${hash(bytes).slice(0, 32)}"` : undefined, uploadedAt: uploadTimes.get(key) }));
  const request = async (url, options) => {
    assert.match(options.headers.authorization, /^AWS4-HMAC-SHA256/);
    const parsed = new URL(url);
    if (parsed.searchParams.get('list-type') === '2') return new Response(xml(listing()));
    const key = decodeURIComponent(parsed.pathname.slice('/bucket/'.length));
    gets.push(key);
    return objects.has(key) ? new Response(objects.get(key)) : new Response('missing', { status: 404 });
  };
  return { request, gets, listing };
}

const album = { dir: 'trip', slug: 'trip', title: 'Trip', private: false, date: '2026-01-01', photos: [{ file: 'a.jpg', title: 'a', key: KEY }] };
const imageBytes = Buffer.from('processed webp');

function cacheServer(manifest, files = { [`img/${KEY}/480.webp`]: imageBytes }) {
  const calls = [];
  const request = async (url, options) => {
    assert.equal(options?.headers, undefined, 'public cache requests must not carry signed headers');
    calls.push(String(url));
    const parsed = new URL(url);
    if (parsed.pathname === '/_gallery-cache.json') return manifest ? Response.json(manifest) : new Response('nope', { status: 404 });
    const bytes = files[decodeURIComponent(parsed.pathname.slice(1))];
    return bytes ? new Response(bytes) : new Response('missing', { status: 404 });
  };
  return { request, calls };
}

async function run(objects, manifest, { etags = true, files, uploadTimes } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'incremental-'));
  const content = path.join(root, 'content');
  const r2 = bucket(objects, etags, uploadTimes);
  const cache = cacheServer(typeof manifest === 'function' ? manifest(r2.listing()) : manifest, files);
  const result = { root, content, r2, cache };
  result.promise = fetchContent({ accountId: 'a', accessKey: 'AK', secretKey: 'SK', bucket: 'bucket', content, request: r2.request, cacheRoot: root, previousOrigin: 'https://life-hyper.pages.dev', cacheRequest: cache.request });
  return result;
}

const objects = () => new Map([['albums/trip/index.md', Buffer.from('---\ntitle: Trip\n---\n')], ['albums/trip/a.jpg', Buffer.from('original')]]);
const manifestFor = (overrides = {}) => listing => ({ version: 1, origin: ORIGIN, renderer: 'r', assets: [], albums: [{
  album, sourceHash: sourceHashes(listing).trip,
  imageFiles: [{ path: `img/${KEY}/480.webp`, size: imageBytes.length, hash: hash(imageBytes) }], pageHashes: {}, pageFiles: [], ...overrides,
}] });

test('first build without a published cache downloads everything from R2', async () => {
  const { root, content, r2, promise } = await run(objects(), null);
  try {
    assert.equal(await promise, 2);
    assert.deepEqual(r2.gets.sort(), ['albums/trip/a.jpg', 'albums/trip/index.md']);
    assert.equal(await fs.readFile(path.join(content, 'trip/a.jpg'), 'utf8'), 'original');
    await assert.rejects(fs.access(path.join(root, '.cache/prior-gallery.json')));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('an unchanged album reuses processed images and skips every original download', async () => {
  const { root, content, r2, cache, promise } = await run(objects(), manifestFor());
  try {
    assert.equal(await promise, 1);
    assert.deepEqual(r2.gets, ['albums/trip/index.md']);
    assert.ok(cache.calls.every(url => url.startsWith('https://')));
    assert.ok(cache.calls.some(url => url.startsWith(ORIGIN + '/img/')));
    assert.deepEqual(await fs.readFile(path.join(content, `trip/_preview/${KEY}/480.webp`)), imageBytes);
    assert.equal(JSON.parse(await fs.readFile(path.join(content, 'trip/_reused.json'), 'utf8')).slug, 'trip');
    await assert.rejects(fs.access(path.join(content, 'trip/a.jpg')));
    assert.equal(JSON.parse(await fs.readFile(path.join(root, '.cache/prior-gallery.json'), 'utf8')).origin, ORIGIN);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('upload timestamp changes retain processed-image reuse and refresh build metadata', async () => {
  const uploadedAt = '2026-11-29T10:00:00.123Z';
  const uploadTimes = new Map([['albums/trip/a.jpg', uploadedAt], ['albums/trip/index.md', '2026-11-30T10:00:00.000Z']]);
  const previous = manifestFor({ album: { ...album, photos: [{ ...album.photos[0], uploadedAt: '2026-01-01T10:00:00.000Z' }] } });
  const { root, content, r2, promise } = await run(objects(), previous, { uploadTimes });
  try {
    assert.equal(await promise, 1);
    assert.deepEqual(r2.gets, ['albums/trip/index.md']);
    const times = JSON.parse(await fs.readFile(path.join(content, '_upload-times.json'), 'utf8'));
    assert.equal(times['trip/a.jpg'], uploadedAt);
    assert.notEqual(times['trip/a.jpg'], times['trip/index.md'], 'config edits do not change original upload time');
    assert.equal(sourceHashes(r2.listing()).trip, JSON.parse(await fs.readFile(path.join(root, '.cache/r2-sources.json'), 'utf8')).trip);
    await assert.rejects(fs.access(path.join(content, 'trip/a.jpg')));
    await fs.mkdir(path.join(root, 'scripts'));
    await fs.symlink(new URL('../node_modules', import.meta.url).pathname, path.join(root, 'node_modules'), 'dir');
    for (const name of ['build-images.mjs', 'heic-input.mjs', 'featured.mjs', 'photo-locations.mjs']) await fs.copyFile(new URL(name, import.meta.url), path.join(root, 'scripts', name));
    await fs.mkdir(path.join(root, 'public'), { recursive: true });
    await fs.symlink(new URL('../public/publish', import.meta.url).pathname, path.join(root, 'public/publish'), 'dir');
    await fs.mkdir(path.join(root, 'src/data'), { recursive: true });
    await fs.writeFile(path.join(root, 'src/data/photo-locations.json'), JSON.stringify({ [KEY]: { coordinates: null, location: null } }));
    const build = () => promisify(execFile)(process.execPath, [path.join(root, 'scripts/build-images.mjs')], { env: { ...process.env, GALLERY_CONTENT: content }, timeout: 60000 });
    const first = await build();
    assert.match(first.stdout, /1 albums, 0 photos/);
    const readAlbum = async () => JSON.parse(await fs.readFile(path.join(root, 'src/data/gallery.json'), 'utf8')).albums[0];
    const current = await readAlbum();
    assert.equal(current.photos[0].uploadedAt, uploadedAt);
    const bytes = await fs.readFile(path.join(root, `public/img/${KEY}/480.webp`));
    await fs.writeFile(path.join(content, '_upload-times.json'), '{}');
    await build();
    const unknown = await readAlbum();
    assert.equal(unknown.photos[0].uploadedAt, null, 'missing current metadata does not retain an old upload timestamp');
    assert.notEqual(pageStates([current]).trip, pageStates([unknown]).trip);
    assert.deepEqual(await fs.readFile(path.join(root, `public/img/${KEY}/480.webp`)), bytes);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('a changed or newly uploaded original makes only that album process again', async () => {
  const stale = listing => manifestFor()(listing.map(o => o.key === 'albums/trip/a.jpg' ? { ...o, etag: 'old' } : o));
  const changed = objects();
  changed.set('albums/new/index.md', Buffer.from('---\ntitle: New\n---\n'));
  changed.set('albums/new/b.jpg', Buffer.from('new original'));
  const { root, content, r2, promise } = await run(changed, stale);
  try {
    await promise;
    assert.ok(r2.gets.includes('albums/trip/a.jpg'));
    assert.ok(r2.gets.includes('albums/new/b.jpg'));
    await assert.rejects(fs.access(path.join(content, 'trip/_reused.json')));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('listings without ETags never reuse cached output', async () => {
  const { root, r2, promise } = await run(objects(), listing => manifestFor()(listing), { etags: false });
  try {
    await promise;
    assert.ok(r2.gets.includes('albums/trip/a.jpg'));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('tampered, foreign or unsafe cached images fail the build instead of publishing them', async () => {
  const cases = [
    [manifestFor(), { [`img/${KEY}/480.webp`]: Buffer.from('tampered bytes') }, /integrity mismatch/],
    [manifestFor({ imageFiles: [{ path: 'img/ffffffffffff/480.webp', size: 1, hash: hash('x') }] }), undefined, /does not belong/],
    [manifestFor({ imageFiles: [{ path: `img/${KEY}/../../escape`, size: 1, hash: hash('x') }] }), undefined, /Invalid cached image path/],
    [listing => ({ ...manifestFor()(listing), origin: 'https://evil.example' }), undefined, /Invalid gallery cache origin/],
    [listing => ({ ...manifestFor()(listing), version: 99 }), undefined, /version/],
  ];
  for (const [manifest, files, error] of cases) {
    const { root, promise } = await run(objects(), manifest, { files });
    try { await assert.rejects(promise, error); } finally { await fs.rm(root, { recursive: true, force: true }); }
  }
});

test('a broken cache endpoint stops the build rather than silently rebuilding everything', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'incremental-'));
  try {
    await assert.rejects(fetchContent({ accountId: 'a', accessKey: 'AK', secretKey: 'SK', bucket: 'bucket', content: path.join(root, 'c'),
      request: bucket(objects()).request, cacheRoot: root, previousOrigin: 'https://life-hyper.pages.dev',
      cacheRequest: async () => new Response('down', { status: 503 }) }), /unavailable: 503/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

const albumOf = (slug, date, extra = {}) => ({ dir: slug, slug, title: slug, private: false, date, categories: [], photos: [{ file: slug + '.jpg', title: 'p', key: KEY }], ...extra });

test('page state changes when an album, its neighbours or catalogue number change', () => {
  const a = albumOf('a', '2026-03-01'), b = albumOf('b', '2026-02-01'), c = albumOf('c', '2026-01-01');
  const before = pageStates([a, b, c]);
  const insertedNewest = pageStates([albumOf('n', '2026-04-01'), a, b, c]);
  assert.notEqual(insertedNewest.a, before.a, 'the old newest album gains a newer neighbour');
  assert.equal(insertedNewest.c, before.c, 'far albums keep identical pages');
  assert.equal(insertedNewest['c/p'], before['c/p']);
  const renamed = pageStates([a, { ...b, title: 'renamed' }, c]);
  assert.notEqual(renamed.b, before.b);
  assert.notEqual(renamed.a, before.a, 'neighbour links show the renamed title');
  assert.equal(pageStates([{ ...a, prepared: true }, b, c]).a, before.a, 'reuse markers do not alter page state');
  assert.deepEqual(pageFiles('a/p'), ['a/p/index.html', 'en/a/p/index.html', 'ja/a/p/index.html']);
});

async function siteRoot() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'album-pages-'));
  for (const file of ['src/views/Album.astro', 'astro.config.mjs', 'package.json', 'package-lock.json', 'scripts/build-images.mjs', 'scripts/photo-locations.mjs', 'scripts/font-ranges.mjs', 'scripts/module-preloads.mjs']) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), file);
  }
  await fs.mkdir(path.join(root, 'src/data'), { recursive: true });
  await fs.mkdir(path.join(root, '.cache'), { recursive: true });
  return root;
}

test('finish publishes reuse metadata and prepare restores only pages whose state still matches', async () => {
  const root = await siteRoot();
  const previous = process.env.CF_PAGES_URL;
  process.env.CF_PAGES_URL = ORIGIN;
  try {
    const uploadedAt = '2026-11-29T10:00:00.123Z';
    const albums = [albumOf('a', '2026-03-01', { photos: [{ file: 'a.jpg', title: 'p', key: KEY, uploadedAt }] }), albumOf('b', '2026-02-01'), albumOf('secret', '2026-01-01', { private: true })];
    await fs.writeFile(path.join(root, 'src/data/gallery.json'), JSON.stringify({ albums }));
    await fs.writeFile(path.join(root, '.cache/r2-sources.json'), JSON.stringify({ a: 'ha', b: 'hb', secret: 'hs' }));
    const dist = path.join(root, 'dist');
    for (const slug of ['a', 'a/p', 'b', 'b/p', 'secret', 'secret/p']) for (const file of pageFiles(slug)) {
      await fs.mkdir(path.dirname(path.join(dist, file)), { recursive: true });
      await fs.writeFile(path.join(dist, file), `<link rel="stylesheet" href="/_astro/app.1234.css">${file}`);
    }
    await fs.mkdir(path.join(dist, `img/${KEY}`), { recursive: true });
    await fs.writeFile(path.join(dist, `img/${KEY}/480.webp`), imageBytes);
    await fs.mkdir(path.join(dist, '_astro'), { recursive: true });
    await fs.writeFile(path.join(dist, '_astro/app.1234.css'), '@font-face{src:url(/_astro/font.abcd.woff2)}');
    await fs.writeFile(path.join(dist, '_astro/font.abcd.woff2'), 'font');
    await fs.writeFile(path.join(dist, '_astro/stale.9999.css'), 'superseded stylesheet');
    await fs.writeFile(path.join(dist, '_headers'), '/*\n');
    await fs.writeFile(path.join(root, '.cache/album-pages.json'), JSON.stringify({ reused: [], files: [], assets: [], origin: null }));
    await finish(root, true);

    const manifest = JSON.parse(await fs.readFile(path.join(dist, '_gallery-cache.json'), 'utf8'));
    assert.equal(manifest.origin, ORIGIN);
    assert.equal(manifest.albums[0].album.photos[0].uploadedAt, uploadedAt);
    assert.equal(manifest.renderer, await rendererHash(root));
    assert.deepEqual(manifest.albums.map(e => e.album.slug), ['a', 'b'], 'private albums never enter the public cache');
    assert.ok(!JSON.stringify(manifest).includes('secret'));
    assert.deepEqual(manifest.assets.map(a => a.path), ['_astro/app.1234.css', '_astro/font.abcd.woff2'], 'unreachable assets are not carried forward');
    assert.match(await fs.readFile(path.join(dist, '_headers'), 'utf8'), /_gallery-cache\.json\n  Cache-Control: no-store/);

    // A new newest album changes the neighbours of album "a" only; photo pages link within their own album.
    await fs.writeFile(path.join(root, '.cache/prior-gallery.json'), JSON.stringify(manifest));
    await fs.writeFile(path.join(root, 'src/data/gallery.json'), JSON.stringify({ albums: [albumOf('n', '2026-04-01'), ...albums] }));
    const plan = await prepare(root, true);
    assert.deepEqual(plan.reused.sort(), ['a/p', 'b', 'b/p']);
    assert.deepEqual(plan.assets.map(a => a.path), ['_astro/app.1234.css', '_astro/font.abcd.woff2']);

    await fs.writeFile(path.join(root, 'src/views/Album.astro'), 'changed template');
    assert.deepEqual((await prepare(root, true)).reused, [], 'template changes rebuild every album page');
    assert.deepEqual((await prepare(root, false)).reused, []);
  } finally {
    if (previous === undefined) delete process.env.CF_PAGES_URL; else process.env.CF_PAGES_URL = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});
