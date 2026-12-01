import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/storage-api.mjs';
import { STATE_KEY, PRODUCTION_MARKER, TIMEOUTS, enqueue, status, retry, callback, tick } from '../../worker/rebuild-queue.mjs';
import { FakeBucket, acceptedHook, deploymentIdentity } from './r2-harness.mjs';

const NOW = Date.parse('2026-11-25T10:00:00Z');
const DEPLOYMENT = 'https://a0000001.life-hyper.pages.dev';
const SECOND_DEPLOYMENT = 'https://a0000002.life-hyper.pages.dev';
const stored = env => JSON.parse(env.BUCKET.text(STATE_KEY));
const config = '---\ntitle: "private album title"\n---\n';
function fixture(extra = {}) {
  const bucket = new FakeBucket();
  const env = { BUCKET: bucket, AUTH_TOKEN: 'publisher-secret', BUILD_CALLBACK_SECRET: 'dedicated-build-secret', DEPLOY_HOOK: 'https://hooks.test/deploy/sensitive-hook-token', ...extra };
  const calls = [];
  let deployments = 0;
  const fetcher = async (url, options) => {
    calls.push({ url, options });
    if (options?.method === 'POST') return acceptedHook(++deployments);
    const last = bucket.text(STATE_KEY) && stored(env).last;
    if (url === PRODUCTION_MARKER && last?.status === 'live') return Response.json({ id: last.id, revision: last.revision });
    return new Response('missing', { status: 404 });
  };
  const run = (time = NOW, fetch = fetcher) => tick(env, { now: time, fetcher: fetch });
  const request = (path, { token = env.AUTH_TOKEN, ...options } = {}) => worker.fetch(new Request('https://worker.test' + path, { ...options, headers: { authorization: `Bearer ${token}`, ...options.headers } }), env, { waitUntil() { throw Error('Fetch must not schedule work'); } });
  return { bucket, env, calls, fetcher, run, request };
}
const start = (env, now = NOW, deploymentUrl = env.BUCKET.text(STATE_KEY) && stored(env).active?.deploymentUrl || DEPLOYMENT) => callback(env, { action: 'start', deploymentUrl }, now);
const action = (env, type, id, now = NOW) => callback(env, { action: type, id }, now);
const hookCalls = calls => calls.filter(c => c.options.method === 'POST');
function markers(job, { immutable = true, production = true, immutableRevision = job.revision, productionRevision = job.revision } = {}, calls = []) {
  return async (url, options) => {
    calls.push({ url, options });
    const isProduction = url === PRODUCTION_MARKER;
    if (!(isProduction ? production : immutable)) return new Response('missing', { status: 404 });
    return Response.json({ id: job.id, revision: isProduction ? productionRevision : immutableRevision });
  };
}

test('rapid concurrent enqueues merge and only cron sends one opaque-id hook', async () => {
  const { env, bucket, run, calls } = fixture();
  const results = await Promise.all(Array.from({ length: 24 }, () => enqueue(env, NOW)));
  assert.deepEqual(results.map(r => r.revision).sort((a, b) => a - b), Array.from({ length: 24 }, (_, i) => i + 1));
  assert.equal(calls.length, 0);
  await run();
  const state = await status(env);
  assert.equal(state.requestedRevision, 24); assert.equal(state.publishedRevision, 0);
  assert.equal(state.active.revision, 24); assert.match(state.active.id, /^[0-9a-f-]{36}$/);
  assert.equal(stored(env).active.deploymentUrl, DEPLOYMENT, 'successful hook binds the immutable URL before start');
  assert.equal(stored(env).active.status, 'queued');
  assert.equal(hookCalls(calls).length, 1);
  assert.equal(bucket.calls.length, 0);
  for (const call of bucket.queueCalls.filter(c => c.method === 'PUT')) {
    assert.ok(call.options.onlyIf instanceof Headers);
    assert.ok(call.options.onlyIf.has('if-match') || call.options.onlyIf.get('if-none-match') === '*');
  }
});

test('overlapping CAS claims and a commit during hook dispatch preserve the newest revision', async () => {
  const { env, bucket } = fixture(); await enqueue(env, NOW);
  let posts = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const fetcher = async (url, options) => {
    if (options.method === 'POST') { posts++; await gate; return acceptedHook(posts); }
    return new Response('', { status: 404 });
  };
  const runs = Array.from({ length: 16 }, () => tick(env, { now: NOW, fetcher }));
  await enqueue(env, NOW + 1);
  release(); await Promise.all(runs);
  assert.equal(posts, 1);
  const state = await status(env);
  assert.equal(state.requestedRevision, 2); assert.ok(state.active);
  assert.equal(bucket.objects.size, 0);
});

