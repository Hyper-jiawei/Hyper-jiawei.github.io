// Downloads albums/<slug>/… from the R2 bucket into ../content before a
// Cloudflare Pages build, so the site is generated from Cloudflare storage
// alone. Uses the R2 S3 API with a read-only token kept in build env vars.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CACHE_VERSION, sourceHashes, cacheOrigin, downloadFiles } from './incremental-cache.mjs';
import { load, CORE_SCHEMA } from 'js-yaml';

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
const EMPTY = sha256('');
const encode = value => encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

export function signedHeaders({ method, host, pathname, query = '', accessKey, secretKey, now = new Date(), payloadHash = EMPTY }) {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const canonicalQuery = query.split('&').filter(Boolean).map(pair => {
    const [k, v = ''] = pair.split('=');
    return [encode(decodeURIComponent(k)), encode(decodeURIComponent(v))];
  }).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1).map(([k, v]) => `${k}=${v}`).join('&');
  const canonicalPath = pathname.split('/').map(encode).join('/');
  const headers = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const signed = Object.keys(headers).sort();
  const canonicalHeaders = signed.map(k => `${k}:${headers[k]}\n`).join('');
  const canonical = [method, canonicalPath, canonicalQuery, canonicalHeaders, signed.join(';'), payloadHash].join('\n');
  const scope = `${date}/auto/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac('AWS4' + secretKey, date), 'auto'), 's3'), 'aws4_request');
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${hmac(key, toSign).toString('hex')}` };
}

const decodeXml = value => value.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_, entity) => {
  if (entity[0] === '#') return String.fromCodePoint(entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1)));
  return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[entity.toLowerCase()];
});
const safeName = value => typeof value === 'string' && value.length > 0 && value !== '.' && value !== '..' && !/[\/\\\x00-\x1f\x7f]/.test(value);

