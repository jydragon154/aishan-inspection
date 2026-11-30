import { db } from './db.js';
import {
  DEFAULT_BOARD, drawOverlay, renderComposite, canvasToBlob, fmtDate, fmtDateCompact, itemText,
} from './render.js';

// ---------- 共用工具 ----------
const $ = (s, el = document) => el.querySelector(s);
const app = $('#app');
const MODES = { board: '白板', time: '僅時間', none: '不加註' };
const MODE_HINTS = {
  board: '拍照後填寫白板內容，白板會燒進照片，另存一張原圖',
  time: '拍照後在右下角印上日期，另存一張原圖',
  none: '照片不加任何文字，只需選擇地點（用於檔名）',
};
const PHASES = ['施工前', '施工中', '施工後'];
const STATUS = { pending: '待上傳', uploaded: '已上傳', error: '上傳失敗' };
const COMPOSITE_MAX = 2560; // 有白板的照片長邊
const state = { manage: false, showArchived: false, urls: [] };

const store = {
  get(k, d) {
    try { const v = localStorage.getItem('wb:' + k); return v == null ? d : JSON.parse(v); } catch { return d; }
  },
  set(k, v) { localStorage.setItem('wb:' + k, JSON.stringify(v)); },
};

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad2 = (n) => String(n).padStart(2, '0');
const isoDate = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const safeName = (s) => s.trim().replace(/[\\/:*?"<>|\r\n\t]/g, '_').slice(0, 60) || '未命名地點';
const mb = (n) => (n / 1048576).toFixed(n > 1048576 * 100 ? 0 : 1) + ' MB';

function objUrl(blob) {
  const u = URL.createObjectURL(blob);
  state.urls.push(u);
  return u;
}
function revokeUrls() {
  state.urls.forEach((u) => URL.revokeObjectURL(u));
  state.urls = [];
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}

// 對話框：有 input 時回傳字串（取消為 null），否則回傳 true/false
function dialog({ title, message = '', input = false, value = '', placeholder = '', okText = '確定', cancelText = '取消', danger = false }) {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'modal-back';
    back.innerHTML = `<div class="modal" role="dialog" aria-modal="true">
      <h3>${esc(title)}</h3>
      ${message ? `<p>${esc(message)}</p>` : ''}
      ${input ? `<input class="field" value="${esc(value)}" placeholder="${esc(placeholder)}">` : ''}
      <div class="modal-actions">
        ${cancelText ? `<button class="btn ghost" data-a="cancel">${esc(cancelText)}</button>` : ''}
        <button class="btn ${danger ? 'danger' : 'primary'}" data-a="ok">${esc(okText)}</button>
      </div></div>`;
    document.body.appendChild(back);
    const inp = back.querySelector('input');
    const done = (ok) => { back.remove(); resolve(input ? (ok ? inp.value : null) : ok); };
    if (inp) {
      setTimeout(() => inp.focus(), 60);
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') done(true); });
    }
    back.addEventListener('click', (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a) done(a === 'ok');
      else if (e.target === back) done(false);
    });
  });
}

// 檔名：二樓_20261130_001.jpg / 二樓_20261130_001_原圖.jpg（未編號前顯示「待編號」）
function photoName(p, kind = 'main') {
  const seq = p.seq != null ? String(p.seq).padStart(3, '0') : '待編號';
  const suffix = kind === 'original' && p.mode !== 'none' ? '_原圖' : '';
  return `${p.baseName}_${seq}${suffix}.jpg`;
}

function pendingBanner(n) {
  if (!n) return '';
  const paused = store.get('uploadPaused', false);
  return `<div class="banner ${paused ? 'paused' : ''}">尚未上傳 ${n} 張${paused ? '（已暫停上傳）' : '（雲端將於下一階段接上）'}</div>`;
}

