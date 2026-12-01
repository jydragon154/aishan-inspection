import { db } from './db.js';
import {
  DEFAULT_BOARD, drawOverlay, renderComposite, canvasToBlob, fmtDate, fmtDateCompact, resultText, RESULTS, DEFAULT_UNIT,
} from './render.js';
import { parseAddress, formatAddress, sameCity } from './addr.js';
import { chooseSignature } from './sign.js';
import { syncSigs } from './sigs.js';
import { $, store, uid, esc, isoDate, safeName, mb, toast, dialog, choose, blobToBase64, toStored, asBlob } from './util.js';
import { api, cloudOn, session, setSession, isNetErr } from './api.js';
import {
  syncNow, onSync, syncState, uploadPaused, syncProjects, removeProjectLocal, fetchRemotePhotos, fetchFile, loadThumbs,
  uploadLog, clearUploadLog,
} from './sync.js';

const app = $('#app');
const MODES = { board: '白板', time: '僅時間', none: '不加註' };
const MODE_HINTS = {
  board: '拍照後填寫白板內容，白板會燒進照片，另存一張原圖',
  time: '拍照後在右下角印上日期，另存一張原圖',
  none: '照片不加任何文字，只需選擇查驗位置（用於檔名）',
};
const APP_NAME = '艾山工程顧問有限公司-監造查驗';
const SHORT_NAME = '艾山監造查驗';
const STATUS = { pending: '待上傳', uploaded: '已上傳', error: '上傳失敗' };
const APP_VERSION = 'v1.3'; // 發佈新版時與 sw.js 的 CACHE 一起更新
const COMPOSITE_MAX = 2560; // 有白板的照片長邊
const BLANK = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
const state = { manage: false, showArchived: false, urls: [], view: '' };

const me = () => session() || { email: '', name: '', admin: false };
const online = () => navigator.onLine;

function objUrl(blob) {
  const u = URL.createObjectURL(blob);
  state.urls.push(u);
  return u;
}
function revokeUrls() {
  state.urls.forEach((u) => URL.revokeObjectURL(u));
  state.urls = [];
}

// 需要雲端的操作：沒設定雲端時直接略過（只改手機），離線時擋下
async function cloud(action, payload) {
  if (!cloudOn()) return null;
  if (!online()) throw new Error('這個操作需要網路');
  return api(action, payload);
}

// 檔名：雲端發號後用雲端給的名稱，之前顯示「待編號」
function photoName(p, kind = 'main') {
  if (p.seq != null && p.name) return kind === 'original' ? p.origName : p.name;
  const suffix = kind === 'original' && p.mode !== 'none' ? '_原圖' : '';
  return `${p.baseName}_待編號${suffix}.jpg`;
}

function loadImage(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => resolve({ img, url });
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('無法讀取照片')); };
    img.src = url;
  });
}

// ---------- 上傳狀態列 ----------
async function updateBanner() {
  const el = $('#syncBanner');
  if (!el) return;
  const all = await db.getAll('photos');
  const lost = all.filter((p) => p.lost).length;
  const pending = all.filter((p) => p.status !== 'uploaded' && !p.lost);
  const errors = pending.filter((p) => p.status === 'error').length;
  const n = pending.length;
  if (!n && !lost) { el.hidden = true; return; }
  let txt;
  let cls = '';
  if (!n) { txt = `${lost} 張照片檔已遺失，請點開該照片刪除後重拍`; cls = 'paused'; }
  else if (!cloudOn()) txt = `尚未上傳 ${n} 張（尚未設定雲端）`;
  else if (uploadPaused()) { txt = `尚未上傳 ${n} 張（已暫停上傳）`; cls = 'paused'; }
  else if (syncState.running) txt = `上傳中${syncState.pct != null ? ` ${syncState.pct}%` : ''}⋯ 剩 ${n} 張，請勿關閉 App`;
  else if (!online()) txt = `尚未上傳 ${n} 張（離線中，連上網路後自動上傳）`;
  else if (syncState.offline) {
    const sec = Math.max(0, Math.round((syncState.retryAt - Date.now()) / 1000));
    txt = `尚未上傳 ${n} 張（連線不穩${sec ? `，${sec} 秒後重試` : '，稍後重試'}；已傳的部分會接續）`;
  }
  else if (errors) { txt = `尚未上傳 ${n} 張（${errors} 張上傳失敗，稍後自動重試）`; cls = 'paused'; }
  else txt = `尚未上傳 ${n} 張`;
  if (n && lost) txt += `；另有 ${lost} 張照片檔已遺失需重拍`;
  el.className = 'banner ' + cls;
  el.textContent = txt;
  el.hidden = false;
}

function updateTile(p) {
  const tile = document.querySelector(`[data-photo="${p.id}"]`);
  if (!tile) return;
  tile.querySelector('.name').textContent = photoName(p);
  const b = tile.querySelector('.badge');
  b.className = 'badge ' + p.status;
  b.textContent = STATUS[p.status] || p.status;
}

// ---------- 路由 ----------
async function route() {
  revokeUrls();
  const parts = (location.hash.slice(1) || '/').split('/').filter(Boolean);
  window.scrollTo(0, 0);
  if (cloudOn() && !session()) { state.view = 'login'; return viewLogin(); }
  if (parts[0] === 'p' && parts[1]) { state.view = 'p:' + parts[1]; return viewProject(parts[1]); }
  if (parts[0] === 'settings') { state.view = 'settings'; return viewSettings(); }
  state.view = 'home';
  return viewProjects();
}