export async function fetchContent({ accountId, accessKey, secretKey, bucket, content, request = fetch, cacheRoot, previousOrigin, cacheRequest = fetch }) {
  const cacheDirectory = cacheRoot ? path.join(cacheRoot, '.cache') : null;
  const reusedDirectory = cacheDirectory && path.join(cacheDirectory, 'reused-assets');
  if (cacheDirectory) {
    await fs.mkdir(cacheDirectory, { recursive: true });
    await fs.rm(path.join(cacheDirectory, 'prior-gallery.json'), { force: true });
    await fs.rm(reusedDirectory, { recursive: true, force: true });
  }
  const host = `${accountId}.r2.cloudflarestorage.com`;
  async function call(method, pathname, query = '', version) {
    const headers = signedHeaders({ method, host, pathname, query, accessKey, secretKey });
    if (version) headers['if-match'] = version;
    const encodedPath = pathname.split('/').map(encode).join('/');
    const response = await request(`https://${host}${encodedPath}${query ? '?' + query : ''}`, { method, headers });
    if (!response.ok) throw new Error(`R2 ${method} ${pathname} failed: ${response.status} ${await response.text()}`);
    return response;
  }
  async function listKeys() {
    const keys = [];
    let token = '';
    do {
      const xml = await (await call('GET', `/${bucket}`, `list-type=2&prefix=albums%2F${token ? '&continuation-token=' + encodeURIComponent(token) : ''}`)).text();
      for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = match[1].match(/<Key>([\s\S]*?)<\/Key>/)?.[1];
        const size = Number(match[1].match(/<Size>(\d+)<\/Size>/)?.[1]);
        const etag = match[1].match(/<ETag>([\s\S]*?)<\/ETag>/)?.[1];
        const modified = match[1].match(/<LastModified>([\s\S]*?)<\/LastModified>/)?.[1];
        const timestamp = modified === undefined ? null : decodeXml(modified);
        if (timestamp !== null && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(timestamp) || !Number.isFinite(Date.parse(timestamp)) || new Date(timestamp).toISOString().slice(0, 19) !== timestamp.slice(0, 19))) throw new Error('Invalid R2 LastModified');
        if (!key || !Number.isSafeInteger(size)) throw new Error('Invalid R2 object listing');
        keys.push({ key: decodeXml(key), size, etag: etag === undefined ? undefined : decodeXml(etag), uploadedAt: timestamp === null ? null : new Date(timestamp).toISOString() });
      }
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? decodeXml(xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/)?.[1] ?? '') : '';
    } while (token);
    return keys;
  }
  let keys = await listKeys();
  // Validate every key before filtering: even objects omitted by reuse are untrusted.
  for (const item of keys) {
    const parts = item.key.split('/');
    if (parts[0] !== 'albums' || parts.length < 3 || parts.some(part => !safeName(part))) throw new Error('Unsafe R2 key: ' + item.key);
  }
  const configs = new Map(), resources = new Map();
  for (const item of keys.filter(item => /^albums\/[^/]+\/index\.md$/.test(item.key))) {
    const response = await call('GET', `/${bucket}/${item.key}`, '', item.etag);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length !== item.size) throw new Error('R2 size mismatch: ' + item.key);
    configs.set(item.key, bytes);
    const frontMatter = bytes.toString('utf8').match(/^---\r?\n([\s\S]*?)^---[ \t]*$/m);
    const metadata = frontMatter ? load(frontMatter[1], { schema: CORE_SCHEMA }) : null;
    if (Array.isArray(metadata?.resources)) resources.set(item.key.split('/')[1], new Set(metadata.resources.map(resource => resource.src)));
  }
  const listed = new Set(keys.map(item => item.key));
  for (const [slug, files] of resources) {
    for (const name of files) {
      if (!safeName(name) || !listed.has(`albums/${slug}/${name}`)) throw new Error('Incomplete committed album resource: ' + slug);
    }
  }
  const configTimes = new Map(keys.filter(item => configs.has(item.key)).map(item => [item.key.split('/')[1], item.uploadedAt]));
  // Legacy albums commit originals by timestamp until an edit supplies explicit resources.
  keys = keys.filter(item => {
    const [, slug, name] = item.key.split('/');
    return configs.has(`albums/${slug}/index.md`) && (!/\.(jpe?g|png|webp|tiff?|heic|heif)$/i.test(name) || (resources.has(slug) ? resources.get(slug).has(name) : !item.uploadedAt || !configTimes.get(slug) || item.uploadedAt <= configTimes.get(slug)));
  });
  const fingerprints = sourceHashes(keys);
  if (cacheDirectory) await fs.writeFile(path.join(cacheDirectory, 'r2-sources.json'), JSON.stringify(fingerprints));

  let prior = null;
  let origin;
  const reusable = new Map();
  if (cacheDirectory && previousOrigin) {
    // Public cache requests must never use the signed R2 request or headers.
    const response = await cacheRequest(cacheOrigin(previousOrigin) + '/_gallery-cache.json');
    if (response.status === 404) {
      console.log('[gallery] Previous gallery cache returned 404; cold build (full R2 download).');
    } else {
      if (!response.ok) throw new Error(`Previous gallery cache unavailable: ${response.status}`);
      try { prior = await response.json(); }
      catch { throw new Error('Invalid previous gallery cache JSON'); }
      if (!prior || prior.version !== CACHE_VERSION) throw new Error('Invalid previous gallery cache version');
      if (!Array.isArray(prior.albums) || !Array.isArray(prior.assets) || !Object.hasOwn(prior, 'renderer')) throw new Error('Invalid previous gallery cache manifest');
      origin = cacheOrigin(prior.origin);
      for (const entry of prior.albums) {
        const album = entry?.album;
        if (!album || !safeName(album.dir) || !safeName(album.slug) || !Array.isArray(album.photos)) throw new Error('Invalid cached album name or photos');
        if (album.private || !Object.hasOwn(fingerprints, album.dir) || !fingerprints[album.dir] || entry.sourceHash !== fingerprints[album.dir]) continue;
        if (reusable.has(album.dir)) throw new Error('Duplicate cached album: ' + album.dir);
        const photoKeys = new Set(album.photos.map(photo => {
          if (!photo || typeof photo.key !== 'string' || !/^[a-f0-9]{12}$/.test(photo.key)) throw new Error('Invalid cached photo key');
          return photo.key;
        }));
        if (!Array.isArray(entry.imageFiles)) throw new Error('Invalid cached image files');
        const suppliedKeys = new Set();
        for (const file of entry.imageFiles) {
          if (!file || typeof file.path !== 'string' || !/^img\/[a-f0-9]{12}\/[A-Za-z0-9_.-]+$/.test(file.path) || !safeName(file.path.split('/')[2])) throw new Error('Invalid cached image path');
          const key = file.path.split('/')[1];
          if (!photoKeys.has(key)) throw new Error('Cached image key does not belong to album: ' + file.path);
          suppliedKeys.add(key);
        }
        if ([...photoKeys].some(key => !suppliedKeys.has(key))) throw new Error('Missing cached images for album: ' + album.dir);
        reusable.set(album.dir, entry);
      }
    }
  }

  await fs.rm(content, { recursive: true, force: true });
  if (reusable.size) {
    await downloadFiles([...reusable.values()].flatMap(entry => entry.imageFiles), origin, reusedDirectory, cacheRequest);
    for (const { album } of reusable.values()) {
      const directory = path.join(content, album.dir);
      for (const key of new Set(album.photos.map(photo => photo.key))) {
        await fs.cp(path.join(reusedDirectory, 'img', key), path.join(directory, '_preview', key), { recursive: true });
      }
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, '_reused.json'), JSON.stringify(album));
    }
    console.log(`[gallery] Reused processed images for ${reusable.size} unchanged albums.`);
  }
  const downloads = keys.filter(item => !reusable.has(item.key.split('/')[1]) || item.key === `albums/${item.key.split('/')[1]}/index.md`);
  let done = 0;
  const queue = [...downloads];
  async function worker() {
    for (let item; (item = queue.pop());) {
      const relative = item.key.slice('albums/'.length);
      const target = path.join(content, relative);
      const bytes = configs.has(item.key) ? configs.get(item.key) : Buffer.from(await (await call('GET', `/${bucket}/${item.key}`, '', item.etag)).arrayBuffer());
      if (bytes.length !== item.size) throw new Error('R2 size mismatch: ' + item.key);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, bytes);
      console.log(`r2 ${++done}/${downloads.length} ${relative}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, downloads.length) }, worker));
  await fs.mkdir(content, { recursive: true });
  await fs.writeFile(path.join(content, '_upload-times.json'), JSON.stringify(Object.fromEntries(keys.filter(item => item.uploadedAt !== null).map(item => [item.key.slice('albums/'.length), item.uploadedAt]))));
  // Keep the complete manifest for page-hash reuse, even with zero source matches.
  if (prior) await fs.writeFile(path.join(cacheDirectory, 'prior-gallery.json'), JSON.stringify(prior));
  console.log(`Fetched ${done} objects from R2 into ${content}`);
  return done;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET } = process.env;
  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET) {
    throw new Error('Missing R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET');
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const incremental = process.env.CF_PAGES === '1';
  await fetchContent({
    accountId: R2_ACCOUNT_ID, accessKey: R2_ACCESS_KEY_ID, secretKey: R2_SECRET_ACCESS_KEY, bucket: R2_BUCKET,
    content: path.resolve(root, process.env.GALLERY_CONTENT ?? '../content'),
    ...(incremental ? { cacheRoot: root, previousOrigin: 'https://life-hyper.pages.dev' } : {}),
  });
}
