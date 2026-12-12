'use strict';
// - 每次调用都现取 ipcRenderer.invoke（不缓存绑定），测试用的假 IPC 换掉 invoke 后立即生效；
// - 后端还没有这项服务（Electron 报 No handler registered）时不抛异常，返回 { ok:false, missing:true, error:人话 }，界面据此显示空状态；
// - 每次调用都有超时，超时也落成 { ok:false, error }，界面不会停在「加载中」。
const F = require('./filelib-format');

function createFilelibClient({ ipcRenderer, timeoutMs = 15000, timers = globalThis } = {}) {
  if (!ipcRenderer || typeof ipcRenderer.invoke !== 'function') throw new Error('filelib-client 需要 ipcRenderer');

  async function call(channel, payload) {
    let timer = null;
    try {
      const timeout = new Promise((_, reject) => { timer = timers.setTimeout(() => reject(new Error('timeout')), timeoutMs); });
      const r = await Promise.race([ipcRenderer.invoke(channel, payload), timeout]);
      if (r && typeof r === 'object') {
        if (r.ok === false) return { ...r, error: r.error ? F.reasonText(r.error) : '操作没完成' };
        return { ok: true, ...r };
      }
      return { ok: true, value: r };
    } catch (error) {
      return { ok: false, missing: F.isMissingHandler(error), error: F.reasonText(error) };
    } finally { if (timer) timers.clearTimeout(timer); }
  }

  const clean = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== '' && v !== null));
  // includeFacets:false —— 用不上分面（常用条、翻页时筛选没变）就让后端别算。
  function list({ q, kind, sessionKey, pinnedOnly, page = 1, pageSize = 10, includeFacets } = {}) {
    return call('filelib:list', clean({ q: q ? String(q) : undefined, kind: kind && kind !== 'all' ? kind : undefined, sessionKey, pinnedOnly: pinnedOnly ? true : undefined, page, pageSize, includeFacets: includeFacets === false ? false : undefined }));
  }
  const history = path => call('filelib:history', { path });
  const pin = (path, pinned) => call('filelib:pin', { path, pinned: !!pinned });
  const open = path => call('filelib:open', { path });
  const reveal = path => call('filelib:reveal', { path });
  const addPins = paths => call('filelib:add-pins', { paths: [...new Set((paths || []).filter(p => typeof p === 'string' && p))] });

  let seq = 0;
  const nextRequestId = () => `us-${Date.now().toString(36)}-${(++seq).toString(36)}`;
  const query = ({ q, scope = 'quick', requestId = nextRequestId() } = {}) => call('unisearch:query', { q: String(q || ''), scope, requestId }).then(r => ({ requestId, ...r }));
  const cancel = requestId => (requestId ? call('unisearch:cancel', { requestId }) : Promise.resolve({ ok: true }));

  // 推送：返回取消订阅函数。ipcRenderer 没有 on（单测桩）时静默不订阅。
  function subscribe(channel, fn) {
    if (typeof ipcRenderer.on !== 'function') return () => {};
    const handler = (_event, payload) => { try { fn(payload); } catch (error) { console.warn(`[filelib] ${channel} 处理失败：`, error && error.message); } };
    ipcRenderer.on(channel, handler);
    return () => { try { (ipcRenderer.removeListener || ipcRenderer.off || (() => {})).call(ipcRenderer, channel, handler); } catch { /* 已卸载 */ } };
  }
  const onIndexState = fn => subscribe('filelib:index-state', fn);
  const onGroup = fn => subscribe('unisearch:group', fn);

  return { call, list, history, pin, open, reveal, addPins, query, cancel, nextRequestId, onIndexState, onGroup };
}

module.exports = { createFilelibClient };