// ---------- 登入 ----------
function viewLogin() {
  app.innerHTML = `
  <header class="top"><h1>${SHORT_NAME}</h1></header>
  <main class="sheet">
    <div class="login">
      <img src="icons/icon-192.png" alt="" width="72" height="72">
      <h2>登入</h2>
      <p class="muted">請輸入管理者給你的 Gmail 與邀請碼。登入一次後會一直保持登入，離線也能使用。</p>
      <label for="lEmail">Gmail</label>
      <input id="lEmail" class="field" type="email" autocomplete="email" inputmode="email" placeholder="name@gmail.com" value="${esc(store.get('lastEmail', ''))}">
      <label for="lCode">邀請碼</label>
      <input id="lCode" class="field" autocomplete="off" autocapitalize="characters" placeholder="8 碼英數字">
      <button class="btn primary block" id="lGo">登入</button>
    </div>
  </main>`;
  const go = async () => {
    const email = $('#lEmail').value.trim();
    const code = $('#lCode').value.trim();
    if (!email || !code) { toast('請輸入 Gmail 與邀請碼'); return; }
    if (!online()) { toast('第一次登入需要網路'); return; }
    const btn = $('#lGo');
    btn.disabled = true;
    btn.textContent = '登入中⋯';
    try {
      const r = await api('login', { email, code });
      store.set('lastEmail', email);
      setSession({ token: r.token, ...r.me });
      try { await syncProjects(); } catch (e) { console.warn(e); }
      toast(`歡迎，${r.me.name}`);
      location.hash = '#/';
      route();
      syncNow();
      syncSigs();
    } catch (e) {
      toast(e.message);
      btn.disabled = false;
      btn.textContent = '登入';
    }
  };
  $('#lGo').onclick = go;
  $('#lCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  app.onclick = null;
}

// ---------- 專案列表 ----------
function projectCard(p, s, isArchived) {
  const sub = s.n ? `最近拍攝 ${fmtDate(new Date(s.last))} · ${s.n} 筆紀錄` : '尚未拍攝 · 0 筆紀錄';
  const canDelete = !cloudOn() || me().admin;
  const actions = state.manage || isArchived
    ? `<div class="card-actions">
        <button data-act="rename" data-id="${p.id}">改名</button>
        <button data-act="${isArchived ? 'unarchive' : 'archive'}" data-id="${p.id}">${isArchived ? '取消封存' : '封存'}</button>
        ${canDelete ? `<button class="danger" data-act="delete" data-id="${p.id}">刪除</button>` : ''}
      </div>`
    : '';
  return `<div class="card">
    <button class="card-main" data-go="#/p/${p.id}">
      <div><div class="card-title">${esc(p.name)}</div><div class="card-sub">${sub}</div></div>
      <span class="chev">›</span>
    </button>${actions}</div>`;
}

async function viewProjects(fresh = false) {
  const projects = (await db.getAll('projects')).sort((a, b) => b.createdAt - a.createdAt);
  const photos = await db.getAll('photos');
  // 筆數 = 雲端已上傳筆數 + 手機內尚未上傳筆數
  const stats = {};
  for (const p of projects) stats[p.id] = { n: p.count || 0, last: p.last || 0 };
  for (const ph of photos) {
    const s = (stats[ph.projectId] ??= { n: 0, last: 0 });
    if (ph.status !== 'uploaded' || !projects.find((p) => p.id === ph.projectId)?.synced) s.n++;
    s.last = Math.max(s.last, ph.shotAt);
  }
  const active = projects.filter((p) => !p.archived);
  const archived = projects.filter((p) => p.archived);

  app.innerHTML = `
  <header class="top"><h1>我的專案</h1><button class="icon-btn" data-go="#/settings" aria-label="設定">⚙</button></header>
  <div id="syncBanner" class="banner" hidden></div>
  <main class="sheet has-brand">
    <div class="row-head">
      <span class="muted">${active.length} 個專案</span>
      <div class="head-actions">
        <button class="link" data-act="manage">${state.manage ? '完成' : '管理'}</button>
        <button class="link" data-act="new">＋ 新增專案</button>
      </div>
    </div>
    <div class="list">${active.map((p) => projectCard(p, stats[p.id], false)).join('') || '<p class="empty">還沒有專案，按「新增專案」開始。</p>'}</div>
    ${archived.length ? `
      <button class="link sub" data-act="toggleArchived">${state.showArchived ? '▾' : '▸'} 已封存（${archived.length}）</button>
      ${state.showArchived ? `<div class="list archived">${archived.map((p) => projectCard(p, stats[p.id], true)).join('')}</div>` : ''}` : ''}
  </main>
  <footer class="brand"><span class="brand-logo"><img src="icons/logo.png" alt=""></span><span>${APP_NAME}</span></footer>`;
  updateBanner();

  app.onclick = async (e) => {
    const go = e.target.closest('[data-go]');
    if (go) { location.hash = go.dataset.go; return; }
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const proj = projects.find((p) => p.id === b.dataset.id);
    try {
      switch (b.dataset.act) {
        case 'manage':
          state.manage = !state.manage;
          return viewProjects(true);
        case 'toggleArchived':
          state.showArchived = !state.showArchived;
          return viewProjects(true);
        case 'new': {
          const name = (await dialog({ title: '新增專案', input: true, placeholder: '例如：校園改善工程' }))?.trim();
          if (!name) return;
          if (projects.some((p) => p.name === name)) { toast('已有同名專案'); return; }
          const id = uid();
          await cloud('createProject', { id, name });
          await db.put('projects', { id, name, createdAt: Date.now(), archived: false, recentLocations: [], recentItems: [], synced: cloudOn() });
          return viewProjects(true);
        }
        case 'rename': {
          const name = (await dialog({ title: '專案改名', message: '雲端資料夾會一起改名。', input: true, value: proj.name }))?.trim();
          if (!name || name === proj.name) return;
          if (projects.some((p) => p.name === name)) { toast('已有同名專案'); return; }
          await cloud('renameProject', { id: proj.id, name });
          proj.name = name;
          await db.put('projects', proj);
          toast('已改名');
          return viewProjects(true);
        }
        case 'archive':
        case 'unarchive': {
          const archivedNow = b.dataset.act === 'archive';
          await cloud('archiveProject', { id: proj.id, archived: archivedNow });
          proj.archived = archivedNow;
          await db.put('projects', proj);
          toast(archivedNow ? '已封存' : '已取消封存');
          return viewProjects(true);
        }
        case 'delete': {
          const unsent = photos.filter((ph) => ph.projectId === proj.id && ph.status !== 'uploaded').length;
          const v = await dialog({
            title: '刪除專案',
            message: `將刪除「${proj.name}」${cloudOn() ? '，雲端資料夾會移到垃圾桶（30 天內可救回）' : ''}${unsent ? `。手機內有 ${unsent} 張尚未上傳，會一併刪除且無法復原` : ''}。請輸入專案名稱確認。`,
            input: true, placeholder: proj.name, okText: '刪除', danger: true,
          });
          if (v == null) return;
          if (v.trim() !== proj.name) { toast('名稱不符，未刪除'); return; }
          await cloud('deleteProject', { id: proj.id });
          await removeProjectLocal(proj.id);
          toast('已刪除專案');
          return viewProjects(true);
        }
      }
    } catch (err) {
      toast(err.message);
    }
  };

  if (!fresh && cloudOn() && session() && online()) {
    syncProjects()
      .then((m) => { if (m) setSession({ ...session(), ...m }); if (state.view === 'home') viewProjects(true); })
      .catch((e) => console.warn('專案同步失敗', e.message));
  }
}

// ---------- 專案頁 ----------
const fromLocal = (p) => ({
  id: p.id, local: p, name: photoName(p), origName: photoName(p, 'original'), status: p.status, thumb: asBlob(p.thumb),
  mode: p.mode, location: p.location, item: p.item, result: p.result, unit: p.unit, signer: p.signer, dateText: p.dateText,
  author: p.author, authorName: p.authorName || p.author, shotAt: p.shotAt, createdAt: p.createdAt, error: p.error,
});
const fromRemote = (r) => ({
  id: r.id, remote: r, name: r.name, origName: r.origName, status: 'uploaded', thumb: asBlob(r.thumb), mode: r.mode,
  location: r.location, item: r.item, result: r.result, unit: r.unit, signer: r.signer, dateText: fmtDate(new Date(r.shotAt)),
  author: r.author, authorName: r.authorName, shotAt: r.shotAt, createdAt: r.shotAt,
});

function photoTile(it) {
  return `<button class="tile" data-photo="${it.id}">
    <img src="${it.thumb ? objUrl(it.thumb) : BLANK}" alt="" loading="lazy">
    <div class="meta"><div class="name">${esc(it.name)}</div>
    <span class="badge ${it.status}">${STATUS[it.status] || it.status}</span>
    ${cloudOn() && it.authorName ? `<span class="by">${esc(it.authorName)}</span>` : ''}</div>
  </button>`;
}

async function viewProject(id, fresh = false) {
  const p = await db.get('projects', id);
  if (!p) { location.hash = '#/'; return; }
  const mode = store.get('mode:' + id, 'board');
  const local = await db.byProject('photos', id);
  const remote = await db.byProject('remote', id);
  const localIds = new Set(local.map((x) => x.id));
  const items = [...local.map(fromLocal), ...remote.filter((r) => !localIds.has(r.id)).map(fromRemote)]
    .sort((a, b) => b.shotAt - a.shotAt || b.createdAt - a.createdAt);

  app.innerHTML = `
  <header class="top"><button class="icon-btn" data-go="#/" aria-label="返回">‹</button><h1>${esc(p.name)}</h1></header>
  <div id="syncBanner" class="banner" hidden></div>
  <main class="sheet">
    <div class="seg">${Object.entries(MODES).map(([k, v]) => `<button class="${k === mode ? 'on' : ''}" data-mode="${k}">${v}</button>`).join('')}</div>
    <p class="mode-hint">${MODE_HINTS[mode]}</p>
    <div class="shoot">
      <button class="shutter" data-act="shoot" aria-label="拍照"></button>
      <button class="link" data-act="pick">從相簿選擇</button>
    </div>
    <div class="row-head"><span class="muted">${items.length} 筆紀錄${cloudOn() ? '（全組）' : ''}</span>
      ${cloudOn() && !online() ? '<span class="muted">離線：顯示上次的資料</span>' : ''}</div>
    <div class="grid">${items.map(photoTile).join('') || '<p class="empty">尚未拍攝</p>'}</div>
  </main>`;
  updateBanner();

  const onFile = (inp) => {
    inp.onchange = () => {
      const f = inp.files?.[0];
      inp.value = '';
      if (f) openEditor(id, f, store.get('mode:' + id, 'board'));
    };
  };
  onFile($('#cameraInput'));
  onFile($('#pickInput'));

  app.onclick = (e) => {
    const go = e.target.closest('[data-go]');
    if (go) { location.hash = go.dataset.go; return; }
    const m = e.target.closest('[data-mode]');
    if (m) { store.set('mode:' + id, m.dataset.mode); viewProject(id, true); return; }
    const tile = e.target.closest('[data-photo]');
    if (tile) {
      // 用手機內最新的狀態（上傳可能在畫面顯示後才完成）
      const it = items.find((x) => x.id === tile.dataset.photo);
      if (it?.local) db.get('photos', it.id).then((lp) => openViewer(lp ? { ...fromLocal(lp), thumb: it.thumb } : it));
      else openViewer(it);
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'shoot') $('#cameraInput').click();
    if (act === 'pick') $('#pickInput').click();
  };

  // 從雲端更新全組照片，並補抓縮圖
  if (cloudOn() && session() && online()) {
    if (!fresh) {
      fetchRemotePhotos(id)
        .then(() => { if (state.view === 'p:' + id && !document.querySelector('.layer')) viewProject(id, true); })
        .catch((e) => console.warn('照片清單更新失敗', e.message));
    } else {
      const missing = items.filter((it) => !it.thumb && it.remote).map((it) => it.id);
      if (missing.length) {
        loadThumbs(missing, (pid, blob) => {
          const img = document.querySelector(`[data-photo="${pid}"] img`);
          if (img) img.src = objUrl(blob);
          const it = items.find((x) => x.id === pid);
          if (it) it.thumb = blob;
        });
      }
    }
  }
}

// ---------- 白板編輯器 ----------
async function openEditor(projectId, file, mode) {
  const project = await db.get('projects', projectId);
  let loaded;
  try { loaded = await loadImage(file); } catch { toast('無法讀取這張照片'); return; }
  const { img, url: imgUrl } = loaded;
  const isBoard = mode === 'board';
  const fields = { location: '', item: '', pick: '', resText: '', unit: DEFAULT_UNIT, ...store.get('fields:' + projectId, {}) };
  // 簽名保留到下一張，直到「清除重填」或改簽
  let sigData = isBoard ? store.get('curSig', '') : '';
  let sigImg = null;
  const board = { ...DEFAULT_BOARD, ...store.get('board:' + projectId, {}) };
  const shotAt = new Date(file.lastModified > 0 ? file.lastModified : Date.now());
  const chips = (list) => list.map((v) => `<button class="chip" data-chip="${esc(v)}">${esc(v)}</button>`).join('');
  const recentLocs = project.recentLocations || [];
  const recentItems = project.recentItems || [];
  const cloudTools = cloudOn();

  const layer = document.createElement('div');
  layer.className = 'layer';
  layer.innerHTML = `
  <header class="top">
    <button class="icon-btn" data-act="cancel" aria-label="取消">✕</button>
    <h1>${MODES[mode]}</h1>
    <button class="btn primary sm" data-act="save">儲存</button>
  </header>
  <div class="layer-body">
    <div class="stage"><canvas id="pv" class="${isBoard ? 'draggable' : ''}"></canvas></div>
    ${isBoard ? `
      <p class="hint center">拖曳白板可移動位置；拉右下角圓點或下方滑桿可調整大小</p>
      <div class="size-row"><span>白板大小</span><input id="bsize" type="range" min="25" max="100" value="${Math.round(board.w * 100)}"></div>` : ''}
    <div class="form">
      ${isBoard ? `<div class="kv"><span>工程名稱</span><b>${esc(project.name)}</b></div>
        <label for="fItem">查驗項目</label>
        <input id="fItem" class="field" autocomplete="off" value="${esc(fields.item)}" placeholder="例如：底版鋼筋間距">
        ${recentItems.length ? `<div class="chips" data-for="fItem">${chips(recentItems)}</div>` : ''}` : ''}
      <label for="fLoc">查驗位置 <em>必填</em></label>
      <input id="fLoc" class="field" autocomplete="off" value="${esc(fields.location)}" placeholder="${isBoard ? '例如：基礎A區、二樓' : '選擇最近的查驗位置或輸入新位置'}">
      ${recentLocs.length ? `<div class="chips" data-for="fLoc">${chips(recentLocs)}</div>` : ''}
      <div class="tools">
        <button class="tool" data-act="gps">📍 GPS 座標</button>
        <button class="tool" data-act="plate" ${cloudTools ? '' : 'disabled'}>🏠 門牌辨識</button>
        <button class="tool" data-act="nearby" ${cloudTools ? '' : 'disabled'}>🗺 附近地名</button>
      </div>
      ${isBoard ? `
        <label>查驗結果</label>
        <div class="seg small" id="resSeg">${RESULTS.map((r) => `<button data-pick="${r}" class="${fields.pick === r ? 'on' : ''}">${r}</button>`).join('')}</div>
        <input id="fRes" class="field mt" autocomplete="off" value="${esc(fields.resText)}" placeholder="自填（選填），例如：鋼筋間距不足">
        <label for="fUnit">監造單位</label>
        <input id="fUnit" class="field" autocomplete="off" value="${esc(fields.unit)}" placeholder="${DEFAULT_UNIT}">
        <div class="sig-box">
          <div class="sig-show"><img id="sigShow" alt="簽名" hidden><span id="sigNone" class="muted">尚未簽名</span></div>
          <div class="sig-btns">
            <button class="tool" data-act="sign">✍ 簽名</button>
            <button class="tool" data-act="unsign">清除簽名</button>
          </div>
        </div>` : ''}
      <label for="fDate">查驗日期</label>
      <input id="fDate" class="field" type="date" value="${isoDate(shotAt)}">
      <p class="hint">提示：可按鍵盤上的麥克風用語音輸入。門牌辨識、附近地名需要網路；門牌沒有區名時會用 GPS 補上。</p>
      ${isBoard ? '<button class="btn ghost block" data-act="clear">清除重填</button>' : ''}
    </div>
  </div>`;
  document.body.appendChild(layer);
  document.body.classList.add('noscroll');

  const cv = $('#pv', layer);
  const ctx = cv.getContext('2d');
  const fLoc = $('#fLoc', layer), fItem = $('#fItem', layer), fRes = $('#fRes', layer), fUnit = $('#fUnit', layer), fDate = $('#fDate', layer);
  const bsize = $('#bsize', layer);
  let base; // 縮小後的預覽底圖
  let rect = null; // 目前白板範圍（畫布像素）
  let dpr = 1;

  const getDate = () => {
    const [y, m, d] = (fDate.value || isoDate(shotAt)).split('-').map(Number);
    return new Date(y, m - 1, d, shotAt.getHours(), shotAt.getMinutes(), shotAt.getSeconds());
  };
  const getData = () => ({
    project: project.name,
    item: fItem?.value.trim() || '',
    location: fLoc.value.trim(),
    resultText: resultText(fields.pick, fRes?.value.trim() || ''),
    unit: fUnit?.value.trim() || '',
    dateText: fmtDate(getDate()),
    sig: sigData ? sigImg : null,
  });

  // 換簽名：先載入圖片再重畫
  async function setSig(data) {
    sigData = data || '';
    sigImg = null;
    if (sigData) {
      try {
        sigImg = await new Promise((resolve, reject) => {
          const im = new Image();
          im.onload = () => resolve(im);
          im.onerror = () => reject(new Error('簽名圖無法讀取'));
          im.src = sigData;
        });
      } catch { sigData = ''; }
    }
    const show = $('#sigShow', layer);
    if (show) {
      show.hidden = !sigData;
      if (sigData) show.src = sigData;
      $('#sigNone', layer).hidden = !!sigData;
    }
    draw();
  }

  function draw() {
    if (!base) return;
    ctx.drawImage(base, 0, 0);
    rect = drawOverlay(ctx, cv.width, cv.height, mode, board, getData());
    if (rect) {
      const hx = Math.min(rect.x + rect.w, cv.width - 10 * dpr);
      const hy = Math.min(rect.y + rect.h, cv.height - 10 * dpr);
      ctx.save();
      ctx.fillStyle = '#ffb020';
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2 * dpr;
      ctx.beginPath();
      ctx.arc(hx, hy, 9 * dpr, 0, Math.PI * 2);
      ctx.fill(); ctx.stroke();
      ctx.restore();
    }
  }

  function sizeCanvas() {
    const stage = cv.parentElement;
    const maxW = stage.clientWidth - 20;
    const maxH = window.innerHeight * 0.5;
    const ar = img.naturalWidth / img.naturalHeight;
    let w = maxW, h = w / ar;
    if (h > maxH) { h = maxH; w = h * ar; }
    dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.style.width = w + 'px';
    cv.style.height = h + 'px';
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    base = document.createElement('canvas');
    base.width = cv.width;
    base.height = cv.height;
    const bctx = base.getContext('2d');
    bctx.imageSmoothingQuality = 'high';
    bctx.drawImage(img, 0, 0, base.width, base.height);
    draw();
  }
  sizeCanvas();
  window.addEventListener('resize', sizeCanvas);
  if (sigData) setSig(sigData);

  // 拖曳與縮放白板
  let drag = null;
  const pt = (e) => {
    const r = cv.getBoundingClientRect();
    return { x: ((e.clientX - r.left) * cv.width) / r.width, y: ((e.clientY - r.top) * cv.height) / r.height };
  };
  const keepInside = () => {
    board.x = rect.x / cv.width;
    board.y = rect.y / cv.height;
  };
  cv.addEventListener('pointerdown', (e) => {
    if (!isBoard || !rect) return;
    const p = pt(e);
    const hx = Math.min(rect.x + rect.w, cv.width - 10 * dpr);
    const hy = Math.min(rect.y + rect.h, cv.height - 10 * dpr);
    if (Math.hypot(p.x - hx, p.y - hy) < 26 * dpr) {
      drag = { type: 'resize', sx: p.x, sw: rect.w };
    } else if (p.x >= rect.x && p.x <= rect.x + rect.w && p.y >= rect.y && p.y <= rect.y + rect.h) {
      drag = { type: 'move', ox: p.x - rect.x, oy: p.y - rect.y };
    }
    if (drag) { cv.setPointerCapture(e.pointerId); e.preventDefault(); }
  });
  cv.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const p = pt(e);
    if (drag.type === 'move') {
      board.x = (p.x - drag.ox) / cv.width;
      board.y = (p.y - drag.oy) / cv.height;
    } else {
      const short = Math.min(cv.width, cv.height);
      board.w = Math.max(0.25, Math.min(1, (drag.sw + p.x - drag.sx) / short));
      if (bsize) bsize.value = Math.round(board.w * 100);
    }
    draw();
    keepInside();
  });
  const endDrag = () => {
    if (!drag) return;
    drag = null;
    store.set('board:' + projectId, board);
  };
  cv.addEventListener('pointerup', endDrag);
  cv.addEventListener('pointercancel', endDrag);
  bsize?.addEventListener('input', () => {
    board.w = bsize.value / 100;
    draw();
    keepInside();
    store.set('board:' + projectId, board);
  });

  layer.addEventListener('input', (e) => { if (e.target !== bsize) draw(); });

  let busy = false;
  function close() {
    window.removeEventListener('resize', sizeCanvas);
    URL.revokeObjectURL(imgUrl);
    layer.remove();
    document.body.classList.remove('noscroll');
  }

  async function save() {
    if (busy) return;
    const loc = fLoc.value.trim();
    if (!loc) { toast('請填寫查驗位置'); fLoc.focus(); return; }
    busy = true;
    const btn = $('[data-act="save"]', layer);
    btn.disabled = true;
    btn.textContent = '處理中⋯';
    try {
      const date = getDate();
      const data = getData();
      const composite = mode === 'none' ? null : await canvasToBlob(renderComposite(img, mode, board, data, COMPOSITE_MAX), 0.9);
      const thumb = await canvasToBlob(renderComposite(img, mode, board, data, 480), 0.8);
      const original = new Blob([file], { type: file.type || 'image/jpeg' });
      const item = fItem?.value.trim() || '';
      const resText = fRes?.value.trim() || '';
      const unit = fUnit?.value.trim() || '';
      await db.put('photos', {
        id: uid(),
        projectId,
        mode,
        location: loc,
        item,
        result: isBoard ? data.resultText : '',
        unit: isBoard ? unit : '',
        signer: isBoard && sigData ? me().name || me().email || '' : '',
        dateText: data.dateText,
        shotAt: date.getTime(),
        createdAt: Date.now(),
        baseName: `${safeName(loc)}_${fmtDateCompact(date)}`,
        seq: null, // 上傳時由雲端統一發號
        status: 'pending',
        author: me().email,
        authorName: me().name,
        // 存成 ArrayBuffer：iPhone 存 Blob 會無故遺失
        composite: await toStored(composite),
        original: await toStored(original),
        thumb: await toStored(thumb),
      });
      // 最近使用的地點、項目
      const fresh = await db.get('projects', projectId);
      const bump = (list, v) => (v ? [v, ...(list || []).filter((x) => x !== v)].slice(0, 8) : list || []);
      fresh.recentLocations = bump(fresh.recentLocations, loc);
      fresh.recentItems = bump(fresh.recentItems, item);
      await db.put('projects', fresh);
      // 保留欄位到下一張
      if (isBoard) {
        store.set('fields:' + projectId, { location: loc, item, pick: fields.pick, resText, unit });
        store.set('curSig', sigData);
      } else {
        store.set('fields:' + projectId, { ...fields, location: loc });
      }
      navigator.storage?.persist?.();
      close();
      toast('已儲存，等待上傳');
      route();
      syncNow();
    } catch (err) {
      console.error(err);
      toast('儲存失敗：' + err.message);
      busy = false;
      btn.disabled = false;
      btn.textContent = '儲存';
    }
  }

  // 門牌辨識：另拍一張門牌照片，送雲端辨識文字
  async function plate(btn) {
    if (!online()) { toast('門牌辨識需要網路'); return; }
    const inp = $('#plateInput');
    inp.value = '';
    inp.onchange = async () => {
      const f = inp.files?.[0];
      inp.value = '';
      if (!f) return;
      const label = btn.textContent;
      btn.textContent = '辨識中⋯';
      btn.disabled = true;
      // 同時開始定位：門牌上沒有區名時用 GPS 補
      const pos = getPosition();
      try {
        const { img: pimg, url } = await loadImage(f);
        const small = renderComposite(pimg, 'none', null, {}, 1600);
        URL.revokeObjectURL(url);
        const { text } = await api('ocr', { data: await blobToBase64(await canvasToBlob(small, 0.85)) }, 60000);
        const lines = text.split('\n').map((s) => s.trim()).filter(Boolean);
        if (!lines.length) { toast('沒有辨識到文字，請靠近門牌再拍一次'); return; }
        const a = parseAddress(text);
        let note = '';
        if (a.road && !a.district) {
          btn.textContent = '補區名中⋯';
          const p = await pos;
          try {
            const r = p ? await api('district', { lat: p.coords.latitude, lng: p.coords.longitude }, 30000) : null;
            if (r?.district && (!a.city || !r.city || sameCity(a.city, r.city))) {
              a.district = r.district;
              if (!a.city) a.city = r.city || '';
            } else note = p ? '門牌上沒有區名，GPS 也查不到' : '門牌上沒有區名，無法取得定位補上';
          } catch (e) {
            note = '門牌上沒有區名，GPS 補區名失敗：' + e.message;
          }
        }
        const addr = formatAddress(a);
        const options = [...new Set([addr, ...lines])].filter(Boolean).slice(0, 10);
        const pick = await choose('辨識結果', options, `${addr ? '第一項是組好的地址。' : ''}選一個當作查驗位置，之後還可以再修改${note ? `（${note}）` : ''}`);
        if (pick) { fLoc.value = pick; draw(); }
      } catch (e) {
        toast(e.message);
      } finally {
        btn.textContent = label;
        btn.disabled = false;
      }
    };
    inp.click();
  }

  function getPosition() {
    return new Promise((resolve) => {
      if (!navigator.geolocation) { resolve(null); return; }
      navigator.geolocation.getCurrentPosition(resolve, () => resolve(null), { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
    });
  }

  // 附近地名：GPS 定位後查詢地址與附近地標
  function nearby(btn) {
    if (!online()) { toast('附近地名需要網路'); return; }
    if (!navigator.geolocation) { toast('此裝置不支援定位'); return; }
    const label = btn.textContent;
    btn.textContent = '查詢中⋯';
    btn.disabled = true;
    const done = () => { btn.textContent = label; btn.disabled = false; };
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        try {
          const r = await api('nearby', { lat: pos.coords.latitude, lng: pos.coords.longitude }, 60000);
          const options = [r.address, ...r.places].filter(Boolean);
          if (!options.length) { toast('附近找不到地名'); return; }
          const pick = await choose('附近地名', options);
          if (pick) { fLoc.value = pick; draw(); }
        } catch (e) {
          toast(e.message);
        } finally {
          done();
        }
      },
      (err) => { done(); toast('無法取得定位：' + err.message); },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 }
    );
  }

  layer.addEventListener('click', async (e) => {
    const chip = e.target.closest('[data-chip]');
    if (chip) {
      const target = $('#' + chip.parentElement.dataset.for, layer);
      target.value = chip.dataset.chip;
      draw();
      return;
    }
    const pk = e.target.closest('[data-pick]');
    if (pk) {
      fields.pick = fields.pick === pk.dataset.pick ? '' : pk.dataset.pick;
      layer.querySelectorAll('[data-pick]').forEach((b) => b.classList.toggle('on', b.dataset.pick === fields.pick));
      draw();
      return;
    }
    const btn = e.target.closest('[data-act]');
    const act = btn?.dataset.act;
    if (act === 'save') save();
    if (act === 'plate') plate(btn);
    if (act === 'nearby') nearby(btn);
    if (act === 'sign') {
      const v = await chooseSignature();
      if (v != null) setSig(v);
    }
    if (act === 'unsign') setSig('');
    if (act === 'cancel') {
      if (await dialog({ title: '放棄這張照片？', message: '照片尚未儲存，離開後不會保留。', okText: '放棄', danger: true })) close();
    }
    if (act === 'clear') {
      fLoc.value = '';
      if (fItem) fItem.value = '';
      if (fRes) fRes.value = '';
      fields.pick = '';
      layer.querySelectorAll('[data-pick]').forEach((b) => b.classList.remove('on'));
      setSig('');
      fLoc.focus();
    }
    if (act === 'gps') {
      if (!navigator.geolocation) { toast('此裝置不支援定位'); return; }
      btn.textContent = '定位中⋯';
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          fLoc.value = `${pos.coords.latitude.toFixed(5)}, ${pos.coords.longitude.toFixed(5)}`;
          btn.textContent = '📍 GPS 座標';
          draw();
        },
        (err) => { btn.textContent = '📍 GPS 座標'; toast('無法取得定位：' + err.message); },
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 }
      );
    }
  });
}

