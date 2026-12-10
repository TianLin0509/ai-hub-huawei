'use strict';
// 「同时关注 AI HUB」勾选框（2026-12-08；2026-12-10 包3#5 改为默认不勾并旁注账号说明）：一键反馈窗口和用户调研窗口共用。
// - 默认不勾选；用户主动勾上才记在本机，取消勾选也记住。
// - 提交成功后才调关注（主进程先查、没关注才关注）；失败不弹任何提示，只在主进程写日志。关注成功后勾选框收起。
const OPT_IN_KEY = 'hub:followAiHub:optIn';     // '1' = 用户主动勾选过
const OPT_OUT_KEY = 'hub:followAiHub:optOut';   // 兼容旧键：'1' = 用户取消过勾选
const DONE_KEY = 'hub:followAiHub:followed';    // '1' = 已确认关注过
const LABEL = '同时关注 AI HUB 项目';
const HINT = '会用你的内源账号关注';
const TIP = '勾选后，提交成功时会用你的内源账号关注 AI HUB 项目，方便收到版本与活动动态；可随时在项目页取消';
const CSS = `.hub-follow-box { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--fg-default); cursor: pointer; white-space: nowrap; }
.hub-follow-box[hidden] { display: none; }
.hub-follow-box input { margin: 0; accent-color: var(--brand); }
.hub-follow-box .hub-follow-hint { font-size: 11px; color: var(--fg-muted); }
.hub-follow-box .hub-follow-info { font-size: 11px; color: var(--fg-muted); cursor: help; }`;

function storage() { try { return window.localStorage; } catch { return null; } }
function get(key) { try { return storage()?.getItem(key) || ''; } catch { return ''; } }
function set(key, value) { try { if (value == null) storage()?.removeItem(key); else storage()?.setItem(key, value); } catch { /* 存不下只管本次 */ } }
let ipcOverride = null; // 单测注入
function ipc() { if (ipcOverride) return ipcOverride; try { return require('electron').ipcRenderer || null; } catch { return null; } }

function boxHtml() {
  return `<label class="hub-follow-box" data-hub-follow hidden title="${TIP}"><input type="checkbox" data-hub-follow-input><span>${LABEL}</span><span class="hub-follow-hint">${HINT}</span><span class="hub-follow-info" title="${TIP}" aria-label="${TIP}">ⓘ</span></label>`;
}

function injectStyle(doc = document) {
  if (doc.getElementById('hub-follow-box-style')) return;
  const s = doc.createElement('style');
  s.id = 'hub-follow-box-style';
  s.textContent = CSS;
  doc.head.appendChild(s);
}

const boxOf = root => root && root.querySelector('[data-hub-follow]');
const inputOf = root => root && root.querySelector('[data-hub-follow-input]');

// 挂上勾选框的事件（每个窗口只调一次）。
function mount(root) {
  injectStyle(root.ownerDocument || document);
  const input = inputOf(root);
  if (!input || input.dataset.bound) return;
  input.dataset.bound = '1';
  input.addEventListener('change', () => {
    set(OPT_IN_KEY, input.checked ? '1' : null);
    set(OPT_OUT_KEY, input.checked ? null : '1');
  });
}

// 打开窗口时调：默认不勾选（只认用户主动勾过的记录），再问主进程。
async function refresh(root) {
  const box = boxOf(root), input = inputOf(root);
  if (!box || !input) return;
  input.checked = get(OPT_IN_KEY) === '1';
  box.hidden = true;
  if (get(DONE_KEY) === '1') return;
  const r = ipc();
  if (!r) return;
  let st = null;
  try { st = await r.invoke('hub-follow:state'); } catch { st = null; }
  if (!st || !st.enabled) { box.hidden = true; return; }
  if (st.followed === true) { set(DONE_KEY, '1'); box.hidden = true; return; }
  box.hidden = false;
}

function hide(root) { const box = boxOf(root); if (box) box.hidden = true; }

function wanted(root) {
  const box = boxOf(root), input = inputOf(root);
  return !!(box && input && !box.hidden && input.checked);
}

// 提交成功后调；不等结果、不弹窗。返回 promise 只给测试用。
function afterSubmit(root, via) {
  if (!wanted(root)) return Promise.resolve({ skipped: true });
  const r = ipc();
  if (!r) return Promise.resolve({ skipped: true });
  return r.invoke('hub-follow:follow', { via }).then(res => {
    if (res && res.followed) { set(DONE_KEY, '1'); const box = boxOf(root); if (box) box.hidden = true; }
    return res;
  }).catch(() => ({ ok: false }));
}

module.exports = { boxHtml, mount, refresh, hide, wanted, afterSubmit, OPT_IN_KEY, OPT_OUT_KEY, DONE_KEY, LABEL, HINT, TIP, _setIpc: v => { ipcOverride = v || null; } };
