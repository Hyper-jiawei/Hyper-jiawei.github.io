// Resolve GPS coordinates into a detailed street address while editing.
// Photos without GPS are ignored; a failed lookup never blocks publishing.
import { webpExif } from './core.mjs';
const ENDPOINT = 'https://nominatim.openstreetmap.org/reverse';
const MIN_GAP = 1100;
const cache = new Map();
const inflight = new Set();
const tasks = new WeakMap();
let chain = Promise.resolve(), lastAt = 0;

export function composeAddress(result) {
  const address = result?.address;
  const fallback = typeof result?.display_name === 'string' ? result.display_name.trim() : '';
  if (!address || typeof address !== 'object') return fallback;
  const cn = address.country === '中国' || address.country_code === 'cn';
  // Nominatim can omit the prefecture from address fields while retaining it in display_name.
  const parts = cn && fallback.includes(',')
    ? fallback.split(',').map(part => part.trim()).filter(part => part && part !== address.country && part !== '中国' && part !== address.postcode).reverse()
    : [cn ? '' : address.country, address.state, address.state_district, address.city, address.county, address.district,
      address.suburb, address.town, address.village, address.road, address.house_number]
      .filter(value => typeof value === 'string' && value.trim());
  const dedup = [];
  for (const part of parts) if (dedup[dedup.length - 1] !== part) dedup.push(part);
  if (!dedup.length) return fallback;
  if (!cn) return dedup.join(', ');
  if (address.house_number && dedup[dedup.length - 1] === address.house_number && !/号$/.test(address.house_number)) dedup[dedup.length - 1] = `${address.house_number}号`;
  return dedup.join('');
}

export async function photoCoords(file, gps) {
  try {
    const source = /\.webp$/i.test(file.name) ? await webpExif(file) : file;
    if (!source) return null;
    const value = await gps(source);
    const lat = value?.latitude, lon = value?.longitude;
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) return null;
    return { lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6 };
  } catch { return null; }
}

export function resolvePlace(photo, request = fetch) {
  const coords = photo.coords;
  if (!coords || !Number.isFinite(coords.lat) || !Number.isFinite(coords.lon)) return Promise.resolve(null);
  if (photo.params?.location) return Promise.resolve(photo.params.location);
  const running = tasks.get(photo);
  if (running) return running;
  const key = `${coords.lat.toFixed(4)},${coords.lon.toFixed(4)}`;
  const hit = cache.get(key);
  if (hit) { photo.params = { ...photo.params, location: hit }; return Promise.resolve(hit); }
  photo.placeError = false;
  const task = chain.then(async () => {
    const hit = cache.get(key);
    if (hit) return hit;
    const wait = lastAt + MIN_GAP - Date.now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    lastAt = Date.now();
    const url = `${ENDPOINT}?format=jsonv2&addressdetails=1&zoom=18&accept-language=zh-CN&lat=${coords.lat}&lon=${coords.lon}`;
    const response = await request(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw Error(`地址服务返回 ${response.status}`);
    const address = composeAddress(await response.json());
    if (!address) throw Error('地址服务未返回可用地址');
    cache.set(key, address);
    return address;
  }).then(address => {
    photo.params = { ...photo.params, location: address };
    photo.placeError = false;
    return address;
  }).catch(() => { photo.placeError = true; return null; });
  chain = task.then(() => {});
  inflight.add(task);
  tasks.set(photo, task);
  void task.finally(() => { inflight.delete(task); tasks.delete(photo); });
  return task;
}

export function settlePlaces() {
  return Promise.allSettled([...inflight]).then(() => {});
}