'use strict';
// 新建会话「MCP 工具」弹层里的「Hub 小工具」勾选区（2026-12-10 包2 第二版）。
// 勾了的本会话挂 1 个合并进程；没勾的不起进程，会话里可用 hub w3 read 等命令按需调用。
// 这台电脑暂时用不了的项置灰并写原因（例如还没登录 w3），不让用户勾了却挂不上。

function createHubToolsPicker({ document, ipcRenderer, onChange = () => {} }) {
  const state = { items: [], picked: [], loaded: false, busy: false };
  const host = document.createElement('div');
  host.className = 'lc-hub-tools';
  host.id = 'lc-hub-tools';
  host.hidden = true;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function render() {
    host.hidden = !state.items.length;
    if (!state.items.length) { host.innerHTML = ''; return; }
    const rows = state.items.map(item => {
      const on = state.picked.includes(item.key);
      const off = !item.available;
      return `<label class="lc-hub-tools-item${off ? ' off' : ''}" title="${esc(off ? item.reason : item.desc)}">`
        + `<input type="checkbox" data-hub-tool="${esc(item.key)}"${on ? ' checked' : ''}${off && !on ? ' disabled' : ''}>`
        + `<b>${esc(item.name)}</b><small>${esc(off ? item.reason : item.desc)}</small></label>`;
    }).join('');
    host.innerHTML = '<div class="lc-hub-tools-cap">Hub 小工具（默认不加载；勾了的本会话挂 1 个后台进程，没勾的可用 hub w3 read 等命令按需调用）</div>'
      + `<div class="lc-hub-tools-list" role="group" aria-label="Hub 小工具">${rows}</div>`;
  }

  async function refresh() {
    try {
      const result = await ipcRenderer.invoke('hub-tools:catalog');
      if (result && result.ok !== false) {
        state.items = Array.isArray(result.items) ? result.items : [];
        state.picked = Array.isArray(result.picked) ? result.picked : [];
        state.loaded = true;
      }
    } catch { /* 主进程没有这项功能：不显示勾选区，新建时由主进程按记住的勾选处理 */ }
    render();
    onChange();
  }

  host.addEventListener('change', async event => {
    const box = event.target && event.target.closest ? event.target.closest('[data-hub-tool]') : null;
    if (!box) return;
    const key = box.dataset.hubTool;
    const next = box.checked ? [...new Set([...state.picked, key])] : state.picked.filter(k => k !== key);
    state.picked = next;
    onChange();
    try { const saved = await ipcRenderer.invoke('hub-tools:pick', next); if (Array.isArray(saved?.picked)) state.picked = saved.picked; } catch { /* 记不住只影响下次默认 */ }
    render();
    onChange();
  });

  return {
    host,
    refresh,
    // 新建会话时带上本次勾选（只有勾选区真的加载过才带；没加载时主进程按记住的那组处理）。
    createOpts(kind) { return state.loaded && kind !== 'powershell' ? { hubTools: [...state.picked] } : {}; },
    count() { return state.picked.filter(key => state.items.some(item => item.key === key)).length; },
    hasItems() { return state.items.length > 0; },
    _state: state,
  };
}

module.exports = { createHubToolsPicker };
