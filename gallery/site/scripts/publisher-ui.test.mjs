import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { load, CORE_SCHEMA } from 'js-yaml';

const enabled = process.env.PUBLISHER_BROWSER_TEST === '1';
const shell = new URL('../public/publish/', import.meta.url);

test('publisher shell exposes stage/queue checks and only caches safe v13 modules', async () => {
  const html = await readFile(new URL('index.html', shell), 'utf8'), sw = await readFile(new URL('sw.js', shell), 'utf8');
  for (const id of ['publishTasks', 'buildStatus', 'buildQueue', 'buildChecked', 'checkBuild', 'retryBuild', 'taskList', 'taskAnnouncement', 'taskSummary']) assert.ok(html.includes(`id="${id}"`));
  assert.match(sw, /hyper-publish-v13/); assert.match(sw, /'\.\/upload-queue\.mjs'/); assert.match(sw, /'\.\/rebuild-status\.mjs'/); assert.match(sw, /'\.\/heic-preview\.mjs'/); assert.match(sw, /'\.\/photo-place\.mjs'/);
  assert.equal(/addAll\(SHELL\)/.test(sw), true); assert.equal(/SHELL=\[[^\]]*photo-heic/.test(sw), false, 'HEIC decoder must not be precached');
  assert.equal(sw.includes('receipts'), false); assert.equal(sw.includes("'./api"), false);
  assert.match(html, /script-src 'self' 'wasm-unsafe-eval'/, 'HEIC decoder needs WebAssembly compilation');
  assert.match(html, /connect-src 'self' https:\/\/nominatim\.openstreetmap\.org/, 'address lookup is the only external origin');
});

