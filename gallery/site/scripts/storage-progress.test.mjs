import test from 'node:test';
import assert from 'node:assert/strict';
import { load, dump, CORE_SCHEMA } from 'js-yaml';
import { publishAlbum, listAlbums, loadAlbum, updateAlbum, deleteAlbum } from '../public/publish/storage.mjs';
import { uploadQueue } from '../public/publish/upload-queue.mjs';
const yaml = text => load(text, { schema: CORE_SCHEMA });
const album = { title: '旅行', slug: 'trip', date: '2026-11-25', categories: [], description: '' };
const photo = (file, bytes, cover = false) => ({ file, blob: new Blob([bytes]), description: '', cover });
const config = '---\ntitle: 旧专辑\ndate: "2026-11-25"\nresources:\n  - src: old.jpg\n    params:\n      cover: true\n---\n';
const data = { slug: 'trip', etag: '"old"', config, photos: [{ name: 'old.jpg', size: 12, etag: '"photo"' }] };

function mockAPI({ existing = false, failPhoto = false } = {}) {
  const calls = [];
  const api = async (method, path, body, headers, onProgress) => {
    calls.push({ method, path, body, headers });
    if (method === 'GET' && path === '/albums') return Response.json({ albums: [data] });
    if (method === 'GET') {
      if (existing) return Response.json(data);
      throw Object.assign(Error('missing'), { status: 404 });
    }
    if (method === 'PUT' && body instanceof Blob) {
      onProgress?.({ loaded: Math.floor(body.size / 2) });
      onProgress?.({ loaded: 1 }); // Repeated/out-of-order progress must not move backwards.
      if (failPhoto) throw Error('partial');
      return Response.json({ etag: '"image"' });
    }
    if (method === 'DELETE') return Response.json({ deleted: 1, rebuild: { revision: 6 } });
    return Response.json({ etag: '"new"', rebuild: { revision: 5 } });
  };
  return { api, calls };
}

test('publish aggregates actual photo bytes, reports saving separately and returns rebuild receipt', async () => {
  const { api } = mockAPI(), reports = [];
  const result = await publishAlbum(api, album, [photo('a.jpg', '1234', true), photo('b.jpg', '123456')], false, undefined, dump, event => reports.push(event));
  assert.deepEqual(result.rebuild, { revision: 5 });
  const upload = reports.filter(report => report.phase === 'uploading');
  assert.ok(upload.every(report => report.totalBytes === 10));
  assert.deepEqual(upload.map(report => report.completedBytes), [0, 2, 2, 4, 4, 7, 7, 10]);
  assert.deepEqual(upload.map(report => report.photoIndex), [1, 1, 1, 1, 2, 2, 2, 2]);
  assert.equal(reports.at(-2).phase, 'saving'); assert.deepEqual(reports.at(-1), { phase: 'saved', revision: 5 });
});

test('queue preserves the actual bound editing object; update uploads new bytes only then config and removals', async () => {
  const { api, calls } = mockAPI({ existing: true });
  const list = await listAlbums(api, yaml), target = await loadAlbum(api, list.albums[0], yaml);
  const completed = new Promise(resolve => {
    const queue = uploadQueue({ execute: (snapshot, onProgress) => {
      assert.equal(snapshot.target, target);
      return updateAlbum(api, snapshot.target, snapshot.album, snapshot.photos, undefined, dump, onProgress);
    }, onSettled: task => resolve({ task, queue }) });
    queue.enqueue({ album: { ...target.album, title: '新标题' }, target, photos: [photo('new.jpg', 'NEW BYTES', true)], selection: { kind: 'album' } });
  });
  const { task } = await completed;
  assert.equal(task.status, 'saved'); assert.equal(task.revision, 6);
  assert.deepEqual(calls.filter(call => call.method !== 'GET').map(call => `${call.method} ${call.path}`), ['PUT /albums/trip/new.jpg', 'PUT /albums/trip', 'DELETE /albums/trip/old.jpg']);
  assert.equal(target.album.title, '旧专辑');
});

test('metadata-only edits report zero new bytes; deletion and config return receipt, no old photo PUT', async () => {
  const { api, calls } = mockAPI({ existing: true });
  const list = await listAlbums(api, yaml), target = await loadAlbum(api, list.albums[0], yaml), reports = [];
  const result = await updateAlbum(api, target, { ...target.album, title: '新名称' }, target.photos, undefined, dump, report => reports.push(report));
  assert.deepEqual(reports[0], { phase: 'saving', completedBytes: 0, totalBytes: 0, photoCount: 0 });
  assert.deepEqual(result.rebuild, { revision: 5 });
  assert.ok(calls.every(call => !(call.body instanceof Blob)));
  assert.deepEqual((await deleteAlbum(api, target)).rebuild, { revision: 6 });
});

test('failed original PUT never emits saved or writes config', async () => {
  const { api, calls } = mockAPI({ failPhoto: true }), reports = [];
  await assert.rejects(publishAlbum(api, album, [photo('a.jpg', 'original', true)], false, undefined, dump, event => reports.push(event)));
  assert.ok(reports.every(report => report.phase !== 'saved'));
  assert.ok(calls.every(call => call.method !== 'PUT' || call.body instanceof Blob));
});
