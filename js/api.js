import { API_URL } from './config.js';
import { store } from './util.js';

// 測試用：localStorage 的 wb:mock = true 時改用手機內的模擬雲端
export const mockOn = () => store.get('mock', false) === true;
export const cloudOn = () => !!API_URL || mockOn();
export const session = () => store.get('session', null);
export const setSession = (s) => (s ? store.set('session', s) : store.del('session'));
export const isNetErr = (e) => !!e?.net;

export async function api(action, payload = {}, timeoutMs = 120000) {
  const body = { action, token: session()?.token, ...payload };
  if (mockOn()) {
    const { handle } = await import('./mock.js');
    await new Promise((r) => setTimeout(r, 120));
    if (!navigator.onLine) throw Object.assign(new Error('無法連線到雲端'), { net: true });
    return check(handle(JSON.parse(JSON.stringify(body))));
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let res;
  try {
    // text/plain 可避免跨網域預檢，Apps Script 才收得到
    res = await fetch(API_URL, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      signal: ctl.signal,
    });
  } catch {
    throw Object.assign(new Error('無法連線到雲端'), { net: true });
  } finally {
    clearTimeout(timer);
  }
  let j;
  try { j = await res.json(); } catch { throw new Error(`雲端回應格式錯誤（HTTP ${res.status}），請確認部署設定`); }
  return check(j);
}

function check(j) {
  if (!j.ok) {
    if (j.code === 'AUTH') setSession(null);
    throw Object.assign(new Error(j.error || '雲端發生錯誤'), { code: j.code });
  }
  return j;
}
