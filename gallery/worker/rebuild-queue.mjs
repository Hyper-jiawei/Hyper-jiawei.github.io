// One durable CAS record, independent of album keys. Never persist request data,
// hook URLs, credentials or build logs in this publicly readable bucket.
export const STATE_KEY = 'publisher/rebuild-state.json';
export const PRODUCTION_MARKER = 'https://life-hyper.pages.dev/_publisher-build.json';
export const TIMEOUTS = { queued: 40 * 60_000, building: 25 * 60_000, deploying: 10 * 60_000 };
const DEPLOYMENT = /^https:\/\/[a-f0-9]{8}\.life-hyper\.pages\.dev$/;
const MAX_ATTEMPTS = 3;
const ERRORS = {
  configuration: '发布构建未配置：需要 DEPLOY_HOOK 和独立的 BUILD_CALLBACK_SECRET',
  storage: '内容已保存，但发布排队失败；请重试发布',
  hook: '构建触发失败',
  ambiguous: '构建触发结果未确认，正在等待构建',
  build: '构建失败，请重试发布',
  timeout: '等待构建或部署超时，请重试发布',
};
const initial = () => ({ requestedRevision: 0, publishedRevision: 0, productionVerified: false, status: 'idle', active: null, last: null,
  requestedAt: null, updatedAt: null, nextRetryAt: null, attempts: 0, error: null });
export function buildSecret(env) {
  const secret = env.BUILD_CALLBACK_SECRET;
  return typeof secret === 'string' && secret && ![env.AUTH_TOKEN, env.R2_ACCESS_KEY_ID, env.R2_SECRET_ACCESS_KEY].includes(secret) ? secret : null;
}
const configured = env => Boolean(env.DEPLOY_HOOK && buildSecret(env));
const timestamp = now => new Date(now).toISOString();

async function read(env) {
  const object = await env.BUCKET.get(STATE_KEY);
  return { state: object ? JSON.parse(await object.text()) : initial(), etag: object?.httpEtag };
}

// Re-run the transformation after each conflict: never write a stale requestedRevision.
async function change(env, transform, now) {
  for (let attempt = 0; attempt < 128; attempt++) {
    const { state, etag } = await read(env);
    const result = transform(state);
    if (!result.write) return result.value;
    state.updatedAt = timestamp(now);
    const written = await env.BUCKET.put(STATE_KEY, JSON.stringify(state), {
      onlyIf: new Headers(etag ? { 'if-match': etag } : { 'if-none-match': '*' }),
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
    });
    if (written) return result.value;
  }
  throw new Error(ERRORS.storage);
}
const write = value => ({ write: true, value });
const unchanged = value => ({ write: false, value });

function jobView(job) {
  if (!job) return null;
  return Object.fromEntries(['id', 'revision', 'status', 'attempts', 'createdAt', 'startedAt', 'heartbeatAt', 'completedAt', 'finishedAt']
    .map(key => [key, job[key] ?? null]).concat(job.stage ? [['stage', job.stage]] : []));
}
function view(state) {
  return { requestedRevision: state.requestedRevision, publishedRevision: state.productionVerified ? state.publishedRevision : 0, status: state.status,
    active: jobView(state.active), last: jobView(state.last), requestedAt: state.requestedAt, updatedAt: state.updatedAt,
    nextRetryAt: state.nextRetryAt, attempts: state.attempts, error: state.error };
}
export async function status(env) { return view((await read(env)).state); }

export async function enqueue(env, now = Date.now()) {
  const append = (state, storageFailure = false) => {
    state.requestedRevision++;
    state.requestedAt = timestamp(now);
    if (!configured(env) || storageFailure) {
      state.error = storageFailure ? ERRORS.storage : ERRORS.configuration;
      // Do not clear an in-flight job even if configuration has changed.
      if (!state.active) state.status = 'failed';
    } else if (!state.active && state.status !== 'failed') {
      state.status = 'queued';
      state.error = null;
    }
    return write({ revision: state.requestedRevision, ...(state.error && { status: state.status, error: state.error }) });
  };
  try { return await change(env, state => append(state), now); }
  catch {
    // A temporary queue failure still gets a durable failed revision when R2
    // recovers. A total R2 outage cannot be made transactional with an album PUT:
    // report revision:null rather than falsely acknowledging a durable enqueue.
    try { return await change(env, state => append(state, true), now); }
    catch { return { revision: null, status: 'failed', error: '内容已保存，但发布排队失败；请重新保存配置以排队，无需重传原图' }; }
  }
}

