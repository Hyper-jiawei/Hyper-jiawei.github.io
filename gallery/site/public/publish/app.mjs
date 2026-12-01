import { connectionVault } from './connection.mjs';
import { configFor, storage, selectedFiles, enableHeicBrands, readPhotoDate, publicationFor, photoTitle } from './core.mjs';
import { fileParsers, parse as parseExif, gps } from './photo-exif.js';
import { listAlbums, loadAlbum, editConfig, updateAlbum, deleteAlbum, readPhotoBlob, publishAlbum } from './storage.mjs';
import { load, dump, CORE_SCHEMA } from './album-yaml.js';
import { rebuildMonitor } from './rebuild-status.mjs';
import { uploadQueue, taskView, elapsed, readReceipts, writeReceipts } from './upload-queue.mjs';
import { isHeic, heicPreview } from './heic-preview.mjs';
import { photoCoords, resolvePlace, settlePlaces } from './photo-place.mjs';
const loadYaml=text=>load(text,{schema:CORE_SCHEMA});
const dumpYaml=value=>dump(value,{schema:CORE_SCHEMA,lineWidth:-1,noRefs:true});
enableHeicBrands(fileParsers);
const $=id=>document.getElementById(id);
let photos=[], urls=[], api, busy=false, reading=false, selection={kind:'single'};
let editing, historyData, historyVersion=0, historyLoading=false;
const photoSize=p=>p.blob?.size??p.remote?.size??0;
const pickers={files:'single',folder:'folder',albumFiles:'album'};
const vault=connectionVault();
let connectionVersion=0, connecting=false, authWrites=Promise.resolve();
let buildState, buildView, checkingBuild=false, retryingBuild=false, historyDirty=false, historyRefreshScheduled=false;
let wake, wakeVersion=0, wasUploading=false, lastAnnouncement='';
const receiptStore=(()=>{try{return sessionStorage;}catch{return undefined;}})();
const beforeUploadExit=event=>{event.preventDefault();event.returnValue='';};
const uploads=uploadQueue({
  receipts:readReceipts(receiptStore),
  execute:(snapshot,onProgress,onActivity)=>snapshot.target
    ?updateAlbum(api,snapshot.target,snapshot.album,snapshot.photos,onActivity,dumpYaml,onProgress)
    :publishAlbum(api,snapshot.album,snapshot.photos,snapshot.allowUpdate,onActivity,dumpYaml,onProgress),
  onChange:()=>{renderTasks();syncUploadGuard();updateControls();},
  onSettled:task=>{
    writeReceipts(receiptStore,uploads.tasks);
    historyDirty=true;
    if(task.revision)monitor.track(task.revision);
    if(api&&navigator.onLine)void monitor.refresh();
  },
});
const monitor=rebuildMonitor({render:view=>{
  buildView=view;buildState=view.state;renderBuild();renderTasks();
}});
function syncUploadGuard(){
  const pending=uploads.pending;
  if(pending===wasUploading)return;
  wasUploading=pending;
  const version=++wakeVersion;
  if(pending){
    window.addEventListener('beforeunload',beforeUploadExit);
    void navigator.wakeLock?.request('screen').then(lock=>{if(version!==wakeVersion)void lock.release();else wake=lock;}).catch(()=>{});
  }else{
    window.removeEventListener('beforeunload',beforeUploadExit);
    void wake?.release();wake=undefined;
  }
}
function queueHistoryRefresh(){
  if(!historyDirty||historyRefreshScheduled||!api||busy||reading||historyLoading||connecting)return;
  historyRefreshScheduled=true;
  queueMicrotask(()=>{
    historyRefreshScheduled=false;
    if(!historyDirty||!api||busy||reading||historyLoading||connecting)return;
    historyDirty=false;void refreshAlbums();
  });
}
function renderBuild(){
  $('buildStatus').textContent=buildView?.label??(api?'正在检查重建状态…':'连接后自动检查重建状态');
  $('buildMessage').textContent=buildView?.message??'保存 R2 后进入重建队列；没有线上修订证明，不会标记作品已上线。';
  $('buildQueue').textContent=buildView?.queue??'后台队列状态未知。';
  $('retryBuild').hidden=!buildView?.canRetry;
  $('checkBuild').disabled=!api||buildView?.needsAuth||checkingBuild||retryingBuild||!navigator.onLine;
  $('retryBuild').disabled=!api||retryingBuild||checkingBuild||!navigator.onLine;
  $('checkBuild').textContent=checkingBuild?'检查中…':'检查状态';
  $('retryBuild').textContent=retryingBuild?'正在请求…':'重试重建';
  updateTaskTimes();
}
function updateTaskTimes(){
  for(const node of $('taskList').querySelectorAll('[data-task-time]')){
    const task=uploads.tasks.find(item=>item.id===node.dataset.taskTime);if(!task)continue;
    const timestamp=task.savedAt??task.updatedAt??task.createdAt;
    const stamp=new Date(timestamp).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit'});
    const duration=task.startedAt?elapsed(task.startedAt,task.savedAt?Date.parse(task.savedAt):task.status==='upload-failed'?Date.parse(task.updatedAt):Date.now()):'';
    node.textContent=`${task.savedAt?'保存':'最近活动'} ${stamp}${duration?` · ${task.savedAt||task.status==='upload-failed'?'上传用时':'已进行'} ${duration}`:''}`;
  }
  $('buildChecked').textContent=buildView?.checkedAt?`最近检查 ${new Date(buildView.checkedAt).toLocaleTimeString('zh-CN')} · ${elapsed(buildView.checkedAt)}前${buildState?.active?.startedAt?` · 批次开始 ${new Date(buildState.active.startedAt).toLocaleTimeString('zh-CN')}，已进行 ${elapsed(buildState.active.startedAt)}`:''}${buildState?.active?.heartbeatAt?` · 构建最近回传 ${new Date(buildState.active.heartbeatAt).toLocaleTimeString('zh-CN')}（${elapsed(buildState.active.heartbeatAt)}前）`:''}`:'尚未检查';
}
function renderTasks(){
  const tasks=uploads.tasks,pending=tasks.filter(task=>['waiting','uploading','saving','removing'].includes(task.status));
  $('taskCount').textContent=tasks.length?`${tasks.length} 项提交 · ${pending.length} 项待上传完成`:'本页暂无提交';
  $('taskSummary').hidden=!tasks.length;
  $('taskSummary').textContent=`${pending.length?`${pending.length} 项上传中 / 排队`:`${tasks.length} 项提交记录`} · 查看进度`;
  $('taskList').replaceChildren();
  const changes=[];
  for(const task of tasks){
    const view=taskView(task,buildState,tasks),row=document.createElement('article');
    row.className='task-row';row.dataset.stage=view.stage;row.dataset.taskId=task.id;
    const title=document.createElement('strong');title.className='photo-name';title.textContent=task.title;
    const state=document.createElement('div');state.className='task-state';state.textContent=view.label;
    const steps=document.createElement('ol');steps.className='task-steps';steps.setAttribute('aria-label','发布阶段');
    const stages=[['upload','上传'],['queued','排队'],['building','重建'],['deploying','部署'],['live','上线']];
    const current=view.stage==='failed'?(task.savedAt?2:0):stages.findIndex(([key])=>key===view.stage);
    stages.forEach(([key,label],index)=>{const step=document.createElement('li');step.textContent=label;step.className=index<current?'done':index===current?(view.stage==='failed'?'failed':'current'):'';if(index===current)step.setAttribute('aria-current','step');steps.append(step);});
    row.append(title,state,steps);
    if(view.percent!==undefined&&view.percent!==null){const progress=document.createElement('progress');progress.max=100;progress.value=view.percent;progress.setAttribute('aria-label',`${task.title} 原图上传字节进度`);row.append(progress);}
    const detail=document.createElement('p');detail.className='hint';detail.textContent=view.detail;
    const timing=document.createElement('p');timing.className='hint task-time';timing.dataset.taskTime=task.id;
    const path=document.createElement('p');path.className='hint';path.textContent=`albums/${task.slug}/${task.revision?` · 修订 ${task.revision}`:''}`;
    row.append(detail,timing,path);$('taskList').append(row);
    changes.push(`${task.id}:${view.stage}:${view.label.replace(/ · \d+%/,'')}`);
  }
  const signature=`${buildView?.status??'unknown'}|${changes.join('|')}`;
  if(signature!==lastAnnouncement){lastAnnouncement=signature;$('taskAnnouncement').textContent=[buildView?.label,...tasks.map(task=>`${task.title}：${taskView(task,buildState,tasks).label.replace(/ · \d+%/,'')}`)].filter(Boolean).join('。');}
  updateTaskTimes();
}
function resumeBuildMonitor(){
  if(api&&navigator.onLine)void monitor.start(api);
  else{monitor.stop();buildState=undefined;buildView={status:'unavailable',label:api?'网络离线 · 重建状态未知':'已断开 · 重建状态未知',message:'完成的提交记录仍在本页；恢复连接后会核实对应修订，不会重新上传。',canRetry:false};renderBuild();renderTasks();}
}
$('checkBuild').onclick=async()=>{
  if(!api||checkingBuild||retryingBuild)return;
  checkingBuild=true;renderBuild();try{await monitor.refresh();}finally{checkingBuild=false;renderBuild();}
};
$('retryBuild').onclick=async()=>{
  if(!api||retryingBuild||!buildView?.canRetry)return;
  retryingBuild=true;$('buildAction').textContent='只重试后台重建，不会重新上传原图。';$('buildAction').className='hint';renderBuild();
  try{await monitor.retry();$('buildAction').textContent='重建请求已提交，请查看后台队列状态。';}
  catch{$('buildAction').textContent='重建请求未确认，请检查连接后再检查状态；未重传任何照片。';$('buildAction').className='hint error';}
  finally{retryingBuild=false;renderBuild();}
};
window.addEventListener('offline',resumeBuildMonitor);
window.addEventListener('online',()=>{resumeBuildMonitor();historyDirty=true;queueHistoryRefresh();});
setInterval(()=>{if(!document.hidden)updateTaskTimes();},1000);
function connectionState(text,state){$('connection').textContent=text;$('connection').dataset.state=state;}
const scrollToEditor=()=>$('editor').scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth',block:'start'});
const updateSaved=fn=>authWrites=authWrites.catch(()=>{}).then(fn);
const fields=['title','categories','description'];
const status=(text,error=false)=>{ $('status').textContent=text; $('status').className=error?'error':''; };
const album=()=>({
  ...(editing?editing.album:publicationFor(selection,photos)), ...selection.legacy,
  title:$('title').value.trim(),
  categories:!editing&&selection.kind==='single'?[]:$('categories').value.split(/[,，、]/).map(x=>x.trim()).filter(Boolean),
  description:!editing&&selection.kind==='single'?(photos[0]?.description??''):$('description').value,
  showPalette:editing?editing.album.showPalette:true,
});
const run=fn=>async()=>{if(busy||reading||historyLoading||connecting)return;try{await fn();}catch(e){status(e.message,true);}};
function updateControls(){
  const locked=busy||reading||historyLoading||connecting;
  for(const id of ['generate','downloadConfig','saveDraft','publish'])$(id).disabled=locked||!photos.length;
  $('saveDraft').disabled||=!!editing;
  $('publish').textContent=busy?'正在提交…':reading?'读取照片…':editing?'保存专辑修改':'发布作品';
  $('connect').textContent=connecting?'验证连接中…':api?'重新连接':'连接 Cloudflare';
  $('disconnect').hidden=!api&&!connecting;
  $('workspace').setAttribute('aria-busy',String(busy||reading));
  for(const id of [...fields,...Object.keys(pickers),'restore','cancelEdit','clearDraft','token','remember'])$(id).disabled=locked;
  $('addPhotos').disabled=locked||!editing||!api;
  $('allowUpdate').disabled=locked||!!editing;
  $('refreshAlbums').disabled=locked||!api;
  $('connect').disabled=locked;
  for(const id of ['connect','token','remember','disconnect'])$(id).disabled=locked||uploads.pending;
  $('disconnect').title=uploads.pending?'上传完成后可以断开连接':'';
  $('publish').disabled||=uploads.hasPending(album().slug);
  $('photos').querySelectorAll('input,textarea,button').forEach(e=>e.disabled=locked||e.dataset.boundary==='true');
  $('albumList').querySelectorAll('button').forEach(e=>e.disabled=locked||!api||uploads.hasPending(e.dataset.slug)||e.dataset.action==='delete'&&uploads.pending);
  queueHistoryRefresh();
}
function resetConfig(){$('config').textContent='生成后显示配置';}
function placeLine(p){
  if(!p.coords)return null;
  if(p.params?.location){
    const line=document.createElement('p');line.className='photo-place';line.dataset.place=p.file;
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
    const pin=document.createElementNS(svg.namespaceURI,'path');pin.setAttribute('d','M12 21.5S5 16.4 5 10.6a7 7 0 0 1 14 0c0 5.8-7 10.9-7 10.9Z');
    const dot=document.createElementNS(svg.namespaceURI,'circle');dot.setAttribute('cx','12');dot.setAttribute('cy','10.6');dot.setAttribute('r','2.5');
    svg.append(pin,dot);line.append(svg,document.createTextNode(p.params.location));return line;
  }
  if(p.placeError){const retry=document.createElement('button');retry.className='quiet photo-place-retry';retry.dataset.place=p.file;retry.textContent='地址解析失败 · 重试';retry.onclick=()=>{void resolvePlace(p).then(()=>updatePlace(p));};return retry;}
  const pending=document.createElement('p');pending.className='hint photo-place pending';pending.dataset.place=p.file;pending.textContent='正在解析拍摄地址…';return pending;
}
function updatePlace(p,card){
  const scope=card??$('photos');
  const node=scope.querySelector(`[data-place="${CSS.escape(p.file)}"]`);
  const next=placeLine(p);
  if(node&&next)node.replaceWith(next);
  else if(node)node.remove();
  else if(next&&card)card.querySelector('.photo-head').after(next);
}
function startPlaces(){
  for(const p of photos)if(p.coords&&!p.params?.location)void resolvePlace(p).then(()=>updatePlace(p));
}
function applySelection(next, items){
  editing=undefined;selection=next;photos=items;fields.forEach(k=>$(k).value='');$('allowUpdate').checked=false;$('albumExtras').open=false;
  $('title').value=next.legacy?.title??publicationFor(next,items).title;
  resetConfig();$('links').replaceChildren();render();
}
function render(){
  const single=!editing&&selection.kind==='single', current=album();
  $('editor').hidden=!photos.length&&!editing;$('emptyEditor').hidden=photos.length>0||!!editing;$('albumExtras').hidden=single;$('editActions').hidden=!editing;
  $('editorTitle').textContent=editing?'编辑往期专辑':single?'单张照片':'专辑照片';
  $('albumName').hidden=single;
  const dateLabel={folder:'文件夹名称',photo:single?'照片元数据':'最早的照片日期',draft:'原草稿',published:'原专辑日期'}[current.dateSource];
  $('selectionDate').textContent=current.date?`${current.date} · ${dateLabel}`:'未读到日期，发布时留空';
  urls.forEach(URL.revokeObjectURL); urls=[]; $('photos').replaceChildren();
  photos.forEach((p,i)=>{
    const card=document.createElement('article');card.className='photo';
    const head=document.createElement('div');head.className='photo-head';
    const visual=document.createElement('div');visual.className='photo-placeholder';visual.textContent=p.remote?'已发布原图':'照片';
    const fallback=label=>{const box=document.createElement('div');box.className='photo-placeholder';box.textContent=label;return box;};
    const showPreview=blob=>{
      if(isHeic(p.file)){
        visual.textContent='正在解析 HEIC 预览…';
        heicPreview(blob).then(preview=>{
          if(!visual.isConnected)return;
          const img=document.createElement('img'),url=URL.createObjectURL(preview);urls.push(url);
          img.src=url;img.alt='照片 '+(i+1);img.loading='lazy';
          img.onerror=()=>img.replaceWith(fallback('HEIC / 原图'));
          visual.replaceWith(img);
        }).catch(()=>{if(visual.isConnected)visual.replaceWith(fallback('HEIC / 原图'));});
        return;
      }
      const img=document.createElement('img'),url=URL.createObjectURL(blob);urls.push(url);img.src=url;img.alt='照片 '+(i+1);img.loading='lazy';img.onerror=()=>img.replaceWith(fallback('原图暂无法预览'));visual.replaceWith(img);
    };
    const info=document.createElement('div');info.className='file-info';
    const name=document.createElement('strong');name.className='photo-name';name.textContent=photoTitle(p.file);
    info.append(name,document.createTextNode(`${p.file} · ${(photoSize(p)/1024**2).toFixed(2)} MiB${single?'':` · ${p.date||'未记录原始日期'}`}${p.params?.hidden?' · 隐藏照片':''}`));
    head.append(visual,info);card.append(head);
    const place=placeLine(p);if(place)card.append(place);
    if(p.blob)showPreview(p.blob);
    else if(p.remote){const preview=document.createElement('button');preview.textContent='加载原图预览';preview.onclick=run(async()=>{if(!api||!editing)throw Error('请重新连接并打开专辑');const current=editing,version=historyVersion,client=api;preview.disabled=true;try{const blob=await readPhotoBlob(client,current,p);if(version!==historyVersion||editing!==current||!preview.isConnected)return;showPreview(blob);preview.remove();
      if(!p.params?.location){p.coords??=await photoCoords(blob,gps);if(p.coords){p.params={...p.params,coordinates:p.coords};void resolvePlace(p).then(()=>updatePlace(p,card));}}
    }finally{preview.disabled=false;}});card.append(preview);}
    const desc=document.createElement('label');desc.textContent='照片描述（可留空）';const area=document.createElement('textarea');area.rows=2;area.value=p.description;area.oninput=()=>{p.description=area.value;resetConfig();};desc.append(area);card.append(desc);
    const checks=document.createElement('div');checks.className='controls';
    for(const [type,text,key] of [['radio','专辑封面','cover'],['checkbox','首页精选','featured']]){
      if(single&&key==='cover')continue;
      const label=document.createElement('label');label.className='check';const check=document.createElement('input');check.type=type;check.name=key==='cover'?'cover':'featured-'+i;check.checked=!!p[key];check.onchange=()=>{if(key==='cover')photos.forEach(x=>x.cover=false);p[key]=check.checked;resetConfig();};label.append(check,document.createTextNode(text));checks.append(label);
    }
    card.append(checks);const controls=document.createElement('div');controls.className='controls photo-actions';
    for(const [text,fn,disabled] of [['↑',()=>{[photos[i-1],photos[i]]=[photos[i],photos[i-1]];},i===0],['↓',()=>{[photos[i+1],photos[i]]=[photos[i],photos[i+1]];},i===photos.length-1],['移除',()=>{photos.splice(i,1);if(!photos.some(x=>x.cover)&&photos[0])photos[0].cover=true;},false]]){if(single&&text!=='移除')continue;const b=document.createElement('button');if(text==='移除')b.textContent=text;else{const svg=document.createElementNS('http://www.w3.org/2000/svg','svg'),path=document.createElementNS(svg.namespaceURI,'path');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');path.setAttribute('d',text==='↑'?'M12 19V5m-6 6 6-6 6 6':'M12 5v14m-6-6 6 6 6-6');svg.append(path);b.append(svg);}b.setAttribute('aria-label',`${text==='↑'?'上移':text==='↓'?'下移':'移除'}照片 ${photoTitle(p.file)}`);if(text==='移除')b.className='quiet danger';b.disabled=disabled;b.dataset.boundary=String(disabled);b.onclick=()=>{fn();resetConfig();render();};controls.append(b);}card.append(controls);$('photos').append(card);
  });
  $('count').textContent=photos.length+' 张';$('total').textContent=photos.length?`${photos.length} 张 · ${(photos.reduce((n,p)=>n+photoSize(p),0)/1024**2).toFixed(1)} MiB`:'尚未选择照片';
  updateControls();
}
function invalidateHistory(){
  if(!api)resumeBuildMonitor();
  ++historyVersion;historyData=undefined;historyLoading=false;$('albumList').replaceChildren();
  $('historyStatus').textContent=api?'连接已就绪，请刷新列表验证写入权限。':'连接发布令牌并通过写入权限检查后，才能读取和管理专辑。';
  $('historyStatus').className='muted';
  if(editing)applySelection({kind:'single'},[]);
  updateControls();
}
function showResult(){
  $('links').replaceChildren();
  const a=document.createElement('a');a.href=new URL('../',location.href).href;a.textContent='打开图库';a.target='_blank';a.rel='noopener noreferrer';$('links').append(a);
}
async function refreshAlbums(){
  if(!api||busy||reading||historyLoading)return;
  const version=++historyVersion,client=api;historyLoading=true;historyData=undefined;$('albumList').replaceChildren();
  $('historyStatus').textContent='正在验证令牌写入权限并读取专辑…';$('historyStatus').className='muted';updateControls();
  try{
    await client('GET','/check');
    const result=await listAlbums(client,loadYaml);
    if(version!==historyVersion||client!==api)return;
    historyData=result;
    $('historyStatus').textContent=`已通过写入权限检查 · Cloudflare R2 · ${result.albums.length} 个专辑${result.albums.length?'':'，可以发布你的第一辑'}。`;
    for(const entry of result.albums){
      const row=document.createElement('article');row.className='album-row';
      const info=document.createElement('div');info.className='file-info';
      const title=document.createElement('strong');title.className='photo-name';title.textContent=entry.title;
      info.append(title,document.createTextNode(`${entry.date||'未记录日期'} · ${entry.slug}`));
      const saved=document.createElement('p');saved.className='hint';saved.textContent='原图与配置已保存在 R2；历史上传进度未记录，上线以发布进度确认为准。';info.append(saved);
      const actions=document.createElement('div');actions.className='controls';
      const edit=document.createElement('button');edit.textContent='编辑专辑';edit.onclick=run(()=>openAlbum(entry));
      const remove=document.createElement('button');remove.textContent='删除专辑';remove.className='quiet danger';remove.onclick=run(()=>removeAlbum(entry));
      edit.dataset.slug=entry.slug;remove.dataset.slug=entry.slug;remove.dataset.action='delete';
      actions.append(edit,remove);row.append(info,actions);$('albumList').append(row);
    }
  }catch(error){
    if(version!==historyVersion||client!==api)return;
    $('historyStatus').textContent=`无法管理专辑：${error.message}`;$('historyStatus').className='error';
  }finally{if(version===historyVersion){historyLoading=false;updateControls();}}
}
async function openAlbum(entry){
  if(!api||!historyData)throw Error('请先连接发布令牌并刷新专辑列表');
  if(uploads.hasPending(entry.slug))throw Error('此专辑仍在上传，请完成后刷新再编辑。');
  if((photos.length||editing)&&!confirm('打开往期专辑会替换当前未保存的编辑，继续吗？'))return;
  const version=historyVersion,client=api;historyLoading=true;updateControls();
  $('historyStatus').textContent='正在读取专辑配置，旧原图不会重复下载…';
  try{
    const result=await loadAlbum(client,entry,loadYaml);
    if(version!==historyVersion||client!==api)return;
    applySelection({kind:'album'},structuredClone(result.photos));editing=result;
    $('title').value=result.album.title;$('categories').value=result.album.categories.join('，');$('description').value=result.album.description;$('albumExtras').open=true;
    $('allowUpdate').checked=true;render();startPlaces();
    $('historyStatus').textContent=`已打开「${result.album.title}」，修改后点击「保存专辑修改」。`;
    status('旧照片已保留。添加、移除或修改描述后，点击保存才会更新 Cloudflare 存储。');
    scrollToEditor();
  }finally{if(version===historyVersion){historyLoading=false;updateControls();}}
}
async function removeAlbum(entry){
  if(!api||!historyData)throw Error('请先连接发布令牌并刷新专辑列表');
  if(uploads.pending)throw Error('请先等待上传队列完成，再删除专辑。');
  const answer=prompt(`删除「${entry.title}」将从 Cloudflare R2 存储中永久移除 albums/${entry.slug}/ 整个目录，包括全部原图，无法恢复。\n\n请输入专辑目录 ${entry.slug} 确认删除：`);
  if(answer===null)return;
  if(answer!==entry.slug)throw Error('输入与专辑目录不一致，未删除任何内容');
  busy=true;updateControls();document.querySelectorAll('button,input,textarea,select').forEach(e=>e.disabled=true);
  try{
    const result=await deleteAlbum(api,{settings:historyData.settings,album:entry});
    const savedAt=new Date().toISOString();uploads.record({title:`删除 · ${entry.title}`,slug:entry.slug,revision:result.rebuild?.revision,createdAt:savedAt,savedAt});
    writeReceipts(receiptStore,uploads.tasks);monitor.track(result.rebuild?.revision);void monitor.refresh();
    if(editing?.album.slug===entry.slug)applySelection({kind:'single'},[]);
    showResult();status('删除已提交，等待图库自动重建。');
  }finally{busy=false;document.querySelectorAll('button,input,textarea,select').forEach(e=>e.disabled=false);render();}
  await refreshAlbums();
}
$('refreshAlbums').onclick=()=>void refreshAlbums();
$('cancelEdit').onclick=run(async()=>{if(editing&&confirm('取消当前专辑的未保存修改？')){applySelection({kind:'single'},[]);status('已取消编辑，云端专辑没有改变。');}});
$('addPhotos').onchange=run(async()=>{
  const chosen=[...$('addPhotos').files];$('addPhotos').value='';if(!chosen.length)return;
  if(!api||!editing)throw Error('请先连接发布令牌并打开要编辑的专辑');
  const next=selectedFiles('album',chosen),stems=new Set(photos.map(p=>photoTitle(p.file)));
  for(const file of next.files){const stem=photoTitle(file.name);if(stems.has(stem))throw Error(`照片名称重复：${file.name}。请先移除原照片或重新命名。`);stems.add(stem);}
  const current=editing,version=historyVersion;reading=true;updateControls();
  try{
    const items=[];
    for(const file of next.files){const coords=await photoCoords(file,gps);items.push({file:file.name,blob:file,date:await readPhotoDate(file,parseExif),description:'',cover:false,coords,params:coords?{coordinates:coords}:{}});}
    if(version!==historyVersion||editing!==current)return;
    photos.push(...items);if(!photos.some(p=>p.cover))photos[0].cover=true;resetConfig();render();startPlaces();status('新照片已添加到编辑中，尚未上传。');
  }finally{reading=false;updateControls();}
});
fields.forEach(id=>$(id).addEventListener('input',resetConfig));
for(const [id,kind] of Object.entries(pickers))$(id).onchange=run(async()=>{
  const chosen=[...$(id).files];$(id).value='';if(!chosen.length)return;
  const next=selectedFiles(kind,chosen);
  if(photos.length&&!confirm('替换当前选中的照片和文案？'))return;
  reading=true;updateControls();
  try{
    const items=[];
    for(const file of next.files){
      status(`正在读取原始日期 ${items.length+1}/${next.files.length} · ${file.name}`);
      const coords=await photoCoords(file,gps);
      items.push({file:file.name,blob:file,date:await readPhotoDate(file,parseExif),description:'',cover:!items.length,coords,params:coords?{coordinates:coords}:{}});
    }
    applySelection({kind:next.kind,folderName:next.folderName},items);
    startPlaces();
    status('照片已选好，可以添加描述。未上传任何照片。');
  }finally{reading=false;updateControls();}
});
async function connectToken(token, version, automatic=false) {
  const candidate=storage(token);
  await candidate('GET','/check');
  if(version!==connectionVersion)return;
  api=candidate;invalidateHistory();resumeBuildMonitor();$('token').value='';
  if(!automatic){
    try {
      const remember=$('remember').checked;
      await updateSaved(async()=>{if(version===connectionVersion)await (remember?vault.save(token):vault.clear());});
    } catch {
      if(version===connectionVersion){connectionState('已连接（仅本次）','connected');status('Cloudflare 已连接，但此浏览器无法保存连接。请检查是否为私密模式或存储空间不足。',true);void refreshAlbums();}
      return;
    }
  }
  if(version!==connectionVersion)return;
  connectionState('已连接','connected');$('cloudConnection').open=false;
  status(automatic?'已自动恢复连接；发布前会检查写入权限。':$('remember').checked?'已连接并记住此设备。':'已连接，仅本次有效。');
  void refreshAlbums();
}
$('connect').onclick=run(async()=>{
  const token=$('token').value.trim();if(!token)throw Error('请先填写发布令牌');
  const version=++connectionVersion;api=undefined;connecting=true;connectionState('正在验证…','connecting');invalidateHistory();
  try{await connectToken(token,version);}catch(error){if(version===connectionVersion){api=undefined;invalidateHistory();connectionState('连接失败','error');throw error;}}
  finally{if(version===connectionVersion){connecting=false;updateControls();}}
});
$('disconnect').onclick=async()=>{
  if(busy||uploads.pending)return;
  ++connectionVersion;api=undefined;connecting=false;invalidateHistory();$('token').value='';connectionState('未连接','disconnected');$('cloudConnection').open=true;
  try{await updateSaved(()=>vault.clear());status('已断开，并清除此设备保存的连接。');}catch(error){status(error.message,true);}
};
async function restoreConnection(){
  const version=connectionVersion;
  try{
    const token=await vault.read();if(!token||version!==connectionVersion)return;
    connecting=true;connectionState('正在自动连接…','connecting');updateControls();
    await connectToken(token,version,true);
  }catch{
    if(version!==connectionVersion)return;
    api=undefined;invalidateHistory();connectionState('请重新连接','error');$('cloudConnection').open=true;
    status('自动连接未成功：请检查网络，或令牌是否已更换。可以重新填写令牌连接。',true);
  }finally{if(version===connectionVersion){connecting=false;updateControls();}}
}
render();renderTasks();renderBuild();
void restoreConnection();
function generateConfig(){$('configDetails').open=true;return $('config').textContent=editing?editConfig(editing,album(),photos,dumpYaml):configFor(album(),photos);}
$('generate').onclick=run(async()=>{generateConfig();status('配置已生成，未上传照片。');});
function saveFile(blob,name){const url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);}
$('downloadConfig').onclick=run(async()=>{saveFile(new Blob([generateConfig()],{type:'text/plain;charset=utf-8'}),'index.md');});
function db(){return new Promise((resolve,reject)=>{const req=indexedDB.open('hyper-gallery-publisher',1);req.onupgradeneeded=()=>req.result.createObjectStore('draft');req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});}
async function draft(action,value){const database=await db();try{return await new Promise((resolve,reject)=>{const tx=database.transaction('draft',action==='get'?'readonly':'readwrite');const store=tx.objectStore('draft');const req=action==='get'?store.get('current'):action==='put'?store.put(value,'current'):store.delete('current');let result;req.onsuccess=()=>result=req.result;tx.oncomplete=()=>resolve(result);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||Error('草稿存储失败'));});}finally{database.close();}}
$('saveDraft').onclick=run(async()=>{await draft('put',{selection,values:Object.fromEntries(fields.map(k=>[k,$(k).value])),photos,allowUpdate:$('allowUpdate').checked});status('草稿和原图已存到此设备，未上传。');});
$('restore').onclick=run(async()=>{
  reading=true;updateControls();
  try{
    const saved=await draft('get');if(!saved)throw Error('此设备没有草稿');
    if(photos.length&&!confirm('恢复草稿将替换当前未保存的编辑，继续吗？'))return;
    const {title,slug,date}=saved.values;
    applySelection(saved.selection??{kind:'album',legacy:{title,slug,date,dateSource:'draft'}},saved.photos);
    fields.forEach(k=>$(k).value=saved.values[k]??$(k).value);
    $('allowUpdate').checked=!!saved.allowUpdate;startPlaces();status(api?'草稿已恢复，Cloudflare 保持连接。':'草稿已恢复，请连接发布令牌。');
  }finally{reading=false;updateControls();}
});
$('clearDraft').onclick=run(async()=>{if(confirm('清除这台设备保存的草稿？不会删除已发布内容或系统相册原图。')){await draft('delete');status('本机草稿已清除');}});
$('publish').onclick=run(async()=>{
  if(!api){$('token').closest('details').open=true;$('token').focus();throw Error('请先连接发布令牌再发布');}
  const current=album(),previous=editing;
  const message=previous?`将「${current.title}」保存为 ${photos.length} 张照片，更新 Cloudflare R2 中的 albums/${current.slug}/。保留的旧照片无需重新上传，移除的照片将从云端存储删除。是否继续？`:`将「${current.title}」的 ${photos.length} 张原图和配置上传到 Cloudflare R2 的 albums/${current.slug}/。是否继续？`;
  if(!confirm(message))return;
  await settlePlaces();
  generateConfig();
  uploads.enqueue({album:current,photos,selection,target:previous,allowUpdate:$('allowUpdate').checked});
  // The submitted values now belong to the queue, not the next editor session.
  applySelection({kind:'single'},[]);
  status(`「${current.title}」已加入上传队列。可以继续选择下一辑；请勿关闭或刷新本页。`);
});
if('serviceWorker' in navigator)navigator.serviceWorker.register('./sw.js').catch(()=>{});
