import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENDPOINT = 'https://life-hyper-api.hyper-jiawei.workers.dev/api/rebuild/build';

export async function runCloudflareBuild({ root = ROOT, env = process.env, request = fetch, run = runCommand, interval = setInterval, cancel = clearInterval, pause = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  if (!env.BUILD_CALLBACK_SECRET) throw Error('Missing BUILD_CALLBACK_SECRET for rebuild status reporting');
  let job, heartbeat;
  const report = async (action, extra = {}) => {
    const response = await request(ENDPOINT, {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.BUILD_CALLBACK_SECRET },
      body: JSON.stringify({ action, ...(job?.id ? { id: job.id } : {}), ...extra }),
    });
    if (!response.ok) throw Object.assign(Error(`Rebuild status ${action} failed: ${response.status}`), { status: response.status });
    return response.json();
  };
  try {
    for (let attempt = 0; attempt < 20; attempt++) {
      try { job = await report('start', { deploymentUrl: env.CF_PAGES_URL, branch: env.CF_PAGES_BRANCH }); break; }
      catch (error) { if (error.status !== 425 || attempt === 19) throw error; await pause(1000); }
    }
    if (job.id) heartbeat = interval(() => void report('heartbeat').catch(() => console.log('[gallery] Build heartbeat temporarily unavailable')), 30000);
    if (job.id) await report('heartbeat', { stage: 'reading' });
    await run(process.execPath, ['scripts/fetch-r2-content.mjs'], { root, env });
    if (job.id) await report('heartbeat', { stage: 'images' });
    await run(process.execPath, ['scripts/build-images.mjs'], { root, env });
    await run(process.execPath, ['scripts/prefix-gallery.mjs'], { root, env });
    await run(process.execPath, ['scripts/album-pages.mjs', 'prepare'], { root, env });
    if (job.id) await report('heartbeat', { stage: 'pages' });
    await run(process.execPath, ['node_modules/astro/bin/astro.mjs', 'build'], { root, env });
    await run(process.execPath, ['scripts/nested-404.mjs'], { root, env });
    await run(process.execPath, ['scripts/album-pages.mjs', 'finish'], { root, env });
    await fs.writeFile(path.join(root, 'dist/_publisher-build.json'), JSON.stringify({ id: job.id, revision: job.revision }));
    await fs.appendFile(path.join(root, 'dist/_headers'), '\n/_publisher-build.json\n  Cache-Control: no-store\n  X-Robots-Tag: noindex\n');
    if (job.id) await report('heartbeat', { stage: 'assembling' });
    await run(process.execPath, ['../../scripts/assemble.mjs', '--gallery-only'], { root, env });
    if (job.id) await report('complete');
    console.log('[gallery] Build artifacts ready; online status waits for production deployment verification');
  } catch (error) {
    if (job?.id) await report('fail').catch(() => console.log('[gallery] Failure report unavailable; background timeout will recover the queue'));
    throw error;
  } finally {
    if (heartbeat) cancel(heartbeat);
  }
}

function runCommand(command, args, { root, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, env: { ...env, GALLERY_BASE: '/' }, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code, signal) => code === 0 ? resolve() : reject(Error(`Gallery build stage failed: ${args[0]} (${signal ?? code})`)));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await runCloudflareBuild();