export async function retry(env, now = Date.now()) {
  return change(env, state => {
    if (state.active) return unchanged({ code: 409, message: '构建仍在进行中，请等待状态更新' });
    if (state.requestedRevision <= state.publishedRevision) return unchanged({ code: 200, state: view(state) });
    if (!configured(env)) {
      state.status = 'failed'; state.error = ERRORS.configuration;
      return write({ code: 503, state: view({ ...state, updatedAt: timestamp(now) }) });
    }
    state.status = 'queued'; state.attempts = 0; state.nextRetryAt = null; state.error = null;
    return write({ code: 200, state: view({ ...state, updatedAt: timestamp(now) }) });
  }, now);
}

export async function callback(env, payload, now = Date.now()) {
  if (!payload || !['start', 'heartbeat', 'complete', 'fail'].includes(payload.action)) return { code: 400, message: '无效的构建回调' };
  if (payload.action === 'start' && (typeof payload.deploymentUrl !== 'string' || !DEPLOYMENT.test(payload.deploymentUrl))) {
    return { code: 400, message: '无效的构建部署地址' };
  }
  if (payload.action !== 'start' && (typeof payload.id !== 'string' || !payload.id)) return { code: 400, message: '无效的构建任务' };
  if (payload.stage != null && !['reading', 'images', 'pages', 'assembling'].includes(payload.stage)) return { code: 400, message: '无效的构建阶段' };
  return change(env, state => {
    const job = state.active;
    if (payload.action === 'start') {
      if (!job) {
        if (state.requestedRevision !== 0 || payload.branch !== 'main' || !configured(env)) return unchanged({ code: 200, result: { id: null, revision: 0 } });
        state.requestedRevision = 1; state.requestedAt = timestamp(now); state.attempts = 1;
        state.status = 'building'; state.error = null;
        state.active = { id: crypto.randomUUID(), revision: 1, status: 'building', attempts: 1, deploymentUrl: payload.deploymentUrl,
          createdAt: timestamp(now), startedAt: timestamp(now), heartbeatAt: timestamp(now), completedAt: null, finishedAt: null };
        return write({ code: 200, result: { id: state.active.id, revision: 1 } });
      }
      if (job.status !== 'queued') return unchanged({ code: 409, message: '另一个构建批次正在运行' });
      if (!job.deploymentUrl) return unchanged({ code: 425, message: '正在确认构建触发结果，请稍后回传' });
      if (job.deploymentUrl !== payload.deploymentUrl) return unchanged({ code: 409, message: '构建不属于当前触发批次' });
      job.revision = state.requestedRevision;
      job.status = state.status = 'building';
      job.startedAt = job.heartbeatAt = timestamp(now);
      state.error = null;
      return write({ code: 200, result: { id: job.id, revision: job.revision } });
    }
    if (!job || job.id !== payload.id || !['building', 'deploying'].includes(job.status)) {
      return unchanged({ code: 409, message: '构建任务已失效' });
    }
    if (payload.action === 'heartbeat') {
      if (job.status !== 'building') return unchanged({ code: 409, message: '构建任务已结束' });
      job.heartbeatAt = timestamp(now);
      if (payload.stage) job.stage = payload.stage;
    } else if (payload.action === 'complete') {
      if (job.status === 'deploying') return unchanged({ code: 200, result: { ok: true } });
      job.status = state.status = 'deploying'; job.completedAt = timestamp(now);
    } else {
      finishFailure(state, ERRORS.build, now, true);
    }
    return write({ code: 200, result: { ok: true } });
  }, now);
}

function finishFailure(state, error, now, automatic = false) {
  state.last = { ...state.active, status: 'failed', finishedAt: timestamp(now) };
  state.active = null;
  state.error = error;
  state.status = automatic && state.attempts < MAX_ATTEMPTS ? 'queued' : 'failed';
  state.nextRetryAt = state.status === 'queued' ? timestamp(now + (state.attempts === 1 ? 60_000 : 5 * 60_000)) : null;
}