async function countPending() {
  return (await db.getAll('photos')).filter((p) => p.status !== 'uploaded').length;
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

// ---------- 路由 ----------
async function route() {
  revokeUrls();
  const parts = (location.hash.slice(1) || '/').split('/').filter(Boolean);
  window.scrollTo(0, 0);
  if (parts[0] === 'p' && parts[1]) return viewProject(parts[1]);
  if (parts[0] === 'settings') return viewSettings();
  return viewProjects();
}

// ---------- 專案列表 ----------
function projectCard(p, s, isArchived) {
  const sub = s ? `最近拍攝 ${fmtDate(new Date(s.last))} · ${s.n} 筆紀錄` : '尚未拍攝 · 0 筆紀錄';
  const actions = state.manage || isArchived
    ? `<div class="card-actions">
        <button data-act="rename" data-id="${p.id}">改名</button>
        <button data-act="${isArchived ? 'unarchive' : 'archive'}" data-id="${p.id}">${isArchived ? '取消封存' : '封存'}</button>
        <button class="danger" data-act="delete" data-id="${p.id}">刪除</button>
      </div>`
    : '';
  return `<div class="card">
    <button class="card-main" data-go="#/p/${p.id}">
      <div><div class="card-title">${esc(p.name)}</div><div class="card-sub">${sub}</div></div>
      <span class="chev">›</span>
    </button>${actions}</div>`;
}

async function viewProjects() {
  const projects = (await db.getAll('projects')).sort((a, b) => b.createdAt - a.createdAt);
  const photos = await db.getAll('photos');
  const stats = {};
  for (const ph of photos) {
    const s = (stats[ph.projectId] ??= { n: 0, last: 0 });
    s.n++;
    s.last = Math.max(s.last, ph.shotAt);
  }
  const active = projects.filter((p) => !p.archived);
  const archived = projects.filter((p) => p.archived);
  const pending = photos.filter((p) => p.status !== 'uploaded').length;

  app.innerHTML = `
  <header class="top"><h1>我的專案</h1><button class="icon-btn" data-go="#/settings" aria-label="設定">⚙</button></header>
  ${pendingBanner(pending)}
  <main class="sheet">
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
  </main>`;

  app.onclick = async (e) => {
    const go = e.target.closest('[data-go]');
    if (go) { location.hash = go.dataset.go; return; }
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const proj = projects.find((p) => p.id === b.dataset.id);
    switch (b.dataset.act) {
      case 'manage':
        state.manage = !state.manage;
        return viewProjects();
      case 'toggleArchived':
        state.showArchived = !state.showArchived;
        return viewProjects();
      case 'new': {
        const name = (await dialog({ title: '新增專案', input: true, placeholder: '例如：校園改善工程' }))?.trim();
        if (!name) return;
        if (projects.some((p) => p.name === name)) { toast('已有同名專案'); return; }
        await db.put('projects', { id: uid(), name, createdAt: Date.now(), archived: false, recentLocations: [], recentItems: [] });
        return viewProjects();
      }
      case 'rename': {
        const name = (await dialog({ title: '專案改名', input: true, value: proj.name }))?.trim();
        if (!name || name === proj.name) return;
        if (projects.some((p) => p.name === name)) { toast('已有同名專案'); return; }
        proj.name = name;
        await db.put('projects', proj);
        toast('已改名');
        return viewProjects();
      }
      case 'archive':
      case 'unarchive':
        proj.archived = b.dataset.act === 'archive';
        await db.put('projects', proj);
        toast(proj.archived ? '已封存' : '已取消封存');
        return viewProjects();
      case 'delete': {
        const mine = photos.filter((ph) => ph.projectId === proj.id);
        const unsent = mine.filter((ph) => ph.status !== 'uploaded').length;
        const v = await dialog({
          title: '刪除專案',
          message: `將刪除「${proj.name}」及手機內 ${mine.length} 筆紀錄${unsent ? `，其中 ${unsent} 張尚未上傳，刪除後無法復原` : ''}。請輸入專案名稱確認。`,
          input: true, placeholder: proj.name, okText: '刪除', danger: true,
        });
        if (v == null) return;
        if (v.trim() !== proj.name) { toast('名稱不符，未刪除'); return; }
        for (const ph of mine) await db.del('photos', ph.id);
        await db.del('projects', proj.id);
        toast('已刪除專案');
        return viewProjects();
      }
    }
  };
}

// ---------- 專案頁 ----------
function photoTile(p) {
  return `<button class="tile" data-photo="${p.id}">
    <img src="${objUrl(p.thumb)}" alt="" loading="lazy">
    <div class="meta"><div class="name">${esc(photoName(p))}</div>
    <span class="badge ${p.status}">${STATUS[p.status] || p.status}</span></div>
  </button>`;
}

async function viewProject(id) {
  const p = await db.get('projects', id);
  if (!p) { location.hash = '#/'; return; }
  const mode = store.get('mode:' + id, 'board');
  const photos = (await db.photosOf(id)).sort((a, b) => b.createdAt - a.createdAt);
  const pending = await countPending();

  app.innerHTML = `
  <header class="top"><button class="icon-btn" data-go="#/" aria-label="返回">‹</button><h1>${esc(p.name)}</h1></header>
  ${pendingBanner(pending)}
  <main class="sheet">
    <div class="seg">${Object.entries(MODES).map(([k, v]) => `<button class="${k === mode ? 'on' : ''}" data-mode="${k}">${v}</button>`).join('')}</div>
    <p class="mode-hint">${MODE_HINTS[mode]}</p>
    <div class="shoot">
      <button class="shutter" data-act="shoot" aria-label="拍照"></button>
      <button class="link" data-act="pick">從相簿選擇</button>
    </div>
    <div class="row-head"><span class="muted">${photos.length} 筆紀錄</span></div>
    <div class="grid">${photos.map(photoTile).join('') || '<p class="empty">尚未拍攝</p>'}</div>
  </main>`;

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
    if (m) { store.set('mode:' + id, m.dataset.mode); viewProject(id); return; }
    const tile = e.target.closest('[data-photo]');
    if (tile) { openViewer(photos.find((x) => x.id === tile.dataset.photo)); return; }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'shoot') $('#cameraInput').click();
    if (act === 'pick') $('#pickInput').click();
  };
}

