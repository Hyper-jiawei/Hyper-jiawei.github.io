export function rebuildView(state, targetRevision = 0) {
  if (!Number.isSafeInteger(state?.requestedRevision) || state.requestedRevision < 0 || !Number.isSafeInteger(state?.publishedRevision) || state.publishedRevision < 0 || state.publishedRevision > state.requestedRevision) throw Error('重建状态无效');
  if (state.active && (!Number.isSafeInteger(state.active.revision) || state.active.revision < 1)) throw Error('当前重建批次无效');
  const ownLive = targetRevision > 0 && state.publishedRevision >= targetRevision;
  const labels = {
    idle: '尚无待重建内容', queued: '已保存 · 等待重建', building: '正在重建图库',
    deploying: '构建完成 · 正在部署', live: '已上线', failed: '重建未完成',
  };
  const messages = {
    idle: '上传后会在这里自动显示重建进度。',
    queued: '后台定期检查队列；已有构建时，后续修改会等待并合并。可以继续上传，不必刷新图库。',
    building: '后台正在读取 R2 内容、处理照片并生成页面。新的修改进入下一合并批次。',
    deploying: '页面已生成，等待 Cloudflare 部署及线上版本确认；此时还不算已上线。',
    live: '已确认对应版本在线上可访问，可以打开图库查看。',
    failed: '原图和配置仍保存在 R2。请重试重建，无需重新上传照片。',
  };
  if (!Object.hasOwn(labels, state.status)) throw Error('无法识别重建状态');
  const stages = { reading: '读取已保存的 R2 专辑', images: '处理照片与复用缓存', pages: '生成图库和照片详情页', assembling: '组装部署文件' };
  const pending = state.requestedRevision > state.publishedRevision;
  const activeRevision = state.active?.revision;
  const merged = Math.max(0, state.requestedRevision - Math.max(state.publishedRevision, activeRevision ?? 0));
  return {
    label: ownLive && pending ? '本次作品已上线 · 后续更新处理中' : labels[state.status] + (state.status === 'building' && stages[state.active?.stage] ? ` · ${stages[state.active.stage]}` : ''),
    message: (ownLive && pending ? '你刚才提交的版本已上线；其他更新仍在排队或重建。' : messages[state.status]) + (state.nextRetryAt ? ` 自动重试时间：${new Date(state.nextRetryAt).toLocaleTimeString('zh-CN')}（已尝试 ${state.attempts}/3 次）。` : '') + (state.error ? ` ${state.error}` : ''),
    status: state.status, ownLive, pending, canRetry: state.status === 'failed' && pending,
    queue: `${activeRevision ? `当前批次：至修订 ${activeRevision}` : '当前没有运行批次'} · ${merged ? `下一合并批次：${merged} 个修订` : '没有后续排队修订'} · 线上修订 ${state.publishedRevision}`,
    updatedAt: state.updatedAt ?? state.active?.updatedAt ?? null,
  };
}

export function rebuildMonitor({ render, schedule = setTimeout, cancel = clearTimeout, now = () => new Date().toISOString() }) {
  let client, generation = 0, timer, targetRevision = 0, inFlight, retrying = false;
  const clear = () => { if (timer !== undefined) cancel(timer); timer = undefined; };
  const stop = () => { generation++; client = undefined; inFlight = undefined; clear(); };
  const poll = () => {
    if (!client) return Promise.resolve();
    if (inFlight) return inFlight;
    clear();
    const version = generation, api = client;
    const request = (async () => {
      try {
        const state = await (await api('GET', '/rebuild')).json();
        if (version !== generation || api !== client) return;
        render({ ...rebuildView(state, targetRevision), state, checkedAt: now() });
      } catch (error) {
        if (version !== generation || api !== client) return;
        render({ status: 'unavailable', label: '暂时无法读取重建状态', message: error.status === 401 ? '连接已失效，请重新连接发布令牌。' : '可能是网络中断；状态未知，不会重新上传，恢复连接后自动继续检查。', canRetry: false, needsAuth: error.status === 401, checkedAt: now() });
        if (error.status === 401) { stop(); return; }
      }
      if (version === generation && api === client) timer = schedule(() => void poll(), 10000);
    })();
    inFlight = request;
    void request.finally(() => { if (inFlight === request) inFlight = undefined; });
    return request;
  };
  return {
    start(api) { stop(); client = api; return poll(); },
    stop,
    track(revision) { if (Number.isSafeInteger(revision) && revision > 0) targetRevision = Math.max(targetRevision, revision); },
    refresh() { return poll(); },
    async retry() {
      if (!client) throw Error('请先连接发布令牌');
      if (retrying) return;
      retrying = true;
      const api = client, version = generation;
      try {
        await api('POST', '/rebuild/retry');
        if (version === generation && api === client) { await inFlight; await poll(); }
      } finally { retrying = false; }
    },
  };
}
