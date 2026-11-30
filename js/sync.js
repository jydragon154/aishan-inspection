// 上傳佇列與雲端同步
import { db } from './db.js';
import { api, cloudOn, session, isNetErr } from './api.js';
import { store, blobToBase64, base64ToBlob } from './util.js';

const listeners = new Set();
export const onSync = (fn) => listeners.add(fn);
const emit = (detail = {}) => listeners.forEach((fn) => fn(detail));

export const syncState = { running: false, offline: false, pct: null, retryAt: 0 };
export const uploadPaused = () => store.get('uploadPaused', false);

const CHUNK = 1024 * 1024; // 每段 1 MB（Drive 規定須為 256 KB 的倍數）
const BACKOFF = [5, 15, 30, 60, 120, 300]; // 斷線後重試間隔（秒）
let retryN = 0;
let retryTimer = null;

// ---------- 上傳時保持螢幕亮著（iOS 18.4 以上） ----------
let wakeLock = null;
async function holdWake() {
  try {
    if (!wakeLock && navigator.wakeLock && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch { /* 不支援或被拒絕就算了 */ }
}
function releaseWake() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

function scheduleRetry() {
  clearTimeout(retryTimer);
  const sec = BACKOFF[Math.min(retryN, BACKOFF.length - 1)];
  retryN++;
  syncState.retryAt = Date.now() + sec * 1000;
  retryTimer = setTimeout(syncNow, sec * 1000);
}

// ---------- 上傳 ----------
// 會一直處理到沒有待上傳的照片為止（上傳中新拍的照片也會接著傳）
export async function syncNow() {
  if (syncState.running || !cloudOn() || !session() || uploadPaused()) return;
  clearTimeout(retryTimer);
  syncState.retryAt = 0;
  syncState.running = true;
  emit();
  const failed = new Set();
  let offline = false;
  try {
    for (;;) {
      const list = (await db.getAll('photos'))
        .filter((p) => p.status !== 'uploaded' && !failed.has(p.id))
        .sort((a, b) => a.createdAt - b.createdAt);
      if (!list.length) break;
      await holdWake();
      const p = list[0];
      if (uploadPaused() || !session()) break;
      try {
        await uploadOne(p);
        syncState.offline = false;
        retryN = 0;
      } catch (e) {
        if (isNetErr(e)) { offline = true; break; }
        if (e.code === 'AUTH') { emit({ auth: true }); break; }
        failed.add(p.id);
        p.status = 'error';
        p.error = e.message;
        await db.put('photos', p);
        emit({ photo: p });
      }
    }
  } finally {
    syncState.running = false;
    syncState.pct = null;
    releaseWake();
    syncState.offline = offline;
    if (offline) scheduleRetry();
    else if (failed.size) { clearTimeout(retryTimer); syncState.retryAt = Date.now() + 30000; retryTimer = setTimeout(syncNow, 30000); }
    emit();
  }
}

// ---------- 直接分段上傳到 Google Drive ----------
// 連續兩次「一開始就失敗、改用舊方式卻成功」，代表此環境擋住直接上傳，24 小時內改用舊方式
const directOff = () => Date.now() < store.get('directOffUntil', 0);
function directFailed() {
  const n = store.get('directFails', 0) + 1;
  store.set('directFails', n);
  if (n >= 2) { store.set('directOffUntil', Date.now() + 86400000); store.set('directFails', 0); }
}
function directWorked() { store.set('directFails', 0); }
const isUnknown = (e) => String(e?.message).includes('未知的操作'); // 後端尚未更新

async function putChunk(url, chunk, start, total) {
  if (String(url).startsWith('mock-upload:')) {
    const { mockPutChunk } = await import('./mock.js');
    return mockPutChunk(url, chunk, start, total);
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 90000);
  try {
    const res = await fetch(url, {
      method: 'PUT',
      body: chunk,
      headers: { 'Content-Range': `bytes ${start}-${start + chunk.size - 1}/${total}` },
      signal: ctl.signal,
    });
    let json = null;
    if (res.status === 200 || res.status === 201) { try { json = await res.json(); } catch { /* 讀不到也沒關係 */ } }
    return { status: res.status, json };
  } catch {
    throw Object.assign(new Error('上傳中斷'), { net: true });
  } finally {
    clearTimeout(timer);
  }
}

// 把檔案分段送進上傳通道；已送過的部分會跳過
async function pushChunks(p, kind, blob, onBytes) {
  const s = p.up[kind];
  while (s.offset < blob.size) {
    const chunk = blob.slice(s.offset, Math.min(s.offset + CHUNK, blob.size));
    let res;
    for (let attempt = 0; ; attempt++) { // 每段最多試 3 次
      try { res = await putChunk(s.url, chunk, s.offset, blob.size); break; }
      catch (e) {
        if (attempt >= 2) throw e;
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
    }
    if (res.status === 308) {
      s.offset += chunk.size;
    } else if (res.status === 200 || res.status === 201) {
      s.offset = blob.size;
      s.fileId = res.json?.id || '';
    } else {
      delete p.up[kind]; // 通道失效，下一輪重新申請
      delete p.prep;
      await db.put('photos', p);
      throw Object.assign(new Error(`雲端拒絕上傳（HTTP ${res.status}），稍後重試`), { rejected: true });
    }
    await db.put('photos', p);
    onBytes(s.offset);
  }
}

async function uploadLegacy(p, kind, blob) {
  await api('uploadFile', { clientId: p.id, kind, data: await blobToBase64(blob) }, 300000);
}

const meta = (p) => ({
  clientId: p.id, projectId: p.projectId, location: p.location, date: p.baseName.split('_').pop(),
  mode: p.mode, item: p.item, phase: p.phase, note: p.note, shotAt: p.shotAt,
});

async function uploadOne(p) {
  // 上傳順序：先縮圖、加註照片（小，同事很快看得到），最後原圖
  const parts = [['thumb', p.thumb]];
  if (p.mode === 'none') parts.push(['main', p.original]);
  else parts.push(['main', p.composite], ['original', p.original]);
  for (const [, b] of parts) if (!b) throw new Error('手機內找不到檔案');
  p.sent = p.sent || {};
  p.up = p.up || {};

  const total = parts.reduce((s, [, b]) => s + b.size, 0);
  let doneBytes = 0;
  const report = (bytes) => {
    syncState.pct = Math.min(99, Math.round(((doneBytes + bytes) / total) * 100));
    emit({ progress: p.id });
  };

  // 1. 一次呼叫：發流水號 + 申請上傳通道（通道保留 6 天）
  const fresh = p.prep && Date.now() - p.prep.created < 6 * 86400000;
  if (!fresh && Date.now() > store.get('noPrepareUntil', 0)) {
    try {
      const r = await api('prepare', {
        ...meta(p),
        kinds: parts.filter(([k]) => !p.sent[k]).map(([k, b]) => ({ kind: k, size: b.size })),
        origin: location.origin,
        direct: !directOff(),
      });
      Object.assign(p, { seq: r.seq, name: r.name, origName: r.origName });
      p.prep = { created: Date.now() };
      for (const [k, b] of parts) {
        const u = r.uploads?.[k];
        if (!u) continue;
        if (u.fileId) p.sent[k] = true;
        else if (u.url) p.up[k] = { url: u.url, size: b.size, offset: 0, fileId: '' };
        else delete p.up[k];
      }
      await db.put('photos', p);
      emit({ photo: p });
    } catch (e) {
      if (!isUnknown(e)) throw e;
      store.set('noPrepareUntil', Date.now() + 10 * 60000); // 舊版後端：10 分鐘內改用舊流程
    }
  }
  if (p.seq == null) { // 舊版後端
    const r = await api('register', meta(p));
    Object.assign(p, { seq: r.seq, name: r.name, origName: r.origName });
    await db.put('photos', p);
    emit({ photo: p });
  }

  // 2. 逐一上傳
  for (const [kind, blob] of parts) {
    if (p.sent[kind]) { doneBytes += blob.size; continue; }
    const s = p.up[kind];
    if (s && s.size === blob.size && !directOff()) {
      try {
        await pushChunks(p, kind, blob, report);
        directWorked();
        doneBytes += blob.size;
        continue; // 稍後一起登記
      } catch (e) {
        // 傳到一半斷線：保留進度，下次從斷點續傳（通道失效則下一輪重新申請）
        if (s.offset > 0) throw e;
        // 一開始就失敗：改用舊方式試一次（若真的沒網路，這裡也會失敗並交給重試）
        await uploadLegacy(p, kind, blob);
        directFailed();
        delete p.up[kind];
      }
    } else {
      await uploadLegacy(p, kind, blob);
    }
    p.sent[kind] = true;
    doneBytes += blob.size;
    await db.put('photos', p);
    report(0);
  }

  // 3. 一次登記所有直接上傳完成的檔案
  const files = {};
  for (const [kind] of parts) {
    const s = p.up[kind];
    if (!p.sent[kind] && s && s.offset >= s.size) files[kind] = s.fileId;
  }
  if (Object.keys(files).length) {
    try {
      await api('complete', { clientId: p.id, files });
    } catch (e) {
      if (isNetErr(e) || e.code === 'AUTH') throw e;
      for (const k of Object.keys(files)) delete p.up[k]; // 雲端找不到檔案：重新上傳
      delete p.prep;
      await db.put('photos', p);
      throw e;
    }
    for (const k of Object.keys(files)) p.sent[k] = true;
  }

  // 4. 完成：刪掉手機裡的大張原圖以節省空間（加註照片與縮圖保留，離線也能看）
  p.status = 'uploaded';
  p.error = '';
  p.uploadedAt = Date.now();
  delete p.up;
  delete p.prep;
  if (p.mode !== 'none') delete p.original;
  await db.put('photos', p);
  emit({ photo: p });
}

// ---------- 專案 ----------
// 從雲端更新專案清單；第一階段在手機上建立的專案會補上傳到雲端
export async function syncProjects() {
  const local = await db.getAll('projects');
  const res = await api('projects');
  const ids = new Set(res.projects.map((p) => p.id));
  for (const lp of local) {
    if (lp.synced || ids.has(lp.id)) continue;
    try {
      await api('createProject', { id: lp.id, name: lp.name });
      res.projects.push({ id: lp.id, name: lp.name, archived: !!lp.archived, created: lp.createdAt, count: 0, last: 0 });
      ids.add(lp.id);
    } catch (e) {
      if (isNetErr(e)) throw e;
      console.warn('專案無法上傳', lp.name, e.message);
    }
  }
  for (const sp of res.projects) {
    const lp = local.find((p) => p.id === sp.id) || {};
    await db.put('projects', {
      ...lp,
      id: sp.id,
      name: sp.name,
      archived: sp.archived,
      createdAt: sp.created || lp.createdAt || Date.now(),
      recentLocations: lp.recentLocations || [],
      recentItems: lp.recentItems || [],
      count: sp.count,
      last: sp.last,
      synced: true,
    });
  }
  // 別人刪除的專案：一併清掉手機內資料
  for (const lp of local) {
    if (lp.synced && !ids.has(lp.id)) await removeProjectLocal(lp.id);
  }
  return res.me;
}

export async function removeProjectLocal(id) {
  for (const p of await db.byProject('photos', id)) await db.del('photos', p.id);
  for (const p of await db.byProject('remote', id)) await db.del('remote', p.id);
  await db.del('projects', id);
}

// ---------- 全組照片 ----------
export async function fetchRemotePhotos(projectId) {
  const { photos } = await api('photos', { projectId });
  const ids = new Set(photos.map((p) => p.id));
  const cached = await db.byProject('remote', projectId);
  const thumbs = Object.fromEntries(cached.map((c) => [c.id, c.thumb]));
  for (const p of photos) await db.put('remote', { ...p, projectId, thumb: thumbs[p.id] || null });
  for (const c of cached) if (!ids.has(c.id)) await db.del('remote', c.id);
  // 已上傳、但雲端已不存在（被刪除）的本機紀錄也移除
  for (const lp of await db.byProject('photos', projectId)) {
    if (lp.status === 'uploaded' && !ids.has(lp.id)) await db.del('photos', lp.id);
  }
  return photos;
}

export async function fetchFile(id, kind) {
  const { data } = await api('file', { clientId: id, kind }, 300000);
  return base64ToBlob(data);
}

// 依序補抓縮圖，每抓到一張就通知畫面更新
export async function loadThumbs(ids, onThumb) {
  const queue = [...ids];
  const worker = async () => {
    while (queue.length) {
      const id = queue.shift();
      try {
        const blob = await fetchFile(id, 'thumb');
        const rec = await db.get('remote', id);
        if (rec) { rec.thumb = blob; await db.put('remote', rec); }
        onThumb(id, blob);
      } catch (e) {
        if (isNetErr(e)) return;
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}
