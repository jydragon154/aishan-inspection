/**
 * 艾山監造查驗 後端（Google Apps Script）
 * 以「工程小白板」為範本修改；請建立新的試算表使用，不要貼到工程小白板的試算表。
 * 使用方式請看專案中的 SETUP.md。
 *
 * 試算表分頁：
 *   使用者：Gmail｜姓名｜邀請碼｜管理者｜啟用
 *   專案：  專案ID｜名稱｜資料夾ID｜封存｜建立者｜建立時間｜已刪除
 *   照片：  見 PHOTO_COLS
 *   簽名：  簽名ID｜Gmail｜檔案ID｜建立時間（每人最多 5 個）
 * 指令碼屬性：SHEET_ID、ROOT_FOLDER_ID、THUMB_FOLDER_ID、SIG_FOLDER_ID、VISION_API_KEY、MAPS_API_KEY、s:<登入憑證>
 */

const PROPS = PropertiesService.getScriptProperties();
const SHEETS = { users: '使用者', projects: '專案', photos: '照片', sigs: '簽名' };
const PHOTO_COLS = ['clientId', '專案ID', '流水號', '查驗位置', '日期', '模式', '查驗項目', '查驗結果', '監造單位', '簽名人', '拍攝者',
  '檔名', '檔案ID', '原圖檔名', '原圖ID', '縮圖ID', '建立時間', '狀態', '拍攝時間'];
const SIG_COLS = ['簽名ID', 'Gmail', '檔案ID', '建立時間'];
const MAX_SIGS = 5;
const C = {};
PHOTO_COLS.forEach(function (h, i) { C[h] = i; });
const FILE_COL = { main: '檔案ID', original: '原圖ID', thumb: '縮圖ID' };
const MODE_LABEL = { board: '白板', time: '僅時間', none: '不加註' };
const TIME_FORMAT = 'yyyy/MM/dd HH:mm';

// 試算表存中文（白板／僅時間／不加註），也相容舊資料的英文代碼
function modeKey_(v) {
  v = String(v || '');
  for (const k in MODE_LABEL) if (v === k || v === MODE_LABEL[k]) return k;
  return v;
}

// 拍攝時間存成日期格式，也相容舊資料的毫秒數字
function timeMs_(v) {
  if (v instanceof Date) return v.getTime();
  return Number(v) || 0;
}

// ---------- 試算表選單與初始化 ----------
function onOpen() {
  SpreadsheetApp.getUi().createMenu('監造查驗')
    .addItem('初始化（第一次使用）', 'setup')
    .addItem('替新同事產生邀請碼', 'generateCodes')
    .addItem('整理舊資料格式（時間、模式改為好讀）', 'tidyOldRows')
    .addToUi();
}

// 把舊版存的毫秒數字與英文模式，轉成日期與中文
function tidyOldRows() {
  const s = sheet_(SHEETS.photos);
  const n = s.getLastRow();
  if (n < 2) return;
  const range = s.getRange(2, 1, n - 1, PHOTO_COLS.length);
  const v = range.getValues();
  let count = 0;
  v.forEach(function (r) {
    const t = r[C['拍攝時間']];
    if (t !== '' && !(t instanceof Date)) { r[C['拍攝時間']] = new Date(timeMs_(t)); count++; }
    const label = MODE_LABEL[modeKey_(r[C['模式']])];
    if (label && r[C['模式']] !== label) { r[C['模式']] = label; count++; }
  });
  range.setValues(v);
  s.getRange(2, C['拍攝時間'] + 1, n - 1, 1).setNumberFormat(TIME_FORMAT);
  s.getRange(2, C['建立時間'] + 1, n - 1, 1).setNumberFormat(TIME_FORMAT);
  try { SpreadsheetApp.getUi().alert('已整理 ' + count + ' 個欄位。'); } catch (e) { /* 從編輯器執行時沒有 UI */ }
}

