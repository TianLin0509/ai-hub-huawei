'use strict';
// 侧栏行双击名字就地改名（#1684：成员行）。侧栏每次状态变化都整表重建，输入框若放进行里会被冲掉；
// 所以把输入框浮在名字正上方（挂在 body 上，按名字的位置摆放），回车保存、Esc 取消、点别处也保存。
const { validateName } = require('./name-editor');
const STEAL_GRACE_MS = 1500;

function openSidebarInlineRename({ document, anchor, value = '', save, onError = () => {}, maxLength = 120 }) {
  if (!document || !anchor || typeof save !== 'function') return null;
  document.querySelector?.('.sidebar-inline-rename')?.remove?.();
  const rect = anchor.getBoundingClientRect?.() || { left: 0, top: 0, width: 160, height: 22 };
  const input = document.createElement('input');
  input.type = 'text'; input.className = 'sidebar-inline-rename terminal-title-input'; input.value = value; input.maxLength = maxLength;
  input.setAttribute('aria-label', '重命名成员（回车保存，Esc 取消）');
  Object.assign(input.style, { position: 'fixed', left: `${Math.round(rect.left)}px`, top: `${Math.round(rect.top - 2)}px`,
    width: `${Math.max(120, Math.round(rect.width))}px`, height: `${Math.max(22, Math.round(rect.height + 4))}px`, zIndex: '3000' });
  let done = false, saving = false;
  const close = () => { if (done) return; done = true; input.remove(); };
  const commit = async ({ fromBlur = false } = {}) => {
    if (done || saving) return;
    let next;
    try { next = validateName(input.value, maxLength); }
    catch (error) { if (fromBlur) { close(); return; } onError(error.message); input.focus(); return; }
    if (next === String(value).trim()) { close(); return; }
    saving = true; input.readOnly = true; input.classList?.add('is-saving');
    try { await save(next); close(); }
    catch (error) { onError(`改名没保存：${error?.message || error}，可改后再按回车重试，Esc 放弃`); input.readOnly = false; input.classList?.remove('is-saving'); input.focus(); }
    finally { saving = false; }
  };
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    event.stopPropagation();
    if (event.key === 'Enter') { event.preventDefault(); commit(); }
    else if (event.key === 'Escape') { event.preventDefault(); close(); }
  });
  // 双击的第一下会打开这个会话，打开流程稍后会把焦点交给它的输入框；刚弹出的一小会儿里被抢焦点就拿回来，
  // 不当成「点了别处」。之后的失焦、或在别处按下鼠标，才算改完保存。
  const openedAt = Date.now();
  input.addEventListener('blur', () => {
    if (saving || done) return;
    if (Date.now() - openedAt < STEAL_GRACE_MS && !pointerOutside) { setTimeout(() => { if (!done) input.focus(); }, 0); return; }
    commit({ fromBlur: true });
  });
  let pointerOutside = false;
  const onDocDown = event => { if (done) { document.removeEventListener?.('pointerdown', onDocDown, true); return; } if (event.target !== input) pointerOutside = true; };
  document.addEventListener?.('pointerdown', onDocDown, true);
  for (const type of ['pointerdown', 'click', 'dblclick', 'contextmenu']) input.addEventListener(type, event => event.stopPropagation());
  document.body.appendChild(input);
  input.focus(); input.select?.();
  return { input, commit, close };
}

module.exports = { openSidebarInlineRename };