test('local Chrome: queue snapshots, real XHR bytes, merged build revisions, reconnect, retry and 320px layout', { skip: !enabled, timeout: 60000 }, async () => {
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || '/Users/hyper/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs');
  const albums = new Map(), writes = [];
  let releaseFirst, firstReceived;
  const firstArrived = new Promise(resolve => { firstReceived = resolve; });
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  let blockFirst = true, revision = 0, state = { requestedRevision: 0, publishedRevision: 0, status: 'idle', active: null };
  const json = (res, status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (path.startsWith('/api/')) {
        if (req.headers.authorization !== 'Bearer local-test-only') { json(res, 401, { message: 'denied' }); return; }
        if (path === '/api/check') { json(res, 200, { ok: true }); return; }
        if (path === '/api/rebuild' && req.method === 'GET') { json(res, 200, state); return; }
        if (path === '/api/rebuild/retry' && req.method === 'POST') { writes.push(['POST', path]); state = { ...state, status: 'queued', active: null }; json(res, 200, state); return; }
        if (path === '/api/albums' && req.method === 'GET') { json(res, 200, { albums: [...albums.values()].filter(album => album.config).map(album => ({ ...album, photos: [...album.photos.values()] })) }); return; }
        const parts = path.split('/'), slug = parts[3], file = parts[4];
        if (req.method === 'GET') {
          const album = albums.get(slug);
          if (!album?.config) { json(res, 404, { message: 'missing' }); return; }
          json(res, 200, { ...album, photos: [...album.photos.values()] }); return;
        }
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks), album = albums.get(slug) ?? { slug, photos: new Map() };
        writes.push([req.method, path]);
        if (file) {
          album.photos.set(file, { name: file, size: body.length, etag: '"photo"' }); albums.set(slug, album);
          if (blockFirst) { blockFirst = false; firstReceived(); await firstGate; }
          json(res, 200, { etag: '"photo"' }); return;
        }
        album.config = body.toString(); album.etag = `"config-${++revision}"`; albums.set(slug, album);
        state = { requestedRevision: revision, publishedRevision: 0, status: 'building', active: { id: 'one', revision: 1, updatedAt: new Date().toISOString() } };
        json(res, 200, { etag: album.etag, rebuild: { revision } }); return;
      }
      const name = path === '/publish/' ? 'index.html' : path.replace(/^\/publish\//, '');
      if (!/^[\w.-]+$/.test(name) || name.endsWith('.test.mjs')) { res.writeHead(404); res.end(); return; }
      const source = name === 'album-yaml.js' ? new URL('../../node_modules/js-yaml/dist/js-yaml.mjs', shell) : name === 'photo-exif.js' ? new URL('../../node_modules/exifr/dist/full.esm.mjs', shell) : name === 'photo-heic.js' ? new URL('../../node_modules/libheif-js/libheif-wasm/libheif-bundle.mjs', shell) : new URL(name, shell);
      const bytes = await readFile(source);
      res.writeHead(200, { 'Content-Type': name.endsWith('.html') ? 'text/html' : name.endsWith('.css') ? 'text/css' : /\.(mjs|js)$/.test(name) ? 'text/javascript' : 'application/octet-stream' }); res.end(bytes);
    } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' }), page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message)); page.on('dialog', dialog => dialog.accept());
  const connect = async () => {
    await page.locator('#cloudConnection').evaluate(node => { node.open = true; });
    await page.locator('#remember').uncheck(); await page.locator('#token').fill('local-test-only'); await page.locator('#connect').click();
    await page.waitForFunction(() => document.getElementById('connection').dataset.state === 'connected' && !document.getElementById('refreshAlbums').disabled);
  };
  const selectAlbum = async (name, title) => {
    await page.locator('#albumFiles').setInputFiles([{ name, mimeType: 'image/jpeg', buffer: Buffer.alloc(1024 * 1024, 3) }]);
    await page.waitForFunction(() => !document.getElementById('publish').disabled);
    await page.locator('#title').fill(title);
  };
  const check = async () => { await page.locator('#checkBuild').click(); await page.waitForFunction(() => !document.getElementById('checkBuild').disabled); };
  try {
    await page.goto(`${origin}/publish/`); await connect();
    await selectAlbum('第一张.jpg', '第一辑'); await page.locator('#publish').click(); await firstArrived;
    await page.waitForFunction(() => document.querySelector('.task-row progress')?.value === 100);
    assert.equal(await page.locator('#files').isDisabled(), false);
    assert.equal(await page.evaluate(() => { const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; }), true);
    await selectAlbum('第二张.jpg', '第二辑'); await page.locator('#publish').click();
    await page.waitForFunction(() => document.querySelectorAll('.task-row').length === 2);
    assert.match(await page.locator('.task-row').nth(1).innerText(), /等待上传 · 队列第 1 位/);
    assert.equal(writes.filter(([method]) => method === 'PUT').length, 1);
    await selectAlbum('第三张.jpg', '尚未提交的下一辑');
    releaseFirst();
    await page.waitForFunction(() => [...document.querySelectorAll('.task-row')].every(row => row.textContent.includes('修订')) && !document.getElementById('publish').disabled);
    assert.equal(await page.locator('#title').inputValue(), '尚未提交的下一辑');
    assert.equal(await page.locator('#photos .photo-name').innerText(), '第三张');
    const titles = [...albums.values()].map(album => load(album.config.match(/^---\n([\s\S]*?)\n---/)[1], { schema: CORE_SCHEMA }).title);
    assert.deepEqual(titles, ['第一辑', '第二辑']);
    await check();
    assert.match(await page.locator('.task-row').nth(0).innerText(), /当前批次 · 正在重建/);
    assert.match(await page.locator('.task-row').nth(1).innerText(), /下一合并批次 · 本页第 1 项/);
    assert.match(await page.locator('#buildQueue').innerText(), /下一合并批次：1 个修订/);
    const before = writes.length;
    state = { ...state, status: 'failed' }; await check(); await page.locator('#retryBuild').click();
    await page.waitForFunction(() => document.getElementById('buildStatus').textContent.includes('等待重建'));
    assert.deepEqual(writes.slice(before), [['POST', '/api/rebuild/retry']]);
    state = { ...state, publishedRevision: 2, status: 'live', active: null }; await check();
    await page.waitForFunction(() => [...document.querySelectorAll('.task-row')].every(row => row.dataset.stage === 'live'));
    const receiptText = await page.evaluate(() => sessionStorage.getItem('hyper-publish-receipts-v1'));
    assert.equal(receiptText.includes('local-test-only'), false); assert.equal(receiptText.includes('blob'), false);
    const announcement = await page.locator('#taskAnnouncement').innerText(); await check(); assert.equal(await page.locator('#taskAnnouncement').innerText(), announcement);
    await context.setOffline(true);
    await page.waitForFunction(() => document.getElementById('buildStatus').textContent.includes('状态未知'));
    assert.match(await page.locator('#buildStatus').innerText(), /状态未知/);
    assert.ok((await page.locator('.task-row').nth(0).innerText()).includes('状态未知'));
    await context.setOffline(false);
    await page.waitForFunction(() => !document.getElementById('checkBuild').disabled); await check();
    await page.locator('#cloudConnection').evaluate(node => { node.open = true; }); await page.locator('#disconnect').click();
    assert.match(await page.locator('#buildStatus').innerText(), /已断开/);
    await page.reload(); assert.equal(await page.locator('.task-row').count(), 2); assert.equal(await page.locator('#checkBuild').isDisabled(), true);
    await connect(); await check();
    for (const width of [320, 390, 768, 1440]) { await page.setViewportSize({ width, height: 900 }); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `overflow at ${width}`); }
    assert.deepEqual(errors, []);
  } finally { releaseFirst(); await browser.close(); await new Promise(resolve => server.close(resolve)); }
});

