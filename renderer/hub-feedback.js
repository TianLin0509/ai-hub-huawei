'use strict';
// 一键反馈的界面（2026-10-29；2026-12-01 升级：公司内网默认直通内源 CodeHub Issue，失败自动/一键回退维护人 WeLink 或浏览器新建页）。
// 样式沿用一键更新弹窗（renderer/app-update.js 的 .app-update-dialog / .au-*），只有带更新配置的发行版才出现。
(() => {
  const distribution = require('../core/distribution');
  if (!distribution.updateConfig) return;
  const { ipcRenderer, shell } = require('electron');
  const issueCore = require('../core/hub-feedback-issue');
  const FOLLOW = require('../renderer/hub-follow-box.js'); // 「同时关注 AI HUB」勾选框（只在内源 Issue 模式显示）
  const { createAttachments } = require('./hub-feedback-attach'); // 附图（#927）：粘贴、拖拽、截当前窗口，最多 3 张
  let shots = null;
  // 一键反馈前先查版本（2026-12-16）：版本落后先提示升级；「仍要反馈」或查不到时，versionGate 随载荷交给主进程写进正文。
  const versionGate = require('./hub-feedback-version-gate').createVersionGate({
    invoke: channel => ipcRenderer.invoke(channel),
    toast: text => window.__hubToast?.(text),
    // 和设置里「检查更新」同一路：打开更新窗并检查，有新版就下载（记 1 次浏览 + 1 次下载，与手动检查更新一致）。
    openUpdate: () => { window.__appUpdate?.open?.(); void ipcRenderer.invoke('app-update:check').catch(() => null); },
  });
  let gateInfo = null;
  let openSid = null;

  let dialog = null, sending = false, contactEdited = false, via = '', lastText = '';
  let wl = null;
  let issueSt = null;
  let mode = 'legacy';
  let manualMode = '';
  let issueCat = 'bug';
  let catTouched = false;
  let previewOpen = false;
  let previewTimer = null;
  let openSeq = 0;
  let lastIssueSnapshot = null;
  let uncertainLocked = false;
  let ctx = {};
  const TO_INTRANET = '发给维护人（公司内网），帮你排查问题';
  const harness = require('./harness-client').createHarnessClient(ipcRenderer);
  const diagnosis = () => harness.diagnosisText().catch(() => '');

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const { humanizeNetError } = require('../core/net-error-text');
  const why = (value, target = '内源') => humanizeNetError(value, { target });
  const safeExternalUrl = url => (/^https:\/\//i.test(String(url || '').trim()) ? String(url).trim() : '');
  const openExternal = url => {
    const safe = safeExternalUrl(url);
    if (safe) void shell.openExternal(safe);
  };

  // No Chinese comments inside CSS template strings (enforced by unit-i18n-coverage).
  // No new hardcoded colors (use theme variables only, enforced by hardcoded-color ratchet).
  const css = `
  .hub-feedback-dialog { width: min(620px, calc(100vw - 48px)); max-width: 620px; }
  .hub-feedback-dialog .au-foot { gap: 8px; }
  .hub-feedback-dialog .au-foot .au-btn { white-space: nowrap; }
  .hub-feedback-dialog textarea { width: 100%; box-sizing: border-box; min-height: 104px; resize: vertical; padding: 8px 10px; border-radius: 8px;
    border: 1px solid var(--border-subtle, #dcd9e6); background: var(--surface-sunken, #f6f5fa); color: var(--fg-default, #1f2330); font: inherit; font-size: 13px; }
  .hub-feedback-dialog input.hf-contact, .hub-feedback-dialog input.hf-title-input { width: 100%; box-sizing: border-box; padding: 6px 10px; border-radius: 8px; border: 1px solid var(--border-subtle, #dcd9e6);
    background: var(--surface-sunken, #f6f5fa); color: var(--fg-default, #1f2330); font: inherit; font-size: 13px; }
  .hub-feedback-dialog :is(textarea, input.hf-contact, input.hf-title-input):focus { outline: none; border-color: var(--brand, #3478f6); box-shadow: 0 0 0 3px var(--brand-tint, rgba(52, 120, 246, .14)); }
  .hub-feedback-dialog :is(textarea, input.hf-contact, input.hf-title-input)::placeholder { color: var(--fg-muted, #6b7080); opacity: 1; }
  .hub-feedback-dialog .hf-items { margin: 0; padding-left: 18px; font-size: 12px; color: var(--fg-muted, #6b7080); max-height: 120px; overflow: auto; }
  .hub-feedback-dialog .hf-path { font-family: Consolas, monospace; font-size: 12px; word-break: break-all; user-select: text; }
  .hub-feedback-dialog .hf-outbox { margin-top: 10px; font-size: 12px; line-height: 1.7; }
  .hub-feedback-dialog .hf-outbox .au-btn { margin-left: 8px; }
  #hub-feedback-outbox-marker { flex: none; height: 22px; padding: 0 7px; border: 1px solid var(--border-subtle, #d7dde6); border-radius: 11px; background: transparent;
    color: var(--status-warning, #b66a12); font: 500 11px var(--font-sans, 'Microsoft YaHei', sans-serif); white-space: nowrap; cursor: pointer; }
  #hub-feedback-outbox-marker:hover { background: var(--brand-tint, #eaf2ff); }
  .hub-feedback-dialog .hf-group { display: flex; gap: 8px; align-items: flex-start; margin-top: 8px; font-size: 12px; line-height: 1.55; color: var(--fg-default, #1f2330); cursor: pointer; }
  .hub-feedback-dialog .hf-group[hidden] { display: none; }
  .hub-feedback-dialog .hf-group input { margin: 3px 0 0; accent-color: var(--brand, #3478f6); }
  .hub-feedback-dialog .hf-issue-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
  .hub-feedback-dialog .hf-issue-bar[hidden], .hub-feedback-dialog [data-hf="issue-title-wrap"][hidden], .hub-feedback-dialog [data-hf="issue-err-wrap"][hidden],
  .hub-feedback-dialog [data-hf="issue-trouble-warn"][hidden], .hub-feedback-dialog [data-hf="contact-wrap"][hidden], .hub-feedback-dialog [data-hf="items-wrap"][hidden],
  .hub-feedback-dialog [data-hf="issue-preview-risk"][hidden] { display: none; }
  .hub-feedback-dialog .hf-cats { display: flex; gap: 6px; align-items: center; }
  .hub-feedback-dialog .hf-cat { padding: 3px 10px; border-radius: 14px; border: 1px solid var(--border-subtle); background: transparent; color: var(--fg-muted); font: inherit; font-size: 12px; cursor: pointer; }
  .hub-feedback-dialog .hf-cat:hover { border-color: var(--brand); color: var(--fg-default); }
  .hub-feedback-dialog .hf-cat.active { border-color: var(--brand); background: var(--brand-tint); color: var(--brand); font-weight: 600; }
  .hub-feedback-dialog .hf-public-hint { font-size: 11px; color: var(--fg-muted); }
  .hub-feedback-dialog .hf-title-row { margin-bottom: 8px; }
  .hub-feedback-dialog .hf-err-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; }
  .hub-feedback-dialog .hf-err-row .hf-group { margin-top: 0; }
  .app-update-dialog.hf-vgate { width: min(440px, calc(100vw - 48px)); max-width: 440px; }
  .hf-vgate .hf-vg-line { font-size: 14px; font-weight: 600; color: var(--fg-default); }
  .hf-vgate .hf-vg-sub { margin-top: 6px; font-size: 13px; color: var(--fg-muted); }
  .hf-vgate .au-foot { align-items: center; gap: 8px; }
  .hf-vgate .hf-vg-anyway { flex: none; margin-right: auto; padding: 0; border: none; background: transparent; color: var(--fg-muted); font: inherit; font-size: 12px; cursor: pointer; text-decoration: underline; }
  .hub-feedback-dialog .hf-link-btn { flex: none; padding: 0; border: none; background: transparent; color: var(--brand); font: inherit; font-size: 12px; cursor: pointer; text-decoration: underline; }
  .hub-feedback-dialog .hf-preview-box { margin-top: 8px; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border-subtle); background: var(--surface-sunken); color: var(--fg-default); font-size: 12px; max-height: 130px; overflow: auto; }
  .hub-feedback-dialog .hf-preview-box[hidden] { display: none; }
  .hub-feedback-dialog .hf-preview-shots { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 6px; color: var(--fg-default); font-weight: 600; }
  .hub-feedback-dialog .hf-preview-shots[hidden] { display: none; }
  .hub-feedback-dialog .hf-preview-shots img { height: 40px; border-radius: 4px; border: 1px solid var(--border-subtle); }
  .hub-feedback-dialog .hf-preview-risk { margin-bottom: 6px; font-size: 12px; color: var(--danger); font-weight: 600; }
  .hub-feedback-dialog .hf-preview-title { font-weight: 600; margin-bottom: 4px; }
  .hub-feedback-dialog .hf-preview-body { margin: 0; white-space: pre-wrap; word-break: break-word; font-family: inherit; font-size: 12px; line-height: 1.5; color: var(--fg-muted); }
  .hub-feedback-dialog .hf-trouble-warn { margin-top: 8px; padding: 6px 10px; border-radius: 8px; border: 1px solid var(--border-subtle); background: var(--surface-sunken); color: var(--fg-default); font-size: 12px; line-height: 1.5; }
  .hub-feedback-dialog .hf-follow-row { margin-top: 8px; }
  .hub-feedback-dialog .hf-follow-row:has(> [hidden]), .hub-feedback-dialog .hf-follow-row:empty { display: none; }
  .hub-feedback-dialog .hf-foot-left { display: flex; gap: 8px; align-items: center; margin-right: auto; }
  .hub-feedback-dialog .hf-mode-switch { font-size: 12px; }
  .hub-feedback-dialog .hf-msg-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; align-items: center; }`;

  function ensureDialog() {
    if (dialog) return dialog;
    const style = document.createElement('style'); style.textContent = css; document.head.appendChild(style);
    dialog = document.createElement('dialog');
    dialog.className = 'app-update-dialog hub-feedback-dialog';
    dialog.innerHTML = `
      <div class="au-head"><div class="au-title"><strong>一键反馈</strong><span data-hf="to">发给 AI HUB 维护人，帮你排查问题</span></div>
        <button type="button" class="au-close" data-hf="close" title="关闭">✕</button></div>
      <div class="au-body">
        ${window.__issueReward?.stripHtml?.() || ''}
        <div class="hf-issue-bar" data-hf="issue-bar" hidden>
          <div class="hf-cats" role="radiogroup" aria-label="反馈类型">
            <button type="button" class="hf-cat active" data-hf-cat="bug">遇到问题</button>
            <button type="button" class="hf-cat" data-hf-cat="feature">功能建议</button>
            <button type="button" class="hf-cat" data-hf-cat="question">使用咨询</button>
          </div>
          <span class="hf-public-hint">将以你的内源账号公开提交（不含聊天内容）</span>
        </div>
        <div class="hf-title-row" data-hf="issue-title-wrap" hidden>
          <input class="hf-title-input" data-hf="issue-title" maxlength="60" placeholder="标题（可不填，自动取下方第一句）">
        </div>
        <div class="au-section" data-hf="desc-title">遇到了什么问题</div>
        <textarea data-hf="desc" placeholder="例如：CodeAgent 会话卡片一直不显示回答，后台终端里是有的"></textarea>
        <div class="hf-trouble-warn" data-hf="issue-trouble-warn" hidden>内容来自排查会话，公开发布前请确认不含业务或项目信息，也可 <button type="button" class="hf-link-btn" data-hf="warn-to-welink">改发维护人 WeLink（不公开）</button></div>
        <div data-hf="issue-err-wrap" hidden>
          <div class="hf-err-row">
            <label class="hf-group"><input type="checkbox" data-hf="include-errors"><span>附带简要脱敏报错（折叠显示，不含聊天记录与本地路径）</span></label>
            <button type="button" class="hf-link-btn" data-hf="preview-toggle">预览公开内容</button>
          </div>
          <div class="hf-preview-box" data-hf="issue-preview-box" hidden>
            <div class="hf-preview-risk" data-hf="issue-preview-risk" hidden></div>
            <div class="hf-preview-title" data-hf="issue-preview-title"></div>
            <div class="hf-preview-shots" data-hf="issue-preview-shots" hidden></div>
            <pre class="hf-preview-body" data-hf="issue-preview-body"></pre>
          </div>
        </div>
        <div data-hf="contact-wrap">
          <div class="au-section">联系方式（可不填）</div>
          <input class="hf-contact" data-hf="contact" maxlength="160" placeholder="工号或姓名，方便回访">
        </div>
        <label class="hf-group" data-hf="group-row" hidden><input type="checkbox" data-hf="group"><span><b>建议进群交流</b>：发完后帮我一键加入 AI HUB-H 用户群，维护人和其他用户都在群里，问题回得更快</span></label>
        <div class="hf-follow-row">${FOLLOW.boxHtml()}</div>
        <div data-hf="items-wrap">
          <div class="au-section" data-hf="items-title">会一起附带一份精简说明（已自动隐去密钥、口令、邮箱和用户目录）</div>
          <ul class="hf-items" data-hf="items"><li>正在整理…</li></ul>
        </div>
        <div data-hf="outbox" hidden></div>
        <div data-hf="msg"></div>
      </div>
      <div class="au-foot">
        <div class="hf-foot-left">
          <button type="button" class="au-btn" data-hf="mine">我的反馈</button>
          <button type="button" class="au-btn hf-mode-switch" data-hf="mode-switch" hidden>仅发维护人（WeLink）</button>
        </div>
        <button type="button" class="au-btn" data-hf="cancel">取消</button>
        <button type="button" class="au-btn" data-hf="wl-copy" hidden title="把反馈内容复制好，再打开电脑上的 WeLink，自己粘贴发给维护人">复制并打开 WeLink</button>
        <button type="button" class="au-btn primary" data-hf="wl-send" hidden title="用本机 welink-cli 直接私聊发给维护人">一键发到 WeLink</button>
        <button type="button" class="au-btn primary" data-hf="issue-submit" hidden title="借本机 Edge 登录态直接提交到公司内源项目 Issue，失败时可自动改发维护人 WeLink">提交到内源 Issue</button>
        <button type="button" class="au-btn primary" data-hf="send" hidden>发送</button>
      </div>`;
    document.body.appendChild(dialog);
    FOLLOW.mount(dialog);
    const q = name => dialog.querySelector(`[data-hf="${name}"]`);
    shots = createAttachments({ root: dialog, anchor: q('issue-trouble-warn'), ipcRenderer, isBusy: () => sending,
      onChange: () => { unlockUncertain(); freshAfterSubmit(); scheduleIssuePreview(); } });
    const close = () => { if (!sending) dialog.close(); };
    q('close').addEventListener('click', close);
    q('cancel').addEventListener('click', close);
    dialog.addEventListener('cancel', event => { if (sending) event.preventDefault(); });
    q('send').addEventListener('click', () => void send());
    q('wl-send').addEventListener('click', () => void sendWelink());
    q('wl-copy').addEventListener('click', () => void copyOpenWelink());
    q('issue-submit').addEventListener('click', () => void submitIssue());
    q('mine').addEventListener('click', () => { if (!sending) { dialog.close(); void openMine(); } });
    q('mode-switch').addEventListener('click', () => {
      if (sending) return;
      freshAfterSubmit({ clearMessage: true });
      if (mode === 'issue') {
        manualMode = 'welink';
        applyWelinkMode();
      } else if (issueSt && issueSt.enabled && issueSt.canDirectSubmit) {
        manualMode = 'issue';
        applyIssueMode();
      } else {
        void retryIssueChannel();
      }
    });
    q('warn-to-welink').addEventListener('click', () => {
      if (sending || !(wl && wl.enabled)) return;
      manualMode = 'welink';
      applyWelinkMode();
    });
    for (const btn of dialog.querySelectorAll('[data-hf-cat]')) {
      btn.addEventListener('click', () => {
        if (sending) return;
        catTouched = true;
        unlockUncertain();
        freshAfterSubmit();
        setCategory(btn.dataset.hfCat);
        scheduleIssuePreview();
      });
    }
    q('preview-toggle').addEventListener('click', () => {
      previewOpen = !previewOpen;
      q('issue-preview-box').hidden = !previewOpen;
      q('preview-toggle').textContent = previewOpen ? '收起预览' : '预览公开内容';
      if (previewOpen) void refreshIssuePreview();
    });
    q('include-errors').addEventListener('change', () => { unlockUncertain(); if (previewOpen) void refreshIssuePreview(); });
    q('issue-title').addEventListener('input', () => { unlockUncertain(); freshAfterSubmit(); scheduleIssuePreview(); });
    q('desc').addEventListener('input', () => {
      unlockUncertain();
      freshAfterSubmit();
      if (mode === 'issue') {
        if (!catTouched) setCategory(issueCore.inferCategory(q('desc').value, issueCat));
        updateTroubleshootNotice();
        scheduleIssuePreview();
      }
    });
    q('contact').addEventListener('input', () => {
      contactEdited = true;
      void ipcRenderer.invoke('hub-feedback:save-contact', { contact: q('contact').value }).catch(() => {});
    });
    return dialog;
  }

  function setCategory(cat) {
    issueCat = ['bug', 'feature', 'question'].includes(cat) ? cat : 'bug';
    if (!dialog) return;
    for (const btn of dialog.querySelectorAll('[data-hf-cat]')) {
      btn.classList.toggle('active', btn.dataset.hfCat === issueCat);
    }
  }

  function updateTroubleshootNotice() {
    if (!dialog) return;
    const desc = dialog.querySelector('[data-hf="desc"]').value;
    const isTrouble = issueCore.detectPrefillKind(desc) === 'troubleshoot';
    dialog.querySelector('[data-hf="issue-trouble-warn"]').hidden = !(mode === 'issue' && isTrouble);
    const swBtn = dialog.querySelector('[data-hf="warn-to-welink"]');
    if (swBtn) swBtn.hidden = !(wl && wl.enabled);
  }

  function scheduleIssuePreview() {
    if (!previewOpen || mode !== 'issue') return;
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => void refreshIssuePreview(), 160);
  }

  async function refreshIssuePreview() {
    if (!dialog || mode !== 'issue') return;
    const q = name => dialog.querySelector(`[data-hf="${name}"]`);
    const payload = issueInput({ allowEmpty: true });
    try {
      const r = await ipcRenderer.invoke('hub-feedback:issue-preview', payload);
      if (r && r.ok) {
        const riskEl = q('issue-preview-risk');
        if (Array.isArray(r.risks) && r.risks.length) {
          riskEl.hidden = false;
          riskEl.textContent = `检测到不适合公开发布的内容（${r.risks.join('、')}），请修改或切到 WeLink 私聊`;
        } else {
          riskEl.hidden = true;
          riskEl.textContent = '';
        }
        q('issue-preview-title').textContent = `标题：${r.title}`;
        q('issue-preview-body').textContent = r.body;
        // 审查 P1-2：预览里也要看到这次会一起公开的截图
        const shotBox = q('issue-preview-shots');
        const thumbs = shots ? shots.thumbs() : [];
        shotBox.hidden = !thumbs.length;
        shotBox.replaceChildren();
        if (thumbs.length) {
          shotBox.append(document.createTextNode(`将一并公开 ${thumbs.length} 张截图（点上方缩略图可放大核对）：`));
          for (const src of thumbs) { const img = document.createElement('img'); img.src = src; img.alt = '截图'; shotBox.append(img); }
        }
      }
    } catch { /* 预览异常不打断输入 */ }
  }

  function message(kind, html) {
    const box = dialog.querySelector('[data-hf="msg"]');
    box.innerHTML = html ? `<div class="au-msg ${kind}">${html}</div>` : '';
    const link = box.querySelector('[data-hf-open]');
    if (link) link.addEventListener('click', event => { event.preventDefault(); shell.showItemInFolder(link.dataset.hfOpen); });
    const extLinks = box.querySelectorAll('[data-hf-url]');
    for (const a of extLinks) a.addEventListener('click', event => { event.preventDefault(); openExternal(a.dataset.hfUrl); });
    const copyBtn = box.querySelector('[data-hf-copy]');
    if (copyBtn) copyBtn.addEventListener('click', event => {
      event.preventDefault();
      try { require('electron').clipboard.writeText(lastText); copyBtn.textContent = copyBtn.hasAttribute('data-hf-self') ? '已复制' : '已复制，可以贴到 WeLink 发给维护人'; }
      catch { copyBtn.textContent = '复制失败，请打开上面的文件手动复制'; }
    });
    const copyOpen = box.querySelector('[data-hf-copyopen]');
    if (copyOpen) copyOpen.addEventListener('click', event => { event.preventDefault(); void copyOpenWelink(); });
    const fbWelink = box.querySelector('[data-hf-fallback-welink]');
    if (fbWelink) fbWelink.addEventListener('click', event => {
      event.preventDefault();
      if (wl && wl.enabled && wl.cli && !wl.accountMismatch) void sendWelink();
      else void copyOpenWelink();
    });
    const swWelink = box.querySelector('[data-hf-switch-welink]');
    if (swWelink) swWelink.addEventListener('click', event => {
      event.preventDefault();
      if (sending || !(wl && wl.enabled)) return;
      manualMode = 'welink';
      applyWelinkMode();
    });
    const fbIssueCopy = box.querySelector('[data-hf-issue-copyopen]');
    if (fbIssueCopy) fbIssueCopy.addEventListener('click', event => { event.preventDefault(); void copyOpenIssue(); });
    const fbIssueSnapshot = box.querySelector('[data-hf-issue-snapshot]');
    if (fbIssueSnapshot) fbIssueSnapshot.addEventListener('click', event => { event.preventDefault(); void copyOpenIssue(lastIssueSnapshot); });
    const fbIssueForce = box.querySelector('[data-hf-issue-force-retry]');
    if (fbIssueForce) fbIssueForce.addEventListener('click', event => { event.preventDefault(); void submitIssue({ forceRetryAfterUncertain: true }); });
    const retryIssue = box.querySelector('[data-hf-retry-issue]');
    if (retryIssue) retryIssue.addEventListener('click', event => { event.preventDefault(); void retryIssueChannel(); });
    const relogin = box.querySelector('[data-hf-relogin]');
    if (relogin) relogin.addEventListener('click', async event => {
      event.preventDefault();
      relogin.disabled = true; relogin.textContent = '正在打开扫码…';
      try {
        const r = await ipcRenderer.invoke('company-assistant:login', { clean: true });
        if (r && r.ok === false) throw new Error(r.error || '没能开始登录');
        dialog.close();
        window.dispatchEvent(new CustomEvent('hub-pet:open-assistant', { detail: { loginPanel: true } }));
      } catch (error) {
        relogin.disabled = false; relogin.textContent = '重新登录';
        window.__hubToast?.('没能开始重新登录：' + (error?.message || '未知原因') + '。可以到助理页 WeLink 一行点「清除并重新扫码」');
      }
    });
    const again = box.querySelector('[data-hf-new]');
    if (again) again.addEventListener('click', event => {
      event.preventDefault();
      if (sending) return;
      // #521：改发 WeLink 后输入保留在框里，点「再提一条」才清空开新表单。
      dialog.querySelector('[data-hf="desc"]').value = '';
      dialog.querySelector('[data-hf="issue-title"]').value = '';
      shots.clear();
      lastIssueSnapshot = null;
      freshAfterSubmit({ clearMessage: true });
      dialog.querySelector('[data-hf="desc"]').focus();
    });
    const joinNow = box.querySelector('[data-hf-join]');
    if (joinNow) joinNow.addEventListener('click', event => { event.preventDefault(); joinAfterSend(true, 0); });
  }

  async function retryIssueChannel() {
    if (sending) return;
    try { issueSt = await ipcRenderer.invoke('hub-feedback:issue-state', { force: true }); } catch { issueSt = null; }
    if (issueSt && issueSt.enabled && issueSt.canDirectSubmit) {
      manualMode = 'issue';
      applyIssueMode();
    } else if (wl && wl.enabled) {
      applyWelinkMode({ issueUnavailable: true });
    }
  }

  // prefill.description：从错误卡「一键反馈」进来时预填现象、功能区和原始报错，用户可以改了再发。
  async function open(prefill) {
    ensureDialog();
    // 点击那一刻的页面、会话类型和会话（审查 P1-5）：等版本检查期间用户可能切到别的会话，诊断要归到点反馈时的那个。
    let clickCtx;
    try { clickCtx = window.__hubFeedbackContext?.() || {}; } catch { clickCtx = {}; }
    const clickSid = window.__hubFeedbackSessionId?.() || null;
    // 反馈窗没开着、也不在发送中时才查版本（已开着时从报错卡等入口追加内容，不再拦）。
    if (!dialog.open && !sending) {
      const gate = await versionGate.run();
      if (!gate.proceed) return;
      gateInfo = gate.versionGate || null;
    }
    const seq = ++openSeq;
    ctx = clickCtx;
    openSid = clickSid;
    if (gateInfo) ctx = { ...ctx, versionGate: gateInfo };
    // 调用方指明出问题的页面（如首启遮罩 view:'onboarding'，遮罩上读不到工具栏页面）：以它为准（复审 P1-5）。
    if (prefill && typeof prefill.view === 'string' && prefill.view.trim()) ctx = { ...ctx, view: prefill.view.trim(), kind: '' }; // 遮罩上的问题不归当前会话类型
    if (!sending) {
      manualMode = '';
      catTouched = false;
      previewOpen = false;
      lastIssueSnapshot = null;
      uncertainLocked = false;
      submitState.resetAll();
      // 审查 P1-1：每次打开都要重新确认截图；从报错卡等入口带着新内容进来时，上一次留下的截图和这次无关，清掉。
      if (prefill && typeof prefill.description === 'string' && prefill.description.trim()) shots.clear();
      else shots.resetConfirm();
      for (const n of ['send', 'wl-send', 'wl-copy', 'issue-submit', 'mode-switch']) dialog.querySelector(`[data-hf="${n}"]`).hidden = true;
      FOLLOW.hide(dialog);
      dialog.querySelector('[data-hf="send"]').disabled = false;
      dialog.querySelector('[data-hf="send"]').textContent = '发送';
      dialog.querySelector('[data-hf="wl-send"]').textContent = '一键发到 WeLink';
      dialog.querySelector('[data-hf="issue-submit"]').disabled = false;
      dialog.querySelector('[data-hf="issue-submit"]').textContent = '提交到内源 Issue';
      dialog.querySelector('[data-hf="issue-title"]').value = '';
      dialog.querySelector('[data-hf="issue-preview-box"]').hidden = true;
      dialog.querySelector('[data-hf="issue-preview-risk"]').hidden = true;
      dialog.querySelector('[data-hf="preview-toggle"]').textContent = '预览公开内容';
      message('', '');
    }
    dialog.querySelector('[data-hf="group-row"]').hidden = !groups();
    const desc = dialog.querySelector('[data-hf="desc"]');
    const text = prefill && typeof prefill.description === 'string' ? prefill.description.trim() : '';
    if (text && !sending) desc.value = desc.value.trim() && !desc.value.includes(text) ? desc.value.trimEnd() + '\n\n' + text : text;
    if (!sending) {
      const prefillKind = issueCore.detectPrefillKind(desc.value);
      setCategory(issueCore.inferCategory(desc.value, prefillKind === 'normal' ? 'feature' : 'bug'));
      dialog.querySelector('[data-hf="include-errors"]').checked = prefillKind !== 'normal';
      // 从「三大功能共创调研」转过来时带上已拼好的标题（含【调研·…】前缀）与类型。
      if (prefill && prefill.category) setCategory(prefill.category);
      if (prefill && typeof prefill.title === 'string' && prefill.title.trim()) dialog.querySelector('[data-hf="issue-title"]').value = prefill.title.trim().slice(0, 60);
    }
    if (!dialog.open) dialog.showModal();
    desc.focus();
    if (text) { const at = desc.value.indexOf('（可以在这里补一句'); if (at >= 0) desc.setSelectionRange(at, desc.value.indexOf('）', at) + 1); }

    // 停在会话上时，附本会话开发者指标给维护人（缓存读写、命中率、按模型调用、最近报错指纹；renderer/session-health-view.js）。
    // 不阻塞：附带清单先按没有指标显示，指标读到后（最多 2 秒）补进 ctx 再刷新清单；发送时 ctx 里有就带上。
    // 只进给维护人的精简反馈，不进公开 Issue。
    const devSid = ctx.kind ? openSid : null;
    const devTask = devSid && window.__sessionHealth?.devMetrics ? window.__sessionHealth.devMetrics(devSid, { timeoutMs: 2000 }).catch(() => '') : Promise.resolve('');
    const askPreview = () => ipcRenderer.invoke('hub-feedback:preview', { sessionId: openSid, description: desc.value, ...ctx });
    const previewTask = askPreview()
      .then(async p => {
        if (seq !== openSeq) return;
        if (!contactEdited && !sending && p && typeof p.contact === 'string') dialog.querySelector('[data-hf="contact"]').value = p.contact;
        const items = (p && p.items) || [];
        const diag = await diagnosis();
        if (seq !== openSeq) return;
        const rows = items.map(i => `<li>${esc(i.name)}${i.detail ? ' · ' + esc(i.detail) : ''}</li>`)
          .concat(diag ? ['<li>本机 CLI 识别结论 · 每个 CLI 一行（能不能用、用的哪一份），用户目录已隐去</li>'] : [])
          .concat(p && p.chars ? [`<li>合计约 ${Number(p.chars)} 字，不再附日志原文；只有没发出去时才在「下载」里存一份 .md</li>`] : []);
        dialog.querySelector('[data-hf="items"]').innerHTML = rows.join('') || '<li>只有问题描述</li>';
        void refreshOutbox();
      })
      .catch(error => {
        if (seq !== openSeq) return;
        dialog.querySelector('[data-hf="items"]').innerHTML = `<li>整理附带内容失败：${esc(error.message)}</li>`;
      });
    // 指标到了：补进 ctx，再要一次预览刷新附带清单（不挡上面的按钮显示）。
    void devTask.then(metrics => {
      if (seq !== openSeq || !metrics) return null;
      ctx = { ...ctx, devMetrics: metrics };
      return previewTask.then(askPreview).then(p => {
        if (seq !== openSeq || !p) return;
        const item = (p.items || []).find(i => i.name === '本会话开发者指标');
        const list = dialog.querySelector('[data-hf="items"]');
        if (item && list && !/本会话开发者指标/.test(list.textContent)) list.insertAdjacentHTML('beforeend', `<li>${esc(item.name)} · ${esc(item.detail || '')}</li>`);
      });
    }).catch(() => {});

    const [wlRes, issueRes] = await Promise.all([
      ipcRenderer.invoke('hub-feedback:welink-state').catch(() => null),
      ipcRenderer.invoke('hub-feedback:issue-state').catch(() => null),
    ]);
    if (seq !== openSeq) return;
    wl = wlRes;
    issueSt = issueRes;
    await previewTask;
    if (seq !== openSeq) return;

    if (manualMode === 'welink' && wl && wl.enabled) { applyWelinkMode(); return; }
    if (issueSt && issueSt.enabled && issueSt.canDirectSubmit) { applyIssueMode(); return; }
    if (wl && wl.enabled) { applyWelinkMode({ issueUnavailable: !!(issueSt && issueSt.enabled && !issueSt.canDirectSubmit) }); return; }

    applyLegacyMode();
    try {
      const r = await ipcRenderer.invoke('hub-feedback:route');
      if (seq !== openSeq) return;
      via = (r && r.via) || '';
      if (via === 'intranet') dialog.querySelector('[data-hf="to"]').textContent = TO_INTRANET;
      const wrapEl = dialog.querySelector('[data-hf="shots-wrap"]');
      if (wrapEl && via !== 'intranet' && mode === 'legacy') { shots.clear(); wrapEl.hidden = true; }
    } catch { /* 沿用默认文案 */ }
  }

  function applyIssueMode() {
    mode = 'issue';
    const q = name => dialog.querySelector(`[data-hf="${name}"]`);
    q('to').textContent = '公开提交到公司内源项目 Issue，维护人和社区都能看到并跟进';
    q('desc-title').textContent = '反馈内容（自然语言描述即可）';
    q('desc').placeholder = '例如：希望会议伴侣结束后支持一键导出 Word；或遇到什么问题直接写现象即可';
    q('issue-bar').hidden = false;
    q('shots-wrap').hidden = false;
    q('issue-title-wrap').hidden = false;
    q('issue-err-wrap').hidden = false;
    q('contact-wrap').hidden = true;
    q('items-wrap').hidden = true;
    q('send').hidden = true;
    q('wl-copy').hidden = true;
    q('wl-send').hidden = true;
    q('issue-submit').hidden = false;
    shots.setPublic(true);
    q('mode-switch').hidden = !(wl && wl.enabled);
    q('mode-switch').textContent = '仅发维护人（WeLink）';
    if (!sending) void FOLLOW.refresh(dialog);
    updateTroubleshootNotice();
    paintOutbox(outbox);
    if (!sending) message('', '');
    if (previewOpen) void refreshIssuePreview();
  }

  function applyWelinkMode({ issueUnavailable = false } = {}) {
    mode = 'welink';
    const q = name => dialog.querySelector(`[data-hf="${name}"]`);
    FOLLOW.hide(dialog);
    q('to').textContent = `直接发到维护人的 WeLink（账号 ${wl.to}）`;
    q('desc-title').textContent = '遇到了什么问题';
    q('desc').placeholder = '例如：CodeAgent 会话卡片一直不显示回答，后台终端里是有的';
    q('items-title').textContent = 'WeLink 消息里就是这份精简说明（已隐去密钥、口令、邮箱和用户目录），发成功不再往「下载」存文件';
    q('issue-bar').hidden = true;
    q('issue-title-wrap').hidden = true;
    q('issue-err-wrap').hidden = true;
    q('issue-trouble-warn').hidden = true;
    q('contact-wrap').hidden = false;
    q('items-wrap').hidden = false;
    q('send').hidden = true;
    q('issue-submit').hidden = true;
    q('wl-copy').hidden = false;
    q('wl-send').hidden = !wl.cli;
    q('wl-copy').classList.toggle('primary', !wl.cli);
    shots.setPublic(false);
    q('shots-wrap').hidden = false;
    if (issueSt && issueSt.enabled && issueSt.canDirectSubmit) {
      q('mode-switch').hidden = false;
      q('mode-switch').textContent = '改发内源 Issue';
    } else if (issueSt && issueSt.enabled && issueUnavailable) {
      q('mode-switch').hidden = false;
      q('mode-switch').textContent = '重试内源 Issue';
    } else {
      q('mode-switch').hidden = true;
    }
    paintOutbox(outbox);
    if (!sending && wl.cli && wl.accountMismatch) {
      message('warn', `WeLink 命令行还登着旧账号 <b>${esc(wl.accountMismatch.cli)}</b>（电脑上的 WeLink 是 ${esc(wl.accountMismatch.client)}），一键发送会被拒收。<button type="button" class="au-btn small primary" data-hf-relogin>重新登录</button><br>也可以直接点「复制并打开 WeLink」自己发。`);
      return;
    }
    if (!sending && !wl.cli) {
      const webHint = issueUnavailable && issueSt && issueSt.newIssueUrl
        ? `<div class="hf-msg-actions"><button type="button" class="au-btn small" data-hf-issue-copyopen>去网页提交内源 Issue（内容已复制）</button></div>`
        : '';
      const issueWhy = issueUnavailable && issueSt && issueSt.reason ? `${esc(why(issueSt.reason))}；` : '';
      message('info', `${issueWhy}这台电脑没装 welink-cli，点「复制并打开 WeLink」：内容会复制好并打开 WeLink，搜 <b>${esc(wl.to)}</b> 粘贴（Ctrl+V）发送即可。${webHint}`);
      return;
    }
    if (!sending && issueUnavailable && issueSt && issueSt.reason) {
      const webLink = issueSt.newIssueUrl ? ` <a href="#" data-hf-issue-copyopen>去网页提交内源 Issue</a>` : '';
      message('info', `${esc(why(issueSt.reason))}，已自动改走维护人 WeLink。<a href="#" data-hf-retry-issue>重试内源</a>${webLink}`);
    } else if (!sending) {
      message('', '');
    }
  }

  function applyLegacyMode() {
    mode = 'legacy';
    const q = name => dialog.querySelector(`[data-hf="${name}"]`);
    q('shots-wrap').hidden = false;
    FOLLOW.hide(dialog);
    q('desc-title').textContent = '遇到了什么问题';
    q('issue-bar').hidden = true;
    q('issue-title-wrap').hidden = true;
    q('issue-err-wrap').hidden = true;
    q('issue-trouble-warn').hidden = true;
    q('contact-wrap').hidden = false;
    q('items-wrap').hidden = false;
    q('send').hidden = false;
    q('issue-submit').hidden = true;
    q('wl-copy').hidden = true;
    q('wl-send').hidden = true;
    q('mode-switch').hidden = true;
    shots.setPublic(false);
  }

  // 发送前取截图：有图但没勾「已检查不含敏感信息」时提示并返回 null，调用方停下不发。
  function imagesOrStop() {
    const list = shots ? shots.payload() : [];
    if (list === null) {
      message('warn', '附了截图：请先看一眼图里有没有密码、客户资料、内部数据等敏感信息，确认后勾选上方「我已检查截图」再发送');
      shots.focusConfirm();
      return null;
    }
    return list;
  }
  // 发完后截图去哪了，一句话说清（内源公开附上 / 私下送维护人 / 排队补发 / 没送出去）。
  function imagesLine(r) {
    const n = Number(r && r.images) || 0;
    if (!n && !(r && r.imagesDropped)) return '';
    if (r.imagesDropped) return '<br>截图被维护人电脑上的旧版收件机拒收，没送到；文字已送达，需要时可把截图贴到 WeLink 发给维护人。';
    const side = r.imagesSide;
    const up = Number(r.imagesUploaded) || 0;
    const sideCount = n - up;
    const parts = [];
    if (r.via === 'openx-issue' && up) parts.push(`${up} 张截图已公开附在 Issue 里`);
    if (!side) { if (!parts.length) parts.push(`${n} 张截图已一起送达`); }
    else if (side.ok) parts.push(`${sideCount} 张截图已私下送到维护人电脑`);
    else if (side.queued) parts.push(`${sideCount} 张截图这次没送到维护人电脑，已排队自动补发，也可在「我的反馈」里立即重试（原因：${esc(why(side.reason || '未知', '维护人电脑'))}）`);
    else parts.push(`${sideCount} 张截图没送出去：${esc(side.reason || '未知原因')}`);
    return '<br>' + parts.join('，') + '。';
  }

  // 发完之后的按钮状态（Issue #115），规则见 hub-feedback-submit-state.js。
  const submitState = require('./hub-feedback-submit-state').createSubmitState({
    button: name => dialog && dialog.querySelector(`[data-hf="${name}"]`),
    clearBanner: () => message('', ''),
    removeAgain: () => { const again = dialog && dialog.querySelector('[data-hf="msg"] [data-hf-new]'); if (again) again.remove(); },
    // 发完把上一条的公开预览、排查提示一起收掉，免得挂着旧内容。
    onLock: () => {
      previewOpen = false;
      dialog.querySelector('[data-hf="issue-preview-box"]').hidden = true;
      dialog.querySelector('[data-hf="issue-preview-risk"]').hidden = true;
      dialog.querySelector('[data-hf="preview-toggle"]').textContent = '预览公开内容';
      updateTroubleshootNotice();
    },
  });
  const markSubmitted = (name, label) => submitState.lock(name, label);
  function freshAfterSubmit({ clearMessage = false } = {}) {
    if (!dialog || sending) return;
    submitState.reset({ clear: clearMessage });
  }

  function unlockUncertain() {
    if (!uncertainLocked || !dialog) return;
    uncertainLocked = false;
    if (!sending) {
      const btn = dialog.querySelector('[data-hf="issue-submit"]');
      if (btn) { btn.disabled = false; btn.textContent = '提交到内源 Issue'; }
    }
  }

  function issueBusy(on, label) {
    sending = on;
    const btn = dialog.querySelector('[data-hf="issue-submit"]');
    btn.disabled = on || uncertainLocked;
    if (label) btn.textContent = label;
    dialog.querySelector('[data-hf="mode-switch"]').disabled = on;
  }

  function issueInput({ allowEmpty = false } = {}) {
    const desc = dialog.querySelector('[data-hf="desc"]').value;
    if (!allowEmpty && !desc.trim()) {
      message('warn', '请先写一句遇到了什么问题');
      dialog.querySelector('[data-hf="desc"]').focus();
      return null;
    }
    const images = allowEmpty ? [] : imagesOrStop();
    if (!images) return null;
    return {
      images,
      imagesConfirmed: images.length ? shots.confirmed() : false,
      title: dialog.querySelector('[data-hf="issue-title"]').value,
      description: desc,
      category: issueCat,
      includeErrors: !!dialog.querySelector('[data-hf="include-errors"]').checked,
      wantGroup: wantGroup(),
      contact: dialog.querySelector('[data-hf="contact"]').value,
      ...ctx,
    };
  }

  async function submitIssue({ forceRetryAfterUncertain = false } = {}) {
    if (sending) return;
    if (uncertainLocked && !forceRetryAfterUncertain) return;
    const input = issueInput();
    if (!input) return;
    uncertainLocked = false;
    issueBusy(true, '正在提交到内源…');
    const canAutoWelink = !!(wl && wl.enabled && wl.cli && !wl.accountMismatch);
    const shotsNote = input.images.length ? `，含 ${input.images.length} 张截图，每张约多 2–15 秒` : '';
    message('info', canAutoWelink
      ? `正在借本机 Edge 登录态提交到内源 Issue（通常 5–20 秒${shotsNote}），若内源暂不可用将自动改发维护人 WeLink…`
      : `正在借本机 Edge 登录态提交到内源 Issue（通常 5–20 秒${shotsNote}）…`);
    // 只有需要自动回退到 WeLink 私聊时，才在 WeLink 备用正文里附加本机 CLI 识别结论；公开 Issue 绝不带它。
    if (canAutoWelink) {
      const diag = await diagnosis();
      if (diag) input.welinkDescription = require('./harness-view').appendDiagnosis(input.description, diag);
    }
    const onIssueProgress = (_ev, p) => {
      if (!sending || !p || !p.stage) return;
      const isRetryPass = Number(p.passIndex) > 1;
      if (p.stage === 'launching-edge' || p.stage === 'navigating') {
        issueBusy(true, isRetryPass ? '正在切换登录态重试…' : '正在打开内源通道…');
        message('info', isRetryPass
          ? '正在切换登录方式重试内源 Issue…'
          : (canAutoWelink
            ? '正在借本机 Edge 登录态打开公司内源（失败时将自动改发维护人 WeLink）…'
            : '正在借本机 Edge 登录态打开公司内源…'));
      } else if (p.stage === 'checking-login') {
        issueBusy(true, '正在核对内源登录…');
        message('info', isRetryPass ? '正在核对切换后的内源登录状态…' : '正在核对本机内源登录状态…');
      } else if (p.stage === 'uploading-images') {
        // 附图（#927）：每张最多等 15 秒，传不上的会改为私下送维护人，不影响建单。
        issueBusy(true, '正在上传截图…');
        message('info', `登录态已确认，正在把 ${Number(p.count) || input.images.length} 张截图传到内源（每张最多 15 秒，传不上的会改为私下送给维护人）…`);
      } else if (p.stage === 'writing') {
        issueBusy(true, '正在创建内源 Issue…');
        message('info', '登录态已确认，正在向公司内源创建 Issue…');
      } else if (p.stage === 'fallback-welink') {
        issueBusy(true, '正在改发 WeLink…');
        message('info', '内源暂不可用，正在自动改发维护人 WeLink…');
      }
    };
    if (typeof ipcRenderer.on === 'function') ipcRenderer.on('hub-feedback:issue-progress', onIssueProgress);
    let r;
    try {
      r = await ipcRenderer.invoke('hub-feedback:issue-submit', { ...input, autoFallbackWelink: true, forceRetryAfterUncertain: !!forceRetryAfterUncertain });
    } catch (error) {
      r = { ok: false, reason: error.message };
    } finally {
      if (typeof ipcRenderer.removeListener === 'function') ipcRenderer.removeListener('hub-feedback:issue-progress', onIssueProgress);
    }
    if (r && r.uncertain) {
      uncertainLocked = true;
      issueBusy(false, '待核实，勿重复提交');
    } else {
      uncertainLocked = false;
      issueBusy(false, r && r.ok ? '已提交' : '提交到内源 Issue');
    }

    if (r && r.ok && r.via === 'openx-issue') {
      lastIssueSnapshot = null;
      const viewLink = safeExternalUrl(r.webUrl)
        ? ` <button type="button" class="au-btn small primary" data-hf-url="${esc(r.webUrl)}">在浏览器查看</button>`
        : '';
      message('ok', `已提交到公司内源 Issue <b>#${esc(r.iid)}</b>，可在「我的反馈」随时查看跟进。${viewLink} <button type="button" class="au-btn small" data-hf-new>再提一条</button>${imagesLine(r)}`);
      dialog.querySelector('[data-hf="desc"]').value = '';
      dialog.querySelector('[data-hf="issue-title"]').value = '';
      shots.clear();
      markSubmitted();
      joinAfterSend(input.wantGroup);
      void FOLLOW.afterSubmit(dialog, 'feedback'); // 提交成功后才关注；失败只记主进程日志，不打扰
      return;
    }

    if (r && r.ok && r.via === 'welink-fallback') {
      lastText = r.text || '';
      lastIssueSnapshot = { text: r.text || '', title: r.title || '', url: r.fallbackNewIssueUrl || '' };
      const webLink = r.fallbackNewIssueUrl
        ? ` <button type="button" class="au-btn small" data-hf-issue-snapshot>去网页补提内源 Issue</button>`
        : '';
      message('ok', `内源 Issue 暂未提交（${esc(r.issueReason || '内源暂不可用')}），已自动改发维护人 WeLink（${esc(r.to)}）${r.parts > 1 ? `，分 ${r.parts} 条` : ''}，反馈不会丢失。标题和正文已保留，改动内容或重新打开后可再提交到内源。${imagesLine(r)}<div class="hf-msg-actions">${webLink}<button type="button" class="au-btn small" data-hf-new>再提一条</button></div>`);
      // #521：Issue 没真正提交成功，标题与正文留在框里（只有 openx-issue 成功才清空）；按钮写「已改发 WeLink」不写「已提交」。
      markSubmitted('issue-submit', '已改发 WeLink');
      shots.clear(); // 截图已随 WeLink 私下送出：清掉，免得之后补提内源时再公开一遍
      joinAfterSend(input.wantGroup);
      return;
    }

    if (r && r.code === 'public-risk') {
      const swBtn = wl && wl.enabled
        ? `<button type="button" class="au-btn small primary" data-hf-switch-welink>改发维护人 WeLink（不公开）</button>`
        : '';
      message('warn', `${esc(r.reason || '内容含不适合公开发布的信息，请修改后再试')}<div class="hf-msg-actions">${swBtn}</div>`);
      return;
    }

    lastText = (r && r.text) || '';
    if (r && r.uncertain) {
      const listBtn = safeExternalUrl(r.issuesUrl || issueSt?.issuesUrl)
        ? `<button type="button" class="au-btn small primary" data-hf-url="${esc(r.issuesUrl || issueSt?.issuesUrl)}">查看内源 Issue 列表</button>`
        : '';
      const wlBtn = wl && wl.enabled
        ? `<button type="button" class="au-btn small" data-hf-fallback-welink>手动改发维护人 WeLink</button>`
        : '';
      const retryBtn = `<button type="button" class="au-btn small" data-hf-issue-force-retry>已确认未创建，再试一次</button>`;
      message('warn', `提交请求已发出，但未收到内源确认回执（${esc(why(r.reason || '响应超时'))}）。为避免重复未自动改发，请先确认是否已创建。<div class="hf-msg-actions">${listBtn}${wlBtn}${retryBtn}</div>${savedLine(r)}`);
      return;
    }

    // 审查 Codex P1：按本次自动回退 WeLink 的实际结果给兜底按钮，避免把已失败的自动发送再点一遍。
    const wf = r && r.welinkFallback;
    const wfNote = wf && !wf.ok && wf.reason ? `<br>自动改发 WeLink 也未成功：${esc(wf.reason)}` : '';
    const reloginBtn = wf && (wf.accountMismatch || wf.gateway)
      ? '<button type="button" class="au-btn small" data-hf-relogin>重新登录 WeLink 命令行</button>'
      : '';
    let wlBtn = '';
    if (wl && wl.enabled && !(wf && wf.selfSend)) {
      if (wf && !wf.ok) {
        wlBtn = '<button type="button" class="au-btn small primary" data-hf-copyopen>复制并打开 WeLink</button>';
      } else {
        const wlBtnLabel = wl.cli && !wl.accountMismatch ? '一键改发维护人 WeLink' : '复制并打开 WeLink';
        wlBtn = `<button type="button" class="au-btn small primary" data-hf-fallback-welink>${wlBtnLabel}</button>`;
      }
    }
    const webBtn = `<button type="button" class="au-btn small" data-hf-issue-copyopen>去网页提交内源 Issue（内容已复制）</button>`;
    const copyLink = lastText ? ' <a href="#" data-hf-copy>仅复制内容</a>' : '';
    message('bad', `没能提交到内源 Issue：${esc(why((r && r.reason) || '未知原因'))}${wfNote}<div class="hf-msg-actions">${wlBtn}${reloginBtn}${webBtn}${copyLink}</div>${savedLine(r)}`);
  }

  async function copyOpenIssue(snapshot = null) {
    if (sending) return;
    let payload;
    let want = false;
    if (snapshot && snapshot.text) {
      payload = { snapshotText: snapshot.text, snapshotTitle: snapshot.title || '', snapshotUrl: snapshot.url || '' };
    } else {
      const input = issueInput();
      if (!input) return;
      payload = input;
      want = input.wantGroup;
    }
    issueBusy(true, '正在复制…');
    let r;
    try { r = await ipcRenderer.invoke('hub-feedback:issue-copy-open', payload); }
    catch (error) { r = { ok: false, reason: error.message }; }
    issueBusy(false, '提交到内源 Issue');
    if (r && r.code === 'public-risk') {
      const swBtn = wl && wl.enabled
        ? `<button type="button" class="au-btn small primary" data-hf-switch-welink>改发维护人 WeLink（不公开）</button>`
        : '';
      message('warn', `${esc(r.reason || '内容含不适合公开发布的信息')}<div class="hf-msg-actions">${swBtn}</div>`);
      return;
    }
    lastText = (r && r.text) || '';
    if (!r || !r.copied) {
      message('bad', `复制没成功：${esc((r && r.reason) || '剪贴板被占用')}。${lastText ? '<a href="#" data-hf-copy>再复制一次</a>，' : ''}或打开下面的文件手动复制。${savedLine(r)}`);
      return;
    }
    const opened = r.opened ? '已打开公司内源新建 Issue 页面' : `没能自动打开浏览器（${esc(r.openReason || '未知原因')}），请手动打开内源页面`;
    const joinBtn = want && groups() ? ' <button type="button" class="au-btn small primary" data-hf-join>发完了，去入群</button>' : '';
    message('ok', `已复制公开反馈正文，${opened}。在页面粘贴（Ctrl+V）确认提交即可。${joinBtn}${imagesLine(r)}${savedLine(r)}`);
    if (r.images) shots.clear(); // 截图已私下送出，再点不会重复送
  }

  function welinkBusy(on, btnName, label) {
    sending = on;
    for (const n of ['wl-send', 'wl-copy']) dialog.querySelector(`[data-hf="${n}"]`).disabled = on;
    dialog.querySelector('[data-hf="mode-switch"]').disabled = on;
    if (btnName) dialog.querySelector(`[data-hf="${btnName}"]`).textContent = label;
  }
  function welinkInput() {
    const desc = dialog.querySelector('[data-hf="desc"]').value;
    if (!desc.trim()) { message('warn', '请先写一句遇到了什么问题'); dialog.querySelector('[data-hf="desc"]').focus(); return null; }
    const images = imagesOrStop();
    if (!images) return null;
    return { description: desc, contact: dialog.querySelector('[data-hf="contact"]').value, wantGroup: wantGroup(), images, imagesConfirmed: images.length ? shots.confirmed() : false, ...ctx };
  }
  const savedLine = r => r && r.savedTo ? `<br><small>反馈内容存在：<span class="hf-path">${esc(r.savedTo)}</span> <a href="#" data-hf-open="${esc(r.savedTo)}">打开所在文件夹</a></small>` : '';
  async function sendWelink() {
    if (sending) return;
    const input = welinkInput(); if (!input) return;
    welinkBusy(true, 'wl-send', '正在发送…');
    input.description = require('./harness-view').appendDiagnosis(input.description, await diagnosis());
    message('info', input.images.length
      ? `正在用 welink-cli 发到维护人的 WeLink，发完再把 ${input.images.length} 张截图经公司内网送到维护人电脑（最多约 20 秒）…`
      : '正在用 welink-cli 发到维护人的 WeLink…');
    let r;
    try { r = await ipcRenderer.invoke('hub-feedback:welink-send', input); } catch (error) { r = { ok: false, reason: error.message }; }
    welinkBusy(false, 'wl-send', r && r.ok ? '已发送' : '一键发到 WeLink');
    if (r && r.selfSend) {
      lastText = r.text || '';
      message('warn', `${esc(r.reason)} <a href="#" data-hf-copy data-hf-self>复制内容</a>${savedLine(r)}`);
      return;
    }
    if (r && r.ok) {
      message('ok', `已发到维护人的 WeLink（${esc(r.to)}）${r.parts > 1 ? `，分 ${r.parts} 条` : ''}，在你的 WeLink 聊天记录里也能看到。${savedLine(r)}` + ' <button type="button" class="au-btn small" data-hf-new>再提一条</button>' + imagesLine(r));
      dialog.querySelector('[data-hf="desc"]').value = '';
      shots.clear();
      markSubmitted('wl-send', '已发送');
      joinAfterSend(input.wantGroup);
      return;
    }
    lastText = (r && r.text) || '';
    const fallback = `${lastText ? ' <a href="#" data-hf-copy>复制内容</a> ·' : ''} <a href="#" data-hf-copyopen>复制并打开 WeLink</a>（粘贴发给 <b>${esc(wl.to)}</b>）`;
    if (r && r.accountMismatch) {
      message('bad', `WeLink 命令行还登着旧账号 <b>${esc(r.accountMismatch.cli)}</b>（电脑上的 WeLink 是 ${esc(r.accountMismatch.client)}），这条反馈发不出去。<button type="button" class="au-btn small primary" data-hf-relogin>重新登录</button><br>不想现在登录：${fallback}${savedLine(r)}`);
      return;
    }
    const relogin = r && r.gateway ? ' <button type="button" class="au-btn small" data-hf-relogin>重新登录 WeLink 命令行</button>' : '';
    message('bad', `没发出去：${esc((r && r.reason) || '未知原因')}${relogin}<br>改用：${fallback}${savedLine(r)}`);
  }
  async function copyOpenWelink() {
    if (sending) return;
    const input = welinkInput(); if (!input) return;
    welinkBusy(true, 'wl-copy', '正在复制…');
    input.description = require('./harness-view').appendDiagnosis(input.description, await diagnosis());
    let r;
    try { r = await ipcRenderer.invoke('hub-feedback:welink-copy-open', input); } catch (error) { r = { ok: false, reason: error.message }; }
    welinkBusy(false, 'wl-copy', '复制并打开 WeLink');
    lastText = (r && r.text) || '';
    if (!r || !r.copied) {
      message('bad', `复制没成功：${esc((r && r.reason) || '剪贴板被占用')}。${lastText ? '<a href="#" data-hf-copy>再复制一次</a>，' : ''}或打开下面的文件手动复制。${savedLine(r)}`);
      return;
    }
    const opened = r.opened ? '已打开 WeLink' : `WeLink 没能自动打开（${esc(r.openReason || '未知原因')}），请自己打开 WeLink`;
    const joinBtn = input.wantGroup && groups() ? ' <button type="button" class="au-btn small primary" data-hf-join>发完了，去入群</button>' : '';
    message('ok', `已复制反馈内容，${opened}。在 WeLink 里搜 <b>${esc(r.to)}</b>，打开对话后粘贴（Ctrl+V）发送。${joinBtn}${imagesLine(r)}${savedLine(r)}`);
    if (r.images) shots.clear();
  }
  const groups = () => window.__hubUserGroups || null;
  const wantGroup = () => { const box = dialog && dialog.querySelector('[data-hf="group"]'); return !!(box && groups() && !box.closest('[hidden]') && box.checked); };
  function joinAfterSend(want, delayMs = 1200) {
    if (!want || !groups()) return;
    setTimeout(() => { try { if (dialog.open) dialog.close(); groups().joinNow(); } catch (error) { window.__hubToast?.('没能打开用户群：' + (error?.message || '未知原因')); } }, delayMs);
  }

  async function send() {
    if (sending) return;
    const desc = dialog.querySelector('[data-hf="desc"]').value;
    if (!desc.trim()) { message('warn', '请先写一句遇到了什么问题'); dialog.querySelector('[data-hf="desc"]').focus(); return; }
    const images = imagesOrStop();
    if (!images) return;
    sending = true;
    const btn = dialog.querySelector('[data-hf="send"]');
    btn.disabled = true; btn.textContent = '正在发送…';
    message('info', (via === 'intranet' ? '正在发给维护人（公司内网）' : '正在发送') + (images.length ? `，含 ${images.length} 张截图…` : '…'));
    const onProgress = (_e, p) => { if (p && p.phase === 'intranet') message('info', '正在发给维护人（公司内网）…'); };
    ipcRenderer.on('hub-feedback:progress', onProgress);
    let r;
    const full = require('./harness-view').appendDiagnosis(desc, await diagnosis());
    const want = wantGroup();
    try { r = await ipcRenderer.invoke('hub-feedback:send', { description: full, contact: dialog.querySelector('[data-hf="contact"]').value, wantGroup: want, images, imagesConfirmed: images.length ? shots.confirmed() : false, ...ctx }); }
    catch (error) { r = { ok: false, reason: error.message }; }
    finally { ipcRenderer.removeListener('hub-feedback:progress', onProgress); }
    sending = false;
    if (r && r.ok) {
      message('ok', `${r.via === 'intranet' ? '已发给维护人（公司内网）' : '已发送'}，反馈编号 <b>${esc(r.id)}</b>。维护人会根据附带的说明排查。 <button type="button" class="au-btn small" data-hf-new>再提一条</button>${imagesLine(r)}`);
      dialog.querySelector('[data-hf="desc"]').value = '';
      shots.clear();
      markSubmitted('send', '已发送');
      joinAfterSend(want);
      return;
    }
    lastText = (r && r.text) || '';
    const copy = lastText ? ` <a href="#" data-hf-copy>复制内容</a>` : '';
    if (r && r.queued) {
      const where = r.savedTo ? `<br>同样的内容也存到了：<span class="hf-path">${esc(r.savedTo)}</span> <a href="#" data-hf-open="${esc(r.savedTo)}">打开所在文件夹</a>` : '';
      void refreshOutbox();
      message('warn', `这次没送到维护人电脑，已存好，会自动补发（每 10 分钟试一次，最多保留 30 天）${r.images ? `，${Number(r.images)} 张截图一起排队` : ''}。${where}<br>着急的话可以${copy || '把上面的文件'}贴到 WeLink 发给维护人。<br><small>原因：${esc(why(r.reason || '未知', '维护人电脑'))}</small> <button type="button" class="au-btn small" data-hf-new>再提一条</button>`);
      dialog.querySelector('[data-hf="desc"]').value = '';
      shots.clear();
      markSubmitted('send', '已存好');
      return;
    }
    btn.disabled = false; btn.textContent = '重新发送';
    const saved = r && r.savedTo ? `<br>同样的内容已存到：<span class="hf-path">${esc(r.savedTo)}</span> <a href="#" data-hf-open="${esc(r.savedTo)}">打开所在文件夹</a>${copy}，可以手动发给维护人。` : '';
    message('bad', `没发出去：${esc((r && r.reason) || '未知原因')}${saved}`);
  }

  // 我的反馈：一屏分页展示已送达 / 排队中 / 没发出去；内源 Issue 支持直接点徽章跳浏览器查看回复。
  let mineDialog = null, minePage = 1;
  const STATUS = { delivered: ['已送达', 'ok'], queued: ['排队中', 'warn'], failed: ['没发出去', 'bad'], expired: ['已放弃', 'bad'] };
  const mineCss = `
  #hub-feedback-mine{width:min(880px,calc(100vw - 48px));max-width:880px}
  #hub-feedback-mine .hfm-sum{color:var(--fg-muted,#6b7080);font-size:12px;margin-bottom:10px}
  #hub-feedback-mine .hfm-list{height:min(56vh,calc(100vh - 230px));overflow:hidden}
  #hub-feedback-mine .hfm-list[data-empty]{height:auto}
  #hub-feedback-mine .hfm-row{height:58px;box-sizing:border-box;padding:7px 2px;border-bottom:1px solid var(--border-subtle,#e3e7ee);overflow:hidden}
  #hub-feedback-mine .hfm-top{display:flex;gap:10px;align-items:center;font-size:13px;white-space:nowrap}
  #hub-feedback-mine .hfm-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}
  #hub-feedback-mine .hfm-tag{flex:none;font-size:11px;padding:0 7px;border-radius:9px;line-height:18px;border:1px solid currentColor;text-decoration:none}
  #hub-feedback-mine .hfm-tag.ok{color:var(--success,#2f8a4c)} #hub-feedback-mine .hfm-tag.warn{color:var(--warning,#b66a12)} #hub-feedback-mine .hfm-tag.bad{color:var(--danger,#c0392b)}
  #hub-feedback-mine .hfm-tag.fix{color:var(--brand,#3478f6)}
  #hub-feedback-mine .hfm-issue-link{cursor:pointer} #hub-feedback-mine .hfm-issue-link:hover{background:var(--brand-tint)}
  #hub-feedback-mine .hfm-sub{font-size:11px;color:var(--fg-muted,#6b7080);margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #hub-feedback-mine .hfm-pages{display:flex;justify-content:space-between;align-items:center;margin-top:10px;font-size:12px}
  #hub-feedback-mine .hfm-pages[hidden]{display:none}`;
  function ensureMine() {
    if (mineDialog) return mineDialog;
    const style = document.createElement('style'); style.textContent = mineCss; document.head.appendChild(style);
    mineDialog = document.createElement('dialog');
    mineDialog.className = 'app-update-dialog'; mineDialog.id = 'hub-feedback-mine'; mineDialog.setAttribute('aria-label', '我的反馈');
    mineDialog.innerHTML = `
      <div class="au-head"><div class="au-title"><strong>我的反馈</strong><span>这台电脑上提交过的一键反馈，以及它们现在到哪儿了</span></div>
        <button type="button" class="au-close" data-hfm="close" title="关闭">✕</button></div>
      <div class="au-body"><div class="hfm-sum" data-hfm="sum">正在读取…</div><div class="hfm-list" data-hfm="list"></div>
        <div class="hfm-pages"><button type="button" class="au-btn" data-hfm="prev">上一页</button><span data-hfm="page"></span><button type="button" class="au-btn" data-hfm="next">下一页</button></div></div>
      <div class="au-foot"><button type="button" class="au-btn" data-hfm="retry" hidden>立即重试排队的</button><button type="button" class="au-btn" data-hfm="new">再提一条</button><button type="button" class="au-btn primary" data-hfm="done">关闭</button></div>`;
    document.body.appendChild(mineDialog);
    const m = name => mineDialog.querySelector(`[data-hfm="${name}"]`);
    m('close').addEventListener('click', () => mineDialog.close());
    m('done').addEventListener('click', () => mineDialog.close());
    m('new').addEventListener('click', () => { mineDialog.close(); void open(); });
    m('prev').addEventListener('click', () => void loadMine(minePage - 1));
    m('next').addEventListener('click', () => void loadMine(minePage + 1));
    m('list').addEventListener('click', event => {
      const a = event.target.closest && event.target.closest('[data-hfm-url]');
      if (!a) return;
      event.preventDefault();
      openExternal(a.dataset.hfmUrl);
    });
    m('retry').addEventListener('click', async () => {
      const b = m('retry'); b.disabled = true; b.textContent = '正在重试…';
      try { await ipcRenderer.invoke('hub-feedback:retry'); } catch { /* 结果看列表 */ }
      b.disabled = false; b.textContent = '立即重试排队的'; void refreshOutbox(); await loadMine(minePage);
    });
    return mineDialog;
  }
  async function loadMine(page = 1) {
    const m = name => mineDialog.querySelector(`[data-hfm="${name}"]`);
    m('list').removeAttribute('data-empty');
    const size = Math.max(1, Math.floor(m('list').clientHeight / 58) || 6);
    let r = null;
    try { r = await ipcRenderer.invoke('hub-feedback:mine', { page, pageSize: size }); } catch (error) { r = { ok: false, error: error.message }; }
    if (!r || !r.ok) { m('sum').textContent = '读取失败：' + ((r && r.error) || '未知原因'); return; }
    minePage = r.page;
    const c = r.counts || {};
    m('sum').textContent = r.total ? `共 ${r.total} 条 · 已送达 ${c.delivered || 0} · 排队中 ${c.queued || 0}${c.fixed ? ` · 已修 ${c.fixed}` : ''}` : '这台电脑上还没有提交过一键反馈';
    m('retry').hidden = !c.queued;
    m('list').innerHTML = r.items.map(x => {
      const [label, tone] = STATUS[x.status] || ['未知', 'warn'];
      const whenText = x.createdAt ? new Date(x.createdAt).toLocaleString() : '';
      const safeUrl = safeExternalUrl(x.issueUrl);
      const issueBadge = x.via === 'openx-issue' && x.issueIid
        ? (safeUrl ? `<a href="#" class="hfm-tag fix hfm-issue-link" data-hfm-url="${esc(safeUrl)}" title="在浏览器打开内源 Issue 查看回复">Issue #${esc(x.issueIid)}</a>`
          : `<span class="hfm-tag fix">Issue #${esc(x.issueIid)}</span>`)
        : '';
      const sub = x.status === 'delivered' && x.via === 'openx-issue'
        ? (x.issueIid ? `${whenText} · 已提交到公司内源 Issue #${x.issueIid}` : `${whenText} · ${x.receiptId || '已复制到内源网页'}`)
        : x.status === 'delivered' && x.via === 'welink'
          ? `${whenText} · ${x.receiptId === 'WeLink' ? '已发到维护人 WeLink' : x.receiptId}`
          : x.status === 'delivered'
            ? `${whenText} · 收件编号 ${x.receiptId}${x.via === 'aliyun' ? '（阿里云）' : ''}`
            : `${whenText}${x.reason ? ' · ' + why(x.reason, '收件服务') : ''}`;
      return `<div class="hfm-row"><div class="hfm-top"><span class="hfm-title">${esc(x.summary || '（没有描述）')}</span>`
        + `${issueBadge}${x.fixedIn ? `<span class="hfm-tag fix">已修于 v${esc(x.fixedIn)}</span>` : ''}<span class="hfm-tag ${tone}">${label}</span></div>`
        + `<div class="hfm-sub" title="${esc(sub)}">${esc(sub)}</div></div>`;
    }).join('');
    m('page').textContent = `第 ${r.page} / ${Math.max(1, Math.ceil(r.total / r.pageSize))} 页`;
    m('prev').disabled = r.page <= 1; m('next').disabled = r.page * r.pageSize >= r.total;
    // 空列表收起高度；只有一页时不显示置灰的翻页条。
    m('list').toggleAttribute('data-empty', !r.total);
    mineDialog.querySelector('.hfm-pages').hidden = r.total <= r.pageSize;
  }
  async function openMine() { ensureMine(); if (!mineDialog.open) mineDialog.showModal(); await loadMine(1); }

  function addMenuEntry() {
    const menu = document.getElementById('options-menu');
    if (!menu || document.getElementById('options-feedback')) return;
    const item = document.createElement('div');
    item.className = 'options-item'; item.id = 'options-feedback'; item.textContent = '💬 一键反馈';
    item.addEventListener('click', () => { menu.style.display = 'none'; void open(); });
    const mineItem = document.createElement('div');
    mineItem.className = 'options-item'; mineItem.id = 'options-feedback-mine'; mineItem.textContent = '📋 我的反馈';
    mineItem.addEventListener('click', () => { menu.style.display = 'none'; void openMine(); });
    const update = document.getElementById('options-check-update');
    if (update) update.after(item, mineItem); else menu.append(item, mineItem);
    addGroupEntry();
  }
  function addGroupEntry() {
    const menu = document.getElementById('options-menu');
    const feedback = document.getElementById('options-feedback');
    if (!menu || !feedback || !groups() || document.getElementById('options-join-group')) return;
    if (!document.getElementById('hub-feedback-menu-style')) {
      const style = document.createElement('style'); style.id = 'hub-feedback-menu-style';
      style.textContent = '#options-join-group .options-sub { font-size: 11px; line-height: 1.4; margin-top: 2px; color: var(--fg-muted, #6b7080); white-space: normal; }';
      document.head.appendChild(style);
    }
    const item = document.createElement('div');
    item.className = 'options-item'; item.id = 'options-join-group';
    item.title = '用本机登录的 WeLink 账号直接加入 AI HUB-H 用户群';
    item.innerHTML = '👥 一键入群<div class="options-sub">用着有疑问、想交流用法？建议进用户群和大家聊</div>';
    item.addEventListener('click', () => {
      menu.style.display = 'none';
      try { groups().joinNow(); } catch (error) { window.__hubToast?.('没能打开用户群：' + (error?.message || '未知原因')); }
    });
    feedback.after(item);
    new MutationObserver(() => {
      const fb = document.getElementById('options-feedback');
      if (fb && item.isConnected && fb.nextElementSibling !== item) fb.after(item);
    }).observe(menu, { childList: true });
  }

  let outbox = null, marker = null, retrying = false;
  const when = ms => { const d = new Date(ms); return `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  function paintOutbox(st, note = '') {
    outbox = st;
    const hideOutbox = !!(wl && wl.enabled) || mode === 'issue';
    const pending = st && st.ok && !hideOutbox ? Number(st.pending) || 0 : 0;
    const footer = document.getElementById('hub-system-footer');
    if (pending && !marker && footer) {
      marker = document.createElement('button'); marker.type = 'button'; marker.id = 'hub-feedback-outbox-marker';
      marker.addEventListener('click', () => void open()); footer.append(marker);
    }
    if (marker) {
      if (!pending) { marker.remove(); marker = null; }
      else { marker.textContent = `反馈待发 ${pending}`; marker.title = `${pending} 条反馈还没送到维护人电脑，点开看原因、立即重试`; }
    }
    if (!dialog) return;
    const box = dialog.querySelector('[data-hf="outbox"]');
    if (!pending && !note) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    box.innerHTML = pending
      ? `<div class="au-msg warn hf-outbox">还有 <b>${pending}</b> 条反馈没送到维护人电脑${st.oldestQueuedAt ? `（最早一条 ${esc(when(st.oldestQueuedAt))} 存的）` : ''}，`
        + `每 ${Number(st.retryEveryMin) || 10} 分钟自动补发，最多保留 ${Number(st.maxAgeDays) || 30} 天。`
        + `${st.reason ? `<br>原因：${esc(why(st.reason, '维护人电脑'))}` : ''}${note ? `<br>${esc(note)}` : ''}`
        + `<button type="button" class="au-btn" data-hf="retry"${retrying ? ' disabled' : ''}>${retrying ? '正在重试…' : '立即重试'}</button></div>`
      : `<div class="au-msg ok hf-outbox">${esc(note)}</div>`;
    const btn = box.querySelector('[data-hf="retry"]');
    if (btn) btn.addEventListener('click', () => void retryOutbox());
  }
  async function refreshOutbox() {
    try { paintOutbox(await ipcRenderer.invoke('hub-feedback:status')); } catch { /* 下一轮再读 */ }
  }
  async function retryOutbox() {
    if (retrying) return;
    retrying = true; paintOutbox(outbox);
    let r = null;
    try { r = await ipcRenderer.invoke('hub-feedback:retry'); } catch (error) { r = { ok: false, error: error.message }; }
    retrying = false;
    if (!r || !r.ok) return paintOutbox(outbox, `重试出错：${(r && r.error) || '未知原因'}`);
    const sent = Number(r.flushResult && r.flushResult.sent) || 0;
    paintOutbox(r, sent ? `已补发 ${sent} 条。` : (r.diag && r.diag.ok ? '维护人电脑连得上，但这一轮没有送出，稍后会再试。' : ''));
  }

  addMenuEntry();
  void ipcRenderer.invoke('hub-feedback:welink-state').then(st => { wl = st; paintOutbox(outbox); }).catch(() => {}).finally(() => void refreshOutbox());
  setInterval(() => void refreshOutbox(), 60 * 1000);
  window.__hubFeedback = { open, refreshOutbox, openMine, addGroupEntry };
})();