test('start captures latest request before R2 read; later publish remains pending until another build is live', async () => {
  const { env, run, calls } = fixture();
  await enqueue(env, NOW); await run();
  await enqueue(env, NOW + 1);
  const claimed = (await start(env, NOW + 2)).result;
  assert.equal(claimed.revision, 2);
  assert.equal((await status(env)).status, 'building');
  await enqueue(env, NOW + 3);
  await action(env, 'complete', claimed.id, NOW + 4);
  assert.equal((await status(env)).status, 'deploying');
  await run(NOW + 5, markers(claimed, { production: false }));
  assert.equal((await status(env)).publishedRevision, 0);
  await run(NOW + 6, markers(claimed));
  let state = await status(env);
  assert.equal(state.publishedRevision, 2); assert.equal(state.requestedRevision, 3);
  assert.equal(state.status, 'queued'); assert.equal(state.active, null); assert.equal(state.last.id, claimed.id);
  await run(NOW + 7);
  state = await status(env); assert.equal(state.active.revision, 3); assert.notEqual(state.active.id, claimed.id);
  assert.equal(hookCalls(calls).length, 2);
  assert.equal(stored(env).active.deploymentUrl, SECOND_DEPLOYMENT);
  const beforeLateStart = env.BUCKET.text(STATE_KEY);
  assert.equal((await start(env, NOW + 8, DEPLOYMENT)).code, 409, 'late deployment cannot claim next queued job');
  assert.equal(env.BUCKET.text(STATE_KEY), beforeLateStart);
  const next = (await start(env, NOW + 9, SECOND_DEPLOYMENT)).result;
  await action(env, 'complete', next.id, NOW + 10);
  await run(NOW + 11, markers(claimed));
  assert.equal((await status(env)).publishedRevision, 2, 'old production marker cannot publish new revision');
  await run(NOW + 12, markers(next));
  state = await status(env); assert.equal(state.status, 'live'); assert.equal(state.publishedRevision, 3);
});

test('status/retry/callback use separate exact bearer credentials and denied requests cause zero bucket access', async () => {
  const { bucket, request, env } = fixture();
  for (const token of ['', 'wrong', env.BUILD_CALLBACK_SECRET]) {
    for (const [path, method] of [['/api/rebuild', 'GET'], ['/api/rebuild/retry', 'POST']]) {
      assert.equal((await request(path, { method, token })).status, 401);
    }
  }
  for (const token of ['', 'wrong', env.AUTH_TOKEN, env.BUILD_CALLBACK_SECRET + '-suffix']) {
    assert.equal((await request('/api/rebuild/build', { method: 'POST', token, body: JSON.stringify({ action: 'start', deploymentUrl: DEPLOYMENT }) })).status, 401);
  }
  assert.equal(bucket.calls.length + bucket.queueCalls.length, 0);
  const empty = await request('/api/rebuild');
  assert.equal(empty.headers.get('cache-control'), 'no-store');
  assert.equal((await empty.json()).status, 'idle');
});

test('missing hook or dedicated secret persists visible failure without losing successful upload/deletion', async () => {
  for (const extra of [{ DEPLOY_HOOK: undefined }, { BUILD_CALLBACK_SECRET: undefined }, { BUILD_CALLBACK_SECRET: 'publisher-secret' }, { BUILD_CALLBACK_SECRET: 'r2-secret', R2_SECRET_ACCESS_KEY: 'r2-secret' }, { BUILD_CALLBACK_SECRET: 'r2-key', R2_ACCESS_KEY_ID: 'r2-key' }]) {
    const { env, request, bucket, run, calls } = fixture(extra);
    const response = await request('/api/albums/private-slug', { method: 'PUT', headers: { 'if-match': '*' }, body: config });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.ok, true); assert.equal(data.rebuild.revision, 1); assert.equal(data.rebuild.status, 'failed');
    assert.match(data.rebuild.error, /DEPLOY_HOOK.*BUILD_CALLBACK_SECRET/);
    assert.equal((await status(env)).status, 'failed');
    if (env.DEPLOY_HOOK) assert.equal((await request('/api/rebuild/build', { method: 'POST', token: env.BUILD_CALLBACK_SECRET, body: JSON.stringify({ action: 'start', deploymentUrl: DEPLOYMENT }) })).status, 401);
    await run(); assert.equal(calls.length, 0);
    const retried = await request('/api/rebuild/retry', { method: 'POST' });
    assert.equal(retried.status, 503);
    const deleted = await request('/api/albums/private-slug', { method: 'DELETE' });
    assert.equal(deleted.status, 200); assert.equal((await deleted.json()).rebuild.revision, 2);
    assert.equal(bucket.text('albums/private-slug/index.md'), undefined);
    env.DEPLOY_HOOK = 'https://hooks.test/deploy'; env.BUILD_CALLBACK_SECRET = 'new-dedicated-secret';
    assert.equal((await retry(env, NOW)).code, 200);
    await run(); assert.equal(hookCalls(calls).length, 1);
  }
});

test('configuration disappearing after enqueue is a durable failed state', async () => {
  const { env, run, calls } = fixture();
  await enqueue(env, NOW); delete env.BUILD_CALLBACK_SECRET;
  await run(); assert.equal((await status(env)).status, 'failed'); assert.equal(calls.length, 0);
});

