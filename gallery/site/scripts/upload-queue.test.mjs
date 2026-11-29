import test from 'node:test';
import assert from 'node:assert/strict';
import { uploadSnapshot, uploadQueue, taskView, completedReceipt, readReceipts, writeReceipts, RECEIPT_KEY, elapsed } from '../public/publish/upload-queue.mjs';

const input = slug => ({ album: { title: slug, slug, categories: ['初稿'], metadata: { layout: 'single-big-photo' } }, selection: { kind: 'single' }, photos: [{ file: '原图.jpg', blob: new Blob(['original']), description: '初稿', cover: true, params: { featured: true } }] });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { resolve, promise }; };

test('snapshot isolates all mutable editor values, retains Blob identity and the WeakMap editing target', () => {
  const original = input('旅行'), target = { album: { slug: '旅行' } };
  const snapshot = uploadSnapshot({ ...original, target });
  original.album.title = '新标题'; original.album.categories.push('新分类'); original.photos[0].description = '下一辑'; original.photos[0].params.featured = false; original.photos.reverse(); original.selection.kind = 'folder';
  assert.equal(snapshot.album.title, '旅行'); assert.deepEqual(snapshot.album.categories, ['初稿']);
  assert.equal(snapshot.photos[0].description, '初稿'); assert.equal(snapshot.photos[0].params.featured, true); assert.equal(snapshot.selection.kind, 'single');
  assert.equal(snapshot.target, target); assert.equal(snapshot.photos[0].blob, original.photos[0].blob);
  assert.throws(() => { snapshot.album.title = 'mutation'; }, TypeError);
});

test('queue serializes album writes, preserves waiting positions and releases failed jobs without retry', async () => {
  const first = deferred(), finished = deferred(), calls = [];
  let count = 0;
  const queue = uploadQueue({
    execute: async (snapshot, report) => {
      calls.push(snapshot.album.slug); report({ phase: 'uploading', completedBytes: 1, totalBytes: 8, photoIndex: 1, photoCount: 1 });
      if (snapshot.album.slug === 'first') { await first.promise; throw Error('partial upload'); }
      return { rebuild: { revision: 12 } };
    },
    onSettled: () => { if (++count === 3) finished.resolve(); },
  });
  queue.enqueue(input('first')); queue.enqueue(input('second')); queue.enqueue(input('third'));
  assert.deepEqual(calls, ['first']); assert.equal(queue.pending, true);
  assert.match(taskView(queue.tasks[1], null, queue.tasks).label, /第 1 位/);
  assert.match(taskView(queue.tasks[2], null, queue.tasks).label, /第 2 位/);
  assert.throws(() => queue.enqueue(input('first')), /队列/);
  first.resolve(); await finished.promise; await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(calls, ['first', 'second', 'third']);
  assert.equal(queue.tasks[0].status, 'upload-failed'); assert.equal(queue.tasks[0].savedAt, undefined);
  assert.equal(queue.tasks[1].revision, 12); assert.ok(queue.tasks[1].savedAt);
  assert.equal(queue.pending, false); assert.equal(queue.retry, undefined);
});

test('receipts whitelist only completed upload identity, revision and timestamps', () => {
  const values = new Map(), store = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
  const saved = { ...input('旅行').album, revision: 7, createdAt: '2026-11-25T00:00:00Z', startedAt: '2026-11-25T00:00:01Z', savedAt: '2026-11-25T00:01:00Z', token: 'never-store', photos: input('x').photos, target: {} };
  writeReceipts(store, [saved, { title: 'pending', status: 'uploading', token: 'no' }]);
  assert.deepEqual(readReceipts(store), [completedReceipt(saved)]);
  assert.equal(values.get(RECEIPT_KEY).includes('never-store'), false); assert.equal(values.get(RECEIPT_KEY).includes('blob'), false);
  assert.deepEqual(Object.keys(readReceipts(store)[0]), ['title', 'slug', 'revision', 'createdAt', 'startedAt', 'savedAt']);
  values.set(RECEIPT_KEY, '{bad'); assert.deepEqual(readReceipts(store), []);
  assert.doesNotThrow(() => writeReceipts({ setItem() { throw Error('blocked'); } }, [saved]));
});

test('receipt state is based on published and active revisions, never the global building label alone', () => {
  const tasks = [4, 6, 7, 8].map(revision => ({ id: String(revision), title: 't', status: 'saved', revision }));
  const state = { requestedRevision: 8, publishedRevision: 4, status: 'building', active: { revision: 6 } };
  assert.equal(taskView(tasks[0], state, tasks).stage, 'live');
  assert.equal(taskView(tasks[1], state, tasks).stage, 'building');
  assert.match(taskView(tasks[2], state, tasks).label, /下一合并批次 · 本页第 1 项/);
  assert.match(taskView(tasks[3], state, tasks).label, /下一合并批次 · 本页第 2 项/);
  assert.match(taskView(tasks[1], { ...state, status: 'queued' }, tasks).label, /当前合并批次/);
  assert.equal(taskView(tasks[1], { ...state, status: 'deploying' }, tasks).stage, 'deploying');
  assert.equal(taskView(tasks[1], { ...state, status: 'failed' }, tasks).stage, 'failed');
  assert.equal(taskView(tasks[2], { ...state, status: 'failed' }, tasks).stage, 'queued');
  assert.equal(taskView(tasks[2], { ...state, publishedRevision: 7 }, tasks).stage, 'live');
  assert.notEqual(taskView({ status: 'saved' }, { ...state, status: 'live', publishedRevision: 8 }).stage, 'live');
  assert.match(taskView(tasks[2], null).label, /状态未知/);
});

test('percent reflects reported bytes only; metadata-only saves have no fabricated percentage', () => {
  assert.equal(taskView({ status: 'uploading' }).percent, null);
  const view = taskView({ status: 'uploading', progress: { completedBytes: 3, totalBytes: 8, photoIndex: 2, photoCount: 3 } });
  assert.equal(view.percent, 37); assert.match(view.label, /2\/3 · 37%/);
  assert.equal(taskView({ status: 'saving', progress: { completedBytes: 0, totalBytes: 0 } }).percent, null);
  assert.equal(elapsed('2026-11-25T00:00:00Z', Date.parse('2026-11-25T00:01:12Z')), '1 分 12 秒');
  assert.equal(elapsed('bad'), '');
});
