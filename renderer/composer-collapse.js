'use strict';

// 收起 / 展开输入框。收起只是把控件藏起来，草稿、选择和发送归属都不变。
// 不给 persistKey 时（群聊、助理、写作）状态只属于这个输入框；
// 会话输入框给了 persistKey：收起是用户的全局偏好，存进 storage，切会话、新建会话、重启 Hub 都保持；
// 一处收起或展开，已挂着的其他会话输入框（分屏、另一个 Hub 窗口）跟着变。
// revealOnInput：收起时别处往输入框里写了字（卡片「引用 / 回复」、进度条「继续」、首页带过来的问题），
// 只把这一个输入框临时展开、让人看得见要发什么，全局偏好不变。
const BROADCAST_EVENT = 'hub:composer-collapse';
const SESSION_COMPOSER_KEY = 'hub.sessionComposer.collapsed.v1';

function readPref(storage, key) {
  try { return storage?.getItem(key) === '1'; } catch { return false; }
}
function writePref(storage, key, value) {
  try { if (value) storage?.setItem(key, '1'); else storage?.removeItem(key); } catch { /* 存不了只影响下次启动 */ }
}

function mountComposerCollapse({ document, window = document?.defaultView, host, before, input, onResize = () => {},
  storage = null, persistKey = '', revealOnInput = false }) {
  if (!host || !before || host.querySelector('.composer-collapse')) return;
  const collapse = document.createElement('button');
  collapse.type = 'button';
  collapse.className = 'composer-collapse';
  collapse.title = persistKey ? '收起输入框，腾出阅读空间（切到别的会话也保持收起）' : '收起输入框，腾出阅读空间';
  collapse.setAttribute('aria-label', '收起输入框');
  collapse.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 10 5 5 5-5M5 19h14"/></svg>';
  const expand = document.createElement('button');
  expand.type = 'button';
  expand.className = 'composer-expand';
  expand.textContent = '展开输入框';
  expand.title = '展开输入框';
  expand.setAttribute('aria-expanded', 'false');
  if (host.id === 'mr-input-row' && before.parentNode === host) {
    const actions = document.createElement('div');
    actions.className = 'mr-send-actions';
    host.insertBefore(actions, before);
    actions.append(before);
  }
  before.parentNode.insertBefore(collapse, before);
  host.append(expand);

  function paint(value) {
    host.classList.toggle('composer-is-collapsed', value);
    expand.hidden = !value;
    collapse.setAttribute('aria-expanded', String(!value));
  }
  function setCollapsed(value, { persist = true, focus = true } = {}) {
    const changed = host.classList.contains('composer-is-collapsed') !== value;
    paint(value);
    if (persist && persistKey) {
      writePref(storage, persistKey, value);
      try { window?.dispatchEvent(new window.CustomEvent(BROADCAST_EVENT, { detail: { key: persistKey, value, source: host } })); } catch { /* 其他输入框下次挂载时按偏好画 */ }
    }
    if (focus) {
      if (value) expand.focus({ preventScroll: true });
      else input?.focus({ preventScroll: true });
    }
    if (changed) onResize();
  }

  paint(persistKey ? readPref(storage, persistKey) : host.classList.contains('composer-is-collapsed'));

  const onBroadcast = event => {
    const detail = event?.detail || {};
    if (detail.key !== persistKey || detail.source === host) return;
    setCollapsed(!!detail.value, { persist: false, focus: false });
  };
  // 另一个 Hub 窗口改了偏好（同源 localStorage 的 storage 事件只发给别的窗口）。
  const onStorage = event => {
    if (event?.key !== persistKey) return;
    setCollapsed(event.newValue === '1', { persist: false, focus: false });
  };
  // 收起时输入框不可见、用户敲不进字：这时冒出的 input 事件只能是别处写进来的。
  const onInput = () => {
    if (host.classList.contains('composer-is-collapsed')) setCollapsed(false, { persist: false, focus: false });
  };
  if (persistKey && window?.addEventListener) {
    window.addEventListener(BROADCAST_EVENT, onBroadcast);
    window.addEventListener('storage', onStorage);
  }
  if (revealOnInput) input?.addEventListener('input', onInput);

  collapse.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); setCollapsed(true); });
  expand.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); setCollapsed(false); });
  return {
    expand: () => setCollapsed(false),
    // 只展开这一个输入框，不改全局偏好（别处要你输入时用）。
    reveal: () => { if (host.classList.contains('composer-is-collapsed')) setCollapsed(false, { persist: false, focus: false }); },
    isCollapsed: () => host.classList.contains('composer-is-collapsed'),
    dispose() {
      window?.removeEventListener?.(BROADCAST_EVENT, onBroadcast);
      window?.removeEventListener?.('storage', onStorage);
      input?.removeEventListener?.('input', onInput);
    },
  };
}

module.exports = { mountComposerCollapse, BROADCAST_EVENT, SESSION_COMPOSER_KEY, readPref };