test('transient enqueue failure persists a failed revision; total outage is explicit and never rejects saved content', async () => {
  const { env, request, bucket } = fixture();
  let errors = 1;
  bucket.hook = (method, key) => { if (key === STATE_KEY && errors-- > 0) throw Error('secret internal failure'); };
  const first = await request('/api/albums/a', { method: 'PUT', headers: { 'if-match': '*' }, body: config });
  assert.equal(first.status, 200);
  const data = await first.json(); assert.equal(data.rebuild.revision, 1); assert.equal(data.rebuild.status, 'failed');
  assert.equal((await status(env)).requestedRevision, 1); assert.equal((await status(env)).status, 'failed');
  bucket.hook = (method, key) => { if (key === STATE_KEY) throw Error(env.DEPLOY_HOOK); };
  const second = await request('/api/albums/b', { method: 'PUT', headers: { 'if-match': '*' }, body: config });
  assert.equal(second.status, 200);
  assert.deepEqual((await second.json()).rebuild, { revision: null, status: 'failed', error: '内容已保存，但发布排队失败；请重新保存配置以排队，无需重传原图' });
  assert.equal(bucket.text('albums/b/index.md'), config);
  bucket.hook = null;
});

test('non-2xx hooks get at most three attempts with backoff and require manual retry after exhaustion', async () => {
  const { env, bucket } = fixture(); await enqueue(env, NOW);
  let posts = 0;
  const rejected = async () => { posts++; return new Response('sensitive upstream log', { status: 503 }); };
  const run = time => tick(env, { now: time, fetcher: rejected });
  await run(NOW);
  let state = await status(env); assert.equal(state.status, 'queued'); assert.equal(state.active, null); assert.equal(state.attempts, 1);
  await run(NOW + 59_999); assert.equal(posts, 1);
  await run(NOW + 60_000); assert.equal(posts, 2); assert.equal((await status(env)).attempts, 2);
  await run(NOW + 359_999); assert.equal(posts, 2);
  await run(NOW + 360_000); assert.equal(posts, 3);
  state = await status(env); assert.equal(state.status, 'failed'); assert.equal(state.attempts, 3); assert.equal(state.last.status, 'failed');
  await run(NOW + TIMEOUTS.queued * 2); assert.equal(posts, 3);
  const before = bucket.objects;
  assert.equal((await retry(env, NOW + 360_001)).code, 200);
  assert.equal((await status(env)).requestedRevision, 1); assert.equal((await status(env)).attempts, 0);
  await run(NOW + 360_002); assert.equal(posts, 4); assert.equal(bucket.objects, before); assert.equal(bucket.calls.length, 0);
});

test('ambiguous network error preserves active through conservative timeout and polls instead of retriggering', async () => {
  const { env } = fixture(); await enqueue(env, NOW);
  let posts = 0, polls = 0;
  const network = async (url, options) => {
    if (options.method === 'POST') { posts++; throw Error('network failure ' + env.DEPLOY_HOOK); }
    polls++; return new Response('', { status: 404 });
  };
  await tick(env, { now: NOW, fetcher: network });
  const id = (await status(env)).active.id;
  assert.match((await status(env)).error, /未确认/);
  const beforeStart = env.BUCKET.text(STATE_KEY);
  assert.equal((await start(env, NOW + 1, DEPLOYMENT)).code, 425);
  assert.equal(env.BUCKET.text(STATE_KEY), beforeStart, 'ambiguous hook cannot be claimed by any deployment');
  assert.ok(!stored(env).active.deploymentUrl);
  for (const type of ['heartbeat', 'complete', 'fail']) assert.equal((await action(env, type, id, NOW + 2)).code, 409);
  for (const time of [NOW + 60_000, NOW + 20 * 60_000, NOW + TIMEOUTS.queued - 1]) {
    await tick(env, { now: time, fetcher: network });
    assert.equal((await status(env)).active.id, id);
  }
  assert.equal((await retry(env, NOW + 1000)).code, 409);
  assert.equal(posts, 1); assert.equal(polls, 3);
  await tick(env, { now: NOW + TIMEOUTS.queued, fetcher: network });
  assert.equal((await status(env)).status, 'queued'); assert.equal((await status(env)).active, null);
  await tick(env, { now: NOW + TIMEOUTS.queued + 1, fetcher: network }); assert.equal(posts, 1);
  await tick(env, { now: NOW + TIMEOUTS.queued + 60_000, fetcher: network }); assert.equal(posts, 2);
  assert.ok(!JSON.stringify(await status(env)).includes(env.DEPLOY_HOOK));
});

