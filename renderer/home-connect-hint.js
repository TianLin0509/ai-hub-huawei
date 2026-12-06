'use strict';
// 主页「还没连上 AI」提示行与新用户的连接状态行（2026-11-27 主页工作台）。
// 「连接你的 AI」大卡已挪到账号页「连接与安装」；主页只在真的没有能用的模型时出一行，就地粘 key 保存，
// 配好后自动消失。判断「有没有能用的模型」复用新同事引导第二步的同一套逻辑（core/first-steps.js computeSteps），
// 保存复用「用 API key 开始」同一个接口（api-gateway:save / api-gateway:adopt），不另起一套。
// 只在启动、相关配置变化、窗口回到前台时读一次，不加定时器。

// 第一次配 key 时三种会话一起切到 API 网关（和 renderer/api-gateway-welcome.js 一致）。
const GATEWAY_KINDS = Object.freeze(['claude', 'codex', 'deepseek-acp']);
const KIND_NAMES = Object.freeze({ codeagent: 'CodeAgent', claude: 'Claude Code', codex: 'Codex', dsh: 'DSH', gemini: 'Antigravity' });

// 输入都是现有接口的返回值；返回主页要画的东西。
//   ready=null 表示还在检查（这时什么都不画，免得一闪而过）。
//   poolKnown=false：号池接口读失败（personal 不是「没有」而是「不知道」）；gatewayKnown=false：网关配置读失败。
function connectView({ providers = null, personal = null, gateway = null, found = [], isCompany = true, poolKnown = true, gatewayKnown = true, computeSteps }) {
  const unknown = { ready: null, line: '', hint: null };
  if (!Array.isArray(providers) || typeof computeSteps !== 'function') return unknown;
  // 读不准就不下结论：装了 CodeAgent 但号池读失败、公司版读不到网关配置时，不画「还没连上 AI」，也不给没地址可存的输入框。
  const codeagentInstalled = providers.some(p => p && p.id === 'codeagent' && p.installed);
  const model = computeSteps({ providers, personal, gateway, isCompany }).steps[1];
  const installed = providers.filter(p => p && p.installed).map(p => KIND_NAMES[p.id] || p.name || p.id);
  if (model.status !== 'ok' && ((codeagentInstalled && !poolKnown) || (isCompany && !gatewayKnown))) return unknown;
  if (model.status === 'ok') {
    const via = model.chosen && model.chosen.via ? model.chosen.via : '';
    const parts = [];
    if (installed.length) parts.push(`${installed.join('、')} 已安装`);
    if (gateway && gateway.keySet) parts.push('部门 API key 已连接');
    else if (!installed.length && via) parts.push(`${via} 可用`);
    return { ready: true, line: parts.join(' · '), hint: null };
  }
  const canPasteKey = !!isCompany && !(gateway && gateway.keySet);
  return {
    ready: false,
    line: '',
    hint: {
      mode: canPasteKey ? 'api-key' : 'fix',
      text: canPasteKey ? '还没连上 AI。粘贴部门发的 API key 就能用' : '还没连上 AI。',
      detail: String(model.detail || ''),
      found: canPasteKey ? (Array.isArray(found) ? found.slice(0, 1) : []) : [],
    },
  };
}