function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  PROPS.setProperty('SHEET_ID', ss.getId());
  const users = ensureSheet_(ss, SHEETS.users, ['Gmail', '姓名', '邀請碼', '管理者', '啟用']);
  ensureSheet_(ss, SHEETS.projects, ['專案ID', '名稱', '資料夾ID', '封存', '建立者', '建立時間', '已刪除']);
  ensureSheet_(ss, SHEETS.photos, PHOTO_COLS);
  ensureSheet_(ss, SHEETS.sigs, SIG_COLS);
  users.getRange('D2:E100').insertCheckboxes();
  if (!PROPS.getProperty('ROOT_FOLDER_ID')) {
    PROPS.setProperty('ROOT_FOLDER_ID', DriveApp.createFolder('監造查驗照片').getId());
  }
  const root = DriveApp.getFolderById(PROPS.getProperty('ROOT_FOLDER_ID'));
  if (!PROPS.getProperty('THUMB_FOLDER_ID')) {
    PROPS.setProperty('THUMB_FOLDER_ID', root.createFolder('_縮圖（App 使用，請勿刪除）').getId());
  }
  sigFolder_();
  ['VISION_API_KEY', 'MAPS_API_KEY'].forEach(function (k) {
    if (PROPS.getProperty(k) == null) PROPS.setProperty(k, '');
  });
  const ss2 = SpreadsheetApp.getActiveSpreadsheet();
  const sheet1 = ss2.getSheetByName('工作表1') || ss2.getSheetByName('Sheet1');
  if (sheet1 && sheet1.getLastRow() === 0 && ss2.getSheets().length > 1) ss2.deleteSheet(sheet1);
  Logger.log('初始化完成。照片資料夾：' + root.getUrl());
}

function ensureSheet_(ss, name, headers) {
  let s = ss.getSheetByName(name);
  if (!s) s = ss.insertSheet(name);
  if (s.getLastRow() === 0) {
    s.appendRow(headers);
    s.setFrozenRows(1);
    s.getRange(1, 1, 1, headers.length).setFontWeight('bold');
  }
  return s;
}

function generateCodes() {
  const s = sheet_(SHEETS.users);
  const n = s.getLastRow();
  if (n < 2) return;
  const range = s.getRange(2, 1, n - 1, 3);
  const v = range.getValues();
  let count = 0;
  v.forEach(function (row) {
    if (String(row[0]).trim() && !String(row[2]).trim()) { row[2] = randomCode_(); count++; }
  });
  range.setValues(v);
  try { SpreadsheetApp.getUi().alert('已產生 ' + count + ' 組邀請碼。記得勾選「啟用」。'); } catch (e) { /* 從編輯器執行時沒有 UI */ }
}

function randomCode_() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 8; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return s;
}

// ---------- 網頁 API ----------
function doGet() {
  return json_({ ok: true, service: '艾山監造查驗' });
}

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: '請求格式錯誤' }); }
  try {
    if (req.action === 'login') return json_(Object.assign({ ok: true }, login_(req)));
    const me = auth_(req.token);
    const fn = ACTIONS[req.action];
    if (!fn) fail_('未知的操作：' + req.action);
    return json_(Object.assign({ ok: true }, fn(req, me)));
  } catch (err) {
    return json_({ ok: false, error: err.message, code: err.code || '' });
  }
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function fail_(msg, code) {
  const e = new Error(msg);
  e.code = code || '';
  throw e;
}

let ss_;
function sheet_(name) {
  if (!ss_) ss_ = SpreadsheetApp.openById(PROPS.getProperty('SHEET_ID'));
  return ss_.getSheetByName(name);
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const r = fn();
    SpreadsheetApp.flush();
    return r;
  } finally {
    lock.releaseLock();
  }
}

