import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { isHeic } from '../public/publish/heic-preview.mjs';

const fixture = new URL('./fixtures/phone.heic', import.meta.url);
const bundle = new URL('../node_modules/libheif-js/libheif-wasm/libheif-bundle.mjs', import.meta.url);

test('isHeic recognises HEIC/HEIF in any case and rejects other photos', () => {
  for (const name of ['a.heic', 'a.HEIC', 'a.heif', 'a.HEIF', '照片.HeIc']) assert.ok(isHeic(name), name);
  for (const name of ['a.jpg', 'a.jpeg', 'a.png', 'a.webp', 'a.tiff', 'heic.jpg']) assert.equal(isHeic(name), false, name);
});

test('the shipped browser HEIC bundle decodes the phone fixture to real pixels', async () => {
  const { default: factory } = await import(bundle.href);
  const module = await factory();
  await module.ready;
  const decoder = new module.HeifDecoder();
  const images = decoder.decode(new Uint8Array(await readFile(fixture)));
  try {
    assert.ok(images.length >= 1);
    const image = images[0];
    const width = image.get_width(), height = image.get_height();
    assert.equal(width, 64); assert.equal(height, 40);
    const raw = await new Promise((resolve, reject) =>
      image.display({ data: new Uint8ClampedArray(width * height * 4), width, height },
        result => result ? resolve(result) : reject(Error('HEIF processing error'))));
    assert.equal(raw.data.length, width * height * 4);
    assert.ok(raw.data.some(value => value !== 0), 'decoded pixels must not be empty');
  } finally {
    for (const image of images) image.free();
    decoder.decoder.delete();
  }
});

test('the publish HEIC endpoint serves the licensed wasm bundle', async () => {
  const endpoint = await readFile(new URL('../src/pages/publish/photo-heic.js.ts', import.meta.url), 'utf8');
  assert.match(endpoint, /libheif-bundle\.mjs/);
  assert.match(endpoint, /LICENSE/);
  assert.match(endpoint, /text\/javascript/);
});