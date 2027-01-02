'use strict';

(() => {
  const distribution = require('../core/distribution');
  if (distribution.target !== 'company') return;
  const { ipcRenderer, shell } = require('electron');
  const { KINDS, LABELS } = require('../core/company-api-config');
  const cliView = require('./cli-install-view');
  let cliState = null;
  let snapshot = null;
  let setup = null;
  let dialog = null;
  // 每个工具在弹窗里当前看的接入方式：proxy（公司模型，经本机反代）或 own（自有接口 / 沿用本机配置）。
  const viewMode = Object.create(null);
  const viewProfile = Object.create(null);
  const PROXY_STATE = { running: '运行中', starting: '正在启动', 'not-ready': '已启动，公司上游未就绪', draining: '等在途请求结束后停下', failed: '启动失败', stopped: '未启动' };
  const esc = value => String(value || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let verification;
  function cancelVerification() {
    if (!verification) return;
    const requestId = verification;
    verification = null;
    void ipcRenderer.invoke('api-gateway:cancel', { requestId }).catch(() => {});
  }
  async function verifyForm(form, channel, params) {
    cancelVerification();
    const requestId = verification = require('crypto').randomUUID();
    try {
      const result = await ipcRenderer.invoke(channel, { ...params, requestId });
      return verification === requestId && form.isConnected && dialog?.open ? result : null;
    } finally {
      if (verification === requestId) verification = null;
    }
  }
  // 更换接口或钥匙时旧模型不一定可用；只有用户再次主动选择，才按指定模型验证。
  function bindModel(form) {
    const f = form.elements;
    const reset = () => {
      if (!f.model.querySelector('option[value=""]')) f.model.prepend(new Option('自动识别', ''));
      f.model.value = '';
    };
    f.apiKey.addEventListener('input', reset);
    f.baseURL.addEventListener('input', reset);
  }
  function close() { cancelVerification(); dialog?.close(); }
  // 12-21 决策 1-B「API 来源 4 套合一」：各工具接入方式、某个来源的管理不再单独弹窗，
  // 在统一的「连接管理」窗口（renderer/conn-dialog.js）里展开成面板，「‹ 返回连接管理」回到总览。
  // 只有 CLI 安装说明（showInstall，不属于来源配置）仍是独立弹窗。
  let embedded = false;
  function connPanel() {
    try { const cd = require('./conn-dialog'); return typeof cd.openConnPanel === 'function' ? cd : null; } catch { return null; }
  }
  function makeDialog({ standalone = false } = {}) {
    if (dialog && (standalone ? !embedded : embedded)) return dialog;
    if (dialog) { const old = dialog; dialog = null; old.close(); }
    const cd = standalone ? null : connPanel();
    if (cd) {
      embedded = true;
      const panel = dialog = cd.openConnPanel({ document });
      panel.addEventListener('close', () => { if (dialog === panel) { cancelVerification(); dialog = null; } }, { once: true });
      return panel;
    }
    embedded = false;
    dialog = document.createElement('dialog');
    dialog.id = 'company-api-dialog';
    dialog.className = 'company-api-dialog';
    dialog.setAttribute('aria-label', '自有 API');
    // 从设置里点进来的：关掉自有 API 后回到设置，不把人甩回主页（以前关完设置也没了，像「设置自己退出」）。
    const settings = document.getElementById('config-modal');
    const backToSettings = !!settings && !settings.classList.contains('hidden');
    // 原生 close 事件是异步派发的：期间可能已切到统一窗口的面板（共享变量 dialog 已指向它），只清理自己这个节点。
    const self = dialog;
    self.addEventListener('close', () => {
      if (dialog === self) { cancelVerification(); dialog = null; }
      self.remove();
      if (backToSettings) settings.classList.remove('hidden');
    });
    // 点框外才关，且按下也得在框外：在 Key 输入框里拖选、拖出框外松开不算点框外。
    require('./backdrop-dismiss.js').bindBackdropDismiss(self, {
      isBackdrop: event => {
        const box = self.getBoundingClientRect();
        return event.target === self && (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom);
      },
      onDismiss: close,
    });
    document.body.append(dialog);
    if (backToSettings) settings.classList.add('hidden');
    dialog.showModal();
    return dialog;
  }
  function heading(title, hint, hover = false) {
    const closer = embedded ? '<button type="button" class="company-api-close is-back" aria-label="返回连接管理">‹ 返回连接管理</button>'
      : '<button type="button" class="company-api-close" aria-label="关闭">×</button>';
    return `<header><div><h2>${esc(title)}${hover ? require('./launch-field-hint').iconHintHtml(hint) : ''}</h2>${!hover && hint ? `<p>${esc(hint)}</p>` : ''}</div>${closer}</header>`;
  }
  function bindClose(target) { target.querySelector('.company-api-close').onclick = close; }
  // 启动中心徽标（2026-11-20，HUB-H 第一期）：先画定位中心的缓存结论（harness:peek-all，不起进程，1 秒内出），
  // 再用 harness:locate-all 刷新；五种结论各有说法（能用不出徽标），收到 harness:changed 就地改一个按钮。
  // CodeAgent 的徽标由启动中心自己画（renderer/workspace-controller.js），这里不重复。
  // 主进程还没有定位中心（旧主进程）时，按原来的 community:setup / company-api:get 判断。
  const hxView = require('./harness-view');
  const harness = require('./harness-client').createHarnessClient(ipcRenderer);
  const BADGE_KINDS = ['claude', 'codex', 'deepseek', 'pi', 'kimi', 'gemini'];
  const located = Object.create(null);
  function badgeOf(button) {
    let badge = button.querySelector('.company-cli-status');
    if (!badge) { badge = document.createElement('small'); badge.className = 'company-cli-status'; button.append(badge); }
    return badge;
  }
  function paintLocated(kind) {
    const button = document.querySelector(`.new-session-option[data-kind="${kind}"]`);
    const result = located[hxView.KIND_TO_ID[kind]];
    if (!button || !result?.verdict) return false;
    const b = hxView.badge(result), state = () => [button.dataset.installed, button.dataset.harness, button.dataset.harnessReason || '', button.dataset.ownCli || ''].join('|'), before = state();
    // 能用、暂时不可用（沿用上次能用的那份）都照常新建会话；其余点卡片时先说明怎么处理。
    button.dataset.installed = result.verdict === 'ok' || result.verdict === 'unavailable' ? '1' : '0';
    button.dataset.harness = result.verdict;
    button.dataset.harnessReason = ['too-old', 'broken'].includes(result.verdict) ? result.reason || '' : ''; // 启动窗口照原因说明，不说「未安装」
    // 直接用同事自己装的那份（内源 DSH）：启动窗口标题下面写明是哪一份、什么版本（renderer/launch-f1.js）。
    button.dataset.ownCli = result.verdict === 'ok' && (result.chosen?.cardOnly || result.cardPreferred) ? result.reason : '';
    button.title = button.dataset.ownCli;
    const badge = badgeOf(button);
    badge.textContent = b.text; badge.hidden = !b.text; badge.title = b.title;
    badge.dataset.verdict = result.verdict;
    if (!document.getElementById('harness-badge-style')) document.head.append(Object.assign(document.createElement('link'), { id: 'harness-badge-style', rel: 'stylesheet', href: 'styles/harness-badge.css' }));
    // 结论常晚于窗口打开才到：有变化就让启动窗口重画一次（按帧合并，窗口关着时不画）。
    if (state() !== before) { try { window.dispatchEvent(new CustomEvent('launch-center:painted')); } catch { /* 下次重画时补上 */ } }
    return true;
  }
  function acceptLocated(all) {
    if (!all || typeof all !== 'object') return 0;
    let n = 0;
    for (const [id, result] of Object.entries(all)) if (result?.verdict) { located[id] = result; n++; }
    return n;
  }
  async function refreshLocated({ fresh = false } = {}) {
    const peek = await harness.peekAll().catch(() => ({ missing: true }));
    if (peek.missing) return false;
    acceptLocated(peek.value);
    for (const kind of BADGE_KINDS) paintLocated(kind);
    const run = harness.locateAll({ fresh }).then(r => { if (!r.missing) acceptLocated(r.value); }).catch(error => console.warn('[launch] 定位中心刷新失败：', error.message))
      .then(() => { for (const kind of BADGE_KINDS) paintLocated(kind); });
    // fresh（装完、点「重新检测」）：等试跑结果出来再返回，调用方据此判断装好没有。
    if (fresh) await run;
    return true;
  }
  // fresh：装完、点「重新检测」时不用定位中心的 2 分钟缓存；启动和打开启动中心时走缓存。
  async function refreshInstall({ fresh = false } = {}) {
    const harnessReady = refreshLocated({ fresh });
    setup = await ipcRenderer.invoke('community:setup');
    if (await harnessReady) {
      for (const kind of BADGE_KINDS) paintLocated(kind);
      return setup;
    }
    for (const kind of ['claude', 'codex']) {
      const button = document.querySelector(`.new-session-option[data-kind="${kind}"]`);
      const provider = setup.providers?.find(p => p.id === kind);
      if (!button || !provider) continue;
      button.dataset.installed = provider.installed ? '1' : '0';
      const badge = badgeOf(button);
      badge.textContent = provider.installed ? '' : '未安装';
      badge.dataset.status = provider.installed ? '' : 'missing';
      badge.hidden = provider.installed;
    }
    const dsh = document.querySelector('.new-session-option[data-kind="deepseek"]');
    if (dsh) {
      const response = await ipcRenderer.invoke('company-api:get');
      // DSH 终端运行环境装好就能新建会话：启动中心的模型卡选公司模型时会顺手把 DSH 设成公司模型（DSH 在公司版只走公司模型）。
      const ready = !!response?.dshCliReady;
      dsh.dataset.installed = ready ? '1' : '0';
      let badge = dsh.querySelector('.company-cli-status');
      if (!badge) { badge = document.createElement('small'); badge.className = 'company-cli-status'; dsh.append(badge); }
      badge.textContent = ready ? '' : response?.dshRuntimeInstalled || response?.dshCliReady ? '待接入' : '未安装';
      badge.dataset.status = ready ? '' : response?.dshRuntimeInstalled || response?.dshCliReady ? 'pending' : 'missing';
      badge.hidden = ready;
    }
    return setup;
  }
  // 一键安装（2026-11-07）：安装器状态来自主进程（core/cli-tools/installer.js），文字见 renderer/cli-install-view.js。
  async function loadCliState() {
    try { cliState = await ipcRenderer.invoke('cli-tools:state'); } catch { cliState = null; }
    return cliState;
  }
  function renderCliBlock(target, kind) {
    const slot = target?.querySelector(`[data-cli-install="${kind}"]`);
    if (!slot) return;
    slot.innerHTML = cliView.installBlockHtml(kind, cliState);
    void require('./download-source-view').fill(slot, { ipcRenderer });
    slot.querySelector('[data-cli-action="install"]')?.addEventListener('click', () => void runInstall(target, kind));
    slot.querySelector('[data-cli-action="install-git"]')?.addEventListener('click', () => void runGitInstall(target, kind));
    // 取消：点下立刻变「正在取消…」；没取消成就把原因写在按钮下面，按钮恢复可再点（2026-12-02，以前失败被静默吞掉）。
    for (const b of slot.querySelectorAll('[data-cli-action="cancel"]')) b.addEventListener('click', () => {
      const label = b.textContent;
      b.disabled = true; b.textContent = '正在取消…';
      void ipcRenderer.invoke('cli-tools:cancel').catch(error => {
        if (!b.isConnected) return;
        b.disabled = false; b.textContent = label;
        let note = slot.querySelector('[data-cli-cancel-error]');
        if (!note) { note = document.createElement('div'); note.dataset.cliCancelError = '1'; note.className = 'cli-install-note'; note.style.color = 'var(--status-warning)'; note.setAttribute('role', 'alert'); b.insertAdjacentElement('afterend', note); }
        note.textContent = '没能取消：' + (error?.message || '未知原因') + '。可以再点一次，或等它自己结束';
      });
    });
  }
  // Git for Windows（2026-11-07）：挂在 Claude Code 区块下面；主进程先全局找本机的 Git，没有才下载。
  async function runGitInstall(target, kind) {
    cliState = { ...cliState, busy: 'git', tools: { ...cliState?.tools, git: { phase: 'checking' } } };
    renderCliBlock(target, kind);
    let result;
    try { result = await ipcRenderer.invoke('cli-tools:install', { id: 'git' }); }
    catch (error) { result = { ok: false, error: error.message }; }
    if (result?.state) cliState = result.state;
    else cliState = { ...cliState, busy: null, tools: { ...cliState?.tools, git: { phase: 'error', error: result?.error || '未知原因' } } };
    if (dialog === target) renderCliBlock(target, kind);
  }
  let installing = ''; // 正在装、或装完正在检测的那一种：没结束前不下「没认出来」的结论，结果由 runInstall 写
  async function runInstall(target, kind) {
    installing = kind;
    const id = cliView.TOOL_FOR_KIND[kind];
    cliState = { ...cliState, busy: id, tools: { ...cliState?.tools, [id]: { phase: 'checking' } } };
    renderCliBlock(target, kind);
    let result;
    try { result = await ipcRenderer.invoke('cli-tools:install', { id }); }
    catch (error) { result = { ok: false, error: error.message }; }
    if (result?.state) cliState = result.state;
    else cliState = { ...cliState, busy: null, tools: { ...cliState?.tools, [id]: { phase: 'error', error: result?.error || '未知原因' } } };
    // 装好后马上重新检测：启动中心的卡片不用重启 Hub 就能用。
    const ready = !!result?.ok && await detectInstalled(kind);
    installing = '';
    // 装的过程中关窗又打开过：结果写进现在开着的这个安装窗，不是最初那个。
    const win = dialog?.querySelector(`[data-cli-install="${kind}"]`) ? dialog : null;
    if (!win) return;
    renderCliBlock(win, kind);
    if (result?.ok) showInstalled(win, kind, ready);
  }
  // 重新检测：true 装好能用 / false 没认出来 / 'timeout' 一直没有回音（按钮要能再点，不能永远「正在检测…」）。
  const DETECT_LIMIT_MS = 60000;
  async function detectInstalled(kind) {
    let timer;
    const limit = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), DETECT_LIMIT_MS); });
    const run = refreshInstall({ fresh: true }).then(() => (kind === 'deepseek-acp' ? document.querySelector('.new-session-option[data-kind="deepseek"]')?.dataset.installed === '1'
      : !!setup?.providers?.find(p => p.id === kind)?.installed), () => false);
    try { return await Promise.race([run, limit]); } finally { clearTimeout(timer); }
  }
  // DSH 装完没认出来就关了窗、或装的过程中关窗再打开：安装按钮已经没有了，把「重新检测」接回来。
  function resumeInstalled(target, kind) {
    if (kind !== 'deepseek-acp' || dialog !== target || installing || cliState?.tools?.dsh?.phase !== 'done') return;
    if (!target.querySelector('footer [data-api-action="refresh"], footer [data-api-action="finish"]')) showInstalled(target, kind, false);
  }
  function showInstalled(target, kind, result) {
    const ready = result === true;
    const status = target.querySelector('.company-api-message');
    target.querySelector('.company-api-install')?.setAttribute('hidden', '');
    if (status) status.textContent = ready ? `${LABELS[kind]} 已装好，回到启动中心直接新建会话即可；要用公司模型或自有接口时点「配置接口」。`
      : '已安装，但 Hub 还没检测到它，请点「重新检测」，或重启 Hub 后再试。';
    const footer = target.querySelector('footer');
    // DSH 的安装窗没有「重新检测」按钮（Claude Code、Codex 的有）：没认出来时补上，并写明定位中心查到的原因（2026-12-23）。
    if (footer && !ready && !footer.querySelector('[data-api-action="refresh"]')) {
      const again = document.createElement('button');
      again.type = 'button'; again.className = 'primary'; again.dataset.apiAction = 'refresh'; again.textContent = '重新检测';
      again.onclick = async () => {
        again.disabled = true; again.textContent = '正在检测…';
        const ok = await detectInstalled(kind);
        if (dialog !== target) return;
        again.disabled = false; again.textContent = '重新检测';
        showInstalled(target, kind, ok);
      };
      footer.append(again);
    }
    if (status && result === 'timeout') status.textContent = '检测超过 1 分钟还没有结果，请再点一次「重新检测」，或重启 Hub 后再试。';
    const why = result === false && kind === 'deepseek-acp' ? located.dsh?.reason : '';
    if (status && why) status.textContent = `已安装，但还不能用：${why}。处理后点「重新检测」，或重启 Hub 后再试。`;
    if (footer && ready) {
      footer.innerHTML = '<button type="button" data-api-action="configure">配置接口</button><button type="button" class="primary" data-api-action="finish">完成</button>';
      footer.querySelector('[data-api-action="configure"]').onclick = () => void open(kind);
      footer.querySelector('[data-api-action="finish"]').onclick = close;
    }
  }
  function showInstall(kind) {
    const target = makeDialog({ standalone: true });
    const provider = setup?.providers?.find(p => p.id === kind);
    if (kind === 'deepseek-acp') {
      target.innerHTML = heading('安装 DSH 运行环境', 'DSH 运行环境尚未就绪，当前可先配置接口。')
        + `<div data-cli-install="${kind}"></div>`
        + '<div class="company-api-install"><ol><li>安装组织提供的 DSH 终端运行环境（Node 和 DSH 终端界面）。</li><li>在 Token 页「部门 API」点 DSH 的「设置」，选择「公司模型」并保存。</li><li>回到启动中心新建 DSH 会话；在此之前可先使用 Claude Code 或 Codex。</li></ol></div>'
        + '<p class="company-api-message" role="status"></p><footer><button type="button" data-api-action="configure">配置接口</button></footer>';
      bindClose(target);
      target.querySelector('[data-api-action="configure"]').onclick = () => void open(kind);
      renderCliBlock(target, kind);
      void loadCliState().then(() => { if (dialog === target) { renderCliBlock(target, kind); resumeInstalled(target, kind); } });
      return;
    }
    target.innerHTML = heading(`安装 ${LABELS[kind]}`, '安装完成后可沿用本机配置，或填写自己的 API 接口。')
      + `<div data-cli-install="${kind}"></div>`
      + `<div class="company-api-install"><span class="company-api-tag">未安装</span><ol><li>按官方说明安装 ${esc(LABELS[kind])} CLI${kind === 'claude' ? '，Windows 建议同时安装 Git for Windows（没有时 Claude 改用 PowerShell 执行命令）' : ''}。</li><li>完成安装后点击「重新检测」。</li><li>需要自有接口时，到 Token 页「部门 API」点这个工具的「设置」填写。</li></ol></div>`
      + '<p class="company-api-message" role="status"></p><footer><button type="button" data-api-action="docs">查看安装说明</button><button type="button" class="primary" data-api-action="refresh">重新检测</button></footer>';
    bindClose(target);
    target.querySelector('[data-api-action="docs"]').onclick = () => { if (provider?.docs) void shell.openExternal(provider.docs); };
    target.querySelector('[data-api-action="refresh"]').onclick = async event => {
      event.currentTarget.disabled = true;
      try {
        await refreshInstall({ fresh: true });
        if (setup.providers?.find(p => p.id === kind)?.installed) { await open(kind); return; }
        target.querySelector('[role="status"]').textContent = '还未检测到 CLI。请完成安装后重试，或检查安装目录是否已加入 PATH。';
      } catch { target.querySelector('[role="status"]').textContent = '检测失败，请稍后重试。'; }
      finally { target.querySelector('[data-api-action="refresh"]')?.removeAttribute('disabled'); }
    };
    renderCliBlock(target, kind);
    // 读到安装器状态后再画一次。有一键安装时，手动步骤降为次要（「重新检测」不再是主按钮）；
    // 没有一键安装的版本这里保持空白，弹窗和以前一样。
    void loadCliState().then(() => {
      if (dialog !== target) return;
      renderCliBlock(target, kind);
      if (!cliState?.available) return;
      target.querySelector('.company-api-install .company-api-tag')?.replaceWith(Object.assign(document.createElement('p'), { className: 'company-api-note', textContent: '也可以自己按官方说明安装：' }));
      target.querySelector('[data-api-action="refresh"]')?.classList.remove('primary');
    });
  }
  // 同事反馈分不清两种（2026-11-27）：各加一行说明，口径与「问一下 Hub」说明书 3.1 节一致。
  const MODE_NOTES = {
    gateway: '部门统一发的 key，走公司 API 网关，按部门计费，模型由网关提供',
    own: '自己填 URL、模型名和 key，任何兼容 OpenAI 或 Anthropic 的接口都可以',
  };
  function modeSwitch(mode) {
    return '<div class="company-api-mode" role="radiogroup" aria-label="接入方式">'
      + `<button type="button" role="radio" data-api-mode="proxy" aria-checked="${mode === 'proxy'}"><strong>公司模型</strong><small>${snapshot?.proxy?.shared ? '经共享主机，使用团队号池' : '通过本机公司模型通道，使用 CodeAgent 账号'}</small></button>`
      + `<button type="button" role="radio" data-api-mode="gateway" aria-checked="${mode === 'gateway'}"><strong>API 网关 <em class="company-api-new">新</em></strong><small>用部门发的 API key，不需要 CodeAgent</small><small class="company-api-mode-note">${MODE_NOTES.gateway}</small></button>`
      + `<button type="button" role="radio" data-api-mode="own" aria-checked="${mode === 'own'}"><strong>自有接口</strong><small>填写接口地址，或沿用 CLI 本机配置</small><small class="company-api-mode-note">${MODE_NOTES.own}</small></button></div>`;
  }
  // API 网关（2026-11-19 接入，11-20 加一键体检）：地址、Key、模型表各工具共用一份（core/api-gateway.js）；这里选这个工具用网关和它的默认模型。
  // 左边表单，右边分组说明 + 能力表 + 上手说明（renderer/api-gateway-health.js），1440 宽一屏放下。
  // 打开时刷新网关公开目录（不用 key）；key 已存但还没体检过就自动体检一次（开箱即用）。
  const gwHealth = require('./api-gateway-health');
  let gwExtra = { health: null, catalog: null, loaded: false, running: false };
  let gwProgressBound = false;
  // ---------- 多个命名 API 源（2026-12-07 R2，renderer/api-source-models.js） ----------
  // 源列表条在网关页最上面；选中默认源 +「连接设置」时下面是原来的网关表单，其余（其他源、模型勾选、添加源）由这里画。
  const srcView = require('./api-source-models');
  let forTool = false;
  const gwSrc = { id: 'default', tab: 'connect', adding: false, query: '', page: 0, showHidden: false, sources: null, detail: null, loading: false, testing: false, removeArmed: '' };
  const srcStatus = target => target.querySelector('[data-src-panel] [role="status"]') || target.querySelector('form [role="status"]');
  function adoptSources(r) {
    if (Array.isArray(r?.sources)) gwSrc.sources = r.sources;
    if (r?.source) gwSrc.detail = { source: r.source, choices: r.choices || [] };
  }
  function restoreToolSource(kind) {
    const selected = srcView.namedSelection(kind, snapshot?.providers?.[kind]);
    if (selected) viewMode[kind] = 'gateway';
    else delete viewMode[kind];
    Object.assign(gwSrc, { id: selected?.gatewayId || 'default', tab: 'connect', adding: false,
      query: '', page: 0, showHidden: false, detail: null, loading: false, removeArmed: '' });
  }
  async function loadSourceDetail(kind) {
    const request = gwSrc.loading = { sourceId: gwSrc.id };
    const panel = dialog;
    try {
      const r = await ipcRenderer.invoke('api-sources:get', request);
      if (gwSrc.loading === request && gwSrc.id === request.sourceId) adoptSources(r);
    }
    catch { /* 读不到时面板提示重试 */ }
    if (gwSrc.loading !== request) return;
    gwSrc.loading = false;
    if (dialog === panel && panel?.open && panel.querySelector('[data-api-kind][aria-pressed="true"]')?.dataset.apiKind === kind) render(kind);
  }
  function renderSources(target, kind) {
    if (!gwSrc.sources) {
      void ipcRenderer.invoke('api-sources:list').then(r => { adoptSources(r); if (dialog) render(kind); }).catch(() => { gwSrc.sources = []; });
    }
    const sources = gwSrc.sources || [];
    // 列表还没读回来时不判定：否则「管理」指定的源会在列表到达前被冲回默认源（复审 P1-A）。
    if (gwSrc.sources && gwSrc.id !== 'default' && !sources.some(x => x.id === gwSrc.id)) gwSrc.id = 'default';
    target.insertAdjacentHTML('beforeend', `<div class="api-src-head" data-src-head>${srcView.barHtml(sources, gwSrc.id, gwSrc.adding)}`
      + (gwSrc.adding ? '' : `<div class="api-src-tabs" role="tablist"><button type="button" role="tab" data-src-tab="connect" aria-selected="${gwSrc.tab === 'connect'}">连接设置</button><button type="button" role="tab" data-src-tab="models" aria-selected="${gwSrc.tab === 'models'}">模型勾选</button></div>`)
      + '</div>');
    target.querySelectorAll('[data-src-select]').forEach(button => { button.onclick = () => {
      Object.assign(gwSrc, { id: button.dataset.srcSelect, adding: false, page: 0, query: '', showHidden: false, detail: null, removeArmed: '' });
      render(kind);
    }; });
    target.querySelectorAll('[data-src-enable]').forEach(box => { box.onchange = async () => {
      box.disabled = true;
      const r = await ipcRenderer.invoke('api-sources:update', { sourceId: box.dataset.srcEnable, enabled: box.checked }).catch(error => ({ ok: false, error: error.message }));
      adoptSources(r);
      if (!r?.ok) { box.checked = !box.checked; const st = srcStatus(target); if (st) st.textContent = '没改成：' + (r?.error || '未知原因'); }
      render(kind);
    }; });
    // 添加来源只走「连接管理」的一套表单（逐来源授权导入、发送前确认地址都在那里）。
    target.querySelector('[data-src-action="add"]').onclick = () => {
      if (embedded) { gwSrc.adding = false; close(); connPanel()?.focusAdd?.(); return; }
      gwSrc.adding = !gwSrc.adding; render(kind);
    };
    target.querySelectorAll('[data-src-tab]').forEach(button => { button.onclick = () => { gwSrc.tab = button.dataset.srcTab; gwSrc.page = 0; render(kind); }; });
    if (gwSrc.adding && !embedded) { renderAddSource(target, kind); return true; }
    if (gwSrc.id === 'default' && gwSrc.tab === 'connect') return false;
    const detail = gwSrc.detail?.source?.id === gwSrc.id ? gwSrc.detail : null;
    if (!detail) {
      target.insertAdjacentHTML('beforeend', '<div data-src-panel><p class="company-api-note">正在读取这个源的模型表…</p><p class="company-api-message" role="status"></p></div>');
      if (!gwSrc.loading) void loadSourceDetail(kind);
      return true;
    }
    if (gwSrc.tab === 'models') renderPicker(target, kind, detail);
    else renderConnect(target, kind, detail);
    return true;
  }
  function renderAddSource(target, kind) {
    target.insertAdjacentHTML('beforeend', `<div data-src-panel>${srcView.addFormHtml()}</div>`);
    const form = target.querySelector('[data-src-add-form]');
    target.querySelector('[data-src-action="cancel-add"]').onclick = () => { gwSrc.adding = false; render(kind); };
    form.onsubmit = async event => {
      event.preventDefault();
      const submit = form.querySelector('[type="submit"]'), status = form.querySelector('[role="status"]');
      submit.disabled = true; submit.textContent = '验证中…';
      status.textContent = '正在核对模型并等待测试回复，最多 60 秒…';
      try {
        const r = await verifyForm(form, 'api-sources:add', { label: form.elements.label.value, baseURL: form.elements.baseURL.value, apiKey: form.elements.apiKey.value, model: form.elements.model.value, ...srcView.authFields(form) });
        if (!r) return;
        adoptSources(r);
        if (!r?.ok) { status.textContent = '没加上：' + (r?.error || '未知原因'); return; }
        Object.assign(gwSrc, { id: r.sourceId || 'default', adding: false, tab: 'models', page: 0, query: '' });
        render(kind);
        const st = srcStatus(dialog);
        const src = gwSrc.detail?.source;
        if (st && src) st.textContent = `已添加「${src.label}」：共拉到 ${(src.models || []).length} 个对话模型，已勾选 ${(src.enabledModels || []).length} 个${(src.nonChatModels || []).length ? `，${src.nonChatModels.length} 个非对话模型已自动隐藏` : ''}。可随时增减勾选。`;
        void refreshInstall().catch(() => {});
      } catch (error) { status.textContent = '没加上：' + error.message; }
      finally { if (submit.isConnected) { submit.disabled = false; submit.textContent = '验证并添加'; } }
    };
    form.elements.label.focus();
  }
  function renderConnect(target, kind, detail) {
    target.insertAdjacentHTML('beforeend', `<div data-src-panel>${srcView.connectHtml(detail.source)}</div>`);
    const form = target.querySelector('[data-src-connect]'), status = () => form.querySelector('[role="status"]');
    // 「管理」借用 Claude 的面板编辑资料，只有从工具「设置」进入才改变它的新会话来源。
    const selectForTool = forTool;
    if (selectForTool) form.querySelector('[type="submit"]').textContent = `保存并用于 ${LABELS[kind]}`;
    bindModel(form);
    form.elements.supportsAnthropic.onchange = async () => {
      const r = await ipcRenderer.invoke('api-sources:update', { sourceId: gwSrc.id, supportsAnthropic: form.elements.supportsAnthropic.checked }).catch(error => ({ ok: false, error: error.message }));
      adoptSources(r);
      status().textContent = r?.ok ? (form.elements.supportsAnthropic.checked ? '已标记：Claude Code 会话对这个源原样直通 /v1/messages。' : '已取消直通：Claude Code 会话改转成 chat 协议。') : '没改成：' + (r?.error || '未知原因');
    };
    form.querySelector('[data-src-action="refresh"]').onclick = async event => {
      const button = event.currentTarget; button.disabled = true; status().textContent = '正在重新拉取模型表（只拉列表，不跑测速）…';
      const r = await ipcRenderer.invoke('api-sources:refresh', { sourceId: gwSrc.id }).catch(error => ({ ok: false, error: error.message }));
      adoptSources(r); render(kind);
      const st = srcStatus(dialog); if (st) st.textContent = r?.ok ? `已刷新：共 ${(gwSrc.detail?.source?.models || []).length} 个对话模型。新出的模型不会自动勾选，到「模型勾选」里加。` : '没刷新成：' + (r?.error || '未知原因');
    };
    form.querySelector('[data-src-action="remove"]').onclick = async event => {
      const button = event.currentTarget;
      if (gwSrc.removeArmed !== gwSrc.id) { gwSrc.removeArmed = gwSrc.id; button.textContent = '再点一次确认删除'; status().textContent = '删除后这个源的 Key 和勾选都会清掉；已经开着的这个源的会话之后发消息会提示源已删除。'; return; }
      button.disabled = true;
      const r = await ipcRenderer.invoke('api-sources:remove', { sourceId: gwSrc.id }).catch(error => ({ ok: false, error: error.message }));
      adoptSources(r);
      if (!r?.ok) { button.disabled = false; status().textContent = '没删成：' + (r?.error || '未知原因'); return; }
      Object.assign(gwSrc, { id: 'default', tab: 'connect', detail: null, removeArmed: '' });
      render(kind);
      void refreshInstall().catch(() => {});
    };
    form.onsubmit = async event => {
      event.preventDefault();
      const submit = form.querySelector('[type="submit"]'); submit.disabled = true;
      status().textContent = '正在核对模型并等待测试回复，最多 60 秒…';
      try {
        const sourceId = detail.source.id;
        const r = await verifyForm(form, 'api-sources:save', { sourceId, label: form.elements.label.value, baseURL: form.elements.baseURL.value,
          apiKey: form.elements.apiKey.value, model: form.elements.model.value, ...srcView.authFields(form) });
        if (!r) return;
        adoptSources(r);
        if (!r?.ok) { status().textContent = r?.error || '保存没成功'; return; }
        let message = '已保存。新建会话点这个源的模型卡就会用新设置；进行中的会话不受影响。';
        if (selectForTool) {
          const source = r.source;
          if (source?.id !== sourceId || !source.enabled || !source.keySet || !source.model || !source.enabledModels?.includes(source.model)) {
            status().textContent = '已保存来源资料。请先启用来源并选好模型，再保存为新会话来源。';
            return;
          }
          const saved = await ipcRenderer.invoke('company-api:save', { kind, launchPick: { gatewayId: sourceId, model: source.model } })
            .catch(error => ({ ok: false, error: error.message }));
          if (!form.isConnected || !dialog?.open) return;
          if (saved.ok) snapshot = { ...snapshot, providers: saved.providers };
          const chosen = saved.ok && srcView.namedSelection(kind, saved.providers?.[kind]);
          if (chosen?.gatewayId !== sourceId) {
            status().textContent = '已保存来源资料，未切换新会话来源。' + (saved.error || '请检查来源是否启用并勾选了可用模型。');
            return;
          }
          message = `已保存。新建 ${LABELS[kind]} 会话使用「${chosen.label}」的 ${chosen.model}，进行中的会话保持原线路。`;
        }
        render(kind);
        const st = srcStatus(dialog); if (st) st.textContent = message;
        void refreshInstall().catch(() => {});
      } catch (error) { status().textContent = '保存没成功：' + error.message; }
      finally { if (submit.isConnected) submit.disabled = false; }
    };
  }
  function renderPicker(target, kind, detail) {
    target.insertAdjacentHTML('beforeend', `<div data-src-panel>${srcView.pickerHtml(detail.source, detail.choices, gwSrc)}</div>`);
    const panel = target.querySelector('[data-src-panel]'), status = () => panel.querySelector('[role="status"]');
    const save = async (models, note) => {
      const r = await ipcRenderer.invoke('api-sources:set-enabled-models', { sourceId: gwSrc.id, models }).catch(error => ({ ok: false, error: error.message }));
      adoptSources(r);
      if (!r?.ok) { status().textContent = '没保存上：' + (r?.error || '未知原因'); return; }
      render(kind);
      const st = srcStatus(dialog); if (st) st.textContent = note || `已保存勾选：启动中心现在展示这个源的 ${(gwSrc.detail?.source?.enabledModels || []).length} 个模型。`;
    };
    const search = panel.querySelector('[data-src-search]');
    search.oninput = () => {
      gwSrc.query = search.value; gwSrc.page = 0;
      const caret = search.selectionStart;
      render(kind);
      const again = dialog?.querySelector('[data-src-search]');
      if (again) { again.focus(); try { again.setSelectionRange(caret, caret); } catch { /* 搜索框不支持选区时忽略 */ } }
    };
    panel.querySelectorAll('[data-src-model]').forEach(box => { box.onchange = () => void save(srcView.nextEnabled('toggle', detail.source, detail.choices, { id: box.dataset.srcModel, checked: box.checked })); });
    for (const action of ['check-all', 'check-none', 'drop-failed']) {
      const button = panel.querySelector(`[data-src-action="${action}"]`);
      if (button) button.onclick = () => void save(srcView.nextEnabled(action, detail.source, detail.choices),
        action === 'check-none' ? '已清空勾选：启动中心不再展示这个源的模型（源本身仍可用，勾回即恢复）。' : undefined);
    }
    panel.querySelector('[data-src-action="toggle-hidden"]').onclick = () => { gwSrc.showHidden = !gwSrc.showHidden; gwSrc.page = 0; render(kind); };
    panel.querySelectorAll('[data-src-page]').forEach(button => { button.onclick = () => { gwSrc.page = Number(button.dataset.srcPage) || 0; render(kind); }; });
    panel.querySelector('[data-src-fast]').onchange = async event => {
      const r = await ipcRenderer.invoke('api-sources:set-fast-model', { sourceId: gwSrc.id, model: event.target.value }).catch(error => ({ ok: false, error: error.message }));
      adoptSources(r);
      status().textContent = r?.ok ? (event.target.value ? `后台起标题等不带工具的小请求改用 ${event.target.value}。` : '后台小请求不改道，用会话当前模型。') : '没改成：' + (r?.error || '未知原因');
    };
    const customInput = panel.querySelector('[data-src-custom]'), customButton = panel.querySelector('[data-src-action="add-custom"]');
    customInput.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); customButton.click(); } };
    customButton.onclick = async () => {
      const name = customInput.value.trim();
      if (!name) { status().textContent = '先填模型名。'; customInput.focus(); return; }
      customButton.disabled = true; customButton.textContent = '检测中…';
      status().textContent = `正在检测 ${name}：发一句极短的话，接口排队时可能要等十几秒…`;
      const r = await ipcRenderer.invoke('api-sources:add-model', { sourceId: gwSrc.id, model: name }).catch(error => ({ ok: false, error: error.message }));
      adoptSources(r);
      if (!r?.ok) { customButton.disabled = false; customButton.textContent = '检测并加入'; status().textContent = '没加上：' + (r?.error || '未知原因'); return; }
      render(kind);
      const st = srcStatus(dialog); if (st) st.textContent = `${r.already ? '模型表里已经有' : '已测通并加入'} ${r.model}，已勾选展示。`;
    };
    const testButton = panel.querySelector('[data-src-action="test"]');
    if (gwSrc.testing) { testButton.disabled = true; testButton.textContent = '测速中…'; }
    testButton.onclick = async () => {
      const count = (detail.source.enabledModels || []).length;
      if (!count) { status().textContent = '还没勾选模型：先勾几个常用的，再测速。'; return; }
      gwSrc.testing = true; testButton.disabled = true; testButton.textContent = '测速中…';
      status().textContent = `正在测速已勾选的 ${count} 个模型：每个发一句极短的话，约 10–60 秒…`;
      const started = Date.now();
      try {
        const r = await ipcRenderer.invoke('api-sources:healthcheck', { sourceId: gwSrc.id });
        gwSrc.testing = false;
        if (r?.ok) await loadSourceDetail(kind); else if (dialog) render(kind);
        const st = srcStatus(dialog);
        const rows = (gwSrc.detail?.choices || []).filter(c => (r?.tested || []).includes(c.id));
        const ok = rows.filter(c => c.ok).length;
        if (st) st.textContent = r?.ok ? `测速完成（${Math.round((Date.now() - started) / 1000)} 秒）：${rows.length} 个里 ${ok} 个能用${ok < rows.length ? '；失败的可点「剔除体检失败」' : ''}。` : '测速没完成：' + (r?.message || r?.error || '未知原因');
      } catch (error) { gwSrc.testing = false; render(kind); const st = srcStatus(dialog); if (st) st.textContent = '测速没完成：' + error.message; }
    };
  }
  // 测速进度：只更新当前打开的这个源的那一行标签。
  ipcRenderer.on('api-gateway:health-progress', (_event, row) => {
    if (!row?.id || (row.sourceId || 'default') !== gwSrc.id) return;
    const tag = dialog?.querySelector(`[data-src-picker] [data-src-row="${CSS.escape(row.id)}"] .api-src-tag`);
    if (!tag) return;
    const t = srcView.healthTag(row);
    tag.dataset.state = t.state; tag.textContent = t.text;
  });
  function renderGateway(target, kind, value) {
    gwHealth.ensureStyle();
    if (renderSources(target, kind)) return;
    if (gwExtra.for !== dialog) gwExtra = { ...gwExtra, loaded: false, for: dialog }; // 每次打开设置都刷新一次目录
    const g = snapshot?.gateway || { baseURL: '', keySet: false, choices: [], model: '' };
    const current = value.backend === 'proxy' && value.upstream === 'gateway' ? value.model : g.model;
    const others = KINDS.filter(k => k !== kind && !(snapshot?.providers?.[k]?.backend === 'proxy' && snapshot.providers[k].upstream === 'gateway'));
    const optionsHtml = (gw, chosen) => {
      if (!gw.keySet) return '<option value="">自动识别</option>';
      const choices = gw.choices?.length ? gw.choices : [{ id: gw.model, label: gw.model, note: '' }];
      return choices.map(c => `<option value="${esc(c.id)}"${c.id === chosen ? ' selected' : ''}>${esc(c.id)}${c.note ? ' — ' + esc(c.note) : ''}</option>`).join('')
        + (gw.keySet ? '<option value="__custom__">手填模型名…</option>' : '');
    };
    const gwHost = (() => { try { return new URL(g.baseURL).host; } catch { return ''; } })();
    target.insertAdjacentHTML('beforeend', '<div class="api-gw-layout"><form data-gateway-form>'
      // 界面不写平台名（公开版用词合规，2026-11-21 负责人定）：标题旁显示预填的网关地址，同事靠它认出是哪个网关。
      + `<p class="company-api-note api-gw-intro">API 网关${gwHost ? ` <code class="api-gw-host" data-api-gw-host>${esc(gwHost)}</code>` : ''}：只填部门发的 key，地址已预填。Claude Code、Codex、DSH 都能用。</p>`
      + `<label>网关地址<input name="baseURL" value="${esc(g.baseURL)}" spellcheck="false" autocomplete="off"></label>`
      + `<label><span>API key${require('./launch-field-hint').iconHintHtml(require('./credential-hints').gatewayKey())}</span><input name="apiKey" type="password" placeholder="${g.keySet ? '已加密保存；留空保留原 key' : '粘贴部门发的 key（通常以 sk- 开头）'}" spellcheck="false" autocomplete="off"></label>`
      + `<label>默认模型<select name="model">${optionsHtml(g, current)}</select></label>`
      + srcView.authHtml(g)
      // 手填模型（R45）：表里没有、网关实际能用的模型（如带日期后缀的版本），先试跑一句测通再加进表。
      + '<div class="api-gw-custom" data-gw-custom hidden><input data-gw-custom-input maxlength="128" placeholder="模型名，例如 deepseek-v4.1-flash-1017" aria-label="手填模型名" spellcheck="false" autocomplete="off"><button type="button" data-api-action="gw-custom-check">检测并加入</button></div>'
      + (others.length ? `<label class="company-api-check"><input type="checkbox" name="alsoOthers"${g.keySet ? '' : ' checked'}> ${others.map(k => esc(LABELS[k])).join('、')} 也用网关</label>` : '')
      + `<div class="company-proxy-state" data-proxy-state="${g.keySet ? 'running' : 'stopped'}"><div><span class="company-proxy-dot" aria-hidden="true"></span><strong>${g.keySet ? `网关：key 已保存 · ${(g.models || []).length} 个对话模型${g.group ? ` · ${esc(g.group)} 分组` : ''}` : '网关：还没保存 key'}</strong></div>`
      + '<p>Key 只存在本机，用 Windows 账户加密。保存时不自动测速；要看各模型首字快慢，点「测速已勾选模型」（只测已勾选的，免得被限流）。</p></div>'
      + '<p class="company-api-message" role="status" aria-live="polite"></p><footer>'
      + `<button type="button" data-api-action="gw-health"${g.keySet ? '' : ' disabled'}>测速已勾选模型</button>`
      + (g.keySet ? '<button type="button" data-api-action="gw-clear">删除 key</button>' : '')
      + '<button type="button" data-api-action="close">取消</button><button type="submit" class="primary">保存配置</button></footer></form>'
      + `<div data-api-gw-slot>${gwHealth.asideHtml({ gateway: g, ...gwExtra }, gwExtra.running)}</div></div>`);
    target.querySelector('[data-api-action="close"]').onclick = close;
    const form = target.querySelector('form[data-gateway-form]');
    const status = () => target.querySelector('form [role="status"]');
    const hooks = {
      shell,
      focusKey: () => { form.elements.apiKey.focus(); status().textContent = '把 key 重新粘贴到「API key」里，点「保存配置」。'; },
      rerun: () => void runHealth(),
      // 关闭 / 恢复某个模型的思考：存进设置、热更新给反代；表里这一行就地改成「已关闭」，下次体检按新设置试跑。
      setThinking: async (id, enabled) => {
        if (!id) return;
        const r = await ipcRenderer.invoke('api-gateway:set-thinking', { model: id, enabled }).catch(error => ({ ok: false, error: error.message }));
        if (!r?.ok) { status().textContent = '没改成：' + (r?.error || '未知原因'); return; }
        adopt(r);
        if (gwExtra.health?.rows) gwExtra.health = { ...gwExtra.health, rows: gwExtra.health.rows.map(x => (x.id === id ? { ...x, noThinking: !enabled } : x)) };
        paintAside();
        status().textContent = enabled ? `已恢复 ${id} 的思考。` : `已对 ${id} 关闭思考：之后的新请求直接回答，不再先想。点「测速已勾选模型」可以看关掉后的首字时间。`;
      },
      // Claude Code 走不走网关原生接口（2026-12-16）：默认自动直通、网关不支持时自动转 chat；这里是按模型的「改回转 chat / 恢复直通」。
      setClaudeNative: async (id, enabled) => {
        if (!id) return;
        const r = await ipcRenderer.invoke('api-gateway:set-claude-native', { model: id, enabled }).catch(error => ({ ok: false, error: error.message }));
        if (!r?.ok) { status().textContent = '没改成：' + (r?.error || '未知原因'); return; }
        adopt(r); // 回包里的体检表已按新设置和反代记忆重算了「Claude 实际走哪条接口」
        paintAside();
        if (r.warning) { status().textContent = `${id}：${r.warning}`; return; }
        status().textContent = enabled ? `${id}：Claude Code 下一条请求起优先走网关原生接口（网关不支持时自动转 chat）。` : `${id}：Claude Code 改回转 chat 接口（旧做法），下一条请求起生效。`;
      },
      pickModel: (id, from) => {
        if (!id) { status().textContent = '体检里还没有能用的模型，先点「测速已勾选模型」看看各模型的情况。'; return; }
        form.elements.model.value = id;
        status().textContent = `已把默认模型换成 ${id}${from ? `（${from} 暂不可用）` : ''}，点「保存配置」生效。`;
      },
    };
    const paintAside = () => {
      const slot = target.querySelector('[data-api-gw-slot]');
      if (!slot) return;
      slot.innerHTML = gwHealth.asideHtml({ gateway: snapshot?.gateway || g, ...gwExtra }, gwExtra.running);
      gwHealth.bind(slot, { gateway: snapshot?.gateway || g, ...gwExtra }, hooks);
    };
    const adopt = r => {
      if (!r) return;
      if (r.gateway) snapshot = { ...snapshot, gateway: r.gateway, providers: r.providers || snapshot?.providers };
      if ('health' in r) gwExtra.health = r.health;
      if (r.claudeRoutes) gwExtra.claudeRoutes = r.claudeRoutes;
      if ('catalog' in r) gwExtra.catalog = r.catalog;
      gwExtra.loaded = true;
      const select = form.isConnected ? form.elements.model : null;
      if (select && r.gateway) { const keep = select.value; select.innerHTML = optionsHtml(r.gateway, r.gateway.choices?.some(c => c.id === keep) ? keep : r.gateway.model); }
    };
    async function runHealth() {
      const button = target.querySelector('[data-api-action="gw-health"]');
      if (button) button.disabled = true;
      gwExtra.running = true; paintAside();
      status().textContent = '正在测速：已勾选的模型各发一句极短的话，测首字时间、工具调用和思考，约 10–60 秒…';
      try {
        const r = await ipcRenderer.invoke('api-gateway:healthcheck');
        gwExtra.running = false; adopt(r); paintAside();
        if (!r?.ok) { status().textContent = '体检没完成：' + (r?.message || r?.error || '未知原因'); return; }
        const rows = gwExtra.health?.rows || [];
        const ok = rows.filter(x => x.ok), tools = ok.filter(x => x.tools === true);
        const tested = rows.filter(x => !x.pending);
        status().textContent = `测速完成：测了 ${tested.length} 个已勾选模型，${tested.filter(x => x.ok).length} 个能用${tools.length ? `，${tools.length} 个会调用工具` : ''}${ok.length < tested.length ? '；不能用的看右边原因和按钮' : ''}。`;
      } catch (error) { gwExtra.running = false; paintAside(); status().textContent = '体检没完成：' + error.message; }
      finally { const b = target.querySelector('[data-api-action="gw-health"]'); if (b && snapshot?.gateway?.keySet) b.disabled = false; }
    }
    if (!gwProgressBound) {
      gwProgressBound = true;
      ipcRenderer.on('api-gateway:health-progress', (_event, row) => {
        const slot = dialog?.querySelector('[data-api-gw-slot]');
        // 这张能力表是默认源的：其他源的测速进度不画进来（R2）。
        if (!slot || !row?.id || (row.sourceId || 'default') !== 'default') return;
        gwHealth.updateRow(slot, row);
      });
    }
    paintAside();
    target.querySelector('[data-api-action="gw-health"]').onclick = () => void runHealth();
    // 默认模型下拉选「手填模型名…」：展开输入框；检测通过就加进下拉并选中，不通在状态行写原因。
    const customBox = form.querySelector('[data-gw-custom]');
    bindModel(form);
    let lastPick = form.elements.model.value;
    form.elements.model.addEventListener('change', () => {
      const picking = form.elements.model.value === '__custom__';
      if (customBox) customBox.hidden = !picking;
      if (picking) { form.elements.model.value = lastPick; form.querySelector('[data-gw-custom-input]')?.focus(); status().textContent = '填模型名后点「检测并加入」：先发一句极短的话测通，再加进模型表。'; }
      else lastPick = form.elements.model.value;
    });
    const customCheck = form.querySelector('[data-api-action="gw-custom-check"]');
    // 手填框里按回车 =「检测并加入」，不提交外层表单（R45-3 审查 P2-4）。
    form.querySelector('[data-gw-custom-input]')?.addEventListener('keydown', event => {
      if (event.key !== 'Enter') return;
      event.preventDefault(); customCheck?.click();
    });
    if (customCheck) customCheck.onclick = async () => {
      const input = form.querySelector('[data-gw-custom-input]'), name = input.value.trim();
      if (!name) { status().textContent = '先填模型名。'; input.focus(); return; }
      customCheck.disabled = true; status().textContent = `正在检测 ${name}：发一句极短的话，网关排队时可能要等十几秒…`;
      try {
        const r = await ipcRenderer.invoke('api-gateway:add-model', { model: name });
        if (r?.gateway) snapshot = { ...snapshot, gateway: r.gateway, providers: r.providers || snapshot?.providers };
        if (!r?.ok) { status().textContent = `没加上：${r?.error || '未知原因'}`; return; }
        form.elements.model.innerHTML = optionsHtml(snapshot.gateway, r.model);
        form.elements.model.value = r.model; lastPick = r.model;
        customBox.hidden = true; input.value = '';
        adopt(r); paintAside(); // 能力表加上这个手填模型的一行
        status().textContent = `${r.already ? '模型表里已经有' : '已测通并加入'} ${r.model}，已选为默认模型；点「保存配置」生效。`;
      } catch (error) { status().textContent = '没加上：' + error.message; }
      finally { customCheck.disabled = false; }
    };
    // 打开时：只刷新公开目录（不用 key、不耗额度）。不再自动体检（R2：几十个模型连发请求会被限流），要测速由用户点按钮。
    if (!gwExtra.loaded) {
      void ipcRenderer.invoke('api-gateway:catalog').then(r => {
        if (!form.isConnected) return;
        adopt(r); paintAside();
      }).catch(() => {});
    }
    const clearButton = target.querySelector('[data-api-action="gw-clear"]');
    // 删除要点两次（与连接管理总览一致）：第一次只改按钮文字提示，第二次才清除本机保存的 key。
    if (clearButton) clearButton.onclick = async () => {
      if (clearButton.dataset.armed !== '1') {
        clearButton.dataset.armed = '1';
        clearButton.textContent = '确认删除 key';
        status().textContent = '再点一次「确认删除 key」清除本机保存的 key。已开的会话不受影响。';
        return;
      }
      try {
        const r = await ipcRenderer.invoke('api-gateway:clear');
        snapshot = { ...snapshot, gateway: r.gateway, providers: r.providers || snapshot.providers };
        render(kind);
        dialog.querySelector('form [role="status"]').textContent = '已删除本机保存的 key。用网关的会话之后发消息会提示重新粘贴 key。';
      } catch (error) { status().textContent = '没删成：' + error.message; }
    };
    form.onsubmit = async event => {
      event.preventDefault();
      const save = form.querySelector('[type="submit"]');
      const typedKey = form.elements.apiKey.value.trim();
      save.disabled = true;
      status().textContent = '正在核对模型并等待测试回复，最多 60 秒…';
      try {
        const kinds = [kind, ...(form.elements.alsoOthers?.checked ? others : [])];
        const r = await verifyForm(form, 'api-gateway:save', { baseURL: form.elements.baseURL.value, apiKey: form.elements.apiKey.value, model: form.elements.model.value, ...srcView.authFields(form), useFor: kinds });
        if (!r) return;
        if (r?.gateway) snapshot = { ...snapshot, gateway: r.gateway, providers: r.providers || snapshot.providers };
        if (!r?.ok) { status().textContent = r?.error || '保存没成功'; return; }
        const fresh = await ipcRenderer.invoke('company-api:get');
        if (!form.isConnected || !dialog?.open) return;
        if (fresh?.ok) snapshot = fresh;
        // 保存回执已包含最新的来源列表。另发一次列表请求会重画表单，抹掉刚显示的保存结果。
        adoptSources(r);
        gwExtra = { health: r.health ?? gwExtra.health, catalog: r.catalog ?? gwExtra.catalog, claudeRoutes: r.claudeRoutes ?? gwExtra.claudeRoutes, loaded: true, running: false, for: dialog };
        render(kind);
        dialog.querySelector('form [role="status"]').textContent = `已保存。新建 ${kinds.map(k => LABELS[k]).join('、')} 会话走网关（${snapshot?.gateway?.model || form.elements.model.value}）；进行中的会话保持原线路。`;
        // 保存只测单个模型，不自动批量测速（R2）；主进程还在跑上一轮测速时接上显示进度。
        if (r.healthRunning) dialog.querySelector('[data-api-action="gw-health"]')?.click();
        else if (typedKey) dialog.querySelector('form [role="status"]').textContent += ' 要看各模型快慢，到「模型勾选」挑常用的，再点「测速已勾选模型」。';
        void refreshInstall().catch(() => {});
      } catch (error) { status().textContent = '保存没成功：' + error.message; }
      finally { save.disabled = false; }
    };
  }
  const FALLBACK_REASON_TEXT = {
    SIGNER_NATIVE_LOAD_FAILED: '新版的签名组件没加载成功',
    SIGNER_NATIVE_CREATE_FAILED: '新版的签名组件初始化没成功',
    SIGNER_NATIVE_FILES_MISSING: '没找到新版的签名组件文件',
    CODEAGENT_CLI_MISSING: '没找到新版的命令行程序',
    CODEAGENT_CLI_UNAVAILABLE: '新版的命令行程序暂时无法运行',
    SIGNER_INIT_FAILED: '新版的签名组件运行中断，已自动退回上一版',
  };
  function proxyStatusHtml(kind) {
    const proxy = snapshot?.proxy;
    const dshHint = kind === 'deepseek-acp' && !snapshot?.dshCliReady ? '<p class="company-api-note company-proxy-warn">DSH 终端运行环境还没装好，装好后才能新建 DSH 会话。可在启动中心点 DSH 卡片「一键安装」，或在命令行执行 <code>npm i -g @deepseek-ai/dsh @deepseek-harness-tui/dsh-tui</code>，装完重新打开设置即可。</p>' : '';
    if (!proxy) return '<div class="company-proxy-state" data-proxy-state="unknown"><p>保存后由 Hub 在后台启动反代。</p></div>' + dshHint;
    if (proxy.shared) return `<div class="company-proxy-state" data-proxy-state="${esc(proxy.state)}"><strong>共享主机${proxy.state === 'running' ? '已连接' : '暂不可用'}</strong><p>${esc(proxy.message)}</p><p>主机各号的可用模型和额度见右侧「共享号池额度」。</p></div>` + dshHint;
    const all = proxy.accounts || [];
    const pool = all.filter(a => a.kind !== 'personal');
    const cooling = all.filter(a => a.coolingUntil && a.coolingUntil > Date.now()).length;
    const accounts = all.length ? `个人账号${pool.length ? ` + 号池 ${pool.length} 个号` : ''}${cooling ? `（${cooling} 个冷却中）` : ''}` : '个人账号与号池（启动后显示）';
    const fallback = proxy.firstInit?.fallback?.active ? proxy.firstInit.fallback : null;
    const fallbackReason = fallback ? (FALLBACK_REASON_TEXT[fallback.reason] || '新版签名初始化未完成') : '';
    const fallbackInst = fallback?.installedVersion ? `已装新版 ${esc(fallback.installedVersion)}，` : '';
    const fallbackNext = fallback?.workerReverted
      ? '点下方按钮重新连接公司模型可再次尝试新版。'
      : '后台空闲时会自动重探新版，也可点下方按钮重新连接公司模型立即重试新版。';
    return `<div class="company-proxy-state" data-proxy-state="${esc(proxy.state)}"><div><span class="company-proxy-dot" aria-hidden="true"></span>`
      + `<strong>公司模型服务：${esc(PROXY_STATE[proxy.state] || '状态待确认')}</strong></div>`
      + `<p>${esc(proxy.message || (proxy.state === 'stopped' ? '保存后自动启动，随 Hub 一起退出。' : ''))}</p>`
      + (fallback && proxy.state === 'running'
        ? `<p class="company-proxy-warn" data-proxy-fallback-note>当前正在使用旧版 CodeAgent ${esc(fallback.usedVersion)} 签名运行（${fallbackInst}${esc(fallbackReason)}）。${fallbackNext}</p>`
          + `<details class="company-proxy-fallback-detail" data-fallback-detail><summary>查看详情</summary><p>诊断码：<code>${esc(fallback.reason || 'FALLBACK')}</code>${fallback.installedVersion ? ` · 已装版本：<code>${esc(fallback.installedVersion)}</code>` : ''} · 当前签名版本：<code>${esc(fallback.usedVersion)}</code></p></details>`
        : '')
      + (!fallback && proxy.firstInit?.ran && proxy.state === 'running' ? `<p>首次签名初始化已完成（用时约 ${Math.max(1, Math.round((proxy.firstInit.ms || 0) / 1000))} 秒），之后启动直接复用，CodeAgent 升级后会自动重做一次。</p>` : '')
      + `<p>可用账号：${esc(accounts)}。每个会话固定用一个号，号被限流时自动换号，号池都不可用时改用个人账号。</p></div>` + dshHint;
  }
  // 所在区域：显示现在用的是哪个区、从哪里得来；识别不出来时提示选择。下拉框选了就写进上游配置并重启反代。
  const ZONE_NAMES = { blue: '蓝区', green: '绿区', yellow: '黄区' };
  function zoneHtml() {
    const proxy = snapshot?.proxy;
    if (proxy?.shared) return '<p class="company-api-note">账号登录、区域和号池调度由共享主机管理，同事端无需设置。</p>';
    const chosen = proxy?.chosenZone?.zone || '';
    const unknown = proxy?.code === 'ZONE_UNKNOWN';
    // 本机没有 CodeAgent 时区域永远读不出来，别一直显示「正在识别…」。
    const noCodeAgent = Array.isArray(proxy?.missing) && proxy.missing.includes('codeagentVersion');
    const text = proxy?.mock ? '模拟上游（测试用）不按区域路由。' : proxy?.zone?.text || (noCodeAgent ? '这台电脑上没找到 CodeAgent，没法自动识别区域。装好 CodeAgent 并登录后会自动识别；也可以先在上面直接选。没有 CodeAgent 账号时，改用「API 网关」或「自有接口」。' : unknown ? '还没识别出你所在的区域（蓝区 / 绿区 / 黄区），请在下面选择。选错了，公司模型的请求会全部失败。'
      : proxy?.state === 'running' || proxy?.state === 'not-ready' ? '正在识别…' : '反代启动后显示识别结果。');
    const options = [['', '自动识别（读 CodeAgent 的配置）'], ...Object.entries(ZONE_NAMES)];
    return `<div class="company-proxy-zone${unknown ? ' company-proxy-warn' : ''}" data-zone-state="${unknown ? 'unknown' : proxy?.zone?.zone ? 'known' : 'pending'}">`
      + `<label>所在区域<select name="zone" data-proxy-zone-select>`
      + options.map(([id, label]) => `<option value="${id}"${id === chosen ? ' selected' : ''}>${esc(label)}</option>`).join('')
      + `</select></label><p data-proxy-zone-text>${esc(text)}</p></div>`;
  }
  function bindZone(target) {
    const select = target.querySelector('[data-proxy-zone-select]');
    if (!select) return;
    select.onchange = async () => {
      const status = target.querySelector('[role="status"]'), zone = select.value;
      select.disabled = true;
      status.textContent = zone ? `已改为${ZONE_NAMES[zone]}，正在重新启动模型通道…` : '已改为自动识别，正在重新启动模型通道…';
      try {
        const result = await ipcRenderer.invoke('company-proxy:set-zone', { zone });
        snapshot = { ...snapshot, proxy: result?.proxy || snapshot?.proxy };
        refreshProxyBlocks(target);
        status.textContent = result?.ok ? '区域已保存，反代已按新区域重启。' : '区域没保存：' + (result?.error || '未知原因');
      } catch (error) { status.textContent = '区域没保存：' + error.message; }
      finally { select.disabled = false; }
    };
  }
  function externalCliHtml() {
    const ext = snapshot?.externalCli;
    const on = ext?.enabled === true;
    if (snapshot?.proxy?.shared && !on) return '';
    const port = ext?.port || snapshot?.proxy?.port || 18765;
    const dshSkipped = on && ext?.dshSynced === false;
    const summary = on
      ? `外部命令行接入：已开启（本机 Claude Code、Codex、DSH 可经 127.0.0.1:${port} 直接调用）`
      : '外部命令行接入：未开启（展开可在命令行里用公司模型）';
    const noteText = on
      ? (dshSkipped
        ? '已同步给命令行里的 Claude Code 与 Codex（DSH 为手写 YAML 未改动，可用数据目录 external-cli 下的 hubh-dsh.cmd 启动）。HUB-H 关着时它们会连不上，关闭这个开关就恢复原样。'
        : '已同步给命令行里的 Claude Code、Codex、DSH。HUB-H 关着时它们会连不上，关闭这个开关就恢复原样。')
      : '开启后，命令行里的 Claude Code、Codex、DSH 也能用公司模型。HUB-H 关着时它们会连不上，关闭这个开关就恢复原样。';
    const whatHtml = '<details class="company-external-cli-what" data-external-cli-what>'
      + '<summary>查看会改什么</summary>'
      + '<ul>'
      + '<li><code>~/.claude/settings.json</code>：修改 <code>env</code> 下的本机接口地址、口令、默认模型与 <code>NO_PROXY</code></li>'
      + '<li><code>~/.codex/config.toml</code>：修改 <code>model</code>、<code>model_provider</code>、<code>model_catalog_json</code>、<code>web_search</code> 与 <code>[model_providers.company-proxy]</code>（绝不碰 <code>~/.codex/auth.json</code>）</li>'
      + '<li><code>~/.dsh/settings.yaml</code>：仅在原文件为 JSON 格式时写入 <code>company-proxy</code> 提供方（手写 YAML 不改动）</li>'
      + '</ul>'
      + '<p>默认关闭；写入的本机口令仅限 127.0.0.1 有效、不含公司账号原始登录凭据（仅当前系统登录账号下的本机进程可读），可随时点「作废并重置本机口令」立即失效。关闭开关即逐字节还原（卸载 HUB-H 前请先关闭）。</p>'
      + '</details>';
    return `<details class="company-external-cli" data-external-cli${on ? ' open' : ''}>`
      + `<summary>${esc(summary)}</summary>`
      + `<div class="company-external-cli-body">`
      + `<p class="company-api-note" data-external-cli-note>${esc(noteText)}</p>`
      + whatHtml
      + `<div class="company-external-cli-actions">`
      + `<button type="button" data-api-action="external-cli-toggle">${on ? '关闭并还原原配置' : '开启并同步外部配置'}</button>`
      + (!snapshot?.proxy?.shared ? `<button type="button" data-api-action="external-cli-copy">复制接口地址与密钥</button>` : '')
      + (!snapshot?.proxy?.shared ? `<button type="button" data-api-action="external-cli-rotate-key">作废并重置本机口令</button>` : '')
      + `</div></div></details>`;
  }
  function bindExternalCli(target) {
    const toggle = target.querySelector('[data-api-action="external-cli-toggle"]');
    const copy = target.querySelector('[data-api-action="external-cli-copy"]');
    const rotate = target.querySelector('[data-api-action="external-cli-rotate-key"]');
    const status = () => target.querySelector('[role="status"]');
    if (toggle) {
      toggle.onclick = async () => {
        const nextEnabled = !(snapshot?.externalCli?.enabled === true);
        const model = target.querySelector('form[data-proxy-form]')?.elements?.model?.value || '';
        toggle.disabled = true;
        if (status()) status().textContent = nextEnabled ? '正在启动本机反代并同步外部命令行配置…' : '正在还原外部命令行原有配置…';
        try {
          const r = await ipcRenderer.invoke('company-proxy:external-cli', { enabled: nextEnabled, model });
          if (r?.externalCli || r?.proxy) {
            snapshot = { ...snapshot, externalCli: r.externalCli || snapshot?.externalCli, proxy: r.proxy || snapshot?.proxy };
            refreshProxyBlocks(target);
          }
          if (!r?.ok) throw new Error(r?.error || '操作没成功');
          if (status()) {
            status().textContent = nextEnabled
              ? (r.externalCli?.dshSynced === false
                ? 'Claude Code 与 Codex 已同步；DSH 为手写 YAML 未改动（可用 hubh-dsh.cmd 启动）。'
                : '外部命令行配置已同步（关闭开关可随时还原）。')
              : (r.dshSkippedYaml
                ? 'Claude Code 与 Codex 已还原；检测到 ~/.dsh/settings.yaml 已改为 YAML 格式，未覆盖你的 YAML 文件。'
                : '已关闭外部接入并还原原有配置。');
          }
        } catch (error) {
          if (status()) status().textContent = (nextEnabled ? '同步没成功：' : '还原没成功：') + error.message;
        } finally { toggle.disabled = false; }
      };
    }
    if (copy) {
      copy.onclick = async () => {
        copy.disabled = true;
        if (status()) status().textContent = '正在读取本机反代连接信息…';
        try {
          const r = await ipcRenderer.invoke('company-proxy:external-snippet');
          if (!r?.ok || !r?.snippet) throw new Error(r?.error || '未能生成连接信息');
          if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(r.snippet);
          if (status()) status().textContent = '已复制本机接口地址与密钥（仅本机 127.0.0.1 可用）。';
        } catch (error) {
          if (status()) status().textContent = '复制没成功：' + error.message;
        } finally { copy.disabled = false; }
      };
    }
    if (rotate) {
      rotate.onclick = async () => {
        rotate.disabled = true;
        if (status()) status().textContent = '正在作废旧口令并重启本机反代…';
        try {
          const r = await ipcRenderer.invoke('company-proxy:rotate-key');
          if (!r?.ok) throw new Error(r?.error || '重置口令没成功');
          snapshot = { ...snapshot, externalCli: r.externalCli || snapshot?.externalCli, proxy: r.proxy || snapshot?.proxy };
          refreshProxyBlocks(target);
          if (status()) {
            status().textContent = snapshot?.externalCli?.enabled
              ? '旧口令已立即作废，本机反代与外部受管配置已同步换上新口令。'
              : '旧口令已立即作废，此前导出或残留的本机口令均已失效。';
          }
        } catch (error) {
          if (status()) status().textContent = '重置口令没成功：' + error.message;
        } finally { rotate.disabled = false; }
      };
    }
  }
  function refreshProxyBlocks(target) {
    const kind = target.closest('dialog')?.querySelector('[data-api-kind][aria-pressed="true"]')?.dataset.apiKind;
    const block = target.querySelector('[data-proxy-status]');
    if (block && kind) block.innerHTML = proxyStatusHtml(kind);
    const zone = target.querySelector('[data-proxy-zone]');
    if (zone && !zone.querySelector('select:focus')) { zone.innerHTML = zoneHtml(); bindZone(target); }
    const ext = target.querySelector('[data-external-cli-wrap]');
    if (ext) { ext.innerHTML = externalCliHtml(); bindExternalCli(target); }
  }
  function renderProxy(target, kind, value) {
    const models = value.models?.length ? value.models : [{ id: 'GLM-5.2-WX', label: 'GLM-5.2-WX' }, { id: 'deepseek-v4.1-flash-1017', label: 'DeepSeek V4.1 Flash' }];
    const current = value.backend === 'proxy' && value.upstream !== 'gateway' ? value.model : models[0].id;
    target.insertAdjacentHTML('beforeend', '<form data-proxy-form><label>默认模型<select name="model">'
      + models.map(m => `<option value="${esc(m.id)}"${m.id === current ? ' selected' : ''}>${esc(m.label)}</option>`).join('') + '</select></label>'
      + `<div data-proxy-zone>${zoneHtml()}</div>`
      + `<div data-proxy-status>${proxyStatusHtml(kind)}</div>`
      + `<div data-external-cli-wrap>${externalCliHtml()}</div>`
      + '<p class="company-api-note">只用 CodeAgent 已登录的账号，不会替你登录或刷新登录；公司模型不支持联网搜索。新建会话时也可在模型菜单里换另一个模型。</p>'
      + `<p class="company-api-message" role="status" aria-live="polite"></p><footer><button type="button" data-api-action="proxy-restart">${snapshot?.proxy?.shared ? '重新连接主机' : '重新启动模型通道'}</button><button type="button" data-api-action="close">取消</button><button type="submit" class="primary">保存配置</button></footer></form>`);
    target.querySelector('[data-api-action="close"]').onclick = close;
    bindZone(target);
    bindExternalCli(target);
    target.querySelector('[data-api-action="proxy-restart"]').onclick = async event => {
      const button = event.currentTarget, status = target.querySelector('[role="status"]');
      button.disabled = true;
      status.textContent = snapshot?.proxy?.shared ? '正在重新连接共享主机…' : '正在重新启动模型通道…';
      try {
        const result = await ipcRenderer.invoke('company-proxy:restart');
        snapshot = { ...snapshot, proxy: result?.proxy || snapshot?.proxy };
        refreshProxyBlocks(target);
        status.textContent = result?.ok ? '反代已重新启动。' : '重新启动失败：' + (result?.error || '未知原因');
      } catch (error) { status.textContent = '重新启动失败：' + error.message; }
      finally { button.disabled = false; }
    };
    target.querySelector('form').onsubmit = async event => {
      event.preventDefault();
      const form = event.currentTarget, save = form.querySelector('[type="submit"]'), status = form.querySelector('[role="status"]');
      save.disabled = true;
      status.textContent = '正在保存…';
      try {
        const result = await ipcRenderer.invoke('company-api:save', { kind, backend: 'proxy', model: form.elements.model.value });
        if (!result?.ok) throw new Error(result?.error || '保存失败');
        snapshot = { ...snapshot, ...result };
        form.querySelector('[data-proxy-status]').innerHTML = proxyStatusHtml(kind);
        status.textContent = `已保存。新建 ${LABELS[kind]} 会话使用公司模型（${result.providers?.[kind]?.model || form.elements.model.value}）。`;
        void refreshInstall().catch(() => {});
      } catch (error) { status.textContent = '保存失败：' + error.message; }
      finally { save.disabled = false; }
    };
  }
  // 自有接口「测试连接」（2026-11-20）：请求一次模型列表，结果就地写清；模型名给下拉候选，地址缺 /v1 时自动补。
  // Claude Code 只认 Anthropic 格式：能列出模型的多半是 OpenAI 兼容接口，就地给「改用 API 网关接入」（Hub 本机转格式）。
  const BASE_NOTE = { 'added-v1': '，地址已自动补上 /v1', 'dedup-v1': '，地址里重复的 /v1 已去掉', 'removed-v1': '，地址已去掉末尾的 /v1（Claude Code 会自己拼 /v1/messages）' };
  function bindOwnTest(target, kind, profileId) {
    const button = target.querySelector('[data-api-action="own-test"]');
    if (!button) return;
    button.onclick = async () => {
      const form = target.querySelector('form[data-api-form]'), status = form.querySelector('[role="status"]'), hint = form.querySelector('[data-own-hint]');
      const baseURL = form.elements.baseURL.value.trim(), apiKey = form.elements.apiKey.value.trim();
      hint.hidden = true; hint.innerHTML = '';
      form.querySelectorAll('footer [data-own-fix]').forEach(item => item.remove());
      if (!baseURL) { status.textContent = '先填接口地址再测试（例如 http://xxx/v1）。'; form.elements.baseURL.focus(); return; }
      // 进行中每秒刷新已用秒数（最长可到 1 分钟以上），终态时停（P24：静态文字像卡死）。
      const started = Date.now(), runningText = () => `正在测试连接…已用 ${Math.round((Date.now() - started) / 1000)} 秒（先读模型列表，再按会话实际走的协议发一句极短的话）`;
      button.disabled = true; status.textContent = runningText();
      const ticker = setInterval(() => { if (!button.isConnected) { clearInterval(ticker); return; } if (button.disabled) status.textContent = runningText(); }, 1000);
      try {
        const typedModel = form.elements.model.value.trim();
        const r = await ipcRenderer.invoke('company-api:probe', { kind, baseURL, apiKey, profileId, model: typedModel, wireApi: form.elements.wireApi?.value || 'responses' });
        clearInterval(ticker);
        if (!r?.ok) {
          status.textContent = '测试没通过：' + (r?.error || '未知原因');
          if (r?.code === 'model_needed') form.elements.model.focus();
          else if (['bad_path', 'unreachable', 'http_404'].includes(r?.code)) form.elements.baseURL.focus();
          return;
        }
        if (r.baseURL) form.elements.baseURL.value = r.baseURL;
        const model = form.elements.model;
        // 主进程总会给出这次测对话用的模型（留空时自动填推荐模型；旧接口的模型在新接口测不通时改选新接口的）。
        model.value = r.model || model.value;
        // 用普通下拉框列出接口上的模型（不用 datalist：Electron 里弹 datalist 候选框有崩溃风险），选了就填进模型框。
        const pick = form.querySelector('[data-own-model-pick]'), select = form.querySelector('[data-own-model-select]');
        if (pick && select && !r.noModelList) {
          select.innerHTML = r.models.map(id => `<option value="${esc(id)}"${id === model.value ? ' selected' : ''}>${esc(id)}</option>`).join('');
          select.onchange = () => { model.value = select.value; };
          pick.hidden = false;
        }
        // 一键把接口上的模型都加进「可选模型」（R45），不用一个个抄。
        const all = form.querySelector('[data-own-models-all]');
        if (all && form.elements.models && r.models.length > 1) {
          all.hidden = false;
          all.textContent = `全部加入（${r.models.length} 个）`;
          all.onclick = () => {
            form.elements.models.value = [model.value.trim(), ...r.models].filter((id, i, list) => id && list.indexOf(id) === i).join(', ');
            status.textContent = `已把接口上的 ${r.models.length} 个模型加进「可选模型」，默认用「${model.value.trim()}」。点「${editing() ? '保存修改' : '保存配置'}」生效。`;
          };
        }
        // 对话测试（R45）：和会话同一个地址 / Key / 模型 / 协议。没通过时在这里一行说清原因，按钮就在旁边。
        const chat = r.chat || null;
        const chatLine = chat ? (chat.ok ? chat.message : '') : '';
        // 对话没通过：原因直接写在状态行（一处说清），下面只放按钮，省高度、一屏放下。
        status.textContent = chat && !chat.ok && !chat.skipped
          ? `${r.noModelList ? '这个接口不提供模型列表' : `模型列表能读到（${r.models.length} 个）`}，但对话测试没通过：${chat.message}`
          : `连接正常：${r.noModelList ? '这个接口不提供模型列表，已按你填的模型直接发了一句话' : `接口上有 ${r.models.length} 个模型`}${BASE_NOTE[r.baseChange] || ''}；模型已填「${model.value}」${r.replacedModel ? `（原来的「${r.replacedModel}」在这个接口上测不通，已改选）` : ''}${r.noModelList ? '。' : '，可在「接口上的模型」里换。'}${chatLine ? chatLine + ' ' : chat?.skipped ? chat.message + ' ' : ''}点「${editing() ? '保存修改' : '保存配置'}」生效。`
            + (r.keyUsed === 'none' ? '（没填 Key 也连上了；如果发消息报 key 无效，请补上 Key）' : '');
        // 原因已写在状态行时，修复按钮放进底栏左侧（不另占一行，1440×900 一屏放下）。
        const toFooter = () => {
          const fix = hint.querySelector('button'), footer = form.querySelector('footer');
          if (!fix || !footer || hint.querySelector('p')) return;
          fix.dataset.ownFix = '1'; footer.prepend(fix); hint.hidden = true;
        };
        if (chat && !chat.ok && !chat.skipped && chat.fix !== 'gateway') {
          hint.innerHTML = `<span data-own-chat-error hidden>${esc(chat.message)}</span>` + (chat.fix === 'chat' ? '<button type="button" data-api-action="own-to-chat">改用 chat 协议</button>' : '');
          hint.hidden = true;
          const toChat = hint.querySelector('[data-api-action="own-to-chat"]');
          if (toChat) toChat.onclick = () => { if (form.elements.wireApi) form.elements.wireApi.value = 'chat'; button.click(); };
          toFooter();
        }
        // Claude Code：对话测试确认是 OpenAI 格式（或没能测到对话）时，给「改用 API 网关接入」；对话测试通过就不打扰。
        if (kind === 'claude' && (!chat || chat.fix === 'gateway' || chat.skipped)) {
          hint.hidden = false;
          hint.innerHTML = (chat?.fix === 'gateway' ? `<span data-own-chat-error hidden>${esc(chat.message)}</span>`
            : '<p>这个地址能列出模型，多半是 <strong>OpenAI 兼容接口</strong>。Claude Code 只认 Anthropic 格式，直接填进来发消息常会报 404 或格式错误。'
              + '想用 Claude Code 就改用「API 网关」接入：Hub 在本机把请求转成 OpenAI 格式，地址、Key、模型照用这一份。</p>')
            + '<button type="button" data-api-action="own-to-gateway">改用 API 网关接入</button>';
          toFooter();
          form.querySelector('[data-api-action="own-to-gateway"]').onclick = async event => {
            const key = form.elements.apiKey.value.trim(), go = event.currentTarget;
            if (!key) { status.textContent = '请在「API Key」里再粘贴一次 key，然后点「改用 API 网关接入」（已保存的 Key 不会转给网关）。'; form.elements.apiKey.focus(); return; }
            // 网关是各工具共用的一份（Codex 审查 P1）：已配了别的网关地址时，先说清会影响谁，再点一次才替换。
            const g0 = snapshot?.gateway, wanted = form.elements.baseURL.value.trim().replace(/\/+$/, '');
            const users = KINDS.filter(k => k !== kind && snapshot?.providers?.[k]?.backend === 'proxy' && snapshot.providers[k].upstream === 'gateway').map(k => LABELS[k]);
            if (g0?.keySet && String(g0.baseURL || '').replace(/\/+$/, '') !== wanted && go.dataset.confirm !== '1') {
              go.dataset.confirm = '1'; go.textContent = '确认替换 API 网关';
              status.textContent = `这台电脑已经配了 API 网关（${g0.baseURL}）${users.length ? `，${users.join('、')} 正在用它` : ''}。改用这个地址后，${users.length ? '它们之后发的消息也会转到新地址' : '原来的网关配置会被替换'}。确定就再点一次「确认替换 API 网关」。`;
              return;
            }
            go.disabled = true; status.textContent = '正在改用 API 网关接入…';
            try {
              const g = await verifyForm(form, 'api-gateway:save', { baseURL: form.elements.baseURL.value.trim(), apiKey: key, model: form.elements.model.value.trim(), useFor: [kind] });
              if (!g) return;
              if (!g?.ok) { status.textContent = '没改成：' + (g?.error || '未知原因'); go.disabled = false; return; }
              const fresh = await ipcRenderer.invoke('company-api:get');
              if (!form.isConnected || !dialog?.open) return;
              if (fresh?.ok) snapshot = fresh;
              viewMode[kind] = 'gateway';
              const chosen = form.elements.model.value.trim();
              render(kind);
              dialog.querySelector('form [role="status"]').textContent = `已改用 API 网关接入。新建 Claude Code 会话经本机转给这个接口（${chosen}）。`;
            } catch (error) { status.textContent = '没改成：' + error.message; go.disabled = false; }
          };
        }
      } catch (error) { status.textContent = '测试没通过：' + error.message; }
      finally { clearInterval(ticker); button.disabled = false; }
    };
    const editing = () => !!target.querySelector('[data-api-action="profile-delete"]');
  }
  // 可选模型输入框的初值：模型表有两个以上才写（只有默认模型时留空，看占位提示）。
  const ownListText = list => (Array.isArray(list) && list.length > 1 ? list.join(', ') : '');
  function render(kind) {
    cancelVerification();
    const target = makeDialog();
    const value = snapshot?.providers?.[kind] || {};
    const mode = viewMode[kind] || (value.backend === 'proxy' ? (value.upstream === 'gateway' ? 'gateway' : 'proxy') : 'own');
    const profiles = kind === 'deepseek-acp' ? [] : value.apiProfiles || [];
    const profileId = viewProfile[kind] ?? value.selectedProfileId ?? '';
    const editing = profiles.find(profile => profile.id === profileId);
    const own = editing || (profileId === 'new' ? {} : value.backend === 'proxy' ? value.ownConnection || {} : value);
    const needsKey = !!own.apiKeyNeedsInput;
    target.innerHTML = heading(embedded ? '连接管理 · 详细设置' : '自有 API', '每个工具可用公司模型、部门 API 网关，或填写自己的接口；留空沿用 CLI 本机登录与配置。', true)
      + `<nav aria-label="API 工具">${KINDS.map(id => `<button type="button" data-api-kind="${id}" aria-pressed="${id === kind}">${LABELS[id]}</button>`).join('')}</nav>`
      + modeSwitch(mode);
    bindClose(target);
    target.classList.toggle('api-gw-wide', mode === 'gateway'); // 网关页左右两栏，一屏放下
    target.querySelectorAll('[data-api-kind]').forEach(button => { button.onclick = () => {
      if (forTool) restoreToolSource(button.dataset.apiKind);
      render(button.dataset.apiKind);
    }; });
    target.querySelectorAll('[data-api-mode]').forEach(button => { button.onclick = () => { viewMode[kind] = button.dataset.apiMode; render(kind); }; });
    if (mode === 'proxy') { renderProxy(target, kind, value); return; }
    if (mode === 'gateway') { renderGateway(target, kind, value); return; }
    target.insertAdjacentHTML('beforeend', `<form data-api-form>${kind !== 'deepseek-acp' ? `<label>API 账号<select data-api-profile><option value="">当前接口 / 本机配置</option>${profiles.map(profile => `<option value="${esc(profile.id)}"${profileId === profile.id ? ' selected' : ''}>${esc(profile.label)}</option>`).join('')}<option value="new"${profileId === 'new' ? ' selected' : ''}>＋ 添加 API 账号</option></select></label>` : ''}`
      + (profileId ? `<label>账号名称<input name="label" value="${esc(editing?.label)}" maxlength="80" required placeholder="例如：供应商 A · 账号 1"></label>` : '')
      + `<label class="own-api-wide">接口地址<input name="baseURL" type="url" value="${esc(own.baseURL)}" placeholder="留空沿用本机配置" autocomplete="off" spellcheck="false"></label>`
      + `<label class="own-api-wide"><span>API Key${require('./launch-field-hint').iconHintHtml(require('./credential-hints').ownApiKey())}</span><input name="apiKey" type="password" ${needsKey ? 'required' : ''} placeholder="${needsKey ? '请重新粘贴此接口的 Key' : own.apiKeySet ? '已保存；留空保留原 Key' : '可选；留空沿用本机登录'}" autocomplete="off" spellcheck="false"></label>`
      + `<label>默认模型<input name="model" value="${esc(own.model)}" placeholder="${kind === 'deepseek-acp' ? '必填；点「测试连接」从列表里选' : '留空沿用 CLI 配置的模型'}" autocomplete="off" spellcheck="false"></label><label data-own-model-pick hidden>接口上的模型<select data-own-model-select></select></label>`
      // 可选模型（R45）：一个接口配多个模型，启动中心每个模型一张卡；「测试连接」后可一键把接口上的模型都加进来。
      + `<label data-own-models><span>可选模型<button type="button" class="company-api-inline-link" data-own-models-all hidden></button></span><input name="models" value="${esc(ownListText(editing ? editing.models : profileId === 'new' ? null : value.backend === 'proxy' ? value.ownConnection?.ownModels : value.ownModels))}" placeholder="可填多个，逗号分隔；新建会话时都能选。点「测试连接」可一键全部加入" autocomplete="off" spellcheck="false"></label>`
      + (kind === 'codex' ? `<label>接口协议<select name="wireApi"><option value="responses"${own.wireApi === 'chat' ? '' : ' selected'}>responses（默认）</option><option value="chat"${own.wireApi === 'chat' ? ' selected' : ''}>chat</option></select></label>` : '')
      + `<p class="company-api-message" role="status" aria-live="polite">${needsKey ? 'Key 无法解密，请补填后保存并继续。' : ''}</p><div class="company-api-own-hint" data-own-hint hidden></div><footer>`
      + '<button type="button" data-api-action="own-test">测试连接</button>'
      + (editing ? '<button type="button" data-api-action="profile-delete">删除此账号</button>' : '')
      + `<button type="button" data-api-action="local">${kind === 'deepseek-acp' ? '清空自有接口' : '沿用本机配置'}</button><button type="button" data-api-action="close">取消</button><button type="submit" class="primary">${needsKey ? '保存并继续' : editing ? '保存修改' : '保存配置'}</button></footer></form>`);
    target.querySelector('[data-api-action="close"]').onclick = close;
    const profileSelect = target.querySelector('[data-api-profile]');
    if (profileSelect) profileSelect.onchange = () => { viewProfile[kind] = profileSelect.value; render(kind); };
    bindOwnTest(target, kind, profileId && profileId !== 'new' ? profileId : '');
    const deleteButton = target.querySelector('[data-api-action="profile-delete"]');
    if (deleteButton) deleteButton.onclick = async () => {
      const status = target.querySelector('[role="status"]');
      if (deleteButton.dataset.confirm !== '1') {
        deleteButton.dataset.confirm = '1'; deleteButton.textContent = '确认删除';
        status.textContent = `再点一次「确认删除」删掉「${editing.label}」。已开的会话不受影响，新建会话不再能选它。`;
        return;
      }
      deleteButton.disabled = true;
      try {
        const result = await ipcRenderer.invoke('company-api:save', { kind, profileAction: 'delete', profileId: editing.id });
        if (!result?.ok) throw new Error(result?.error || '删除失败');
        snapshot = result;
        delete viewProfile[kind];
        render(kind);
        dialog.querySelector('form [role="status"]').textContent = `已删除「${editing.label}」。`;
      } catch (error) { status.textContent = '没删成：' + error.message; deleteButton.disabled = false; }
    };
    target.querySelector('[data-api-action="local"]').onclick = async event => {
      event.currentTarget.disabled = true;
      try {
        const result = await ipcRenderer.invoke('company-api:save', { kind, useLocal: true });
        if (!result?.ok) throw new Error(result?.error || '保存失败');
        snapshot = { ...snapshot, ...result };
        delete viewProfile[kind];
        delete viewMode[kind];
        render(kind);
        dialog.querySelector('[role="status"]').textContent = kind === 'deepseek-acp' ? '已清空 DSH 自有接口。DSH 会话请选「API 网关」或「公司模型」。' : '已清除 Hub 的接口覆盖；新建会话沿用本机配置。';
      } catch (error) { target.querySelector('[role="status"]').textContent = error.message; }
      finally { event.currentTarget?.removeAttribute('disabled'); }
    };
    target.querySelector('form').onsubmit = async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const save = form.querySelector('[type="submit"]');
      const status = form.querySelector('[role="status"]');
      save.disabled = true;
      status.textContent = '正在保存…';
      try {
        const request = Object.fromEntries(new FormData(form));
        const result = await ipcRenderer.invoke('company-api:save', { kind, ...request,
          ...(profileId ? { profileAction: 'save', ...(profileId !== 'new' ? { profileId } : {}) } : {}) });
        if (!result?.ok) throw new Error(result?.error || '保存失败');
        snapshot = result;
        if (profileId) {
          viewProfile[kind] = result.providers[kind].selectedProfileId;
          render(kind);
          dialog.querySelector('form [role="status"]').textContent = '已保存。新建会话使用此 API 账号。';
          return;
        }
        render(kind);
        dialog.querySelector('form [role="status"]').textContent = kind === 'deepseek-acp' ? (result.providers?.[kind]?.backend === 'api' ? `已保存。新建 DSH 会话直连这个接口（${result.providers[kind].model || '未填模型'}）。` : '已清空 DSH 自有接口。')
          : '已保存。新建会话使用这些设置。';
      } catch (error) { status.textContent = '保存失败：' + error.message; }
      finally { save.disabled = false; }
    };
  }
  // options.mode：直接停在某张来源卡上（如「功能使用的 Agent」的「去配置部门 API key」传 'gateway'）。
  async function open(kind = 'claude', profileId, options = {}) {
    // 「添加 API Key / API 源」只走连接管理的添加表单，不再开老表单。
    if (options?.adding === true && connPanel()) { connPanel().openConnDialog({ document, focus: 'add' }); return; }
    forTool = options?.forTool === true && !options.sourceId && KINDS.includes(kind);
    gwSrc.loading = false;
    // 统一窗口里每次进面板都按调用意图定模式：「管理某个来源」借道 Claude 网关页后，再点 Claude「设置」不停在网关页。
    if (connPanel() && profileId === undefined && !options?.mode) delete viewMode[kind];
    if (profileId !== undefined) { viewProfile[kind] = profileId; viewMode[kind] = 'own'; }
    if (['gateway', 'own', 'proxy'].includes(options?.mode)) viewMode[kind] = options.mode;
    // Token 页「部门 API」：「管理」定位到那一条源，「添加 API Key」直达新增表单（审查 P1-4）。
    if (typeof options?.sourceId === 'string' && options.sourceId) Object.assign(gwSrc, { id: options.sourceId, adding: false, tab: 'connect', page: 0, query: '', showHidden: false, detail: null, removeArmed: '' });
    // 「添加 API Key」才进新增表单；其他入口一律复位，免得停在上次没关的新增表单（复审 P1-A）。
    Object.assign(gwSrc, { adding: options?.adding === true, removeArmed: '' });
    // 指定了源但本地还没有它（首次打开或刚在别处新增）：先读一次列表再画，定位到那一条。
    // 统一窗口里总览随时可能增删来源：每次进面板都重读来源列表，顶部来源条不留过期缓存。
    const needList = !!connPanel() || (typeof options?.sourceId === 'string' && options.sourceId && !(gwSrc.sources || []).some(x => x.id === options.sourceId));
    const target = makeDialog();
    target.innerHTML = heading(embedded ? '连接管理 · 详细设置' : '自有 API', '正在读取配置…');
    bindClose(target);
    try {
      const [snap, list] = await Promise.all([ipcRenderer.invoke('company-api:get'), needList ? ipcRenderer.invoke('api-sources:list').catch(() => null) : null]);
      if (target !== dialog || !target.open) return;
      snapshot = snap;
      if (list) adoptSources(list);
      if (!snapshot?.ok) throw new Error('配置无法读取');
      if (forTool) restoreToolSource(kind);
      if (target === dialog) render(KINDS.includes(kind) ? kind : 'claude');
    } catch { if (target === dialog) { target.innerHTML = heading('无法读取 API 配置', '现有配置未改动，请稍后重试。'); bindClose(target); } }
  }
  function init() {
    const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: 'styles/company-api-settings.css' });
    document.head.append(link);
    const settings = document.querySelector('#config-main-view');
    if (settings) {
      settings.querySelector('#cfg-proxy')?.closest('.config-field')?.setAttribute('hidden', '');
      const hint = settings.querySelector('.config-hint');
      if (hint) hint.textContent = '管理自有 API、通知与显示。CodeAgent 号池在「Token」页管理。';
      const row = document.createElement('div');
      row.className = 'company-api-settings-entry';
      row.innerHTML = '<div><strong>自有 API</strong><p>Claude Code · Codex · DSH · 已并入 Token 页「部门 API」</p></div><button type="button" id="company-api-settings-open">前往 Token 页</button>';
      settings.prepend(row);
      // 自有 API 并入 Token 页「部门 API」（2026-12-09）：设置里的入口改为跳过去；Token 页不在时仍打开原弹窗。
      row.querySelector('button').onclick = () => {
        if (typeof window.__hubTokenOpen === 'function') { document.getElementById('config-modal')?.classList.add('hidden'); void window.__hubTokenOpen('dept'); return; }
        void open();
      };
    }
    document.getElementById('account-editor')?.setAttribute('hidden', '');
    // Capture precedes the launch controller: selecting a missing CLI explains
    // installation immediately and cannot accidentally submit a session.
    document.getElementById('new-session-menu')?.addEventListener('click', event => {
      const button = event.target.closest('.new-session-option[data-kind]');
      // 找到了但跑不起来 / 版本太低：打开体检里这一项的结论卡（原因、修复按钮、查过的位置），不弹「未安装」说明。
      // Kimi、Antigravity 在体检里没有自己的一行：照常选中，原因和按钮在启动窗口的状态行。
      if (button && BADGE_KINDS.includes(button.dataset.kind) && !['kimi', 'gemini'].includes(button.dataset.kind) && ['broken', 'too-old'].includes(button.dataset.harness) && window.__envCheck?.open) {
        event.preventDefault(); event.stopImmediatePropagation();
        void window.__envCheck.open({ focus: hxView.KIND_TO_ID[button.dataset.kind] });
        return;
      }
      if (button && ['claude', 'codex', 'deepseek'].includes(button.dataset.kind) && button.dataset.installed === '0') {
        event.preventDefault(); event.stopImmediatePropagation(); showInstall(button.dataset.kind === 'deepseek' ? 'deepseek-acp' : button.dataset.kind);
      }
    }, true);
    // 反代状态变了（启动完成、自动重启、失败）：弹窗开着就就地刷新状态块。
    ipcRenderer.on('company-proxy:status', (_event, proxy) => {
      if (snapshot?.proxy?.shared && !proxy?.shared) return;
      if (!snapshot || !proxy) return;
      snapshot = { ...snapshot, proxy };
      const form = dialog?.querySelector('[data-proxy-form]');
      if (form) refreshProxyBlocks(form);
    });
    // 安装进度推送：弹窗开着就就地刷新一键安装区块。
    ipcRenderer.on('cli-tools:state', (_event, state) => {
      if (!state) return;
      cliState = state;
      const slot = dialog?.querySelector('[data-cli-install]');
      if (slot) { renderCliBlock(dialog, slot.dataset.cliInstall); resumeInstalled(dialog, slot.dataset.cliInstall); }
    });
    window.__companyApiOpen = open;
    void refreshInstall().catch(() => {});
    // 定位中心的结论变了（轮询、自愈、装完）：只改对应的那个按钮。
    harness.onChange((id, result) => {
      if (!result?.verdict) return;
      located[id] = result;
      for (const kind of BADGE_KINDS) if (hxView.KIND_TO_ID[kind] === id) paintLocated(kind);
    });
    // 打开启动中心时刷新一次（定位中心 2 分钟内走缓存，不重复试跑）。
    const menu = document.getElementById('new-session-menu');
    if (menu && typeof MutationObserver === 'function') {
      let shown = false;
      new MutationObserver(() => {
        const now = menu.getClientRects().length > 0;
        if (now && !shown) void refreshLocated().catch(() => {});
        shown = now;
      }).observe(menu, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    }
    document.getElementById('community-refresh')?.addEventListener('click', () => void refreshInstall({ fresh: true }).catch(() => {}));
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true }); else init();
})();