// ---------- 照片檢視 ----------
function openViewer(it) {
  const urls = [];
  const u = (b) => { const x = URL.createObjectURL(b); urls.push(x); return x; };
  const lp = it.local;
  const localMain = lp ? asBlob(lp.composite) || asBlob(lp.original) : null;
  const hasOrig = it.mode !== 'none';
  const mine = !cloudOn() || it.author === me().email;
  const canDelete = mine || me().admin;
  const layer = document.createElement('div');
  layer.className = 'layer';
  const row = (k, v) => (v ? `<div><span>${k}</span><b>${esc(v)}</b></div>` : '');
  const preview = localMain || it.thumb;
  layer.innerHTML = `
  <header class="top"><button class="icon-btn" data-act="close" aria-label="關閉">✕</button><h1>照片</h1></header>
  <div class="layer-body">
    <img class="viewer-img" src="${preview ? u(preview) : BLANK}" alt="">
    <div class="info">
      ${row('檔名', it.name)}
      ${hasOrig ? row('原圖', it.origName) : ''}
      ${row('模式', MODES[it.mode])}
      ${row('查驗位置', it.location)}
      ${row('查驗項目', it.item)}
      ${row('查驗結果', it.result)}
      ${row('監造單位', it.unit)}
      ${row('簽名人', it.signer)}
      ${row('查驗日期', it.dateText)}
      ${row('拍攝者', it.authorName)}
      ${row('狀態', STATUS[it.status])}
      ${it.status === 'error' ? row('錯誤', it.error) : ''}
    </div>
    <div class="actions">
      <button class="btn primary" data-act="share-main">分享 / 儲存${hasOrig ? '（加註照片）' : ''}</button>
      ${hasOrig ? '<button class="btn ghost" data-act="share-orig">分享 / 儲存（原圖）</button>' : ''}
      ${canDelete ? '<button class="btn ghost danger" data-act="delete">刪除這筆紀錄</button>' : ''}
    </div>
  </div>`;
  document.body.appendChild(layer);
  document.body.classList.add('noscroll');
  const close = () => {
    urls.forEach((x) => URL.revokeObjectURL(x));
    layer.remove();
    document.body.classList.remove('noscroll');
  };

  // 手機裡沒有大圖時，從雲端抓
  async function getBlob(kind) {
    if (kind === 'main' && localMain) return localMain;
    if (kind === 'original' && lp?.original) return asBlob(lp.original);
    if (!cloudOn() || it.status !== 'uploaded') throw new Error('手機內沒有這個檔案');
    if (!online()) throw new Error('需要網路才能取得雲端檔案');
    return fetchFile(it.id, kind);
  }

  if (!localMain && it.status === 'uploaded' && cloudOn() && online()) {
    getBlob('main').then((b) => { if (layer.isConnected) $('.viewer-img', layer).src = u(b); }).catch(() => {});
  }

  async function share(kind, name, btn) {
    const label = btn.textContent;
    btn.textContent = '準備中⋯';
    btn.disabled = true;
    try {
      const blob = await getBlob(kind);
      const f = new File([blob], name, { type: 'image/jpeg' });
      if (navigator.canShare?.({ files: [f] })) {
        try { await navigator.share({ files: [f] }); } catch (err) { if (err.name !== 'AbortError') toast('分享失敗'); }
      } else {
        const a = document.createElement('a');
        a.href = u(f);
        a.download = name;
        a.click();
      }
    } catch (e) {
      toast(e.message);
    } finally {
      btn.textContent = label;
      btn.disabled = false;
    }
  }

  layer.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    const act = btn?.dataset.act;
    if (act === 'close') close();
    if (act === 'share-main') share('main', it.name, btn);
    if (act === 'share-orig') share('original', it.origName, btn);
    if (act === 'delete') {
      const uploaded = it.status === 'uploaded';
      const msg = uploaded
        ? `雲端的照片${hasOrig ? '與原圖' : ''}會移到垃圾桶。${mine ? '' : `這是 ${it.authorName} 拍的照片。`}`
        : '這張照片尚未上傳，刪除後無法復原。';
      if (!(await dialog({ title: '刪除這筆紀錄？', message: msg, okText: '刪除', danger: true }))) return;
      try {
        if (cloudOn() && (uploaded || lp?.seq != null)) {
          if (!online()) throw new Error('刪除雲端照片需要網路');
          await api('deletePhoto', { clientId: it.id });
        }
        await db.del('photos', it.id);
        await db.del('remote', it.id);
        close();
        toast('已刪除');
        route();
      } catch (err) {
        toast(err.message);
      }
    }
  });
}

