export const $ = (s, el = document) => el.querySelector(s);

// 設定值名稱開頭：與同網域的工程小白板（wb:）分開，避免互相覆蓋
const PREFIX = 'ai:';

export const store = {
  get(k, d) {
    try { const v = localStorage.getItem(PREFIX + k); return v == null ? d : JSON.parse(v); } catch { return d; }
  },
  set(k, v) { localStorage.setItem(PREFIX + k, JSON.stringify(v)); },
  del(k) { localStorage.removeItem(PREFIX + k); },
};

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad2 = (n) => String(n).padStart(2, '0');
export const isoDate = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
// 與後端 safeName_ 相同規則
export const safeName = (s) => String(s || '').trim().replace(/[\\/:*?"<>|\r\n\t]/g, '_').slice(0, 60) || '未命名地點';
export const mb = (n) => (n / 1048576).toFixed(n > 1048576 * 100 ? 0 : 1) + ' MB';

// ---------- 照片在手機內的儲存格式 ----------
// iPhone Safari 存在 IndexedDB 的 Blob 會無故遺失（"The object can not be found here"），
// 所以改存成 ArrayBuffer（資料直接存在資料庫內），讀出時再包回 Blob。
export function readBuffer(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error || new Error('讀取失敗'));
    r.readAsArrayBuffer(blob);
  });
}
export async function toStored(blob) {
  if (!blob || !(blob instanceof Blob)) return blob || null;
  return { buf: await readBuffer(blob), type: blob.type || 'image/jpeg' };
}
export function asBlob(x) {
  if (!x) return null;
  if (x instanceof Blob) return x; // 舊格式
  if (x.buf) return new Blob([x.buf], { type: x.type || 'image/jpeg' });
  return null;
}

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

export function base64ToBlob(b64, type = 'image/jpeg') {
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type });
}

let toastTimer;
export function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2800);
}

// 對話框：有 input 時回傳字串（取消為 null），否則回傳 true/false
export function dialog({ title, message = '', input = false, value = '', placeholder = '', okText = '確定', cancelText = '取消', danger = false }) {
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

// 從清單挑一項，回傳選到的字串或 null
export function choose(title, options, hint = '') {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'modal-back';
    back.innerHTML = `<div class="modal" role="dialog" aria-modal="true">
      <h3>${esc(title)}</h3>
      ${hint ? `<p>${esc(hint)}</p>` : ''}
      <div class="choices">${options.map((o, i) => `<button class="choice" data-i="${i}">${esc(o)}</button>`).join('')}</div>
      <div class="modal-actions"><button class="btn ghost" data-a="cancel">取消</button></div></div>`;
    document.body.appendChild(back);
    back.addEventListener('click', (e) => {
      const c = e.target.closest('[data-i]');
      if (c) { back.remove(); resolve(options[Number(c.dataset.i)]); return; }
      if (e.target.closest('[data-a]') || e.target === back) { back.remove(); resolve(null); }
    });
  });
}
