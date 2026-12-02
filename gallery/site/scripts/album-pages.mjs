import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CACHE_VERSION, hash, cacheOrigin, filePath, readPrior, pageStates, pageFiles, downloadFiles, describeFile } from './incremental-cache.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const active = process.env.CF_PAGES === '1' && process.env.GALLERY_BASE === '/';

async function walk(root, relative = '') {
  const entries = await fs.readdir(path.join(root, relative), { withFileTypes: true });
  const files = await Promise.all(entries.sort((a, b) => a.name.localeCompare(b.name)).map(entry => {
    const name = path.posix.join(relative, entry.name);
    return entry.isDirectory() ? walk(root, name) : [name];
  }));
  return files.flat();
}

// Carry only reachable assets forward to avoid accumulating superseded CSS and fonts.
async function referencedAssets(dist) {
  const names = await walk(path.join(dist, '_astro'));
  const pending = [];
  const seen = new Set();
  const visit = text => {
    for (const name of names) if (!seen.has(name) && text.includes(name.split('/').pop())) { seen.add(name); pending.push(name); }
  };
  for (const file of await walk(dist)) if (file.endsWith('.html')) visit(await fs.readFile(path.join(dist, file), 'utf8'));
  for (let name; (name = pending.pop());) if (/\.(css|m?js)$/.test(name)) visit(await fs.readFile(path.join(dist, '_astro', name), 'utf8'));
  return [...seen].sort().map(name => '_astro/' + name);
}

export async function rendererHash(root) {
  const sources = (await walk(path.join(root, 'src'))).filter(file => file !== 'data/gallery.json').map(file => 'src/' + file);
  sources.push('astro.config.mjs', 'package.json', 'package-lock.json', 'scripts/build-images.mjs', 'scripts/photo-locations.mjs', 'scripts/font-ranges.mjs', 'scripts/module-preloads.mjs');
  return hash(await Promise.all(sources.map(async file => [file, hash(await fs.readFile(path.join(root, file)))])));
}

export async function prepare(root, enabled) {
  const plan = { reused: [], files: [], assets: [], origin: null };
  if (enabled) {
    const prior = await readPrior(root);
    if (prior && prior.renderer === await rendererHash(root)) {
      const { albums } = JSON.parse(await fs.readFile(path.join(root, 'src/data/gallery.json'), 'utf8'));
      const states = pageStates(albums);
      for (const entry of prior.albums) {
        for (const [slug, state] of Object.entries(entry.pageHashes)) {
          if (states[slug] !== state) continue;
          const paths = pageFiles(slug);
          const files = paths.map(name => entry.pageFiles.find(file => file.path === name));
          if (files.some(file => !file)) throw Error('Cached album is missing a language page: ' + slug);
          plan.reused.push(slug);
          plan.files.push(...files);
        }
      }
      if (plan.reused.length) {
        plan.origin = cacheOrigin(prior.origin);
        plan.assets = prior.assets;
        for (const asset of plan.assets) {
          filePath(asset.path);
          if (!/^_astro\/[A-Za-z0-9_.\/-]+$/.test(asset.path)) throw Error('Invalid cached page asset');
        }
      }
    }
  }
  await fs.mkdir(path.join(root, '.cache'), { recursive: true });
  await fs.writeFile(path.join(root, '.cache/album-pages.json'), JSON.stringify(plan));
  console.log(`[gallery] reusing ${plan.reused.length * 3} unchanged album/photo pages; shared pages remain current`);
  return plan;
}

export async function finish(root, enabled, request = fetch) {
  if (!enabled) return;
  const dist = path.join(root, 'dist');
  const plan = JSON.parse(await fs.readFile(path.join(root, '.cache/album-pages.json'), 'utf8'));
  if (plan.files.length) {
    await downloadFiles([...plan.files, ...plan.assets], plan.origin, dist, request);
    console.log(`[gallery] restored ${plan.files.length} unchanged pages and their versioned assets`);
  }
  const { albums } = JSON.parse(await fs.readFile(path.join(root, 'src/data/gallery.json'), 'utf8'));
  // Without an R2 listing (non-R2 content source) no album can be proven unchanged.
  const sources = await fs.readFile(path.join(root, '.cache/r2-sources.json'), 'utf8').then(JSON.parse, error => {
    if (error.code === 'ENOENT') return {};
    throw error;
  });
  const states = pageStates(albums);
  const entries = [];
  for (const { prepared, ...album } of albums.filter(album => !album.private)) {
    const imageFiles = [];
    for (const key of new Set(album.photos.map(photo => photo.key))) {
      if (!/^[a-f0-9]{12}$/.test(key)) throw Error('Invalid album image key');
      for (const file of await walk(path.join(dist, 'img', key))) imageFiles.push(await describeFile(dist, `img/${key}/${file}`));
    }
    const slugs = [album.slug, ...album.photos.map(photo => album.slug + '/' + photo.title)];
    entries.push({ album, sourceHash: sources[album.dir] ?? null, imageFiles,
      pageHashes: Object.fromEntries(slugs.map(slug => [slug, states[slug]])),
      pageFiles: await Promise.all(slugs.flatMap(pageFiles).map(file => describeFile(dist, file))),
    });
  }
  const assets = await Promise.all((await referencedAssets(dist)).map(file => describeFile(dist, file)));
  const cache = { version: CACHE_VERSION, origin: cacheOrigin(process.env.CF_PAGES_URL || 'https://life-hyper.pages.dev'),
    renderer: await rendererHash(root), albums: entries, assets };
  await fs.writeFile(path.join(dist, '_gallery-cache.json'), JSON.stringify(cache));
  await fs.appendFile(path.join(dist, '_headers'), '\n/_gallery-cache.json\n  Cache-Control: no-store\n  X-Robots-Tag: noindex\n');
  console.log(`[gallery] published reuse metadata for ${entries.length} public albums; private albums excluded`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'prepare') await prepare(ROOT, active);
  else if (process.argv[2] === 'finish') await finish(ROOT, active);
  else throw Error('Expected prepare or finish');
}