function escapeText(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function hintHtml(hint, { busy = false, error = '', draft = '', collapsed = false, failed = false } = {}) {
  const esc = escapeText;
  // 没连上 AI 时这是主页的第一件事（2026-12-06 Wave 3b）：升格为一张主引导卡（标题 + 一句说明 + 主按钮「去连接」），
  // 点「去连接」就地展开输入框；同时主页活动卡先收起（样式见 styles/issue-reward.css），连上后提示消失、活动卡自动回来。
  if (collapsed) {
    const sub = hint.mode === 'api-key' ? '还没连上 AI。粘贴部门发的 API key，或在「账号」里登录，就能新建会话。' : `还没连上 AI。${hint.detail || '点「去连接」看看还差哪一步。'}`;
    return '<span class="home-connect-dot" aria-hidden="true"></span>'
      + '<span class="home-connect-copy"><strong class="home-connect-title">先连上 AI，很快就能开始</strong>'
      + `<span class="home-connect-text">${esc(sub)}</span></span>`
      + `<button type="button" class="home-connect-go" data-home-connect="expand" title="${esc(hint.detail)}">去连接 ›</button>`;
  }
  let html = `<span class="home-connect-text">${esc(hint.text)}</span>`;
  if (hint.mode === 'api-key') {
    html += `<span class="home-connect-info" tabindex="0" role="img" aria-label="${esc(hint.detail)}" title="${esc(hint.detail)}">ⓘ</span>`
      + `<input class="home-connect-key" type="password" name="home-api-key" placeholder="sk- 开头的 key" value="${esc(draft)}" spellcheck="false" autocomplete="off" aria-label="部门 API key"${error ? ' aria-invalid="true"' : ''}>`
      + `<button type="button" class="home-connect-save" data-home-connect="save"${busy ? ' disabled' : ''}>${busy ? '正在验证…' : failed ? '重试' : '保存并继续'}</button>`;
    for (const f of hint.found) {
      html += `<button type="button" class="home-connect-alt" data-home-connect="adopt" data-id="${esc(f.id)}"${busy ? ' disabled' : ''} title="检测到你在「${esc(f.source)}」里用过这个 key">用检测到的 key ${esc(f.masked || '')}</button>`;
    }
    html += '<button type="button" class="home-connect-more" data-home-connect="accounts">其他方式 ›</button>';
  } else {
    html += `<span class="home-connect-detail">${esc(hint.detail)}</span>`
      + '<button type="button" class="home-connect-more" data-home-connect="accounts">去处理 ›</button>';
  }
  if (error) html += `<span class="home-connect-error" role="alert">${esc(error)}</span>`;
  return html;
}

function mount({ document: doc, ipcRenderer, window: win = doc && doc.defaultView, distribution = require('../core/distribution'), computeSteps = require('../core/first-steps').computeSteps } = {}) {
  if (!doc || !ipcRenderer || typeof ipcRenderer.invoke !== 'function') return null;
  if (!distribution.community) return null;
  const isCompany = distribution.target === 'company';
  const notices = doc.getElementById('home-connect') || doc.getElementById('home-notices');
  const line = doc.getElementById('home-connect-line');
  if (!notices && !line) return null;
  const state = { data: null, busy: false, error: '', failed: false, draft: '', expanded: false, view: { ready: null, line: '', hint: null } };
  let row = null, refreshing = null, lastFocus = 0, lastHtml = '';

  function openAccounts() {
    if (win && typeof win.__hubAccountsOpenSetup === 'function') return win.__hubAccountsOpenSetup();
    const button = doc.getElementById('btn-rail-accounts');
    if (button) button.click();
    return null;
  }

  function render() {
    const view = state.view;
    if (line) {
      if (view.ready && view.line) {
        line.innerHTML = `<span class="home-connect-ok">${escapeText(view.line)}</span>`
          + '<button type="button" class="home-connect-link" data-home-connect="accounts">账号和接入都在「账号」里</button>';
      } else line.textContent = '';
      // 是否显示由主页决定（只给新用户）；这里只在没内容时收起。
      const home = doc.getElementById('empty-state');
      line.hidden = !line.textContent || !home || home.dataset.homeUser !== 'new';
    }
    if (!notices) return;
    if (!view.hint) { state.expanded = false; if (row) { row.remove(); row = null; lastHtml = ''; } return; }
    if (!row) {
      row = doc.createElement('div');
      row.id = 'home-connect-hint';
      row.className = 'home-connect-hint';
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', '连接 AI');
      notices.prepend(row);
    }
    row.dataset.expanded = state.expanded ? '1' : '0';
    const html = hintHtml(view.hint, { ...state, collapsed: !state.expanded });
    if (html === lastHtml) return;
    // 正在输入 key 时不打断：保留输入框里的内容和焦点。
    const input = row.querySelector('.home-connect-key');
    const hadFocus = input && doc.activeElement === input;
    row.innerHTML = html;
    lastHtml = html;
    if (hadFocus) { const again = row.querySelector('.home-connect-key'); if (again) again.focus(); }
  }

  async function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const [setup, pool, gw, det] = await Promise.all([
        ipcRenderer.invoke('community:setup').catch(() => null),
        ipcRenderer.invoke('codeagent-pool:list').catch(() => null),
        isCompany ? ipcRenderer.invoke('api-gateway:get').catch(() => null) : null,
        isCompany ? ipcRenderer.invoke('api-gateway:detect').catch(() => null) : null,
      ]);
      state.data = {
        providers: setup && Array.isArray(setup.providers) ? setup.providers : null,
        personal: pool && pool.ok !== false ? pool.personal || null : null,
        poolKnown: !!pool && pool.ok !== false,
        gateway: gw && gw.gateway ? gw.gateway : null,
        gatewayKnown: !isCompany || !!(gw && gw.gateway),
        found: det && Array.isArray(det.found) ? det.found : [],
      };
      state.view = connectView({ ...state.data, isCompany, computeSteps });
      if (state.view.ready) { state.error = ''; state.draft = ''; state.failed = false; }
    })().catch(error => { console.warn('[home-connect] refresh failed:', error && error.message); })
      .finally(() => { refreshing = null; render(); });
    return refreshing;
  }

  async function save(action, id) {
    if (state.busy) return;
    const input = row && row.querySelector('.home-connect-key');
    const apiKey = input ? input.value.trim() : '';
    state.draft = input ? input.value : '';
    if (action === 'save' && !apiKey) { state.error = '先粘贴部门发的 API key。'; state.failed = false; render(); return; }
    // 验证失败后按钮改叫「重试」，和报错里的「连上内网后点『重试』」对得上。
    state.busy = true; state.error = ''; state.failed = false; render();
    try {
      const gateway = state.data && state.data.gateway;
      if (action === 'save' && !(gateway && gateway.baseURL)) { state.error = '没读到网关地址，请到账号页「连接与安装」里填写。'; return; }
      const useFor = gateway && gateway.keySet ? [] : GATEWAY_KINDS.slice();
      const result = action === 'adopt'
        ? await ipcRenderer.invoke('api-gateway:adopt', { id, useFor })
        : await ipcRenderer.invoke('api-gateway:save', { baseURL: gateway && gateway.baseURL, apiKey, useFor });
      if (!result || !result.ok) { state.error = (result && result.error) || '保存没成功，请重试。'; state.failed = action === 'save'; return; }
      state.draft = '';
    } catch (error) {
      state.error = '保存没成功：' + (error && error.message ? error.message : String(error));
      state.failed = action === 'save';
    } finally {
      state.busy = false;
      render();
    }
    await refresh();
  }

  function onClick(event) {
    const button = event.target && event.target.closest ? event.target.closest('[data-home-connect]') : null;
    if (!button || button.disabled) return;
    const action = button.dataset.homeConnect;
    if (action === 'accounts') { event.preventDefault(); void openAccounts(); return; }
    if (action === 'expand') {
      event.preventDefault();
      state.expanded = true;
      render();
      const input = row && row.querySelector('.home-connect-key');
      if (input) input.focus();
      return;
    }
    if (action === 'save' || action === 'adopt') { event.preventDefault(); void save(action, button.dataset.id); }
  }
  function onKeydown(event) {
    if (event.key === 'Enter' && event.target && event.target.classList && event.target.classList.contains('home-connect-key')) {
      event.preventDefault();
      void save('save');
    }
  }
  function onInput(event) {
    if (event.target && event.target.classList && event.target.classList.contains('home-connect-key')) state.draft = event.target.value;
  }

  for (const host of [notices, line]) {
    if (!host) continue;
    host.addEventListener('click', onClick);
    host.addEventListener('keydown', onKeydown);
    host.addEventListener('input', onInput);
  }
  for (const channel of ['company-api:changed', 'codeagent-pool:changed', 'first-steps:changed']) ipcRenderer.on(channel, () => { if (!state.busy) void refresh(); });
  ipcRenderer.on('first-run:event', (_event, payload) => { if (payload && payload.type === 'done') void refresh(); });
  if (win && typeof win.addEventListener === 'function') {
    // 回到 Hub 时重读一次（可能刚在外面装好或登录了 CLI）；5 秒内只读一次。
    win.addEventListener('focus', () => { const t = Date.now(); if (t - lastFocus > 5000) { lastFocus = t; void refresh(); } });
  }
  void refresh();
  return { refresh, render, state };
}

module.exports = { GATEWAY_KINDS, connectView, hintHtml, mount };
