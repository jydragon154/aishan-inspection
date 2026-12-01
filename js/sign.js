// 監造單位簽名：從「我的簽名」挑選、手寫、拍紙本簽名自動去背。
// 結果一律是去背、裁切過的 PNG（data URL）。
import { $, esc, toast, dialog } from './util.js';
import { listSigs, addSig, deleteSig, syncSigs, MAX_SIGS } from './sigs.js';

const OUT_H = 240; // 輸出簽名圖最大高度
const OUT_W = 720;

function modal(html, cls = '') {
  const back = document.createElement('div');
  back.className = 'modal-back';
  back.innerHTML = `<div class="modal ${cls}" role="dialog" aria-modal="true">${html}</div>`;
  document.body.appendChild(back);
  return back;
}

// 裁掉透明邊，縮到輸出尺寸，回傳 data URL；沒有筆跡回傳 ''
function trimToDataUrl(src) {
  const w = src.width, h = src.height;
  const d = src.getContext('2d').getImageData(0, 0, w, h).data;
  const colN = new Uint32Array(w), rowN = new Uint32Array(h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (d[(y * w + x) * 4 + 3] > 40) { colN[x]++; rowN[y]++; }
    }
  }
  // 少於 2 點的列／欄視為雜點
  const first = (a) => a.findIndex((n) => n >= 2);
  const last = (a) => a.length - 1 - [...a].reverse().findIndex((n) => n >= 2);
  const x0 = first(colN), y0 = first(rowN);
  if (x0 < 0 || y0 < 0) return '';
  const x1 = last(colN), y1 = last(rowN);
  const pad = Math.round(Math.max(x1 - x0, y1 - y0) * 0.04) + 2;
  const sx = Math.max(0, x0 - pad), sy = Math.max(0, y0 - pad);
  const sw = Math.min(w, x1 + pad + 1) - sx, sh = Math.min(h, y1 + pad + 1) - sy;
  const s = Math.min(1, OUT_H / sh, OUT_W / sw);
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(sw * s));
  c.height = Math.max(1, Math.round(sh * s));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return c.toDataURL('image/png');
}

const saveBox = () => `<label class="check"><input type="checkbox" data-save checked> 存到「我的簽名」（最多 ${MAX_SIGS} 個，超過會刪掉最舊的）</label>`;

// ---------- 手寫 ----------
function drawPad() {
  return new Promise((resolve) => {
    const back = modal(`
      <h3>手寫簽名</h3>
      <canvas class="sig-pad"></canvas>
      ${saveBox()}
      <div class="modal-actions">
        <button class="btn ghost" data-a="clear">清除</button>
        <button class="btn ghost" data-a="cancel">取消</button>
        <button class="btn primary" data-a="ok">使用</button>
      </div>`, 'wide');
    const cv = $('.sig-pad', back);
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    cv.width = Math.round(cv.clientWidth * dpr);
    cv.height = Math.round(cv.clientHeight * dpr);
    const ctx = cv.getContext('2d');
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#111';
    ctx.lineWidth = 3.2 * dpr;
    let last = null, mid = null, inked = false;
    const pt = (e) => {
      const r = cv.getBoundingClientRect();
      return { x: (e.clientX - r.left) * dpr, y: (e.clientY - r.top) * dpr };
    };
    cv.addEventListener('pointerdown', (e) => {
      cv.setPointerCapture(e.pointerId);
      last = mid = pt(e);
      ctx.beginPath(); ctx.arc(last.x, last.y, ctx.lineWidth / 2, 0, Math.PI * 2); ctx.fillStyle = '#111'; ctx.fill();
      inked = true;
      e.preventDefault();
    });
    cv.addEventListener('pointermove', (e) => {
      if (!last) return;
      const p = pt(e);
      const m = { x: (last.x + p.x) / 2, y: (last.y + p.y) / 2 };
      ctx.beginPath(); ctx.moveTo(mid.x, mid.y); ctx.quadraticCurveTo(last.x, last.y, m.x, m.y); ctx.stroke();
      last = p; mid = m;
    });
    const end = () => { last = null; };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);
    back.addEventListener('click', async (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'clear') { ctx.clearRect(0, 0, cv.width, cv.height); inked = false; }
      if (a === 'cancel') { back.remove(); resolve(null); }
      if (a === 'ok') {
        const data = inked ? trimToDataUrl(cv) : '';
        if (!data) { toast('請先簽名'); return; }
        const save = $('[data-save]', back).checked;
        back.remove();
        if (save) await addSig(data);
        resolve(data);
      }
    });
  });
}

