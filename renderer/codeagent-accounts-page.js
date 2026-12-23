'use strict';
const { renderAccounts } = require('./codeagent-accounts-view');
const { canStartAccount } = require('./codeagent-account-state');
const { tokenPageHtml } = require('./account-token-view');
// Token 页外壳（2026-12-09，T2 向导控制台）：子导航、概览向导、免费 API、部门 API 的模块在第一次打开页面时才加载。
const tokenView = () => require('./token-page-view');
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// All operations use the existing account IPC and registry format.
async function accountCommand(ipcRenderer, action, { id, note, dir, hours } = {}) {
  const names = { refresh: 'list', add: 'add', import: 'import', probe: 'probe', pause: 'pause', resume: 'resume', remove: 'remove', note: 'note', login: id === 'personal' ? 'personal-login' : 'login' };
  if (!names[action]) throw new Error('未知账号操作');
  const payload = action === 'add' ? { note } : action === 'import' ? { dir } : action === 'pause' ? { id, hours: hours ? Number(hours) : null } : action === 'note' ? { id, note } : { id };
  const result = await ipcRenderer.invoke('codeagent-pool:' + names[action], payload);
  if (!result || result.ok === false) throw new Error(result?.error || '账号操作没有完成');
  return result;
}
// 重新获取模型权限后：新建会话、会话内切模型、群聊读的公司模型清单是本机反代的模型目录，让它也重拉一次（#2603）。
// 反代没在跑不为此拉起它（下次启动本来会拉）；个人版没有这组入口、共享模型客户端返回 ok:false，都安静忽略。
async function refreshCompanyModels(ipcRenderer) {
  try {
    if ((await ipcRenderer.invoke('company-proxy:status'))?.proxy?.state !== 'running') return false;
    return (await ipcRenderer.invoke('company-proxy:refresh-models'))?.ok === true;
  } catch { return false; }
}
function createCodeagentAccountsPage({ document, window = document.defaultView, ipcRenderer, configModal, closeOtherPanels = () => {}, openSession = () => {}, notify = () => {} }) {
  const setup = require('./codeagent-setup').createCodeAgentSetup({ document, ipcRenderer });
  // 本机装了多个版本的 CodeAgent（2026-11-07）：页头下方一行提示，点开是版本选择器（renderer/tool-version-picker.js）。
  const toolPicker = require('./tool-version-picker').createToolVersionPicker({ document, ipcRenderer });
  document.addEventListener('tool-version-changed', e => { if (e.detail?.tool === 'codeagent') { state.toolChoice = e.detail.summary; void setup.refresh().then(() => refresh()); } });
  let page, pool = null, timer, revision = 0, disposed = false, pending = null, scanDue = false;
  let locateId = '', locateUntil = 0, locateTimer, installRun = null, installDone = null;
  const state = { view: 'overview', timeline: false, channels: null, deptSources: null, deptLoaded: false, apiConfig: null, deptMsg: '', confirmRemove: '', ckBusy: false, ckNote: '', balBusy: false, page: 0, pageSize: 4, metric: 'total', tokens: null, tokenFirstSyncAsked: false, local: [], probing: new Set(), queue: [], drawer: false, note: '', menu: '', sub: false, filter: 'all', loading: false, busy: false, message: '' };
  // 按着按钮时不重画：后台刷新会整块换掉按钮，正好落在按下和松开之间时浏览器不把 click 发给按钮，点了没反应（2026-12-22）。
  // 只管左键按在按钮、链接上；最多暂缓 1.5 秒，收不到松开也会恢复。click 一到就放行，点击自己引起的重画照常立即生效。
  let pressing = false, renderPending = false, releaseTimer;
  const release = () => { pressing = false; if (renderPending) render(); };
  const releaseIn = ms => { clearTimeout(releaseTimer); releaseTimer = setTimeout(release, ms); };
  const onPress = event => { if (event.button === 0 && page && !page.hidden && page.contains(event.target) && event.target.closest?.('button, summary, a, [role=tab]')) { pressing = true; releaseIn(1500); } };
  const onPressEnd = () => { if (pressing) releaseIn(0); };
  const onAnyClick = () => { pressing = false; };
  function render() {
    if (pressing) { renderPending = true; return; }
    renderPending = false;
    if (!page || page.hidden || disposed) return;
    const next = document.createElement('template');
    next.innerHTML = renderAccounts(pool, { ...state, installed: setup.current?.installed,
      tokenFor: account => require('./codeagent-quota-panel-view').tokenMetric({ usage: globalThis.codeagentQuotaBar?.usageFor?.(account.id), defaultModel: account.defaultModel }) });
    const main = page.querySelector('.caa-main'), content = next.content.querySelector('.caa-main');
    // 「连接与安装」页签（2026-11-27 从主页挪来）：重画前先把那块停回主页的停放区，画完再挪回来，节点和输入都不丢。
    const dock = window.__hubSetupDock;
    dock?.park?.();
    const V = tokenView(), model = tokenModel();
    if (state.view === 'usage') content.innerHTML = tokenViewHtml();
    if (state.view === 'dept') content.innerHTML = V.deptHtml(model);
    if (state.view === 'overview') content.innerHTML = V.overviewHtml(model);
    if (state.view === 'free') content.innerHTML = V.freeHtml(model);
    const shell = shellParts();
    shell.nav.innerHTML = V.navHtml(model);
    shell.head.innerHTML = V.headHtml(model);
    if (main) {
      const scroll = main.scrollTop;
      main.innerHTML = content.innerHTML;
      main.dataset.tkView = state.view;
      main.scrollTop = scroll;
    } else { content.dataset.tkView = state.view; shell.body.append(content); }
    const drawer = page.querySelector('.caa-drawer');
    if (!state.drawer) {
      drawer?.remove(); page.querySelector('.caa-scrim')?.remove();
    } else if (!drawer) {
      page.append(next.content.querySelector('.caa-scrim'), next.content.querySelector('.caa-drawer'));
    } else {
      // Keep the same input node, focus, selection and active IME composition.
      // Polling only refreshes the account list and import candidates.
      const local = drawer.querySelector('.caa-local'), updated = next.content.querySelector('.caa-local');
      if (local.innerHTML !== updated.innerHTML) local.innerHTML = updated.innerHTML;
      drawer.querySelector('[data-ca="add"]').disabled = !!state.busy;
    }
    const hint = toolPicker.hintHtml(state.toolChoice);
    page.querySelector('[data-tvp-slot]')?.remove();
    if (hint && state.view === 'codeagent') page.querySelector('.caa-page-head')?.insertAdjacentHTML('afterend', `<div data-tvp-slot>${hint}</div>`);
    // 已装时页头下方一行：本机 CodeAgent 版本 + 一键升级（2026-11-16，core/codeagent-install.js）。
    page.querySelector('[data-ca-install-slot]')?.remove();
    const installedVersion = state.toolChoice?.current?.version;
    if (setup.current?.installed === true && state.view === 'codeagent') {
      const esc = v => String(v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      page.querySelector('.caa-page-head')?.insertAdjacentHTML('afterend', `<div data-ca-install-slot class="tvp-hint" role="status"><span class="tvp-hint-dot" aria-hidden="true"></span><span class="tvp-hint-text">本机 CodeAgent${installedVersion ? ' v' + esc(installedVersion) : ''}${state.installMessage ? ' · ' + esc(state.installMessage) : ''}</span><button type="button" class="tvp-link" data-ca="install-oneclick"${state.installing ? ' disabled' : ''}>${state.installing ? '正在升级…' : '一键升级'}</button></div>`);
    }
    // 没装 CodeAgent 的新电脑打开 Token 页先落在「概览」：概览顶部也说清楚，并给安装说明与去安装入口（2026-12-10，公开版 CI 回归）。
    // 免费模型与部门 API 不依赖 CodeAgent，所以只提示、不挡住一键配齐。
    if (setup.current?.installed === false && state.view === 'overview') {
      page.querySelector('.caa-main')?.insertAdjacentHTML('afterbegin', `<div data-ca-install-slot class="tvp-hint tkp-ca-missing" role="status"><span class="tvp-hint-dot" aria-hidden="true"></span><span class="tvp-hint-text">未检测到 CodeAgent：号池与 CodeAgent 会话需要先安装；免费模型和部门 API 不受影响。</span><button type="button" class="tvp-link" data-ca="install-guide">查看安装说明</button><button type="button" class="tvp-link" data-tk="nav" data-v="codeagent">去安装</button></div>`);
    }
    if (Date.now() < locateUntil) locatedRow()?.classList.add('is-located');
    // 号池内网共享卡片（renderer/lan-pool-settings.js）：主机看同事用量，同事看共享号额度。
    if (state.view === 'codeagent') {
      window.__lanPoolMountAccount?.(page.querySelector('.caa-page'));
      page.querySelector('.caa-page > .caa-account-top')?.insertAdjacentHTML('beforebegin', V.extCardHtml(model));
    }
    if (state.view === 'dept') dock?.attach?.(page.querySelector('[data-ca-setup-slot]'));
    attachConn();
    if (state.view === 'codeagent' && !fitting) fitRows();
  }
  // 号池每页行数随窗口高度自适应（2026-12-09）：放得下就多放，放不下就少放（最少 3 行），1440×900 下整页不出纵向滚动。
  let fitting = false;
  function fitRows() {
    // 测试钩子：对照旧版的 E2E 设 window.__tkPoolPageSize 固定每页行数（不设时按窗口自适应）。
    if (Number(window.__tkPoolPageSize) > 0) { if (state.pageSize !== Number(window.__tkPoolPageSize)) { state.pageSize = Number(window.__tkPoolPageSize); fitting = true; try { render(); } finally { fitting = false; } } return; }
    fitting = true;
    try {
      for (let i = 0; i < 12; i++) {
        const main = page.querySelector('.caa-main'), list = main?.querySelector('.caa-list');
        if (!main || !list) return;
        const rows = list.querySelectorAll('.caa-row[data-ca-account]');
        const rowH = rows.length ? Math.max(...[...rows].map(r => r.getBoundingClientRect().height)) + 2 : 58;
        const last = main.querySelector('.caa-page')?.lastElementChild;
        const free = last ? main.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom - 12 : 0;
        if (main.scrollHeight > main.clientHeight + 1 && state.pageSize > 3) { state.pageSize--; render(); continue; }
        // 只有当前页排满时才加行：末页不满一页时底部本来就有空，不能据此加行，否则会在末页来回震荡（审查 P1-2）。
        if (list.querySelector('.caa-pager') && rows.length >= state.pageSize && free > rowH && state.pageSize < 50) { state.pageSize++; render(); continue; }
        return;
      }
    } finally { fitting = false; }
  }
  function shellParts() {
    let shell = page.querySelector(':scope > .tkp');
    if (!shell) {
      shell = document.createElement('div'); shell.className = 'tkp';
      shell.innerHTML = '<div class="tkp-navwrap" data-tk-navwrap></div><section class="tkp-main"><div class="tkp-headwrap" data-tk-head></div><div class="tkp-body" data-tk-body></div></section>';
      page.prepend(shell);
    }
    return { nav: shell.querySelector('[data-tk-navwrap]'), head: shell.querySelector('[data-tk-head]'), body: shell.querySelector('[data-tk-body]') };
  }
  // 子导航、页头与新增子页共用的数据：都来自已有接口的结果，这里不触网。
  function tokenModel() {
    const personal = { ...(pool?.personal || {}), id: 'personal' };
    personal.state ||= personal.present ? 'ready' : 'login-required';
    const all = pool && pool.ok !== false ? [personal, ...(pool.accounts || [])] : [];
    const usable = all.filter(a => canStartAccount(a, { personal: a.id === 'personal' })).length;
    // 免费令牌只认来源标记 origin:'ascend-free'（兼容老数据：标签以「（W3 领取）」结尾）；同一网关地址的部门付费 Key 照常算部门 API（审查 P0-1）。
    const { isFreeSource: isFree } = require('../core/token-free-source');
    const today = usageToday();
    return { view: state.view, wiz: wizard().view(), timeline: state.timeline, channels: state.channels?.channels || [],
      pool: { loaded: !!pool && pool.ok !== false, usable, total: all.length },
      deptSources: (state.deptSources || []).filter(x => x && !isFree(x) && (x.keySet || x.id !== 'default')), deptLoaded: state.deptLoaded, apiConfig: state.apiConfig, deptMsg: state.deptMsg,
      confirmRemove: state.confirmRemove, hasDock: !!window.__hubSetupDock, ckBusy: state.ckBusy, balSec: state.balBusy ? Math.round((Date.now() - state.balBusy) / 1000) : 0, ckNote: state.ckNote, balBusy: state.balBusy, w3Wait: !!state.w3Wait,
      todayTokens: today.total, usageToday: today };
  }
  function usageToday() {
    const { aggregate, PROVIDERS } = require('./account-token-view');
    if (!state.tokens || !state.tokens.days) return { total: 0, tools: PROVIDERS.map(p => ({ name: p.name, color: p.color, v: 0 })), days: [] };
    const a = aggregate(state.tokens, 'total');
    const days = a.days.slice(-7).map(d => ({ label: d.slice(5).replace('-', '/'), v: Object.values(a.byDay[d] || {}).reduce((x, y) => x + y, 0) }));
    return { total: a.totals.today, tools: PROVIDERS.map(p => ({ name: p.name, color: p.color, v: a.providers[p.id].today })), days };
  }
  function accountName(provider, id) {
    if (provider !== 'codeagent') return id === 'default' ? '默认账号' : id;
    if (id === 'personal') return '我的账号';
    const account = pool?.accounts?.find(a => a.id === id);
    return account?.note || account?.accountLabel || '已移出号池的账号';
  }
  function tokenViewHtml() {
    return `<div class="caa-page"><div class="atk-wrap">${tokenPageHtml(state.tokens, { metric: state.metric, accountName }, escapeHtml)}</div></div>`;
  }
  // 第一次切到这页就自动统计，不要求用户先点按钮。
  async function loadTokens() {
    try {
      state.tokens = await ipcRenderer.invoke('token-usage:state');
      if (state.tokens && !state.tokens.syncedAt && !state.tokens.running && !state.tokenFirstSyncAsked) {
        state.tokenFirstSyncAsked = true;
        state.tokens = await ipcRenderer.invoke('token-usage:sync');
      }
    } catch (error) { state.tokens = { days: {}, syncedAt: 0, error: error.message }; }
    render();
  }
  function tokensChanged(_event, next) { state.tokens = next; if (['usage', 'overview'].includes(state.view)) render(); }
  function locatedRow() {
    return [...(page?.querySelectorAll('[data-ca-account]') || [])].find(row => row.dataset.caAccount === locateId);
  }
  function locateAccount() {
    if (!locateId || page?.hidden || disposed) return;
    let row = locatedRow();
    // 号池按页显示：要定位的号不在当前页时先翻到它所在的那一页。
    if (!row && pool && pool.ok !== false) {
      const index = ['personal', ...(pool.accounts || []).map(a => a.id)].indexOf(locateId);
      if (index >= 0) { state.page = Math.floor(index / (state.pageSize || 1)); render(); row = locatedRow(); }
    }
    if (!row) return;
    clearTimeout(locateTimer); locateUntil = Date.now() + 1500;
    row.classList.add('is-located'); row.setAttribute('tabindex', '-1');
    row.scrollIntoView({ block: 'center' }); row.focus({ preventScroll: true });
    locateTimer = setTimeout(() => { locatedRow()?.classList.remove('is-located'); locateId = ''; locateUntil = 0; }, 1500);
  }
  function message(text) { state.message = text; render(); notify(text); }
  function place() {
    if (!page || page.hidden) return;
    if (state.view === 'codeagent') window.requestAnimationFrame?.(() => { if (page && !page.hidden) render(); });
    Object.assign(page.style, { left: (document.getElementById('scene-rail')?.getBoundingClientRect().right || 0) + 'px', top: (document.getElementById('app-toolbar')?.getBoundingClientRect().bottom || 0) + 'px', bottom: (document.getElementById('hub-system-footer')?.getBoundingClientRect().height || 0) + 'px' });
  }
  function poll() {
    clearTimeout(timer);
    if (!page?.hidden && !disposed && ((pool?.accounts || []).some(a => a.state === 'login-required') || state.waitingPersonal)) timer = setTimeout(() => void refresh(), 3000);
  }
  // The local-candidate scan reads every .cac* directory and is only needed for
  // the import prompts. It runs on page entry, manual refresh, mutations that
  // change candidates, and while the drawer is open; status polling and change
  // notifications skip it. scanDue survives a superseded request, so a scan that
  // was asked for still happens. importLocal re-validates in the main process.
  async function refresh({ scan = false } = {}) {
    if (disposed || page?.hidden) return;
    if (scan || state.drawer) scanDue = true;
    const request = ++revision;
    state.loading = true; render();
    const operation = (async () => {
      try {
        const [status, local, choice] = await Promise.all([accountCommand(ipcRenderer, 'refresh'), scanDue ? ipcRenderer.invoke('codeagent-pool:local').catch(error => ({ ok: false, error: error.message })) : null,
          ipcRenderer.invoke('tool-discovery:list', { tool: 'codeagent' }).catch(() => null)]);
        if (choice && choice.ok !== false) state.toolChoice = choice;
        if (request !== revision || disposed) return;
        pool = status;
        if (local) scanDue = false;
        if (local?.ok) state.local = local.candidates || [];
        else if (local) state.message = '本机账号扫描失败：' + (local?.error || '稍后点刷新重试');
        if (pool.personal?.state === 'ready') state.waitingPersonal = false;
      } catch (error) { if (request === revision) { pool = { ok: false, error: error.message }; state.message = error.message; } }
      finally { if (request === revision) { state.loading = false; render(); poll(); } }
    })();
    pending = operation;
    await operation;
    if (pending === operation) pending = null;
  }
  async function probe(ids) {
    if (state.probing.size || state.queue.length) return;
    state.queue = [...ids]; state.total = ids.length; state.completed = 0; state.message = ''; state.menu = '';
    render();
    const errors = [];
    while (state.queue.length && !disposed) {
      const id = state.queue.shift(); state.probing.add(id); render();
      try { pool = await accountCommand(ipcRenderer, 'probe', { id }); }
      catch (error) { errors.push(`${id === 'personal' ? '个人账号' : pool?.accounts?.find(a => a.id === id)?.note || '号池账号'}：${error.message}`); }
      finally { state.probing.delete(id); state.completed++; render(); }
    }
    if (!disposed && ids.length > errors.length) void refreshCompanyModels(ipcRenderer);
    if (!disposed) message(errors.length ? '部分模型权限未获取：' + errors.join('；') : ids.length ? '模型权限已更新' : '先登录账号，再获取模型权限');
  }
  async function act(action, element) {
    const id = element?.dataset?.id;
    if (action === 'view') { await go(element.dataset.view); return; }
    if (action === 'page') { state.page = Math.max(0, Number(element.dataset.page) || 0); state.menu = ''; render(); return; }
    if (action === 'token-metric') { state.metric = element.dataset.v === 'net' ? 'net' : 'total'; render(); return; }
    if (action === 'token-sync') { state.tokens = await ipcRenderer.invoke('token-usage:sync'); render(); return; }
    if (action === 'install-guide') { setup.showGuide(); return; }
    if (action === 'install-oneclick') {
      // 页面显示期间一直订阅到终态：去官方页下载后的核签名、安装、管理员确认取消等结果都在这里显示（r25b）。
      // 进行中再点不重跑；换一次新的（如等官方页下载时又点）先把上一次收尾，不留永远挂起的等待（2026-12-02）。
      if (state.installing) return;
      const { sharedClient, runOneClick } = require('./codeagent-install-client');
      installRun?.stop(); installDone?.();
      state.installing = true; render();
      await new Promise(done => {
        const resolve = () => { if (installDone === resolve) installDone = null; done(); };
        installDone = resolve;
        installRun = runOneClick(sharedClient(ipcRenderer), {
          onMessage: text => { state.installMessage = text; render(); },
          onWaiting: text => { state.installing = false; state.installMessage = text; message(text); resolve(); },
          onSettled: async r => {
            installRun = null; state.installing = false; state.installMessage = r?.message || '';
            if (r?.phase !== 'done') message(r?.message || '已结束'); else render();
            resolve();
            if (!disposed) { await setup.refresh(); await refresh({ scan: true }); }
          },
        });
      });
      return;
    }
    if (action === 'check-install') { await setup.refresh(); await refresh({ scan: true }); return; }
    if (['login', 'add', 'probe', 'probe-all', 'session', 'drawer'].includes(action)) {
      await setup.refresh();
      if (setup.current?.installed === false) { setup.showGuide(); return; }
    }
    if (action === 'filter') {
      const filter = element?.dataset?.filter;
      if (!['all', 'usable', 'needs'].includes(filter)) return;
      state.filter = filter; state.menu = ''; state.page = 0; render();
      page.querySelector(`.caa-counts [data-filter="${filter}"]`)?.focus();
      return;
    }
    if (action === 'menu') { state.menu = state.menu === id ? '' : id; state.sub = false; render(); return; }
    if (action === 'pause-menu') { state.sub = !state.sub; render(); return; }
    if (action === 'drawer' || action === 'close-drawer') { state.drawer = action === 'drawer'; state.menu = ''; render(); if (state.drawer) { page.querySelector('#ca-note')?.focus(); void refresh({ scan: true }); } return; }
    if (action === 'session') {
      const account = id === 'personal' ? pool?.personal : pool?.accounts?.find(a => a.id === id);
      if (!canStartAccount(account, { personal: id === 'personal' })) { message('这个账号暂时不可用，请先恢复使用或重新登录'); return; }
      close(); openSession(id); return;
    }
    if (action === 'refresh') { state.message = ''; await refresh({ scan: true }); state.refreshedAt = Date.now(); render(); return; }
    if (action === 'probe' || action === 'probe-all') {
      const personal = pool?.personal || {};
      const ids = action === 'probe' ? [id] : [...((personal.state === 'ready' || (!personal.state && personal.present)) ? ['personal'] : []), ...(pool?.accounts || []).filter(a => a.state === 'ready' && !a.sameAsPersonal && !a.duplicateOf).map(a => a.id)];
      await probe(ids); return;
    }
    if (action === 'rules') { const error = await ipcRenderer.invoke('open-path', pool?.quotaRules?.file); if (error) throw new Error(String(error)); return; }
    if (state.busy) return;
    if (action === 'remove' && !window.confirm('把这个号移出号池？会删除本机这份登录凭证，不会退出账号，账号主人不受影响。')) return;
    state.busy = true; state.menu = ''; state.message = ''; state.note = page.querySelector('#ca-note')?.value || state.note; render();
    try {
      ++revision; // Any older list request cannot overwrite this mutation.
      pool = await accountCommand(ipcRenderer, action, { id, note: state.note, dir: element?.dataset?.dir, hours: element?.dataset?.hours });
      if (action === 'add') { state.drawer = false; state.note = ''; }
      if (action === 'login' && id === 'personal') state.waitingPersonal = true;
      const notes = { add: '已打开登录窗口，请账号主人完成登录', login: '已打开登录窗口，请完成登录', import: '已导入号池', pause: '已暂停使用，进行中的会话不受影响', resume: '已恢复使用', remove: '已移出号池' };
      message(notes[action] || '账号已更新');
      await refresh({ scan: action === 'import' || action === 'remove' });
    } finally { state.busy = false; render(); poll(); }
  }
  // ---------- Token 页：子页切换、一键配齐、签到、部门 API ----------
  let wizardRef = null, channelsSubscribed = false;
  function wizard() {
    if (wizardRef) return wizardRef;
    wizardRef = require('./token-wizard').createTokenWizard({ ipcRenderer,
      hasCodeAgent: () => !!pool && pool.ok !== false && (pool.personal?.state === 'ready' || (!pool.personal?.state && pool.personal?.present) || (pool.accounts || []).some(a => a.state === 'ready')),
      onChange: () => { railProgress(); if (page && !page.hidden) render(); },
      onTick: v => { railProgress(); if (page && !page.hidden) tick(v); },
      onFinish: v => {
        railProgress();
        void loadChannels(false); void loadDept();
        if (!page || page.hidden) notify(v.fails.length ? `一键配齐已结束：${v.fails.length} 项未成功，可在 Token 页重试` : `一键配齐已完成：${v.steps.filter(s => s.st === 'ok').length} 项完成${v.skips.length ? `，${v.skips.length} 项跳过` : ''}`);
      } });
    return wizardRef;
  }
  // 进行中只更新秒数，不整页重画。
  function tick(v) {
    page.querySelectorAll('[data-tk-elapsed]').forEach(el => { el.textContent = v.elapsed; });
    page.querySelectorAll('[data-tk-sec]').forEach(el => { const s = v.steps.find(x => x.id === el.dataset.tkSec); if (s) el.textContent = s.sec; });
  }
  // 后台进行中：左栏 Token 按钮上显示进度点和「n/8」提示。
  function railProgress() {
    const b = document.getElementById('btn-rail-accounts'), v = wizardRef?.view();
    if (!b || !v) return;
    b.classList.toggle('tkp-rail-running', !!v.running);
    b.title = v.running ? `Token · 一键配齐进行中 ${v.done}/${v.total}` : 'Token · 模型来源与用量';
  }
  async function loadChannels(refresh) {
    try {
      const r = await ipcRenderer.invoke('token-channels:status', refresh ? { refresh: true } : {});
      if (r && Array.isArray(r.channels)) { state.channels = r; wizard().adopt(r); }
    } catch { /* 后端未就绪：子页按「未接入」显示 */ }
    if (page && !page.hidden) render();
  }
  function channelsChanged(_event, snap) { if (snap && Array.isArray(snap.channels)) { state.channels = snap; wizard().adopt(snap); if (page && !page.hidden) render(); } }
  function sourcesChanged() {
    if (!page || page.hidden) return;
    if (connEmbed?.isOpen) void connEmbed.refresh();
    void loadDept();
    void loadChannels(false);
  }
  function subscribeChannels(on) {
    if (on === channelsSubscribed) return;
    channelsSubscribed = on;
    if (on) ipcRenderer.on('company-api:changed', sourcesChanged); else ipcRenderer.removeListener('company-api:changed', sourcesChanged);
    if (on) ipcRenderer.on('token-channels:changed', channelsChanged); else ipcRenderer.removeListener('token-channels:changed', channelsChanged);
  }
  async function loadDept() {
    try {
      const [list, config] = await Promise.all([ipcRenderer.invoke('api-sources:list'), ipcRenderer.invoke('company-api:get').catch(() => null)]);
      if (list?.ok) state.deptSources = list.sources || [];
      if (config?.ok) state.apiConfig = config;
    } catch (error) { state.deptMsg = 'API 源读取失败：' + error.message; }
    state.deptLoaded = true;
    if (page && !page.hidden) render();
  }
  async function loadTokenState() {
    try { if (!state.tokens) state.tokens = await ipcRenderer.invoke('token-usage:state'); } catch { /* 用量读不到不影响概览 */ }
    if (page && !page.hidden) render();
  }
  async function go(view) {
    // 切子页时签到提示回落为常规状态行（含余额），不一直盖着（审查 P2-1）。
    state.viaSetup = false;
    state.view = tokenView().normalizeView(view); state.menu = ''; state.confirmRemove = ''; state.ckNote = '';
    if (state.view === 'overview') state.timeline = false;
    render();
    if (state.view === 'usage') await loadTokens();
    if (state.view === 'dept') await loadDept();
  }
  // 自有 API 弹窗沿用原有实现（测试连接、删除、沿用本机配置都在里面）；关掉后刷新列表。
  // 12-21 决策 1-B：「部门 API」里的来源列表与各工具接入方式就是连接管理组件本身（mode 'embed'），
  // 添加、管理、设置都在统一的「连接管理」窗口里完成，Token 页不再有第二套表单。
  let connEmbed = null, connHost = null;
  function attachConn() {
    const slot = page?.querySelector('[data-tk-conn-slot]');
    if (!slot) { if (connEmbed?.isOpen) connEmbed.close(); return; }
    try {
      if (!connHost) { connHost = document.createElement('div'); connHost.className = 'tkp-conn-host'; }
      if (connHost.parentElement !== slot) slot.append(connHost);
      if (!connEmbed) {
        connEmbed = require('./launch-f1-conn.js').createConnView({ document, ipcRenderer, toast: notify, mode: 'embed', onAdd: openAddDialog,
          onSaved: () => { void loadDept(); void loadChannels(false); } });
        connEmbed.mount(connHost);
      }
      if (!connEmbed.isOpen) void connEmbed.open();
    } catch (error) { slot.textContent = '连接管理未加载：' + error.message + '。请重启 HUB-H 后重试。'; }
  }
  function openAddDialog() {
    try {
      require('./conn-dialog').openConnDialog({ document, ipcRenderer, toast: notify, focus: 'add',
        onSaved: () => { if (connEmbed?.isOpen) void connEmbed.refresh(); void loadDept(); void loadChannels(false); } });
    } catch (error) {
      state.deptMsg = '连接管理未加载：' + error.message + '。请重启 HUB-H 后重试。'; render();
    }
  }
  let w3Watch = null;
  async function loginW3AndRetry() {
    if (state.w3Wait) return;
    state.w3Wait = true; render();
    let finished = false;
    const done = (ok, text) => {
      if (finished) return;
      finished = true;
      if (w3Watch) { ipcRenderer.removeListener('w3-login:state', w3Watch.fn); clearTimeout(w3Watch.timer); w3Watch = null; }
      state.w3Wait = false;
      if (ok) { notify('W3 已登录，正在继续领取'); wizard().retry('w3'); } else if (text) notify(text);
      render();
    };
    // 先挂监听和超时（从点击起算 3 分钟）再发起登录：调用回执晚于状态推送、或调用一直不返回，都有终态。
    const fn = (_e, s) => {
      if (!s || ['logging-in', 'checking', 'unknown'].includes(s.state)) return;
      if (s.state === 'ok') { done(true); return; }
      let why = ''; try { why = require('../core/w3-login/state').reasonText(s.reason); } catch { why = ''; }
      done(false, 'W3 登录未完成' + (why ? '：' + why : '，请重试。'));
    };
    w3Watch = { fn, timer: setTimeout(() => done(false, 'W3 登录等待超时，请完成登录后点「重试」。'), 180000) };
    ipcRenderer.on('w3-login:state', fn);
    let r = null;
    try { r = await ipcRenderer.invoke('w3-login:login'); } catch (error) { done(false, '没能打开 W3 登录窗口：' + error.message + '。请点「重试」，或在右上角登录 W3。'); return; }
    if (finished) return;
    if (!r || r.enabled === false) { require('./api-gateway-claim').openSite(); done(false, 'W3 登录入口不可用，已打开模型网关网站；请在网页中完成登录后点「重试」。'); return; }
    if (r.state === 'ok') { done(true); return; }
    // 登录中心早退（低内存、Edge 受阻、退出进行中等）会直接回非「登录中」的状态：立即给终态，不谎报已打开窗口。
    if (r.ok === false || (r.state && !['logging-in', 'checking', 'unknown'].includes(r.state))) {
      let why = ''; try { why = require('../core/w3-login/state').reasonText(r.reason, r); } catch { why = ''; }
      done(false, '没能打开 W3 登录窗口' + (why || r.error ? '：' + (why || r.error) : '') + '。请点「重试」，或在右上角登录 W3。'); return;
    }
    notify('已打开 W3 登录窗口，登录完成后自动继续');
  }
  // 忙碌态至少显示 400 毫秒：本机缓存瞬间返回时也看得到「…中」，不像没点上。
  const holdBusy = async started => { const left = 400 - (Date.now() - started); if (left > 0) await new Promise(r => setTimeout(r, left)); };
  async function tokenAct(action, el) {
    const w = wizard();
    const started = Date.now();
    if (action === 'sources') {
      require('./model-source-picker').openSourcePicker({ document, ipcRenderer, manage: view => void go(view) });
      return;
    }
    if (action === 'nav') { await go(el.dataset.v); return; }
    if (action === 'start') { state.view = 'overview'; state.timeline = false; w.start(); render(); return; }
    if (action === 'retry') { w.retry(el.dataset.step); render(); return; }
    if (action === 'retry-failed') { w.retryFailed(); render(); return; }
    if (action === 'timeline') { state.timeline = !state.timeline; render(); return; }
    if (action === 'bg') { w.toBackground(); close(); notify('一键配齐已转入后台，完成后提示'); return; }
    if (action === 'w3-login') { void loginW3AndRetry(); return; }
    if (action === 'open-site') { require('./api-gateway-claim').openSite(); state.ckNote = ''; notify('已在浏览器打开模型网关'); return; }
    if (action === 'checkin') {
      if (state.ckBusy) return;
      state.ckBusy = true; state.ckNote = ''; render();
      try {
        const r = await ipcRenderer.invoke('token-channels:checkin', { id: 'ascend' });
        if (r && Array.isArray(r.channels)) { state.channels = { ...(state.channels || {}), channels: r.channels }; w.adopt(state.channels); }
        state.ckNote = r?.ok ? (r.already ? '今日已签到' : `签到成功${r.awardedUsd != null ? ' +$' + Number(r.awardedUsd).toFixed(2) : ''}`) : '签到未完成：' + (require('./token-wizard').REASONS[r?.code] || r?.message || '请稍后重试');
      } catch (error) { state.ckNote = '签到未完成：' + error.message; }
      finally { await holdBusy(started); state.ckBusy = false; render(); }
      return;
    }
    if (action === 'auto') {
      const a = (state.channels?.channels || []).find(c => c.id === 'ascend');
      const next = !(a?.checkin?.auto !== false);
      if (a) a.checkin = { ...(a.checkin || {}), auto: next };
      render();
      try {
        const r = await ipcRenderer.invoke('token-channels:set-auto-checkin', { enabled: next });
        if (!r?.ok) throw new Error(r?.message || '设置未保存');
        notify(next ? '已开启每日自动签到' : '已关闭每日自动签到');
      } catch (error) { if (a) a.checkin = { ...(a.checkin || {}), auto: !next }; notify('每日自动签到设置未保存：' + error.message); }
      await loadChannels(false);
      return;
    }
    if (action === 'balance') {
      // 余额要开一次后台浏览器（10–40 秒）：按钮显示已用秒数，结束给一句结论（审查 P2-2；后端 token-channels:refresh-balance）。
      if (state.balBusy) return;
      state.balBusy = Date.now(); render();
      const timer = setInterval(() => { const el = page?.querySelector('[data-tk-bal-sec]'); if (el) el.textContent = String(Math.round((Date.now() - state.balBusy) / 1000)); }, 1000);
      try {
        const r = await ipcRenderer.invoke('token-channels:refresh-balance', { force: true });
        if (r && Array.isArray(r.channels)) { state.channels = { ...(state.channels || {}), channels: r.channels }; w.adopt(state.channels); }
        if (r?.ok && r.cached) notify('余额刚刚已刷新' + (r.balanceUsd != null ? '：$' + Number(r.balanceUsd).toFixed(2) : '') + '，1 分钟后可再刷新');
        else if (r?.ok) notify('余额已更新' + (r.balanceUsd != null ? '：$' + Number(r.balanceUsd).toFixed(2) : ''));
        else notify('余额暂未更新：' + (r?.message || require('./token-wizard').REASONS[r?.code] || '模型网关暂时无法连接，请稍后重试'));
      } catch (error) { notify('余额读取失败：' + error.message); }
      finally { clearInterval(timer); await holdBusy(started); state.balBusy = 0; render(); }
      return;
    }
    // 12-20 用户：添加 API Key 就地弹窗（同一个连接管理组件），不再跳启动中心；验证通过即关窗、刷新列表并标「可用」。
    if (action === 'src-add') { openAddDialog(); return; }
  }
  function build() {
    if (page) return;
    page = document.createElement('section'); page.id = 'codeagent-accounts-page'; page.className = 'codeagent-accounts-page'; page.hidden = true; page.setAttribute('aria-label', 'Token'); document.body.append(page);
    // 样式随页面第一次打开才加载。
    if (!document.querySelector('link[data-token-page-css]')) { const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = 'styles/token-page.css'; css.dataset.tokenPageCss = '1'; document.head.append(css); }
    page.addEventListener('click', event => {
      const tk = event.target.closest('[data-tk]');
      if (tk && !tk.disabled) {
        event.preventDefault();
        if (state.confirmRemove && tk.dataset.tk !== 'src-remove') { state.confirmRemove = ''; state.deptMsg = ''; }
        void tokenAct(tk.dataset.tk, tk).catch(error => message(error.message));
        return;
      }
      if (state.confirmRemove) { state.confirmRemove = ''; state.deptMsg = ''; render(); }
      const button = event.target.closest('[data-ca]');
      if (!button || button.disabled) return;
      event.preventDefault();
      void act(button.dataset.ca, button).catch(error => message(error.message));
    });
    page.addEventListener('input', event => { if (event.target.id === 'ca-note') state.note = event.target.value; });
    page.addEventListener('keydown', event => {
      if (event.key === 'Escape' && (state.drawer || state.menu)) { event.stopPropagation(); state.drawer = false; state.menu = ''; render(); }
      if (event.key === 'Tab' && state.drawer) {
        const controls = [...page.querySelectorAll('.caa-drawer button:not(:disabled), .caa-drawer input')];
        const first = controls[0], last = controls.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    });
  }
  async function open(accountId) {
    if (disposed) return;
    clearTimeout(locateTimer); locatedRow()?.classList.remove('is-located');
    locateId = typeof accountId === 'string' ? accountId : ''; locateUntil = 0;
    if (locateId) { state.filter = 'all'; state.view = 'codeagent'; }
    build(); configModal?.close(); closeOtherPanels();
    for (const hook of ['__companyAssistantHide', '__companyMeetingHide', '__companyRoomsHide', '__companyPptHide', '__companyForumHide', '__companyAttendanceHide', '__companyW3Hide', '__profileHide', '__teamHide', '__avatarHide', '__teammatesHide', '__assistantHide', '__cloudHide', '__wirelessHide', '__rulesHide', '__writingHide', '__xresearchHide', '__studyHide', '__ranHide']) window[hook]?.();
    page.hidden = false; document.body.classList.add('codeagent-accounts-page-open');
    document.getElementById('btn-rail-accounts')?.classList.add('active'); document.getElementById('btn-rail-accounts')?.setAttribute('aria-expanded', 'true'); window.setShellNavActive?.('btn-rail-accounts');
    window.addEventListener('resize', place); place(); render();
    subscribeChannels(true);
    void loadChannels(false); void loadDept(); void loadTokenState();
    await setup.refresh().catch(error => { state.message = '安装检测失败：' + error.message; });
    if (state.view === 'usage') void loadTokens();
    await refresh({ scan: true });
    locateAccount();
  }
  function close() {
    if (!page) return;
    if (state.viaSetup) { state.viaSetup = false; if (state.view === 'dept') state.view = 'overview'; }
    pressing = false; renderPending = false; page.hidden = true; state.ckNote = ''; state.drawer = false; state.menu = ''; state.confirmRemove = ''; clearTimeout(timer); ++revision;
    if (connEmbed?.isOpen) connEmbed.close();
    subscribeChannels(false);
    clearTimeout(locateTimer); locateId = ''; locateUntil = 0;
    state.loading = false; document.body.classList.remove('codeagent-accounts-page-open'); document.getElementById('btn-rail-accounts')?.classList.remove('active'); document.getElementById('btn-rail-accounts')?.setAttribute('aria-expanded', 'false'); window.removeEventListener('resize', place);
  }
  function onNav(event) {
    if (event.target.closest('#btn-rail-accounts, #btn-config-accounts')) { void open(); return; }
    if (event.target.closest('#scene-rail button')) close();
    else if (state.menu && !event.target.closest('.caa-actions')) { state.menu = ''; render(); }
  }
  const changed = () => { if (page && !page.hidden) void refresh(); };
  const unsubscribeSetup = setup.subscribe(status => { if (!status.installed) { state.drawer = false; state.menu = ''; } render(); });
  document.addEventListener('pointerdown', onPress, true); document.addEventListener('pointerup', onPressEnd, true); document.addEventListener('pointercancel', onPressEnd, true); document.addEventListener('click', onAnyClick, true);
  document.addEventListener('click', onNav); ipcRenderer.on('codeagent-pool:changed', changed); ipcRenderer.on('token-usage-changed', tokensChanged);
  document.getElementById('btn-rail-accounts')?.setAttribute('aria-controls', 'codeagent-accounts-page');
  // 程序化入口（启动中心「管理账号…」、环境体检等）直接到 CodeAgent 子页；左栏按钮保留上次看的子页。
  window.__codeagentAccountsOpen = accountId => { state.view = 'codeagent'; return open(accountId); }; window.__codeagentAccountsHide = close;
  // 「连接与安装」并入「部门 API」子页（2026-12-09）：主页提示、引导、会议页的安装入口照旧可用。
  // 从别处（主页提示、安装说明等）顺路打开「连接与安装」：只是这一次停在部门 API，关掉后下次点左栏仍回概览（与旧账号页一致）。
  window.__hubAccountsOpenSetup = () => { state.view = 'dept'; state.viaSetup = true; return open(); };
  // Token 页任意子页：overview / codeagent / dept / free / usage（旧名 accounts / token / setup 也认）。
  // 只读：一键配齐当前进度（真机实测脚本读取；没点开过页面时为 null）。
  window.__tkWizardView = () => (wizardRef ? wizardRef.view() : null);
  window.__hubTokenOpen = view => { state.view = tokenView().normalizeView(view); state.timeline = false; return open(); };
  // 大卡（community-welcome.js）比账号页晚建好时，建好后补画一次，别停在空页签上。
  window.addEventListener('hub-setup-dock-ready', () => { if (state.view === 'dept') render(); });
  return { open, close, isOpen: () => !!page && !page.hidden, refresh, destroy() {
    disposed = true; close(); if (w3Watch) { ipcRenderer.removeListener('w3-login:state', w3Watch.fn); clearTimeout(w3Watch.timer); w3Watch = null; } unsubscribeSetup(); subscribeChannels(false); installRun?.stop(); installRun = null; installDone?.(); state.queue = []; ipcRenderer.removeListener('codeagent-pool:changed', changed); ipcRenderer.removeListener('token-usage-changed', tokensChanged);
    clearTimeout(releaseTimer);
    document.removeEventListener('pointerdown', onPress, true); document.removeEventListener('pointerup', onPressEnd, true); document.removeEventListener('pointercancel', onPressEnd, true); document.removeEventListener('click', onAnyClick, true);
    document.removeEventListener('click', onNav); page?.remove();
  }, whenIdle: () => pending || Promise.resolve(), tokenWizard: () => wizardRef };
}
module.exports = { createCodeagentAccountsPage, accountCommand, refreshCompanyModels };