test('accepted hooks with missing, malformed or unreadable identities stay unbound and cannot be claimed', async () => {
  const invalid = [
    () => new Response('accepted'),
    () => new Response('{not JSON'),
    () => Response.json({ success: true }),
    () => Response.json({ success: true, result: {} }),
    () => Response.json({ success: true, result: { id: null } }),
    () => Response.json({ success: true, result: { id: 123 } }),
    () => Response.json({ success: true, result: { id: 'a0000001' } }),
    () => Response.json({ success: true, result: { id: 'a0000001-0000-4000-8000-00000000000g' } }),
    () => Response.json({ success: true, result: { id: deploymentIdentity().id + '-suffix' } }),
    () => Response.json({ success: true, result: { id: 'private build logs ' + DEPLOYMENT } }),
    () => { const response = acceptedHook(); response.json = async () => { throw Error('private response body failure'); }; return response; },
  ];
  for (const response of invalid) {
    const { env, bucket } = fixture(); await enqueue(env, NOW);
    let posts = 0;
    const fetcher = async (url, options) => {
      if (options?.method === 'POST') { posts++; return response(); }
      return new Response('missing', { status: 404 });
    };
    await tick(env, { now: NOW, fetcher });
    const state = await status(env), before = bucket.text(STATE_KEY);
    assert.equal(state.status, 'queued'); assert.ok(state.active); assert.equal(state.attempts, 1);
    assert.match(state.error, /未确认/); assert.ok(!stored(env).active.deploymentUrl);
    for (const deploymentUrl of [DEPLOYMENT, SECOND_DEPLOYMENT]) assert.equal((await start(env, NOW + 1, deploymentUrl)).code, 425);
    assert.equal(bucket.text(STATE_KEY), before);
    assert.equal((await retry(env, NOW + 2)).code, 409);
    await tick(env, { now: NOW + 60_000, fetcher });
    assert.equal(posts, 1); assert.equal((await status(env)).active.id, state.active.id);
    const persisted = bucket.text(STATE_KEY) + JSON.stringify(await status(env));
    for (const secret of [env.DEPLOY_HOOK, 'private build logs', 'private response body failure']) assert.ok(!persisted.includes(secret));
  }
});

test('start returns HTTP 425 until accepted hook response JSON has been parsed and bound', async () => {
  const { env, bucket, request } = fixture(); await enqueue(env, NOW);
  let entered, release;
  const parsing = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const response = acceptedHook();
  const json = response.json.bind(response);
  response.json = async () => { entered(); await gate; return json(); };
  const running = tick(env, { now: NOW, fetcher: async () => response });
  await parsing;
  try {
    const before = bucket.text(STATE_KEY);
    const pending = await request('/api/rebuild/build', { method: 'POST', token: env.BUILD_CALLBACK_SECRET, body: JSON.stringify({ action: 'start', deploymentUrl: DEPLOYMENT }) });
    assert.equal(pending.status, 425); assert.equal((await pending.json()).id, undefined);
    assert.equal((await start(env, NOW + 1, SECOND_DEPLOYMENT)).code, 425);
    assert.equal(bucket.text(STATE_KEY), before);
  } finally { release(); await running; }
  assert.equal(stored(env).active.deploymentUrl, DEPLOYMENT);
  assert.equal((await start(env, NOW + 2, SECOND_DEPLOYMENT)).code, 409);
  const claimed = await start(env, NOW + 3, DEPLOYMENT);
  assert.equal(claimed.code, 200); assert.ok(claimed.result.id);
});

test('start is single-use, validates immutable Pages URL, and invalid callbacks do not write', async () => {
  const { env, run, request, bucket } = fixture(); await enqueue(env, NOW); await run();
  const before = bucket.queueCalls.filter(c => c.method === 'PUT').length;
  for (const deploymentUrl of ['https://evil.test', 'https://life-hyper.pages.dev', 'https://main.life-hyper.pages.dev', 'https://preview.life-hyper.pages.dev', 'https://abc-123.life-hyper.pages.dev', 'https://a000001.life-hyper.pages.dev', 'https://a00000001.life-hyper.pages.dev', 'https://a000000g.life-hyper.pages.dev', 'https://A0000001.life-hyper.pages.dev', 'http://a0000001.life-hyper.pages.dev', DEPLOYMENT + '/', DEPLOYMENT + '/x', DEPLOYMENT + '?x', DEPLOYMENT + '#x', DEPLOYMENT + '\n', 'https://a0000001.life-hyper.pages.dev.evil.test', 'https://user@a0000001.life-hyper.pages.dev', 'https://a0000001.life-hyper.pages.dev:443', null]) {
    assert.equal((await start(env, NOW, deploymentUrl)).code, 400);
  }
  assert.equal((await callback(env, { action: 'unknown' }, NOW)).code, 400);
  assert.equal((await callback(env, { action: 'heartbeat' }, NOW)).code, 400);
  const malformed = await request('/api/rebuild/build', { method: 'POST', token: env.BUILD_CALLBACK_SECRET, body: '{not JSON' });
  assert.equal(malformed.status, 400);
  assert.equal(bucket.queueCalls.filter(c => c.method === 'PUT').length, before);
  const beforeMismatch = bucket.text(STATE_KEY);
  assert.equal((await start(env, NOW, SECOND_DEPLOYMENT)).code, 409);
  assert.equal(bucket.text(STATE_KEY), beforeMismatch, 'a wrong immutable URL cannot steal the queued job');
  const starts = await Promise.all(Array.from({ length: 12 }, () => start(env)));
  assert.equal(starts.filter(r => r.code === 200 && r.result.id).length, 1);
  assert.equal(starts.filter(r => r.code === 409).length, 11);
  for (const deploymentUrl of [DEPLOYMENT, SECOND_DEPLOYMENT]) assert.equal((await start(env, NOW, deploymentUrl)).code, 409);
  const result = await request('/api/rebuild/build', { method: 'POST', token: env.BUILD_CALLBACK_SECRET, body: JSON.stringify({ action: 'heartbeat', id: (await status(env)).active.id }) });
  assert.deepEqual(await result.json(), { ok: true });
  await action(env, 'complete', (await status(env)).active.id, NOW);
  for (const deploymentUrl of [DEPLOYMENT, SECOND_DEPLOYMENT]) assert.equal((await start(env, NOW, deploymentUrl)).code, 409);
  const unmanaged = fixture();
  const noActive = await unmanaged.request('/api/rebuild/build', { method: 'POST', token: unmanaged.env.BUILD_CALLBACK_SECRET, body: JSON.stringify({ action: 'start', deploymentUrl: DEPLOYMENT }) });
  assert.equal(noActive.status, 200); assert.deepEqual(await noActive.json(), { id: null, revision: 0 });
  assert.deepEqual((await start(unmanaged.env)).result, { id: null, revision: 0 });
  assert.equal(unmanaged.bucket.queueCalls.filter(c => c.method === 'PUT').length, 0);
});

