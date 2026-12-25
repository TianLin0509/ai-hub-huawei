'use strict';
// 新人一道题的界面（2026-12-09 用户定）：第一次打开先问「你最想先用它做什么」，三张卡点一下就选定。
//   写代码、干活 / 办公：新装用户接着走「精简准备」——只查这条路要用的几项，全部通过 2 秒后自动进入；
//   老用户 / 想看全部功能：界面和原来一样，接着走原来的首启准备（renderer/first-run-prep.js）。
// 答案只存一次（主进程 onboarding:*，core/onboarding.js）。样式沿用首启准备页（styles/first-run-prep.css）。
// 精简准备里每一步都复用现成接口：CodeAgent 一键登录、一键领取免费模型、Claude Code 一键安装、可选功能开关；
// 点下去立刻有变化，进行中显示已用时间或下载进度，每一步都有终态，出错就地给「重试」，任何时候都能「先进入 Hub」。

const ROUTE_NAME = Object.freeze({ agent: '写代码、干活', office: '办公' });
const ROW_LABEL = Object.freeze({ check: '本机检查', codeagent: 'CodeAgent', login: '公司账号', key: '模型', tool: '运行组件', office: '办公功能', ppt: 'PPT 组件' });
const { CHOICES, preferredOrder, installedShells } = require('./launch-free-shell-hint');
// 第一次配 key 时三种会话一起切到 API 网关（与主页「先连上 AI」、账号页一致）。
const GATEWAY_KINDS = Object.freeze(['claude', 'codex', 'deepseek-acp']);
const OFFICE_FEATURES = Object.freeze(['assistant', 'attendance']);
const AUTO_ENTER_MS = 2000;

const ICONS = Object.freeze({
  agent: '<svg viewBox="0 0 24 24"><path d="M8 8l-5 4 5 4M16 8l5 4-5 4M14 4l-4 16"/></svg>',
  office: '<svg viewBox="0 0 24 24"><path d="M3 8h18v12H3zM8 8V5h8v3M3 13h18"/></svg>',
  full: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/></svg>',
});

// 把现有接口的返回值折成这道题要用的几件事。setup：community:setup；pool：codeagent-pool:list；gw：api-gateway:get。
//   own：默认网关 key 以外用户自己的来源（命名 API 源、工具自有 API；号池非个人号单算 pool），见 core/onboarding.js ownSources。
// tools：cli-tools:state（Hub 自管组件的安装记录），DSH 只在这里有记录。
// harness：定位中心缓存（harness:peek-all），本机全局装的 DSH 也认（审查 P1-1）。
function contextOf({ setup = null, pool = null, gw = null, tools = null, harness = null, isCompany = true, computeSteps = null, claim = false, sessions = 0 } = {}) {
  const providers = Array.isArray(setup && setup.providers) ? setup.providers : [];
  const has = id => providers.some(p => p && p.id === id && p.installed);
  const personal = pool && pool.ok !== false ? pool.personal || null : null;
  const gateway = gw && gw.gateway ? gw.gateway : null;
  const model = typeof computeSteps === 'function' ? computeSteps({ providers, personal, gateway, isCompany }).steps[1] : null;
  const own = require('../core/onboarding').ownSources({ gw, pool });
  const cli = has('codeagent');
  const installed = installedShells(setup, tools, harness);
  const codexSource = gw?.providers?.codex;
  return {
    known: !!setup, cli, login: !!personal && personal.state === 'ready', key: !!(gateway && gateway.keySet),
    // 号池的号要靠 CodeAgent 跑，没装 CodeAgent 不算；命名源、工具自有 API 靠 Claude Code / Codex 跑，由「运行组件」一项补齐。
    pool: cli ? own.pool : 0, own: own.sources > 0 || own.toolApi.length > 0,
    ...installed, codex: has('codex'),
    configuredCodex: (codexSource?.backend === 'api' && !codexSource.apiKeyNeedsInput && own.toolApi.includes('codex')) ||
      (!!gateway?.keySet && gateway.enabled !== false && codexSource?.backend === 'proxy' && codexSource.upstream === 'gateway'),
    ready: !!model && model.status === 'ok', via: (model && model.chosen && model.chosen.via) || '',
    claim: !!claim, sessions: Math.max(0, Number(sessions) || 0),
  };
}

// 走哪条线：CodeAgent 已能用（个人号登录了或号池有可用号）→ 账号线；已有 API key 或自己的 API 源 → key 线；
// 只装了 CodeAgent 还没登录 → 账号线（可改用免费模型）；什么都没有 → key 线（领免费模型）。题目卡和精简准备都按这一处（审查 P1-1）。
function lineOf(ctx) {
  const c = ctx || {};
  if (c.cli && (c.login || c.pool > 0)) return 'agent';
  if (c.key || c.own) return 'key';
  if (c.cli && !c.useFree) return 'agent';
  return 'key';
}
// 就绪判断和实际打开的组件用同一个顺序。办公需要 Claude Code，用户自己的 Codex API 仍走 Codex。
function preparedTool(route, c) {
  if (!c) return '';
  if (route === 'office') return c.claude ? 'claude' : '';
  if (c.configuredCodex && c.codex && (!c.key || (!c.dsh && !c.claude))) return 'codex';
  return preferredOrder().find(id => c[id]) || '';
}
const toolReady = (route, c) => !!preparedTool(route, c);

// 三张卡底部那一行：这台电脑现在能不能直接开始。返回 [圆点状态, 文字]。
function tileState(route, ctx) {
  const c = ctx || {};
  if (route === 'full') return c.sessions > 0 ? ['ok', `检测到你用过：本机有 ${c.sessions} 个会话`] : ['off', '所有入口一次摊开，适合想自己逛的人'];
  if (needsRecheck(route, c)) return ['warn', '本机检查没完成，点进来可以重新检查'];
  if (!c.known) return ['run', '正在看这台电脑上有什么…'];
  if (lineOf(c) === 'agent') {
    if (c.login || c.pool > 0) return ['ok', route === 'agent' ? '检测到 CodeAgent，可直接开始' : '用你的 CodeAgent 账号，可直接开始'];
    return ['warn', '检测到 CodeAgent，登录一次就能用'];
  }
  if (c.key || c.own) {
    const what = c.key ? '你的 API key' : '你自己的 API 源';
    return toolReady(route, c) ? ['ok', `检测到${what}，可直接开始`] : ['ok', `检测到${what}，进去前自动装好运行组件`];
  }
  if (c.claim) return ['go', route === 'agent' ? '用 w3 一键领免费模型，不用配置' : '自动领免费模型，不用配置'];
  return ['warn', '进去后按提示连上 AI'];
}

