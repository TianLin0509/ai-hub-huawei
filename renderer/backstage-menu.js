'use strict';

// 点了交给 onTerminal(to)。老接口 canForcePty / onForcePty（设计修订 6 K6）仍兼容：没给 terminalItems 时用它们。
function createBackstageMenu({ document: doc, isSplit, onSingle, onSplit, onError, canForcePty = () => false, onForcePty = () => {},
  terminalItems = null, onTerminal = null }) {
  const root = doc.getElementById('backstage-control');
  const button = doc.getElementById('btn-backstage');
  const trigger = doc.getElementById('btn-backstage-menu');
  const menu = doc.getElementById('backstage-menu');
  const forceItem = menu.querySelector('[data-backstage-action="force-pty"]');
  const altItem = menu.querySelector('[data-backstage-action="terminal-alt"]');
  const items = [...menu.querySelectorAll('[data-backstage-layout]')];
  let busy = false;
  function currentTerminalItems(visible) {
    if (!visible) return [];
    if (typeof terminalItems === 'function') return terminalItems() || [];
    return canForcePty() ? [{ to: 'force', label: '', desc: '' }] : [];
  }
  function paintItem(node, item) {
    if (!node) return;
    node.hidden = !item;
    if (!item) return;
    node.dataset.to = item.to;
    const strong = node.querySelector?.('strong'), small = node.querySelector?.('small');
    // 标题里可能跟着 ⓘ：只比较开头的文字节点，免得每次 sync 都重建。
    const first = strong && strong.firstChild;
    const labelNow = first && first.nodeType === 3 ? first.nodeValue : strong?.textContent;
    if (item.label && strong && labelNow !== item.label) strong.textContent = item.label;
    if (item.desc && small && small.textContent !== item.desc) small.textContent = item.desc;
    // 条目旁的 ⓘ：说明放悬停提示（少打扰），没有说明时不显示。
    let info = node.querySelector?.('.backstage-menu-info');
    if (item.info && !info && typeof doc.createElement === 'function') {
      info = doc.createElement('span');
      info.className = 'backstage-menu-info';
      info.setAttribute?.('aria-hidden', 'true');
      info.textContent = 'ⓘ';
      (strong || node).append?.(info);
    }
    if (info) {
      info.hidden = !item.info;
      if (info.title !== (item.info || '')) info.title = item.info || '';
    }
    const tip = item.info ? `${item.label || ''}：${item.info}` : '';
    if (tip) node.title = tip; else node.removeAttribute?.('title');
  }
  function close() { menu.hidden = true; trigger.setAttribute('aria-expanded', 'false'); }
  function sync(visible) {
    root.hidden = !visible;
    const split = isSplit();
    root.dataset.layout = split ? 'split' : 'single';
    if (split) { button.setAttribute('aria-pressed', 'true'); button.title = '收起后台，返回单屏卡片'; }
    items.forEach(item => item.setAttribute('aria-checked', String((item.dataset.backstageLayout === 'split') === split)));
    const terminal = currentTerminalItems(visible);
    paintItem(forceItem, terminal[0] || null);
    paintItem(altItem, terminal[1] || null);
    root.dataset.realTerminal = terminal.length ? '1' : '';
    if (!visible) close();
  }
  function open(focus = false) {
    sync(!root.hidden); menu.hidden = false; trigger.setAttribute('aria-expanded', 'true');
    if (focus) items.find(item => item.getAttribute('aria-checked') === 'true')?.focus();
  }
  trigger.addEventListener('click', () => { if (menu.hidden) open(); else close(); });
  trigger.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); open(true); }
  });
  menu.addEventListener('keydown', event => {
    const index = items.indexOf(doc.activeElement);
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next].focus();
    }
  });
  for (const item of items) item.addEventListener('click', async () => {
    if (busy) return;
    busy = true; close(); trigger.disabled = true;
    try { await (item.dataset.backstageLayout === 'split' ? onSplit() : onSingle()); }
    catch (error) { onError(error); }
    finally { busy = false; trigger.disabled = false; sync(!root.hidden); trigger.focus(); }
  });
  for (const node of [forceItem, altItem]) node?.addEventListener('click', async () => {
    close();
    try {
      if (typeof onTerminal === 'function' && typeof terminalItems === 'function') await onTerminal(node.dataset.to || 'pty');
      else await onForcePty();
    } catch (error) { onError(error); }
    finally { sync(!root.hidden); }
  });
  // HUB-H 的「⋯」在顶部工具栏里（不在输入框条），沿用冒泡阶段的点外部收起。
  doc.addEventListener('click', event => { if ((!root.contains(event.target) && !menu.contains(event.target)) || button.contains(event.target)) close(); });
  doc.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !menu.hidden) { event.preventDefault(); event.stopPropagation(); close(); trigger.focus(); }
    if (event.key === 'Tab') close();
  }, true);
  return { sync };
}
module.exports = { createBackstageMenu };
