// 模擬雲端（僅供測試）：規則與 apps-script/Code.gs 相同。
// 啟用：在瀏覽器主控台執行 localStorage['ai:mock']='true' 後重新整理。
// 測試帳號：任何 Gmail，邀請碼 TEST1234；Gmail 以 admin 開頭者為管理者。
const KEY = 'ai:mockdb';
const files = new Map(); // 檔案只放記憶體
const uploads = new Map(); // 直接上傳通道
// 模擬故障：localStorage['ai:mockFail'] = 'blocked'（直接上傳被擋）｜'flaky'（每 3 段斷一次）｜'old'（後端未更新）
const failMode = () => localStorage.getItem('ai:mockFail') || '';
let chunkCalls = 0;
export const mockStats = { chunks: 0, failed: 0, legacy: 0, calls: {} };

// 另有 'no308'（像 iPhone：續傳中回 200）、'hang'（直傳沒有回應，直到逾時）
export async function mockPutChunk(url, chunk, start, total, timeoutMs = 25000) {
  await new Promise((r) => setTimeout(r, 30));
  chunkCalls++;
  if (failMode() === 'hang') {
    await new Promise((r) => setTimeout(r, Math.min(timeoutMs, 1500))); // 縮短等待以加快測試
    mockStats.failed++;
    throw Object.assign(new Error('上傳中斷'), { net: true });
  }
  if (!navigator.onLine || failMode() === 'blocked' || (failMode() === 'flaky' && chunkCalls % 3 === 0)) {
    mockStats.failed++;
    throw Object.assign(new Error('上傳中斷'), { net: true });
  }
  if (failMode() === 'busy' && chunkCalls % 3 === 0) { mockStats.failed++; return { status: 503 }; }
  const u = uploads.get(url);
  if (!u) return { status: 404 };
  if (start !== u.received) return { status: 400 };
  u.parts.push(chunk);
  u.received += chunk.size;
  mockStats.chunks++;
  if (u.received < total) return { status: failMode() === 'no308' ? 200 : 308 };
  const blob = new Blob(u.parts, { type: 'image/jpeg' });
  const data = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.readAsDataURL(blob); });
  files.set(u.id + ':' + u.kind, data);
  uploads.delete(url);
  return { status: 200, json: { id: 'mockfile-' + u.id + '-' + u.kind } };
}
const S = JSON.parse(localStorage.getItem(KEY) || '{"projects":[],"photos":[],"sessions":{},"sigs":[]}');
S.sigs ||= [];
const save = () => localStorage.setItem(KEY, JSON.stringify(S));
const fail = (msg, code = '') => ({ ok: false, error: msg, code });
const safe = (s) => String(s || '').trim().replace(/[\\/:*?"<>|\r\n\t]/g, '_').slice(0, 60) || '未命名地點';
const user = (email) => ({ email, name: email.split('@')[0], admin: email.startsWith('admin') });

export function handle(req) {
  mockStats.calls[req.action] = (mockStats.calls[req.action] || 0) + 1;
  try {
    if (req.action === 'login') {
      const email = String(req.email || '').trim().toLowerCase();
      if (!email.includes('@') || String(req.code).trim().toUpperCase() !== 'TEST1234') return fail('Gmail 或邀請碼不正確，或帳號尚未啟用');
      const token = 'mock' + Math.random().toString(36).slice(2);
      S.sessions[token] = email;
      save();
      return { ok: true, token, me: user(email) };
    }
    const email = S.sessions[req.token];
    if (!email) return fail('請重新登入', 'AUTH');
    const me = user(email);
    const r = A[req.action]?.(req, me);
    if (!r) return fail('未知的操作');
    return r.ok === false ? r : { ok: true, ...r };
  } finally {
    save();
  }
}

const proj = (id) => S.projects.find((p) => p.id === id && !p.deleted);
const photo = (id) => S.photos.find((p) => p.id === id);

const A = {
  projects: (req, me) => ({
    me,
    projects: S.projects.filter((p) => !p.deleted).map((p) => {
      const ok = S.photos.filter((x) => x.projectId === p.id && x.status === 'ok');
      return { id: p.id, name: p.name, archived: p.archived, created: p.created, count: ok.length, last: Math.max(0, ...ok.map((x) => x.shotAt)) };
    }),
  }),
  createProject: (req, me) => {
    if (proj(req.id)) return {};
    if (S.projects.some((p) => !p.deleted && p.name === req.name)) return fail('已有同名專案：' + req.name);
    S.projects.push({ id: req.id, name: req.name, archived: false, created: Date.now(), by: me.email, deleted: false });
    return {};
  },
  renameProject: (req) => {
    if (S.projects.some((p) => !p.deleted && p.name === req.name && p.id !== req.id)) return fail('已有同名專案');
    proj(req.id).name = req.name;
    return {};
  },
  archiveProject: (req) => { proj(req.id).archived = !!req.archived; return {}; },
  deleteProject: (req, me) => {
    if (!me.admin) return fail('只有管理者可以刪除專案');
    proj(req.id).deleted = true;
    S.photos.filter((x) => x.projectId === req.id).forEach((x) => { x.status = 'deleted'; });
    return {};
  },
  register: (req, me) => {
    if (!proj(req.projectId)) return fail('專案不存在或已刪除');
    const ex = photo(req.clientId);
    if (ex) return { seq: ex.seq, name: ex.name, origName: ex.origName };
    const loc = safe(req.location);
    const seq = 1 + Math.max(0, ...S.photos.filter((x) => x.projectId === req.projectId && safe(x.location) === loc).map((x) => x.seq));
    const base = `${loc}_${req.date}_${String(seq).padStart(3, '0')}`;
    const rec = { ...req, id: req.clientId, seq, name: base + '.jpg', origName: req.mode === 'none' ? '' : base + '_原圖.jpg', author: me.email, status: 'uploading', files: {} };
    delete rec.action; delete rec.token; delete rec.clientId;
    S.photos.push(rec);
    return { seq, name: rec.name, origName: rec.origName };
  },
  uploadFile: (req, me) => {
    const p = photo(req.clientId);
    if (!p) return fail('找不到照片紀錄');
    if (p.author !== me.email) return fail('只能上傳自己拍的照片');
    mockStats.legacy++;
    files.set(p.id + ':' + req.kind, req.data);
    p.files[req.kind] = true;
    if (p.files.main && p.files.thumb && (p.mode === 'none' || p.files.original)) p.status = 'ok';
    return { done: p.status === 'ok' };
  },
  prepare: (req, me) => {
    if (failMode() === 'old') return null;
    const reg = A.register(req, me);
    if (reg.ok === false) return reg;
    const uploads = {};
    for (const k of req.kinds || []) {
      const r = req.direct ? A.startUpload({ clientId: req.clientId, kind: k.kind, size: k.size }, me) : {};
      uploads[k.kind] = r.fileId ? { fileId: r.fileId } : r.url ? { url: r.url } : {};
    }
    return { ...reg, uploads };
  },
  complete: (req, me) => {
    let out = { done: false };
    for (const kind of Object.keys(req.files || {})) {
      out = A.finishUpload({ clientId: req.clientId, kind }, me);
      if (out.ok === false) return out;
    }
    return out;
  },
  startUpload: (req, me) => {
    if (failMode() === 'old') return null; // 模擬尚未更新的後端
    const p = photo(req.clientId);
    if (!p) return fail('找不到照片紀錄');
    if (p.author !== me.email) return fail('只能上傳自己拍的照片');
    if (p.files[req.kind]) return { fileId: 'mockfile-' + p.id + '-' + req.kind };
    const url = 'mock-upload:' + p.id + ':' + req.kind + ':' + Math.random().toString(36).slice(2);
    uploads.set(url, { id: p.id, kind: req.kind, total: req.size, received: 0, parts: [] });
    return { url };
  },
  finishUpload: (req, me) => {
    const p = photo(req.clientId);
    if (!p) return fail('找不到照片紀錄');
    if (!files.has(p.id + ':' + req.kind)) return fail('雲端找不到剛上傳的檔案');
    p.files[req.kind] = true;
    if (p.files.main && p.files.thumb && (p.mode === 'none' || p.files.original)) p.status = 'ok';
    return { done: p.status === 'ok' };
  },
  photos: (req) => ({
    photos: S.photos.filter((x) => x.projectId === req.projectId && x.status === 'ok').map((x) => ({
      id: x.id, seq: x.seq, name: x.name, origName: x.origName, location: x.location, mode: x.mode, item: x.item,
      result: x.result, unit: x.unit, signer: x.signer, author: x.author, authorName: x.author.split('@')[0], shotAt: x.shotAt,
    })),
  }),
  file: (req) => {
    const d = files.get(req.clientId + ':' + req.kind);
    return d ? { data: d } : fail('檔案不存在（模擬雲端重新整理後檔案會消失）');
  },
  deletePhoto: (req, me) => {
    const p = photo(req.clientId);
    if (!p) return {};
    if (p.author !== me.email && !me.admin) return fail('只能刪除自己拍的照片');
    p.status = 'deleted';
    return {};
  },
  // 模擬門牌：localStorage['ai:mockPlate'] = 'L1'｜'L2'（L2 門牌上沒有區名，會用 GPS 補）
  ocr: () => ({
    text: localStorage.getItem('ai:mockPlate') === 'L2'
      ? '臺中市\n福興路\nTaichung City\nFuxing Rd.\n59\n之8'
      : '臺中市\n景賢二路\nTaichung City\nJingxian 2nd Rd.\n北屯區水景里\n15\nBeitun Dist.\nShuijing Vil.',
  }),
  nearby: () => ({ address: '臺中市北屯區景賢二路15號', places: ['景賢公園', '北屯國小', '景賢路口'] }),
  district: () => ({ city: '臺中市', district: '南區' }),
  // 我的簽名：每人最多 5 個，存第 6 個時刪掉最舊的
  sigList: (req, me) => ({
    sigs: S.sigs.filter((x) => x.owner === me.email).sort((a, b) => b.created - a.created)
      .map((x) => ({ id: x.id, created: x.created, data: x.data })),
  }),
  sigSave: (req, me) => {
    if (!S.sigs.some((x) => x.id === req.id)) S.sigs.push({ id: req.id, owner: me.email, created: Number(req.created) || Date.now(), data: req.data });
    const mine = S.sigs.filter((x) => x.owner === me.email).sort((a, b) => a.created - b.created);
    const drop = new Set(mine.slice(0, Math.max(0, mine.length - 5)).map((x) => x.id));
    S.sigs = S.sigs.filter((x) => !drop.has(x.id));
    return {};
  },
  sigDelete: (req, me) => { S.sigs = S.sigs.filter((x) => !(x.id === req.id && x.owner === me.email)); return {}; },
};