// 精简准备要查的几项：账号线查 CodeAgent 和账号；key 线查模型（已有就直接过，没有就领免费模型）和运行组件。办公再加两项。
function routePlan(route, ctx) {
  const model = lineOf(ctx) === 'agent' ? ['codeagent', 'login'] : ['key', 'tool'];
  return route === 'office' ? [...model, 'office', 'ppt'] : model;
}
function needsRecheck(route, c) {
  return !!c.checkFailed || (c.shellUnknown && lineOf(c) === 'key' && !toolReady(route, c));
}
// 进度里算几项：PPT 组件只是告诉一声「第一次做 PPT 时再准备」，不算一项（审查 P2-5）。
const countedOf = plan => plan.filter(id => id !== 'ppt');

const mb = bytes => Math.max(0, Math.round((Number(bytes) || 0) / 1048576));
// 运行组件安装进度（cli-tools:state 推来的 tools.claude）→ 一行人话；主页「w3 一键免费领取」也用这一处（审查 P2-4）。
function toolLine(t, name = 'Claude Code') {
  if (!t) return '';
  if (t.phase === 'checking') return `正在查找 ${name} 的最新版本…`;
  if (t.phase === 'downloading') return t.total ? `正在下载 ${name}：已下 ${mb(t.received)}/${mb(t.total)} MB${t.etaSec ? ` · 剩约 ${Math.max(1, Math.round(t.etaSec))} 秒` : ''}` : `正在下载 ${name}…`;
  if (t.phase === 'verifying') return '正在校验安装包…';
  if (t.phase === 'installing') return `正在安装 ${name}…`;
  if (t.phase === 'probing') return `正在确认 ${name} 能启动…`;
  if (t.phase === 'npm-fallback') return `正在改用备用方式安装 ${name}…`;
  return '';
}

// 领免费模型失败时，除了「重试」还给什么：提示里说到的按钮都要有（main/ascend-free-key.js 的 code，审查 P2-1）。
function claimFixes(code, w3 = null) {
  if (code === 'needs_login' || code === 'w3_paused') {
    // 新手兜底链 v2 §4/§5：一键「登录 w3 并继续领取」，登上后主进程自动接着领；Edge 兼容层停驻时先给一键修复；取消过的给「换一种方式」。
    const fixes = [];
    if (w3 && w3.reason === 'edge-compat' && w3.compatWhere !== 'hklm') fixes.push({ label: '一键取消 Edge 兼容设置', act: 'w3-fix-compat', busyLabel: '正在修复…' });
    const next = w3 && w3.chain && !w3.chain.active ? w3.chain.nextStep : null;
    if (next && w3.reason !== 'edge-compat') fixes.push({ label: '换一种方式登录', act: 'w3-claim-next', step: next });
    fixes.push({ label: '登录 w3 并继续领取', act: 'w3-claim', alt: fixes.length > 0 });
    // 「手动登录」（复审 Codex P1-3）：在默认浏览器 / Edge 窗口里自己登，登好后自动重领；不置灰、可反复点。
    fixes.push({ label: '手动登录', act: 'w3-manual', alt: true });
    // ⑤ 都走不通：一键反馈 + 网页手动领 key 的替代路（v2 §1，复审 P2-4）。
    if (w3 && (['chain-exhausted', 'newbie-timeout'].includes(w3.reason) || ['no-edge', 'pipe-unsupported'].includes(w3.reason))) {
      fixes.push({ label: '打开网站', act: 'site', alt: true });
      fixes.push({ label: '一键反馈', act: 'w3-feedback', alt: true });
    }
    return fixes;
  }
  if (['no_sso', 'create_failed', 'key_failed', 'no_edge', 'failed'].includes(code)) return [{ label: '打开网站', act: 'site' }];
  return [];
}

// 兜底链运行中那一行的文案与按钮（主进程推 w3-login:state，chain 见 main/w3-login-center.js）。
const CHAIN_STEP_TEXT = { xgate: '正在免密登录…', browser: '请在日常浏览器里完成 w3 登录，登好会自动回来', edge: '请在弹出的 w3 登录小窗里登录', builtin: '请在 HUB-H 登录窗口里登录' };
const ADVANCE_AFTER_MS = 20000;
function chainLine(s, nowMs = Date.now()) {
  const c = s && s.chain;
  if (!c || !c.active || !Array.isArray(c.steps) || !c.steps.length) return s && s.state === 'ok' ? '已登录 w3，正在领取免费模型…' : '正在准备 w3 登录…';
  if (['waiting-close', 'waiting-profile'].includes(s.reason)) return require('../core/w3-login/state').reasonText(s.reason, s);
  // 浏览器已经登好、正在写进 HUB-H 登录资料：说清楚在确认，不再叫用户去浏览器（复审 P1-2）。
  const text = c.step === 'browser' && s.reason === 'browser-importing' ? '浏览器已登录，正在确认…'
    : c.step === 'browser' && s.reason === 'browser-still-waiting' ? '还在等你在浏览器里登录，登好会自动回来' : CHAIN_STEP_TEXT[c.step] || '正在登录 w3';
  const line = c.steps.length > 1 ? `第 ${Math.min(c.index + 1, c.steps.length)}/${c.steps.length} 步 · ${text}` : text;
  // 新手链有总期限（3 分钟，main/w3-login-center.js）：写清最多还要等多久，不让人干等。
  return c.deadlineAt ? `${line} · 最多再等 ${Math.max(0, Math.ceil((c.deadlineAt - nowMs) / 1000))} 秒` : line;
}
function chainFixes(s, nowMs = Date.now()) {
  const c = s && s.chain;
  const fixes = [];
  // 浏览器步到了软上限、用户可能还在输密码：给「继续等」（再延 2 分钟、不再自动切小窗）。
  if (c && c.active && c.step === 'browser' && c.deadlineAt && c.extendsLeft > 0 && s.reason === 'browser-still-waiting') fixes.push({ label: '继续等', act: 'w3-extend', busyLabel: '正在延长…' });
  if (c && c.active && c.step === 'browser' && c.nextStep && Array.isArray(c.steps) && c.index < c.steps.length - 1 && !['browser-importing', 'waiting-close', 'waiting-profile'].includes(s.reason) && nowMs - (c.stepStartedAt || nowMs) >= ADVANCE_AFTER_MS) fixes.push({ label: '改用 HUB-H 登录小窗', act: 'w3-advance', busyLabel: '正在切换…' });
  if (c && c.active) fixes.push({ label: '取消', act: 'w3-cancel', alt: true, busyLabel: '正在取消…' });
  return fixes;
}