test('failed build is unresolved and manual retry never reads or writes originals; stale callbacks cannot affect a newer job', async () => {
  const { env, run, bucket, request } = fixture();
  bucket.seed({ 'albums/kept/original.jpg': 'untouched original' });
  await enqueue(env, NOW); await run(); const old = (await start(env)).result;
  assert.equal((await action(env, 'fail', old.id)).code, 200);
  assert.equal((await status(env)).status, 'queued'); assert.equal((await status(env)).publishedRevision, 0);
  await enqueue(env, NOW + 1); await run(NOW + 2);
  assert.equal((await status(env)).status, 'queued');
  const response = await request('/api/rebuild/retry', { method: 'POST' }); assert.equal(response.status, 200);
  await run(NOW + 3); const current = (await start(env, NOW + 4, SECOND_DEPLOYMENT)).result;
  for (const type of ['heartbeat', 'complete', 'fail']) assert.equal((await action(env, type, old.id, NOW + 5)).code, 409);
  assert.equal((await status(env)).active.id, current.id); assert.equal((await status(env)).status, 'building');
  assert.equal((await action(env, 'complete', current.id, NOW + 6)).code, 200);
  assert.equal((await action(env, 'heartbeat', current.id, NOW + 7)).code, 409);
  assert.equal((await action(env, 'complete', current.id, NOW + 8)).code, 200);
  await run(NOW + 9, markers(current));
  assert.equal((await status(env)).publishedRevision, 2);
  const writeCount = bucket.queueCalls.filter(c => c.method === 'PUT').length;
  assert.equal((await retry(env, NOW + 10)).code, 200);
  assert.equal(bucket.queueCalls.filter(c => c.method === 'PUT').length, writeCount);
  for (const type of ['heartbeat', 'complete', 'fail']) assert.equal((await action(env, type, current.id, NOW + 11)).code, 409);
  assert.equal(bucket.calls.length, 0); assert.equal(bucket.text('albums/kept/original.jpg'), 'untouched original');
});

test('heartbeat and state-specific conservative timeouts keep long Pages builds alive', async () => {
  for (const phase of ['queued', 'building', 'deploying']) {
    const { env, run } = fixture(); await enqueue(env, NOW); await run();
    const id = (await status(env)).active.id;
    if (phase !== 'queued') await start(env, NOW);
    if (phase === 'deploying') await action(env, 'complete', id, NOW);
    const missing = async () => new Response('', { status: 404 });
    await run(NOW + TIMEOUTS[phase] - 1, missing); assert.ok((await status(env)).active);
    if (phase === 'building') {
      await action(env, 'heartbeat', id, NOW + TIMEOUTS.building - 1);
      await run(NOW + TIMEOUTS.building + 1, missing); assert.ok((await status(env)).active);
      await run(NOW + 2 * TIMEOUTS.building - 1, missing);
    } else await run(NOW + TIMEOUTS[phase], missing);
    assert.equal((await status(env)).status, 'queued'); assert.equal((await status(env)).active, null);
  }
});

test('production matching marker is the only live proof; immutable marker or hook/complete alone never suffice', async () => {
  const { env, run } = fixture(); await enqueue(env, NOW); await run();
  assert.equal((await status(env)).publishedRevision, 0);
  const job = (await start(env)).result; await action(env, 'complete', job.id);
  assert.equal((await status(env)).publishedRevision, 0);
  for (const options of [{ production: false }, { immutable: false }, { productionRevision: 0 }, { immutableRevision: 0 }]) {
    await run(NOW + 1, markers(job, options));
    assert.equal((await status(env)).publishedRevision, 0); assert.equal((await status(env)).status, 'deploying');
  }
  const polls = [];
  await run(NOW + 2, markers(job, {}, polls));
  assert.equal((await status(env)).status, 'live');
  assert.deepEqual(polls.map(p => p.url), [DEPLOYMENT + '/_publisher-build.json', PRODUCTION_MARKER]);
  assert.ok(polls.every(p => p.options.cache === 'no-store' && p.options.redirect === 'manual'));
});

