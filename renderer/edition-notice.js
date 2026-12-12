'use strict';
// 「以后再说」3 天内不再弹。没开通过、已经改过、或不是公司公开版，都不出现。
(() => {
  if (require('../core/distribution').target !== 'company') return;
  const { ipcRenderer } = require('electron');
  const SNOOZE_KEY = 'hub:editionSwitchSnooze';
  const SNOOZE_MS = 3 * 24 * 3600 * 1000;
  const DELAY_MS = 15000;
  const css = `
  .edn-dialog { position: fixed; inset: 0; margin: auto; height: fit-content; width: min(480px, calc(100vw - 48px)); padding: 0; border: 1px solid var(--border-subtle, #e3e1ea); border-radius: 14px;
    background: var(--surface-raised, #fff); color: var(--fg-default, #1f2330); box-shadow: 0 24px 60px rgba(30, 24, 60, .22); font: inherit; }
  .edn-dialog::backdrop { background: rgba(24, 20, 40, .38); }
  .edn-head { padding: 18px 20px 6px; font-size: 15px; font-weight: 600; }
  .edn-body { padding: 0 20px 4px; font-size: 13px; line-height: 1.65; }
  .edn-body p { margin: 6px 0; }
  .edn-input { width: 100%; box-sizing: border-box; margin: 8px 0 4px; padding: 8px 10px; border: 1px solid var(--border-subtle, #dcd9e6); border-radius: 8px; font: inherit; background: var(--surface-sunken, #f6f5fa); color: inherit; }
  .edn-msg { min-height: 20px; margin-top: 4px; color: var(--fg-muted, #6b7080); }
  .edn-msg.err { color: #c2410c; }
  .edn-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 20px 18px; }
  .edn-btn { padding: 7px 16px; border-radius: 8px; border: 1px solid var(--border-subtle, #dcd9e6); background: var(--surface-raised, #fff); color: inherit; font: inherit; font-size: 13px; cursor: pointer; }
  .edn-btn.primary { background: var(--brand, #8b5cf6); border-color: var(--brand, #8b5cf6); color: var(--brand-ink, #fff); font-weight: 600; }
  .edn-btn[disabled] { opacity: .6; cursor: default; }
  `;
  const snoozed = () => { try { return Date.now() < Number(localStorage.getItem(SNOOZE_KEY) || 0); } catch { return false; } };

  let styled = false;
  const addStyle = () => { if (styled) return; styled = true; const style = document.createElement('style'); style.textContent = css; document.head.appendChild(style); };
  function showSealedDone() {
    addStyle();
    document.getElementById('edition-switch-notice')?.close?.();
    const dialog = document.createElement('dialog');
    dialog.className = 'edn-dialog'; dialog.id = 'edition-sealed-done';
    dialog.innerHTML = '<div class="edn-head">扩展功能已解锁</div><div class="edn-body"><p>口令正确。重启 Hub 后即可使用，以后不用再输。</p></div>'
      + '<div class="edn-foot"><button class="edn-btn" data-edn="later">稍后重启</button><button class="edn-btn primary" data-edn="relaunch">立即重启</button></div>';
    dialog.addEventListener('close', () => dialog.remove());
    dialog.addEventListener('click', event => {
      const action = event.target.closest('[data-edn]')?.dataset.edn;
      if (action === 'later') dialog.close();
      else if (action === 'relaunch') {
        const b = event.target.closest('[data-edn]'); b.disabled = true; const label = b.textContent; b.textContent = '正在重启…';
        void ipcRenderer.invoke('edition:relaunch').catch(error => { b.disabled = false; b.textContent = label; window.__hubToast?.('没能自动重启：' + (error?.message || '请手动关闭再打开 Hub')); });
      }
    });
    document.body.appendChild(dialog);
    dialog.showModal();
  }

  function show(sealed = false) {
    addStyle();
    const prev = document.getElementById('edition-switch-notice');
    if (prev && prev.tagName !== 'DIALOG') prev.id = '';
    const dialog = document.createElement('dialog');
    dialog.className = 'edn-dialog'; dialog.id = 'edition-switch-notice';
    dialog.innerHTML = '<div class="edn-head">' + (sealed ? '启用扩展功能' : '升级到完整版') + '</div><div class="edn-body">'
      + (sealed ? '<p>这台电脑以前开通过扩展功能。输入一次口令即可继续使用，不用重装。</p>'
        : '<p>这台电脑以前开通过扩展功能。输入一次口令，就会升级到完整版，以后也从完整版的地址自动更新。</p>')
      + '<input class="edn-input" type="password" autocomplete="off" spellcheck="false" placeholder="口令" data-edn="code">'
      + '<div class="edn-msg" data-edn="msg"></div></div>'
      + '<div class="edn-foot"><button class="edn-btn" data-edn="later">以后再说</button><button class="edn-btn primary" data-edn="go">升级</button></div>';
    dialog.addEventListener('close', () => dialog.remove());
    const msg = () => dialog.querySelector('[data-edn="msg"]');
    const go = async () => {
      const input = dialog.querySelector('[data-edn="code"]');
      const button = dialog.querySelector('[data-edn="go"]');
      button.disabled = true; msg().className = 'edn-msg'; msg().textContent = '正在核对…';
      const r = await ipcRenderer.invoke('edition:switch', { code: input.value }).catch(error => ({ ok: false, message: error.message }));
      button.disabled = false;
      if (!r || !r.ok) {
        msg().className = 'edn-msg err'; msg().textContent = (r && r.message) || '没能核对口令';
        input.select(); return;
      }
      if (r.sealed) { dialog.close(); showSealedDone(); return; }
      msg().textContent = `口令正确，完整版 v${r.version} 可以下载了。`;
      setTimeout(() => { dialog.close(); window.__appUpdate?.open?.(); }, 900);
    };
    dialog.addEventListener('click', event => {
      const action = event.target.closest('[data-edn]')?.dataset.edn;
      if (action === 'later') { try { localStorage.setItem(SNOOZE_KEY, String(Date.now() + SNOOZE_MS)); } catch {} dialog.close(); }
      else if (action === 'go') void go();
    });
    dialog.querySelector('[data-edn="code"]').addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); void go(); } });
    document.body.appendChild(dialog);
    dialog.showModal();
    dialog.querySelector('[data-edn="code"]').focus();
  }

  // 停手半秒后用这次敲的字母核对一次；对了就改更新地址并打开一键更新窗口，错了不出声。没开通过的电脑也能用这个入口。
  function watchSettings() {
    let typed = '', timer = null, busy = false;
    const inField = el => !!el?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"], .xterm');
    const menuOpen = () => { const m = document.getElementById('options-menu'); return !!document.getElementById('cfg-sections')?.getClientRects().length || (!!m && m.style.display !== 'none' && m.getClientRects().length > 0); };
    const tryCode = async () => {
      const code = typed; typed = ''; // 每次停手只核对这一段：前面敲错的不会粘到后面
      if (busy || code.length < 6 || !menuOpen()) return;
      busy = true;
      const r = await ipcRenderer.invoke('edition:switch', { code }).catch(() => null);
      busy = false;
      // 敲错不出声；连不上更新地址要说出来（2026-11-01 绿区机敲对了也没反应，看不出是网络问题）
      if (!r || !r.ok) {
        if (r && r.reason !== 'wrong' && r.reason !== 'format') {
          console.warn('[edition] 口令核对失败：', r.message);
          try { require('./groupchat-fork-ui.js').showForkToast(document, '没能核对：' + r.message, 'error'); } catch {}
        }
        return;
      }
      document.removeEventListener('keydown', onKey, true);
      document.getElementById('options-menu')?.style.setProperty('display', 'none');
      if (document.getElementById('cfg-sections')?.getClientRects().length) document.getElementById('config-close')?.click();
      if (r.sealed) { showSealedDone(); return; }
      window.__appUpdate?.open?.();
    };
    const onKey = e => {
      if (!menuOpen()) { typed = ''; return; }
      // 中文输入法开着时 key 是 Process，按物理键位 code（KeyW）取字母
      const letter = /^[a-z]$/i.test(e.key || '') ? e.key.toLowerCase() : /^Key[A-Z]$/.test(e.code || '') ? e.code.slice(3).toLowerCase() : '';
      if (e.ctrlKey || e.altKey || e.metaKey || !letter) return;
      if (inField(e.target) || inField(document.activeElement)) return;
      typed = (typed + letter).slice(-32);
      clearTimeout(timer); timer = setTimeout(() => void tryCode(), 500);
    };
    document.addEventListener('keydown', onKey, true);
  }

  function showNotice(sealed = false) {
    const notice = require('./ui-feedback').showHubNotice({
      key: 'edition-switch', dismissKey: 'edition-switch', timeoutMs: 30000,
      title: sealed ? '可以启用扩展功能' : '可以升级到完整版',
      text: '这台电脑以前开通过扩展功能，输入一次口令即可继续使用。',
      actions: [
        { label: '输入口令', primary: true, onClick: () => show(!!sealed) },
        { label: '以后再说', onClick: () => { try { localStorage.setItem(SNOOZE_KEY, String(Date.now() + SNOOZE_MS)); } catch {} } },
      ],
    });
    if (notice?.element && !document.getElementById('edition-switch-notice')) notice.element.id = 'edition-switch-notice';
    return notice;
  }

  window.__editionNotice = { show, showSealedDone, showNotice };
  ipcRenderer.invoke('edition:state').then(s => { if (s && s.enabled && !s.switched) watchSettings(); }).catch(() => {});
  setTimeout(async () => {
    const s = await ipcRenderer.invoke('edition:state').catch(() => null);
    if (!s || !s.enabled || !s.unlocked || s.switched || snoozed()) return;
    showNotice(!!s.sealed);
  }, DELAY_MS);
})();