// 精简准备的结论：全部通过（ok / off）才自动进入；否则写还剩几项。
function prepSummary(rows) {
  const list = [...rows.values()];
  const running = list.filter(r => r.status === 'run' || r.status === 'wait').length;
  const pending = list.filter(r => ['act', 'bad', 'warn'].includes(r.status)).length;
  if (running) return { done: false, all: false, pending };
  return { done: true, all: pending === 0, pending };
}

const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

// 打开后由 renderer/first-run-prep.js 调用：要出题就出题，返回 { handled }——handled 为真表示精简准备已经接手，原来的首启准备不用再跑。
// 选过干活 / 办公、精简准备没跑完就关了窗的（resume），不再出题，直接接着做这条路线的精简准备（审查 P2-2）。
async function begin({ ipcRenderer, document: doc = typeof document !== 'undefined' ? document : null, window: win = doc && doc.defaultView,
  distribution = require('../core/distribution'), computeSteps = require('../core/first-steps').computeSteps } = {}) {
  if (!doc || !ipcRenderer) return { handled: false };
  let sessionsCount = 0;
  try { const live = await ipcRenderer.invoke('get-sessions'); sessionsCount = Array.isArray(live) ? live.length : 0; } catch { sessionsCount = 0; }
  let ob;
  try { ob = await ipcRenderer.invoke('onboarding:state', { sessionsCount }); } catch { return { handled: false }; }
  const resume = ob && !ob.show && ['agent', 'office'].includes(ob.resume) ? ob.resume : '';
  if (!ob || (!ob.show && !resume)) {
    // 决策 2-A：上次选了「老用户 / 完整界面」但后台检查未落盘前关闭窗口，重开仍走后台静默检查，不弹 21 行全屏页。
    return { handled: false, silentPrep: !!(ob && ob.answered && ob.choice === 'full' && ob.prepMode === 'full') };
  }
  const isCompany = distribution.target === 'company';
  let claim = false;
  try { claim = require('./api-gateway-claim').claimAvailable(); } catch { claim = false; }

  const ui = createUi({ doc, win, ipcRenderer, isCompany, computeSteps, claim, sessions: ob.sessions || 0, prepMode: ob.prepMode });
  return resume ? ui.resume(resume) : ui.run();
}

// 精简准备结束后启动中心默认用哪种会话：key 线（领了免费模型或已有 key）且模型这一项通过 → 免费线推荐外壳（见下）；其余不干预。
const LAST_KIND_KEY = 'hub:lastSessionKind'; // 与 renderer/codeagent-preference.js 同一个键
// 免费线默认外壳（2026-12-10 定：免费模型不用 CodeAgent，会报错；2026-12-11 产品口径：DSH 补齐前先推荐 Claude Code，
// 偏好只在 renderer/launch-free-shell-hint.js 的 FREE_LINE_PREFERRED 一处改）：推荐的那个装好了 → 用它；否则另一个装好了 → 用另一个；
// Claude Code 要真装好才算（装失败后跳过、没下完关窗、只装了 Codex 都不算，审查 P1-1）；永远不选 CodeAgent。
function launchKindAfterPrep(plan, rows, ctx) {
  if (!Array.isArray(plan) || !plan.includes('key')) return '';
  const st = id => (rows && rows.get && rows.get(id) && rows.get(id).status) || '';
  if (st('key') !== 'ok') return '';
  const hit = st('tool') === 'ok' ? preparedTool(plan.includes('office') ? 'office' : 'agent', ctx)
    : ctx?.dsh ? 'dsh' : '';
  if (hit === 'codex') return 'codex';
  // 两个都没装好：落到推荐的那个，启动中心就地给它的一键安装（renderer/launch-free-shell-hint.js），不落到 CodeAgent。
  return CHOICES[hit || preferredOrder()[0]].kind;
}
// 记默认类型：hub:lastSessionKind 也是启动中心权限的「老用户」信号（renderer/launch-last-permission.js），
// 写之前先做一次权限迁移，全新用户仍按新用户（最保守的权限、要确认风险），不被误判成老用户（审查 P1-2）。已选过类型的不覆盖。
function rememberLaunchKind(ls, kind) {
  if (!ls || !kind || ls.getItem(LAST_KIND_KEY)) return;
  try { require('./launch-last-permission').migrate(ls); } catch { return; }
  ls.setItem(LAST_KIND_KEY, kind);
}

// 精简准备里可以和前面几项同时开始的项：运行组件只依赖网络，和领免费模型、登录互不等待。
function parallelRows(plan) { return plan.includes('tool') && plan.indexOf('tool') > 0 ? ['tool'] : []; }