// ---------- 白板編輯器 ----------
async function openEditor(projectId, file, mode) {
  const project = await db.get('projects', projectId);
  let loaded;
  try { loaded = await loadImage(file); } catch { toast('無法讀取這張照片'); return; }
  const { img, url: imgUrl } = loaded;
  const isBoard = mode === 'board';
  const fields = { location: '', item: '', phase: '', note: '', ...store.get('fields:' + projectId, {}) };
  const board = { ...DEFAULT_BOARD, ...store.get('board:' + projectId, {}) };
  const shotAt = new Date(file.lastModified > 0 ? file.lastModified : Date.now());
  const chips = (list) => list.map((v) => `<button class="chip" data-chip="${esc(v)}">${esc(v)}</button>`).join('');
  const recentLocs = project.recentLocations || [];
  const recentItems = project.recentItems || [];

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
      ${isBoard ? `<div class="kv"><span>工程名稱</span><b>${esc(project.name)}</b></div>` : ''}
      <label for="fLoc">地點位置 <em>必填</em></label>
      <input id="fLoc" class="field" autocomplete="off" value="${esc(fields.location)}" placeholder="${isBoard ? '例如：二樓、A棟大門' : '選擇最近的地點或輸入新地點'}">
      ${recentLocs.length ? `<div class="chips" data-for="fLoc">${chips(recentLocs)}</div>` : ''}
      <div class="tools">
        <button class="tool" data-act="gps">📍 GPS 座標</button>
        <button class="tool" disabled>門牌辨識（待接雲端）</button>
        <button class="tool" disabled>附近地名（待接雲端）</button>
      </div>
      ${isBoard ? `
        <label for="fItem">施作項目</label>
        <input id="fItem" class="field" autocomplete="off" value="${esc(fields.item)}" placeholder="例如：柱筋查驗">
        ${recentItems.length ? `<div class="chips" data-for="fItem">${chips(recentItems)}</div>` : ''}
        <div class="seg small" id="phaseSeg">${PHASES.map((ph) => `<button data-phase="${ph}" class="${fields.phase === ph ? 'on' : ''}">${ph}</button>`).join('')}</div>
        <label for="fNote">備註</label>
        <textarea id="fNote" class="field" rows="2" placeholder="選填">${esc(fields.note)}</textarea>` : ''}
      <label for="fDate">日期</label>
      <input id="fDate" class="field" type="date" value="${isoDate(shotAt)}">
      <p class="hint">提示：可按鍵盤上的麥克風用語音輸入。</p>
      ${isBoard ? '<button class="btn ghost block" data-act="clear">清除重填</button>' : ''}
    </div>
  </div>`;
  document.body.appendChild(layer);
  document.body.classList.add('noscroll');

  const cv = $('#pv', layer);
  const ctx = cv.getContext('2d');
  const fLoc = $('#fLoc', layer), fItem = $('#fItem', layer), fNote = $('#fNote', layer), fDate = $('#fDate', layer);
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
    location: fLoc.value.trim(),
    itemText: itemText(fItem?.value.trim() || '', fields.phase),
    note: fNote?.value.trim() || '',
    dateText: fmtDate(getDate()),
  });

  function draw() {
    if (!base) return;
    ctx.drawImage(base, 0, 0);
    rect = drawOverlay(ctx, cv.width, cv.height, mode, board, getData());
    if (rect) {
      ctx.save();
      ctx.fillStyle = '#ffb020';
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2 * dpr;
      ctx.beginPath();
      ctx.arc(rect.x + rect.w, rect.y + rect.h, 9 * dpr, 0, Math.PI * 2);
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

  // 拖曳與縮放白板
  let drag = null;
  const pt = (e) => {
    const r = cv.getBoundingClientRect();
    return { x: ((e.clientX - r.left) * cv.width) / r.width, y: ((e.clientY - r.top) * cv.height) / r.height };
  };
  cv.addEventListener('pointerdown', (e) => {
    if (!isBoard || !rect) return;
    const p = pt(e);
    const hx = rect.x + rect.w, hy = rect.y + rect.h;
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
    // 存回夾在畫面內的實際位置
    board.x = rect.x / cv.width;
    board.y = rect.y / cv.height;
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
    board.x = rect.x / cv.width;
    board.y = rect.y / cv.height;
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
    if (!loc) { toast('請填寫地點位置'); fLoc.focus(); return; }
    busy = true;
    const btn = $('[data-act="save"]', layer);
    btn.disabled = true;
    btn.textContent = '處理中…';
    try {
      const date = getDate();
      const data = getData();
      const composite = mode === 'none' ? null : await canvasToBlob(renderComposite(img, mode, board, data, COMPOSITE_MAX), 0.9);
      const thumb = await canvasToBlob(renderComposite(img, mode, board, data, 480), 0.8);
      const original = new Blob([file], { type: file.type || 'image/jpeg' });
      const item = fItem?.value.trim() || '';
      const note = fNote?.value.trim() || '';
      await db.put('photos', {
        id: uid(),
        projectId,
        mode,
        location: loc,
        item,
        phase: isBoard ? fields.phase : '',
        note,
        dateText: data.dateText,
        shotAt: date.getTime(),
        createdAt: Date.now(),
        baseName: `${safeName(loc)}_${fmtDateCompact(date)}`,
        seq: null, // 上傳時由雲端統一發號
        status: 'pending',
        author: store.get('userName', ''),
        composite,
        original,
        thumb,
      });
      // 最近使用的地點、項目
      const fresh = await db.get('projects', projectId);
      const bump = (list, v) => (v ? [v, ...(list || []).filter((x) => x !== v)].slice(0, 8) : list || []);
      fresh.recentLocations = bump(fresh.recentLocations, loc);
      fresh.recentItems = bump(fresh.recentItems, item);
      await db.put('projects', fresh);
      // 保留欄位到下一張
      store.set('fields:' + projectId, isBoard ? { location: loc, item, phase: fields.phase, note } : { ...fields, location: loc });
      navigator.storage?.persist?.();
      close();
      toast('已儲存，等待上傳');
      route();
    } catch (err) {
      console.error(err);
      toast('儲存失敗：' + err.message);
      busy = false;
      btn.disabled = false;
      btn.textContent = '儲存';
    }
  }

  layer.addEventListener('click', async (e) => {
    const chip = e.target.closest('[data-chip]');
    if (chip) {
      const target = $('#' + chip.parentElement.dataset.for, layer);
      target.value = chip.dataset.chip;
      draw();
      return;
    }
    const ph = e.target.closest('[data-phase]');
    if (ph) {
      fields.phase = fields.phase === ph.dataset.phase ? '' : ph.dataset.phase;
      layer.querySelectorAll('[data-phase]').forEach((b) => b.classList.toggle('on', b.dataset.phase === fields.phase));
      draw();
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'save') save();
    if (act === 'cancel') {
      if (await dialog({ title: '放棄這張照片？', message: '照片尚未儲存，離開後不會保留。', okText: '放棄', danger: true })) close();
    }
    if (act === 'clear') {
      fLoc.value = '';
      if (fItem) fItem.value = '';
      if (fNote) fNote.value = '';
      fields.phase = '';
      layer.querySelectorAll('[data-phase]').forEach((b) => b.classList.remove('on'));
      draw();
      fLoc.focus();
    }
    if (act === 'gps') {
      if (!navigator.geolocation) { toast('此裝置不支援定位'); return; }
      const btn = e.target.closest('[data-act]');
      btn.textContent = '定位中…';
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
function openViewer(photo) {
  const urls = [];
  const u = (b) => { const x = URL.createObjectURL(b); urls.push(x); return x; };
  const main = photo.composite || photo.original;
  const layer = document.createElement('div');
  layer.className = 'layer';
  const row = (k, v) => (v ? `<div><span>${k}</span><b>${esc(v)}</b></div>` : '');
  layer.innerHTML = `
  <header class="top"><button class="icon-btn" data-act="close" aria-label="關閉">✕</button><h1>照片</h1></header>
  <div class="layer-body">
    <img class="viewer-img" src="${u(main)}" alt="">
    <div class="info">
      ${row('檔名', photoName(photo))}
      ${photo.composite ? row('原圖', photoName(photo, 'original')) : ''}
      ${row('模式', MODES[photo.mode])}
      ${row('地點', photo.location)}
      ${row('施作項目', itemText(photo.item, photo.phase))}
      ${row('備註', photo.note)}
      ${row('日期', photo.dateText)}
      ${row('拍攝者', photo.author)}
      ${row('狀態', STATUS[photo.status])}
    </div>
    <div class="actions">
      <button class="btn primary" data-act="share-main">分享 / 儲存${photo.composite ? '（加註照片）' : ''}</button>
      ${photo.composite ? '<button class="btn ghost" data-act="share-orig">分享 / 儲存（原圖）</button>' : ''}
      <button class="btn ghost danger" data-act="delete">刪除這筆紀錄</button>
    </div>
  </div>`;
  document.body.appendChild(layer);
  document.body.classList.add('noscroll');
  const close = () => {
    urls.forEach((x) => URL.revokeObjectURL(x));
    layer.remove();
    document.body.classList.remove('noscroll');
  };

  async function share(blob, name) {
    const f = new File([blob], name, { type: 'image/jpeg' });
    if (navigator.canShare?.({ files: [f] })) {
      try { await navigator.share({ files: [f] }); } catch (err) { if (err.name !== 'AbortError') toast('分享失敗'); }
    } else {
      const a = document.createElement('a');
      a.href = u(f);
      a.download = name;
      a.click();
    }
  }

  layer.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'close') close();
    if (act === 'share-main') share(main, photoName(photo));
    if (act === 'share-orig') share(photo.original, photoName(photo, 'original'));
    if (act === 'delete') {
      const warn = photo.status !== 'uploaded' ? '這張照片尚未上傳，刪除後無法復原。' : '';
      if (await dialog({ title: '刪除這筆紀錄？', message: warn || '將從手機刪除這筆紀錄。', okText: '刪除', danger: true })) {
        await db.del('photos', photo.id);
        close();
        toast('已刪除');
        route();
      }
    }
  });
}

// ---------- 設定 ----------
async function viewSettings() {
  const pending = await countPending();
  let usage = '—';
  let persisted = false;
  try { const est = await navigator.storage.estimate(); usage = `${mb(est.usage)} / ${mb(est.quota)}`; } catch {}
  try { persisted = await navigator.storage.persisted(); } catch {}
  const paused = store.get('uploadPaused', false);

  app.innerHTML = `
  <header class="top"><button class="icon-btn" data-go="#/" aria-label="返回">‹</button><h1>設定</h1></header>
  <main class="sheet">
    <p class="group-title">使用者</p>
    <div class="group">
      <div><div>拍攝者名稱<small>之後改用 Google 帳號登入</small></div><input id="sName" class="field" value="${esc(store.get('userName', ''))}" placeholder="你的名字"></div>
    </div>
    <p class="group-title">上傳</p>
    <div class="group">
      <div><div>暫停上傳<small>行動網路流量不夠時可先暫停</small></div>
        <label class="switch"><input id="sPause" type="checkbox" ${paused ? 'checked' : ''}><i></i></label></div>
      <div><div>雲端狀態</div><span class="muted">尚未連接（下一階段）</span></div>
      <div><div>尚未上傳</div><b>${pending} 張</b></div>
    </div>
    <p class="group-title">手機儲存空間</p>
    <div class="group">
      <div><div>已使用 / 可用</div><span class="muted">${usage}</span></div>
      <div><div>防止系統清除資料<small>未上傳照片存在 App 內，請勿刪除 App 或清除瀏覽器資料</small></div><span class="muted">${persisted ? '已啟用' : '未啟用'}</span></div>
    </div>
    <p class="muted center">工程小白板 v0.1（第一階段：離線拍照）</p>
  </main>`;

  $('#sName').addEventListener('change', (e) => { store.set('userName', e.target.value.trim()); toast('已儲存'); });
  $('#sPause').addEventListener('change', (e) => { store.set('uploadPaused', e.target.checked); });
  app.onclick = (e) => {
    const go = e.target.closest('[data-go]');
    if (go) location.hash = go.dataset.go;
  };
}

// ---------- 啟動 ----------
window.addEventListener('hashchange', route);
route();
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch((err) => console.warn('SW 註冊失敗', err));
}
