'use strict';
// 启动中心 F1 · 连接管理（2026-12-09 定稿的终版原型「连接管理」视图）。
// 右栏一屏管完三类模型来源：免费模型（W3 身份认证一键获取）、部门 API Key、自建服务；「添加来源」在本机预览，明确确认后才测试对话。
// 只用主进程已有的 IPC（api-gateway:* / api-sources:* / w3-login:*），Key 只在主进程加解密，提交前的输入只保留在本次打开的表单里。
// 启动中心左下角「连接管理」与状态行按钮进入（window.LaunchF1.openConn）；完整管理（含 CodeAgent 账号、部门 API 高级设置）在 Token 页。
// mode 'dialog'（12-20 用户：不要跳来跳去）：Token 页、首页等在原页面弹窗里挂同一组件（renderer/conn-dialog.js），只留「添加来源」，保存成功即关窗回调 onSaved。

const KINDS = ['claude', 'codex', 'deepseek-acp'];
const FREE_LABEL = '免费模型（W3 领取）';
const PHASES = ['启动后台浏览器', '打开模型网关', 'W3 登录并获取', '验证并保存'];

// 领取失败的 8 种原因 → 正式口吻「现象 + 原因 + 操作」，及给哪几个按钮。
const CLAIM_FAIL = {
  needs_login: { text: '免费模型获取失败：本机 Edge 未登录 W3。完成 W3 登录后将自动重试。', actions: ['w3', 'manual', 'claim'] },
  rate_limited: { text: '免费模型获取失败：模型网关请求过于频繁（限流）。请 1 分钟后重试。', actions: ['claim'] },
  no_sso: { text: '免费模型获取失败：未找到模型网关的 W3 登录入口，网关可能正在维护。可稍后重试，或打开网站手动获取 Key 后粘贴至下方。', actions: ['claim', 'site'] },
  create_failed: { text: '免费模型获取失败：W3 登录成功，但模型网关未允许创建免费令牌。可打开网站，在「API 密钥」中创建 free 分组的 Key 后粘贴至下方。', actions: ['site', 'claim'] },
  key_failed: { text: '免费模型获取失败：令牌已创建，但未能读取完整 Key。可打开网站，在「API 密钥」中复制 Key 后粘贴至下方。', actions: ['site', 'claim'] },
  no_edge: { text: '免费模型获取失败：本机未安装 Edge 浏览器，无法自动获取。可打开网站手动获取 Key 后粘贴至下方。', actions: ['site'] },
  unreachable: { text: '免费模型获取失败：无法连接模型网关（仅公司内网可访问）。请确认已连接公司网络后重试。', actions: ['claim'] },
  failed: { text: '免费模型获取失败：原因未能确定。可重试，或打开网站手动获取 Key 后粘贴至下方。', actions: ['claim', 'site'] },
};
const QUOTA_TEXT = '免费模型额度已用尽（每日 0 点重置）。可签到补充额度，或改用其他免费模型。';

function phaseOf(text) {
  const t = String(text || '');
  if (/验证并保存|已领到/.test(t)) return 3;
  if (/W3|领取/.test(t)) return 2;
  if (/模型网关/.test(t)) return 1;
  return 0;
}
const hostOf = url => { try { return new URL(url).host.toLowerCase(); } catch { return ''; } };
const { isFreeSource } = require('../core/token-free-source');