function createUi({ doc, win, ipcRenderer, isCompany, computeSteps, claim, sessions, prepMode }) {
  const timed = (p, ms) => {
    let timer;
    return Promise.race([Promise.resolve(p).catch(() => null), new Promise(resolve => { timer = setTimeout(() => resolve(null), ms); })])
      .finally(() => clearTimeout(timer));
  };
  let detecting = null;
  let ctx = contextOf({ claim, sessions });
  let root = null, finish = null, picked = null, closed = false, ticker = null, enterTimer = null, listening = false;
  // 第几轮精简准备：「换个选择」、关闭都会换一轮；上一轮还在后台跑完的领取、安装只把结果留在主进程，不再改这一轮的界面（审查 P2-2）。
  let gen = 0;
  const rows = new Map();
  const waiters = new Map();
  let plan = [], route = '';

  function injectStyle() {
    for (const [id, href] of [['first-run-style', 'styles/first-run-prep.css'], ['onboarding-style', 'styles/onboarding.css']]) {
      if (doc.getElementById(id)) continue;
      const link = doc.createElement('link'); link.id = id; link.rel = 'stylesheet'; link.href = href; doc.head.append(link);
    }
  }
  function ensureRoot() {
    injectStyle();
    if (root) return;
    root = doc.createElement('div'); root.id = 'onboarding'; root.className = 'fr-mask ob-mask';
    root.addEventListener('click', onClick);
    doc.body.append(root);
  }
  // 欢迎页还在检查就选了一条路线时，复用同一次检查，避免迟到的结果覆盖新状态。
  function detect() {
    if (!detecting) detecting = scan().finally(() => {
      detecting = null;
      if (root && !route && !closed) drawQuestion();
    });
    return detecting;
  }
  async function scan() {
    const [setup, pool, gw, tools, harness] = await Promise.all([
      timed(ipcRenderer.invoke('community:setup'), 8000),
      timed(ipcRenderer.invoke('codeagent-pool:list'), 8000),
      isCompany ? timed(ipcRenderer.invoke('api-gateway:get'), 5000) : null,
      timed(ipcRenderer.invoke('cli-tools:state'), 5000),
      timed(ipcRenderer.invoke('harness:peek-all'), 3000),
    ]);
    ctx = { ...contextOf({ setup, pool, gw, tools, harness, isCompany, computeSteps, claim, sessions }), useFree: ctx.useFree };
    // 没读到和确定没有分开处理。已经能用账号时，不让无关的组件检查挡住它。
    const missing = result => !result || result.ok === false;
    const agentReady = ctx.cli && (ctx.login || ctx.pool > 0);
    ctx.checkFailed = !agentReady && (missing(setup) || !Array.isArray(setup.providers)
      || (ctx.cli && missing(pool)) || (isCompany && (missing(gw) || !gw.gateway)));
    ctx.shellUnknown = missing(tools);
    // 冷启动时定位中心的缓存还没填好。选定路线后只补查真正缺的组件。
    ctx.unchecked = ['claude', 'dsh'].filter(id => !ctx[id] && !harness?.[id]?.verdict);
    return ctx;
  }

  function pendingShells() {
    if (lineOf(ctx) !== 'key' || toolReady(route, ctx)) return [];
    return (ctx.unchecked || []).filter(id => id !== 'dsh' || route !== 'office');
  }

  // ---------- 那一道题 ----------
  function tileHtml(choice, title, desc, examples) {
    const [dot, text] = picked === choice ? ['run', '好的，正在准备…'] : tileState(choice, ctx);
    const rec = choice === 'full' && ctx.sessions > 0;
    const cls = ['ob-tile', choice === 'full' ? 'ob-old' : '', rec ? 'ob-rec' : '', picked === choice ? 'ob-picked' : '', picked && picked !== choice ? 'ob-dim' : ''].filter(Boolean).join(' ');
    return `<button type="button" class="${cls}" data-ob-pick="${choice}"${picked ? ' disabled' : ''}>`
      + (rec ? '<em class="ob-tag">推荐</em>' : '')
      + `<span class="ob-ic" aria-hidden="true">${ICONS[choice]}</span><strong>${esc(title)}</strong><span class="ob-desc">${esc(desc)}</span>`
      + `<span class="ob-ex">${examples.map(x => `<i>${esc(x)}</i>`).join('')}</span>`
      // 「领免费模型」用品牌蓝点：不叠 ok 类，免得被首启准备页的绿色 .fr-dot.ok 盖掉（审查 P2-5）。
      + `<span class="ob-st"><span class="fr-dot ${dot === 'go' ? 'ob-go' : dot}"></span><span>${esc(text)}</span></span></button>`;
  }
  function drawQuestion() {
    ensureRoot();
    root.innerHTML = '<div class="ob-card" role="dialog" aria-label="你最想先用它做什么？">'
      + '<div class="ob-hd"><img class="ob-pet" src="assets/hub-pet/01-cat/happy.webp" alt="" aria-hidden="true">'
      + '<div><div class="ob-kicker">欢迎使用 AI HUB-Huawei</div><h2>你最想先用它做什么？</h2>'
      + '<p>只问这一次。按你的选择准备首页，以后升级不会再问；选错了随时一键切换。</p></div></div>'
      + '<div class="ob-tiles">'
      + tileHtml('agent', '让 AI 帮我写代码、干活', '首页只留一个「新建会话」：交给 AI 一件事，它在后台干', ['改代码', '查问题单', '跑脚本', '整理文件'])
      + tileHtml('office', '让 AI 帮我办公', '首页是四个常用办公功能，不用懂 AI', ['做 PPT', '会议纪要', '助理', '考勤'])
      + tileHtml('full', '我是老用户 / 想看全部功能', '保持原来的完整界面，什么都不变，也不弹任何引导', ['会话', '群聊', '助理', 'PPT', '全部入口'])
      + '</div><div class="ob-ft"><span>点一下就选定</span><span>老用户选第三张，界面和原来完全一样</span></div></div>';
  }

  async function pick(choice) {
    if (picked || !['agent', 'office', 'full'].includes(choice)) return;
    picked = choice; drawQuestion();
    let saved = null;
    try { saved = await ipcRenderer.invoke('onboarding:answer', { choice }); } catch (error) { saved = { ok: false, error: error.message }; }
    if (!saved || !saved.ok) {
      // 记录写不进去也不挡人：这次照样按所选进入，下次打开会再问一次。
      console.warn('[onboarding] 答案没存下：' + ((saved && saved.error) || '未知原因'));
    }
    // 决策 2-A（2026-12-21）：选第 3 张「我是老用户 / 想看全部功能」后取消 21 行全屏准备页，交由后台静默检查。
    if (choice === 'full') return done({ handled: false, silentPrep: true });
    // 老用户（已经做过首启准备）：首页样式换好就直接进入；办公顺手打开助理和考勤。
    if (prepMode !== 'full') {
      if (choice === 'office') await enableOffice();
      return done({ handled: false });
    }
    return startPrep(choice);
  }

  // ---------- 精简准备 ----------
  function drawPrep() {
    ensureRoot();
    root.innerHTML = '<div class="fr-card ob-prep" role="dialog" aria-label="准备">'
      + `<h3>正在为「${esc(ROUTE_NAME[route])}」做准备</h3>`
      + `<div class="fr-hint">只查这条路要用的 ${countedOf(plan).length} 项，其余功能用到时再准备</div>`
      + '<div class="fr-bar"><i></i></div><div class="fr-list ob-list">'
      + plan.map(id => `<div class="fr-row" data-ob-row="${id}"><span class="fr-dot wait"></span><span class="fr-n">${esc(ROW_LABEL[id])}</span><span class="fr-d">等待中</span><span class="ob-r"></span></div>`).join('')
      + '</div><div class="fr-foot"><span class="fr-sum"></span><button type="button" class="fr-go" data-ob="back">换个选择</button><button type="button" class="fr-go pri" data-ob="enter">先进入 Hub</button></div></div>';
    for (const id of plan) if (rows.has(id)) paintRow(id);
    paintSummary();
  }
  function paintRow(id) {
    const row = rows.get(id);
    const line = root && root.querySelector(`[data-ob-row="${id}"]`);
    if (!row || !line) return;
    const dot = { act: 'warn', run: 'run', wait: 'wait', ok: 'ok', off: 'off', bad: 'bad', warn: 'warn' }[row.status] || 'wait';
    line.querySelector('.fr-dot').className = `fr-dot ${dot}`;
    const cell = line.querySelector('.fr-d');
    cell.textContent = row.detail || '';
    for (const fix of row.fixes || []) {
      const b = doc.createElement('button'); b.type = 'button'; b.className = 'fr-fix' + (fix.alt ? ' alt' : '');
      b.textContent = row.busyAct === fix.act ? fix.busyLabel || '处理中…' : fix.label;
      b.dataset.obFix = fix.act; b.dataset.obFor = id;
      if (row.busyAct) b.disabled = true;
      cell.append(' ', b);
    }
    const right = line.querySelector('.ob-r');
    right.textContent = row.status === 'run' && row.start ? `已用 ${Math.floor((Date.now() - row.start) / 1000)} 秒` : '';
  }
  function paintSummary() {
    if (!root) return;
    const bar = root.querySelector('.fr-bar i');
    const counted = countedOf(plan);
    const total = counted.length || 1;
    const finished = counted.filter(id => ['ok', 'off'].includes(rows.get(id)?.status)).length;
    if (bar) bar.style.width = Math.round(finished / total * 100) + '%';
    const sum = root.querySelector('.fr-sum');
    const enter = root.querySelector('[data-ob="enter"]');
    if (!sum || !enter) return;
    const s = prepSummary(new Map(plan.map(id => [id, rows.get(id) || { status: 'wait' }])));
    if (plan[0] === 'check') {
      sum.className = 'fr-sum';
      sum.textContent = s.done ? '可以重新检查，也可以先进入 Hub' : '正在检查本机环境…';
      return;
    }
    if (!s.done) { sum.className = 'fr-sum'; sum.textContent = `正在准备第 ${Math.min(finished + 1, total)}/${total} 项，准备好会自动进入`; enter.textContent = '先进入 Hub'; return; }
    if (s.all) { sum.className = 'fr-sum ob-ok'; sum.textContent = '全部就绪，2 秒后自动进入'; enter.textContent = '立即进入'; enter.classList.add('pri'); return; }
    sum.className = 'fr-sum'; sum.textContent = `还有 ${s.pending} 项没准备好，可以先进入，首页会提示怎么接上`; enter.textContent = '进入 Hub';
  }
  function setRow(id, patch) {
    const row = { ...(rows.get(id) || { id, status: 'wait' }), ...patch, id };
    if (patch.status === 'run' && !patch.start && rows.get(id)?.status !== 'run') row.start = Date.now();
    if (patch.status && patch.status !== 'run') row.start = 0;
    if (!('busyAct' in patch) && patch.status) row.busyAct = '';
    rows.set(id, row); paintRow(id); paintSummary();
  }
  const settle = (id, value) => { const w = waiters.get(id); if (w) { waiters.delete(id); w(value); } };
  const waitFor = id => new Promise(resolve => waiters.set(id, resolve));

  async function enableOffice() {
    const failed = [];
    for (const id of OFFICE_FEATURES) {
      try { const r = await ipcRenderer.invoke('optional-features:set', { id, on: true }); if (!r || r.ok === false) failed.push((r && r.error) || id); }
      catch (error) { failed.push(error.message); }
    }
    return failed;
  }

  // 每一项：通过就返回；需要用户动手（登录、失败重试）就等他点，或点「先跳过」。
  // g 是开始这一项时的轮次：轮次变了（换了选择、关了窗）就不再改界面，返回 'abort'。
  async function runRow(id, g) {
    const live = () => g === gen && !closed;
    const put = (rowId, patch) => { if (live()) setRow(rowId, patch); };
    if (id === 'codeagent') return put(id, { status: 'ok', detail: '已安装' });
    if (id === 'ppt') return put(id, { status: 'off', detail: '第一次做 PPT 时再准备' });
    if (id === 'login') {
      if (ctx.login) return put(id, { status: 'ok', detail: '已登录，用你的 CodeAgent 账号' });
      if (ctx.pool > 0) return put(id, { status: 'ok', detail: `号池里有 ${ctx.pool} 个能用的账号` });
      put(id, { status: 'act', detail: '还没登录：点「一键登录」，在弹出的窗口登录完会自动打勾。',
        fixes: [{ label: '一键登录', act: 'login', busyLabel: '正在打开登录窗口…' }, ...(ctx.claim ? [{ label: '改用免费模型', act: 'use-free', alt: true }] : []), { label: '先跳过', act: 'skip', alt: true }] });
      return waitFor(id);
    }
    if (id === 'key') {
      if (ctx.key) return put(id, { status: 'ok', detail: '已配好 API key，直接用' });
      if (ctx.own) return put(id, { status: 'ok', detail: '已有你自己配的 API，直接用' });
      if (!ctx.claim) {
        put(id, { status: 'bad', detail: '还没有能用的模型：粘贴部门发的 API key 就能用。', fixes: [{ label: '去粘贴 key', act: 'accounts' }, { label: '先跳过', act: 'skip', alt: true }] });
        return waitFor(id);
      }
      put(id, { status: 'run', detail: '正在借本机 w3 登录领取免费模型…' });
      const claimUi = require('./api-gateway-claim');
      const result = await claimUi.runClaim({ ipcRenderer, useFor: GATEWAY_KINDS.slice(), onTick: p => { if (live() && rows.get(id)?.status === 'run') setRow(id, { status: 'run', detail: p && p.text ? p.text : '正在领取…' }); } });
      // 先记下结果再看轮次：中途点了「换个选择」时，领到的 key 也算数，重选后不再领一遍（审查 P2-1）。
      if (result && result.ok) ctx.key = true;
      if (!live()) return 'abort';
      if (result && result.ok) {
        const view = claimUi.savedView(result);
        return put(id, { status: 'ok', detail: `已领到免费模型${view.models.length ? ` · ${view.models.length} 款` : ''}${view.model ? ` · 默认 ${view.model}` : ''}` });
      }
      claimFailed(id, result);
      return waitFor(id);
    }
    if (id === 'tool') {
      const tool = preparedTool(route, ctx);
      if (tool) return put(id, { status: 'ok', detail: `已装好 ${tool === 'codex' ? 'Codex' : CHOICES[tool].name}` });
      put(id, { status: 'run', detail: route === 'office' && ctx.codex ? '办公功能要用 Claude Code，正在准备…' : '正在准备 Claude Code（用 API key 和免费模型都靠它）…' });
      const state = await timed(ipcRenderer.invoke('cli-tools:state'), 5000);
      if (!live()) return 'abort';
      if (!state || state.ok === false) {
        put(id, { status: 'bad', detail: '没查到运行组件状态，还没有开始安装。', fixes: [{ label: '重新检查', act: 'retry' }, { label: '先跳过', act: 'skip', alt: true }] });
        return waitFor(id);
      }
      if (state.installed?.claude) {
        ctx.claude = true;
        return put(id, { status: 'ok', detail: '已装好 Claude Code' });
      }
      if (!state.available) {
        put(id, { status: 'bad', detail: '这台电脑暂时不能一键安装 Claude Code，可以在「Token › 部门 API › 连接与安装」里手动装。', fixes: [{ label: '去安装', act: 'accounts' }, { label: '先跳过', act: 'skip', alt: true }] });
        return waitFor(id);
      }
      const onState = (_event, s) => {
        const text = toolLine(s && s.tools && s.tools.claude);
        if (text && live() && rows.get(id)?.status === 'run') setRow(id, { status: 'run', detail: text });
      };
      ipcRenderer.on('cli-tools:state', onState);
      let result;
      try { result = await ipcRenderer.invoke('cli-tools:install', { id: 'claude' }); } catch (error) { result = { ok: false, error: error.message }; }
      finally { ipcRenderer.removeListener('cli-tools:state', onState); }
      if (result && result.ok) ctx.claude = true;
      if (!live()) return 'abort';
      if (result && result.ok) { return put(id, { status: 'ok', detail: '已装好 Claude Code' }); }
      put(id, { status: 'bad', detail: `Claude Code 没装上：${(result && result.error) || '未知原因'}`, fixes: [{ label: '重试', act: 'retry' }, { label: '先跳过', act: 'skip', alt: true }] });
      return waitFor(id);
    }
    if (id === 'office') {
      put(id, { status: 'run', detail: '正在打开助理、考勤…' });
      const failed = await enableOffice();
      return put(id, failed.length ? { status: 'warn', detail: `有 ${failed.length} 项没打开：${failed[0]}。可以在它的页面上再点「开启」。` }
        : { status: 'ok', detail: '助理、考勤已打开；会议、PPT 随时可用' });
    }
    return put(id, { status: 'off', detail: '' });
  }

  async function startPrep(choice) {
    const g = ++gen;
    route = choice;
    rows.clear();
    picked = null;
    clearInterval(ticker); clearTimeout(enterTimer);
    ticker = setInterval(() => { for (const id of plan) if (rows.get(id)?.status === 'run') paintRow(id); }, 1000);
    if (!ctx.known || needsRecheck(route, ctx) || pendingShells().length) {
      plan = ['check']; drawPrep();
      if (!ctx.known && !ctx.checkFailed) {
        setRow('check', { status: 'run', detail: '正在检查已安装的工具和模型连接…' });
        await detect();
      }
      if (g !== gen || closed) return;
      const pending = pendingShells();
      if (!ctx.checkFailed && pending.length) {
        setRow('check', { status: 'run', detail: '正在确认本机已有的运行组件，通常需要几秒…' });
        const checked = await Promise.all(pending.map(id => timed(ipcRenderer.invoke('harness:locate', { id }), 24000)));
        if (g !== gen || closed) return;
        const peek = Object.fromEntries(pending.map((id, i) => [id, checked[i]]));
        const found = installedShells(null, null, peek);
        for (const id of pending) if (found[id]) ctx[id] = true;
        ctx.unchecked = ctx.unchecked.filter(id => !peek[id]?.verdict);
        if (pendingShells().length) ctx.shellUnknown = true;
      }
      if (needsRecheck(route, ctx)) {
        clearInterval(ticker); ticker = null;
        root.querySelector('h3').textContent = '本机检查没有完成';
        root.querySelector('.fr-hint').textContent = '已保留这台电脑上的设置。如果先进入，下次打开会继续准备。';
        setRow('check', { status: 'bad', detail: '暂时没查清本机工具或模型配置，未自动领取或安装。', fixes: [{ label: '重新检查', act: 'recheck' }] });
        return;
      }
      rows.delete('check');
    }
    plan = routePlan(route, ctx); drawPrep();
    // 领免费模型和装运行组件互不依赖：两项都要做时组件（约 160 MB 下载）同时开始，新人不用先等领完再等下载。
    // 它出错时点「重试」立刻重装，不等前面那项。
    const runOwn = async id => { let outcome; do outcome = await runRow(id, g); while (outcome === 'retry' && g === gen && !closed); return outcome; };
    const early = new Map(parallelRows(plan).filter(id => !['ok', 'off'].includes(rows.get(id)?.status)).map(id => [id, runOwn(id)]));
    for (let i = 0; i < plan.length; i++) {
      const id = plan[i];
      if (early.has(id)) { await early.get(id); early.delete(id); if (g !== gen || closed) return; continue; }
      if (['ok', 'off'].includes(rows.get(id)?.status)) continue;
      const outcome = await runRow(id, g);
      if (g !== gen || closed) return;
      if (outcome === 'switch') {
        if (needsRecheck(route, ctx) || pendingShells().length) return startPrep(route);
        plan = routePlan(route, ctx); drawPrep(); i = -1;
        // 账号线点「改用免费模型」切到 key 线：运行组件照样和领取同时开始（审查 P2-1）。
        for (const pid of parallelRows(plan)) if (!early.has(pid) && !['ok', 'off', 'run'].includes(rows.get(pid)?.status)) early.set(pid, runOwn(pid));
        continue;
      }
      if (outcome === 'retry') { i -= 1; continue; }
    }
    clearInterval(ticker); ticker = null;
    paintSummary();
    if (prepSummary(new Map(plan.map(id => [id, rows.get(id) || { status: 'wait' }]))).all) enterTimer = setTimeout(() => close(), AUTO_ENTER_MS);
  }

  const manualRuns = new Map(); // 行 id → 「手动登录」那一次等待（再点换成新的一次）
  async function onFix(act, id, button) {
    const row = rows.get(id);
    if (!row) return;
    if (act === 'recheck' && id === 'check') {
      ctx = { ...contextOf({ claim, sessions }), useFree: ctx.useFree };
      return startPrep(route);
    }
    if (act === 'skip') { setRow(id, { status: 'warn', detail: '已跳过，以后用到时再准备', fixes: [] }); return settle(id, 'skip'); }
    if (act === 'retry') { setRow(id, { status: 'wait', detail: '准备重试…', fixes: [] }); return settle(id, 'retry'); }
    if (act === 'use-free') { ctx.useFree = true; setRow(id, { status: 'off', detail: '改用免费模型', fixes: [] }); return settle(id, 'switch'); }
    if (act === 'site') { try { require('./api-gateway-claim').openSite(); } catch { /* 打不开就算了 */ } return; }
    if (act === 'accounts') {
      try {
        if (!doc.createElement) throw new Error('no-dom');
        require('./conn-dialog').openConnDialog({
          document: doc, ipcRenderer, focus: 'add', manual: true, useFor: GATEWAY_KINDS.slice(),
          onSaved: () => {
            if (closed) return;
            ctx.key = true;
            setRow(id, { status: 'ok', detail: '已配好 API key，直接用', fixes: [] });
            settle(id, 'ok');
          },
        });
        return;
      } catch { /* 无弹窗环境退回原入口 */ }
      close();
      if (win && typeof win.__hubAccountsOpenSetup === 'function') win.__hubAccountsOpenSetup();
      else doc.getElementById('btn-rail-accounts')?.click();
      return;
    }
    // 「手动登录」：进度写在这一行（真正打开前只说「正在打开登录页…」），登好后自动重领；失败就地说原因，按钮一直可点。
    if (act === 'w3-manual') {
      manualRuns.get(id)?.dispose();
      const run = require('./w3-manual-login').manualLogin({ ipcRenderer, onStage: text => { if (!closed && rows.get(id)?.status === 'bad') setRow(id, { detail: text }); }, onDone: (_s, info) => {
        if (manualRuns.get(id) === run) manualRuns.delete(id);
        if (closed || rows.get(id)?.status !== 'bad') return;
        if (info.ok) { void onFix('retry', id); return; }
        setRow(id, { detail: `w3 没有登录上：${info.text}` });
      } });
      manualRuns.set(id, run);
      return;
    }
    if (act === 'w3-claim' || act === 'w3-claim-next') {
      const fix = (row.fixes || []).find(f => f.act === act);
      return claimViaLogin(id, act === 'w3-claim-next' && fix ? fix.step || '' : '');
    }
    if (act === 'w3-cancel') {
      // 点下立刻变「正在取消…」：关登录小窗要等 Edge 退出（实测约 6 秒），期间不让按钮看起来没反应。
      setRow(id, { cancelling: true, busyAct: 'w3-cancel' });
      try { await ipcRenderer.invoke('w3-login:cancel'); } catch { /* 主进程会推终态 */ }
      return;
    }
    if (act === 'w3-extend') {
      // 点下立刻变「正在延长…」；主进程推回新期限后倒计时跳长，按钮随次数用完收起（复审 r1 P1-1）。
      setRow(id, { busyAct: 'w3-extend' });
      try { await ipcRenderer.invoke('w3-login:extend'); } catch { /* 延不了就按原期限 */ }
      if (!closed && rows.get(id)?.busyAct === 'w3-extend') setRow(id, { busyAct: '' });
      return;
    }
    if (act === 'w3-advance') {
      // 切步要等浏览器步收尾：按钮保持「正在切换…」直到进入下一步（复审 P2-4：不被每秒刷新重置）。
      setRow(id, { advancing: true, busyAct: 'w3-advance' });
      try { await ipcRenderer.invoke('w3-login:advance'); } catch { /* 切不了就保持原步 */ }
      return;
    }
    if (act === 'w3-feedback') {
      const fb = win && win.__hubFeedback && win.__hubFeedback.open;
      if (typeof fb === 'function') { try { void fb({ view: 'onboarding', description: `首次准备领免费模型时 w3 登录没成功：${row.detail || ''}\n（可以在这里补一句你看到的现象）` }); } catch { /* 反馈打不开不影响准备 */ } }
      return;
    }
    if (act === 'w3-fix-compat') {
      setRow(id, { busyAct: 'w3-fix-compat' });
      let r;
      try { r = await ipcRenderer.invoke('w3-login:fix-edge-compat'); } catch (error) { r = { ok: false, error: error.message }; }
      if (closed) return;
      // 修好后主进程已自动拉起登录：接着等它登上并领取（同一个登录任务，不重复开）。
      if (r && r.ok && !r.noSetting) return claimViaLogin(id, 'edge');
      setRow(id, { busyAct: '', detail: r && r.needsAdmin ? 'Edge 的兼容设置在整台电脑上，要管理员去掉：右键 Edge 图标 › 属性 › 兼容性，取消「以管理员身份运行」后点「登录 w3 并继续领取」。' : `没修好：${(r && r.error) || '未知原因'}` });
      return;
    }
    if (act === 'login') {
      setRow(id, { busyAct: 'login' });
      const requestRow = rows.get(id);
      let r;
      try { r = await ipcRenderer.invoke('codeagent-pool:personal-login'); } catch (error) { r = { ok: false, error: error.message }; }
      if (closed || rows.get(id) !== requestRow) return;
      setRow(id, { busyAct: '', detail: r && r.ok === false ? `登录窗口没打开：${r.error || '未知原因'}。可以再点一次。` : '登录窗口已打开：登录完成后这里会自动打勾；关掉了可以再点一次。' });
      if (button && button.isConnected) button.disabled = false;
    }
  }
  // 领免费模型失败：一句原因 + 下一步按钮（needs_login 时主按钮是「登录 w3 并继续领取」）。
  function claimFailed(id, result) {
    const code = result && result.code;
    const w3Fix = code === 'needs_login' || code === 'w3_paused';
    setRow(id, { status: 'bad', detail: (result && result.error) || '这次没领到免费模型。',
      fixes: [...(w3Fix ? [] : [{ label: '重试', act: 'retry' }]), ...claimFixes(code, result && result.w3), { label: '改用部门 key', act: 'accounts', alt: true }, { label: '先跳过', act: 'skip', alt: true }] });
  }
  // 登录 w3 并继续领取（设计稿 B v2 §4/§5）：主进程按「免密 → 日常浏览器 → 登录小窗」往下走，登上后自动领 key 并写盘；
  // 这一行订阅 w3-login:state 显示第几步，可取消、可在浏览器那步满 20 秒后改用小窗。点「先进入 Hub」后主进程照常跑完，这里不再碰 DOM。
  async function claimViaLogin(id, startStep = '') {
    const g = gen;
    const live = () => g === gen && !closed;
    let last = null;
    const paint = () => {
      if (!live() || rows.get(id)?.status !== 'run') return;
      const row = rows.get(id) || {};
      const cancelling = !!row.cancelling;
      const advancing = !!row.advancing && !!(last && last.chain && last.chain.active && last.chain.step === 'browser');
      setRow(id, { status: 'run', detail: cancelling ? '正在取消，等登录小窗关好…' : chainLine(last), fixes: chainFixes(last), advancing, busyAct: cancelling ? 'w3-cancel' : advancing ? 'w3-advance' : '' });
    };
    const onState = (_e, s) => { last = s; paint(); };
    setRow(id, { status: 'run', detail: '正在准备 w3 登录…', fixes: [], cancelling: false, advancing: false });
    ipcRenderer.on('w3-login:state', onState);
    // 关了遮罩（先进入 Hub）就停掉每秒刷新，不空转到登录结束（复审 P2-4）。
    const tick = setInterval(() => { if (!live()) { clearInterval(tick); return; } if (last && last.chain && (last.chain.step === 'browser' || last.chain.deadlineAt)) paint(); }, 1000);
    // 接上已在进行的登录（如「一键取消兼容设置」已先拉起登录）：先读一次当前状态，不干等下一次推送（复审 P1-4）。
    void Promise.resolve().then(() => ipcRenderer.invoke('w3-login:status')).then(s => { if (!last && s && s.chain) { last = s; paint(); } }).catch(() => {});
    let result;
    try { result = await ipcRenderer.invoke('api-gateway:login-and-claim', { useFor: GATEWAY_KINDS.slice(), skipSilent: true, startStep }); }
    catch (error) { result = { ok: false, error: error.message }; }
    finally {
      clearInterval(tick);
      if (typeof ipcRenderer.removeListener === 'function') ipcRenderer.removeListener('w3-login:state', onState);
    }
    if (!live()) return;
    if (result && result.ok) {
      const view = require('./api-gateway-claim').savedView(result);
      ctx.key = true;
      setRow(id, { status: 'ok', detail: `已登录 w3 并领到免费模型${view.models.length ? ` · ${view.models.length} 款` : ''}${view.model ? ` · 默认 ${view.model}` : ''}`, fixes: [] });
      settle(id, 'ok');
      return;
    }
    claimFailed(id, result);
  }

  // 登录完成（主进程推 codeagent-pool:changed）或回到 Hub 窗口时，重读一次账号；关了就不再读（审查 P2-4）。
  async function recheckLogin() {
    if (closed || rows.get('login')?.status !== 'act') return;
    const pool = await timed(ipcRenderer.invoke('codeagent-pool:list'), 8000);
    if (closed || rows.get('login')?.status !== 'act') return;
    if (pool && pool.ok !== false && pool.personal && pool.personal.state === 'ready') {
      ctx.login = true;
      setRow('login', { status: 'ok', detail: '已登录，用你的 CodeAgent 账号', fixes: [] });
      settle('login', 'ok');
    }
  }
  const onPoolChanged = () => { void recheckLogin(); };
  const onFocus = () => { void recheckLogin(); };

  function onClick(event) {
    const target = event.target && event.target.closest ? event.target : null;
    if (!target) return;
    const tile = target.closest('[data-ob-pick]');
    if (tile && !tile.disabled) { void pick(tile.dataset.obPick); return; }
    const fix = target.closest('[data-ob-fix]');
    if (fix && !fix.disabled) { void onFix(fix.dataset.obFix, fix.dataset.obFor, fix); return; }
    const act = target.closest('[data-ob]');
    if (!act) return;
    if (act.dataset.ob === 'enter') { close(); return; }
    if (act.dataset.ob === 'back') {
      // 换个选择：回到题目，换一轮；已经在后台跑的领取、安装照常跑完，结果存在主进程不丢，重新选同一条路时直接接上。
      gen += 1; route = ''; clearInterval(ticker); ticker = null; clearTimeout(enterTimer);
      for (const id of [...waiters.keys()]) settle(id, 'abort');
      picked = null; drawQuestion();
    }
  }
  function onKey(event) {
    if (event.key !== 'Escape' || !root || event.isComposing) return;
    if (doc.querySelector && doc.querySelector('dialog[open]')) return;
    // 题目页上 ESC 不做选择（选第三张卡就是原来的界面）；准备页上 ESC 等于「先进入 Hub」。
    if (route) { event.stopPropagation(); close(); }
  }

  function listen() {
    if (listening) return;
    listening = true;
    doc.addEventListener('keydown', onKey, true);
    ipcRenderer.on('codeagent-pool:changed', onPoolChanged);
    if (win && typeof win.addEventListener === 'function') win.addEventListener('focus', onFocus);
  }
  function teardown() {
    closed = true;
    gen += 1;
    clearInterval(ticker); ticker = null; clearTimeout(enterTimer);
    for (const r of manualRuns.values()) r.dispose();
    manualRuns.clear();
    if (listening) {
      listening = false;
      doc.removeEventListener('keydown', onKey, true);
      if (typeof ipcRenderer.removeListener === 'function') ipcRenderer.removeListener('codeagent-pool:changed', onPoolChanged);
      if (win && typeof win.removeEventListener === 'function') win.removeEventListener('focus', onFocus);
    }
    root?.remove(); root = null;
  }
  function close() {
    if (closed) return;
    const doneRoute = route;
    const saved = doneRoute ? plan.map(id => ({ id, status: ['act', 'run', 'wait'].includes(rows.get(id)?.status) ? 'warn' : (rows.get(id)?.status || 'off'), detail: rows.get(id)?.detail || '' })) : null;
    teardown();
    // 本机检测未完成不能写成「准备结束」。保留已选路线，下次从这里续跑。
    if (plan[0] === 'check') {
      if (doneRoute === 'office') void enableOffice();
    } else if (doneRoute) void ipcRenderer.invoke('onboarding:prep-done', { route: doneRoute, rows: saved }).catch(() => {});
    // 走免费模型（key 线）且模型已就绪：启动中心默认外壳按 FREE_LINE_PREFERRED 的顺序（launchKindAfterPrep），两者都没装默认推荐的那个（启动中心就地一键装），不落到 CodeAgent。
    // 不然装着 CodeAgent 的电脑会默认 CodeAgent（绿区 5.6.292 冒烟：CodeAgent + 网关卡，首问「请求超时」）。只在还没选过类型时记。
    const kind = launchKindAfterPrep(plan, rows, ctx);
    if (doneRoute && kind) { try { rememberLaunchKind(win && win.localStorage, kind); } catch { /* 记不下就按原来的默认 */ } }
    for (const id of [...waiters.keys()]) settle(id, 'abort');
    // 领取、安装刚做完：让主页「先连上 AI」和三步引导马上重读，不用等窗口切回前台。
    try { ipcRenderer.emit('first-steps:changed', {}); } catch { /* 主页没挂上 */ }
    if (finish) { const f = finish; finish = null; f({ handled: !!doneRoute }); }
  }
  function done(result) {
    if (closed) return;
    teardown();
    if (finish) { const f = finish; finish = null; f(result); }
  }

  function run() {
    return new Promise(resolve => {
      finish = resolve;
      drawQuestion();
      listen();
      // 读这台电脑上有什么：读到之前三张卡照常能点，卡片底部先写「正在看…」。
      void detect();
    });
  }
  // 接着做上次没跑完的精简准备：不出题，直接进准备页（「换个选择」照样能回到题目）。
  function resume(choice) {
    return new Promise(resolve => {
      finish = resolve;
      listen();
      void startPrep(choice);
    });
  }
  return { run, resume, pick, close, rows, get ctx() { return ctx; }, get plan() { return plan; } };
}

module.exports = { ROUTE_NAME, ROW_LABEL, GATEWAY_KINDS, OFFICE_FEATURES, contextOf, lineOf, toolReady, tileState, routePlan, countedOf, toolLine, claimFixes, chainLine, chainFixes, prepSummary, parallelRows, launchKindAfterPrep, rememberLaunchKind, LAST_KIND_KEY, begin, createUi };
