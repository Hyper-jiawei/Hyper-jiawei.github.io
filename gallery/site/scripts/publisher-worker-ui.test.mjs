import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { FakeBucket, acceptedHook, deploymentIdentity } from './r2-harness.mjs';
import worker from '../../worker/storage-api.mjs';
import { tick, status } from '../../worker/rebuild-queue.mjs';

const shell = new URL('../public/publish/', import.meta.url);
test('Chrome publisher exercises real Worker upload queue, stage callbacks, verified deployment, retries and renaming', { skip: process.env.PUBLISHER_BROWSER_TEST !== '1', timeout: 90000 }, async () => {
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || '/Users/hyper/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs');
  const bucket = new FakeBucket(100);
  bucket.seed({ 'albums/existing/index.md': '---\ntitle: 旧专辑\ndate: "2026-11-25"\ncustom: keep\nresources:\n  - src: old.jpg\n    params:\n      cover: true\n---\n正文保留。\n', 'albums/existing/old.jpg': 'untouched original' });
  const albumWrites = () => bucket.writes().filter(call => call.key?.startsWith('albums/') || call.keys?.some(key => key.startsWith('albums/')));
  const env = { AUTH_TOKEN: 'local-test-only', BUILD_CALLBACK_SECRET: 'local-build-only', DEPLOY_HOOK: 'https://hooks.test/deploy', BUCKET: bucket };
  const request = (path, payload) => worker.fetch(new Request('https://api.test' + path, payload), env, { waitUntil() {} });
  const callback = payload => request('/api/rebuild/build', { method: 'POST', headers: { authorization: 'Bearer local-build-only', 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  let firstReceived, releaseFirst, blocked = true;
  const arrived = new Promise(resolve => { firstReceived = resolve; }), gate = new Promise(resolve => { releaseFirst = resolve; });
  const server = createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      if (pathname.startsWith('/api/')) {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        if (blocked && req.method === 'PUT' && /\.jpg$/.test(pathname)) { blocked = false; firstReceived(); await gate; }
        const response = await request(req.url, { method: req.method, headers: req.headers, ...(body.length ? { body } : {}) });
        res.writeHead(response.status, Object.fromEntries(response.headers)); res.end(Buffer.from(await response.arrayBuffer())); return;
      }
      const name = pathname === '/publish/' ? 'index.html' : pathname.replace(/^\/publish\//, '');
      if (!/^[\w.-]+$/.test(name)) { res.writeHead(404); res.end(); return; }
      const source = name === 'album-yaml.js' ? new URL('../../node_modules/js-yaml/dist/js-yaml.mjs', shell) : name === 'photo-exif.js' ? new URL('../../node_modules/exifr/dist/full.esm.mjs', shell) : name === 'photo-heic.js' ? new URL('../../node_modules/libheif-js/libheif-wasm/libheif-bundle.mjs', shell) : new URL(name, shell);
      res.writeHead(200, { 'content-type': name.endsWith('.html') ? 'text/html' : name.endsWith('.css') ? 'text/css' : /\.(mjs|js)$/.test(name) ? 'text/javascript' : 'application/octet-stream' }); res.end(await readFile(source));
    } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' }), page = await context.newPage(), errors = [];
  await context.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
  page.on('pageerror', error => errors.push(error.message)); page.on('dialog', dialog => dialog.accept());
  const check = async () => { await page.locator('#checkBuild').click(); await page.waitForFunction(() => !document.getElementById('checkBuild').disabled); };
  const select = async (name, title) => {
    await page.locator('#albumFiles').setInputFiles([{ name, mimeType: 'image/jpeg', buffer: Buffer.alloc(1024 * 1024, 3) }]);
    await page.waitForFunction(() => !document.getElementById('publish').disabled); await page.locator('#title').fill(title);
  };
  let time = Date.now(), production = false, immutable = false, deployments = 0;
  const clockTick = () => tick(env, { now: time, fetcher: async (url, options) => {
    if (options?.method === 'POST') return acceptedHook(++deployments);
    const state = await status(env), job = state.active ?? state.last;
    const enabled = String(url).includes('/_publisher-build.json') && (String(url).startsWith('https://life-hyper.pages.dev/') ? production : immutable);
    return Response.json(enabled ? { id: job?.id, revision: job?.revision } : {});
  } });
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/publish/`);
    await page.locator('#remember').uncheck(); await page.locator('#token').fill('local-test-only'); await page.locator('#connect').click();
    await page.waitForFunction(() => document.getElementById('connection').dataset.state === 'connected' && !document.getElementById('refreshAlbums').disabled);
    assert.match(await page.locator('#albumList').innerText(), /历史上传进度未记录/);
    await select('first.jpg', '第一辑'); await page.locator('#publish').click(); await arrived;
    await page.waitForFunction(() => document.querySelector('.task-row progress')?.value === 100);
    assert.match(await page.locator('.task-row').innerText(), /已传 1.00 \/ 1.00 MiB/);
    await select('second.jpg', '第二辑'); await page.locator('#publish').click();
    assert.match(await page.locator('.task-row').nth(1).innerText(), /队列第 1 位/);
    assert.equal(albumWrites().length, 0);
    await select('next.jpg', '下一辑未提交'); releaseFirst();
    await page.waitForFunction(() => [...document.querySelectorAll('.task-row')].every(row => row.textContent.includes('修订')) && !document.getElementById('publish').disabled);
    assert.equal(await page.locator('#title').inputValue(), '下一辑未提交');
    assert.equal((await status(env)).requestedRevision, 2);
    await clockTick();
    assert.equal((await callback({ action: 'start', deploymentUrl: 'https://main.life-hyper.pages.dev' })).status, 400);
    assert.equal((await callback({ action: 'start', deploymentUrl: 'https://a0000002.life-hyper.pages.dev' })).status, 409);
    const startResponse = await callback({ action: 'start', deploymentUrl: 'https://a0000001.life-hyper.pages.dev' });
    assert.equal(startResponse.status, 200);
    const start = await startResponse.json();
    assert.equal(start.revision, 2);
    for (const [stage, label] of [['reading', '读取已保存'], ['images', '处理照片'], ['pages', '生成图库'], ['assembling', '组装部署']]) {
      assert.equal((await callback({ action: 'heartbeat', id: start.id, stage })).status, 200); await check(); assert.ok((await page.locator('#buildStatus').innerText()).includes(label));
    }
    await page.locator('#publish').click();
    await page.waitForFunction(() => document.querySelectorAll('.task-row').length === 3 && document.querySelectorAll('.task-row')[2].textContent.includes('修订 3'));
    await check(); assert.match(await page.locator('.task-row').nth(2).innerText(), /下一合并批次/);
    assert.equal((await callback({ action: 'complete', id: start.id })).status, 200); await check();
    assert.equal(await page.locator('.task-row').nth(0).getAttribute('data-stage'), 'deploying');
    immutable = true; await clockTick(); await check();
    assert.equal(await page.locator('.task-row').nth(0).getAttribute('data-stage'), 'deploying');
    production = true; await clockTick(); await check();
    assert.equal(await page.locator('.task-row').nth(0).getAttribute('data-stage'), 'live');
    assert.equal(await page.locator('.task-row').nth(1).getAttribute('data-stage'), 'live');
    assert.equal(await page.locator('.task-row').nth(2).getAttribute('data-stage'), 'queued');
    production = immutable = false;
    time += 1; await clockTick(); await check();
    assert.equal((await status(env)).publishedRevision, 0);
    assert.equal((await status(env)).requestedRevision, 3, 'production mismatch reuses the pending revision');
    assert.notEqual(await page.locator('.task-row').nth(0).getAttribute('data-stage'), 'live');
    assert.notEqual(await page.locator('.task-row').nth(1).getAttribute('data-stage'), 'live');
    assert.ok(!(await page.locator('#buildStatus').innerText()).includes('已上线'));
    for (let attempt = 1; attempt <= 3; attempt++) {
      time += 6 * 60_000; await clockTick();
      assert.equal((await callback({ action: 'start', deploymentUrl: 'https://a0000001.life-hyper.pages.dev' })).status, 409, 'late deployment cannot steal the retry batch');
      const started = await callback({ action: 'start', deploymentUrl: deploymentIdentity(attempt + 1).deploymentUrl });
      assert.equal(started.status, 200);
      const job = await started.json();
      assert.ok(job.id); assert.equal((await callback({ action: 'fail', id: job.id })).status, 200);
    }
    await check(); assert.equal((await status(env)).status, 'failed');
    const beforeRetry = albumWrites().length; await page.locator('#retryBuild').click();
    await page.waitForFunction(() => document.getElementById('buildStatus').textContent.includes('等待重建'));
    assert.equal(albumWrites().length, beforeRetry);
    await page.locator('.album-row').filter({ hasText: '旧专辑' }).getByRole('button', { name: '编辑专辑' }).click();
    await page.waitForFunction(() => document.getElementById('title').value === '旧专辑' && !document.getElementById('publish').disabled);
    await page.locator('#title').fill('重新命名'); const beforeRename = albumWrites().length;
    await page.locator('#publish').click(); await page.waitForFunction(() => document.querySelectorAll('.task-row').length === 4 && document.querySelectorAll('.task-row')[3].textContent.includes('修订 4'));
    assert.deepEqual(albumWrites().slice(beforeRename).map(call => [call.method, call.key]), [['PUT', 'albums/existing/index.md']]);
    assert.ok(bucket.text('albums/existing/index.md').includes('重新命名')); assert.ok(bucket.text('albums/existing/index.md').includes('custom: keep')); assert.ok(bucket.text('albums/existing/index.md').includes('正文保留。'));
    assert.equal(bucket.text('albums/existing/old.jpg'), 'untouched original');
    await check();
    for (const width of [320, 390, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 }); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `overflow at ${width}`);
      if (process.env.PUBLISHER_SCREENSHOTS && [390, 1440].includes(width)) await page.screenshot({ path: `${process.env.PUBLISHER_SCREENSHOTS}/rebuild-worker-${width}.png`, fullPage: true });
    }
    assert.deepEqual(errors, []);
    assert.equal((await request('/api/rebuild')).status, 401);
    assert.equal((await request('/api/rebuild/build', { method: 'POST', headers: { authorization: 'Bearer local-test-only' }, body: '{}' })).status, 401);
  } finally { releaseFirst(); await browser.close(); await new Promise(resolve => server.close(resolve)); }
});
