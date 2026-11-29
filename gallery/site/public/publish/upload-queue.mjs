// Copy editor values, but retain immutable Blob handles and the WeakMap-bound target.
function immutable(value) {
  if (value instanceof Blob || value === null || typeof value !== 'object') return value;
  const next = Array.isArray(value) ? value.map(immutable) : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, immutable(item)]));
  return Object.freeze(next);
}
export function uploadSnapshot({ album, photos, selection, target, allowUpdate = false }) {
  return Object.freeze({ album: immutable(album), photos: immutable(photos), selection: immutable(selection), target, allowUpdate: !!allowUpdate });
}
const revisionOf = value => Number.isSafeInteger(value) && value > 0 ? value : null;
export const RECEIPT_KEY = 'hyper-publish-receipts-v1';
export function completedReceipt(task) {
  return { title: String(task.title), slug: String(task.slug), revision: revisionOf(task.revision), createdAt: task.createdAt, startedAt: task.startedAt, savedAt: task.savedAt };
}
export function readReceipts(store) {
  try {
    const values = JSON.parse(store?.getItem(RECEIPT_KEY) ?? '[]');
    if (!Array.isArray(values)) return [];
    return values.filter(value => typeof value?.title === 'string' && typeof value.slug === 'string' && typeof value.savedAt === 'string' && Number.isFinite(Date.parse(value.savedAt)))
      .slice(-100).map(value => completedReceipt(value));
  } catch { return []; }
}
export function writeReceipts(store, tasks) {
  try { store?.setItem(RECEIPT_KEY, JSON.stringify(tasks.filter(task => task.savedAt).slice(-100).map(completedReceipt))); } catch {}
}

export function uploadQueue({ execute, onChange = () => {}, onSettled = () => {}, now = () => new Date().toISOString(), receipts = [] }) {
  let sequence = 0, running = false;
  const tasks = receipts.map(receipt => ({ ...completedReceipt(receipt), id: `restored-${++sequence}`, status: 'saved', updatedAt: receipt.savedAt }));
  const pending = [];
  const emit = () => onChange(tasks.map(task => ({ ...task, progress: task.progress && { ...task.progress } })));
  const drain = async () => {
    if (running) return;
    running = true;
    try {
      while (pending.length) {
        const job = pending.shift(), task = job.task;
        task.status = 'uploading'; task.startedAt = now(); task.updatedAt = task.startedAt; emit();
        try {
          const result = await execute(job.snapshot, event => {
            task.progress = { ...event }; task.updatedAt = now();
            // Only a fully returned storage operation is a completed receipt.
            if (event.phase !== 'saved') task.status = event.phase;
            emit();
          }, text => { task.activity = text; task.updatedAt = now(); emit(); });
          task.status = 'saved'; task.revision = revisionOf(result?.rebuild?.revision);
          task.savedAt = now(); task.updatedAt = task.savedAt;
          delete task.progress; delete task.activity;
        } catch {
          task.status = 'upload-failed'; task.updatedAt = now();
          task.error = '提交未完成，可能已有部分原图或配置写入。请刷新往期专辑核对，不要直接重传；此处仅支持重试重建。';
        }
        // Drop the snapshot/client closure (and its Blobs) as soon as the job ends.
        job.snapshot = undefined;
        emit();
        try { await onSettled({ ...task }); } catch {}
      }
    } finally { running = false; emit(); }
  };
  return {
    enqueue(input) {
      if (tasks.some(task => task.slug === input.album.slug && ['waiting', 'uploading', 'saving', 'removing'].includes(task.status))) throw Error('此专辑已在上传队列中，请完成后刷新再编辑。');
      const snapshot = uploadSnapshot(input), createdAt = now();
      const task = { id: `upload-${++sequence}`, title: snapshot.album.title, slug: snapshot.album.slug, status: 'waiting', createdAt, updatedAt: createdAt };
      tasks.push(task); pending.push({ snapshot, task }); emit(); void drain();
      return task.id;
    },
    record(receipt) {
      const task = { ...completedReceipt(receipt), id: `receipt-${++sequence}`, status: 'saved', updatedAt: receipt.savedAt };
      tasks.push(task); emit(); return task.id;
    },
    get tasks() { return tasks.map(task => ({ ...task, progress: task.progress && { ...task.progress } })); },
    get pending() { return running || pending.length > 0; },
    hasPending(slug) { return tasks.some(task => task.slug === slug && ['waiting', 'uploading', 'saving', 'removing'].includes(task.status)); },
  };
}

