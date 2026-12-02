import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { enrichLocations } from './photo-locations.mjs';

const photo = (key, file) => ({ key, file, original: { url: `/img/${key}/original.jpg` } });

test('existing album backfill reads original GPS, persists an address and skips no-GPS photos', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gallery-location-'));
  const content = path.join(root, 'content');
  await fs.mkdir(path.join(content, 'album'), { recursive: true });
  await fs.copyFile(new URL('./fixtures/gps.jpg', import.meta.url), path.join(content, 'album/gps.jpg'));
  await fs.writeFile(path.join(content, 'album/plain.jpg'), Buffer.alloc(64));
  const albums = [{ dir: 'album', photos: [photo('111111111111', 'gps.jpg'), photo('222222222222', 'plain.jpg')] }];
  let requests = 0;
  try {
    const counts = await enrichLocations(albums, { root, content, request: async (url, options) => {
      requests++;
      assert.equal(new URL(url).hostname, 'nominatim.openstreetmap.org');
      assert.match(options.headers['User-Agent'], /HyperGallery/);
      return Response.json({ address: { country_code: 'cn', state: '上海市', city: '长宁区', road: '娄山关路' } });
    } });
    assert.deepEqual(counts, { resolved: 1, withoutGps: 1, failed: 0, existing: 0 });
    assert.deepEqual(albums[0].photos[0].coordinates, { lat: 31.2104, lon: 121.4237 });
    assert.equal(albums[0].photos[0].location, '上海市长宁区娄山关路');
    assert.equal(albums[0].photos[1].location, undefined);
    assert.equal(albums[0].photos[1].locationChecked, 1);
    await enrichLocations(albums, { root, content, request: async () => { throw Error('Must reuse results'); } });
    assert.equal(requests, 1);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('resolved original-key catalog backfills reused albums without original downloads or geocoding', async () => {
  const albums = [{ dir: 'album', photos: [photo('333333333333', 'gps.heic'), photo('444444444444', 'plain.heic'), { ...photo('555555555555', 'saved.heic'), location: '已保存地址' }] }];
  const locations = {
    '333333333333': { coordinates: { lat: 30.56, lon: 114.32 }, location: '湖北省武汉市武昌区' },
    '444444444444': { coordinates: null, location: null },
    '555555555555': { coordinates: null, location: null },
  };
  const counts = await enrichLocations(albums, { locations, request: async () => { throw Error('Must not request'); } });
  assert.deepEqual(counts, { resolved: 1, withoutGps: 1, failed: 0, existing: 1 });
  assert.equal(albums[0].photos[0].location, locations['333333333333'].location);
  assert.equal(albums[0].photos[1].location, null);
  assert.equal(albums[0].photos[2].location, '已保存地址');
});

test('failed reverse lookup remains retryable instead of being marked as having no GPS', async () => {
  const item = { ...photo('666666666666', 'retry.heic'), coordinates: { lat: 30.777878, lon: 114.212036 } };
  const albums = [{ dir: 'album', photos: [item] }];
  const counts = await enrichLocations(albums, { request: async () => new Response('', { status: 503 }) });
  assert.equal(counts.failed, 1);
  assert.equal(item.locationChecked, undefined);
  assert.equal(item.location, undefined);
  await enrichLocations(albums, { request: async () => Response.json({ address: { country_code: 'cn', state: '湖北省', city: '武汉市', road: 'T4环线' } }) });
  assert.equal(item.location, '湖北省武汉市T4环线');
  assert.equal(item.locationChecked, 1);
});

test('original URLs outside gallery Cloudflare origins are rejected before requests', async () => {
  const albums = [{ dir: 'album', photos: [{ ...photo('777777777777', 'unsafe.heic'), original: { url: 'http://127.0.0.1/secret' } }] }];
  await assert.rejects(enrichLocations(albums, { request: async () => { throw Error('Must not request'); } }), /Invalid original photo origin/);
});

test('valid R2 origins with trailing slashes and pinned legacy originals remain readable', async () => {
  for (const url of ['https://bucket.r2.dev/albums/album/plain.heic', 'https://raw.githubusercontent.com/Someone/original-pictures/' + 'a'.repeat(40) + '/albums/plain.heic']) {
    const albums = [{ dir: 'album', photos: [{ ...photo('888888888888', 'plain.heic'), original: { url } }] }];
    let requests = 0;
    const counts = await enrichLocations(albums, { r2Origin: 'https://bucket.r2.dev/', gps: async () => null, request: async address => { requests++; assert.equal(address, url); return new Response(Buffer.alloc(64)); } });
    assert.equal(counts.withoutGps, 1);
    assert.equal(requests, 1);
  }
});

test('build pipeline resolves locations before page hashes and Astro rendering', async () => {
  const source = await fs.readFile(new URL('./build-images.mjs', import.meta.url), 'utf8');
  assert.match(source, /import \{ enrichLocations \}/);
  assert.match(source, /src\/data\/photo-locations\.json/);
  assert.ok(source.indexOf('await enrichLocations(published') < source.indexOf('fs.writeFile(MANIFEST'));
});