function safeName_(s) {
  return String(s || '').trim().replace(/[\\/:*?"<>|\r\n\t]/g, '_').slice(0, 60) || '未命名地點';
}

function cleanName_(s) {
  const n = String(s || '').trim().slice(0, 60);
  if (!n) fail_('名稱不可空白');
  return n;
}

// ---------- 使用者與登入 ----------
function users_() {
  const v = sheet_(SHEETS.users).getDataRange().getValues();
  const out = {};
  for (let i = 1; i < v.length; i++) {
    const email = String(v[i][0]).trim().toLowerCase();
    if (!email) continue;
    out[email] = {
      email: email,
      name: String(v[i][1] || '').trim() || email,
      code: String(v[i][2] || '').trim().toUpperCase(),
      admin: v[i][3] === true,
      active: v[i][4] === true,
    };
  }
  return out;
}

function login_(req) {
  const email = String(req.email || '').trim().toLowerCase();
  const code = String(req.code || '').trim().toUpperCase();
  const u = users_()[email];
  if (!u || !u.active || !u.code || u.code !== code) fail_('Gmail 或邀請碼不正確，或帳號尚未啟用');
  const token = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  PROPS.setProperty('s:' + token, email);
  return { token: token, me: { email: u.email, name: u.name, admin: u.admin } };
}

function auth_(token) {
  const email = token ? PROPS.getProperty('s:' + token) : null;
  if (!email) fail_('請重新登入', 'AUTH');
  const u = users_()[email];
  if (!u || !u.active) fail_('帳號已停用，請聯絡管理者', 'AUTH');
  return u;
}

// ---------- 專案 ----------
function projectRows_() {
  const v = sheet_(SHEETS.projects).getDataRange().getValues();
  const out = [];
  for (let i = 1; i < v.length; i++) {
    const r = v[i];
    if (!r[0]) continue;
    out.push({
      row: i + 1, id: String(r[0]), name: String(r[1]), folderId: String(r[2]), archived: r[3] === true,
      created: r[5] instanceof Date ? r[5].getTime() : 0, deleted: r[6] === true,
    });
  }
  return out;
}

function getProject_(id) {
  const p = projectRows_().filter(function (x) { return x.id === id && !x.deleted; })[0];
  if (!p) fail_('專案不存在或已刪除');
  return p;
}

const ACTIONS = {};

ACTIONS.projects = function (req, me) {
  const v = sheet_(SHEETS.photos).getDataRange().getValues();
  const stats = {};
  for (let i = 1; i < v.length; i++) {
    const r = v[i];
    if (r[C['狀態']] !== 'ok') continue;
    const pid = r[C['專案ID']];
    if (!stats[pid]) stats[pid] = { count: 0, last: 0 };
    stats[pid].count++;
    stats[pid].last = Math.max(stats[pid].last, timeMs_(r[C['拍攝時間']]));
  }
  return {
    me: { email: me.email, name: me.name, admin: me.admin },
    projects: projectRows_().filter(function (p) { return !p.deleted; }).map(function (p) {
      const s = stats[p.id] || { count: 0, last: 0 };
      return { id: p.id, name: p.name, archived: p.archived, created: p.created, count: s.count, last: s.last };
    }),
  };
};

ACTIONS.createProject = function (req, me) {
  return withLock_(function () {
    const name = cleanName_(req.name);
    const rows = projectRows_();
    if (rows.some(function (p) { return p.id === req.id && !p.deleted; })) return {};
    if (rows.some(function (p) { return !p.deleted && p.name === name; })) fail_('已有同名專案：' + name);
    const folder = DriveApp.getFolderById(PROPS.getProperty('ROOT_FOLDER_ID')).createFolder(name);
    sheet_(SHEETS.projects).appendRow([String(req.id), name, folder.getId(), false, me.email, new Date(), false]);
    return {};
  });
};

ACTIONS.renameProject = function (req) {
  return withLock_(function () {
    const name = cleanName_(req.name);
    const p = getProject_(req.id);
    if (projectRows_().some(function (x) { return !x.deleted && x.name === name && x.id !== p.id; })) fail_('已有同名專案：' + name);
    sheet_(SHEETS.projects).getRange(p.row, 2).setValue(name);
    DriveApp.getFolderById(p.folderId).setName(name);
    return {};
  });
};

ACTIONS.archiveProject = function (req) {
  const p = getProject_(req.id);
  sheet_(SHEETS.projects).getRange(p.row, 4).setValue(!!req.archived);
  return {};
};

ACTIONS.deleteProject = function (req, me) {
  if (!me.admin) fail_('只有管理者可以刪除專案');
  return withLock_(function () {
    const p = getProject_(req.id);
    DriveApp.getFolderById(p.folderId).setTrashed(true);
    sheet_(SHEETS.projects).getRange(p.row, 7).setValue(true);
    const s = sheet_(SHEETS.photos);
    const v = s.getDataRange().getValues();
    for (let i = 1; i < v.length; i++) {
      if (v[i][C['專案ID']] === p.id && v[i][C['狀態']] !== 'deleted') s.getRange(i + 1, C['狀態'] + 1).setValue('deleted');
    }
    return {};
  });
};

// ---------- 照片 ----------
function photoRow_(clientId) {
  const s = sheet_(SHEETS.photos);
  const f = s.getRange('A:A').createTextFinder(String(clientId)).matchEntireCell(true).findNext();
  return f ? f.getRow() : 0;
}

function readPhoto_(row) {
  return sheet_(SHEETS.photos).getRange(row, 1, 1, PHOTO_COLS.length).getValues()[0];
}

function setPhotoCell_(row, col, value) {
  sheet_(SHEETS.photos).getRange(row, C[col] + 1).setValue(value);
}

// 由雲端統一發流水號：同專案、同地點一直累加
ACTIONS.register = function (req, me) {
  return withLock_(function () {
    const p = getProject_(req.projectId);
    const existing = photoRow_(req.clientId);
    if (existing) {
      const r = readPhoto_(existing);
      return { seq: Number(r[C['流水號']]), name: r[C['檔名']], origName: r[C['原圖檔名']] };
    }
    const loc = safeName_(req.location);
    const s = sheet_(SHEETS.photos);
    const v = s.getDataRange().getValues();
    let max = 0;
    for (let i = 1; i < v.length; i++) {
      if (v[i][C['專案ID']] === p.id && safeName_(v[i][C['查驗位置']]) === loc) max = Math.max(max, Number(v[i][C['流水號']]) || 0);
    }
    const seq = max + 1;
    const date = String(req.date).replace(/\D/g, '').slice(0, 8);
    const base = loc + '_' + date + '_' + ('00' + seq).slice(-3);
    const name = base + '.jpg';
    const origName = req.mode === 'none' ? '' : base + '_原圖.jpg';
    const row = new Array(PHOTO_COLS.length).fill('');
    row[C['clientId']] = String(req.clientId);
    row[C['專案ID']] = p.id;
    row[C['流水號']] = seq;
    row[C['查驗位置']] = String(req.location || '');
    row[C['日期']] = "'" + date;
    row[C['模式']] = MODE_LABEL[req.mode] || req.mode;
    row[C['查驗項目']] = String(req.item || '');
    row[C['查驗結果']] = String(req.result || '');
    row[C['監造單位']] = String(req.unit || '');
    row[C['簽名人']] = String(req.signer || '');
    row[C['拍攝者']] = me.email;
    row[C['檔名']] = name;
    row[C['原圖檔名']] = origName;
    row[C['建立時間']] = new Date();
    row[C['狀態']] = 'uploading';
    row[C['拍攝時間']] = new Date(Number(req.shotAt) || Date.now());
    s.appendRow(row);
    const last = s.getLastRow();
    s.getRange(last, C['建立時間'] + 1).setNumberFormat(TIME_FORMAT);
    s.getRange(last, C['拍攝時間'] + 1).setNumberFormat(TIME_FORMAT);
    return { seq: seq, name: name, origName: origName };
  });
};

// 上傳前的共同檢查，回傳照片列、目標檔名與資料夾
function uploadTarget_(req, me) {
  const row = photoRow_(req.clientId);
  if (!row) fail_('找不到照片紀錄');
  const r = readPhoto_(row);
  if (r[C['拍攝者']] !== me.email) fail_('只能上傳自己拍的照片');
  if (r[C['狀態']] === 'deleted') fail_('照片已刪除');
  const col = FILE_COL[req.kind];
  if (!col) fail_('檔案類型錯誤');
  const name = req.kind === 'main' ? r[C['檔名']] : req.kind === 'original' ? r[C['原圖檔名']] : req.clientId + '.jpg';
  const folderId = req.kind === 'thumb' ? PROPS.getProperty('THUMB_FOLDER_ID') : getProject_(r[C['專案ID']]).folderId;
  return { row: row, col: col, existing: r[C[col]], name: String(name), folderId: folderId };
}

// 記錄檔案 ID；三個檔案到齊就標為完成
function recordFile_(row, col, id) {
  setPhotoCell_(row, col, id);
  const r2 = readPhoto_(row);
  const done = r2[C['檔案ID']] && r2[C['縮圖ID']] && (modeKey_(r2[C['模式']]) === 'none' || r2[C['原圖ID']]);
  if (done) setPhotoCell_(row, '狀態', 'ok');
  return { id: id, done: !!done };
}

// 舊方式：整個檔案以 base64 送到這裡再存進 Drive（直接上傳失敗時的備援）
ACTIONS.uploadFile = function (req, me) {
  const t = uploadTarget_(req, me);
  if (t.existing) return { id: t.existing };
  const file = DriveApp.getFolderById(t.folderId).createFile(Utilities.newBlob(Utilities.base64Decode(req.data), 'image/jpeg', t.name));
  return recordFile_(t.row, t.col, file.getId());
};

// 向 Drive 申請「可續傳上傳通道」，手機把檔案分段直接傳到 Drive
function createSession_(t, size, origin) {
  size = Number(size);
  if (!(size > 0)) fail_('檔案大小錯誤');
  const headers = {
    Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
    'X-Upload-Content-Type': 'image/jpeg',
    'X-Upload-Content-Length': String(size),
  };
  // 帶上 App 的網域，Drive 才允許手機瀏覽器直接上傳
  if (/^https?:\/\/[\w.-]+(:\d+)?$/.test(String(origin || ''))) headers.Origin = origin;
  const res = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id', {
    method: 'post',
    contentType: 'application/json; charset=UTF-8',
    headers: headers,
    payload: JSON.stringify({ name: t.name, parents: [t.folderId], mimeType: 'image/jpeg' }),
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) fail_('無法建立上傳通道（' + res.getResponseCode() + '）：' + res.getContentText().slice(0, 200));
  const h = res.getAllHeaders();
  const url = h.Location || h.location;
  if (!url) fail_('無法建立上傳通道');
  return url;
}

ACTIONS.startUpload = function (req, me) {
  const t = uploadTarget_(req, me);
  if (t.existing) return { fileId: t.existing };
  return { url: createSession_(t, req.size, req.origin) };
};

// 一次完成「發流水號 + 申請所有檔案的上傳通道」，減少來回次數
ACTIONS.prepare = function (req, me) {
  const reg = ACTIONS.register(req, me);
  const uploads = {};
  (req.kinds || []).forEach(function (k) {
    try {
      const t = uploadTarget_({ clientId: req.clientId, kind: k.kind }, me);
      if (t.existing) uploads[k.kind] = { fileId: t.existing };
      else if (req.direct) uploads[k.kind] = { url: createSession_(t, k.size, req.origin) };
      else uploads[k.kind] = {};
    } catch (e) {
      uploads[k.kind] = { error: e.message }; // 這個檔案改用舊方式上傳
    }
  });
  return { seq: reg.seq, name: reg.name, origName: reg.origName, uploads: uploads };
};

// 一次登記所有直接上傳完成的檔案
ACTIONS.complete = function (req, me) {
  let out = { done: false };
  Object.keys(req.files || {}).forEach(function (kind) {
    out = ACTIONS.finishUpload({ clientId: req.clientId, kind: kind, fileId: req.files[kind] }, me);
  });
  return out;
};

// 直接上傳完成後登記檔案；手機讀不到檔案 ID 時依檔名在資料夾中尋找
ACTIONS.finishUpload = function (req, me) {
  const t = uploadTarget_(req, me);
  if (t.existing) return { id: t.existing };
  let id = String(req.fileId || '');
  if (!id) {
    const it = DriveApp.getFolderById(t.folderId).getFilesByName(t.name);
    while (it.hasNext()) {
      const f = it.next();
      if (!f.isTrashed()) { id = f.getId(); break; }
    }
  }
  if (!id) fail_('雲端找不到剛上傳的檔案');
  if (DriveApp.getFileById(id).getName() !== t.name) fail_('上傳的檔案名稱不符');
  return recordFile_(t.row, t.col, id);
};

ACTIONS.photos = function (req) {
  const users = users_();
  const v = sheet_(SHEETS.photos).getDataRange().getValues();
  const out = [];
  for (let i = 1; i < v.length; i++) {
    const r = v[i];
    if (r[C['專案ID']] !== req.projectId || r[C['狀態']] !== 'ok') continue;
    const author = r[C['拍攝者']];
    out.push({
      id: String(r[C['clientId']]), seq: Number(r[C['流水號']]), name: r[C['檔名']], origName: r[C['原圖檔名']],
      location: String(r[C['查驗位置']]), mode: modeKey_(r[C['模式']]), item: String(r[C['查驗項目']]),
      result: String(r[C['查驗結果']]), unit: String(r[C['監造單位']]), signer: String(r[C['簽名人']]), author: author, authorName: users[author] ? users[author].name : author,
      shotAt: timeMs_(r[C['拍攝時間']]),
    });
  }
  return { photos: out };
};

ACTIONS.file = function (req) {
  const row = photoRow_(req.clientId);
  if (!row) fail_('找不到照片');
  const r = readPhoto_(row);
  if (r[C['狀態']] === 'deleted') fail_('照片已刪除');
  const id = r[C[FILE_COL[req.kind] || '檔案ID']];
  if (!id) fail_('沒有這個檔案');
  return { data: Utilities.base64Encode(DriveApp.getFileById(id).getBlob().getBytes()) };
};

ACTIONS.deletePhoto = function (req, me) {
  const row = photoRow_(req.clientId);
  if (!row) return {};
  const r = readPhoto_(row);
  if (r[C['拍攝者']] !== me.email && !me.admin) fail_('只能刪除自己拍的照片');
  ['檔案ID', '原圖ID', '縮圖ID'].forEach(function (col) {
    if (r[C[col]]) { try { DriveApp.getFileById(r[C[col]]).setTrashed(true); } catch (e) { /* 已不存在 */ } }
  });
  setPhotoCell_(row, '狀態', 'deleted');
  return {};
};

// ---------- 門牌辨識、附近地名 ----------
ACTIONS.ocr = function (req) {
  const key = PROPS.getProperty('VISION_API_KEY');
  if (!key) fail_('管理者尚未設定門牌辨識（VISION_API_KEY）');
  const res = UrlFetchApp.fetch('https://vision.googleapis.com/v1/images:annotate?key=' + key, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    payload: JSON.stringify({ requests: [{
      image: { content: req.data },
      features: [{ type: 'TEXT_DETECTION' }],
      imageContext: { languageHints: ['zh-Hant'] },
    }] }),
  });
  const j = JSON.parse(res.getContentText());
  if (j.error) fail_('辨識服務錯誤：' + j.error.message);
  const a = j.responses && j.responses[0];
  if (a && a.error) fail_('辨識服務錯誤：' + a.error.message);
  return { text: (a && a.fullTextAnnotation && a.fullTextAnnotation.text) || '' };
};