test('Worker outbound hook and marker requests use supported manual redirects', async () => {
  const { env, run, fetcher } = fixture();
  const calls = [];
  const runtime = async (url, options, response) => {
    assert.equal(options.redirect, 'manual');
    calls.push({ url, options });
    return response ? response(url, options) : fetcher(url, options);
  };
  await enqueue(env, NOW); await run(NOW, runtime);
  const job = (await start(env)).result; await action(env, 'complete', job.id);
  await run(NOW + 1, (url, options) => runtime(url, options, markers(job)));
  assert.equal((await status(env)).status, 'live');
  assert.equal(calls.length, 3);
});

test('redirects cannot trigger a rebuild or serve as production proof', async () => {
  const rejected = fixture(); await enqueue(rejected.env, NOW);
  const hookCalls = [];
  await rejected.run(NOW, async (url, options) => {
    hookCalls.push({ url, options });
    assert.equal(options.redirect, 'manual');
    return new Response('', { status: 302, headers: { location: 'https://elsewhere.test/' } });
  });
  assert.equal(hookCalls.length, 1);
  assert.equal((await status(rejected.env)).active, null);
  assert.match((await status(rejected.env)).error, /构建触发失败/);
  const { env, run } = fixture(); await enqueue(env, NOW); await run();
  const job = (await start(env)).result; await action(env, 'complete', job.id);
  const polls = [];
  await run(NOW + 1, async (url, options) => {
    polls.push({ url, options });
    assert.equal(options.redirect, 'manual');
    return Response.json(job, { status: 302, headers: { location: 'https://elsewhere.test/' } });
  });
  assert.equal(polls.length, 2);
  assert.equal((await status(env)).publishedRevision, 0);
  assert.equal((await status(env)).status, 'deploying');
});

test('late verified deployment recovers after timeout without discarding newer or confirmed work', async () => {
  for (const phase of ['waiting', 'unbound', 'newer-unbound', 'confirmed', 'building']) {
    const { env, run, bucket } = fixture(); await enqueue(env, NOW); await run();
    const job = (await start(env)).result; await action(env, 'complete', job.id);
    const expired = NOW + TIMEOUTS.deploying + 1;
    await run(expired);
    assert.equal(stored(env).last.status, 'failed');
    if (phase === 'newer-unbound') await enqueue(env, expired + 1);
    if (phase !== 'waiting') {
      if (phase.includes('unbound')) await run(expired + 60_000, async () => new Response('network unavailable', { status: 200 }));
      else await run(expired + 60_000);
      if (phase === 'building') await start(env, expired + 60_000);
    }
    const current = (await status(env)).active;
    await run(expired + 60_001, markers(job));
    const state = await status(env);
    assert.equal(state.publishedRevision, 1, phase);
    assert.equal(stored(env).productionVerified, true, phase);
    assert.equal(state.last.status, 'live', phase);
    if (['waiting', 'unbound'].includes(phase)) {
      assert.equal(state.active, null, phase); assert.equal(state.status, 'live', phase);
      assert.equal(state.attempts, 0); assert.equal(state.nextRetryAt, null); assert.equal(state.error, null);
    } else {
      assert.equal(state.active.id, current.id, phase);
      assert.equal(state.status, current.status, phase);
    }
    assert.equal(state.requestedRevision, phase === 'newer-unbound' ? 2 : 1);
    assert.equal(bucket.calls.length, 0);
  }
});

test('late deployment needs both exact markers and preserves a concurrent enqueue', async () => {
  const { env, run, bucket } = fixture(); await enqueue(env, NOW); await run();
  const job = (await start(env)).result; await action(env, 'complete', job.id);
  const expired = NOW + TIMEOUTS.deploying + 1;
  await run(expired);
  for (const proof of [{ immutable: false }, { production: false }, { immutableRevision: 0 }, { productionRevision: 0 }]) {
    await run(expired + 1, markers(job, proof));
    assert.equal((await status(env)).publishedRevision, 0);
    assert.equal(stored(env).last.status, 'failed');
  }
  let once = true;
  bucket.hook = async (method, key) => {
    if (key === STATE_KEY && once) { once = false; await enqueue(env, expired + 2); }
  };
  await run(expired + 3, markers(job));
  const state = await status(env);
  assert.equal(state.publishedRevision, 1); assert.equal(state.requestedRevision, 2);
  assert.equal(state.status, 'queued'); assert.equal(state.active, null);
  assert.equal(bucket.calls.length, 0);
});