// ---------- 設定 ----------
async function viewSettings() {
  const all = await db.getAll('photos');
  const pending = all.filter((p) => p.status !== 'uploaded').length;
  let usage = '—';
  let persisted = false;
  try { const est = await navigator.storage.estimate(); usage = `${mb(est.usage)} / ${mb(est.quota)}`; } catch {}
  try { persisted = await navigator.storage.persisted(); } catch {}
  const paused = uploadPaused();
  const m = me();

  app.innerHTML = `
  <header class="top"><button class="icon-btn" data-go="#/" aria-label="返回">‹</button><h1>設定</h1></header>
  <main class="sheet">
    ${cloudOn() ? `
    <p class="group-title">帳號</p>
    <div class="group">
      <div><div>${esc(m.name)}<small>${esc(m.email)}</small></div><span class="muted">${m.admin ? '管理者' : '成員'}</span></div>
      <div><button class="link danger" data-act="logout">登出</button></div>
    </div>` : ''}
    <p class="group-title">上傳</p>
    <div class="group">
      <div><div>暫停上傳<small>行動網路流量不夠時可先暫停</small></div>
        <label class="switch"><input id="sPause" type="checkbox" ${paused ? 'checked' : ''}><i></i></label></div>
      <div><div>雲端</div><span class="muted">${cloudOn() ? (online() ? '已連線' : '離線中') : '尚未設定'}</span></div>
      <div><div>尚未上傳</div><b>${pending} 張</b></div>
      ${cloudOn() && pending ? '<div><button class="link" data-act="syncNow">立即上傳</button></div>' : ''}
    </div>
    <p class="group-title">手機儲存空間</p>
    <div class="group">
      <div><div>已使用 / 可用</div><span class="muted">${usage}</span></div>
      <div><div>防止系統清除資料<small>未上傳照片存在 App 內，請勿刪除 App 或清除瀏覽器資料</small></div><span class="muted">${persisted ? '已啟用' : '未啟用'}</span></div>
    </div>
    ${cloudOn() ? `
    <p class="group-title">上傳紀錄（有問題時截圖給管理者）</p>
    <div class="group">
      <div class="log">${esc([...uploadLog()].reverse().join('\n')) || '（尚無紀錄）'}</div>
      <div><button class="link" data-act="copyLog">複製紀錄</button><button class="link" data-act="clearLog">清除</button></div>
    </div>` : ''}
    <p class="muted center">${APP_NAME} ${APP_VERSION}<br><small>${esc((navigator.userAgent.match(/(iPhone OS|Android|CPU OS) [\d_.]+/) || [''])[0].replace(/_/g, '.'))}</small></p>
  </main>`;

  $('#sPause').addEventListener('change', (e) => {
    store.set('uploadPaused', e.target.checked);
    if (!e.target.checked) syncNow();
  });
  app.onclick = async (e) => {
    const go = e.target.closest('[data-go]');
    if (go) { location.hash = go.dataset.go; return; }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'syncNow') { syncNow(); toast('開始上傳'); }
    if (act === 'copyLog') {
      const text = `${SHORT_NAME} ${APP_VERSION}\n${navigator.userAgent}\n${uploadLog().join('\n')}`;
      try { await navigator.clipboard.writeText(text); toast('已複製，可貼到 LINE 傳給管理者'); } catch { toast('無法複製，請改用截圖'); }
    }
    if (act === 'clearLog') { clearUploadLog(); viewSettings(); }
    if (act === 'logout') {
      const msg = pending ? `手機內還有 ${pending} 張尚未上傳，要等你再次登入後才會上傳。` : '登出後需要邀請碼才能再登入。';
      if (await dialog({ title: '登出？', message: msg, okText: '登出', danger: true })) {
        setSession(null);
        store.del('curSig');
        route();
      }
    }
  };
}

// ---------- 啟動 ----------
window.addEventListener('hashchange', route);
window.addEventListener('online', () => { syncState.offline = false; syncNow(); updateBanner(); });
window.addEventListener('offline', updateBanner);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncNow(); });
setInterval(() => { if (document.visibilityState === 'visible') syncNow(); }, 60000);
onSync((d) => {
  updateBanner();
  if (d.photo) updateTile(d.photo);
  if (d.auth) { toast('登入已失效，請重新登入'); route(); }
});
route();
syncNow();
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  // 新版下載完成後自動重新載入（編輯照片中不打斷）
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloaded || document.querySelector('.layer')) return;
    reloaded = true;
    store.set('justUpdated', true);
    location.reload();
  });
  navigator.serviceWorker.register('sw.js').catch((err) => console.warn('SW 註冊失敗', err));
  if (store.get('justUpdated', false)) {
    store.del('justUpdated');
    setTimeout(() => toast(`已更新到 ${APP_VERSION}`), 600);
  }
}