ACTIONS.nearby = function (req) {
  const key = PROPS.getProperty('MAPS_API_KEY');
  if (!key) fail_('管理者尚未設定地圖服務（MAPS_API_KEY）');
  const lat = Number(req.lat), lng = Number(req.lng);
  const out = { address: '', places: [] };
  const g = JSON.parse(UrlFetchApp.fetch('https://maps.googleapis.com/maps/api/geocode/json?language=zh-TW&latlng=' +
    lat + ',' + lng + '&key=' + key, { muteHttpExceptions: true }).getContentText());
  if (g.results && g.results[0]) out.address = g.results[0].formatted_address.replace(/^\d{3,6}\s*/, '').replace(/^台灣/, '');
  const p = JSON.parse(UrlFetchApp.fetch('https://places.googleapis.com/v1/places:searchNearby', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'places.displayName' },
    payload: JSON.stringify({
      maxResultCount: 10, languageCode: 'zh-TW', rankPreference: 'DISTANCE',
      locationRestriction: { circle: { center: { latitude: lat, longitude: lng }, radius: 200 } },
    }),
  }).getContentText());
  if (p.places) out.places = p.places.map(function (x) { return x.displayName && x.displayName.text; }).filter(String);
  if (!out.address && !out.places.length && (g.error_message || p.error)) {
    fail_('地圖服務錯誤：' + (g.error_message || p.error.message));
  }
  return out;
};

