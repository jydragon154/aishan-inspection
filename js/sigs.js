// 我的簽名：每人最多 5 個，存在手機並同步到雲端（換手機自動帶入）。
// 存第 6 個時自動刪掉最舊的（手機與雲端規則相同）。
import { db } from './db.js';
import { api, cloudOn, session, isNetErr } from './api.js';
import { uid } from './util.js';

export const MAX_SIGS = 5;
const owner = () => session()?.email || '';
const online = () => navigator.onLine;

export async function listSigs() {
  const me = owner();
  return (await db.getAll('sigs')).filter((s) => s.owner === me).sort((a, b) => b.created - a.created);
}

// data：PNG 的 data URL
export async function addSig(data) {
  const rec = { id: uid(), owner: owner(), data, created: Date.now(), synced: false };
  await db.put('sigs', rec);
  const list = await listSigs();
  for (const old of list.slice(MAX_SIGS)) await db.del('sigs', old.id); // 雲端會自己刪最舊的
  syncSigs().catch(() => {});
  return rec;
}

export async function deleteSig(rec) {
  if (rec.synced && cloudOn()) {
    if (!online()) throw new Error('刪除雲端的簽名需要網路');
    await api('sigDelete', { id: rec.id });
  }
  await db.del('sigs', rec.id);
}

let running = null;
// 先上傳手機新增的簽名，再以雲端清單為準
export function syncSigs() {
  if (!cloudOn() || !session() || !online()) return Promise.resolve(false);
  if (!running) {
    running = (async () => {
      try {
        const local = await listSigs();
        for (const s of local.filter((x) => !x.synced).reverse()) {
          await api('sigSave', { id: s.id, created: s.created, data: s.data.split(',')[1] });
          s.synced = true;
          await db.put('sigs', s);
        }
        const { sigs } = await api('sigList');
        const ids = new Set(sigs.map((s) => s.id));
        for (const s of await listSigs()) if (s.synced && !ids.has(s.id)) await db.del('sigs', s.id);
        for (const s of sigs) {
          await db.put('sigs', { id: s.id, owner: owner(), data: 'data:image/png;base64,' + s.data, created: s.created, synced: true });
        }
        return true;
      } catch (e) {
        if (!isNetErr(e)) console.warn('簽名同步失敗', e.message);
        return false;
      } finally {
        running = null;
      }
    })();
  }
  return running;
}
