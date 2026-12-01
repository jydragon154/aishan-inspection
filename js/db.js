// IndexedDB：專案、照片（含尚未上傳的影像檔）、雲端照片清單快取，都存在手機裡，離線可用。
const DB_NAME = 'aishan-inspection';
const VERSION = 3;
let dbPromise;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, VERSION);
      req.onupgradeneeded = (e) => {
        const d = req.result;
        if (e.oldVersion < 1) {
          d.createObjectStore('projects', { keyPath: 'id' });
          d.createObjectStore('photos', { keyPath: 'id' }).createIndex('projectId', 'projectId');
        }
        if (e.oldVersion < 2) {
          // 全組在雲端的照片（含別人拍的）與縮圖快取
          d.createObjectStore('remote', { keyPath: 'id' }).createIndex('projectId', 'projectId');
        }
        if (e.oldVersion < 3) {
          // 我的簽名（最多 5 個，與雲端同步）
          d.createObjectStore('sigs', { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function run(store, mode, fn) {
  const d = await open();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const r = fn(t.objectStore(store));
    let result;
    if (r) r.onsuccess = () => { result = r.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const db = {
  getAll: (store) => run(store, 'readonly', (s) => s.getAll()),
  get: (store, id) => run(store, 'readonly', (s) => s.get(id)),
  put: (store, value) => run(store, 'readwrite', (s) => s.put(value)),
  del: (store, id) => run(store, 'readwrite', (s) => s.delete(id)),
  byProject: (store, projectId) => run(store, 'readonly', (s) => s.index('projectId').getAll(projectId)),
};