// ---------- 拍紙本簽名，自動去背 ----------
function loadImg(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('無法讀取照片')); };
    img.src = url;
  });
}

// 估計紙張亮度（分區取最亮值再平滑），把陰影拉平後算出「墨水程度」0–255
function inkMap(img) {
  const s = Math.min(1, 1400 / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * s), h = Math.round(img.naturalHeight * s);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0, w, h);
  const id = ctx.getImageData(0, 0, w, h);
  const d = id.data;
  const lum = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) lum[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
  const B = Math.max(16, Math.round(Math.max(w, h) / 24));
  const gw = Math.ceil(w / B), gh = Math.ceil(h / B);
  const grid = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      // 取區塊內第 90 百分位的亮度當作紙張亮度（不被筆跡影響）
      const vals = [];
      for (let y = gy * B; y < Math.min(h, (gy + 1) * B); y += 2) for (let x = gx * B; x < Math.min(w, (gx + 1) * B); x += 2) vals.push(lum[y * w + x]);
      vals.sort((a, b) => a - b);
      grid[gy * gw + gx] = Math.max(40, vals[Math.floor(vals.length * 0.9)] || 255);
    }
  }
  const ink = new Uint8ClampedArray(w * h);
  for (let y = 0; y < h; y++) {
    const fy = Math.min(gh - 1, Math.max(0, y / B - 0.5));
    const y0 = Math.floor(fy), y1 = Math.min(gh - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(gw - 1, Math.max(0, x / B - 0.5));
      const x0 = Math.floor(fx), x1 = Math.min(gw - 1, x0 + 1), tx = fx - x0;
      const bg = (grid[y0 * gw + x0] * (1 - tx) + grid[y0 * gw + x1] * tx) * (1 - ty) +
        (grid[y1 * gw + x0] * (1 - tx) + grid[y1 * gw + x1] * tx) * ty;
      ink[y * w + x] = 255 - Math.min(255, (lum[y * w + x] / bg) * 255);
    }
  }
  return { w, h, d, ink };
}

// Otsu 法自動決定門檻
function otsu(ink) {
  const hist = new Uint32Array(256);
  for (const v of ink) hist[v]++;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, t = 40;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = ink.length - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best) { best = between; t = i; }
  }
  return Math.max(25, Math.min(120, t));
}

function cutout(m, t) {
  const c = document.createElement('canvas');
  c.width = m.w; c.height = m.h;
  const ctx = c.getContext('2d');
  const out = ctx.createImageData(m.w, m.h);
  const o = out.data;
  const soft = Math.max(8, t * 0.5);
  for (let i = 0; i < m.w * m.h; i++) {
    const a = Math.max(0, Math.min(1, (m.ink[i] - t) / soft + 0.5));
    if (!a) continue;
    // 保留筆跡顏色（藍筆仍是藍色），稍微加深
    o[i * 4] = m.d[i * 4] * 0.6;
    o[i * 4 + 1] = m.d[i * 4 + 1] * 0.6;
    o[i * 4 + 2] = m.d[i * 4 + 2] * 0.75;
    o[i * 4 + 3] = a * 255;
  }
  ctx.putImageData(out, 0, 0);
  return c;
}

