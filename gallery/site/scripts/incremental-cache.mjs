import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const CACHE_VERSION = 1;
export const hash = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');

export function sourceHashes(objects) {
  const groups = new Map();
  for (const object of objects) {
    const parts = object.key.split('/');
    if (parts[0] !== 'albums' || parts.length < 3) continue;
    if (parts.some(p => !p || p === '.' || p === '..' || /[\\\x00-\x1f\x7f]/.test(p))) throw Error('Unsafe R2 key: ' + object.key);
    const group = groups.get(parts[1]) ?? [];
    group.push([object.key, object.size, object.etag]);
    groups.set(parts[1], group);
  }
  return Object.fromEntries([...groups].map(([slug, entries]) => [slug,
    entries.every(entry => typeof entry[2] === 'string' && entry[2]) ? hash(entries.sort((a, b) => a[0].localeCompare(b[0]))) : null,
  ]));
}

export function cacheOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !/^(?:[a-z0-9-]+\.)?life-hyper\.pages\.dev$/.test(url.hostname)) throw Error('Invalid gallery cache origin');
  return url.origin;
}

export function filePath(value) {
  if (typeof value !== 'string' || value.startsWith('/') || /[\\?#\x00-\x1f\x7f]/.test(value) || value.split('/').some(p => !p || p === '.' || p === '..')) throw Error('Invalid cached asset path');
  return value;
}

export async function readPrior(root) {
  try { return JSON.parse(await fs.readFile(path.join(root, '.cache/prior-gallery.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function downloadFiles(files, origin, directory, request = fetch) {
  const pending = [...new Map(files.map(file => [filePath(file.path), file])).values()];
  let downloaded = 0;
  const total = pending.length;
  async function worker() {
    for (let file; (file = pending.pop());) {
      if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > 25 * 1024 ** 2 || !/^[a-f0-9]{64}$/.test(file.hash)) throw Error('Invalid cached asset descriptor');
      const response = await request(new URL(file.path.split('/').map(encodeURIComponent).join('/'), cacheOrigin(origin) + '/'));
      if (!response.ok) throw Error(`Cached asset ${file.path} unavailable: ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length !== file.size || hash(bytes) !== file.hash) throw Error('Cached asset integrity mismatch: ' + file.path);
      const target = path.join(directory, file.path);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, bytes);
      downloaded++;
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, total) }, worker));
  return downloaded;
}

export async function describeFile(root, relative) {
  const bytes = await fs.readFile(path.join(root, filePath(relative)));
  return { path: relative, size: bytes.length, hash: hash(bytes) };
}

export function pageStates(input) {
  const albums = input.map(({ prepared, ...album }) => album);
  const publicAlbums = albums.filter(album => !album.private);
  const photos = albums.flatMap(album => album.photos.map(photo => ({
    ...album, parentSlug: album.slug, slug: album.slug + '/' + photo.title,
    title: photo.title, description: photo.description, date: photo.captureDate ?? photo.exif?.date ?? album.date,
    layout: 'single', cover: photo.file, photos: [photo],
  })));
  return Object.fromEntries([...albums, ...photos].map(album => {
    const list = album.parentSlug ? photos.filter(other => other.parentSlug === album.parentSlug) : publicAlbums;
    const index = list.findIndex(other => other.slug === album.slug);
    const numberIndex = publicAlbums.findIndex(other => other.slug === (album.parentSlug ?? album.slug));
    return [album.slug, hash({ album, number: numberIndex < 0 ? '' : String(publicAlbums.length - numberIndex).padStart(3, '0'),
      newer: index < 0 ? null : list[index - 1] ?? null, older: index < 0 ? null : list[index + 1] ?? null })];
  }));
}

export function pageFiles(slug) {
  filePath(slug);
  return ['', 'en/', 'ja/'].map(prefix => `${prefix}${slug}/index.html`);
}
