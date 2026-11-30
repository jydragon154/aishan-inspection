// 上傳佇列與雲端同步
import { db } from './db.js';
import { api, cloudOn, session, isNetErr } from './api.js';
import { store, blobToBase64, base64ToBlob } from './util.js';

const listeners = new Set();
export const onSync = (fn) => listeners.add(fn);
const emit = (detail = {}) => listeners.forEach((fn) => fn(detail));

export const syncState = { running: false, offline: false };
export const uploadPaused = () => store.get('uploadPaused', false);

// ---------- 上傳 ----------
export async function syncNow() {
  if (syncState.running || !cloudOn() || !session() || uploadPaused()) return;
  syncState.running = true;
  emit();
  try {
    const list = (await db.getAll('photos'))
      .filter((p) => p.status !== 'uploaded')
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const p of list) {
      if (uploadPaused() || !session()) break;
      try {
        await uploadOne(p);
        syncState.offline = false;
      } catch (e) {
        if (isNetErr(e)) { syncState.offline = true; break; }
        if (e.code === 'AUTH') { emit({ auth: true }); break; }
        p.status = 'error';
        p.error = e.message;
        await db.put('photos', p);
        emit({ photo: p });
      }
    }
  } finally {
    syncState.running = false;
    emit();
  }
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
  // 2. 逐一上傳檔案（已傳過的會跳過）
  const parts = p.mode === 'none'
    ? [['main', p.original]]
    : [['main', p.composite], ['original', p.original]];
  parts.push(['thumb', p.thumb]);
  p.sent = p.sent || {};
  for (const [kind, blob] of parts) {
    if (p.sent[kind]) continue;
    if (!blob) throw new Error('手機內找不到檔案');
    await api('uploadFile', { clientId: p.id, kind, data: await blobToBase64(blob) }, 300000);
    p.sent[kind] = true;
    await db.put('photos', p);
  }
  // 3. 完成：刪掉手機裡的大張原圖以節省空間（加註照片與縮圖保留，離線也能看）
  p.status = 'uploaded';
  p.error = '';
  p.uploadedAt = Date.now();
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
