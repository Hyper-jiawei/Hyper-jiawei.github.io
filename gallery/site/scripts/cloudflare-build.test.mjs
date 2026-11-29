import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCloudflareBuild } from './cloudflare-build.mjs';
import { FakeBucket } from './r2-harness.mjs';
import { callback, status, tick } from '../../worker/rebuild-queue.mjs';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gallery-build-status-'));
  await fs.mkdir(path.join(root, 'dist'));
  return root;
}
const env = { BUILD_CALLBACK_SECRET: 'fixture-secret', CF_PAGES_URL: 'https://a0000001.life-hyper.pages.dev' };

test('the first production source build backfills saved albums through real deployment proof without album writes', async () => {
  const bucket = new FakeBucket(), env = { BUCKET: bucket, AUTH_TOKEN: 'publisher-test', BUILD_CALLBACK_SECRET: 'build-test', DEPLOY_HOOK: 'https://hooks.test/deploy' };
  const payload = { action: 'start', branch: 'main', deploymentUrl: 'https://a0000001.life-hyper.pages.dev' };
  const job = (await callback(env, payload)).result;
  assert.equal(job.revision, 1); assert.ok(job.id); assert.equal((await status(env)).status, 'building');
  await callback(env, { action: 'complete', id: job.id });
  await tick(env, { fetcher: async () => Response.json(job) });
  assert.equal((await status(env)).status, 'live'); assert.equal((await status(env)).publishedRevision, 1);
  assert.deepEqual((await callback(env, payload)).result, { id: null, revision: 0 });
  assert.equal(bucket.calls.length, 0);
});

test('build records its captured revision, reports completion only after artifacts, and cancels heartbeat', async () => {
  const root = await fixture(), reports = [], commands = [];
  let cancelled = false;
  try {
    await runCloudflareBuild({ root, env, request: async (url, options) => {
      assert.equal(new URL(url).pathname, '/api/rebuild/build');
      assert.equal(options.headers.authorization, 'Bearer fixture-secret');
      const report = JSON.parse(options.body); reports.push(report);
      if (report.action === 'complete') assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'dist/_publisher-build.json'))), { id: 'job-1', revision: 4 });
      return Response.json(report.action === 'start' ? { id: 'job-1', revision: 4 } : { ok: true });
    }, run: async (command, args) => commands.push(args), interval: () => 1, cancel: () => { cancelled = true; } });
    assert.deepEqual(reports.map(r => r.action), ['start', 'heartbeat', 'heartbeat', 'heartbeat', 'heartbeat', 'complete']);
    assert.deepEqual(reports.filter(r => r.stage).map(r => r.stage), ['reading', 'images', 'pages', 'assembling']);
    assert.equal(reports[0].deploymentUrl, env.CF_PAGES_URL);
    assert.equal(commands.length, 8);
    assert.equal(commands[0][0], 'scripts/fetch-r2-content.mjs');
    assert.ok((await fs.readFile(path.join(root, 'dist/_headers'), 'utf8')).includes('Cache-Control: no-store'));
    assert.ok(!(await fs.readFile(path.join(root, 'dist/_publisher-build.json'), 'utf8')).includes('fixture-secret'));
    assert.ok(cancelled);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('build errors report failure and cannot produce a live marker', async () => {
  const root = await fixture(), reports = [];
  try {
    await assert.rejects(runCloudflareBuild({ root, env, request: async (url, options) => {
      const body = JSON.parse(options.body); reports.push(body.action);
      return Response.json(body.action === 'start' ? { id: 'job-1', revision: 2 } : { ok: true });
    }, run: async () => { throw Error('build fixture failure'); }, interval: () => 1, cancel: () => {} }), /build fixture failure/);
    assert.deepEqual(reports, ['start', 'heartbeat', 'fail']);
    await assert.rejects(fs.access(path.join(root, 'dist/_publisher-build.json')));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('missing or rejected callback credentials stop the build rather than claiming status', async () => {
  await assert.rejects(runCloudflareBuild({ env: {} }), /Missing BUILD_CALLBACK_SECRET/);
  let commands = 0;
  await assert.rejects(runCloudflareBuild({ env, request: async () => new Response('', { status: 401 }), run: async () => commands++ }), /401/);
  assert.equal(commands, 0);
});

test('only a pending trigger confirmation is retried; a foreign active build stops before reading R2', async () => {
  let attempts = 0, commands = 0;
  await assert.rejects(runCloudflareBuild({ env, pause: async () => {}, request: async () => new Response('', { status: ++attempts < 3 ? 425 : 409 }), run: async () => commands++ }), /409/);
  assert.equal(attempts, 3); assert.equal(commands, 0);
});

test('ordinary source deployments without a queue job do not update a managed revision', async () => {
  const root = await fixture(), reports = [];
  try {
    await runCloudflareBuild({ root, env, request: async (url, options) => {
      reports.push(JSON.parse(options.body).action);
      return Response.json({ id: null, revision: 0 });
    }, run: async () => {}, interval: () => { throw Error('No heartbeat for an unclaimed build'); } });
    assert.deepEqual(reports, ['start']);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'dist/_publisher-build.json'))), { id: null, revision: 0 });
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