test('local Chrome: HEIC selection decodes a real preview and publishes the untouched original', { skip: !enabled, timeout: 60000 }, async () => {
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || '/Users/hyper/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs');
  const original = await readFile(new URL('./fixtures/phone.heic', import.meta.url));
  const uploaded = [];
  let configBody = '';
  const json = (res, status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (path.startsWith('/api/')) {
        if (req.headers.authorization !== 'Bearer local-test-only') { json(res, 401, { message: 'denied' }); return; }
        if (path === '/api/check') { json(res, 200, { ok: true }); return; }
        if (path === '/api/rebuild' && req.method === 'GET') { json(res, 200, { requestedRevision: 1, publishedRevision: 0, status: 'building', active: { id: 'one', revision: 1 } }); return; }
        const parts = path.split('/'), slug = parts[3], file = parts[4];
        if (req.method === 'GET') { json(res, 404, { message: 'missing' }); return; }
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        if (file) { uploaded.push({ file, type: req.headers['content-type'], body }); json(res, 200, { etag: '"photo"' }); return; }
        configBody = body.toString(); json(res, 200, { etag: '"config-1"', rebuild: { revision: 1 } }); return;
      }
      const name = path === '/publish/' ? 'index.html' : path.replace(/^\/publish\//, '');
      if (!/^[\w.-]+$/.test(name)) { res.writeHead(404); res.end(); return; }
      const source = name === 'album-yaml.js' ? new URL('../../node_modules/js-yaml/dist/js-yaml.mjs', shell) : name === 'photo-exif.js' ? new URL('../../node_modules/exifr/dist/full.esm.mjs', shell) : name === 'photo-heic.js' ? new URL('../../node_modules/libheif-js/libheif-wasm/libheif-bundle.mjs', shell) : new URL(name, shell);
      res.writeHead(200, { 'Content-Type': name.endsWith('.html') ? 'text/html' : name.endsWith('.css') ? 'text/css' : /\.(mjs|js)$/.test(name) ? 'text/javascript' : 'application/octet-stream' }); res.end(await readFile(source));
    } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' }), page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message)); page.on('dialog', dialog => dialog.accept());
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/publish/`);
    await page.locator('#cloudConnection').evaluate(node => { node.open = true; });
    await page.locator('#remember').uncheck(); await page.locator('#token').fill('local-test-only'); await page.locator('#connect').click();
    await page.waitForFunction(() => document.getElementById('connection').dataset.state === 'connected');
    await page.locator('#albumFiles').setInputFiles([{ name: '手机.heic', mimeType: 'image/heic', buffer: original }]);
    await page.waitForFunction(() => !document.getElementById('publish').disabled);
    await page.waitForFunction(() => { const img = document.querySelector('#photos .photo img'); return img && img.complete && img.naturalWidth > 0; }, { timeout: 30000 });
    assert.equal(await page.locator('#photos .photo img').getAttribute('alt'), '照片 1');
    assert.equal(await page.locator('#photos .photo-placeholder').count(), 0, 'HEIC must not leave a broken placeholder');
    const dimensions = await page.evaluate(() => { const img = document.querySelector('#photos .photo img'); return { w: img.naturalWidth, h: img.naturalHeight }; });
    assert.ok(dimensions.w > 0 && dimensions.h > 0);
    await page.locator('#title').fill('手机 HEIC 辑');
    await page.locator('#publish').click();
    await page.waitForFunction(() => document.querySelector('.task-row')?.textContent.includes('修订'));
    assert.equal(uploaded.length, 1);
    assert.equal(uploaded[0].file, '手机.heic');
    assert.deepEqual(uploaded[0].body, original, 'published bytes must equal the untouched HEIC original');
    assert.match(uploaded[0].type, /heic|heif|octet-stream/);
    assert.match(configBody, /手机\.heic/);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});

test('local Chrome: GPS photos resolve a detailed address into the published config', { skip: !enabled, timeout: 60000 }, async () => {
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || '/Users/hyper/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs');
  const gps = await readFile(new URL('./fixtures/gps.jpg', import.meta.url));
  const uploaded = [];
  let configBody = '';
  const json = (res, status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (path.startsWith('/api/')) {
        if (req.headers.authorization !== 'Bearer local-test-only') { json(res, 401, { message: 'denied' }); return; }
        if (path === '/api/check') { json(res, 200, { ok: true }); return; }
        if (path === '/api/rebuild' && req.method === 'GET') { json(res, 200, { requestedRevision: 1, publishedRevision: 0, status: 'building', active: { id: 'one', revision: 1 } }); return; }
        const parts = path.split('/'), slug = parts[3], file = parts[4];
        if (req.method === 'GET') { json(res, 404, { message: 'missing' }); return; }
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        if (file) { uploaded.push({ file, body }); json(res, 200, { etag: '"photo"' }); return; }
        configBody = body.toString(); json(res, 200, { etag: '"config-1"', rebuild: { revision: 1 } }); return;
      }
      const name = path === '/publish/' ? 'index.html' : path.replace(/^\/publish\//, '');
      if (!/^[\w.-]+$/.test(name)) { res.writeHead(404); res.end(); return; }
      const source = name === 'album-yaml.js' ? new URL('../../node_modules/js-yaml/dist/js-yaml.mjs', shell) : name === 'photo-exif.js' ? new URL('../../node_modules/exifr/dist/full.esm.mjs', shell) : name === 'photo-heic.js' ? new URL('../../node_modules/libheif-js/libheif-wasm/libheif-bundle.mjs', shell) : new URL(name, shell);
      res.writeHead(200, { 'Content-Type': name.endsWith('.html') ? 'text/html' : name.endsWith('.css') ? 'text/css' : /\.(mjs|js)$/.test(name) ? 'text/javascript' : 'application/octet-stream' }); res.end(await readFile(source));
    } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' }), page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message)); page.on('dialog', dialog => dialog.accept());
  let lookups = 0;
  await page.route('https://nominatim.openstreetmap.org/**', route => {
    lookups++;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ address: { country: '中国', country_code: 'cn', state: '上海市', city: '上海市', district: '长宁区', road: '娄山关路', house_number: '100' }, display_name: '娄山关路100号, 长宁区, 上海市, 中国' }) });
  });
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/publish/`);
    await page.locator('#cloudConnection').evaluate(node => { node.open = true; });
    await page.locator('#remember').uncheck(); await page.locator('#token').fill('local-test-only'); await page.locator('#connect').click();
    await page.waitForFunction(() => document.getElementById('connection').dataset.state === 'connected');
    await page.locator('#albumFiles').setInputFiles([
      { name: '定位.jpg', mimeType: 'image/jpeg', buffer: gps },
      { name: '无定位.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(1024, 7) },
    ]);
    await page.waitForFunction(() => !document.getElementById('publish').disabled);
    await page.waitForFunction(() => document.querySelector('.photo-place')?.textContent.includes('娄山关路100号'), { timeout: 20000 });
    assert.equal(await page.locator('[data-place]').count(), 1, 'photos without GPS show no place line');
    assert.equal(lookups, 1);
    await page.locator('#title').fill('定位辑');
    await page.locator('#publish').click();
    await page.waitForFunction(() => document.querySelector('.task-row')?.textContent.includes('修订'));
    assert.equal(uploaded.length, 2);
    assert.deepEqual(uploaded.find(u => u.file === '定位.jpg').body, gps, 'published bytes stay untouched');
    const meta = load(configBody.match(/^---\n([\s\S]*?)\n---/)[1], { schema: CORE_SCHEMA });
    const withGps = meta.resources.find(r => r.src === '定位.jpg');
    const withoutGps = meta.resources.find(r => r.src === '无定位.jpg');
    assert.equal(withGps.params.location, '上海市长宁区娄山关路100号');
    assert.deepEqual(withGps.params.coordinates, { lat: 31.2104, lon: 121.4237 });
    assert.equal(withoutGps.params.location, undefined, 'no location stored for the photo without GPS');
    assert.equal(withoutGps.params.coordinates, undefined);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});
