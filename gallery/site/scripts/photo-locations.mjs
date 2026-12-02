import fs from 'node:fs/promises';
import path from 'node:path';
import exifr from 'exifr';
import { enableHeicBrands } from '../public/publish/core.mjs';
import { photoCoords, resolvePlace } from '../public/publish/photo-place.mjs';

const ORIGIN = 'https://life-hyper.pages.dev';
enableHeicBrands(exifr.fileParsers);

async function localBytes(file) {
  try { return await fs.readFile(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function enrichLocations(albums, { root, content, locations = {}, request = fetch, gps = exifr.gps, r2Origin } = {}) {
  const counts = { resolved: 0, withoutGps: 0, failed: 0, existing: 0 };
  const geocode = (url, options) => request(url, { ...options, headers: { ...options.headers, 'User-Agent': `HyperGallery/1.0 (${ORIGIN}/)` } });
  for (const album of albums) for (const photo of album.photos) {
    if (photo.location) { counts.existing++; continue; }
    const saved = locations[photo.key];
    if (saved) {
      photo.coordinates = saved.coordinates;
      photo.location = saved.location;
      photo.locationChecked = 1;
      counts[saved.location ? 'resolved' : 'withoutGps']++;
      continue;
    }
    if (photo.locationChecked === 1) { counts.withoutGps++; continue; }
    let coordinates = photo.coordinates;
    if (!coordinates) {
      if (!/^[a-f0-9]{12}$/.test(photo.key) || /[\/\\]/.test(photo.file) || photo.file === '..' || /[\/\\]/.test(album.dir) || album.dir === '..') throw Error('Invalid photo location source');
      let bytes = content && await localBytes(path.join(content, album.dir, photo.file));
      if (!bytes && root) bytes = await localBytes(path.join(root, '.cache/remote-albums', album.dir, photo.file));
      const original = photo.original?.url;
      if (!bytes && root && /^\/img\/[a-f0-9]{12}\/original\.(jpe?g|png|webp|tiff?|heic|heif)$/i.test(original)) bytes = await localBytes(path.join(root, 'public', original));
      if (!bytes) {
        const url = new URL(original, ORIGIN);
        const pinnedArchive = url.origin === 'https://raw.githubusercontent.com' && /^\/[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*\/[a-f0-9]{40}\//.test(url.pathname)
          && url.pathname.slice(1).split('/').every(part => { const value = decodeURIComponent(part); return value && value !== '.' && value !== '..' && !/[\\\x00-\x1f]/.test(value); });
        if (url.protocol !== 'https:' || url.username || url.password || (!pinnedArchive && ![ORIGIN, r2Origin?.replace(/\/+$/, '')].includes(url.origin))) throw Error('Invalid original photo origin');
        const response = await request(url.href, { signal: AbortSignal.timeout(30000) });
        if (!response.ok) throw Error(`Original photo unavailable: ${photo.file} (${response.status})`);
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.length;
          if (size > 95 * 1024 ** 2) throw Error('Original photo exceeds size limit');
          chunks.push(chunk);
        }
        bytes = Buffer.concat(chunks);
      }
      const file = /\.webp$/i.test(photo.file) ? new File([bytes], photo.file) : Object.assign(new Uint8Array(bytes), { name: photo.file });
      coordinates = await photoCoords(file, async source => gps(source.arrayBuffer ? new Uint8Array(await source.arrayBuffer()) : source));
      photo.coordinates = coordinates;
    }
    if (!coordinates) {
      photo.locationChecked = 1;
      counts.withoutGps++;
      continue;
    }
    const result = await resolvePlace({ coords: coordinates, params: {} }, geocode);
    if (result) {
      photo.location = result;
      photo.locationChecked = 1;
      counts.resolved++;
      console.log(`[gallery] photo location: ${album.dir}/${photo.file} — ${result}`);
    } else {
      counts.failed++;
      console.log(`[gallery] photo location lookup unavailable: ${album.dir}/${photo.file}`);
    }
  }
  console.log('[gallery] photo locations: ' + JSON.stringify(counts));
  return counts;
}
