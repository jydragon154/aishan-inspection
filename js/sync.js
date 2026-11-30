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
export async function syncNow() {
  if (syncState.running || !cloudOn() || !session() || uploadPaused()) return;
  clearTimeout(retryTimer);
  syncState.retryAt = 0;
  syncState.running = true;
  emit();
  try {
    const list = (await db.getAll('photos'))
      .filter((p) => p.status !== 'uploaded')
      .sort((a, b) => a.createdAt - b.createdAt);
    if (list.length) await holdWake();
    for (const p of list) {
      if (uploadPaused() || !session()) break;
      try {
        await uploadOne(p);
        syncState.offline = false;
        retryN = 0;
      } catch (e) {
        if (isNetErr(e)) { syncState.offline = true; scheduleRetry(); break; }
        if (e.code === 'AUTH') { emit({ auth: true }); break; }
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

async function putChunk(url, chunk, start, total) {
  if (mockUrl(url)) {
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
const mockUrl = (url) => String(url).startsWith('mock-upload:');

async function uploadDirect(p, kind, blob, onBytes) {
  p.up = p.up || {};
  let s = p.up[kind];
  // 通道最長保留 6 天；檔案大小不同就重開
  if (!s || s.size !== blob.size || Date.now() - s.created > 6 * 86400000) {
    const r = await api('startUpload', { clientId: p.id, kind, size: blob.size, origin: location.origin });
    if (r.fileId) return; // 雲端已經有了
    s = p.up[kind] = { url: r.url, size: blob.size, offset: 0, created: Date.now(), fileId: '' };
    await db.put('photos', p);
  }
  while (s.offset < blob.size) {
    const chunk = blob.slice(s.offset, Math.min(s.offset + CHUNK, blob.size));
    // 每段最多試 3 次（網路短暫不穩時不用等下一輪）
    let res;
    for (let attempt = 0; ; attempt++) {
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
      delete p.up[kind]; // 通道失效，下次重新開始
      await db.put('photos', p);
      throw new Error(`雲端拒絕上傳（HTTP ${res.status}），稍後重試`);
    }
    await db.put('photos', p);
    onBytes(s.offset);
  }
  await api('finishUpload', { clientId: p.id, kind, fileId: s.fileId });
}

async function uploadLegacy(p, kind, blob) {
  await api('uploadFile', { clientId: p.id, kind, data: await blobToBase64(blob) }, 300000);
}

async function uploadOne(p) {
  // 1. 由雲端發流水號（重送也會拿到同一個號碼）
  if (p.seq == null) {
    const r = await api('register', {
      clientId: p.id, projectId: p.projectId, location: p.location, date: p.baseName.split('_').pop(),
      mode: p.mode, item: p.item, phase: p.phase, note: p.note, shotAt: p.shotAt,
    });
    Object.assign(p, { seq: r.seq, name: r.name, origName: r.origName });
    await db.put('photos', p);
    emit({ photo: p });
  }
  // 2. 依序上傳：先縮圖、加註照片（小，同事很快看得到），最後原圖；已傳過的跳過
  const parts = [['thumb', p.thumb]];
  if (p.mode === 'none') parts.push(['main', p.original]);
  else parts.push(['main', p.composite], ['original', p.original]);
  p.sent = p.sent || {};
  const total = parts.reduce((s, [, b]) => s + (b?.size || 0), 0);
  let doneBytes = parts.reduce((s, [k, b]) => s + (p.sent[k] ? b?.size || 0 : 0), 0);
  const report = (bytes) => {
    syncState.pct = total ? Math.min(99, Math.round(((doneBytes + bytes) / total) * 100)) : null;
    emit({ progress: p.id });
  };
  report(0);
  for (const [kind, blob] of parts) {
    if (p.sent[kind]) continue;
    if (!blob) throw new Error('手機內找不到檔案');
    if (directOff()) {
      await uploadLegacy(p, kind, blob);
    } else {
      try {
        await uploadDirect(p, kind, blob, report);
        directWorked();
      } catch (e) {
        // 傳到一半斷線：保留進度，等網路恢復後從斷點續傳
        if (p.up?.[kind]?.offset > 0) throw e;
        if (e.code === 'AUTH') throw e;
        // 一開始就失敗：改用舊方式試一次
        await uploadLegacy(p, kind, blob); // 若是真的沒網路，這裡也會失敗並交給重試
        // 後端還沒更新（不認得 startUpload）不算被擋，後端更新後立刻改用直接上傳
        if (!String(e.message).includes('未知的操作')) directFailed();
        delete p.up?.[kind];
      }
    }
    p.sent[kind] = true;
    doneBytes += blob.size;
    await db.put('photos', p);
    report(0);
  }
  // 3. 完成：刪掉手機裡的大張原圖以節省空間（加註照片與縮圖保留，離線也能看）
  p.status = 'uploaded';
  p.error = '';
  p.uploadedAt = Date.now();
  delete p.up;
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
