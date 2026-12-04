'use strict';
// CodeAgent 版本过旧提醒（2026-10-27，公司版）：启动后在后台查一次本机 CodeAgent 版本。
// 2026-12-04 提示降级：启动时不再弹模态框；版本过旧时只在 CodeAgent 卡片真的读不到回答的那张卡上就地提示
// （renderer/codeagent-version-inline.js），点卡片上的「升级 CodeAgent」才打开这个弹窗并直接开始一键升级。
// 门槛与依据见 core/codeagent-version-check.js；查版本、开升级窗口在主进程 main/ipc/session-handlers.js。
(() => {
  const distribution = require('../core/distribution');
  if (!distribution.kindAllowed('codeagent')) return;
  const { ipcRenderer, shell } = require('electron');
  const inline = require('./codeagent-version-inline');
  const DELAY_MS = 12000;
  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const css = `
  .cav-dialog { position: fixed; inset: 0; margin: auto; height: fit-content; max-height: calc(100vh - 48px); overflow: auto; width: min(520px, calc(100vw - 48px)); padding: 0; border: 1px solid var(--border-subtle, #e3e1ea); border-radius: 14px;
    background: var(--surface-raised, #fff); color: var(--fg-default, #1f2330); box-shadow: 0 24px 60px rgba(30, 24, 60, .22); font: inherit; }
  .cav-dialog::backdrop { background: rgba(24, 20, 40, .38); }
  .cav-head { padding: 18px 20px 6px; font-size: 15px; font-weight: 600; }
  .cav-body { padding: 0 20px 4px; font-size: 13px; line-height: 1.65; }
  .cav-body p { margin: 6px 0; }
  .cav-body ol { margin: 6px 0; padding-left: 20px; }
  .cav-body code { padding: 1px 5px; border-radius: 4px; background: var(--surface-sunken, #f6f5fa); font-family: Consolas, monospace; }
  .cav-ver { display: inline-block; padding: 8px 12px; margin: 4px 0 6px; border-radius: 8px; background: var(--surface-sunken, #f6f5fa); }
  .cav-msg { margin-top: 8px; color: var(--fg-muted, #6b7080); }
  .cav-msg.busy::before { content: ''; display: inline-block; width: 10px; height: 10px; margin-right: 6px; vertical-align: -1px; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: cav-spin .8s linear infinite; }
  @keyframes cav-spin { to { transform: rotate(360deg); } }
  .cav-btn:disabled { opacity: .6; cursor: default; }
  .cav-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 20px 18px; }
  .cav-btn { padding: 7px 16px; border-radius: 8px; border: 1px solid var(--border-subtle, #dcd9e6); background: var(--surface-raised, #fff); color: inherit; font: inherit; font-size: 13px; cursor: pointer; }
  .cav-btn:hover { background: var(--surface-sunken, #f6f5fa); }
  .cav-btn.primary { background: var(--brand, #8b5cf6); border-color: var(--brand, #8b5cf6); color: var(--brand-ink, #fff); font-weight: 600; }
  `;

  function ensureStyle() {
    if (document.getElementById('codeagent-version-notice-style')) return;
    const style = document.createElement('style');
    style.id = 'codeagent-version-notice-style';
    style.textContent = css;
    document.head.appendChild(style);
  }

  // options.autoUpgrade：从卡片上的「升级 CodeAgent」打开时直接开始一键升级（同一套进度、放到后台、重试逻辑）。
  function show(info, options = {}) {
    const existing = document.getElementById('codeagent-version-notice');
    if (existing) {
      if (!existing.open) existing.showModal();
      // 点过「以后再说」后弹窗还在页面里：从卡片按钮再打开时同样直接开始升级（审查 P2-5）。
      const go = existing.querySelector('[data-cav="upgrade"]');
      if (options.autoUpgrade && go && !go.disabled) go.click();
      return existing;
    }
    ensureStyle();
    const dialog = document.createElement('dialog');
    dialog.className = 'cav-dialog';
    dialog.id = 'codeagent-version-notice';
    dialog.innerHTML = '<div class="cav-head">CodeAgent 版本较旧，卡片视图可能显示不出回答</div>'
      + '<div class="cav-body">'
      + `<div class="cav-ver">本机 CodeAgent <b>${esc(info.version)}</b> · 需要 <b>${esc(info.min)}</b> 或更新</div>`
      + '<p>卡片视图靠新版 CodeAgent 的会话记录和状态回报工作，老版本下卡片可能空白、状态不对。升级后重启 AI HUB 即可。</p>'
      + '<p>升级办法（任选其一）：</p><ol>'
      + '<li>点「一键升级」：Hub 在后台下载新版，下完会弹出 CodeAgent 安装窗口，点「安装」；Windows 弹出管理员确认时选「是」。Hub 会一直显示进度，装完自动确认版本。</li>'
      + (info.downloadPage ? '<li>点「打开下载页」：到 CSOP 软件中心下载 <code>Cli3.0-Setup.exe</code> 重新安装。</li>' : '<li>到 CSOP 软件中心下载 <code>Cli3.0-Setup.exe</code> 重新安装。</li>')
      + (info.yellowZoneDownload ? '<li>点「下载最新版（黄区专用）」：从云盘直接下载最新安装包，只有黄区网络能打开。</li>' : '')
      + '</ol><div class="cav-msg" data-cav-msg></div></div>'
      + '<div class="cav-foot"><button class="cav-btn" data-cav="later">以后再说</button>'
      + (info.downloadPage ? '<button class="cav-btn" data-cav="page">打开下载页</button>' : '')
      + (info.yellowZoneDownload ? '<button class="cav-btn" data-cav="yellow">下载最新版（黄区专用）</button>' : '')
      + '<button class="cav-btn primary" data-cav="upgrade">一键升级</button></div>';
    dialog.addEventListener('close', () => dialog.remove());
    dialog.addEventListener('click', async (event) => {
      const action = event.target.closest('[data-cav]')?.dataset.cav;
      const msg = dialog.querySelector('[data-cav-msg]');
      if (action === 'later') {
        dialog.close();
      } else if (action === 'page') {
        shell.openExternal(info.downloadPage);
      } else if (action === 'yellow') {
        shell.openExternal(info.yellowZoneDownload);
      } else if (action === 'close') {
        dialog.close();
      } else if (action === 'background') {
        // 升级在主进程里继续跑，关掉弹窗不打断它；结束后首次准备页等处会按新版本重查。
        dialog.close();
      } else if (action === 'upgrade') {
        // 2026-11-16 改为后台隐藏升级（core/codeagent-install.js），进度和结果写在这里，不再开 PowerShell 窗口。
        // 2026-12-02 同事反馈「点完成卡住」：原来成功后只把按钮文字改成「完成」，点它其实又跑了一遍升级（几分钟没反应）。
        // 现在按阶段换按钮：进行中显示已用时间、可「放到后台」；成功后「完成」就是关闭；失败后是「重试」。
        const client = require('./codeagent-install-client').sharedClient(ipcRenderer);
        const button = event.target.closest('[data-cav]');
        const foot = dialog.querySelector('.cav-foot');
        const others = [...foot.querySelectorAll('[data-cav]')].filter(b => b !== button);
        const t0 = Date.now();
        let text = '正在启动升级…';
        const paint = () => {
          const sec = Math.round((Date.now() - t0) / 1000);
          msg.textContent = `${text}（已用 ${sec >= 60 ? `${Math.floor(sec / 60)} 分 ${sec % 60} 秒` : `${sec} 秒`}）`;
        };
        const ticker = setInterval(paint, 1000);
        const off = client.subscribe(state => { if (state?.message) { text = state.message; paint(); } });
        others.forEach(b => { b.hidden = true; });
        const later = foot.querySelector('[data-cav="later"]');
        if (later) { later.hidden = false; later.dataset.cav = 'background'; later.textContent = '放到后台'; later.title = '关掉这个窗口，升级在后台继续'; }
        button.disabled = true; button.textContent = '升级中…';
        msg.classList.add('busy');
        paint();
        const r = await client.start();
        off(); clearInterval(ticker); msg.classList.remove('busy');
        // 升级成功：卡片上「版本较旧」的就地提示一并收掉，不再提示（审查 P2-4）。
        if (r && r.phase === 'done') clearInlineHints();
        // 放到后台后弹窗已关：结果用右下角提示告诉用户一次。
        if (!dialog.isConnected) { window.__hubToast?.((r && r.message) || 'CodeAgent 升级已结束'); return; }
        msg.textContent = (r && r.message) || '升级结束';
        button.disabled = false;
        if (r && r.phase === 'done') {
          others.forEach(b => { b.hidden = true; });
          if (later) later.hidden = true;
          button.dataset.cav = 'close'; button.textContent = '完成';
        } else {
          others.forEach(b => { b.hidden = false; });
          if (later) { later.dataset.cav = 'later'; later.textContent = '以后再说'; later.title = ''; }
          button.textContent = '重试';
        }
      }
    });
    document.body.appendChild(dialog);
    dialog.showModal();
    if (options.autoUpgrade) dialog.querySelector('[data-cav="upgrade"]')?.click();
    return dialog;
  }

  function clearInlineHints() {
    const info = inline.getVersionInfo();
    if (info) inline.setVersionInfo({ ...info, outdated: false });
    document.querySelectorAll('.cav-inline').forEach(el => el.remove());
  }

  // 卡片上的「升级 CodeAgent」：复用上面弹窗里的一键升级，不另写升级逻辑。
  document.addEventListener('click', (event) => {
    const button = event.target && event.target.closest && event.target.closest('[data-cav-inline-upgrade]');
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    const info = inline.getVersionInfo();
    if (info) show(info, { autoUpgrade: true });
  }, true);

  // 端到端测试直接打开这个弹窗（tests/e2e-codeagent-upgrade-notice-cdp.js）；setVersionInfo 供界面实测模拟「版本过旧」。
  window.__codeagentVersionNotice = {
    show,
    setVersionInfo(info) { inline.setVersionInfo(info); inline.fillMissingAnswerSlots(document); },
  };

  // 启动后后台查一次版本，只记下结果，不弹窗；过旧时把提示补进已经画好的「读不到回答」卡片。
  setTimeout(async () => {
    const info = await ipcRenderer.invoke('codeagent:version-check').catch(() => null);
    if (!info) return;
    inline.setVersionInfo(info);
    if (info.outdated) inline.fillMissingAnswerSlots(document);
  }, DELAY_MS);
})();