// 用 GPS 查區名（門牌上沒有區名時補上）。回傳縣市與區（鄉鎮市）
ACTIONS.district = function (req) {
  const key = PROPS.getProperty('MAPS_API_KEY');
  if (!key) fail_('管理者尚未設定地圖服務（MAPS_API_KEY）');
  const g = JSON.parse(UrlFetchApp.fetch('https://maps.googleapis.com/maps/api/geocode/json?language=zh-TW&latlng=' +
    Number(req.lat) + ',' + Number(req.lng) + '&key=' + key, { muteHttpExceptions: true }).getContentText());
  if (g.error_message) fail_('地圖服務錯誤：' + g.error_message);
  let city = '', district = '';
  (g.results || []).some(function (res) {
    (res.address_components || []).forEach(function (c) {
      const n = String(c.long_name || '');
      if (!city && /[市縣]$/.test(n) && c.types.indexOf('administrative_area_level_1') >= 0) city = n;
      if (!district && /[區鄉鎮市]$/.test(n) && n !== city &&
        (c.types.indexOf('administrative_area_level_2') >= 0 || c.types.indexOf('administrative_area_level_3') >= 0)) district = n;
    });
    return city && district;
  });
  return { city: city, district: district };
};

// ---------- 我的簽名（每人最多 5 個，存第 6 個時刪掉最舊的） ----------
function sigFolder_() {
  let id = PROPS.getProperty('SIG_FOLDER_ID');
  if (id) { try { DriveApp.getFolderById(id); return id; } catch (e) { /* 被刪掉就重建 */ } }
  id = DriveApp.getFolderById(PROPS.getProperty('ROOT_FOLDER_ID')).createFolder('_簽名（App 使用，請勿刪除）').getId();
  PROPS.setProperty('SIG_FOLDER_ID', id);
  return id;
}

