import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const api = 'https://fixture-api.fixture-account.workers.dev';
const galleryFiles = {
  'index.html': '<h1>Fixture gallery</h1>',
  'publish/index.html': '<h1>Fixture publisher</h1>',
  '404.html': '<h1>Fixture not found</h1>',
  '_headers': '/*\n  Content-Security-Policy: default-src \'self\'; connect-src \'self\'\n',
  'images/sample.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
};

async function fixture(t) {
  const parent = tmpdir();
  await exec('ls', [parent]);
  const root = await fs.mkdtemp(join(parent, 'gallery-assemble-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await exec('ls', [root]);
  const source = join(root, 'gallery/site/dist');
  await fs.mkdir(join(root, 'scripts'));
  await fs.mkdir(join(source, 'publish'), { recursive: true });
  await fs.mkdir(join(source, 'images'));
  await fs.mkdir(join(root, 'dist'));
  await fs.copyFile(new URL('../scripts/assemble.mjs', import.meta.url), join(root, 'scripts/assemble.mjs'));
  await fs.writeFile(join(root, 'package.json'), '{"type":"module"}\n');
  await fs.writeFile(join(root, 'dist/index.html'), '<h1>Fixture blog</h1>');
  for (const [path, contents] of Object.entries(galleryFiles)) {
    await fs.writeFile(join(source, path), contents);
  }
  return root;
}

async function assemble(root, { base = '/', api: origin, galleryOnly = true } = {}) {
  const env = {};
  if (process.env.ELECTRON_RUN_AS_NODE === '1') env.ELECTRON_RUN_AS_NODE = '1';
  if (base !== null) env.GALLERY_BASE = base;
  if (origin !== undefined) env.GALLERY_API_ORIGIN = origin;
  return exec(process.execPath, [join(root, 'scripts/assemble.mjs'), ...(galleryOnly ? ['--gallery-only'] : [])], { cwd: root, env });
}

const outputPath = (root, name) => join(root, 'dist/cloudflare', name);
const readOutput = (root, name) => fs.readFile(outputPath(root, name), 'utf8');
const absent = path => assert.rejects(fs.access(path), { code: 'ENOENT' });

async function workerFixture(t) {
  const root = await fixture(t);
  await assemble(root, { api });
  const { default: worker } = await import(pathToFileURL(outputPath(root, '_worker.js')).href);
  return { root, worker };
}

const noAssets = { ASSETS: { fetch() { assert.fail('API requests must not reach ASSETS'); } } };

test('root gallery generates a fixed-origin module and API-only routes, not external redirects', async t => {
  const { root, worker } = await workerFixture(t);
  assert.equal(typeof worker.fetch, 'function');
  assert.ok((await readOutput(root, '_worker.js')).startsWith(`const API_ORIGIN = ${JSON.stringify(api)};\n`));
  assert.deepEqual(JSON.parse(await readOutput(root, '_routes.json')), {
    version: 1, include: ['/api/*'], exclude: [],
  });
  await absent(outputPath(root, '_redirects'));
  assert.equal(await readOutput(root, '_headers'), galleryFiles._headers + '\n/publish/*\n  Cache-Control: no-cache\n');
  for (const [path, contents] of Object.entries(galleryFiles)) {
    if (path !== '_headers') assert.equal(await readOutput(root, path), contents);
    assert.equal(await fs.readFile(join(root, 'gallery/site/dist', path), 'utf8'), contents);
  }
  assert.equal(await fs.readFile(join(root, 'dist/index.html'), 'utf8'), '<h1>Fixture blog</h1>');
});

test('GET preserves encoded Chinese path/query, bearer and If-Match and upstream response', async t => {
  const { worker } = await workerFixture(t);
  const request = new Request('https://fixture.pages.dev/api/相册/%E7%85%A7%E7%89%87?标签=夏天&next=https%3A%2F%2Funtrusted.invalid%2Fapi%2Fx', {
    headers: { Authorization: 'Bearer fake-test-token', 'If-Match': '"fixture-v1"' },
  });
  const inputUrl = new URL(request.url);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (forwarded, options) => {
    calls++;
    assert.ok(forwarded instanceof Request);
    assert.equal(forwarded.url, api + inputUrl.pathname + inputUrl.search);
    assert.equal(forwarded.method, 'GET');
    assert.equal(forwarded.body, null);
    assert.equal(forwarded.headers.get('authorization'), 'Bearer fake-test-token');
    assert.equal(forwarded.headers.get('if-match'), '"fixture-v1"');
    assert.deepEqual(options, { redirect: 'manual' });
    return new Response('{"相册":[]}', {
      status: 200, statusText: 'Fixture OK',
      headers: { ETag: '"fixture-v2"', 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
    });
  });
  const response = await worker.fetch(request, noAssets);
  assert.equal(calls, 1);
  assert.equal(response.status, 200);
  assert.equal(response.statusText, 'Fixture OK');
  assert.equal(await response.text(), '{"相册":[]}');
  assert.equal(response.headers.get('etag'), '"fixture-v2"');
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('PUT preserves body and headers and forwards upstream error status/body', async t => {
  const { worker } = await workerFixture(t);
  const body = '{"标题":"测试相册","version":1}';
  const request = new Request('https://fixture.pages.dev/api/相册?更新=是', {
    method: 'PUT', body,
    headers: { Authorization: 'Bearer fake-put-token', 'If-Match': '"fixture-old"', 'Content-Type': 'application/json' },
  });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (forwarded, options) => {
    calls++;
    const url = new URL(request.url);
    assert.equal(forwarded.url, api + url.pathname + url.search);
    assert.equal(forwarded.method, 'PUT');
    assert.equal(await forwarded.text(), body);
    assert.equal(forwarded.headers.get('authorization'), 'Bearer fake-put-token');
    assert.equal(forwarded.headers.get('if-match'), '"fixture-old"');
    assert.equal(forwarded.headers.get('content-type'), 'application/json');
    assert.deepEqual(options, { redirect: 'manual' });
    return new Response('{"error":"conflict"}', {
      status: 412,
      headers: { ETag: '"fixture-current"', 'Content-Type': 'application/problem+json' },
    });
  });
  const response = await worker.fetch(request, noAssets);
  assert.equal(calls, 1);
  assert.equal(response.status, 412);
  assert.equal(await response.text(), '{"error":"conflict"}');
  assert.equal(response.headers.get('etag'), '"fixture-current"');
  assert.equal(response.headers.get('content-type'), 'application/problem+json');
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('authenticated upstream redirects remain manual and are returned without another fetch', async t => {
  const { worker } = await workerFixture(t);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (request, options) => {
    calls++;
    assert.equal(request.url, api + '/api/check');
    assert.equal(request.headers.get('authorization'), 'Bearer fake-redirect-token');
    assert.deepEqual(options, { redirect: 'manual' });
    return new Response('fixture redirect', {
      status: 302, headers: { Location: 'https://untrusted.invalid/target', ETag: '"redirect"', 'Content-Type': 'text/plain' },
    });
  });
  const response = await worker.fetch(new Request('https://fixture.pages.dev/api/check', {
    headers: { Authorization: 'Bearer fake-redirect-token' },
  }), noAssets);
  assert.equal(calls, 1);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), 'https://untrusted.invalid/target');
  assert.equal(response.headers.get('etag'), '"redirect"');
  assert.equal(response.headers.get('content-type'), 'text/plain');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(await response.text(), 'fixture redirect');
});

test('non-/api/ paths delegate the original request to ASSETS unchanged', async t => {
  const { worker } = await workerFixture(t);
  t.mock.method(globalThis, 'fetch', () => assert.fail('Static requests must not reach upstream fetch'));
  for (const path of ['/', '/publish/', '/images/sample.svg', '/api', '/apiary/check']) {
    const request = new Request('https://fixture.pages.dev' + path);
    const asset = new Response('fixture static', { headers: { 'Cache-Control': 'public, max-age=3600' } });
    let calls = 0;
    const env = { ASSETS: { fetch(received) { calls++; assert.equal(received, request); return asset; } } };
    assert.equal(await worker.fetch(request, env), asset);
    assert.equal(calls, 1);
    assert.equal(asset.headers.get('cache-control'), 'public, max-age=3600');
  }
});

test('missing API origin produces no worker/routes, including after an API-enabled build', async t => {
  const root = await fixture(t);
  for (const origin of [undefined, api, '']) {
    await assemble(root, { api: origin });
    if (origin) continue;
    await absent(outputPath(root, '_worker.js'));
    await absent(outputPath(root, '_routes.json'));
    await absent(outputPath(root, '_redirects'));
    assert.equal(await readOutput(root, 'index.html'), galleryFiles['index.html']);
  }
});

test('API origin validation rejects invalid origins without generating proxy files', async t => {
  const root = await fixture(t);
  for (const origin of [
    'http://fixture-api.fixture-account.workers.dev',
    'https://fixture-api.workers.dev',
    api + '/', api + '/api', api + '?target=other', api + '#fragment', api + ':443',
    'https://user:fake@fixture-api.fixture-account.workers.dev',
    'https://fixture-api.fixture-account.workers.dev.evil.invalid',
    'https://FIXTURE.fixture-account.workers.dev',
  ]) {
    await assert.rejects(assemble(root, { api: origin }), error => {
      assert.match(error.stderr, /GALLERY_API_ORIGIN must be a https:\/\/<name>\.<subdomain>\.workers\.dev origin/);
      return true;
    });
    await absent(outputPath(root, '_worker.js'));
    await absent(outputPath(root, '_routes.json'));
    await absent(outputPath(root, '_redirects'));
  }
});

test('default gallery-only branch retains /gallery redirects and headers without API proxy', async t => {
  const root = await fixture(t);
  await assemble(root, { base: null, api: 'invalid-origin-ignored-in-this-branch' });
  assert.equal(await readOutput(root, '_redirects'), '/ /gallery/ 302\n/publish /gallery/publish/ 302\n/publish/ /gallery/publish/ 302\n');
  assert.equal(await readOutput(root, '_headers'), galleryFiles._headers.replace(/^\//gm, '/gallery/') + '\n/gallery/publish/*\n  Cache-Control: no-cache\n');
  assert.equal(await readOutput(root, '404.html'), galleryFiles['404.html']);
  await absent(outputPath(root, 'gallery/_headers'));
  await absent(outputPath(root, '_worker.js'));
  await absent(outputPath(root, '_routes.json'));
  for (const [path, contents] of Object.entries(galleryFiles)) {
    if (path !== '_headers') assert.equal(await readOutput(root, 'gallery/' + path), contents);
  }
});

test('blog assembly is unchanged for default and root base, ignoring API origin', async t => {
  const root = await fixture(t);
  for (const base of [null, '/']) {
    await assemble(root, { base, api: 'invalid-origin-ignored-in-this-branch', galleryOnly: false });
    assert.equal(await fs.readFile(join(root, 'dist/index.html'), 'utf8'), '<h1>Fixture blog</h1>');
    for (const [path, contents] of Object.entries(galleryFiles)) {
      assert.equal(await fs.readFile(join(root, 'dist/gallery', path), 'utf8'), contents);
    }
    for (const path of ['cloudflare', '_worker.js', '_routes.json', '_redirects', '_headers']) {
      await absent(join(root, 'dist', path));
    }
  }
});