function photoSig() {
  return new Promise((resolve) => {
    const inp = $('#sigInput');
    inp.value = '';
    inp.onchange = async () => {
      const f = inp.files?.[0];
      inp.value = '';
      if (!f) { resolve(null); return; }
      let m;
      try { m = inkMap(await loadImg(f)); } catch (e) { toast(e.message); resolve(null); return; }
      const auto = otsu(m.ink);
      let data = '';
      const back = modal(`
        <h3>確認去背結果</h3>
        <div class="sig-preview"><img alt="簽名預覽"></div>
        <div class="size-row"><span>去背強度</span><input type="range" min="-40" max="40" value="0" data-k></div>
        <p class="hint">背景沒去乾淨就往右拉，筆跡太淡就往左拉。白紙配黑筆或藍筆效果最好。</p>
        ${saveBox()}
        <div class="modal-actions">
          <button class="btn ghost" data-a="cancel">取消</button>
          <button class="btn primary" data-a="ok">使用</button>
        </div>`, 'wide');
      const img = $('.sig-preview img', back);
      const k = $('[data-k]', back);
      const render = () => {
        data = trimToDataUrl(cutout(m, Math.max(10, Math.min(200, auto + Number(k.value)))));
        img.src = data || 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
      };
      render();
      k.addEventListener('change', render);
      back.addEventListener('click', async (e) => {
        const a = e.target.closest('[data-a]')?.dataset.a;
        if (a === 'cancel') { back.remove(); resolve(null); }
        if (a === 'ok') {
          if (!data) { toast('找不到筆跡，請調整去背強度或重拍'); return; }
          const save = $('[data-save]', back).checked;
          back.remove();
          if (save) await addSig(data);
          resolve(data);
        }
      });
    };
    inp.click();
  });
}

// ---------- 選擇簽名 ----------
// 回傳：data URL（使用這個簽名）｜''（不簽名）｜null（取消）
export function chooseSignature() {
  return new Promise((resolve) => {
    const back = modal(`
      <h3>監造單位簽名</h3>
      <p>我的簽名（最多 ${MAX_SIGS} 個，存第 ${MAX_SIGS + 1} 個時會自動刪掉最舊的）</p>
      <div class="sig-list"></div>
      <div class="sig-tools">
        <button class="tool" data-a="draw">✍ 手寫簽名</button>
        <button class="tool" data-a="photo">📷 拍紙本簽名</button>
      </div>
      <div class="modal-actions">
        <button class="btn ghost" data-a="none">不簽名</button>
        <button class="btn ghost" data-a="cancel">取消</button>
      </div>`, 'wide');
    const listEl = $('.sig-list', back);
    let list = [];
    const render = async () => {
      list = await listSigs();
      listEl.innerHTML = list.length
        ? list.map((s) => `<div class="sig-item"><button data-use="${esc(s.id)}"><img src="${s.data}" alt="簽名"></button><button class="del" data-del="${esc(s.id)}" aria-label="刪除">✕</button></div>`).join('')
        : '<p class="muted">尚未存簽名，請用下方的手寫或拍紙本簽名新增。</p>';
    };
    render();
    syncSigs().then((ok) => { if (ok && back.isConnected) render(); });
    const done = (v) => { back.remove(); resolve(v); };
    back.addEventListener('click', async (e) => {
      const use = e.target.closest('[data-use]');
      if (use) { done(list.find((s) => s.id === use.dataset.use)?.data ?? null); return; }
      const del = e.target.closest('[data-del]');
      if (del) {
        const rec = list.find((s) => s.id === del.dataset.del);
        if (!rec || !(await dialog({ title: '刪除這個簽名？', okText: '刪除', danger: true }))) return;
        try { await deleteSig(rec); render(); } catch (err) { toast(err.message); }
        return;
      }
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'none') done('');
      if (a === 'cancel' || e.target === back) done(null);
      if (a === 'draw' || a === 'photo') {
        back.hidden = true;
        const v = await (a === 'draw' ? drawPad() : photoSig());
        if (v) done(v);
        else back.hidden = false;
      }
    });
  });
}