export function taskView(task, state, tasks = []) {
  const index = tasks.filter(item => item.status === 'waiting').findIndex(item => item.id === task.id);
  if (task.status === 'waiting') return { stage: 'upload', label: `等待上传 · 队列第 ${index + 1} 位`, detail: '按提交顺序上传。原图仍在本页，请勿关闭或刷新。' };
  if (task.status === 'upload-failed') return { stage: 'failed', label: '上传 / 保存未完成', detail: task.error };
  if (task.status !== 'saved') {
    const progress = task.progress;
    const percent = progress?.totalBytes > 0 ? Math.floor(100 * progress.completedBytes / progress.totalBytes) : null;
    const label = task.status === 'saving' ? '原图已传完 · 正在保存配置' : task.status === 'removing' ? '配置已保存 · 清理移除的原图' : progress?.photoIndex ? `上传图片 ${progress.photoIndex}/${progress.photoCount}${percent === null ? '' : ` · ${percent}%`}` : '正在检查专辑并准备上传';
    const bytes = progress?.totalBytes > 0 ? ` · 已传 ${(progress.completedBytes / 1024 ** 2).toFixed(2)} / ${(progress.totalBytes / 1024 ** 2).toFixed(2)} MiB` : '';
    return { stage: 'upload', label, detail: (task.activity || progress?.file || '保持页面打开，可以继续整理下一辑。') + bytes, percent };
  }
  const revision = revisionOf(task.revision);
  if (!revision) return { stage: 'failed', label: '已保存 R2 · 排队未确认', detail: '服务未返回本次修订号，不能确认对应作品已上线。请刷新往期专辑，重新保存配置以排队，无需重传原图。' };
  if (!state) return { stage: 'queued', label: `已保存 R2 · 修订 ${revision} 状态未知`, detail: '连接发布令牌后自动核实；不会重新上传照片。' };
  if (state.publishedRevision >= revision) return { stage: 'live', label: '已上线', detail: `已确认线上版本包含修订 ${revision}。` };
  const active = state.active?.revision;
  const current = Number.isSafeInteger(active) && active >= revision;
  if (current && state.status === 'queued') return { stage: 'queued', label: '当前合并批次 · 等待构建启动', detail: `修订 ${revision} 已进入待启动批次；正式开始读取 R2 前还可合并后续修改。` };
  if (current && ['building', 'deploying'].includes(state.status)) return { stage: state.status, label: state.status === 'building' ? '当前批次 · 正在重建' : '当前批次 · 正在部署', detail: `修订 ${revision} 已包含在当前批次 ${active} 中；部署确认后才算上线。` };
  if (state.status === 'failed' && (!Number.isSafeInteger(active) || current)) return { stage: 'failed', label: '已保存 R2 · 重建失败', detail: '原图无需重传。连接后可点击「重试重建」。' };
  const next = tasks.filter(item => item.status === 'saved' && revisionOf(item.revision) && item.revision > state.publishedRevision && (!Number.isSafeInteger(active) || item.revision > active)).sort((a, b) => a.revision - b.revision || String(a.createdAt).localeCompare(String(b.createdAt)));
  const position = next.findIndex(item => item.id === task.id) + 1;
  return { stage: 'queued', label: `已保存 R2 · ${Number.isSafeInteger(active) ? '下一合并批次' : '等待重建'}${position > 0 ? ` · 本页第 ${position} 项` : ''}`, detail: `修订 ${revision} 等待后台处理。多个修改可合并，顺序不是独立构建次数。` };
}
export function elapsed(start, end = Date.now()) {
  const time = Date.parse(start);
  if (!Number.isFinite(time)) return '';
  const seconds = Math.max(0, Math.floor((end - time) / 1000));
  return seconds < 60 ? `${seconds} 秒` : seconds < 3600 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds % 3600 / 60)} 分`;
}