test('later production mismatch withdraws live proof without decreasing the internal published revision', async () => {
  for (const alreadyQueued of [false, true]) {
    const { env, run, bucket, request } = fixture(); await enqueue(env, NOW); await run();
    const job = (await start(env)).result; await action(env, 'complete', job.id);
    await run(NOW + 1, markers(job));
    assert.equal((await status(env)).status, 'live'); assert.equal(stored(env).productionVerified, true);
    const polls = [];
    await run(NOW + 2, markers(job, {}, polls));
    assert.equal((await status(env)).status, 'live'); assert.equal((await status(env)).requestedRevision, 1);
    assert.ok(polls.some(call => call.url === PRODUCTION_MARKER), 'cron revalidates production after going live');
    if (alreadyQueued) await enqueue(env, NOW + 3);
    let deployments = 1;
    const mismatch = async (url, options) => {
      if (options?.method === 'POST') return acceptedHook(++deployments);
      if (url === PRODUCTION_MARKER) return Response.json({ id: 'b0000001-0000-4000-8000-000000000001', revision: job.revision });
      return Response.json(job);
    };
    await run(NOW + 4, mismatch);
    let state = await status(env);
    assert.equal(stored(env).productionVerified, false);
    assert.equal(stored(env).publishedRevision, 1, 'internal published revision stays monotonic');
    assert.equal(state.publishedRevision, 0, 'status must not report withdrawn proof as published');
    assert.notEqual(state.status, 'live'); assert.equal(state.requestedRevision, 2, 'reuse an already queued revision instead of adding one');
    const response = await (await request('/api/rebuild')).json();
    assert.equal(response.publishedRevision, 0); assert.notEqual(response.status, 'live');
    await run(NOW + 5, mismatch);
    state = await status(env); assert.equal(state.requestedRevision, 2); assert.equal(state.publishedRevision, 0);
    const current = (await start(env, NOW + 6)).result;
    assert.ok(current.id); assert.equal(current.revision, 2);
    await action(env, 'complete', current.id, NOW + 7);
    await run(NOW + 8, markers(current));
    state = await status(env); assert.equal(state.status, 'live'); assert.equal(state.publishedRevision, 2);
    assert.equal(stored(env).publishedRevision, 2); assert.equal(stored(env).productionVerified, true);
    assert.equal(bucket.calls.length, 0);
  }
});

test('concurrent enqueue during production proof is preserved and cannot be marked live by the old marker', async () => {
  const { env, run, bucket } = fixture(); await enqueue(env, NOW); await run();
  const job = (await start(env)).result; await action(env, 'complete', job.id);
  let once = true;
  bucket.hook = async (method, key) => {
    if (key === STATE_KEY && once) { once = false; await enqueue(env, NOW + 1); }
  };
  await run(NOW + 2, markers(job));
  const state = await status(env);
  assert.equal(state.requestedRevision, 2); assert.equal(state.publishedRevision, 1); assert.equal(state.status, 'queued');
});

test('poll completing after a newer job starts cannot publish or fail the new job', async () => {
  const { env, run } = fixture(); await enqueue(env, NOW); await run();
  const old = (await start(env)).result;
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const polling = run(NOW + 1, async () => { entered(); await gate; return Response.json(old); });
  await started;
  await action(env, 'fail', old.id, NOW + 2); await retry(env, NOW + 3); await run(NOW + 4);
  const current = (await start(env, NOW + 5, SECOND_DEPLOYMENT)).result;
  release(); await polling;
  assert.equal((await status(env)).active.id, current.id); assert.equal((await status(env)).publishedRevision, 0);
});

test('successful concurrent Worker config commits each enqueue exactly once; conflicts and originals enqueue nothing', async () => {
  const { request, env, bucket } = fixture();
  const commits = await Promise.all(Array.from({ length: 12 }, (_, i) => request('/api/albums/a-' + i, { method: 'PUT', headers: { 'if-match': '*' }, body: config })));
  const revisions = await Promise.all(commits.map(async response => { assert.equal(response.status, 200); return (await response.json()).rebuild.revision; }));
  assert.deepEqual(revisions.sort((a, b) => a - b), Array.from({ length: 12 }, (_, i) => i + 1));
  assert.equal((await request('/api/albums/a-0', { method: 'PUT', headers: { 'if-match': '*' }, body: config })).status, 409);
  assert.equal((await request('/api/albums/a-0/x.jpg', { method: 'PUT', body: 'original' })).status, 201);
  assert.equal((await request('/api/albums/a-0/x.jpg', { method: 'DELETE' })).status, 200);
  assert.equal((await status(env)).requestedRevision, 12);
  assert.equal(bucket.queueObjects.size, 1);
});

test('callbacks before hook response binding cannot claim a failed or ambiguous trigger', async () => {
  for (const networkFailure of [false, true]) {
    const { env, bucket } = fixture(); await enqueue(env, NOW);
    await tick(env, { now: NOW, fetcher: async () => {
      const before = bucket.text(STATE_KEY);
      assert.equal((await start(env, NOW + 1, DEPLOYMENT)).code, 425);
      assert.equal(bucket.text(STATE_KEY), before);
      if (networkFailure) throw Error('ambiguous');
      return new Response('', { status: 500 });
    } });
    const state = await status(env);
    assert.equal(state.status, 'queued'); assert.ok(state.error);
    assert.equal(Boolean(state.active), networkFailure); assert.equal(state.attempts, 1);
    if (networkFailure) assert.equal((await start(env, NOW + 2, DEPLOYMENT)).code, 425);
  }
});