async function marker(fetcher, url, job) {
  try {
    const response = await fetcher(url, { cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return response.status === 404 ? false : null;
    const data = await response.json();
    return data.id === job.id && Number.isSafeInteger(data.revision) && data.revision >= job.revision;
  } catch { return null; }
}

export async function tick(env, { now = Date.now(), fetcher = globalThis.fetch, uuid = () => crypto.randomUUID() } = {}) {
  let snapshot = (await read(env)).state;
  const late = snapshot.last;
  if (late?.status === 'failed' && late.completedAt && late.deploymentUrl &&
      (!snapshot.productionVerified || late.revision > snapshot.publishedRevision)) {
    const immutable = await marker(fetcher, late.deploymentUrl + '/_publisher-build.json', late);
    const production = await marker(fetcher, PRODUCTION_MARKER, late);
    if (immutable && production) {
      const recovered = await change(env, state => {
        if (state.last?.id !== late.id || (state.productionVerified && state.publishedRevision >= late.revision)) return unchanged(false);
        state.publishedRevision = Math.max(state.publishedRevision, late.revision);
        state.productionVerified = true;
        state.last = { ...state.last, status: 'live', finishedAt: timestamp(now) };
        if (state.active?.status === 'queued' && !state.active.deploymentUrl && state.active.revision <= state.publishedRevision) state.active = null;
        if (!state.active) {
          state.status = state.requestedRevision > state.publishedRevision ? 'queued' : 'live';
          state.attempts = 0; state.nextRetryAt = null; state.error = null;
        }
        return write(true);
      }, now);
      if (recovered) return;
    }
  }
  if (snapshot.active) {
    const job = snapshot.active;
    const immutable = job.deploymentUrl && await marker(fetcher, job.deploymentUrl + '/_publisher-build.json', job);
    // Check production even during ambiguous trigger waits; an immutable marker
    // remains required before acknowledging a managed deployment as live.
    const production = await marker(fetcher, PRODUCTION_MARKER, job);
    await change(env, state => {
      if (state.active?.id !== job.id) return unchanged();
      const current = state.active;
      // A concurrent start can raise the claimed revision while a poll is pending.
      if (immutable && production && current.revision === job.revision && current.deploymentUrl === job.deploymentUrl) {
        state.publishedRevision = Math.max(state.publishedRevision, current.revision);
        state.productionVerified = true;
        state.last = { ...current, status: 'live', finishedAt: timestamp(now) };
        state.active = null; state.attempts = 0; state.nextRetryAt = null; state.error = null;
        state.status = state.requestedRevision > state.publishedRevision ? 'queued' : 'live';
        return write();
      }
      const since = current.status === 'building' ? current.heartbeatAt : current.status === 'deploying' ? current.completedAt : current.createdAt;
      if (now - Date.parse(since) >= TIMEOUTS[current.status]) {
        finishFailure(state, ERRORS.timeout, now, true);
        return write();
      }
      return unchanged();
    }, now);
    return;
  }
  if (snapshot.productionVerified && snapshot.last?.status === 'live') {
    const last = snapshot.last;
    const production = await marker(fetcher, PRODUCTION_MARKER, last);
    if (production === false) await change(env, state => {
      if (state.active || state.last?.id !== last.id || !state.productionVerified) return unchanged();
      state.productionVerified = false;
      if (state.requestedRevision <= state.publishedRevision) state.requestedRevision = state.publishedRevision + 1;
      state.requestedAt = timestamp(now);
      state.status = 'queued'; state.attempts = 0; state.nextRetryAt = null;
      state.error = '线上版本发生变化，正在重新核实并重建';
      return write();
    }, now);
  }
  const id = uuid();
  const claimed = await change(env, state => {
    if (state.active || state.status === 'failed' || state.requestedRevision <= state.publishedRevision ||
        (state.nextRetryAt && Date.parse(state.nextRetryAt) > now)) return unchanged(null);
    if (!configured(env)) {
      state.status = 'failed'; state.error = ERRORS.configuration; state.nextRetryAt = null;
      return write(null);
    }
    state.attempts++;
    state.status = 'queued'; state.error = null; state.nextRetryAt = null;
    state.active = { id, revision: state.requestedRevision, status: 'queued', attempts: state.attempts,
      createdAt: timestamp(now), startedAt: null, heartbeatAt: null, completedAt: null, finishedAt: null };
    return write(id);
  }, now);
  if (!claimed) return;
  let outcome, deploymentUrl;
  try {
    const response = await fetcher(env.DEPLOY_HOOK, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    if (!response.ok) outcome = 'rejected';
    else {
      const data = await response.json();
      if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(data.result?.id)) {
        deploymentUrl = `https://${data.result.id.slice(0, 8)}.life-hyper.pages.dev`;
        outcome = 'accepted';
      } else outcome = 'ambiguous';
    }
  } catch { outcome = 'ambiguous'; }
  if (outcome === 'accepted') {
    await change(env, state => {
      if (state.active?.id !== claimed || state.active.status !== 'queued') return unchanged();
      state.active.deploymentUrl = deploymentUrl;
      return write();
    }, now);
    return;
  }
  await change(env, state => {
    if (state.active?.id !== claimed || state.active.status !== 'queued') return unchanged();
    if (outcome === 'rejected') finishFailure(state, ERRORS.hook, now, true);
    else state.error = ERRORS.ambiguous;
    return write();
  }, now);
}