function sigSheet_() {
  let s = sheet_(SHEETS.sigs);
  if (!s) s = ensureSheet_(ss_, SHEETS.sigs, SIG_COLS); // 舊版試算表沒有這個分頁
  return s;
}

function mySigs_(email) {
  const v = sigSheet_().getDataRange().getValues();
  const out = [];
  for (let i = 1; i < v.length; i++) {
    if (String(v[i][1]).toLowerCase() !== email) continue;
    out.push({ row: i + 1, id: String(v[i][0]), fileId: String(v[i][2]), created: v[i][3] instanceof Date ? v[i][3].getTime() : Number(v[i][3]) || 0 });
  }
  return out;
}

ACTIONS.sigList = function (req, me) {
  const list = mySigs_(me.email).sort(function (a, b) { return b.created - a.created; });
  const out = [];
  list.forEach(function (s) {
    try { out.push({ id: s.id, created: s.created, data: Utilities.base64Encode(DriveApp.getFileById(s.fileId).getBlob().getBytes()) }); }
    catch (e) { /* 檔案被刪掉就略過 */ }
  });
  return { sigs: out };
};

ACTIONS.sigSave = function (req, me) {
  return withLock_(function () {
    const id = String(req.id || '');
    if (!id || !req.data) fail_('簽名資料錯誤');
    const mine = mySigs_(me.email);
    if (!mine.some(function (s) { return s.id === id; })) {
      const file = DriveApp.getFolderById(sigFolder_())
        .createFile(Utilities.newBlob(Utilities.base64Decode(req.data), 'image/png', me.email + '_' + id + '.png'));
      const created = new Date(Number(req.created) || Date.now());
      sigSheet_().appendRow([id, me.email, file.getId(), created]);
      sigSheet_().getRange(sigSheet_().getLastRow(), 4).setNumberFormat(TIME_FORMAT);
    }
    // 超過 5 個：刪掉最舊的（由下往上刪列，列號才不會跑掉）
    const all = mySigs_(me.email).sort(function (a, b) { return a.created - b.created; });
    all.slice(0, Math.max(0, all.length - MAX_SIGS))
      .sort(function (a, b) { return b.row - a.row; })
      .forEach(function (s) {
        try { DriveApp.getFileById(s.fileId).setTrashed(true); } catch (e) { /* 已不存在 */ }
        sigSheet_().deleteRow(s.row);
      });
    return {};
  });
};

ACTIONS.sigDelete = function (req, me) {
  return withLock_(function () {
    mySigs_(me.email).filter(function (s) { return s.id === String(req.id); })
      .sort(function (a, b) { return b.row - a.row; })
      .forEach(function (s) {
        try { DriveApp.getFileById(s.fileId).setTrashed(true); } catch (e) { /* 已不存在 */ }
        sigSheet_().deleteRow(s.row);
      });
    return {};
  });
};