test('late accepted hook response cannot bind or steal a replacement queued job', async () => {
  const { env, bucket } = fixture(); await enqueue(env, NOW);
  let entered, release;
  const pending = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const oldTick = tick(env, { now: NOW, fetcher: async () => { entered(); await gate; return acceptedHook(1); } });
  await pending;
  try {
    const oldId = (await status(env)).active.id;
    await tick(env, { now: NOW + TIMEOUTS.queued, fetcher: async () => new Response('missing', { status: 404 }) });
    assert.equal((await status(env)).active, null);
    await retry(env, NOW + TIMEOUTS.queued + 1);
    await tick(env, { now: NOW + TIMEOUTS.queued + 2, fetcher: async () => acceptedHook(2) });
    assert.notEqual((await status(env)).active.id, oldId);
    assert.equal(stored(env).active.deploymentUrl, SECOND_DEPLOYMENT);
    const before = bucket.text(STATE_KEY);
    assert.equal((await start(env, NOW + TIMEOUTS.queued + 3, DEPLOYMENT)).code, 409);
    assert.equal(bucket.text(STATE_KEY), before);
  } finally { release(); await oldTick; }
  assert.equal(stored(env).active.deploymentUrl, SECOND_DEPLOYMENT);
  assert.equal((await status(env)).status, 'queued');
  assert.equal((await start(env, NOW + TIMEOUTS.queued + 4, SECOND_DEPLOYMENT)).code, 200);
});

test('heartbeat arriving during a slow marker poll prevents stale timeout', async () => {
  const { env, run } = fixture(); await enqueue(env, NOW); await run();
  const job = (await start(env)).result;
  let once = true;
  await run(NOW + TIMEOUTS.building + 1, async () => {
    if (once) { once = false; await action(env, 'heartbeat', job.id, NOW + TIMEOUTS.building); }
    return new Response('', { status: 404 });
  });
  assert.equal((await status(env)).active.id, job.id); assert.equal((await status(env)).status, 'building');
});

test('scheduled entry registers exactly one queue tick and never performs an immediate album-side hook', async () => {
  const { env } = fixture(); await enqueue(env, NOW);
  const originalFetch = globalThis.fetch;
  const posts = [], pending = [];
  globalThis.fetch = async (url, options) => { posts.push({ url, options }); return acceptedHook(posts.length); };
  try {
    worker.scheduled({}, env, { waitUntil: promise => pending.push(promise) });
    assert.equal(pending.length, 1);
    await Promise.all(pending);
    assert.equal(posts.length, 1); assert.equal(posts[0].options.method, 'POST');
    assert.ok((await status(env)).active);
  } finally { globalThis.fetch = originalFetch; }
});

test('only known build stages are displayed and failed builds exhaust automatic retries without touching albums', async () => {
  const { env, run, bucket } = fixture();
  await enqueue(env, NOW);
  let time = NOW;
  for (let attempt = 1; attempt <= 3; attempt++) {
    await run(time);
    assert.equal(stored(env).active.deploymentUrl, deploymentIdentity(attempt).deploymentUrl);
    const job = (await start(env, time)).result;
    assert.ok(job.id);
    assert.equal((await callback(env, { action: 'heartbeat', id: job.id, stage: 'images' }, time)).code, 200);
    assert.equal((await status(env)).active.stage, 'images');
    assert.equal((await callback(env, { action: 'heartbeat', id: job.id, stage: '<script>' }, time)).code, 400);
    await action(env, 'fail', job.id, time);
    const state = await status(env);
    assert.equal(state.status, attempt === 3 ? 'failed' : 'queued');
    assert.equal(state.attempts, attempt);
    time += attempt === 1 ? 60_000 : 300_000;
  }
  assert.equal(bucket.calls.length, 0);
});

test('responses and persisted metadata contain no publisher, callback, hook, R2 secrets, album slug or title', async () => {
  const { env, request, run, bucket } = fixture({ R2_ACCESS_KEY_ID: 'private-r2-key', R2_SECRET_ACCESS_KEY: 'private-r2-secret' });
  const uploaded = await request('/api/albums/private-slug', { method: 'PUT', headers: { 'if-match': '*' }, body: config });
  const responses = [await uploaded.json()]; await run();
  responses.push(await (await request('/api/rebuild')).json());
  const claimed = await request('/api/rebuild/build', { method: 'POST', token: env.BUILD_CALLBACK_SECRET, body: JSON.stringify({ action: 'start', deploymentUrl: DEPLOYMENT, logs: 'private build logs' }) });
  const job = await claimed.json(); responses.push(job);
  await action(env, 'fail', job.id);
  responses.push(await (await request('/api/rebuild')).json());
  const text = JSON.stringify(responses) + bucket.text(STATE_KEY);
  for (const secret of [env.AUTH_TOKEN, env.BUILD_CALLBACK_SECRET, env.DEPLOY_HOOK, 'sensitive-hook-token', env.R2_ACCESS_KEY_ID, env.R2_SECRET_ACCESS_KEY, 'private-slug', 'private album title', 'private build logs']) assert.ok(!text.includes(secret), secret);
  assert.ok(!JSON.stringify(responses).includes(DEPLOYMENT));
  const state = await status(env);
  assert.deepEqual(Object.keys(state).sort(), ['active', 'attempts', 'error', 'last', 'nextRetryAt', 'publishedRevision', 'requestedAt', 'requestedRevision', 'status', 'updatedAt'].sort());
  assert.deepEqual(Object.keys(state.last).sort(), ['id', 'revision', 'status', 'attempts', 'createdAt', 'startedAt', 'heartbeatAt', 'completedAt', 'finishedAt'].sort());
});
