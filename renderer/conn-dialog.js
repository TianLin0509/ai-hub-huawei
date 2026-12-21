'use strict';
// 就地「添加 API Key」弹窗（12-20 用户：Token 页点部门 API 的添加又跳回启动中心，不友好，不要跳来跳去）。
// 在当前页面弹出，挂启动中心同一个连接管理组件（renderer/launch-f1-conn.js，mode 'dialog'）：
// 地址预填部门模型网关、粘 Key 点一次「验证并使用」；本机检测到的配置仍是用户点了才读。
// 验证通过即关窗，回调 onSaved 让所在页面刷新列表。从启动中心发起的入口不走这里，仍用启动中心「连接管理」。

const DIALOG_ID = 'hub-conn-dialog';
let current = null; // { dialog, view, options }

function ensureStyle(document) {
  if (document.getElementById('hub-conn-dialog-style')) return;
  const style = document.createElement('style');
  style.id = 'hub-conn-dialog-style';
  style.textContent = `
#${DIALOG_ID}{position:fixed;inset:0;margin:auto;height:fit-content;width:min(720px,calc(100vw - 48px));max-height:calc(100vh - 64px);padding:16px 20px;border:1px solid var(--border-mid);border-radius:var(--radius-lg,12px);background:var(--surface-card,var(--surface-canvas));color:var(--fg-default,var(--text-primary));box-shadow:var(--shadow-lg);overflow:hidden auto}
#${DIALOG_ID}::backdrop{background:rgba(var(--rgb-shadow),.35)}
#${DIALOG_ID} .lc-f1-conn{height:auto}`;
  document.head.append(style);
}

// options: { document, ipcRenderer, toast, onSaved(result), openAdvanced() → 打开原表单（返回 false 表示不可用） }
function openConnDialog(options = {}) {
  const document = options.document || globalThis.document;
  const ipcRenderer = options.ipcRenderer || require('electron').ipcRenderer;
  const toast = typeof options.toast === 'function' ? options.toast : text => document.defaultView?.__hubToast?.(text);
  ensureStyle(document);
  let dialog = document.getElementById(DIALOG_ID);
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.id = DIALOG_ID;
    dialog.setAttribute('aria-label', '添加 API Key');
    const host = document.createElement('div');
    host.dataset.connDialogHost = '1';
    dialog.append(host);
    document.body.append(dialog);
    // Esc / 点遮罩关闭：都走组件的 close，取消在途验证、丢弃导入授权。
    dialog.addEventListener('cancel', event => { event.preventDefault(); closeConnDialog(); });
    dialog.addEventListener('click', event => { if (event.target === dialog) closeConnDialog(); });
  }
  if (current?.dialog === dialog && dialog.open) { current.options = options; return current.view; }
  const host = dialog.querySelector('[data-conn-dialog-host]');
  const { createConnView } = require('./launch-f1-conn.js');
  const state = { dialog, options, view: null };
  current = state;
  const finish = () => { if (current === state) closeConnDialog(); };
  state.view = createConnView({
    document, ipcRenderer, toast, mode: 'dialog',
    escapeHtml: options.escapeHtml,
    onBack: finish,
    onSaved: result => { finish(); try { state.options.onSaved?.(result); } catch { /* 所在页面刷新失败不影响已保存 */ } },
    openAdvanced: () => {
      const go = state.options.openAdvanced || (() => {
        const w = document.defaultView;
        if (typeof w?.__companyApiOpen !== 'function') return false;
        void w.__companyApiOpen('claude', undefined, { mode: 'gateway', adding: true });
        return true;
      });
      finish();
      return go() !== false;
    },
  });
  state.view.mount(host);
  if (!dialog.open) { try { dialog.showModal(); } catch { dialog.setAttribute('open', ''); } }
  void Promise.resolve(state.view.open()).catch(() => {});
  return state.view;
}

function closeConnDialog() {
  const s = current;
  if (!s) return;
  current = null;
  try { if (s.view?.isOpen) s.view.close(); } catch { /* 关窗不受组件异常影响 */ }
  try { s.view?.mount(null); } catch { /* 摘掉本次实例的事件，下次打开换新实例 */ }
  if (s.dialog.open) s.dialog.close();
}

module.exports = { openConnDialog, closeConnDialog, isOpen: () => !!current?.dialog?.open, DIALOG_ID };
