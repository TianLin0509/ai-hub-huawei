'use strict';
// 主页「还没连上 AI」提示行与新用户的连接状态行（2026-11-27 主页工作台）。
// 「连接你的 AI」大卡已挪到账号页「连接与安装」；主页只在真的没有能用的模型时出一行，就地粘 key 保存，
// 配好后自动消失。判断「有没有能用的模型」复用新同事引导第二步的同一套逻辑（core/first-steps.js computeSteps），
// 保存复用「用 API key 开始」同一个接口（api-gateway:save），不另起一套。
// 只在启动、相关配置变化、窗口回到前台时读一次，不加定时器。

// 第一次配 key 时三种会话一起切到 API 网关（和 renderer/api-gateway-welcome.js 一致）。
const GATEWAY_KINDS = Object.freeze(['claude', 'codex', 'deepseek-acp']);
const KIND_NAMES = Object.freeze({ codeagent: 'CodeAgent', claude: 'Claude Code', codex: 'Codex', dsh: 'DSH', gemini: 'Antigravity' });

// 输入都是现有接口的返回值；返回主页要画的东西。
//   ready=null 表示还在检查（这时什么都不画，免得一闪而过）。
//   poolKnown=false：号池接口读失败（personal 不是「没有」而是「不知道」）；gatewayKnown=false：网关配置读失败。
//   own：默认网关 key 以外用户自己的来源（core/onboarding.js ownSources：命名 API 源、工具自有 API、号池非个人号）。
//   有自己的来源、也有能跑它的工具，就算已连上（审查 P1-1：原来只看默认网关，只配了命名源的同事也被当成没连上）。
function connectView({ providers = null, personal = null, gateway = null, found = [], isCompany = true, poolKnown = true, gatewayKnown = true, computeSteps, own = null }) {
  const unknown = { ready: null, line: '', hint: null };
  if (!Array.isArray(providers) || typeof computeSteps !== 'function') return unknown;
  // 读不准就不下结论：装了 CodeAgent 但号池读失败、公司版读不到网关配置时，不画「还没连上 AI」，也不给没地址可存的输入框。
  const codeagentInstalled = providers.some(p => p && p.id === 'codeagent' && p.installed);
  const apiToolInstalled = providers.some(p => p && ['claude', 'codex'].includes(p.id) && p.installed);
  const model = computeSteps({ providers, personal, gateway, isCompany }).steps[1];
  const installed = providers.filter(p => p && p.installed).map(p => KIND_NAMES[p.id] || p.name || p.id);
  const ownApi = !!own && (own.sources > 0 || (Array.isArray(own.toolApi) && own.toolApi.length > 0));
  const ownPool = !!own && own.pool > 0;
  const ownLine = ownApi && apiToolInstalled ? '自己的 API 已连接' : ownPool && codeagentInstalled ? `号池 ${own.pool} 个账号可用` : '';
  if (model.status !== 'ok' && ownLine) return { ready: true, line: [installed.length ? `${installed.join('、')} 已安装` : '', ownLine].filter(Boolean).join(' · '), hint: null };
  if (model.status !== 'ok' && ownApi && !(gateway && gateway.keySet)) {
    return { ready: false, line: '', hint: { mode: 'fix', text: '尚未连接 AI 模型。', detail: '已配置自有 API，尚缺可调用它的工具：安装 Claude Code 后即可使用。', found: [] } };
  }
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
      text: canPasteKey ? '尚未连接 AI 模型。粘贴部门 API Key 即可使用' : '尚未连接 AI 模型。',
      detail: String(model.detail || ''),
      found: canPasteKey ? (Array.isArray(found) ? found.slice(0, 1) : []) : [],
    },
  };
}

