import type { APIRoute } from 'astro';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const heifDir = dirname(createRequire(import.meta.url).resolve('libheif-js/package.json'));

export const GET: APIRoute = async () => {
  const [license, bundle] = await Promise.all([
    readFile(join(heifDir, 'libheif-wasm', 'LICENSE'), 'utf8'),
    readFile(join(heifDir, 'libheif-wasm', 'libheif-bundle.mjs'), 'utf8'),
  ]);
  return new Response(`/*!\n${license}\n*/\n${bundle}`, {
    headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
  });
};