function createConnView({ document, ipcRenderer, escapeHtml, toast = () => {}, onPicked = () => {}, onBack = () => {}, onStatus = () => {},
  mode = 'page', onSaved = () => {}, closeOnSave = () => true, onAdd = null, useFor: firstUseFor = () => [],
  openTool = (kind, opts) => { const w = document.defaultView; if (typeof w?.__companyApiOpen !== 'function') return false; void w.__companyApiOpen(kind, undefined, opts); return true; },
  claimUi = require('./api-gateway-claim'), paste = require('./launch-f1-paste'), examples = require('./launch-f1-paste-examples'),
  applyPersonal = async () => false,
  company = require('../core/distribution').target === 'company',
  uiLang = () => (require('../core/i18n').isEnglish() ? 'en' : 'zh'),
  onLangChange = fn => require('../core/i18n').onLanguageChange(fn),
  defaultBaseURL = (() => { try { return require('../core/api-gateway').DEFAULT_BASE_URL; } catch { return ''; } })(),
  openAdvanced = () => { const w = document.defaultView; if (typeof w?.__hubTokenOpen === 'function') { void w.__hubTokenOpen('dept'); return true; } if (typeof w?.__companyApiOpen === 'function') { void w.__companyApiOpen('claude', undefined, { mode: 'gateway' }); return true; } return false; },
  now = () => Date.now(), setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id),
  manualFlow = require('./w3-manual-login').manualLogin } = {}) {
  const esc = escapeHtml || (s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const defaultHost = hostOf(defaultBaseURL);
  const dialog = mode === 'dialog';
  // embed：Token 页「部门 API」里嵌入的同一组件，只画总览（已接的来源 + 各工具用哪个来源），添加走统一窗口（12-21 决策 1-B）。
  const embed = mode === 'embed';
  const overview = dialog || embed;
  // 当前地址是否就是部门模型网关（协议、主机、端口、路径整体比较）：决定「使用部门模型网关」是否显示。
  const atGateway = url => { try { return !!defaultHost && paste.baseOf(String(url || '').trim()) === paste.baseOf(defaultBaseURL); } catch { return false; } };
  // 公司版预填部门模型网关：只粘 Key 点一次「验证并使用」即可（12-20）；裸 Key 整段粘贴也回退到这个地址。
  const prefillURL = company && paste.isHttpUrl(defaultBaseURL) ? defaultBaseURL : '';
  let host = null, opened = false, loadSeq = 0, langWatch = null;
  const state = {
    loading: false, gateway: null, sources: [], found: [], loadError: '',
    claim: { phase: 'idle', progress: null, code: '', error: '', note: '', checkin: '' },
    claimedDefault: false,
    w3Wait: false, quotaOut: false,
    dept: { phase: 'idle', ms: 0, error: '', models: 0 },
    own: {}, // id -> { phase, error, ms }
    paste: emptyDraft(),
    importFlow: null, manual: false,
    providers: null, addOpen: false, removeArmed: '', overviewMsg: '',
  };

  // ---------- 来源分类 ----------
  function classify() {
    const srcs = Array.isArray(state.sources) ? state.sources : [];
    const def = srcs.find(s => s && s.id === 'default') || (state.gateway ? { ...state.gateway, id: 'default' } : null);
    // 免费来源以主干统一判据 core/token-free-source.js 为准；另认本页刚领取写进默认源、主进程尚未回写标记的那一次。
    const isFree = s => !!s && (isFreeSource(s) || s.label === FREE_LABEL || (s.id === 'default' && state.claimedDefault));
    const keyed = srcs.filter(s => s && s.keySet);
    if (def?.keySet && !keyed.some(s => s.id === 'default')) keyed.unshift(def);
    const free = keyed.find(isFree) || null;
    const dept = keyed.find(s => !isFree(s) && (defaultHost && hostOf(s.baseURL) === defaultHost)) || null;
    const own = keyed.filter(s => !isFree(s) && s !== dept);
    // frees：全部免费来源（一键配齐会领 free、default 两组令牌）。总览逐条列出；启动中心推荐仍只取 free 一条。
    return { def, free, frees: keyed.filter(isFree), dept, own };
  }

  function status() {
    const { free, dept, own } = classify();
    const freeState = state.claim.phase === 'run' ? 'run' : (state.claim.phase === 'bad' || (free && state.quotaOut)) ? 'bad' : free ? 'ok' : 'none';
    const parts = [];
    if (freeState === 'ok') parts.push('免费模型已就绪');
    else if (freeState === 'run') parts.push('正在获取免费模型');
    else if (freeState === 'bad') parts.push(state.quotaOut && free ? '免费模型额度已用尽' : '免费模型获取失败');
    if (dept) parts.push(state.dept.phase === 'bad' ? '部门 API Key 连接异常' : '部门 API Key 已保存');
    if (own.length) parts.push(`自建服务 ${own.length} 个`);
    const cl = state.claim, p = cl.progress || {};
    const claimView = { phase: cl.phase, text: cl.phase === 'run' ? (p.text || '正在启动后台浏览器…') : cl.phase === 'bad' ? cl.error : cl.phase === 'ok' ? '免费模型配置完成' : '',
      seconds: cl.phase === 'run' ? (p.seconds || 0) : 0, code: cl.code || '', error: cl.phase === 'bad' ? cl.error : '' };
    return { free: freeState, dept: !!dept, own: own.length > 0, text: parts.length ? parts.join(' · ') : '未配置模型来源', claim: claimView };
  }
  let lastStatus = '';
  function emitStatus() {
    const s = status(), key = JSON.stringify(s);
    if (key !== lastStatus) { lastStatus = key; try { onStatus(s); } catch { /* 负责人回调出错不影响本页 */ } }
  }

  // ---------- 渲染 ----------
  const btn = (act, label, { pri = false, disabled = false, data = '' } = {}) =>
    `<button type="button" class="lc-f1-conn-btn${pri ? ' is-pri' : ''}" data-cn="${act}"${data}${disabled ? ' disabled aria-disabled="true"' : ''}>${esc(label)}</button>`;
  const dot = tone => `<span class="lc-f1-conn-dot${tone ? ' is-' + tone : ''}" aria-hidden="true"></span>`;
  const busyAny = () => state.claim.phase === 'run' || !!running || state.importFlow?.phase === 'reading';

  function freeCard(c) {
    const cl = state.claim, available = claimUi.claimAvailable();
    let tone = '', sub = '', acts = '', extra = '';
    if (cl.phase === 'run') {
      const step = phaseOf(cl.progress?.text), sec = cl.progress?.seconds || 0;
      tone = 'run';
      sub = `${esc(cl.progress?.text || '正在启动后台浏览器…')}（已用 <span data-cn-sec>${sec}</span> 秒）`;
      extra = `<ol class="lc-f1-conn-steps" data-cn-steps>${PHASES.map((p, i) => `<li class="${i < step ? 'is-done' : i === step ? 'is-on' : ''}">${esc(p)}</li>`).join('')}</ol>`;
      acts = btn('claim', '正在获取…', { pri: true, disabled: true });
    } else if (cl.phase === 'bad') {
      const f = CLAIM_FAIL[cl.code] || CLAIM_FAIL.failed;
      tone = 'bad'; sub = `<span role="alert">${esc(f.text)}</span>`;
      acts = f.actions.map((a, i) => a === 'w3' ? btn('w3', state.w3Wait ? '等待 W3 登录…' : '打开 W3 登录', { pri: true, disabled: state.w3Wait })
        : a === 'manual' ? btn('manual', '手动登录')
        : a === 'claim' ? btn('claim', '重试', { pri: i === 0, disabled: busyAny() || state.w3Wait })
          : btn('site', '打开网站', { pri: i === 0 })).join('');
    } else if (c.free && state.quotaOut) {
      tone = 'bad'; sub = `<span role="alert">${esc(QUOTA_TEXT)}</span>`;
      const alt = altFreeModel(c.free);
      acts = btn('claim', '签到', { disabled: busyAny() || !available }) + (alt ? btn('swap', '改用其他免费模型', { pri: true }) : '');
    } else if (c.free) {
      tone = 'ok';
      const n = (c.free.enabledModels || c.free.models || []).length;
      sub = ['已就绪', cl.checkin, c.free.model ? '默认 ' + c.free.model : '', n ? `${n} 个模型` : ''].filter(Boolean).map(esc).join(' · ');
      acts = btn('claim', '重新获取 / 签到', { disabled: busyAny() || !available });
    } else if (!available) {
      sub = '仅公司版可用：需本机 Edge 已登录 W3，并连接公司内网。';
    } else {
      sub = '未配置。使用 W3 身份认证自动获取模型网关的免费 Key，无需填写任何内容。';
      acts = btn('claim', '一键获取', { pri: true, disabled: busyAny() });
    }
    if (cl.note && cl.phase === 'ok') extra += `<div class="lc-f1-conn-note">${esc(cl.note)}</div>`;
    return `<section class="lc-f1-conn-card" data-cn-card="free">${dot(tone)}<div class="lc-f1-conn-main"><div class="lc-f1-conn-t">免费模型（W3 身份认证）</div><div class="lc-f1-conn-s" data-cn-free-line>${sub}</div>${extra}</div><div class="lc-f1-conn-acts">${acts}</div></section>`;
  }

  // 打开时只查模型目录。只有用户主动测试，才向对应的已存来源发测试消息。
  function sourceRow(s, dept) {
    const t = dept ? state.dept : state.own[s.id] || {};
    const data = ` data-id="${esc(s.id)}"`;
    const tone = t.phase === 'bad' ? 'bad' : t.phase === 'run' ? 'run' : s.enabled === false ? '' : 'ok';
    const health = t.phase === 'run' ? (t.silent ? '正在获取模型列表…' : '正在等待模型回复…')
      : t.phase === 'ok' ? `已收到模型回复（${t.ms} ms）${t.override ? '，原模型未改变' : ''}`
      : t.phase === 'list' ? (t.models ? '已找到模型' : '未取得模型列表') : '';
    const line = [s.enabled === false ? '已停用' : '已保存', health, t.model || s.model, s.headerAuth?.name].filter(Boolean).join(' · ');
    const test = t.phase === 'run' && !t.silent ? btn('cancel', '取消验证') : btn(dept ? 'test-dept' : 'test-own', '测试连接', { data, disabled: busyAny() || t.phase === 'run' });
    const pick = btn('setdef', s.protocol === 'anthropic' ? '用于 Claude Code' : '用于新会话', { data, disabled: s.enabled === false });
    const actions = dept ? test + btn('replace', '更换', { disabled: busyAny() }) : pick + test;
    const retry = t.code === 'model_needed' ? `<label class="lc-f1-conn-field">模型名（仅本次测试）<input data-cn-retry data-id="${esc(s.id)}" autocomplete="off" placeholder="请填写后再点测试连接"></label>` : '';
    const error = t.phase === 'bad' ? `<div class="lc-f1-conn-err" role="alert">${esc((t.silent ? '未取得模型列表：' : '连接测试失败：') + t.error)}</div>${retry}` : '';
    return `<div class="lc-f1-conn-row"${dept ? ' data-cn-card="dept"' : ` data-cn-own="${esc(s.id)}"`}>${dot(tone)}<div class="lc-f1-conn-main"><div class="lc-f1-conn-t">${esc(dept ? '部门 API Key' : s.label || hostOf(s.baseURL) || s.id)}</div><div class="lc-f1-conn-s">${esc(line)}</div>${error}</div><div class="lc-f1-conn-acts">${actions}</div></div>`;
  }

  function savedCard(c) {
    const rows = (c.dept ? sourceRow(c.dept, true) : '') + c.own.slice(0, 3).map(s => sourceRow(s, false)).join('');
    if (!rows) return '';
    return `<section class="lc-f1-conn-card is-list" data-cn-card="own"><div class="lc-f1-conn-note">${rows ? '测试连接会发送一句测试消息，可能消耗少量额度。' : ''}${c.own.length > 3 ? `另有 ${c.own.length - 3} 个来源，可在 Token 页查看。` : ''}</div>${rows}</section>`;
  }

  function emptyDraft() {
    return { tab: 'fields', text: '', phase: 'idle', error: '', note: '', choices: [],
      url: prefillURL, key: '', model: '', protocol: 'auto', options: false, header: '', mode: 'replace', extra: '',
      ex: { open: false, pick: '', res: null } };
  }

  const fields = ['url', 'key', 'model', 'header', 'mode', 'extra', 'protocol', 'paste'];
  const field = name => host?.querySelector(`[data-cn-${name}]`);
  const input = (name, label, hint, type = 'text') => `<label class="lc-f1-conn-field">${label}<input data-cn-${name} type="${type}" spellcheck="false" autocomplete="off" placeholder="${hint}"></label>`;
  const link = (act, text, attrs = '') => `<button type="button" class="lc-f1-conn-exbtn" data-cn="${act}"${attrs}>${text}</button>`;
  const select = (name, label, options) => `<label class="lc-f1-conn-field">${label}<select data-cn-${name}>${Object.entries(options).map(([key, val]) => `<option value="${key}">${val}</option>`).join('')}</select></label>`;

  const protocolField = () => select('protocol', '接口协议', { auto: '自动识别', chat: 'OpenAI Chat', anthropic: 'Anthropic Messages' });

  function importPanel(flow) {
    const manual = btn('manual-entry', '手动填写');
    const abandon = link('discard', '放弃导入');
    const title = (text, action = '') => `<div class="lc-f1-conn-msgrow"><div class="lc-f1-conn-t">${text}</div><span class="lc-f1-conn-flex"></span>${action}</div>`;
    const note = text => `<div class="lc-f1-conn-note">${text}</div>`;
    if (flow.phase === 'discover') return title('发现本机配置', manual) + '<div role="status">正在查找本机配置…</div>';
    if (flow.phase === 'reading') return title('发现本机配置', abandon)
      + `<div class="lc-f1-conn-msgrow" role="status">${dot('run')}正在读取「${esc(flow.source)}」的配置…</div>`;
    if (flow.phase === 'list') {
      // 去向已知是部门模型网关的（只有 DEEPSEEK_API_KEY）：「一键使用」= 允许读取并直接验证；其他来源先预览、核对地址。
      const rows = state.found.map(item => item.gateway
        ? `<div class="lc-f1-conn-hit" data-cn-quick-row><span>检测到 ${esc(item.source)}，发往部门模型网关${defaultHost ? ' ' + esc(defaultHost) : ''}</span>${btn('quick', '一键使用', { pri: true, disabled: busyAny(), data: ` data-id="${esc(item.id)}"` })}</div>`
        : `<div class="lc-f1-conn-hit"><span>${esc(item.source)}</span>${btn('allow', '允许读取并预览', { disabled: busyAny(), data: ` data-id="${esc(item.id)}"` })}</div>`).join('');
      const error = flow.error ? `<div class="lc-f1-conn-err" role="alert">${esc(flow.error)}</div>` : '';
      return title('发现本机配置') + error + note('只读取你允许的来源中的接口地址、模型和钥匙。预览不会发送请求。')
        + `<div class="lc-f1-conn-imports">${rows}</div><div class="lc-f1-conn-msgrow"><span class="lc-f1-conn-flex">也可直接填写部门接口信息。</span>${manual}</div>`;
    }
    if (flow.phase === 'choose') {
      const rows = flow.choices.map((choice, i) => `<div class="lc-f1-conn-hit"><span data-cn-target>${esc(choice.baseURL)} · ${esc(choice.masked)}${choice.model ? ' · ' + esc(choice.model) : ''}</span>${btn('choose-import', '使用这组配置', { data: ` data-id="${i}"` })}</div>`).join('');
      return title('确认钥匙发往哪里', abandon) + note(`「${esc(flow.source)}」中有多组配置。请选择接口地址和对应的钥匙，选中后可以先核对。`)
        + `<div class="lc-f1-conn-imports">${rows}</div>`;
    }
    return title(`预览 · ${esc(flow.source)}`, abandon)
      + note('请确认接收钥匙的接口地址。要更换地址，请放弃导入后手动填写。')
      + `<div class="lc-f1-conn-readonly"><div><span>接口地址</span><strong data-cn-target>${esc(flow.url)}</strong></div><div><span>API Key</span>${esc(flow.selected.masked)}</div></div>
        <div class="lc-f1-conn-fields">${input('model', '模型名', '自动获取')}${protocolField()}</div>
        <div class="lc-f1-conn-msgrow"><span class="lc-f1-conn-note lc-f1-conn-flex">验证会发送一句测试消息，可能消耗少量额度。通过后在本机加密保存。</span>
        ${flow.choices.length > 1 ? link('reselect', '重新选择') : ''}${btn('adopt', '验证并使用', { pri: true, disabled: busyAny() })}</div>`;
  }

  function advancedFields(p) {
    return `<div class="lc-f1-conn-fields">${input('model', '模型名', '自动获取')}${protocolField()}
      ${input('header', '自定义请求头名称', '选填，例如 X-codehub-token')}${select('mode', '传递方式', { replace: '用已填钥匙替代默认认证', extra: '保留默认认证，另填一个值' })}
      ${p.mode === 'extra' ? input('extra', '单独的请求头值', '只用于当前地址', 'password') : ''}</div>`;
  }

  const accountIssues = {
    login: '个人账号尚未登录或授权已过期，请在 CodeAgent 登录后重新查询。',
    forbidden: '个人账号没有模型权限，请向服务提供方申请开通。',
    shared: '当前使用共享模型，请先在 Token 页切回本机账号。',
    empty: '此账号的模型目录为空，请确认模型权限。',
    not_ready: 'CodeAgent 还没准备好，请在 Token 页检查安装和登录状态。',
    preparing: '首次准备还在进行，请稍后重新查询。',
    storage: '已取得模型目录，但保存失败。请检查本机可用空间和写入权限后重试。',
    failed: '没有取到个人模型目录，请检查内网连接后重试。',
  };
  function matePanel(p) {
    const a = p.account || {}, expanded = p.explain;
    const waiting = a.phase === 'waiting', activating = a.phase === 'activating';
    const controls = waiting || activating
      ? `<div class="lc-f1-conn-msgrow" role="status">${dot('run')}${esc(a.note)}${waiting ? link('mate-cancel', '取消等待') : ''}</div>`
      : `<div class="lc-f1-conn-msgrow">${btn('mate-login', '登录 CodeAgent')}${btn('mate-discover', a.models ? '重新查询' : '查询我的模型', { pri: !a.models })}</div>`;
    const choose = a.models ? `<div class="lc-f1-conn-msgrow"><label class="lc-f1-conn-field lc-f1-conn-flex"><span>个人账号模型 <b>${a.models.length}</b></span><select data-cn-account-model>${a.models.map(m => `<option${m === a.model ? ' selected' : ''}>${esc(m)}</option>`).join('')}</select></label>
      ${btn('mate-enable', '用于新会话', { pri: true, disabled: activating })}</div>` : '';
    return `<div class="lc-f1-conn-t">你拿到的是哪一种？</div>
      <div class="lc-f1-conn-imports">
        <div class="lc-f1-conn-hit"><span><strong>接口地址和 API Key</strong><br>按提供的兼容协议验证，可指定请求头。</span>${btn('mate-fields', '填写接口', { pri: true })}</div>
        <div class="lc-f1-conn-hit"><span><strong>需要账号授权</strong><br>由 CodeAgent 完成登录，HUB-H 不收集账号密码。</span>${link('account-info', expanded ? '收起说明' : '登录或查询', ` aria-expanded="${!!expanded}"`)}</div>
      </div>
      ${expanded ? `<div class="lc-f1-conn-note">使用本机 CodeAgent 个人账号。勿粘贴密码或登录票据。查询只获取模型目录，选好模型后再启用。</div>
        ${controls}${a.error ? `<div class="lc-f1-conn-err" role="alert">${esc(a.error)}</div>` : ''}
        ${!waiting && !activating && a.note ? `<div class="lc-f1-conn-note" role="status">${esc(a.note)}</div>` : ''}${choose}` : ''}`;
  }
  function resetAccount(p) {
    if (p.account?.timer) clearTimer(p.account.timer);
    p.account = null;
  }
  async function accountAction(p, act) {
    if (!company || !p.explain || p.tab !== 'codemate' || state.importFlow) return;
    if (act === 'mate-cancel') { resetAccount(p); render(); return; }
    const old = p.account;
    if (old?.phase === 'waiting' || old?.phase === 'activating') return;
    const enable = act === 'mate-enable', login = act === 'mate-login';
    if (enable && !old?.models?.includes(old.model)) return;
    const a = p.account = enable
      ? { ...old, phase: 'activating', note: '正在为当前工具选择模型…', error: '' }
      : { phase: 'waiting', note: login ? '正在打开 CodeAgent 登录窗口…' : '正在验证个人账号并查询模型，首次准备可能需要约一分钟…' };
    const current = () => opened && state.paste === p && p.account === a;
    a.timer = setTimer(() => {
      if (!current()) return;
      resetAccount(p);
      p.account = { error: '等待时间过长，请检查 CodeAgent 登录状态后重试。' };
      render();
    }, 130000);
    render();
    let result;
    try {
      result = enable ? await applyPersonal(a.model, current) : await ipcRenderer.invoke(login ? 'codeagent-pool:personal-login' : 'company-proxy:personal-models');
    } catch { result = null; }
    clearTimer(a.timer);
    if (!current()) return;
    if (enable) {
      if (result === true) { close(); onBack(); return; }
      p.account = { ...old, error: '请选用本机 Claude Code、Codex 或 DSH，确认个人账号已登录后重试。' };
    } else if (login) {
      p.account = result?.ok ? { note: '请在 CodeAgent 窗口完成登录，再点「查询我的模型」。' }
        : { error: '登录窗口未打开，请到 Token 页检查 CodeAgent 是否安装。' };
    } else {
      const models = result?.ok && Array.isArray(result.models) ? result.models.filter(m => typeof m === 'string' && m) : [];
      p.account = models.length ? { models, model: models[0], note: '已取得模型目录。选定后将使用个人账号，实际对话在启动时发送。' }
        : { error: Object.hasOwn(accountIssues, result?.code) ? accountIssues[result.code] : accountIssues.failed };
    }
    render();
  }

  function pasteBlock() {
    const p = state.importFlow || state.paste, text = p.tab === 'paste';
    // 弹窗不提供 CodeMate：「用于新会话」依赖启动中心的会话草稿，弹窗里接不上（审查 H2）。
    const mate = company && !dialog && p.tab === 'codemate';
    const simple = !mate && !text && p.phase === 'idle' && !p.error && !p.ex.open && !p.options && !p.choices.length;
    const section = html => `<section class="lc-f1-conn-add${simple ? ' is-simple' : ''}" data-cn-card="add">${html}</section>`;
    const message = content => `<div class="lc-f1-conn-msg" role="status" aria-live="polite" data-cn-msg>${content}</div>`;
    if (p.phase === 'ok') return section(`<div class="lc-f1-conn-t">已收到模型回复</div>${message(`<span class="is-ok">✓ ${esc(p.note)}</span>`)}
      <div class="lc-f1-conn-msgrow">${link('new', '继续添加来源')}<span class="lc-f1-conn-flex"></span>${btn('back', '回到新建会话', { pri: true })}</div>`);
    if (p.phase === 'run') return section(`<div class="lc-f1-conn-t">验证连接 · ${esc(hostOf(p.url))}</div>
      <div class="lc-f1-conn-msgrow">${dot('run')}${message(`<span class="is-run">正在${p.model ? '验证指定模型' : '查找模型并验证对话'}，等待回复… <span data-cn-elapsed>通常需要几秒</span></span>`)}${btn('cancel', '取消验证')}</div>`);
    if (state.importFlow) return section(importPanel(p));
    const choices = p.choices.map((url, i) => `<div class="lc-f1-conn-hit"><span>${esc(url)}</span>${btn('choose', '使用此地址', { data: ` data-id="${i}"` })}</div>`).join('');
    const fields = `<div class="lc-f1-conn-fields">${input('url', '接口地址', 'https://…/v1', 'url')}${input('key', 'API Key', '粘贴部门发放的钥匙', 'password')}</div>
      <div class="lc-f1-conn-hint">${link('options', '高级设置 · 模型名、协议、请求头 ' + (p.options ? '▴' : '▾'), ` aria-expanded="${p.options}"`)}
      <span class="lc-f1-conn-flex"></span>${defaultHost && !atGateway(p.url) ? link('gateway', '使用部门模型网关') : ''}</div>
      ${p.options ? advancedFields(p) : ''}`;
    const submit = text ? btn('preview', '预览识别结果', { pri: true }) : btn('connect', p.retry ? '重新验证' : '验证并使用', { pri: true, disabled: busyAny() || !!choices });
    const reason = p.error ? message(`<span class="is-bad" role="alert">${esc(p.error)}</span>`) : p.note ? message(esc(p.note)) : '';
    const header = `<div class="lc-f1-conn-msgrow"><div class="lc-f1-conn-t">添加来源</div><span class="lc-f1-conn-flex"></span>${state.found.length ? link('imports', '导入已有配置') : ''}${mate ? '' : link('examples', p.ex.open ? '收起示例 ▴' : '看示例 ▾', ` aria-expanded="${p.ex.open}"`)}</div>
      <div class="lc-f1-conn-tabs">${link('fields', '地址和钥匙', ` aria-pressed="${!text && !mate}"`)}${link('paste', '整段粘贴', ` aria-pressed="${text}"`)}${company && !dialog ? link('codemate', 'CodeMate（经 CodeAgent 账号）', ` aria-pressed="${mate}"`) : ''}</div>`;
    if (mate) return section(header + matePanel(p));
    return section(header + `
      ${p.ex.open ? examplesPanel() : ''}
      ${reason}${choices}
      ${text ? '<label class="lc-f1-conn-field">部门提供的配置<textarea class="lc-f1-conn-paste" data-cn-paste spellcheck="false" autocomplete="off" placeholder="粘贴部门通知、环境变量、curl 命令或 JSON 片段"></textarea></label>' : fields}
      ${p.error && !choices ? `<div class="lc-f1-conn-msgrow">${link('repaste', '重新粘贴')}${p.auth ? link('editheader', '设置请求头') : ''}${p.retry && !dialog && claimUi.claimAvailable() ? link('usefree', '改用免费模型') : ''}</div>` : ''}
      <div class="lc-f1-conn-msgrow"><span class="lc-f1-conn-note lc-f1-conn-flex">${text ? '只在本机识别文字，不执行命令。' : '向所填地址发送一句测试消息，可能消耗少量额度。通过后在本机加密保存。'}</span>${submit}</div>`);
  }

  // 粘贴示例：默认收起；点开或点某个示例时才现场识别一次（不预先计算、无定时器），只演示、不连接、不保存。
  function examplesPanel() {
    // 界面语言变了（展开着切语言，或切完再打开连接管理）：按新语言重算一次，示例原文跟着换。
    if (state.paste.ex.pick && state.paste.ex.lang !== curLang()) pickExample(state.paste.ex.pick);
    const ex = state.paste.ex, r = ex.res;
    const chips = examples.EXAMPLES.map(e => `<button type="button" class="lc-f1-conn-exchip${e.id === ex.pick ? ' is-on' : ''}" data-cn="ex-pick" data-id="${esc(e.id)}" aria-pressed="${e.id === ex.pick}">${esc(e.label)}</button>`).join('');
    const item = (name, value, fallback) => `<span class="lc-f1-conn-exk">${esc(name)}</span>` + (value ? `<code data-i18n-skip>${esc(value)}</code>` : `<span class="lc-f1-conn-exnone">${esc(fallback)}</span>`);
    const body = r ? `<pre class="lc-f1-conn-exsrc" data-i18n-skip>${esc(r.text)}</pre>`
      + `<div class="lc-f1-conn-exres" data-cn-exres><span class="lc-f1-conn-exlead">它会识别出：</span>`
      + item('地址', r.url, '未写，需补充或选择网关') + (r.kind === 'own' ? '<span class="lc-f1-conn-exnone">（自建服务）</span>' : '')
      + item('Key', r.keyMasked, '未识别到') + item('模型', r.model, '未写，使用该 Key 的默认模型') + '</div>' : '';
    return `<div class="lc-f1-conn-ex" data-cn-ex><div class="lc-f1-conn-exchips"><span class="lc-f1-conn-exlead">示例（假数据，只演示识别结果，不会连接或保存）：</span>${chips}</div>${body}</div>`;
  }
  function curLang() { try { return uiLang(); } catch { return 'zh'; } }
  function pickExample(id) {
    const lang = curLang();
    Object.assign(state.paste.ex, { open: true, pick: id, lang, res: examples.describeExample(id, { lang, defaultHost, defaultURL: prefillURL }) });
    // 第一次用到示例才挂语言监听（之前零开销）；只在连接管理开着且示例展开时重画。
    if (!langWatch) { try { langWatch = onLangChange(() => { if (opened && state.paste.ex.open) render(); }) || true; } catch { langWatch = true; } }
  }

  // ---------- 总览（统一窗口与 Token 页共用）：已接的来源 / 各工具用哪个来源 ----------
  const TOOLS = [['claude', 'Claude Code'], ['codex', 'Codex'], ['deepseek-acp', 'DSH']];
  const modeText = p => (!p ? '未配置' : p.backend === 'proxy' ? (p.upstream === 'gateway' ? 'API 网关' : '公司模型') : p.baseURL || p.apiKeySet || (p.apiProfiles || []).length ? '自有接口' : '沿用本机配置');
  function overviewRow(s, kind) {
    // 部门来源的测试状态按来源 ID 认：删掉 A 后同网关的 B 顶上来，不继承 A 的结果。
    const t = kind === 'dept' ? (state.dept?.sourceId === s.id ? state.dept : {}) : state.own[s.id] || {};
    const data = ` data-id="${esc(s.id)}"`;
    const tone = t.phase === 'bad' ? 'bad' : t.phase === 'run' ? 'run' : s.enabled === false ? '' : 'ok';
    const total = (s.models || []).length, on = (s.enabledModels || s.models || []).length;
    const health = t.phase === 'run' ? (t.silent ? '正在获取模型列表…' : '正在等待模型回复…')
      : t.phase === 'ok' ? `已收到模型回复（${t.ms} ms）` : '';
    const name = kind === 'free' ? (s.label && !['default', 'API 网关'].includes(s.label) ? s.label : FREE_LABEL) : kind === 'dept' ? (s.label && s.label !== 'default' ? s.label : '部门 API Key') : s.label || hostOf(s.baseURL) || s.id;
    const line = [s.enabled === false ? '已停用' : '', hostOf(s.baseURL), total ? `${on}/${total} 模型` : '', t.model || s.model ? '默认 ' + (t.model || s.model) : '', health].filter(Boolean).join(' · ');
    const armed = state.removeArmed === s.id;
    const test = t.phase === 'run' && !t.silent ? btn('cancel', '取消验证') : btn('src-test', '测试连接', { data: data + ' title="发送一句测试消息，可能消耗少量额度"', disabled: busyAny() || t.phase === 'run' });
    const actions = test + btn('src-manage', '管理', { data }) + btn('src-remove', armed ? '确认删除' : '删除', { data });
    const error = t.phase === 'bad' ? `<div class="lc-f1-conn-err" role="alert">${esc((t.silent ? '未取得模型列表：' : '连接测试失败：') + t.error)}</div>` : '';
    return `<div class="lc-f1-conn-row" data-cn-src="${esc(s.id)}">${dot(tone)}<div class="lc-f1-conn-main"><div class="lc-f1-conn-t">${esc(name)}</div><div class="lc-f1-conn-s">${esc(line)}</div>${error}</div><div class="lc-f1-conn-acts">${actions}</div></div>`;
  }
  function sourcesSection(c) {
    const list = [...(embed ? [] : c.frees.map(s => [s, 'free'])), ...(c.dept ? [[c.dept, 'dept']] : []), ...c.own.map(s => [s, 'own'])];
    const addBtn = embed ? btn('add-open', '添加 API Key', { pri: true }) : '';
    const head = `<div class="lc-f1-conn-msgrow"><div class="lc-f1-conn-t">已接的来源</div><span class="lc-f1-conn-flex"></span>${addBtn}</div>`;
    const msg = state.overviewMsg ? `<div class="lc-f1-conn-note" role="status" aria-live="polite">${esc(state.overviewMsg)}</div>` : '';
    if (!list.length) return embed ? `<section class="lc-f1-conn-card is-list" data-cn-card="sources">${head}${msg}<div class="lc-f1-conn-note">${state.loading ? '正在读取…' : '还没有接入来源。点「添加 API Key」，填地址和钥匙，或授权导入本机配置。'}</div></section>` : '';
    return `<section class="lc-f1-conn-card is-list" data-cn-card="sources">${head}${msg}${list.map(([s, k]) => overviewRow(s, k)).join('')}</section>`;
  }
  function toolsSection() {
    const prov = state.providers;
    if (!prov) return '';
    const rows = TOOLS.map(([k, n]) => {
      const p = prov[k], named = require('./api-source-models').namedSelection(k, p);
      const sub = [named?.label || modeText(p), named?.model || p?.model, (p?.apiProfiles || []).length ? `${p.apiProfiles.length} 个 API 账号` : ''].filter(Boolean).join(' · ');
      return `<div class="lc-f1-conn-row" data-cn-tool="${k}"><div class="lc-f1-conn-main"><div class="lc-f1-conn-t">${n}</div><div class="lc-f1-conn-s">${esc(sub)}</div></div><div class="lc-f1-conn-acts">${btn('tool-set', '设置', { data: ` data-kind="${k}" title="公司模型 / API 网关 / 自有接口；留空沿用 CLI 本机配置"` })}</div></div>`; }).join('');
    return `<section class="lc-f1-conn-card is-list" data-cn-card="tools"><div class="lc-f1-conn-msgrow"><div class="lc-f1-conn-t">各工具用哪个来源</div></div>${rows}</section>`;
  }
  // 统一窗口里已有来源时，添加表单先收成一行；全新用户、「添加 API Key」入口、正在导入或填写时展开。
  function addCollapsed(c) {
    const any = !!(c.free || c.dept || c.own.length);
    return dialog && any && !state.addOpen && !state.importFlow && state.paste.phase === 'idle' && !state.paste.error && !state.paste.key && !state.paste.text;
  }
  function addRow() {
    const found = state.found.some(f => !f.hintOnly);
    return `<section class="lc-f1-conn-add is-simple" data-cn-card="add"><div class="lc-f1-conn-msgrow"><div class="lc-f1-conn-t">添加来源</div><span class="lc-f1-conn-note lc-f1-conn-flex">地址和钥匙 · 整段粘贴 · ${found ? '发现本机配置，可授权导入' : '导入已有配置'}</span>${btn('add-open', '+ 添加来源', { pri: true })}</div></section>`;
  }

  function render() {
    emitStatus();
    if (!host) return;
    const active = document.activeElement;
    const focused = active && host.contains(active) && fields.find(f => active.matches?.(`[data-cn-${f}]`));
    const c = classify();
    const compactFree = !c.free && state.claim.phase === 'idle' && claimUi.claimAvailable();
    const freeLink = compactFree ? `<span>其他入口</span><span class="lc-f1-conn-flex"></span><span>免费模型（W3 身份认证）</span>${btn('claim', '一键获取', { disabled: busyAny() })} / ` : '';
    const modeAttr = dialog ? ' data-cn-mode="dialog"' : embed ? ' data-cn-mode="embed"' : '';
    const loadingNote = state.loading ? '<div class="lc-f1-conn-note" role="status">正在读取连接状态…</div>' : '';
    const errNote = state.loadError ? `<div class="lc-f1-conn-err" role="alert">${esc(state.loadError)}</div>` : '';
    let body;
    if (embed) body = errNote + sourcesSection(c) + toolsSection();
    else if (dialog) {
      // 统一窗口（mock B）：已接的来源 → 添加来源 → 各工具用哪个来源；免费模型没领时页脚给一键获取。
      body = `<header class="lc-f1-conn-head"><h2>连接管理</h2><div class="lc-f1-conn-sub">所有模型来源都在这里</div><span class="lc-f1-conn-flex"></span>${btn('back', '关闭', { data: ' aria-label="关闭"' })}</header>`
        + loadingNote + errNote + sourcesSection(c) + (addCollapsed(c) ? addRow() : pasteBlock()) + toolsSection()
        + (compactFree ? `<footer class="lc-f1-conn-foot">${freeLink.replace(/ \/ $/, '')}</footer>` : (state.claim.phase !== 'idle' ? `<div class="lc-f1-conn-cards">${freeCard(c)}</div>` : ''));
    } else {
      body = `<header class="lc-f1-conn-head"><h2>连接管理</h2><div class="lc-f1-conn-sub">部门 API Key · 自建服务</div><span class="lc-f1-conn-flex"></span>${btn('back', '‹ 返回新建会话')}</header>`
        + loadingNote + errNote + pasteBlock()
        + `<div class="lc-f1-conn-cards" data-cn-status="${status().free}">${savedCard(c)}${compactFree ? '' : freeCard(c)}</div>`
        + `<footer class="lc-f1-conn-foot">${freeLink}${btn('advanced', '打开 Token 页 ›', { data: ' title="高级设置（地址、兼容格式、模型列表、测速）与 CodeAgent 账号位于 Token 页。"' })}</footer>`;
    }
    host.innerHTML = `<div class="lc-f1-conn${dialog ? ' is-dialog' : embed ? ' is-embed' : ''}" data-cn-root data-cn-ready="${!state.loading}"${modeAttr}>${body}</div>`;
    for (const el of host.querySelectorAll('[data-cn-retry]')) {
      const id = el.dataset.id;
      el.value = (c.dept?.id === id ? state.dept : state.own[id])?.retryModel || '';
    }
    // 只写入输入控件的当前值，钥匙和粘贴原文都不拼进 HTML。异步刷新保留输入和光标。
    for (const f of fields) {
      const el = field(f);
      if (!el) continue;
      el.value = (state.importFlow || state.paste)[f === 'paste' ? 'text' : f] || '';
      if (f === focused) {
        el.focus();
        if (active.selectionStart != null) el.setSelectionRange(active.selectionStart, active.selectionEnd);
      }
    }
  }

  // 领取进行中每秒只改秒数和步骤，不整块重画（不打断粘贴框里的输入）。
  function tickClaim() {
    emitStatus();
    if (!host) return;
    const line = host.querySelector('[data-cn-free-line]');
    const steps = host.querySelector('[data-cn-steps]');
    const p = state.claim.progress || {};
    if (!line || !steps) { render(); return; }
    const step = phaseOf(p.text);
    const lis = steps.querySelectorAll('li');
    lis.forEach((li, i) => { li.className = i < step ? 'is-done' : i === step ? 'is-on' : ''; });
    line.innerHTML = `${esc(p.text || '正在启动后台浏览器…')}（已用 <span data-cn-sec>${p.seconds || 0}</span> 秒）`;
  }

  // ---------- 读取 ----------
  async function refresh({ test = false } = {}) {
    const seq = ++loadSeq;
    state.loading = test || !state.gateway; state.loadError = '';
    render();
    const [gw, list, det, cfg] = await Promise.all([
      ipcRenderer.invoke('api-gateway:get').catch(e => ({ ok: false, error: e.message })),
      ipcRenderer.invoke('api-sources:list').catch(e => ({ ok: false, error: e.message })),
      test && !embed ? detectSources() : null,
      // 总览的「各工具用哪个来源」：读各工具的接入配置（同时触发老配置一次性迁移成来源，升级不丢）。
      overview ? ipcRenderer.invoke('company-api:get').catch(() => null) : null,
    ]);
    if (seq !== loadSeq) return;
    state.loading = false;
    if (cfg?.ok && cfg.providers) state.providers = cfg.providers;
    if (gw?.gateway) state.gateway = gw.gateway;
    if (Array.isArray(list?.sources)) state.sources = list.sources;
    else if (Array.isArray(gw?.sources)) state.sources = gw.sources;
    if (test && opened && !embed) {
      state.found = det;
      // 若用户已经开始手填，迟到的发现结果只补上导入入口。
      // 统一窗口里已有来源时不自动展开导入列表（添加行里提示「发现本机配置」），点「+ 添加来源」才展开。
      const quiet = dialog && !state.addOpen && (() => { const k = classify(); return !!(k.free || k.dept || k.own.length); })();
      if (!quiet && state.found.some(s => !s.hintOnly) && !state.importFlow && !state.manual && state.paste.phase === 'idle'
        && !document.activeElement?.closest?.('[data-cn-card="add"]')) state.importFlow = { phase: 'list' };
    }
    if (!gw?.ok && !list?.ok) state.loadError = '连接状态读取失败：' + (gw?.error || list?.error || '主进程无响应') + '。请稍后点击「返回」后重新打开。';
    render();
    // 打开时自动检测一次默认源（部门 Key 或写在默认源里的免费 Key）：只请求模型列表，不耗额度。
    // 只在启动中心做：统一窗口与 Token 页嵌入不对已存来源静默发请求（停用的来源也不碰），要测点「测试连接」。
    if (test && opened && !overview) void checkSaved();
  }

  // ---------- 免费模型 ----------
  // 负责人接口（12-09 #3）：claim({ auto }) → Promise<{ ok, pick?, error?, code? }>；已在跑就返回同一个 Promise。
  // auto=true 是新用户首次打开时启动中心自动调的：不可用时静默返回，不弹提示。
  let claimRun = null;
  function claim({ auto = false } = {}) {
    if (claimRun) return claimRun;
    if (!claimUi.claimAvailable()) {
      if (!auto) toast('免费模型仅公司版可用：需本机 Edge 已登录 W3，并连接公司内网。');
      render();
      return Promise.resolve({ ok: false, code: 'unavailable', error: '免费模型仅公司版可用' });
    }
    claimRun = runClaimOnce().finally(() => { claimRun = null; });
    return claimRun;
  }
  async function runClaimOnce() {
    state.claim = { phase: 'run', progress: { text: '正在启动后台浏览器…', seconds: 0 }, code: '', error: '', note: '', checkin: state.claim.checkin };
    state.quotaOut = false;
    render();
    // 统一窗口里领取只新增来源，不改各工具的接入方式（与 Token 免费页一致）；启动中心首次领取仍把三个工具接到网关。
    // 新手三步打开的窗口（useFor）例外：第一次接入，领到就切，和手填 Key 一样。
    const useFor = state.gateway?.keySet ? [] : overview ? firstUseFor() : KINDS;
    let result;
    try {
      result = await claimUi.runClaim({ ipcRenderer, useFor, onTick: p => { state.claim.progress = p; tickClaim(); } });
    } catch (error) { result = { ok: false, code: 'failed', error: error.message }; }
    if (result?.gateway) state.gateway = result.gateway;
    if (Array.isArray(result?.sources)) state.sources = result.sources;
    if (result?.ok) {
      const view = claimUi.savedView(result);
      const checkin = result.checkin?.done && !result.checkin.notToday ? (result.checkin.already ? '今日已签到' : '已签到') : '';
      if (view.target === 'default') state.claimedDefault = true;
      state.claim = { phase: 'ok', progress: null, code: '', error: '', checkin, note: view.target === 'source' ? `原有 API Key 保持不变，免费 Key 另存为来源「${view.label}」。` : '' };
      render();
      toast('免费模型配置完成');
      const model = view.model || (view.models || [])[0] || '';
      const pick = model ? { source: 'gateway', gatewayId: view.sourceId || 'default', model } : undefined;
      if (pick) onPicked(pick);
      if (dialog && useFor.length && closeOnSave()) {
        close();
        try { onSaved({ sourceId: view.sourceId || 'default', model }); } catch { /* 所在页面刷新失败不影响已领取 */ }
        return { ok: true, ...(pick ? { pick } : {}) };
      }
      void refresh();
      return { ok: true, ...(pick ? { pick } : {}) };
    }
    const code = CLAIM_FAIL[result?.code] ? result.code : 'failed';
    state.claim = { phase: 'bad', progress: null, code, error: CLAIM_FAIL[code].text, note: '', checkin: '' };
    render();
    return { ok: false, code, error: CLAIM_FAIL[code].text };
  }

  // Edge 未登录 W3：走右上角同一份 W3 登录（公司官方登录小窗），登好后自动重试领取。
  let w3Off = null;
  async function loginW3() {
    if (state.w3Wait) return;
    state.w3Wait = true; render();
    let r = null;
    try { r = await ipcRenderer.invoke('w3-login:login'); } catch (e) { r = { state: 'error', error: e.message }; }
    if (!r || r.enabled === false) {
      state.w3Wait = false;
      claimUi.openSite();
      toast('W3 登录入口不可用，已打开模型网关网站。请在网页中完成 W3 登录后点击「重试」。');
      render();
      return;
    }
    if (r.state === 'ok') { finishW3(r); return; }
    toast('已打开 W3 登录页，登录完成后自动重试');
    if (!w3Off) {
      const onState = (_e, s) => finishW3(s);
      ipcRenderer.on('w3-login:state', onState);
      w3Off = () => { ipcRenderer.removeListener('w3-login:state', onState); w3Off = null; };
    }
  }
  // 「手动登录」：主进程 w3-login:manual 打开登录页（正在登录就先停掉那次再重开）。不置灰，可反复点（再点就换成新的一次等待）；
  // 进度与终态走共用的 w3-manual-login（推送为准、IPC 旧回复不覆盖），登好后自动重试领取。
  let manualRun = null;
  function manualW3() {
    manualRun?.dispose(); w3Off?.();
    state.w3Wait = true; render();
    const run = manualRun = manualFlow({ ipcRenderer, setTimer, clearTimer, onStage: text => toast(text), onDone: (s, info) => {
      if (manualRun === run) manualRun = null;
      if (!state.w3Wait) return;
      state.w3Wait = false;
      if (info.ok) { void claim(); return; }
      toast(`W3 登录未完成：${info.text}`);
      render();
    } });
  }
  function finishW3(s) {
    if (!state.w3Wait || !s) return;
    if (s.state === 'logging-in' || s.state === 'checking' || s.state === 'unknown') return;
    state.w3Wait = false; w3Off?.();
    if (s.state === 'ok') { void claim(); return; }
    let why = '';
    try { why = require('../core/w3-login/state').reasonText(s.reason); } catch { why = ''; }
    toast('W3 登录未完成' + (why ? '：' + why : '。请重试。'));
    render();
  }

  function altFreeModel(src) {
    const list = (src?.enabledModels || src?.models || []).filter(Boolean);
    return list.find(m => m !== src.model) || '';
  }

  // 只允许一次手动验证。取消后即使旧回复迟到，也不能改写新表单或选中来源。
  let running = null;
  function startVerification(target) {
    target.phase = 'run';
    const requestId = globalThis.crypto.randomUUID?.() || Array.from(globalThis.crypto.getRandomValues(new Uint32Array(4))).join('-');
    const started = now();
    function tick() {
      if (running?.target !== target) return;
      const elapsed = field('elapsed');
      if (elapsed) elapsed.textContent = `已用 ${Math.round((now() - started) / 1000)} 秒`;
      running.timer = setTimer(tick, 1000);
    }
    running = { target, requestId, timer: setTimer(tick, 2000) };
    render();
    return requestId;
  }
  function finishVerification(requestId) {
    if (!running || running.requestId !== requestId) return false;
    clearTimer(running.timer);
    running = null;
    return true;
  }
  function cancelVerification() {
    if (!running) return;
    const { target, requestId } = running;
    finishVerification(requestId);
    void ipcRenderer.invoke('api-gateway:cancel', { requestId }).catch(() => {});
    if (target === state.importFlow) resetImport(true, '已取消验证。再次导入需要重新授权。');
    else Object.assign(target, { phase: 'idle', note: '已取消验证。', error: '' });
    render();
  }

  async function testSource(source, { silent = false } = {}) {
    if (!source || (!silent && busyAny())) return;
    const id = source.id, dept = classify().dept?.id === id;
    const prev = dept ? state.dept : state.own[id];
    const model = prev?.code === 'model_needed' ? (prev.retryModel || '').trim() : '';
    const t = { phase: 'run', silent, override: !!model, retryModel: model, sourceId: id };
    if (dept) state.dept = t;
    else state.own[id] = t;
    const req = { sourceId: id };
    if (silent) render();
    else Object.assign(req, { verifyChat: true, requestId: startVerification(t), ...(model ? { model } : {}) });
    const t0 = now();
    let r;
    try { r = await ipcRenderer.invoke('api-gateway:test', req); } catch { r = null; }
    if (!silent && !finishVerification(req.requestId)) return;
    if (t !== (dept ? state.dept : state.own[id])) return;
    if (r?.ok) {
      Object.assign(t, { phase: silent ? 'list' : 'ok', ms: r.ms || now() - t0, models: r.models?.length || 0, model: r.model || model });
      if (!silent) toast('已收到模型回复');
    } else Object.assign(t, { phase: 'bad', code: r?.code, error: r?.error || '主进程无响应，请重试。' });
    render();
  }

  async function checkSaved() {
    const c = classify();
    if (c.dept) return testSource(c.dept, { silent: true });
    if (c.free?.id !== 'default' || !state.gateway?.keySet) return;
    const q = await ipcRenderer.invoke('api-gateway:test').catch(() => null);
    state.quotaOut = !q?.ok && q?.code === 'quota';
    render();
  }

  // 发现只列来源名。授权结果是一次性引用，渲染进程不接收钥匙。
  function discardIds(ids) {
    if (ids?.length) void ipcRenderer.invoke('api-gateway:discard', { ids }).catch(() => {});
  }
  async function detectSources() {
    const result = await ipcRenderer.invoke('api-gateway:detect').catch(() => null);
    return result?.ok && Array.isArray(result.found) ? result.found.map(({ id, source, hintOnly, gateway }) => ({ id, source, hintOnly, ...(gateway ? { gateway: true } : {}) })) : [];
  }
  function resetImport(show = false, error = '') {
    discardIds(state.importFlow?.ids);
    state.importFlow = null;
    if (!show || !opened) return;
    // 点击预览后，该来源的发现编号也已消耗。再次提供授权按钮前，只重新列出来源名。
    const flow = state.importFlow = { phase: 'discover', error };
    void detectSources().then(found => {
      if (!opened || state.importFlow !== flow) return;
      state.found = found;
      flow.phase = 'list';
      if (!found.length && !flow.error) flow.error = '当前没有可导入的配置，请手动填写。';
      render();
    });
  }
  function chooseImport(flow, choice) {
    if (!choice) return;
    Object.assign(flow, { phase: 'preview', selected: choice, url: choice.baseURL, model: choice.model || '', protocol: choice.protocol });
    render();
  }

  async function allowPreview(id) {
    if (busyAny() || state.importFlow?.phase !== 'list') return;
    const found = state.found.find(f => f.id === id);
    if (!found) return;
    const flow = state.importFlow = { phase: 'reading', source: found.source };
    render();
    return readPreview(flow, id); // 返回本次导入对象，供「一键使用」核对仍是同一轮
  }
  async function readPreview(flow, id) {
    let r;
    try { r = await ipcRenderer.invoke('api-gateway:preview', { id }); } catch { r = null; }
    const choices = Array.isArray(r?.choices) ? r.choices.filter(c => c?.id) : [];
    const ids = choices.map(c => c.id);
    // 等待期间可能已关闭、放弃或重新授权。旧结果只释放，不覆盖新一轮。
    if (!opened || state.importFlow !== flow) { discardIds(ids); return; }
    flow.ids = ids;
    flow.choices = choices.filter(c => paste.isHttpUrl(c.baseURL) && c.masked).map(c => ({
      id: c.id, baseURL: c.baseURL, masked: c.masked, model: c.model,
      protocol: ['chat', 'anthropic'].includes(c.protocol) ? c.protocol : 'auto',
    }));
    if (!r?.ok || !flow.choices.length) {
      resetImport(true, r?.error || '没有找到能配对的接口地址和钥匙，请手动填写。');
      render();
    } else if (flow.choices.length === 1) chooseImport(flow, flow.choices[0]);
    else { flow.phase = 'choose'; render(); }
    return flow;
  }

  // 「一键使用」：用户点了才读；读出的地址确为部门模型网关就直接验证，否则停在预览让用户核对地址。
  async function quickUse(id) {
    const flow = await allowPreview(id);
    if (opened && flow && state.importFlow === flow && flow.phase === 'preview' && defaultHost && hostOf(flow.url) === defaultHost) await adopt();
  }

  async function adopt() {
    const flow = state.importFlow;
    if (busyAny() || flow?.phase !== 'preview' || !flow.selected) return;
    const requestId = startVerification(flow);
    const model = flow.model.trim();
    let r;
    try {
      r = await ipcRenderer.invoke('api-gateway:adopt', { id: flow.selected.id, model, protocol: flow.protocol, requestId });
    } catch { r = null; }
    if (!finishVerification(requestId)) return;
    if (!r?.ok || !r.sourceId) {
      const message = r?.code === 'model_needed' ? '未取得模型列表。重新预览后请补充模型名。' : (r?.error || '没有收到验证结果。');
      resetImport(true, message + ' 请重新授权或手动填写。');
      render(); return;
    }
    resetImport();
    acceptSource(r, flow.url, model, flow.protocol);
  }

  // 删除要点两次；已开的会话不受影响，新建会话不再能选它（与原 Token 页口径一致）。
  async function removeSource(id) {
    if (!id) return;
    if (state.removeArmed !== id) { state.removeArmed = id; state.overviewMsg = '再点一次「确认删除」移除此来源。已开的会话不受影响，新建会话不再能选它。'; render(); return; }
    state.removeArmed = ''; state.overviewMsg = '正在删除…'; render();
    let r;
    try { r = await ipcRenderer.invoke('api-sources:remove', { sourceId: id }); } catch (error) { r = { ok: false, error: error.message }; }
    if (r?.ok && Array.isArray(r.sources)) state.sources = r.sources;
    if (r?.ok) { delete state.own[id]; if (state.dept?.sourceId === id) state.dept = { phase: 'idle', ms: 0, error: '', models: 0 }; }
    state.overviewMsg = r?.ok ? '已删除。' : '删除未完成：' + (r?.error || '主进程无响应');
    render();
    if (r?.ok) { try { onSaved({ removed: id }); } catch { /* ignore */ } void refresh(); }
  }

  // ---------- 自建服务 ----------
  function setDefault(id) {
    const s = (state.sources || []).find(x => x && x.id === id);
    if (!s) return;
    onPicked({ source: 'gateway', gatewayId: id, model: s.model || (s.enabledModels || s.models || [])[0] || '', ...(s.protocol === 'anthropic' ? { protocol: s.protocol } : {}) });
    toast(s.protocol === 'anthropic' ? '该来源仅可用于 Claude Code' : `已为本次新会话选中：${s.label || id}`);
  }

  // ---------- 整段粘贴、确认和验证 ----------
  function preview(text) {
    if (state.importFlow || state.paste.phase === 'run') return;
    const r = paste.parsePastedSource(text, { defaultHost, defaultURL: prefillURL });
    const problem = r.problems[0];
    const p = state.paste = emptyDraft();
    if (problem?.code === 'multiple_keys') {
      p.tab = 'paste';
    } else {
      // 推定的网关地址不是用户给的：不把钥匙绑在它上面，用户改成自己的地址时钥匙保留（#2733 正常用法）。
      Object.assign(p, { url: r.url, key: r.key, bound: r.assumedUrl ? '' : r.url, model: r.model, options: !!r.model });
      if (r.urls.length && !r.url) p.choices = r.urls;
    }
    if (problem) p.error = problem.message;
    else p.note = (r.assumedUrl ? '原文没写地址，已填入部门模型网关。' : '') + '请核对接口地址和已隐藏的钥匙 ' + paste.maskKey(r.key) + '。确认前不会发送。';
    render();
    (p.tab === 'paste' ? field('paste') : !p.url || r.assumedUrl ? field('url') : field('key'))?.focus();
  }

  // 已预览或尝试过的地址发生变化，主钥匙和额外值必须重新输入。
  function setAddress(value) {
    const p = state.paste;
    if ((p.key || p.extra) && p.bound && p.bound !== paste.baseOf(value.trim())) {
      p.bound = p.key = p.extra = '';
      for (const f of ['key', 'extra']) { const el = field(f); if (el) el.value = ''; }
      p.note = '地址已变更，请重新填写钥匙。';
      p.error = '';
      const msg = field('msg');
      if (msg) msg.textContent = p.note;
      else toast(p.note);
    }
    p.url = value;
  }

  function fail(message, name) {
    Object.assign(state.paste, { error: message, note: '', phase: 'bad' });
    render();
    field(name)?.focus();
  }

  async function connect() {
    const p = state.paste;
    if (state.importFlow || busyAny() || p.choices.length || p.tab !== 'fields') return;
    const baseURL = paste.baseOf(p.url.trim()), apiKey = p.key.trim(), model = p.model.trim();
    const name = p.header.trim();
    if (!baseURL) return fail(paste.PROBLEM_TEXT.need_url, 'url');
    if (!paste.isHttpUrl(baseURL)) return fail(paste.PROBLEM_TEXT.url_invalid, 'url');
    if (!apiKey || /\s/.test(apiKey)) return fail('请只填写完整的 API Key。整段配置可以用「整段粘贴」识别。', 'key');
    if (/…|\.{3}|\*{2}/.test(apiKey)) return fail(paste.PROBLEM_TEXT.key_masked, 'key');
    if (apiKey.startsWith('sk-') && apiKey.length < 15) return fail(paste.PROBLEM_TEXT.key_short, 'key');
    if (p.mode === 'extra' && (!name || !p.extra.trim())) {
      p.options = true;
      return fail('请填写请求头名称和单独的请求头值。', !name ? 'header' : 'extra');
    }
    const headerAuth = name ? { name, mode: p.mode, ...(p.mode === 'extra' ? { value: p.extra.trim() } : {}) } : null;
    const label = hostOf(baseURL) === defaultHost ? '部门 API Key' : `自建服务 · ${hostOf(baseURL)}`;
    p.bound = baseURL;
    const requestId = startVerification(p);
    let res;
    try {
      res = await ipcRenderer.invoke('api-sources:add', { baseURL, apiKey, model, label, protocol: p.protocol, headerAuth, requestId, ...(firstUseFor().length ? { useFor: firstUseFor() } : {}) });
    } catch { res = null; }
    if (!finishVerification(requestId)) return;
    if (!res?.ok || !res.sourceId) {
      p.retry = true;
      p.auth = ['bad_key', 'forbidden'].includes(res?.code);
      if (res?.code === 'model_needed') {
        p.options = true;
        return fail('未取得模型列表。请填写部门提供的模型名，再验证能否对话。', 'model');
      }
      // 不回显底层异常或包含本次凭据的接口响应。
      const error = String(res?.error || '连接服务没有响应，请稍后重试。');
      const safeError = [apiKey, headerAuth?.value].some(v => v && error.includes(v)) ? '请核对地址和钥匙后重试。' : error;
      return fail('连接失败：' + safeError, p.auth ? 'key' : 'url');
    }
    acceptSource(res, baseURL, model, p.protocol);
  }

  function acceptSource(res, baseURL, model, protocol) {
    if (res.gateway) state.gateway = res.gateway;
    if (Array.isArray(res.sources)) state.sources = res.sources;
    const id = res.sourceId;
    const src = res.source || state.sources.find(s => s.id === id) || (id === 'default' ? res.gateway : null);
    const selected = res.model || src?.model || model || src?.enabledModels?.[0] || src?.models?.[0] || '';
    const claudeOnly = (res.protocol || src?.protocol || protocol) === 'anthropic';
    if (dialog) {
      const text = `已收到模型回复：${selected || '默认模型'} · ${hostOf(baseURL)}，已加密保存至本机${claudeOnly ? '（仅可用于 Claude Code）' : ''}`;
      toast(text);
      // 从「添加 API Key」进来：验证通过即关窗，交给所在页面刷新并标「可用」；否则留在总览，列表里立刻出现。
      if (closeOnSave()) {
        close();
        try { onSaved({ sourceId: id, model: selected, baseURL, claudeOnly }); } catch { /* 所在页面回调出错不影响保存结果 */ }
        return;
      }
      state.paste = emptyDraft(); state.addOpen = false; state.overviewMsg = text;
      render();
      try { onSaved({ sourceId: id, model: selected, baseURL, claudeOnly }); } catch { /* 同上 */ }
      void refresh();
      return;
    }
    const note = `${selected || '默认模型'} · ${hostOf(baseURL)}，已加密保存至本机，${claudeOnly ? '仅可用于 Claude Code' : '已为本次新会话选中'}。`;
    state.paste = { ...emptyDraft(), phase: 'ok', note };
    render();
    toast('已收到模型回复');
    onPicked({ source: 'gateway', gatewayId: id, model: selected, ...(claudeOnly ? { protocol: 'anthropic' } : {}) });
    void refresh();
  }

  // ---------- 事件 ----------
  function onClick(event) {
    const b = event.target.closest?.('[data-cn]');
    if (!b || !host?.contains(b) || b.disabled) return;
    const act = b.dataset.cn, id = b.dataset.id;
    // 点下去立刻有可见变化：先改按钮文字并禁用，再交给对应动作重画。
    const instant = { claim: '正在获取…', 'test-dept': '正在测试…', 'test-own': '正在测试…', adopt: '正在验证…', quick: '正在读取…', connect: '正在测试连接…', usefree: '正在获取…' };
    if (instant[act]) { b.textContent = instant[act]; b.disabled = true; }
    if (act === 'back') { close(); onBack(); return; }
    if (overview && act === 'tool-set') { if (!openTool(b.dataset.kind, { forTool: true })) toast('设置模块尚未加载，请重启 HUB-H 后重试'); return; }
    if (overview && act === 'src-manage') { if (!openTool('claude', { mode: 'gateway', sourceId: id })) toast('设置模块尚未加载，请重启 HUB-H 后重试'); return; }
    if (overview && act === 'src-test') { const s = (state.sources || []).find(x => x && x.id === id) || (id === 'default' ? classify().def : null); void testSource(s); return; }
    if (overview && act === 'src-remove') { void removeSource(id); return; }
    if (act === 'add-open') {
      if (embed) { if (typeof onAdd === 'function') onAdd(); return; }
      state.addOpen = true; state.manual = false; render(); if (!state.importFlow) field(state.paste.url ? 'key' : 'url')?.focus(); return;
    }
    if (act === 'claim' || act === 'usefree') { void claim(); return; }
    if (act === 'w3') { void loginW3(); return; }
    if (act === 'manual') { void manualW3(); return; }
    if (act === 'site') { claimUi.openSite(); toast('已在浏览器中打开模型网关网站'); return; }
    if (act === 'swap') {
      const { free } = classify(), alt = altFreeModel(free);
      if (alt) { state.quotaOut = false; onPicked({ source: 'gateway', gatewayId: free.id, model: alt }); toast('已切换至 ' + alt); render(); }
      return;
    }
    const p = state.paste;
    if (dialog && (act === 'codemate' || act.startsWith('mate-'))) return;
    if (p.tab === 'codemate' && !state.importFlow) {
      if (['mate-login', 'mate-discover', 'mate-enable', 'mate-cancel'].includes(act)) { void accountAction(p, act); return; }
      if (['account-info', 'fields', 'paste', 'mate-fields', 'imports', 'replace', 'codemate'].includes(act)) resetAccount(p);
    }
    if (act === 'cancel') { cancelVerification(); return; }
    if (act === 'test-dept') { void testSource(classify().dept); return; }
    if (act === 'adopt') { void adopt(); return; }
    if (act === 'allow') { void allowPreview(id); return; }
    if (act === 'quick') { void quickUse(id); return; }
    const flow = state.importFlow;
    if (flow?.phase === 'run') return;
    if (act === 'choose-import' && flow?.phase === 'choose') { chooseImport(flow, flow.choices[id]); return; }
    if (act === 'reselect' && flow?.phase === 'preview') { flow.phase = 'choose'; render(); return; }
    if (act === 'imports' && !flow && p.phase !== 'run') { resetImport(true); render(); return; }
    if (act === 'manual-entry' || act === 'discard') {
      resetImport(); state.manual = true;
      if (p.tab === 'codemate') state.paste = emptyDraft();
      else if (act === 'manual-entry') p.tab = 'fields';
      render(); field(state.paste.tab === 'paste' ? 'paste' : 'url')?.focus(); return;
    }
    if (act === 'test-own') { void testSource(classify().own.find(s => s.id === id)); return; }
    if (act === 'setdef') { setDefault(id); return; }
    if (act === 'advanced') { if (!openAdvanced()) toast('高级设置暂不可用：设置模块尚未加载'); return; }
    if (p.phase === 'run' || (flow && act !== 'replace')) return;
    if (act === 'replace') resetImport();
    state.manual = true;
    if (act === 'connect') { void connect(); return; }
    if (act === 'preview') { preview(p.text); return; }
    if (company && act === 'codemate') {
      p.tab = 'codemate'; p.explain = false; render(); return;
    }
    if (company && p.tab === 'codemate' && act === 'account-info') {
      p.explain = !p.explain; render(); return;
    }
    if (act === 'new' || act === 'replace' || (company && act === 'mate-fields')) {
      state.paste = emptyDraft();
      if (act === 'replace') {
        const s = classify().dept;
        state.paste.url = s?.baseURL || '';
        state.paste.note = '验证通过后另存为新来源，已有会话仍用原钥匙。';
      }
      render(); field(act === 'replace' ? 'key' : 'url')?.focus(); return;
    }
    if (act === 'paste' || act === 'fields' || act === 'repaste') {
      if (act === 'repaste') state.paste = emptyDraft();
      state.paste.tab = act === 'fields' ? 'fields' : 'paste';
      render(); field(act === 'fields' ? 'url' : 'paste')?.focus(); return;
    }
    if (act === 'choose' || act === 'gateway') {
      const url = act === 'gateway' ? defaultBaseURL : p.choices[id];
      if (!url) return;
      p.choices = []; p.error = ''; p.note = '请核对接收钥匙的接口地址。';
      setAddress(url);
      p.bound = paste.baseOf(url);
      render(); field(p.key ? 'url' : 'key')?.focus(); return;
    }
    if (act === 'examples') { if (p.ex.open) p.ex.open = false; else pickExample(p.ex.pick || examples.EXAMPLES[0].id); render(); return; }
    if (act === 'ex-pick') { pickExample(id); render(); return; }
    if (act === 'options' || act === 'editheader') {
      p.options = act === 'editheader' || !p.options;
      render(); if (act === 'editheader') field('header')?.focus(); return;
    }
  }
  function onInput(event) {
    const target = event.target, p = state.paste;
    if (target?.matches?.('[data-cn-account-model]')) {
      if (p.account?.models?.includes(target.value)) p.account.model = target.value;
      return;
    }
    if (target?.matches?.('[data-cn-retry]')) {
      const id = target.dataset.id, source = classify().dept?.id === id ? state.dept : state.own[id];
      if (source) source.retryModel = target.value;
      return;
    }
    const f = fields.find(f => target?.matches?.(`[data-cn-${f}]`));
    if (!f || p.phase === 'run') return;
    if (state.importFlow) {
      if (state.importFlow.phase === 'preview' && (f === 'model' || f === 'protocol')) state.importFlow[f] = target.value;
      return;
    }
    state.manual = true;
    if (f === 'url') {
      const linkBefore = atGateway(p.url);
      setAddress(target.value);
      if (p.choices.length && p.url) { p.choices = []; p.error = ''; render(); }
      else if (linkBefore !== atGateway(p.url)) render(); // 「使用部门模型网关」随地址显隐
    }
    else if (f === 'paste') {
      if (!p.text) state.paste = { ...emptyDraft(), tab: 'paste', ex: p.ex };
      state.paste.text = target.value;
    }
    else p[f] = target.value;
    if (['key', 'extra'].includes(f) && paste.isHttpUrl(p.url)) p.bound = paste.baseOf(p.url.trim());
    if (f === 'mode') {
      if (p.mode !== 'extra') p.extra = '';
      render();
    }
  }
  function onKey(event) {
    if (event.key !== 'Enter' || event.isComposing) return;
    if (event.target?.matches?.('[data-cn-paste]')) {
      event.stopPropagation?.();
      if (event.ctrlKey || event.metaKey) { event.preventDefault(); preview(event.target.value); }
    } else if (event.target?.matches?.('input')) {
      event.stopPropagation?.();
      event.preventDefault();
      // 弹窗里填完 Key 按回车即验证保存（老面板一直可以）；地址就在上一行，发往哪里看得见。
      if (dialog && event.target.matches('[data-cn-key]')) void connect();
    }
  }

  // ---------- 对外 ----------
  function mount(el) {
    if (host === el) return;
    if (host) { host.removeEventListener('click', onClick); host.removeEventListener('input', onInput); host.removeEventListener('keydown', onKey); }
    host = el || null;
    if (!host) return;
    host.addEventListener('click', onClick); host.addEventListener('input', onInput); host.addEventListener('keydown', onKey);
    host.hidden = !opened;
    if (opened) render();
  }
  function open({ focus, manual = false } = {}) {
    opened = true;
    if (focus === 'add') state.addOpen = true;
    if (manual) state.manual = true;
    if (host) host.hidden = false;
    render();
    if (manual) field(state.paste.url ? 'key' : 'url')?.focus();
    return refresh({ test: true });
  }
  // 关掉：收起视图，并摘掉等待 W3 登录结果的监听（不再在后台替用户领取）。
  function close() {
    opened = false;
    if (host) host.hidden = true;
    cancelVerification();
    resetAccount(state.paste);
    resetImport(); state.found = []; state.manual = false;
    state.paste = { ...emptyDraft(), ex: state.paste.ex };
    state.addOpen = false; state.removeArmed = ''; state.overviewMsg = '';
    // 弹窗每次打开都是新实例：关窗即释放语言监听，不随打开次数累积（启动中心常驻实例照旧只挂一次）。
    if (dialog && langWatch) { if (typeof langWatch === 'function') { try { langWatch(); } catch { /* ignore */ } } langWatch = null; }
    render();
    if (state.w3Wait || w3Off || manualRun) { state.w3Wait = false; w3Off?.(); manualRun?.dispose(); manualRun = null; }
  }
  // 启动中心在会话启动失败、确认是额度问题时调用，免费卡改为「额度已用尽」终态。
  function setQuotaOut(on = true) { state.quotaOut = !!on; render(); }
  // 启动时只读状态、不画界面：给左栏状态灯用。
  async function load() { await refresh(); return status(); }

  function focusAdd() { if (!opened || embed) return; state.addOpen = true; render(); field(state.paste.url ? 'key' : 'url')?.focus(); }

  return { mount, open, close, refresh: () => refresh(), focusAdd, status, load, setQuotaOut, claim, preview, connect, get isOpen() { return opened; }, _state: state };
}

module.exports = { createConnView, CLAIM_FAIL, QUOTA_TEXT, PHASES, phaseOf };