function escapeText(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// claim：三无用户（没有就绪的 CodeAgent、没有网关 key、没有自有 API 源）的「w3 一键免费领取」状态（2026-12-09 新人一道题）。
//   { available, busy, stage: 'key' | 'tool', line, error, code, keyDone }；不传时与原来完全一样。
//   进行中或失败时一直画这一张（领到 key 后网关已配好，mode 会变成 fix，不能再按 mode 判断，审查 P1-2）。
// 失败时除了「重试」，提示里说到的按钮都给上：打开 w3 登录窗口 / 打开网站（main/ascend-free-key.js 的 code，审查 P2-1）。
const CLAIM_SITE_CODES = Object.freeze(['no_sso', 'create_failed', 'key_failed', 'no_edge', 'failed']);
// Key 会发到哪里：地址不是部门网关时（以前填过自己的地址又删了 Key）必须让人看见，不然部门 Key 会发给旧地址。
function oldAddress(gateway) {
  const url = String(gateway?.baseURL || '');
  return url && url !== require('../core/api-gateway').DEFAULT_BASE_URL ? url : '';
}
function hintHtml(hint, { busy = false, error = '', draft = '', collapsed = false, failed = false, claim = null, address = '' } = {}) {
  const esc = escapeText;
  if (collapsed && claim && (claim.busy || claim.error || (hint.mode === 'api-key' && claim.available))) {
    const text = claim.busy ? (claim.line || '正在领取…') : claim.error ? claim.manualNote || claim.error : '可通过 W3 一键领取内网免费模型；已有部门 API Key 时可直接粘贴。';
    const failedNow = !!claim.error && !claim.busy;
    let html = '<span class="home-connect-dot" aria-hidden="true"></span>'
      + '<span class="home-connect-copy"><strong class="home-connect-title">尚未连接 AI 模型</strong>'
      + `<span class="home-connect-text"${failedNow ? ' role="alert"' : ''}>${esc(text)}</span></span>`
      + `<button type="button" class="home-connect-claim" data-home-connect="claim"${claim.busy ? ' disabled' : ''}>${claim.busy ? (claim.stage === 'tool' ? '安装中…' : '领取中…') : failedNow ? '重试' : 'w3 一键免费领取'}</button>`;
    // 新手兜底链 v2 §4：没登录时一键「登录 w3 并继续领取」；登录进行中给「改用 HUB-H 登录小窗」（浏览器那步满 20 秒）和「取消」。
    // 失败后按原因给按钮，与一道题同一套（renderer/onboarding.js claimFixes）：换一种方式 / 一键取消兼容设置 / 打开网站 / 一键反馈（复审 P2-3）。
    if (failedNow && (claim.code === 'needs_login' || claim.code === 'w3_paused')) {
      const HOME_ACT = { 'w3-claim': 'w3-login', 'w3-manual': 'w3-manual', 'w3-claim-next': 'w3-next', 'w3-fix-compat': 'w3-fix-compat', 'w3-feedback': 'w3-feedback', site: 'site' };
      for (const f of require('./onboarding').claimFixes(claim.code, claim.w3 || null)) {
        if (!HOME_ACT[f.act]) continue;
        const busyNow = claim.fixing && f.act === 'w3-fix-compat';
        html += `<button type="button" class="home-connect-go" data-home-connect="${HOME_ACT[f.act]}"${f.step ? ` data-step="${esc(f.step)}"` : ''}${busyNow ? ' disabled' : ''}>${esc(busyNow ? f.busyLabel || f.label : f.label)}</button>`;
      }
    }
    if (claim.busy && claim.chainExtend) html += `<button type="button" class="home-connect-go" data-home-connect="w3-extend"${claim.extending ? ' disabled' : ''}>${claim.extending ? '正在延长…' : '继续等'}</button>`;
    if (claim.busy && claim.chainAdvance) html += `<button type="button" class="home-connect-go" data-home-connect="w3-advance"${claim.advancing ? ' disabled' : ''}>${claim.advancing ? '正在切换…' : '改用 HUB-H 登录小窗'}</button>`;
    if (claim.busy && claim.chainCancel) html += `<button type="button" class="home-connect-go" data-home-connect="w3-cancel"${claim.cancelling ? ' disabled' : ''}>${claim.cancelling ? '正在取消…' : '取消登录'}</button>`;
    else if (failedNow && CLAIM_SITE_CODES.includes(claim.code)) html += '<button type="button" class="home-connect-go" data-home-connect="site">打开网站</button>';
    // key 已领到、只差运行组件：粘贴 key 没有意义，改成去 Token 页「部门 API」里的「连接与安装」。
    html += claim.keyDone
      ? `<button type="button" class="home-connect-go" data-home-connect="setup"${claim.busy ? ' disabled' : ''}>去处理 ›</button>`
      : `<button type="button" class="home-connect-go" data-home-connect="expand"${claim.busy ? ' disabled' : ''}>粘贴部门 key ›</button>`;
    return html;
  }
  // 没连上 AI 时这是主页的第一件事（2026-12-06 Wave 3b）：升格为一张主引导卡（标题 + 一句说明 + 主按钮「去连接」），
  // 点「去连接」就地展开输入框；同时主页活动卡先收起（样式见 styles/issue-reward.css），连上后提示消失、活动卡自动回来。
  if (collapsed) {
    // 文案口吻（2026-12-09）：正式的「现象 + 原因 + 操作」，入口指向 Token 页。
    const sub = hint.mode === 'api-key' ? '未检测到可用的模型来源。粘贴部门 API Key 后会发一条测试消息，可能消耗少量额度。也可在 Token 页领取免费模型。' : `未检测到可用的模型来源。${hint.detail || '点击「去连接」查看待完成的步骤。'}`;
    return '<span class="home-connect-dot" aria-hidden="true"></span>'
      + '<span class="home-connect-copy"><strong class="home-connect-title">尚未连接 AI 模型</strong>'
      + `<span class="home-connect-text">${esc(sub)}</span></span>`
      + `<button type="button" class="home-connect-go" data-home-connect="expand" title="${esc(hint.detail)}">去连接 ›</button>`;
  }
  let html = `<span class="home-connect-text">${esc(hint.text)}</span>`;
  if (hint.mode === 'api-key') {
    html += `<span class="home-connect-info" tabindex="0" role="img" aria-label="${esc(hint.detail)}" title="${esc(hint.detail)}">ⓘ</span>`
      + `<input class="home-connect-key" type="password" name="home-api-key" placeholder="sk- 开头的 key" value="${esc(draft)}" spellcheck="false" autocomplete="off" aria-label="部门 API key"${error ? ' aria-invalid="true"' : ''}>`
      + `<button type="button" class="home-connect-save" data-home-connect="save"${busy ? ' disabled' : ''}>${busy ? '正在验证…' : failed ? '重试' : '保存并继续'}</button>`;
    html += `<button type="button" class="home-connect-alt" data-home-connect="connect"${busy ? ' disabled' : ''}>添加 API Key</button>`;
    html += '<button type="button" class="home-connect-more" data-home-connect="accounts">其他方式 ›</button>';
    if (address) html += `<span class="home-connect-detail">Key 会发往你上次填的地址 ${esc(address)}；要换地址请点「添加 API Key」。</span>`;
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
  const state = { data: null, busy: false, error: '', failed: false, draft: '', expanded: false, view: { ready: null, line: '', hint: null },
    claim: { available: false, busy: false, stage: '', line: '', error: '', code: '', keyDone: false } };
  try { state.claim.available = isCompany && require('./api-gateway-claim').claimAvailable(); } catch { state.claim.available = false; }
  let row = null, refreshing = null, lastFocus = 0, lastHtml = '';

  // 主页引导统一跳 Token 页（2026-12-09）：「其他方式」「去处理」到概览（一键配齐）；只差运行组件时到「部门 API」的连接与安装。
  function openAccounts(view = 'overview') {
    if (win && typeof win.__hubTokenOpen === 'function') return win.__hubTokenOpen(view);
    if (win && typeof win.__hubAccountsOpenSetup === 'function') return win.__hubAccountsOpenSetup();
    const button = doc.getElementById('btn-rail-accounts');
    if (button) button.click();
    return null;
  }

  function render() {
    const view = state.view;
    // 明确把本机模型就绪状态挂到根节点并广播事件，供新手起步卡等旁路视图同步（避免因 DOM 异步插入时序反判，P1-1）。
    const readyAttr = view.ready === true ? '1' : view.ready === false ? '0' : '';
    if (doc.documentElement && doc.documentElement.dataset) {
      const prevReady = doc.documentElement.dataset.hubModelReady || '';
      doc.documentElement.dataset.hubModelReady = readyAttr;
      if (prevReady !== readyAttr && typeof doc.dispatchEvent === 'function') {
        const EventCtor = (win && win.CustomEvent) || globalThis.CustomEvent;
        if (typeof EventCtor === 'function') {
          doc.dispatchEvent(new EventCtor('hub:connect-state-changed', { detail: { ready: view.ready } }));
        }
      }
    }
    if (line) {
      if (view.ready && view.line) {
        line.innerHTML = `<span class="home-connect-ok">${escapeText(view.line)}</span>`
          + '<button type="button" class="home-connect-link" data-home-connect="accounts">模型来源与用量在 Token 页管理</button>';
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
    const own = state.data && state.data.own;
    const html = hintHtml(view.hint, { ...state, collapsed: !state.expanded, address: oldAddress(state.data && state.data.gateway), claim: { ...state.claim, available: state.claim.available && !(own && own.any) } });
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
      const [setup, pool, gw] = await Promise.all([
        ipcRenderer.invoke('community:setup').catch(() => null),
        ipcRenderer.invoke('codeagent-pool:list').catch(() => null),
        isCompany ? ipcRenderer.invoke('api-gateway:get').catch(() => null) : null,
      ]);
      state.data = {
        providers: setup && Array.isArray(setup.providers) ? setup.providers : null,
        personal: pool && pool.ok !== false ? pool.personal || null : null,
        poolKnown: !!pool && pool.ok !== false,
        gateway: gw && gw.gateway ? gw.gateway : null,
        gatewayKnown: !isCompany || !!(gw && gw.gateway),
        own: require('../core/onboarding').ownSources({ gw, pool }),
      };
      state.view = connectView({ ...state.data, isCompany, computeSteps });
      if (state.view.ready) { state.error = ''; state.draft = ''; state.failed = false; }
      if (state.view.ready && !state.claim.busy) state.claim = { ...state.claim, error: '', code: '', keyDone: false };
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
      if (action === 'save' && !(gateway && gateway.baseURL)) { state.error = '未读取到网关地址，请在 Token 页「部门 API」中填写。'; return; }
      const useFor = gateway && gateway.keySet ? [] : GATEWAY_KINDS.slice();
      const result = await ipcRenderer.invoke('api-gateway:save', { baseURL: gateway && gateway.baseURL, apiKey, useFor });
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

  // 三无用户一键领免费模型（复用 renderer/api-gateway-claim.js）；领到后本机缺运行组件就接着装 Claude Code，
  // 两步都在这一行显示当前阶段和已用时间，结束后重读一次，连上了这一行自然消失。
  // 领 key 成功后主进程会广播 company-api:changed：进行中不重读（重读会把这一行换成别的样子、吞掉进度），审查 P1-2。
  // 装组件失败点「重试」只重装组件，不再领一遍 key。
  // viaLogin：先登录 w3 再领（api-gateway:login-and-claim，主进程按兜底链走完登录后自动领 key 并写盘）。
  async function loginAndClaim(startStep = '') {
    const { chainLine, chainFixes } = require('./onboarding');
    const started = Date.now();
    let last = null;
    const paint = () => {
      const fixes = chainFixes(last);
      if (state.claim.advancing && !(last && last.chain && last.chain.active && last.chain.step === 'browser')) state.claim.advancing = false;
      state.claim.line = state.claim.cancelling ? '正在取消，等登录小窗关好…' : `${chainLine(last)}（已用 ${Math.floor((Date.now() - started) / 1000)} 秒）`;
      state.claim.chainAdvance = fixes.some(f => f.act === 'w3-advance');
      state.claim.chainExtend = fixes.some(f => f.act === 'w3-extend');
      state.claim.chainCancel = fixes.some(f => f.act === 'w3-cancel');
      render();
    };
    const onState = (_e, s) => { last = s; paint(); };
    ipcRenderer.on('w3-login:state', onState);
    const tick = setInterval(paint, 1000);
    // 接上已在进行的登录：先读一次当前状态（复审 P1-4）。
    void Promise.resolve().then(() => ipcRenderer.invoke('w3-login:status')).then(s => { if (!last && s && s.chain) { last = s; paint(); } }).catch(() => {});
    try { return await ipcRenderer.invoke('api-gateway:login-and-claim', { useFor: GATEWAY_KINDS.slice(), skipSilent: true, startStep }); }
    catch (error) { return { ok: false, error: error && error.message ? error.message : String(error) }; }
    finally {
      clearInterval(tick);
      if (typeof ipcRenderer.removeListener === 'function') ipcRenderer.removeListener('w3-login:state', onState);
      Object.assign(state.claim, { chainAdvance: false, chainExtend: false, extending: false, chainCancel: false, cancelling: false, advancing: false });
    }
  }
  async function claimFree({ viaLogin = false, startStep = '' } = {}) {
    if (state.claim.busy) return;
    const claimUi = require('./api-gateway-claim');
    const toolOnly = !!state.claim.keyDone;
    state.claim = { ...state.claim, busy: true, error: '', manualNote: '', code: '', stage: toolOnly ? 'tool' : 'key', line: toolOnly ? '正在准备运行组件 Claude Code…' : viaLogin ? '正在准备 w3 登录…' : '正在启动后台浏览器…' }; render();
    try {
      if (!toolOnly) {
        const result = viaLogin ? await loginAndClaim(startStep)
          : await claimUi.runClaim({ ipcRenderer, useFor: GATEWAY_KINDS.slice(), onTick: p => { state.claim.line = `${(p && p.text) || '正在领取…'}（已用 ${(p && p.seconds) || 0} 秒）`; render(); } });
        if (!result || !result.ok) { state.claim.error = (result && result.error) || '这次没领到免费模型，可以重试或粘贴部门 key。'; state.claim.code = (result && result.code) || 'failed'; state.claim.w3 = (result && result.w3) || null; return; }
        state.claim.keyDone = true;
      }
      // 办公功能（助理、会议、PPT 等）都跑在 Claude Code 上，只有 Codex 不够；精简干活首页有 Codex 就行（审查 P2-3）。
      const providers = (state.data && state.data.providers) || [];
      const has = id => providers.some(p => p && p.id === id && p.installed);
      const agentOnly = doc.documentElement && doc.documentElement.dataset && doc.documentElement.dataset.hubLayout === 'agent';
      if (!has('claude') && !(agentOnly && has('codex'))) {
        state.claim.stage = 'tool';
        state.claim.line = '已领到免费模型，正在准备运行组件 Claude Code…'; render();
        let tools = null;
        try { tools = await ipcRenderer.invoke('cli-tools:state'); } catch { tools = null; }
        if (!tools || !tools.available) { state.claim.error = '免费模型已领取，但本机暂不支持一键安装运行组件 Claude Code。点击「去处理」，在 Token 页「部门 API」的连接与安装中手动安装。'; state.claim.code = 'no_installer'; return; }
        const started = Date.now();
        let phase = '正在准备运行组件 Claude Code…';
        const tick = () => { state.claim.line = `${phase}（已用 ${Math.floor((Date.now() - started) / 1000)} 秒）`; render(); };
        const onState = (_event, s) => { const text = require('./onboarding').toolLine(s && s.tools && s.tools.claude); if (text) { phase = text; tick(); } };
        const timer = setInterval(tick, 1000);
        tick();
        ipcRenderer.on('cli-tools:state', onState);
        let installed;
        try { installed = await ipcRenderer.invoke('cli-tools:install', { id: 'claude' }); } catch (error) { installed = { ok: false, error: error.message }; }
        finally { clearInterval(timer); if (typeof ipcRenderer.removeListener === 'function') ipcRenderer.removeListener('cli-tools:state', onState); }
        if (!installed || !installed.ok) { state.claim.error = `免费模型已领到，运行组件 Claude Code 没装上：${(installed && installed.error) || '未知原因'}。点「重试」再装一次。`; state.claim.code = 'tool_failed'; return; }
      }
      state.claim.keyDone = false;
    } catch (error) {
      state.claim.error = (state.claim.keyDone ? '运行组件没装上：' : '这次没领到：') + (error && error.message ? error.message : String(error));
      state.claim.code = 'failed';
    } finally {
      state.claim.busy = false; state.claim.line = ''; state.claim.stage = ''; render();
    }
    await refresh();
  }
  function openW3Login() { return claimFree({ viaLogin: true }); }

  let manualRun = null; // 点过「手动登录」的那一次等待（再点换成新的一次）
  function onClick(event) {
    const button = event.target && event.target.closest ? event.target.closest('[data-home-connect]') : null;
    if (!button || button.disabled) return;
    const action = button.dataset.homeConnect;
    if (action === 'claim') { event.preventDefault(); void claimFree(); return; }
    if (action === 'site') { event.preventDefault(); try { require('./api-gateway-claim').openSite(); } catch { /* 打不开就算了 */ } return; }
    if (action === 'w3-login') { event.preventDefault(); void openW3Login(); return; }
    if (action === 'w3-next') { event.preventDefault(); void claimFree({ viaLogin: true, startStep: button.dataset.step || '' }); return; }
    // 「手动登录」（复审 Codex P1-3）：进度写在这一行（真正打开前只说「正在打开登录页…」），登好后自动重领；失败就地说原因，按钮一直可点。
    if (action === 'w3-manual') {
      event.preventDefault();
      manualRun?.dispose();
      const run = manualRun = require('./w3-manual-login').manualLogin({ ipcRenderer,
        onStage: text => { if (state.claim.error && !state.claim.busy) { state.claim.manualNote = text; render(); } },
        onDone: (_s, info) => {
          if (manualRun === run) manualRun = null;
          state.claim.manualNote = '';
          if (!state.claim.error || state.claim.busy) { render(); return; }
          if (info.ok) { state.claim.error = ''; void claimFree(); return; }
          state.claim.manualNote = `w3 没有登录上：${info.text}`;
          render();
        } });
      return;
    }
    if (action === 'w3-extend') {
      event.preventDefault(); state.claim.extending = true; render();
      void ipcRenderer.invoke('w3-login:extend').catch(() => {}).then(() => { state.claim.extending = false; render(); });
      return;
    }
    if (action === 'w3-advance') { event.preventDefault(); state.claim.advancing = true; render(); void ipcRenderer.invoke('w3-login:advance').catch(() => {}); return; }
    // 点下立刻变「正在取消…」并禁用：关登录小窗要等 Edge 退出约 6 秒（复审 P2-3）。
    if (action === 'w3-cancel') { event.preventDefault(); state.claim.cancelling = true; render(); void ipcRenderer.invoke('w3-login:cancel').catch(() => {}); return; }
    if (action === 'w3-feedback') {
      event.preventDefault();
      try { void window.__hubFeedback?.open?.({ view: 'home', description: `首页领免费模型时 w3 登录没成功：${state.claim.error || ''}\n（可以在这里补一句你看到的现象）` }); } catch { /* 反馈打不开不影响首页 */ }
      return;
    }
    if (action === 'w3-fix-compat') {
      event.preventDefault();
      state.claim.fixing = true; render();
      void ipcRenderer.invoke('w3-login:fix-edge-compat').then(r => {
        state.claim.fixing = false;
        // 修好后主进程已自动拉起登录：接着等它登上并领取（同一个登录任务）。
        if (r && r.ok && !r.noSetting) { state.claim.error = ''; return claimFree({ viaLogin: true, startStep: 'edge' }); }
        state.claim.error = r && r.needsAdmin ? 'Edge 的兼容设置在整台电脑上，要管理员去掉：右键 Edge 图标 › 属性 › 兼容性，取消「以管理员身份运行」后点「登录 w3 并继续领取」。' : `没修好：${(r && r.error) || '未知原因'}`;
        render();
        return null;
      }).catch(() => { state.claim.fixing = false; render(); });
      return;
    }
    if (action === 'accounts') { event.preventDefault(); void openAccounts('overview'); return; }
    if (action === 'setup') { event.preventDefault(); void openAccounts('dept'); return; }
    if (action === 'expand') {
      event.preventDefault();
      state.expanded = true;
      render();
      const input = row && row.querySelector('.home-connect-key');
      if (input) input.focus();
      return;
    }
    if (action === 'connect') {
      event.preventDefault();
      // 12-20：主页就地弹窗添加 Key，不再跳启动中心；保存后刷新主页提示。
      try { require('./conn-dialog').openConnDialog({ document: doc, ipcRenderer, focus: 'add', manual: true, useFor: GATEWAY_KINDS.slice(), onSaved: () => { void refresh(); } }); }
      catch { void openAccounts('overview'); }
      return;
    }
    if (action === 'save') { event.preventDefault(); void save(action, button.dataset.id); }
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
  // 保存 key、一键领取进行中都不重读：领取结束后自己会重读一次（审查 P1-2）。
  const idle = () => !state.busy && !state.claim.busy;
  for (const channel of ['company-api:changed', 'codeagent-pool:changed', 'first-steps:changed']) ipcRenderer.on(channel, () => { if (idle()) void refresh(); });
  ipcRenderer.on('first-run:event', (_event, payload) => { if (payload && payload.type === 'done') void refresh(); });
  if (win && typeof win.addEventListener === 'function') {
    // 回到 Hub 时重读一次（可能刚在外面装好或登录了 CLI）；5 秒内只读一次。
    win.addEventListener('focus', () => { const t = Date.now(); if (idle() && t - lastFocus > 5000) { lastFocus = t; void refresh(); } });
  }
  void refresh();
  return { refresh, render, state, claimFree };
}

module.exports = { GATEWAY_KINDS, connectView, hintHtml, oldAddress, mount };
