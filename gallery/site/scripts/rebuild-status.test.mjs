import test from 'node:test';
import assert from 'node:assert/strict';
import { rebuildMonitor, rebuildView } from '../public/publish/rebuild-status.mjs';
const state = { requestedRevision: 9, publishedRevision: 4, status: 'building', active: { id: 'batch', revision: 6, updatedAt: '2026-11-25T00:00:00Z' } };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { resolve, promise }; };

test('global queue shows active revision, merged revision count and confirmed online version, not an ETA', () => {
  const view = rebuildView(state);
  assert.match(view.queue, /当前批次：至修订 6/); assert.match(view.queue, /下一合并批次：3 个修订/); assert.match(view.queue, /线上修订 4/);
  assert.equal(view.ownLive, false); assert.equal(rebuildView(state, 4).ownLive, true); assert.equal(rebuildView(state, 7).ownLive, false);
  assert.equal(rebuildView({ ...state, status: 'failed' }).canRetry, true);
  assert.throws(() => rebuildView({ ...state, publishedRevision: 10 }));
  assert.throws(() => rebuildView({ ...state, status: 'unknown' }));
  assert.throws(() => rebuildView({ ...state, active: { revision: '6' } }));
  assert.equal(view.message.includes('一分钟'), false);
});

test('actual stages, heartbeat and bounded automatic retry are visible', () => {
  for (const [stage, label] of [['reading', '读取'], ['images', '处理照片'], ['pages', '生成图库'], ['assembling', '组装']]) {
    assert.ok(rebuildView({ ...state, active: { ...state.active, stage } }).label.includes(label));
  }
  const view = rebuildView({ ...state, status: 'queued', active: null, nextRetryAt: '2026-11-25T00:01:00Z', attempts: 2, error: '构建失败' });
  assert.match(view.message, /自动重试时间/); assert.match(view.message, /2\/3/); assert.match(view.message, /构建失败/);
});

test('disconnect stops polls and suppresses a stale reply; reauthentication restarts automatically', async () => {
  const pending = deferred(), events = [], scheduled = [], cancelled = [];
  const monitor = rebuildMonitor({ render: event => events.push(event), schedule: fn => { scheduled.push(fn); return scheduled.length; }, cancel: id => cancelled.push(id) });
  const old = monitor.start(async () => pending.promise);
  monitor.stop(); pending.resolve(Response.json(state)); await old;
  assert.equal(events.length, 0); assert.equal(scheduled.length, 0);
  await monitor.start(async () => Response.json(state));
  assert.equal(events.length, 1); assert.equal(scheduled.length, 1); assert.ok(events[0].checkedAt);
  monitor.stop(); assert.deepEqual(cancelled, [1]);
});

test('simultaneous checks coalesce; failed read is unknown and auth expiry stops automatic polling', async () => {
  const waiting = deferred(), events = []; let calls = 0, schedules = 0;
  const monitor = rebuildMonitor({ render: value => events.push(value), schedule: () => ++schedules, cancel: () => {} });
  const api = async () => { calls++; return waiting.promise; };
  const first = monitor.start(api), second = monitor.refresh();
  assert.equal(first, second); assert.equal(calls, 1);
  waiting.resolve(Response.json(state)); await first; monitor.stop();
  await monitor.start(async () => { throw Error('offline'); });
  assert.equal(events.at(-1).status, 'unavailable'); assert.equal(events.at(-1).state, undefined); assert.equal(schedules, 2);
  await monitor.start(async () => { throw Object.assign(Error('expired'), { status: 401 }); });
  assert.equal(schedules, 2); assert.match(events.at(-1).message, /重新连接/);
  await monitor.refresh(); assert.equal(schedules, 2);
});

test('retry writes only POST /rebuild/retry, then checks status; no album writes or reupload', async () => {
  const calls = [], monitor = rebuildMonitor({ render: () => {}, schedule: () => 1, cancel: () => {} });
  await monitor.start(async (method, path) => { calls.push([method, path]); return Response.json({ ...state, status: 'queued', active: null }); });
  await monitor.retry(); monitor.stop();
  assert.deepEqual(calls, [['GET', '/rebuild'], ['POST', '/rebuild/retry'], ['GET', '/rebuild']]);
  await assert.rejects(monitor.retry(), /连接/);
});
