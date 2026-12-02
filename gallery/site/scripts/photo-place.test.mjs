import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import exifr from 'exifr';
import { composeAddress, photoCoords, resolvePlace, settlePlaces } from '../public/publish/photo-place.mjs';

test('composeAddress builds a detailed Chinese address and dedupes municipalities', () => {
  assert.equal(composeAddress({ address: { country: '中国', country_code: 'cn', state: '上海市', city: '上海市', district: '长宁区', road: '娄山关路', house_number: '100' } }), '上海市长宁区娄山关路100号');
  assert.equal(composeAddress({ address: { country: '中国', country_code: 'cn', state: '上海市', city: '上海市', district: '长宁区', road: '娄山关路' } }), '上海市长宁区娄山关路');
  assert.equal(composeAddress({ address: { country: '日本', country_code: 'jp', state: '東京都', city: '渋谷区', road: '神南', house_number: '1' } }), '日本, 東京都, 渋谷区, 神南, 1');
  assert.equal(composeAddress({ display_name: '某地, 某市' }), '某地, 某市');
  assert.equal(composeAddress({ display_name: '楚汉路, 水果湖街道, 武昌区, 武汉市, 湖北省, 430062, 中国', address: { country_code: 'cn', country: '中国', state: '湖北省', city: '武昌区', suburb: '水果湖街道', road: '楚汉路', postcode: '430062' } }), '湖北省武汉市武昌区水果湖街道楚汉路');
  assert.equal(composeAddress({ address: { country_code: 'cn', state: '湖北省', road: '沿江大道', house_number: '131号' } }), '湖北省沿江大道131号');
  assert.equal(composeAddress({}), '');
  assert.equal(composeAddress(null), '');
});

test('photoCoords reads GPS from a real JPEG and ignores photos without location', async () => {
  const fixture = await readFile(new URL('./fixtures/gps.jpg', import.meta.url));
  const file = Object.assign(new Uint8Array(fixture), { name: 'gps.jpg' });
  assert.deepEqual(await photoCoords(file, exifr.gps), { lat: 31.2104, lon: 121.4237 });
  const plain = Object.assign(new Uint8Array(64), { name: 'plain.jpg' });
  assert.equal(await photoCoords(plain, exifr.gps), null);
  assert.equal(await photoCoords(file, async () => { throw Error('broken exif'); }), null);
  assert.equal(await photoCoords(file, async () => ({ latitude: 0, longitude: 0 })), null);
  assert.equal(await photoCoords(file, async () => ({ latitude: 91, longitude: 0 })), null);
});

test('resolvePlace caches nearby coordinates, respects the rate limit and never blocks on failure', async () => {
  const calls = [];
  let fail = true;
  const request = async url => {
    calls.push({ url, at: Date.now() });
    if (fail) return { ok: false, status: 503 };
    return { ok: true, json: async () => ({ address: { country: '中国', country_code: 'cn', state: '上海市', city: '上海市', district: '长宁区', road: '娄山关路', house_number: '100' } }) };
  };
  const first = { coords: { lat: 31.2104, lon: 121.4237 }, params: {} };
  const near = { coords: { lat: 31.21041, lon: 121.42371 }, params: {} };
  const failed = await resolvePlace(first, request);
  assert.equal(failed, null);
  assert.equal(first.placeError, true);
  assert.equal(first.params.location, undefined);
  await settlePlaces();
  fail = false;
  const [address, cached] = await Promise.all([resolvePlace(first, request), resolvePlace(near, request)]);
  assert.equal(address, '上海市长宁区娄山关路100号');
  assert.equal(cached, address);
  assert.equal(first.params.location, address);
  assert.equal(near.params.location, address);
  assert.equal(calls.length, 2, 'same rounded coordinates reuse one lookup');
  assert.ok(calls[1].at - calls[0].at >= 1100, 'Nominatim rate limit respected');
  assert.ok(calls[0].url.includes('lat=31.2104') && calls[0].url.includes('accept-language=zh-CN'));
  const elsewhere = { coords: { lat: 39.9042, lon: 116.4074 }, params: {} };
  const running = resolvePlace(elsewhere, request);
  assert.equal(resolvePlace(elsewhere, request), running, 'concurrent resolves share one task');
  await settlePlaces();
  assert.equal(calls.length, 3);
  assert.equal(elsewhere.params.location, address);
  const noGps = { params: {} };
  assert.equal(await resolvePlace(noGps, request), null);
  assert.equal(calls.length, 3, 'photos without GPS are ignored');
});

test('detail plaque, build pipeline and i18n carry the stored location', async () => {
  const read = path => readFile(new URL(path, import.meta.url), 'utf8');
  const [view, lib, build, i18n] = await Promise.all([
    read('../src/views/Album.astro'), read('../src/lib/gallery.ts'), read('./build-images.mjs'), read('../src/i18n/index.ts'),
  ]);
  assert.match(view, /photo\.location &&/);
  assert.match(view, /place-address/);
  assert.match(view, /tr\.album\.place/);
  assert.match(view, /formatCoords\(photo\.coordinates\)/);
  assert.match(lib, /location\?: string \| null/);
  assert.match(lib, /export const formatCoords/);
  assert.match(build, /photo\.location = placeOf\(params\)/);
  assert.match(build, /location: placeOf\(resource\?\.params\)/);
  for (const label of ['拍摄地点', 'Location', '撮影地']) assert.ok(i18n.includes(`place: "${label}"`));
});