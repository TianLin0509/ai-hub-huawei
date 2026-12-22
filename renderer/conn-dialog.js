'use strict';
// 统一的「连接管理」窗口（12-21 决策 1-B：API / 模型来源 4 套界面合成一套）。
// 在当前页面弹出，挂启动中心同一个连接管理组件（renderer/launch-f1-conn.js，mode 'dialog'）：
// 总览三段——已接的来源（测试、管理、删除）/ 添加来源（地址预填部门网关、整段粘贴、逐来源授权导入）/ 各工具用哪个来源。
// 「管理某个来源」「设置某个工具」由 renderer/company-api-settings.js 在同一窗口里展开成面板（openConnPanel），
// 「‹ 返回连接管理」回到总览，不再另开老弹窗。从启动中心发起的入口仍用启动中心右栏的连接管理。

const DIALOG_ID = 'hub-conn-dialog';
let current = null; // { dialog, view, options }

function ensureStyle(document) {
  if (document.getElementById('hub-conn-dialog-style')) return;
  const style = document.createElement('style');
  style.id = 'hub-conn-dialog-style';
  style.textContent = `
#${DIALOG_ID}{position:fixed;inset:0;margin:auto;height:fit-content;width:min(760px,calc(100vw - 48px));max-height:calc(100vh - 64px);padding:16px 20px;border:1px solid var(--border-mid);border-radius:var(--radius-lg,12px);background:var(--surface-card,var(--surface-canvas));color:var(--fg-default,var(--text-primary));box-shadow:var(--shadow-lg);overflow:hidden auto}
#${DIALOG_ID}:has(.company-api-dialog.api-gw-wide){width:min(1120px,calc(100vw - 48px))}
#${DIALOG_ID}::backdrop{background:rgba(var(--rgb-shadow),.35)}
#${DIALOG_ID} .lc-f1-conn{height:auto}`;
  document.head.append(style);
}

function ensureDialog(document) {
  ensureStyle(document);
  let dialog = document.getElementById(DIALOG_ID);
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.id = DIALOG_ID;
    dialog.setAttribute('aria-label', '连接管理');
    const host = document.createElement('div');
    host.dataset.connDialogHost = '1';
    dialog.append(host);
    document.body.append(dialog);
    // Esc / 点遮罩关闭：都走组件的 close，取消在途验证、丢弃导入授权。
    dialog.addEventListener('cancel', event => { event.preventDefault(); closeConnDialog(); });
    // 点框外才关，且按下也得在框外：在 Key 输入框里拖选、拖出框外松开，或点到窗口内边距，都不算（与老弹窗一致）。
    require('./backdrop-dismiss.js').bindBackdropDismiss(dialog, {
      isBackdrop: event => {
        const box = dialog.getBoundingClientRect();
        return event.target === dialog && (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom);
      },
      onDismiss: () => closeConnDialog(),
    });
  }
  return dialog;
}

// options: { document, ipcRenderer, toast, focus: 'add', onSaved(result) }
// manual：直接停在填地址和 Key 的表单，本机发现的配置只留「导入已有配置」入口。
// useFor：第一次接入（还没有默认 Key）时，把这些工具一起切到新 Key；已经有默认 Key 就不动现有线路。
// focus 'add'（Token 页「添加 API Key」等）：添加成功即关窗、回调 onSaved；否则留在总览并刷新列表。
function openConnDialog(options = {}) {
  const document = options.document || globalThis.document;
  const ipcRenderer = options.ipcRenderer || require('electron').ipcRenderer;
  const toast = typeof options.toast === 'function' ? options.toast : text => document.defaultView?.__hubToast?.(text);
  const dialog = ensureDialog(document);
  if (current?.dialog === dialog && dialog.open) {
    current.options = { ...current.options, ...options, focus: options.focus };
    closePanel(dialog);
    if (options.focus === 'add') current.view.focusAdd?.();
    return current.view;
  }
  const host = dialog.querySelector('[data-conn-dialog-host]');
  const { createConnView } = require('./launch-f1-conn.js');
  const state = { dialog, options, view: null };
  current = state;
  const finish = () => { if (current === state) closeConnDialog(); };
  state.view = createConnView({
    document, ipcRenderer, toast, mode: 'dialog',
    escapeHtml: options.escapeHtml,
    closeOnSave: () => state.options.focus === 'add',
    useFor: () => state.options.useFor || [],
    onBack: finish,
    onSaved: result => {
      // 只有新增成功才自动关窗；在添加入口里顺手删掉一条旧来源只刷新列表，不丢正在填的内容。
      if (state.options.focus === 'add' && !result?.removed) finish();
      try { state.options.onSaved?.(result); } catch { /* 所在页面刷新失败不影响已保存 */ }
    },
  });
  state.view.mount(host);
  if (!dialog.open) { try { dialog.showModal(); } catch { dialog.setAttribute('open', ''); } }
  void Promise.resolve(state.view.open({ focus: options.focus, manual: options.manual === true })).catch(() => {});
  return state.view;
}

// 在同一窗口里展开细项面板（老弹窗的工具接入方式、来源管理）。返回带 open / close 的面板元素，
// 关闭时派发 'close'，回到总览并刷新。
function openConnPanel(options = {}) {
  const document = options.document || globalThis.document;
  if (!(current && current.dialog.open)) openConnDialog({ document, ipcRenderer: options.ipcRenderer });
  const dialog = current.dialog;
  const existing = dialog.querySelector('#company-api-dialog');
  if (existing) return existing;
  const host = dialog.querySelector('[data-conn-dialog-host]');
  const panel = document.createElement('div');
  panel.id = 'company-api-dialog';
  panel.className = 'company-api-dialog is-embedded';
  panel.setAttribute('role', 'region');
  panel.setAttribute('aria-label', '连接管理 · 详细设置');
  let attached = true;
  Object.defineProperty(panel, 'open', { configurable: true, get: () => attached && panel.isConnected });
  panel.close = () => {
    if (!attached) return;
    attached = false;
    panel.remove();
    host.hidden = false;
    panel.dispatchEvent(new (document.defaultView?.Event || Event)('close'));
    try { if (current?.view?.isOpen) current.view.refresh(); } catch { /* 刷新失败不影响返回 */ }
  };
  host.hidden = true;
  dialog.append(panel);
  return panel;
}

function closePanel(dialog) {
  const panel = dialog?.querySelector?.('#company-api-dialog');
  if (panel && typeof panel.close === 'function') panel.close();
}

function focusAdd() { if (current?.dialog?.open) { closePanel(current.dialog); current.view.focusAdd?.(); } else openConnDialog({ focus: 'add' }); }

function closeConnDialog() {
  const s = current;
  if (!s) return;
  current = null;
  closePanel(s.dialog);
  try { if (s.view?.isOpen) s.view.close(); } catch { /* 关窗不受组件异常影响 */ }
  try { s.view?.mount(null); } catch { /* 摘掉本次实例的事件，下次打开换新实例 */ }
  if (s.dialog.open) s.dialog.close();
}

module.exports = { openConnDialog, openConnPanel, focusAdd, closeConnDialog, isOpen: () => !!current?.dialog?.open, DIALOG_ID };
