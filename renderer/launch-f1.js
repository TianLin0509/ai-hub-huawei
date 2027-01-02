'use strict';
// 启动中心「新建会话」F1 终版（2026-12-09 定稿的终版原型）。
// 做法：不重写启动逻辑。workspace-controller.js 的全部控件（下拉、模型卡、目录选择、权限、运行方式、账号……）原样保留，
// 这里只把它们重排成左右分栏，并补上 F1 新增的几件事：
//   - 顶部 Tab 条（新建会话 / AI 群聊 / AI 网页 / 恢复会话，Alt+1～4）；
//   - 左栏 Agent 列表（已安装 / 一键安装）+ 左下角「连接管理」；
//   - 右栏：快速启动条（按上次配置一键启动，Ctrl+Shift+N）、Agent 标题与状态行、模型 / 任务模式 / 工作目录 / 运行方式 / 权限模式 / MCP 工具 /
//     最近配置 / 初始指令；
// 关掉 F1：localStorage 'hub.launch.f1' = 'off'（回到原布局，不需重装）。
const history = require('./launch-f1-history.js');
const { normalizeKind } = require('./quick-launch-rank');
const { mountTaskMode, taskModeLabel } = require('./launch-task-mode');

const hxView = require('./harness-view');
const { t } = require('../core/i18n');
const OFF_KEY = 'hub.launch.f1';
const KIND_META = {
  claude: { name: 'Claude Code', sub: 'Anthropic 官方 CLI Agent', compact: 'Anthropic CLI' },
  codex: { name: 'Codex CLI', sub: 'OpenAI 官方 CLI Agent', compact: 'OpenAI CLI' },
  codeagent: { name: 'CodeAgent', sub: '公司内源 Agent' },
  deepseek: { name: 'DSH', sub: 'DeepSeek CLI Agent', compact: 'DeepSeek CLI' },
  kimi: { name: 'Kimi Code', sub: '月之暗面 CLI Agent' },
  qwen: { name: 'Qwen Code', sub: '阿里通义 CLI Agent' },
  opencode: { name: 'opencode', sub: 'SST 开源 CLI Agent' },
  pi: { name: 'pi', sub: '开源终端 Agent' },
  hermes: { name: 'Hermes', sub: 'Nous Research 开源 Agent', compact: 'Nous Research' },
  gemini: { name: 'Antigravity CLI', sub: 'Google CLI Agent' },
  glm: { name: '智谱 ZCode', sub: '智谱 CLI Agent' },
  powershell: { name: 'PowerShell', sub: '系统终端' },
};
// 公司版 ZCode（与 workspace-controller.js 的 ZCODE_ON 同一条件）：开关关着时 glm 是原来的 Token Plan 老路，不进安装重查与首次预查（审查 P2-1）。
const ZCODE_ON = (() => { try { return require('../core/distribution').target === 'company' && require('../core/company-ai-policy').ZCODE_COMPANY_ENABLED === true; } catch { return false; } })();
const PROBE_KINDS = Object.freeze(['kimi', 'qwen', ...(ZCODE_ON ? ['glm'] : []), 'pi', 'opencode', 'hermes']);
// 启动锁（点「创建」后防连点）这一刻还该不该挡点击：每次现算，不靠 100 毫秒一跳的定时器。
// 定时器在隐藏或后台窗口会被节流，上一次已经建完、定时器还没跳到时重开启动中心点「创建」，
// 旧写法照旧按「锁着」把这次点击静默吞掉，按钮毫无反应（12-15 发版冒烟 launch-early 首败）。
// 返回 'held'（还在这一次启动里，挡）、'release'（这次已结束或超时，放开）、'free'（没上锁）。
const LAUNCH_LOCK_GRACE_MS = 1500;
const LAUNCH_LOCK_MAX_MS = 180000;
function launchLockState(lock, isBusy, at) {
  if (!lock) return 'free';
  if (isBusy) lock.seenBusy = true;
  const age = at - lock.started;
  if ((lock.seenBusy && !isBusy) || (!lock.seenBusy && age > LAUNCH_LOCK_GRACE_MS) || age > LAUNCH_LOCK_MAX_MS) return 'release';
  return 'held';
}

const KIND_ORDER = ['claude', 'codex', 'codeagent', 'deepseek', 'kimi', 'qwen', 'opencode', 'pi', 'hermes', 'gemini', 'glm', 'powershell'];
// 权限与运行方式按正式口吻显示（文案口吻规范 12-09）；取值不变。
const PERMISSION_TEXT = {
  default: ['编辑前确认', '修改文件或执行命令前均需确认。'],
  acceptEdits: ['自动编辑', '工作目录内的文件可直接修改，执行命令仍需确认。'],
  plan: ['只读', '仅读取文件与制定方案，不修改文件、不执行命令。'],
  auto: ['自动判断', '由安全分类器自动批准或拒绝操作，危险操作会被拦截。'],
  bypassPermissions: ['完全放行', '修改文件与执行命令均不再确认，仅建议在隔离环境中使用（高风险）。'],
};
// 思考深度（2026-12-13）：档位越高想得越久、第一个字出来越慢。CodeAgent 精简默认「低」，标准默认「高」。
const EFFORT_TEXT = {
  off: ['关', '不思考，出字最快。'],
  minimal: ['最低', '几乎不思考。'],
  low: ['低', '想得少、出字快；精简模式默认。'],
  medium: ['中', '速度与深度折中。'],
  high: ['高', '想得更透，第一个字更慢；标准模式默认。'],
  xhigh: ['很高', '比「高」想得更久。'],
  max: ['最高', '想得最久，适合难题。'],
  ultra: ['极高', '模型支持的最高档。'],
};
// 外接工具两档：[取值, 按钮字, 悬停说明, 行内说明]。精简默认「不加载」，标准默认「用到才加载」。
const TOOLS_CHOICES = [
  ['none', '不加载', '不起你配的 MCP 工具，内存最省、启动最快；读公司加密文件的 read-KIA 保留。', '最省内存；要用外接工具时选「用到才加载」。'],
  ['all', '用到才加载', '你配的 MCP 工具都能用：调用时才启动，多个会话共用一份，闲置自动关。', '工具都能用，调用时才启动、多个会话共用。'],
];
const RUN_TEXT = {
  serve: ['卡片视图', '以卡片呈现对话，工具调用与文件改动折叠显示。'],
  pty: ['终端视图', '原生命令行界面，显示完整输出。'],
  remote: ['远程（SSH）', '会话在远程服务器执行，本机仅负责显示；当前仅支持 CodeAgent。'],
};
const MCP_TEXT = {
  none: ['不加载', '不加载任何 MCP 工具，启动最快、上下文占用最小。'],
  lean: ['精简', '仅加载工作区与群聊相关工具。'],
  browser: ['浏览器', '加载浏览器操作工具（网页访问、点击与填表）。'],
  wireless: ['无线', '加载无线仿真相关工具。'],
  full: ['全部', '加载本机配置的全部 MCP 工具；启用越多，启动越慢、上下文占用越大。'],
};
// 安装徽标的状态读 data-status（missing 未安装 / pending 待接入），不比对可见文字：英文界面下文字会被翻译（审查 P0-4）。
const badgeStatus = badge => (badge && badge.dataset && badge.dataset.status) || '';

function installLaunchF1({ document, window, ipcRenderer, toast = () => {}, launchCenter = null, storage = window.localStorage }) {
  const coding = require('../core/coding-driver').enabled();
  try { if (storage && storage.getItem(OFF_KEY) === 'off') return null; } catch { /* 读不到按默认开启 */ }
  // 对比测试用：环境变量关掉 F1，回到原布局。
  try { if (typeof process !== 'undefined' && process.env && process.env.CLAUDE_HUB_LAUNCH_F1 === 'off') return null; } catch { /* ignore */ }
  const menu = document.getElementById('new-session-menu');
  const panel = document.getElementById('launch-center-session-panel');
  const body = panel && panel.querySelector('.session-create-body');
  const footer = panel && panel.querySelector('.session-create-footer');
  const grid = panel && panel.querySelector('.session-kind-grid');
  if (!menu || !panel || !body || !footer || !grid) return null;
  const wc = () => window.WorkspaceController || {};
  const $ = id => document.getElementById(id);
  const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const el = (tag, className, attrs = {}) => { const node = document.createElement(tag); if (className) node.className = className; for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v); return node; };
  const errors = window.__f1Errors = window.__f1Errors || [];
  const guard = (label, fn) => (...args) => { try { return fn(...args); } catch (error) { errors.push(label + ': ' + (error && error.message)); console.warn('[launch-f1]', label, error); return undefined; } };

  const state = { view: 'start', pop: '', undo: null, queued: false, queuedKind: '', queueTimer: null, quickBusy: false, claimTried: false, conn: null, connStatus: null, passThrough: false, lastKind: '', arranged: false, opening: false };
  const installWatches = new Set();

  // ===== 结构：顶部 Tab =====
  menu.classList.add('lc-f1');
  const head = menu.querySelector('.session-create-head');
  const intents = menu.querySelector('.launch-center-intents');
  const tabs = el('div', 'lc-f1-tabs', { role: 'tablist', 'aria-label': '启动方式' });
  const TAB_TEXT = { session: '新建会话', group: 'AI 群聊', web: 'AI 网页', resume: '恢复会话' };
  if (intents) {
    for (const button of [...intents.querySelectorAll('[data-launch-intent]')]) {
      const label = el('span', 'lc-f1-tab-label'); label.textContent = TAB_TEXT[button.dataset.launchIntent] || button.textContent.trim();
      button.append(label);
      tabs.append(button);
    }
    intents.hidden = true;
  }
  const closeButton = $('new-session-close');
  if (head) head.insertBefore(tabs, closeButton || null);
  const metric = el('span', 'lc-f1-head-hint'); metric.id = 'lc-f1-head-hint';
  const keyName = () => require('./composer-enter-key').sendKeyName(storage); // Ctrl+Enter 在窗口里哪儿都能启动
  const paintMetric = () => { metric.textContent = `Ctrl+N 打开 · Alt+1～4 切换 · ${keyName()} 启动 · Esc 关闭`; };
  paintMetric(); menu.addEventListener('focusin', paintMetric);
  if (head) head.insertBefore(metric, closeButton || null);

  // ===== 左栏：Agent 列表 =====
  const left = el('aside', 'lc-f1-left', { 'aria-label': 'Agent' }); left.id = 'lc-f1-left';
  const kindsWrap = el('div', 'lc-f1-kinds'); kindsWrap.id = 'lc-f1-kinds';
  const groupInstalled = el('div', 'lc-f1-group'); groupInstalled.innerHTML = '<span>已安装</span><b data-f1-count="installed"></b>';
  const groupMissing = el('div', 'lc-f1-group'); groupMissing.innerHTML = '<span>一键安装（公司内源）</span><b data-f1-count="missing"></b>';
  grid.classList.add('lc-f1-kind-list');
  for (const button of [...grid.querySelectorAll('.new-session-option[data-kind]')]) decorateKind(button);
  kindsWrap.append(groupInstalled, grid, groupMissing);
  const missingList = el('div', 'session-kind-grid lc-f1-kind-list lc-f1-missing', { role: 'group', 'aria-label': '可安装的 Agent' });
  kindsWrap.append(missingList);
  const toolGuideLink = el('button', 'lc-f1-guide-link', { type: 'button' }); toolGuideLink.id = 'lc-f1-tool-guide';
  toolGuideLink.innerHTML = '<span class="lc-f1-guide-icon" aria-hidden="true">?</span><span class="lc-f1-conn-text">不知道选哪个？工具选型与安全说明</span>';
  toolGuideLink.title = '一屏查看 CodeAgent / DSH / Claude Code 差异、适用场景与本机运行的信息安全说明';
  toolGuideLink.addEventListener('click', () => {
    try {
      require('./tool-selection-security-guide.js').openGuide({
        document,
        window,
        focus: 'tools',
        onPickKind: kind => {
          const btn = left.querySelector(`.new-session-option[data-kind="${kind}"]`);
          if (btn) btn.click();
        },
      });
    } catch (error) { errors.push('tool-guide: ' + (error && error.message)); }
  });
  const connLink = el('button', 'lc-f1-conn-link', { type: 'button' }); connLink.id = 'lc-f1-conn-link';
  connLink.innerHTML = '<span class="lc-f1-conn-icon" aria-hidden="true"></span><span class="lc-f1-conn-text">连接管理：免费模型 / 部门 Key / 自建服务</span><span class="lc-f1-dot" data-f1-conn-dot></span>';
  connLink.title = '管理模型来源：免费模型（W3 身份认证）、部门 API Key、自建服务';
  left.append(kindsWrap, toolGuideLink, connLink);

  function decorateKind(button) {
    if (button.querySelector('.lc-f1-row-text')) return;
    const kind = button.dataset.kind;
    const meta = KIND_META[kind] || { name: button.textContent.trim(), sub: '' };
    // 原有文字节点收进隐藏 span（别处按文字找按钮时仍能读到），右侧换成名称 + 副标题。
    for (const node of [...button.childNodes]) {
      if (node.nodeType === 3 && node.textContent.trim()) { const keep = el('span', 'lc-f1-orig'); keep.textContent = node.textContent; node.replaceWith(keep); }
    }
    const text = el('span', 'lc-f1-row-text');
    // 默认字号下安装按钮与副标题共用一行，右侧工具介绍仍显示完整说明。
    const caption = (coding && meta.compact) || meta.sub;
    text.innerHTML = `<strong>${esc(meta.name)}</strong><small>${esc(caption)}</small>`;
    const end = el('span', 'lc-f1-row-end');
    const logo = button.querySelector('.ai-logo');
    if (logo) logo.after(text); else button.prepend(text);
    button.append(end);
    button.dataset.f1Kind = kind;
  }

  // ===== 右栏 =====
  const right = el('div', 'lc-f1-right'); right.id = 'lc-f1-right';
  const main = el('div', 'lc-f1-main'); main.id = 'lc-f1-main';
  const connHost = el('div', 'lc-f1-conn'); connHost.id = 'lc-f1-conn'; connHost.hidden = true;
  right.append(main, connHost);

  const title = el('div', 'lc-f1-title'); title.id = 'lc-f1-title';
  const status = el('div', 'lc-f1-status', { role: 'status', 'aria-live': 'polite' }); status.id = 'lc-f1-status';
  const notes = el('div', 'lc-f1-notes'); notes.id = 'lc-f1-notes';
  for (const id of ['new-session-pi-note', 'new-session-hermes-note', 'new-session-kimi-note', 'new-session-qwen-note', 'new-session-glm-note', 'new-session-opencode-note', 'new-session-hubroute-note']) { const n = $(id); if (n) notes.append(n); }
  // 账号不可用原因、一键登录、默认模型失效等提示放在主区（原在「更多设置」里，弹层收着时看不到，审查 P1-5）。
  const accountNotes = el('div', 'lc-f1-notes lc-f1-acct-notes'); accountNotes.id = 'lc-f1-acct-notes';
  for (const id of ['new-session-tuning-warning', 'new-session-account-note', 'new-session-codeagent-account-note', 'new-session-company-account-note']) { const n = $(id); if (n) accountNotes.append(n); }

  const rows = el('div', 'lc-f1-rows'); rows.id = 'lc-f1-rows';
  const row = (key, label) => { const r = el('div', 'lc-f1-row'); r.dataset.f1Row = key; const l = el('span', 'lc-f1-lbl'); l.textContent = label; const c = el('div', 'lc-f1-cell'); r.append(l, c); rows.append(r); return { r, l, c }; };
  const modelRow = row('model', '模型');
  const modelButton = el('button', 'lc-f1-sel', { type: 'button', 'aria-haspopup': 'dialog' }); modelButton.id = 'lc-f1-model';
  const modelField = $('new-session-model-field');
  const cardsWrap = $('new-session-model-cards-wrap');
  const sourceButton = el('button', 'ms-link', { type: 'button', 'aria-haspopup': 'dialog' });
  sourceButton.textContent = '更多选择';
  sourceButton.addEventListener('click', () => {
    closePops();
    require('./model-source-picker').openSourcePicker({ document, ipcRenderer, kind: wc().launchSnapshot().kind, launch: true,
      manage: view => { launchCenter?.close?.(); void window.__hubTokenOpen(view); } });
  });
  const restoreButton = el('button', 'ms-link', { type: 'button' });
  restoreButton.textContent = '恢复原设置';
  restoreButton.addEventListener('click', () => { closePops(); wc().restoreSourcePick(); });
  modelRow.c.append(modelButton, sourceButton, restoreButton);
  if (modelField) modelRow.c.append(modelField);
  const paintTaskMode = mountTaskMode(row('task', '任务模式'), mode => wc().selectTaskMode(mode));
  // 思考深度（2026-12-13 产品负责人：启动中心要能选，精简默认低档）：原有的思考强度下拉挪进这一行、画成分段按钮；显不显示仍由 workspace-controller 定。
  const effortRow = row('effort', '思考深度');
  const effortFieldEl = $('new-session-effort-field');
  if (effortFieldEl) effortRow.c.append(effortFieldEl);
  // 外接工具（2026-12-13 产品负责人：精简默认不加载、老用户在这里选加载）：只对本机 CodeAgent 卡片显示，取值由 workspace-controller 定。
  const toolsRow = row('tools', '外接工具');
  const toolsSeg = el('div', 'lcc-seg lc-f1-seg', { role: 'radiogroup', 'aria-label': '外接工具' });
  toolsSeg.innerHTML = TOOLS_CHOICES.map(([value, text, tip]) => `<button type="button" role="radio" aria-checked="false" data-f1-tools="${value}" title="${esc(tip)}">${esc(text)}</button>`).join('');
  toolsSeg.addEventListener('click', event => {
    const button = event.target.closest('[data-f1-tools]');
    if (!button || button.disabled) return;
    event.stopPropagation();
    wc().selectCodeagentTools?.(button.dataset.f1Tools);
  });
  const toolsNote = el('span', 'tm-note lc-f1-tools-note');
  toolsRow.c.append(toolsSeg, toolsNote);
  const dirRow = row('dir', '工作目录');
  const dirButton = el('button', 'lc-f1-sel', { type: 'button', 'aria-haspopup': 'dialog' }); dirButton.id = 'lc-f1-dir';
  dirRow.c.append(dirButton);
  // 侧栏目录（#1824，renderer/launch-folder-picker.js）：建好后放进侧栏哪个目录；没有自建目录时整行不显示。
  const folderRow = row('folder', '侧栏目录');
  folderRow.r.hidden = true;
  try { window.LaunchFolderPicker?.mount(folderRow.c, { row: folderRow.r }); } catch (error) { errors.push('folder: ' + error.message); folderRow.r.hidden = true; }
  // 「运行在」（CodeAgent 远程 SSH）：本机 / 服务器 / 添加服务器…，紧挨工作目录；控件由 codeagent-remote-panel.js 画，这里只挪进来。
  const whereRow = row('where', '运行在');
  whereRow.r.hidden = true;
  const runRow = row('run', '运行方式');
  const runField = $('new-session-run-mode-field'); const runNote = $('new-session-run-mode-note');
  if (runField) runRow.c.append(runField);
  if (runNote) runRow.c.append(runNote);
  const permRow = row('perm', '权限模式');
  const permField = $('new-session-permission-field'); const permNote = $('new-session-permission-note');
  if (permField) permRow.c.append(permField);
  const mcpButton = el('button', 'lc-f1-chip', { type: 'button', 'aria-haspopup': 'dialog' }); mcpButton.id = 'lc-f1-mcp';
  permRow.c.append(mcpButton);
  if (permNote) permRow.c.append(permNote);
  const recentRow = row('recent', '最近配置');
  const recentList = el('div', 'lc-f1-recent'); recentList.id = 'lc-f1-recent'; recentRow.c.append(recentList);
  const promptRow = row('prompt', '初始指令');
  const prompt = el('textarea', 'lc-f1-prompt', { rows: '2', maxlength: '8000', 'aria-label': '初始指令' }); prompt.id = 'lc-f1-prompt';
  promptRow.c.append(prompt);
  const nativeHelp = row('native', '原生终端');
  nativeHelp.r.hidden = true;
  const nativeText = el('span', 'lc-f1-native-note', { 'aria-live': 'polite' });
  nativeHelp.c.append(nativeText);
  const accountRow = row('account', '账号与归属');
  accountRow.r.hidden = true;
  const isClassic = () => { try { return storage?.getItem('hub.launch.r2Classic') === '1'; } catch { return false; } };
  prompt.addEventListener('input', () => { if (!nativeHelp.r.hidden) paintPrompt({ taskMode: 'native' }); });
  // 「更多设置」单层折叠（R2-1 2026-12-25）：第一眼只留模型、思考深度、工作目录，其余行（含账号与负责人归属）统一收进单层折叠区。
  const adv = require('./launch-f1-advanced.js').mountAdvanced({ document, storage, rows,
    rowsByKey: { model: modelRow.r, task: rows.querySelector('[data-f1-row="task"]'), effort: effortRow.r, tools: toolsRow.r, dir: dirRow.r, folder: folderRow.r,
      where: whereRow.r, run: runRow.r, perm: permRow.r, recent: recentRow.r, prompt: promptRow.r, native: nativeHelp.r, account: accountRow.r },
    onToggle: open => {
      if (!open) closePops();
      else { adoptLead(); try { window.__launchMoreOptions?.expand?.(); } catch { /* ignore */ } }
      schedulePaint();
    } });
  const errorEl = $('new-session-error');
  // 「管理 Token ›」默认收口隐藏（避免点右上角直接关闭新建会话弹窗；连接管理统一留在弹窗内完成；classic 开关可回退）。
  const titleBar = el('div', 'lc-f1-titlebar'); titleBar.id = 'lc-f1-titlebar';
  const toToken = el('button', 'lc-f1-pop-link lc-f1-token-link', { type: 'button' }); toToken.id = 'lc-f1-token'; toToken.textContent = '管理 Token ›'; toToken.dataset.f1Act = 'token';
  toToken.title = '在 Token 页管理模型来源、部门 API 与 CodeAgent 账号';
  toToken.hidden = !isClassic();
  titleBar.append(title, toToken);
  main.append(titleBar, status, notes, accountNotes, rows);
  if (errorEl) main.append(errorEl);

  // 弹层：模型（单一统一模型与来源下拉，支持搜索过滤）、工作目录、MCP、更多设置（classic 回退保留）。都是常驻节点，只切显隐。
  const pops = {};
  const makePop = (key, label) => { const p = el('div', 'lc-f1-pop', { role: 'dialog', 'aria-label': label }); p.id = 'lc-f1-pop-' + key; p.hidden = true; right.append(p); pops[key] = p; return p; };
  const modelPop = makePop('model', '选择模型');
  const modelSearchWrap = el('div', 'lc-f1-model-search');
  modelSearchWrap.hidden = true;
  const modelSearch = el('input', 'lc-f1-model-search-input', { type: 'search', placeholder: '搜索模型名或 API 来源…', 'aria-label': '搜索模型名或 API 来源' });
  modelSearchWrap.append(modelSearch);
  modelPop.append(modelSearchWrap);
  if (cardsWrap) modelPop.append(cardsWrap);
  const toConn = el('button', 'lc-f1-pop-link', { type: 'button' }); toConn.textContent = '+ 添加或管理 API 来源（部门 Key / 自建服务）›'; toConn.dataset.f1Act = 'conn';
  modelPop.append(toConn);
  function filterModelPop() {
    if (!cardsWrap) return;
    const cards = [...cardsWrap.querySelectorAll('.session-model-card')].filter(c => !c.hidden);
    const q = modelSearch.value.trim().toLowerCase();
    modelSearchWrap.hidden = cards.length < 4 && !q;
    for (const card of cards) {
      card.classList.toggle('lc-f1-card-filtered', !!q && !(card.textContent || '').toLowerCase().includes(q));
    }
    for (const grp of cardsWrap.querySelectorAll('.session-model-group')) {
      const grpCards = [...grp.querySelectorAll('.session-model-card')].filter(c => !c.hidden);
      if (!grpCards.length) continue;
      grp.classList.toggle('lc-f1-card-filtered', !!q && grpCards.every(c => c.classList.contains('lc-f1-card-filtered')));
    }
  }
  modelSearch.addEventListener('input', () => { filterModelPop(); if (state.pop === 'model') placePop('model', modelButton); });
  const dirPop = makePop('dir', '选择工作目录');
  for (const node of [panel.querySelector('.session-workspace-head'), panel.querySelector('.session-workspace-grid'), $('new-session-existing-path'), panel.querySelector('.session-footer-left')]) if (node) dirPop.append(node);
  const mcpPop = makePop('mcp', 'MCP 工具');
  const mcpField = $('new-session-mcp-field');
  const mcpHead = el('div', 'lc-f1-pop-cap'); mcpHead.textContent = '选择本会话加载的 MCP 工具档位（启用越多，启动越慢、上下文占用越大）';
  const mcpListEl = el('div', 'lc-f1-mcp-list', { role: 'radiogroup', 'aria-label': 'MCP 工具' }); mcpListEl.id = 'lc-f1-mcp-list';
  const mcpFoot = el('div', 'lc-f1-pop-note'); mcpFoot.id = 'lc-f1-mcp-foot';
  // Hub 小工具勾选区（renderer/launch-hub-tools.js，包2 第二版）：默认都不勾，勾过的记住。
  const hubTools = require('./launch-hub-tools.js').createHubToolsPicker({ document, ipcRenderer, onChange: () => schedulePaint() });
  window.LaunchHubTools = hubTools;
  // 单独一行（不和下面的说明拼接），界面翻译按整句匹配。
  const mcpCardNote = el('div', 'lc-f1-pop-note'); mcpCardNote.id = 'lc-f1-mcp-card-note'; mcpCardNote.hidden = true;
  mcpCardNote.textContent = '卡片视图用 hub 命令行按需调用，勾选只在终端视图挂载。';
  mcpPop.append(mcpHead, mcpListEl, hubTools.host, mcpCardNote, mcpFoot);
  if (mcpField) mcpPop.append(mcpField);
  void hubTools.refresh();
  const morePop = makePop('more', '更多设置');
  let exampleButton = null, paintExamples = null;
  if (coding) {
    exampleButton = el('button', 'lc-f1-examples', { type: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': 'false' });
    exampleButton.id = 'lc-f1-examples'; exampleButton.textContent = '协作示例';
    exampleButton.hidden = true;
    titleBar.insertBefore(exampleButton, toToken);
    paintExamples = require('./coding-launch-examples').mount({
      el, trigger: exampleButton, pop: makePop('examples', '协作示例'), field: prompt,
      snapshot: () => {
        const s = wc().launchSnapshot?.();
        return s && { ...s, leadSid: $('new-session-lead')?.value || '' };
      },
      open: () => openPop('examples', exampleButton), close: closePops,
      expand: () => {
        // 在模型和工作目录下编辑同一份草稿，不改变用户上次的“更多设置”选择。
        state.exampleDraft = true;
        paintAdvanced(wc().launchSnapshot());
        main.scrollTop = 0;
      },
    });
  }
  const configSection = $('new-session-config-section');
  const leadSlot = el('div', 'lc-f1-lead-slot'); leadSlot.id = 'lc-f1-lead-slot';
  const setDefault = el('button', isClassic() ? 'lc-f1-pop-link strong' : 'lc-f1-link', { type: 'button' }); setDefault.id = 'lc-f1-setdefault';
  if (isClassic()) {
    if (configSection) morePop.append(configSection);
    morePop.append(leadSlot);
    setDefault.innerHTML = '将当前配置设为默认<small>「恢复默认」将恢复至此配置；新建会话也沿用这组配置</small>';
    morePop.append(setDefault);
  } else {
    if (configSection) accountRow.c.append(configSection);
    accountRow.c.append(leadSlot);
    setDefault.textContent = '设为默认';
    setDefault.title = '将当前配置设为默认（「恢复默认」将恢复至此配置；新建会话也沿用这组配置）';
  }

  // 底部：R2-1 合并双重置与双折叠后，底部只留单「↺ 恢复默认」+「设为默认」（classic 回退时保留「⚙ 更多设置 ▾」）。
  const bottom = el('div', 'lc-f1-bottom'); bottom.id = 'lc-f1-bottom';
  const moreButton = el('button', 'lc-f1-link', { type: 'button', 'aria-haspopup': 'dialog' }); moreButton.id = 'lc-f1-more'; moreButton.innerHTML = '<span aria-hidden="true">⚙</span> 更多设置 ▾';
  moreButton.hidden = !isClassic();
  const resetButton = el('button', 'lc-f1-link', { type: 'button' }); resetButton.id = 'lc-f1-reset'; resetButton.innerHTML = '<span aria-hidden="true">↺</span> 恢复默认';
  const summary = el('span', 'lc-f1-sum'); summary.id = 'lc-f1-sum';
  const notice = el('div', 'lc-f1-notice', { role: 'status', 'aria-live': 'polite' }); notice.id = 'lc-f1-notice'; notice.hidden = true;
  if (isClassic()) bottom.append(moreButton, resetButton, summary);
  else bottom.append(moreButton, resetButton, setDefault, summary);
  const submit = $('new-session-submit');
  const cancel = $('new-session-cancel');
  if (cancel) cancel.classList.add('lc-f1-cancel');
  footer.classList.add('lc-f1-footer');
  footer.prepend(bottom);
  footer.append(notice);

  // 组装：左栏 + 右栏进 body，body 改成两栏。
  body.classList.add('lc-f1-body');
  body.innerHTML = '';
  body.append(left, right);
  right.append(footer);
  if (submit && submit.parentElement && submit.parentElement !== footer) submit.parentElement.classList.add('lc-f1-actions');
  panel.classList.add('lc-f1-session');

  // 负责人下拉：懒挂在页脚，挂上后挪进「更多设置」。
  function adoptLead({ mount = true } = {}) {
    const lead = $('new-session-lead-section');
    if (lead && lead.parentElement !== leadSlot) leadSlot.append(lead);
    if (!lead && mount && window.LaunchLeadPicker?.mount) { try { window.LaunchLeadPicker.mount(); } catch { /* 无负责人功能 */ } const again = $('new-session-lead-section'); if (again) leadSlot.append(again); }
  }

  // ===== 连接管理（成员模块 renderer/launch-f1-conn.js；没有时退回原就地配置）=====
  function connView() {
    if (state.conn !== null) return state.conn || null;
    state.conn = false;
    try {
      const mod = require('./launch-f1-conn.js');
      state.conn = mod.createConnView({ document, ipcRenderer, escapeHtml: esc, toast,
        applyPersonal: (model, current) => wc().applyPersonalModel?.(model, current),
        onPicked: pick => { void Promise.resolve(wc().applyGatewayPick?.(pick)).then(applied => { schedulePaint(); if (applied !== false && state.queued) void runQueued(); }); },
        onBack: () => showView('start'),
        onStatus: s => { state.connStatus = s; schedulePaint(); if (s?.claim?.phase === 'bad' && state.queued) { unqueue(); setNotice(`排队的启动已取消：${s.claim.error || '免费模型配置失败'}`, 'error'); } } });
      state.conn.mount(connHost);
      try { state.connStatus = state.conn.status(); } catch { state.connStatus = null; }
    } catch (error) { if (!/Cannot find module/.test(String(error && error.message))) errors.push('conn: ' + error.message); state.conn = false; }
    return state.conn || null;
  }
  function showView(view) {
    const conn = view === 'conn' ? connView() : null;
    if (view === 'conn' && !conn) {
      // 连接管理模块缺失：退回原「用部门 API key」就地配置。
      if (state.pop !== 'model') { closePops(); openPop('model', modelButton); }
      return;
    }
    if (view !== 'conn' && state.conn?.isOpen) state.conn.close();
    state.view = view;
    main.hidden = view === 'conn';
    connHost.hidden = view !== 'conn';
    connLink.classList.toggle('on', view === 'conn');
    bottom.hidden = view === 'conn';
    if (view === 'conn') { closePops(); try { conn.open(); } catch (error) { errors.push('conn.open: ' + error.message); } }
    schedulePaint();
  }

  // ===== 弹层 =====
  function openPop(key, anchor) {
    const pop = pops[key];
    if (!pop) return;
    if (state.pop === key) { closePops(); return; }
    closePops();
    if (key === 'more') { adoptLead(); try { window.__launchMoreOptions?.expand?.(); } catch { /* ignore */ } }
    if (key === 'model') { modelSearch.value = ''; filterModelPop(); }
    if (key === 'mcp') paintMcp();
    pop.hidden = false;
    state.pop = key;
    anchor.setAttribute('aria-expanded', 'true');
    placePop(key, anchor);
  }
  // 弹层贴在触发控件下方，放不下就放上方；内容变高（如展开最近工作区）时重算，始终不超出右栏。
  function placePop(key, anchor) {
    const pop = pops[key];
    if (!pop || pop.hidden || !anchor) return;
    const box = right.getBoundingClientRect();
    const a = anchor.getBoundingClientRect();
    const width = key === 'mcp' ? 460 : key === 'more' ? 480 : Math.max(360, a.width);
    pop.style.width = Math.min(width, box.width - 16) + 'px';
    pop.style.left = Math.max(8, Math.min(a.left - box.left, box.width - Math.min(width, box.width - 16) - 8)) + 'px';
    const below = a.bottom - box.top + 6;
    pop.style.top = '0px';
    const h = pop.offsetHeight;
    const top = below + h > box.height - 8 ? Math.max(8, a.top - box.top - h - 6) : below;
    pop.style.top = top + 'px';
    pop.style.maxHeight = Math.max(160, box.height - top - 8) + 'px';
  }
  const popAnchor = key => ({ model: modelButton, dir: dirButton, mcp: mcpButton, more: moreButton, examples: exampleButton }[key]);
  function closePops() {
    for (const [key, pop] of Object.entries(pops)) { if (!pop.hidden) pop.hidden = true; popAnchor(key)?.setAttribute('aria-expanded', 'false'); }
    state.pop = '';
  }
  document.addEventListener('mousedown', event => {
    if (!state.pop) return;
    const t = event.target;
    if (t.closest && (t.closest('.lc-f1-pop') || t.closest('.launch-select-popover') || t.closest('#lc-f1-model, #lc-f1-dir, #lc-f1-mcp, #lc-f1-more, #lc-f1-examples') || t.closest('dialog[open]'))) return;
    closePops();
  }, true);

  // ===== 绘制 =====
  let paintTimer = null;
  function schedulePaint() { if (paintTimer) return; paintTimer = window.requestAnimationFrame ? window.requestAnimationFrame(() => { paintTimer = null; paint(); }) : setTimeout(() => { paintTimer = null; paint(); }, 16); }
  const selectedButton = () => grid.querySelector('.new-session-option.selected') || missingList.querySelector('.new-session-option.selected');
  // repair：装了但用不了（版本或 Node 太低、跑不起来）。只有真没找到才算 missing，不然会把装好的说成「未安装」。
  function kindInstallState(button) {
    if (['too-old', 'broken'].includes(button.dataset.harness)) return 'repair';
    if (button.dataset.installed === '0') return 'missing';
    const badge = [...button.querySelectorAll('.company-cli-status')].find(b => !b.hidden && b.textContent.trim());
    if (badge && (badgeStatus(badge) === 'missing' || badgeStatus(badge) === 'pending')) return 'missing';
    if (badge) return 'warn';
    // Kimi / Qwen / pi / opencode / Hermes 没有徽标：看各自状态检查后的「一键安装」按钮（没装或版本不够时显示）。
    const harness = wc().harnessInstallState ? wc().harnessInstallState(button.dataset.kind) : 'unknown';
    if (harness === 'missing') return 'missing';
    return 'ok';
  }
  function paintKinds(snap) {
    const buttons = [...grid.querySelectorAll('.new-session-option[data-kind]'), ...missingList.querySelectorAll('.new-session-option[data-kind]')]
      .filter(b => b.style.display !== 'none' && !b.hidden);
    const allButtons = [...grid.querySelectorAll('.new-session-option[data-kind]'), ...missingList.querySelectorAll('.new-session-option[data-kind]')];
    const order = kind => { const i = KIND_ORDER.indexOf(kind); return i < 0 ? 99 : i; };
    const ok = [], missing = [];
    for (const b of allButtons) (kindInstallState(b) === 'missing' ? missing : ok).push(b);
    ok.sort((a, b) => order(a.dataset.kind) - order(b.dataset.kind));
    missing.sort((a, b) => order(a.dataset.kind) - order(b.dataset.kind));
    // 行序只在打开窗口那一刻排好；之后晚到的检测结果先只改行内状态，鼠标在左栏上（含正按着）时不挪行，
    // 移开后再归组：挪行会让瞄准 Claude 的点击落到 CodeAgent 上（400 冒烟实测）。
    const place = (parent, list) => list.reduce((n, b, i) => { if (parent.children[i] === b) return n; parent.insertBefore(b, parent.children[i] || null); return n + 1; }, 0);
    if (!state.arranged || !left.matches(':hover, :active')) {
      state.arranged = true;
      for (const [parent, list] of [[grid, ok], [missingList, missing]]) for (const b of list) if (b.parentElement !== parent) parent.append(b); // 先挪走换组的，其余行原地不动，键盘焦点不丢
      place(grid, ok); place(missingList, missing);
    }
    const shown = parent => [...parent.children].filter(b => buttons.includes(b)).length;
    groupInstalled.querySelector('[data-f1-count]').textContent = String(shown(grid));
    groupMissing.querySelector('[data-f1-count]').textContent = String(shown(missingList));
    groupMissing.hidden = missingList.hidden = !shown(missingList);
    const light = connLight(snap);
    for (const b of allButtons) {
      const end = b.querySelector('.lc-f1-row-end');
      if (!end) continue;
      const st = kindInstallState(b);
      const badge = [...b.querySelectorAll('.company-cli-status')].find(x => !x.hidden && x.textContent.trim());
      const selected = b.classList.contains('selected');
      const installing = b.dataset.f1Installing === '1';
      const html = st === 'repair'
        ? `<span class="lc-f1-dot ${b.dataset.harness === 'broken' ? 'bad' : 'warn'}" title="${esc(hxView.reasonLocal(b.dataset.harnessReason))}"></span>`
          + (installing ? '<span class="lc-f1-installing">安装中…</span>' : `<span class="lc-f1-install" role="button" tabindex="-1" data-f1-install="${esc(b.dataset.kind)}">${repairPlan(b.dataset.kind) === 'manual' ? '重新检测' : '修复'}</span>`)
        : st === 'missing'
        ? (installing ? '<span class="lc-f1-installing">安装中…</span>' : `<span class="lc-f1-install" role="button" tabindex="-1" data-f1-install="${esc(b.dataset.kind)}">${badgeStatus(badge) === 'pending' ? '接入' : '安装'}</span>`)
        : b.parentElement === missingList ? '<span class="lc-f1-installed">已装好 ✓</span>'
        : st === 'warn' ? `<span class="lc-f1-dot warn" title="${esc(badge?.title || badge?.textContent || '')}"></span>`
          : `<span class="lc-f1-dot ${selected ? light.tone : 'ok'}"></span>`;
      if (end.dataset.html !== html) { end.innerHTML = html; end.dataset.html = html; }
    }
  }
  // 状态灯：ok 绿 / run 蓝 / bad 红 / 空 灰。
  function connLight(snap) {
    const claim = state.connStatus?.claim;
    if (claim?.phase === 'run') return { tone: 'run', text: claim.text || '正在配置免费模型…' };
    if (snap.kind === 'powershell') return { tone: 'ok', text: '' };
    if (snap.modelCards) {
      if (snap.modelState === 'ready') return { tone: 'ok', text: '' };
      if (snap.modelState === 'busy' || snap.modelState === 'idle') return { tone: 'run', text: '' };
      if (snap.modelState === 'needs' || snap.modelState === 'error') return { tone: 'bad', text: '' };
      return { tone: '', text: '' };
    }
    // 没有模型卡的 Agent（如 CodeAgent）：账号不可用时启动按钮灰掉，灯也跟着变红，原因在主区提示里。
    const acctNote = $('new-session-codeagent-account-note');
    if (snap.kind === 'codeagent' && acctNote && !acctNote.hidden && acctNote.textContent.trim() && submit?.disabled && !snap.submitting) return { tone: 'bad', text: '' };
    return { tone: 'ok', text: '' };
  }
  function paintTitle(snap) {
    const button = selectedButton();
    const kind = button?.dataset.kind || snap.kind;
    const meta = KIND_META[kind] || { name: snap.kindLabel, sub: '' };
    const logo = button?.querySelector('.ai-logo');
    const html = `${logo ? logo.outerHTML : ''}<div><h2>${esc(meta.name)}</h2><small>${esc(button?.dataset.ownCli || meta.sub)}</small></div>`;
    if (title.dataset.html !== html) { title.innerHTML = html; title.dataset.html = html; }
  }
  function paintStatus(snap) {
    if (!snap.dshImportAvailable) state.dshPreview = null;
    const button = selectedButton();
    const installState = button ? kindInstallState(button) : '';
    const missing = installState === 'missing', repair = installState === 'repair';
    const claim = state.connStatus?.claim;
    let tone = '', text = '', actions = '';
    // 跑在服务器上：本机没装也能建（用的是服务器上的 CodeAgent），不报「未安装」。
    if (missing && !snap.remote) {
      const name = (KIND_META[button.dataset.kind] || {}).name || snap.kindLabel;
      tone = 'bad'; text = `${name} 未安装。安装完成后即可启动。`;
      actions = `<button type="button" class="lc-f1-btn primary" data-f1-install="${esc(button.dataset.kind)}">安装</button>`;
    } else if (repair && !snap.remote) {
      const kind = button.dataset.kind, name = (KIND_META[kind] || {}).name || snap.kindLabel;
      const why = hxView.reasonLocal(button.dataset.harnessReason), plan = repairPlan(kind);
      if (button.dataset.f1Installing === '1') { tone = 'run'; text = `正在重新安装 ${name}，装好后自动检测…`; }
      else {
        tone = button.dataset.harness === 'broken' ? 'bad' : 'warn';
        // 原因先单独翻好再拼进来：整句交给界面翻译时，原因的句式会抢先匹配整句。
        text = why ? t('{0} 已安装，但需要处理：{1}。', name, why) : t('{0} 已安装，但需要处理。', name);
        if (plan === 'manual') text += t('请按官方说明重新安装，装好后点「重新检测」。');
        actions = `<button type="button" class="lc-f1-btn primary" data-f1-install="${esc(kind)}">${plan === 'manual' ? '重新检测' : plan === 'center' ? '查看并修复' : '重新安装'}</button>`;
      }
    } else if (!snap.remote && dirProblem(snap)) {
      // 目录无效时主界面直接说原因，并把「新建此目录」放出来（审查 P2）。
      const problem = dirProblem(snap);
      tone = 'bad'; text = problem.text;
      actions = problem.create ? '<button type="button" class="lc-f1-btn primary" data-f1-act="mkdir">新建此目录</button><button type="button" class="lc-f1-btn" data-f1-act="dir">选择其他目录</button>'
        : '<button type="button" class="lc-f1-btn primary" data-f1-act="dir">选择目录</button>';
    } else if (snap.kind === 'powershell') {
      tone = 'ok'; text = '系统终端：无需模型与权限配置，直接打开 PowerShell 窗口。';
    } else if (claim?.phase === 'run') {
      tone = 'run'; text = `正在配置免费模型（${claim.text || '处理中'}，已用 ${claim.seconds || 0} 秒）${state.queued ? ' · 已加入队列，就绪后自动启动' : '，期间可填写初始指令'}`;
    } else if (snap.modelNeedsZone && !snap.dshNeedsConnection) {
      // 选的就是公司模型、缺的是所在区域（选别的来源时 modelNeedsZone 为假，不拿区域当原因）。新用户的免费模型自动领取往往同时失败：先说区域和下一步，领取失败接在后面。
      const claimBad = claim?.phase === 'bad';
      tone = 'bad'; text = claimBad
        ? `还没识别出你所在的区域，公司模型暂时用不了。选好区域会自动重新连接；也可以在连接管理里改用部门 Key。免费模型也没领到：${String(claim.error || '原因未知').replace(/^免费模型获取失败：/, '').replace(/。+$/, '')}。`
        : '还没识别出你所在的区域，公司模型暂时用不了。选好区域会自动重新连接；也可以在连接管理里改用部门 Key 或免费模型。';
      actions = '<button type="button" class="lc-f1-btn primary" data-f1-act="zone">去选所在区域</button>'
        + `${claimBad ? '<button type="button" class="lc-f1-btn" data-f1-act="claim">重试领取</button>' : ''}<button type="button" class="lc-f1-btn" data-f1-act="conn">连接管理</button>`;
    } else if (claim?.phase === 'bad' && snap.modelCards && snap.modelState !== 'ready' && (!snap.dshImportAvailable || state.dshImportFailed)) {
      tone = 'bad'; text = `免费模型配置失败：${claim.error || '原因未知'}`;
      actions = '<button type="button" class="lc-f1-btn primary" data-f1-act="claim">重试</button><button type="button" class="lc-f1-btn" data-f1-act="conn">连接管理</button>';
    } else if (snap.dshImportAvailable && !state.dshImportFailed) {
      const route = state.dshPreview;
      text = route ? [route.baseURL, route.model, route.ref].join(' · ') : t('可检查 DSH 是否已配置接口，确认后再导入。');
      if (!route && claim?.phase === 'bad') {
        tone = 'bad'; text = `免费模型配置失败：${claim.error || '原因未知'}`;
      }
      actions = '<button type="button" class="lc-f1-btn primary" data-f1-act="dsh-import">'
        + esc(route ? t('导入接口和密钥') : t('查看 DSH 接口')) + '</button>'
        + (route ? '' : '<button type="button" class="lc-f1-btn" data-f1-act="claim">一键获取免费模型</button>')
        + '<button type="button" class="lc-f1-btn" data-f1-act="conn">连接管理</button>';
    } else if (snap.dshNeedsConnection || (snap.modelCards && snap.modelState === 'suggest')) {
      tone = ''; text = '暂无可用模型。可一键获取免费模型（W3 身份认证），或在连接管理中添加部门 Key / 自建服务。';
      actions = '<button type="button" class="lc-f1-btn primary" data-f1-act="claim">一键获取免费模型</button><button type="button" class="lc-f1-btn" data-f1-act="conn">连接管理</button>';
    } else if (snap.modelCards && ['needs', 'error'].includes(snap.modelState)) {
      tone = 'bad'; text = `${snap.modelLabel || '所选模型'}当前不可用：${snap.modelTip || '请检查连接'}`;
      actions = '<button type="button" class="lc-f1-btn" data-f1-act="conn">连接管理</button>';
    } else if (snap.modelCards && ['busy', 'idle'].includes(snap.modelState)) {
      tone = 'run'; text = `${snap.modelSource ? snap.modelSource + ' · ' : ''}${snap.modelLabel}：${snap.modelTip || '准备中，启动时自动就绪'}`;
    } else if (snap.modelCards && snap.modelState === 'ready' && snap.createFailed) {
      tone = 'bad'; text = '刚才没有创建成功，原因见下方提示。';
    } else if (snap.modelCards && snap.modelState === 'ready') {
      tone = 'ok'; text = `${snap.modelSource ? snap.modelSource + ' · ' : ''}${snap.modelLabel} 可用`;
    } else {
      for (const note of notes.children) note.classList.remove('lc-f1-quiet');
      status.hidden = true; status.dataset.html = ''; return;
    }
    status.hidden = false;
    // 未安装时原安装提示与状态行重复：只在安装进行中（按钮禁用、进度条在里面）时显示原提示。
    for (const note of notes.children) {
      const btn = note.querySelector('button[id$="-install"]');
      note.classList.toggle('lc-f1-quiet', !!((missing || repair) && btn && !btn.disabled));
    }
    let message = `<span class="lc-f1-status-text">${esc(text)}</span>`;
    if (coding && (tone === 'bad' || tone === 'warn') && text.length > 65) {
      const brief = /(?:没找到|找不到|未找到|未检测到)\s*CodeAgent/i.test(text)
        ? t('未找到 CodeAgent。请安装并登录，或在连接管理中选择其他可用来源。')
        : text.split(/[。；\n]/, 1)[0].slice(0, 44) + '…';
      message = `<details class="lc-f1-status-text lc-f1-reason"><summary>${esc(brief)} <span>${esc(t('详情'))}</span></summary><div>${esc(text)}</div></details>`;
    }
    const html = `<span class="lc-f1-dot ${tone}"></span>${message}${actions ? `<span class="lc-f1-status-acts">${actions}</span>` : ''}`;
    if (status.dataset.html !== html) { status.innerHTML = html; status.dataset.html = html; }
    status.dataset.tone = tone;
  }
  // 打开这个 Agent 的「公司模型」设置，直接停在「所在区域」下拉框。
  async function openZone() {
    await window.__companyApiOpen?.(wc().launchSnapshot().kind, undefined, { mode: 'proxy' });
    for (let i = 0; i < 40; i += 1) {
      const select = document.querySelector('[data-proxy-zone-select]');
      if (select) { select.scrollIntoView?.({ block: 'center' }); select.focus?.(); return; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  function dirProblem(snap) {
    const invalid = $('new-session-root-invalid');
    if (invalid && !invalid.hidden) {
      const reason = ($('new-session-root-invalid-text')?.textContent || '').trim();
      const create = $('new-session-root-create');
      return { text: reason || '默认工作目录当前不可用', create: !!(create && !create.hidden && !create.disabled) };
    }
    if (snap.workspaceMode === 'existing' && !snap.workspace) return { text: '尚未选择工作目录：请选择一个已有目录，或改用默认工作目录', create: false };
    return null;
  }
  function paintModel(snap) {
    const ps = snap.kind === 'powershell';
    const classic = isClassic();
    const sectionHidden = configSection?.hidden;
    const cards = !!(cardsWrap && !cardsWrap.hidden);
    const fieldShown = !!(modelField && !modelField.hidden);
    toToken.hidden = !classic;
    modelRow.r.hidden = ps || (!cards && !fieldShown);
    modelButton.hidden = !cards;
    sourceButton.hidden = !classic || !cards || !['claude', 'codex', 'deepseek-acp'].includes(snap.kind);
    restoreButton.hidden = !classic || sourceButton.hidden || !snap.companyPick?.once;
    sourceButton.disabled = restoreButton.disabled = !!wc().isBusy?.();
    if (cards) {
      const label = snap.modelLabel || '选择模型';
      const html = `<b>${esc(label)}</b>${snap.modelSource ? `<span class="lc-f1-src" data-src="${esc(snap.modelSource)}">${esc(snap.modelSource)}</span>` : ''}<small>${esc(snap.modelState === 'ready' || (coding && !status.hidden && ['needs', 'error'].includes(snap.modelState)) ? '' : snap.modelTip ? snap.modelTip.slice(0, 40) : '')}</small><span class="lc-f1-chev" aria-hidden="true">▾</span>`;
      if (modelButton.dataset.html !== html) { modelButton.innerHTML = html; modelButton.dataset.html = html; }
      modelButton.title = snap.modelTip || '';
      if (state.pop === 'model') filterModelPop();
    }
    moreButton.hidden = !classic || ps || (!!sectionHidden && !$('new-session-lead-section'));
    setDefault.hidden = !classic && (ps || snap.taskMode === 'native');
  }
  function paintAccountRow(snap) {
    if (isClassic()) { accountRow.r.hidden = true; return; }
    const ps = snap.kind === 'powershell';
    if (!ps && snap.taskMode !== 'native' && adv.open) adoptLead();
    const hasVisibleControl = ['new-session-account-field', 'new-session-codeagent-account-field', 'new-session-company-account-field', 'new-session-lead-section']
      .some(id => { const node = $(id); return !!(node && !node.hidden && node.style.display !== 'none'); });
    accountRow.r.hidden = ps || snap.taskMode === 'native' || !hasVisibleControl;
  }
  function paintDir(snap) {
    const mode = snap.workspaceMode;
    const tag = mode === 'scratch' ? '临时目录 · 与其他任务隔离' : mode === 'existing' ? '已选目录' : '默认工作目录';
    const path = snap.workspacePath || (mode === 'existing' ? '尚未选择' : '');
    const html = `<span class="lc-f1-folder" aria-hidden="true"></span><b>${esc(path)}</b><small>${esc(tag)}${snap.guard ? ' · 仅允许修改此目录内的文件' : ''}</small><span class="lc-f1-chev" aria-hidden="true">▾</span>`;
    if (dirButton.dataset.html !== html) { dirButton.innerHTML = html; dirButton.dataset.html = html; }
    dirButton.title = path;
    const invalid = $('new-session-root-invalid');
    dirButton.classList.toggle('bad', !!(invalid && !invalid.hidden) || (mode === 'existing' && !snap.workspace));
    // 选了服务器：目录用「运行在」下面的远端目录，本机工作目录这一行不显示。
    dirRow.r.hidden = !!snap.remote;
  }
  // 运行方式、权限模式画成分段按钮（公司版没有 C 布局的分段代理时由这里画；有就只改文字）。原下拉保留取值与 change 事件。
  function renderSeg(selectId, table) {
    const select = $(selectId);
    if (!select) return;
    const foreign = [...menu.querySelectorAll(`.lcc-seg[data-for="${selectId}"]`)].find(x => !x.classList.contains('lc-f1-seg'));
    let seg = select.parentElement.querySelector(`.lc-f1-seg[data-for="${selectId}"]`);
    if (foreign) { if (seg) seg.remove(); relabel(foreign, table); return; }
    const field = select.closest('.session-tuning-field');
    const options = [...select.options].filter(o => !o.hidden);
    const use = !(field && field.hidden) && options.length >= 1;
    select.classList.toggle('lc-f1-hidden', use);
    if (!use) { if (seg) seg.hidden = true; return; }
    if (!seg) { seg = el('div', 'lcc-seg lc-f1-seg', { role: 'radiogroup' }); seg.dataset.for = selectId; select.insertAdjacentElement('afterend', seg); }
    seg.hidden = false;
    seg.setAttribute('aria-label', field?.querySelector('span')?.textContent || '');
    // 选项集合不变时就地更新按钮（不重建节点）：重画若发生在按下与松开之间，重建会让这次点击落空（装了 CodeAgent 时重画频繁）。
    const values = options.map(o => o.value).join('|');
    if (seg.dataset.values !== values) {
      seg.innerHTML = options.map(o => `<button type="button" role="radio" data-lcc-value="${esc(o.value)}"></button>`).join('');
      seg.dataset.values = values;
    }
    const buttons = [...seg.querySelectorAll('[data-lcc-value]')];
    options.forEach((o, i) => {
      const b = buttons[i];
      const t = table[o.value] || [o.textContent.split(' · ')[0], ''];
      const reason = o.disabled && o.title ? '\n' + o.title : '';
      const checked = String(o.value === select.value);
      if (b.getAttribute('aria-checked') !== checked) b.setAttribute('aria-checked', checked);
      const off = !!(select.disabled || o.disabled);
      if (b.disabled !== off) b.disabled = off;
      const title = t[0] + (t[1] ? '：' + t[1] : '') + reason;
      if (b.title !== title) b.title = title;
      if (b.textContent !== t[0]) b.textContent = t[0];
    });
  }
  function relabel(seg, table) {
    for (const b of seg.querySelectorAll('[data-lcc-value]')) {
      const t = table[b.dataset.lccValue];
      if (!t) continue;
      const off = b.querySelector('small');
      if (b.dataset.f1Text !== t[0]) { b.textContent = t[0]; if (off) b.append(off); b.dataset.f1Text = t[0]; }
      b.title = `${t[0]}：${t[1]}`;
    }
  }
  function paintRunPerm(snap) {
    const ps = snap.kind === 'powershell';
    effortRow.r.hidden = ps || snap.taskMode === 'native' || !(effortFieldEl && !effortFieldEl.hidden);
    if (!effortRow.r.hidden) renderSeg('new-session-effort', EFFORT_TEXT);
    toolsRow.r.hidden = ps || !snap.codeagentTools;
    if (!toolsRow.r.hidden) {
      const busyNow = !!wc().isSubmitting?.();
      for (const b of toolsSeg.querySelectorAll('[data-f1-tools]')) {
        const on = String(b.dataset.f1Tools === snap.codeagentTools);
        if (b.getAttribute('aria-checked') !== on) b.setAttribute('aria-checked', on);
        if (b.disabled !== busyNow) b.disabled = busyNow;
      }
      const note = TOOLS_CHOICES.find(([value]) => value === snap.codeagentTools)?.[3] || '';
      if (toolsNote.textContent !== note) toolsNote.textContent = note;
    }
    const runVisible = !!(runField && !runField.hidden) || !!(runNote && !runNote.hidden && runNote.dataset.structuredRun);
    runRow.r.hidden = ps || !runVisible;
    renderSeg('new-session-run-mode', RUN_TEXT);
    // 远程不再是运行方式的一档（改成「运行在」一行）。
    for (const ghost of menu.querySelectorAll('.lc-f1-remote-ghost')) ghost.remove();
    const where = $('new-session-where');
    if (where && where.parentElement !== whereRow.c) whereRow.c.append(where);
    whereRow.r.hidden = ps || !where || where.hidden;
    const permVisible = !!(permField && !permField.hidden);
    permRow.r.hidden = ps || (!permVisible && mcpButton.hidden);
    renderSeg('new-session-permission', PERMISSION_TEXT);
  }
  function mcpProfiles() {
    const select = $('new-session-mcp');
    return select ? [...select.options].filter(o => !o.hidden).map(o => ({ value: o.value, disabled: o.disabled })) : [];
  }
  function paintMcpChip(snap) {
    const available = !!(mcpField && !mcpField.hidden) && mcpProfiles().length > 0;
    mcpButton.hidden = snap.kind === 'powershell';
    // 没有 MCP 档位的 Agent（如 CodeAgent）有 Hub 小工具可勾时，弹层照样能打开。
    const tools = hubTools.hasItems();
    mcpButton.disabled = !available && !tools;
    const value = snap.mcpProfile;
    const name = (available ? (MCP_TEXT[value]?.[0] || value || '不加载') : '跟随 Agent 配置') + (tools ? ` · Hub 小工具 ${hubTools.count() || '不加载'}` : '');
    const html = `<span class="lc-f1-puzzle" aria-hidden="true">🧩</span>MCP 工具 · ${esc(name)}${available || tools ? ' ▾' : ''}`;
    if (mcpButton.dataset.html !== html) { mcpButton.innerHTML = html; mcpButton.dataset.html = html; }
    mcpButton.title = available ? `MCP 工具为模型提供外部能力。当前：${MCP_TEXT[value]?.[1] || name}` : '该 Agent 使用自身的 MCP 配置；Hub 小工具（w3、OneBox、邮件等）默认不加载，可在这里勾选。';
  }
  function paintMcp() {
    const select = $('new-session-mcp');
    if (!select) return;
    const html = mcpProfiles().map(o => {
      const t = MCP_TEXT[o.value] || [o.value, ''];
      const on = select.value === o.value;
      return `<button type="button" class="lc-f1-mcp-item${on ? ' on' : ''}" role="radio" aria-checked="${on}" data-f1-mcp="${esc(o.value)}"${o.disabled ? ' disabled' : ''}><span class="lc-f1-radio" aria-hidden="true"></span><b>${esc(t[0])}</b><small>${esc(t[1])}</small></button>`;
    }).join('');
    if (mcpListEl.dataset.html !== html) { mcpListEl.innerHTML = html; mcpListEl.dataset.html = html; }
    const profiles = !!(mcpField && !mcpField.hidden) && mcpProfiles().length > 0;
    mcpHead.hidden = !profiles; mcpListEl.hidden = !profiles;
    // CodeAgent 卡片视图（共享 serve）不读每会话的 MCP 配置（复审#5）：勾选只在终端视图挂载，这里说清楚。
    const snap = wc().launchSnapshot ? wc().launchSnapshot() : null;
    const cardView = snap?.kind === 'codeagent' && (snap.runMode === 'serve' || snap.runMode === 'remote') && hubTools.hasItems();
    mcpCardNote.hidden = !cardView;
    mcpFoot.textContent = profiles ? 'Hub 小工具不占用以上档位。' : '这个 Agent 使用自身的 MCP 配置；上面只选 Hub 小工具。';
  }
  function paintRecent(snap) {
    const all = history.list(storage);
    const ps = snap.kind === 'powershell';
    const chips = all.slice(0, 3);
    recentRow.r.hidden = ps || chips.length < 1;
    const html = chips.map((r, i) => `<button type="button" class="lc-f1-rchip" data-f1-recent="${i}" title="${esc(history.describe(r, { full: true }))}">${esc(history.chipText(r))}</button>`).join('')
      + (all.length > 3 ? `<span class="lc-f1-rmore" title="共保存 ${all.length} 条最近配置（最多 ${history.LIMIT} 条）">共 ${all.length} 条</span>` : '');
    if (recentList.dataset.html !== html) { recentList.innerHTML = html; recentList.dataset.html = html; }
  }
  function paintPrompt(snap) {
    const raw = snap.taskMode === 'native';
    nativeHelp.r.hidden = !raw;
    promptRow.r.hidden = raw && !prompt.value.trim();
    if (raw) {
      const note = prompt.value.trim()
        ? '草稿不会发到终端。请清空后启动，或切回精简、标准继续编辑。'
        : 'CodeAgent 读取本机配置和项目规则，Hub 不追加指令或工具。启动和重开都进入新终端，原对话另行保留。';
      if (nativeText.textContent !== note) nativeText.textContent = note;
      promptRow.l.textContent = '待处理草稿';
      prompt.placeholder = '原生终端不代发初始指令';
      return;
    }
    const ps = snap.kind === 'powershell';
    promptRow.l.textContent = ps ? '启动命令' : '初始指令';
    prompt.placeholder = ps ? '可选。打开后执行的命令，如 git status' : '可选。启动后自动发送';
    prompt.setAttribute('aria-label', ps ? '启动命令' : '初始指令');
  }
  function isDefault(snap) {
    if (snap.companyPick?.once) return false;
    const def = defaultRecord(snap.kind);
    if (!def) return true;
    const lead = $('new-session-lead');
    const dirSame = (def.workspaceMode || 'default') === snap.workspaceMode
      && (snap.workspaceMode !== 'existing' || !def.workspace?.path || def.workspace.path === snap.workspace?.path);
    return (def.permission || '') === (snap.permission || '') && (def.mcpProfile || '') === (snap.mcpProfile || '') && (def.effort || '') === (snap.effort || '')
      && (def.taskMode || '') === (snap.taskMode || '')
      && (!def.model || def.model === snap.model) && dirSame
      && (!def.runMode || !snap.runMode || def.runMode === snap.runMode)
      && (!lead || (def.leadSid || '') === (lead.value || ''));
  }
  function paintBottom(snap) {
    const ps = snap.kind === 'powershell';
    const def = isDefault(snap);
    resetButton.classList.toggle('dim', def);
    resetButton.title = def ? '当前已是默认配置' : '恢复为默认配置（可撤销）';
    const lead = $('new-session-lead');
    const leadText = lead && lead.value && lead.selectedOptions[0] ? lead.selectedOptions[0].textContent : '独立会话';
    const acct = ['new-session-account', 'new-session-codeagent-account', 'new-session-company-account'].map(id => [$(id), $(id + '-field')])
      .filter(([s, f]) => s && f && !f.hidden && s.selectedOptions && s.selectedOptions[0] && s.value).map(([s]) => s)[0];
    // 正常状态（独立会话）不写；思考深度已是主区一行（收在「高级设置」里，改过会在开关后列出），这里不再重复（2026-12-16 精简）。
    const option = acct?.selectedOptions[0];
    const accountText = option?.textContent || '';
    let accountSummary = accountText.split(' · ')[0], accountTip = '';
    if (option?.dataset.accountInfo && !ps && snap.taskMode !== 'native') {
      let info;
      try { info = JSON.parse(option.dataset.accountInfo); } catch { /* 旧账号项仍使用原文 */ }
      if (info?.type === 'auto' && Number.isSafeInteger(info.available) && info.available >= 0) {
        accountSummary = t('自动挑号（{0} 个可用号）', info.available);
        accountTip = accountText;
      }
    }
    if (summary.title !== accountTip) summary.title = accountTip;
    const parts = ps ? [] : [lead && lead.value ? `负责人：${leadText}` : '', accountSummary].filter(Boolean);
    const text = snap.taskMode === 'native' ? '本机 CLI 默认账号、模型和权限 · 启动后在终端输入' : parts.join(' · ');
    if (summary.textContent !== text) summary.textContent = text;
    if (submit && !wc().isSubmitting?.()) {
      // WC 空闲时写 data-idle=1；排队文字由这里写并打标记。都不比对可见文字（英文界面会被翻译）。
      if (state.queued) { if (submit.dataset.f1Queued !== '1') { submit.innerHTML = '就绪后自动启动 ✓'; submit.dataset.f1Queued = '1'; } }
      else if ((submit.dataset.idle === '1' && submit.querySelector('small')?.textContent !== keyName()) || submit.dataset.f1Queued === '1') { submit.innerHTML = `启动 <small>${keyName()}</small>`; submit.dataset.f1Queued = ''; }
    }
  }
  // 每次打开启动中心重新记一次各 Agent 的运行方式（只用于「已改」摘要的比较）。
  state.runBase = {};
  window.addEventListener('launch-center:session-opened', () => { state.runBase = {}; state.dshPreview = null; state.dshImportFailed = false; });
  function runBase(snap) {
    if (!snap.runMode) return '';
    if (!(snap.kind in state.runBase)) state.runBase[snap.kind] = snap.runMode;
    return state.runBase[snap.kind];
  }
  function paintAdvanced(snap) {
    const folderSel = folderRow.r.querySelector('select');
    const folder = !folderRow.r.hidden && folderSel && folderSel.selectedIndex > 0 ? (folderSel.selectedOptions[0]?.textContent || '').trim() : '';
    const mcpShown = !!(mcpField && !mcpField.hidden) && mcpProfiles().length > 0;
    adv.paint(snap, defaultRecord(snap.kind), {
      prompt: prompt.value, exampleDraft: !!state.exampleDraft, hubTools: hubTools.count(), folder,
      // 运行方式的比较基准：CodeAgent 出厂是卡片；其他 Agent 没有出厂值，用这次打开启动中心时看到的值（审查 P1-4）。
      runDefault: snap.kind === 'codeagent' ? 'serve' : runBase(snap), savedDefault: !!readDefaults()[snap.kind],
      effortShown: !effortRow.r.hidden, toolsShown: !toolsRow.r.hidden, runShown: !runRow.r.hidden,
      permShown: !!(permField && !permField.hidden), mcpShown,
    });
  }
  function paintConnDot() {
    const s = state.connStatus;
    const dot = connLink.querySelector('[data-f1-conn-dot]');
    const tone = s ? (s.claim?.phase === 'run' ? 'run' : s.free === 'ok' || s.dept || s.own ? 'ok' : s.claim?.phase === 'bad' ? 'bad' : '') : '';
    dot.className = 'lc-f1-dot ' + tone;
    dot.title = s?.text || '';
  }
  const paint = guard('paint', () => {
    if (menu.style.display === 'none') return;
    const snap = wc().launchSnapshot ? wc().launchSnapshot() : null;
    if (!snap) return;
    if (state.lastKind && state.lastKind !== snap.kind) {
      // 初始指令与 PowerShell 启动命令不是一回事：在两者之间切换时清空，免得把一句话当命令执行（审查 P1-1）。
      if (state.lastKind === 'powershell' || snap.kind === 'powershell') { prompt.value = ''; state.exampleDraft = false; }
      if (state.queued && snap.kind !== state.queuedKind) { unqueue(); setNotice('已切换 Agent，排队的启动已取消'); }
    }
    state.lastKind = snap.kind;
    adoptLead({ mount: false });
    paintKinds(snap);
    paintTitle(snap);
    paintExamples?.({ ...snap, leadSid: $('new-session-lead')?.value || '' });
    paintStatus(snap);
    paintModel(snap);
    if (snap.taskMode === 'native' && state.pop && !['dir', 'folder'].includes(state.pop)) closePops();
    right.classList.toggle('lc-f1-native-ca', snap.taskMode === 'native');
    paintTaskMode(snap);
    paintDir(snap);
    paintMcpChip(snap);
    paintRunPerm(snap);
    paintRecent(snap);
    paintPrompt(snap);
    paintAccountRow(snap);
    paintBottom(snap);
    paintAdvanced(snap);
    paintConnDot();
    if (state.pop === 'mcp') paintMcp();
    if (state.pop) placePop(state.pop, popAnchor(state.pop));
    if (!state.opening) maybeAutoClaim(snap);
  });
  window.addEventListener('launch-center:painted', schedulePaint);
  left.addEventListener('mouseleave', schedulePaint);

  // 新用户（没有任何启动记录、暂无可用模型）第一次打开：自动开始配置免费模型，期间可填写指令，点启动会排队。
  function maybeAutoClaim(snap) {
    // 从首页或 Token 页直接进连接管理时，用户正在接自己的接口。保留主动领取和正常新建时的自动领取。
    if (state.view === 'conn' || snap.taskMode === 'native') return;
    // 已主动领过时保留结果（包括失败提示），让用户决定是否重试。
    if ((state.connStatus?.claim?.phase || 'idle') !== 'idle') return;
    if ((snap.dshImportAvailable && !state.dshImportFailed) || state.claimTried || !snap.modelCards || snap.modelState !== 'suggest' || history.list(storage).length) return;
    const conn = connView();
    if (!conn || typeof conn.claim !== 'function') return;
    state.claimTried = true;
    void conn.claim({ auto: true });
  }

  // ===== 交互 =====
  function setNotice(text, tone = '', undo = false) {
    clearTimeout(setNotice.timer);
    if (!text) { notice.hidden = true; notice.innerHTML = ''; return; }
    notice.hidden = false;
    notice.dataset.tone = tone;
    notice.innerHTML = `<span>${esc(text)}</span>${undo ? '<button type="button" class="lc-f1-link" id="lc-f1-undo">撤销</button>' : ''}<button type="button" class="lc-f1-x" data-f1-act="notice-x" aria-label="关闭提示">×</button>`;
    setNotice.timer = setTimeout(() => { notice.hidden = true; }, undo ? 8000 : 6000);
  }
  const readDefaults = () => history.readDefaults(storage);
  const modeNotice = snap => snap.taskMode ? ' · ' + taskModeLabel(snap.taskMode) : '';
  function defaultRecord(kind) {
    const saved = readDefaults()[kind];
    if (saved) return saved;
    try { return wc().factoryLaunchRecord ? wc().factoryLaunchRecord(kind) : null; } catch { return null; }
  }
  async function applyRecord(record, { quiet = false, keepWorkspace = false, cancelled } = {}) {
    const result = await wc().applyLaunchRecord(record, { keepWorkspace, cancelled });
    // 运行方式：只在当前 Agent 显示且记录里有值时改（改的是该 Agent 的全局运行方式，和手点一样）。
    if (result.ok && record.runMode && record.runMode !== 'remote') {
      const select = $('new-session-run-mode');
      if (select && runField && !runField.hidden && !select.disabled && select.value !== record.runMode && [...select.options].some(o => o.value === record.runMode && !o.hidden && !o.disabled)) {
        select.value = record.runMode;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    // 记录里没有负责人（最近配置会剔除空值）就是独立会话：清回「无」（审查 P1-3）。
    if (result.ok) {
      const lead = $('new-session-lead');
      const want = record.leadSid || '';
      if (lead && lead.value !== want && [...lead.options].some(o => o.value === want)) { lead.value = want; lead.dispatchEvent(new Event('change', { bubbles: true })); }
    }
    if (!quiet && result.notes && result.notes.length) setNotice(result.notes.join('；'), 'warn');
    schedulePaint();
    return result;
  }
  async function resetDefaults() {
    const snap = wc().launchSnapshot();
    if (isDefault(snap)) { setNotice('当前已是默认配置'); return; }
    state.undo = { ...snap, at: Date.now() };
    if (snap.companyPick?.once) wc().restoreSourcePick?.();
    const def = { ...defaultRecord(snap.kind), kind: snap.kind };
    const result = await applyRecord(def, { quiet: true });
    // 等待期间关窗或重开：这次恢复作废，不在新窗口留旧窗口的撤销（345 复核 P1）。
    if (result.stale) { state.undo = null; return; }
    const after = wc().launchSnapshot();
    const keep = def.model && after.model !== def.model ? '（默认模型当前不可用，保留当前模型）' : '';
    setNotice(`已恢复默认：${after.modelLabel || '默认模型'}${keep}${modeNotice(after)} · ${after.permissionLabel ? (PERMISSION_TEXT[after.permission]?.[0] || after.permissionLabel) : '—'} · MCP ${MCP_TEXT[after.mcpProfile]?.[0] || '—'}${result.notes?.length ? '；' + result.notes.join('；') : ''}`, '', true);
  }
  async function undoReset() {
    const snap = state.undo;
    state.undo = null;
    if (!snap) return;
    const result = await applyRecord({ ...snap, modelTouched: true }, { quiet: true });
    if (result?.stale) return;
    setNotice('已撤销恢复默认');
  }
  async function saveDefault() {
    const snap = wc().launchSnapshot();
    if (snap.taskMode === 'native') { closePops(); return; }
    const all = readDefaults();
    all[snap.kind] = history.clean({ ...snap, leadSid: $('new-session-lead')?.value || '' });
    try { storage.setItem(history.DEFAULTS_KEY, JSON.stringify(all)); } catch { /* ignore */ }
    closePops();
    setNotice(`已设为默认：${snap.modelLabel || '默认模型'}${modeNotice(snap)} · ${PERMISSION_TEXT[snap.permission]?.[0] || '—'} · MCP ${MCP_TEXT[snap.mcpProfile]?.[0] || '—'}`);
    schedulePaint();
    let saved = null;
    try { saved = await wc().saveLaunchDefaults?.(); } catch (error) { saved = { ok: false, error: error.message }; }
    if (saved && saved.ok === false) setNotice(`已设为本机启动默认；同步默认模型失败：${saved.error || '原因未知'}`, 'warn');
  }
  // 装了但用不了的怎么修（按钮文字和点击动作都照这个走，不许点了没反应）：
  //   inline 就地安装按钮（pi 的 Node 太低时有）；reinstall 直接重装（Kimi 损坏时就地按钮是藏着的）；
  //   manual Hub 装不了，只能用户自己重装（Antigravity），这里负责重新检测；center 打开体检里这一项，原因和修复按钮都在那里。
  function repairPlan(kind) {
    if (kind === 'gemini') return 'manual';
    const inline = $(`new-session-${kind}-install`);
    if (inline && !inline.hidden) return 'inline';
    return kind === 'kimi' ? 'reinstall' : 'center';
  }
  // 重新检测一家，把结果说出来；能用了返回 true。
  async function recheckKind(kind, name) {
    const result = await ipcRenderer.invoke('harness:locate', { id: hxView.KIND_TO_ID[kind], fresh: true }).catch(error => ({ verdict: '', reason: error.message }));
    const ok = result?.verdict === 'ok', why = hxView.reasonLocal(result?.reason);
    if (ok) setNotice(t('{0} 能用了', name)); else setNotice(why ? t('{0} 还是用不了：{1}', name, why) : t('{0} 还是用不了', name), 'warn');
    schedulePaint();
    return ok;
  }
  function startRepair(kind, button) {
    const plan = repairPlan(kind), name = (KIND_META[kind] || {}).name || kind;
    if (plan === 'center') {
      if (!window.__envCheck?.open) return false;
      void window.__envCheck.open({ focus: hxView.KIND_TO_ID[kind] });
      return true;
    }
    if (plan === 'inline') return false;
    if (!button.classList.contains('selected')) button.click(); // Kimi、Antigravity 坏了也能选中（company-api-settings.js 不拦），状态行才看得见
    if (button.dataset.f1Installing === '1') return true;
    if (plan === 'manual') { setNotice(t('正在重新检测 {0}…', name)); void recheckKind(kind, name); return true; }
    if (!wc().installKimiFromLaunch) return false;
    button.dataset.f1Installing = '1'; schedulePaint();
    // 没装成的原因由安装流程自己报；装成了再检测一次，仍用不了要说清楚。
    void Promise.resolve(wc().installKimiFromLaunch()).then(ok => (ok ? recheckKind(kind, name) : null)).finally(() => { delete button.dataset.f1Installing; schedulePaint(); });
    return true;
  }
  function startInstall(kind) {
    const button = menu.querySelector(`.new-session-option[data-kind="${CSS.escape(kind)}"]`);
    if (!button) return;
    if (kindInstallState(button) === 'repair' && startRepair(kind, button)) return;
    if (!button.classList.contains('selected')) button.click();
    const inline = $(`new-session-${kind}-install`);
    if (inline && !inline.hidden && !inline.disabled) {
      button.dataset.f1Installing = '1';
      inline.click();
      const watch = setInterval(() => {
        if (!inline.disabled || !button.isConnected) { clearInterval(watch); installWatches.delete(watch); delete button.dataset.f1Installing; schedulePaint(); }
      }, 500);
      installWatches.add(watch);
      schedulePaint();
      return;
    }
    // Claude Code / Codex / DSH：点卡片会打开现有一键安装窗（company-api-settings.js 拦截）；CodeAgent：启动按钮显示安装说明。
    if (kind === 'codeagent') { submit?.click(); return; }
    if (['claude', 'codex', 'deepseek'].includes(kind)) { if (button.classList.contains('selected')) button.click(); return; }
    // 其余几家（Kimi、Qwen 等）没有就地安装按钮：安装状态还在检查时说明并重查；Antigravity 等没有一键安装的给出原因（审查 P1-6）。
    const name = (KIND_META[kind] || {}).name || kind;
    if (inline && inline.disabled) { setNotice(`${name} 正在安装，请稍候`); return; }
    if (PROBE_KINDS.includes(kind)) {
      setNotice(`正在检查 ${name} 的安装状态…`);
      void Promise.resolve(wc().loadModelCatalog?.(kind)).then(() => {
        const again = $(`new-session-${kind}-install`);
        if (again && !again.hidden && !again.disabled) startInstall(kind);
        else { setNotice(''); schedulePaint(); }
      }, error => setNotice(`${name} 安装状态检查失败：${error?.message || '原因未知'}`, 'error'));
      return;
    }
    setNotice(`${name} 暂不支持一键安装，请按其官方说明安装后重新打开启动中心`, 'warn');
  }

  // 启动：先关弹层；免费模型配置中就排队，就绪后自动启动。
  const busy = () => !!(wc().isBusy ? wc().isBusy() : wc().isSubmitting?.());
  // 忙过又闲了 → 这次已结束；一直没忙起来（如校验没过、停在面板上）1.5 秒后放开。定时器只负责到点重画，挡不挡点击看 lockHeld() 现算。
  function releaseLock() { if (!state.lock) return; clearInterval(state.lock.timer); state.lock = null; state.sentPrompt = null; schedulePaint(); }
  function lockHeld() {
    const verdict = launchLockState(state.lock, busy(), Date.now());
    if (verdict === 'release') releaseLock();
    return verdict === 'held';
  }
  function lockLaunch() {
    if (state.lock) return;
    const lock = state.lock = { started: Date.now(), seenBusy: busy(), timer: null };
    // 点「创建」这一刻就把初始指令定下来：创建途中关掉重开、在新面板里写了下一条，也不会把新写的发给这一个会话、或把这一条丢掉（审查，12-16；原有问题）。
    state.sentPrompt = { text: prompt.value.trim(), gen: state.panelGen, kind: wc().launchSnapshot?.()?.kind || '', homeTask: state.homeTask };
    lock.timer = setInterval(lockHeld, 100);
    // 这次点击派发完（提交函数已同步跑完第一段）就看一眼：忙起来了记下；没忙起来（校验没过、同步早退）立刻放锁，
    // 免得接下来 1.5 秒内改好再点被静默吞掉（审查 P1，12-16）。用 setTimeout 而不是微任务：微任务会在冒泡阶段的提交函数之前跑。
    setTimeout(() => { if (state.lock !== lock) return; if (busy()) lock.seenBusy = true; else releaseLock(); }, 0);
  }
  // 按钮禁用时浏览器不派发点击：说一声，不静默没反应（审查 P1-2，12-16）。
  function pass() {
    if (submit?.disabled) { setNotice('当前配置还不能启动，请按提示处理后再点「创建」', 'warn'); schedulePaint(); return false; }
    state.passThrough = true; try { submit?.click(); } finally { state.passThrough = false; }
    return true;
  }
  async function launch() {
    if (busy() || lockHeld()) return;
    closePops();
    const claim = state.connStatus?.claim;
    const snap = wc().launchSnapshot();
    if (snap.taskMode === 'native') { unqueue(); pass(); return; }
    if (claim?.phase === 'run' && snap.modelCards && snap.modelState !== 'ready') {
      queue(snap.kind);
      setNotice('已加入队列，模型就绪后自动启动');
      schedulePaint();
      return;
    }
    if (snap.dshNeedsConnection && connView()) { unqueue(); showView('conn'); return; }
    if (snap.modelCards && snap.modelState === 'suggest') {
      const conn = connView();
      if (conn && typeof conn.claim === 'function') {
        queue(snap.kind);
        setNotice('暂无可用模型：正在配置免费模型，就绪后自动启动');
        void Promise.resolve(conn.claim({ auto: false })).then(r => {
          if (state.queued && r && r.ok === false) { unqueue(); setNotice(`排队的启动已取消：${r.error || '免费模型配置失败'}`, 'error'); schedulePaint(); }
        }, () => { if (state.queued) { unqueue(); schedulePaint(); } });
        schedulePaint();
        return;
      }
    }
    pass();
  }
  // 排队启动：记下排队时的 Agent（切走就取消），2 分钟没就绪自动取消并说明（审查 P1-6）。
  function queue(kind) {
    state.queued = true;
    state.queuedKind = kind;
    clearTimeout(state.queueTimer);
    state.queueTimer = setTimeout(() => { if (state.queued) { unqueue(); setNotice('排队的启动已取消：等待模型就绪超过 2 分钟，请在连接管理中检查后重试', 'error'); schedulePaint(); } }, 120000);
  }
  function unqueue() { state.queued = false; state.queuedKind = ''; clearTimeout(state.queueTimer); state.queueTimer = null; }
  async function runQueued() {
    if (!state.queued) return;
    const snap = wc().launchSnapshot();
    if (snap.kind !== state.queuedKind) { unqueue(); setNotice('已切换 Agent，排队的启动已取消'); schedulePaint(); return; }
    if (snap.modelCards && snap.modelState !== 'ready' && snap.modelState !== 'idle') return;
    unqueue();
    pass();
  }

  // 从会话栏图标点了没装的 Agent：打开启动中心、选中它并开始安装；15 分钟内装好、期间没有另开别的会话，就自动开始会话。
  let installWait = null;
  const PREP_LIMIT_MS = 30000;
  function installKind(kind) {
    clearInterval(installWait);
    if (menu.style.display === 'none') launchCenter?.open?.('session'); else launchCenter?.selectIntent?.('session', { focus: false });
    startInstall(kind);
    if (api.kindState(kind) === 'repair' && api.repairPlan?.(kind) === 'manual') return; // Hub 修不了的，不承诺修好后替他开会话
    // 用户把启动中心和安装窗都关了、或换选了别的 Agent，就是不想等了：不再替他开会话。
    // Claude Code / Codex / DSH 没装时点卡片只弹安装窗、不切选中项，所以拿「开始安装时选着谁」比，不拿要装的比。
    const picked = wc().launchSnapshot().kind;
    const gaveUp = () => { const now = wc().launchSnapshot().kind; return (menu.style.display === 'none' && !blockingLayerOpen()) || (!sameKind(now, picked) && !sameKind(now, kind)); };
    const created = state.createdCount, end = Date.now() + 15 * 60000;
    installWait = setInterval(() => {
      if (Date.now() > end || state.createdCount !== created || gaveUp()) { clearInterval(installWait); return; }
      if (['missing', 'repair'].includes(api.kindState(kind)) || blockingLayerOpen() || busy() || lockHeld()) return;
      clearInterval(installWait);
      void quickStart(kind);
    }, 1000);
  }
  // 这个 Agent 上次的配置；没用过就用默认配置。kind 为空 = 不分 Agent 的上一次（Ctrl+Shift+N）。
  const sameKind = (a, b) => normalizeKind(a) === normalizeKind(b);
  function recordFor(kind) {
    if (!kind) return history.last(storage);
    const launchKind = kind === 'deepseek' ? 'deepseek-acp' : kind; // 图标和按钮叫 deepseek，建会话、存默认配置都用 deepseek-acp
    return history.list(storage).find(r => sameKind(r.kind, kind)) || { ...(defaultRecord(launchKind) || {}), kind: launchKind, neverUsed: true };
  }
  // waitMs：会话栏快捷图标用，等到会话真的建好（或确定停下来要用户处理）才返回。
  // 主页输入只借用这次新建的初始指令。用户关窗、接手、或者切到原生终端时都不代发。
  function useHomeTask(task, edit = false) {
    const snap = wc().launchSnapshot();
    if (!task || !sameKind(snap.kind, task.kind) || snap.kind === 'powershell' || snap.taskMode === 'native') return false;
    if (task.text) {
      prompt.value = task.text;
      state.exampleDraft = false;
      state.homeTask = task;
    }
    if (edit && (task.text || task.permissions)) adv.setOpen(true);
    paint();
    return true;
  }
  async function quickStart(kind = '', { waitMs = 0, homeTask = null } = {}) {
    const last = recordFor(kind);
    const createdBefore = state.createdCount;
    if (!last) { toast('暂无上次配置，首次启动后可用', 'info'); return null; }
    // 一串连按只算一次：同一个 Agent 2 秒内的再次触发忽略（会话可能已建好、启动锁已放开）；换了 Agent 不算连按。
    const repeat = sameKind(state.quickKind || '', last.kind);
    if (repeat && Date.now() - (state.quickAt || 0) < 2000) return null;
    if (state.quickBusy || lockHeld() || busy()) {
      toast('上一个会话还在创建，等它建好再点', 'info');
      return null;
    }
    state.quickAt = Date.now();
    state.quickKind = last.kind;
    state.quickBusy = true;
    // 读模型清单、查工作目录可能一直没有回音（断网、网络盘掉线）：到时限就停下说明，不让图标一直转、窗口一直不露面。
    let prepTimer = null, prepExpired = false, takeOver = null;
    try {
      if (menu.style.display === 'none') launchCenter?.open?.('session', homeTask ? { kind: homeTask.kind } : undefined);
      else launchCenter?.selectIntent?.('session', { focus: false });
      // 这一次快速启动只对当前这一面板有效：等待期间用户关掉、重开启动中心、切到别的页签或换了 Agent，就不再替他点「创建」（审查 P1，12-16）。
      const gen = state.panelGen;
      const stale = () => state.panelGen !== gen || menu.style.display === 'none';
      // 从主页点发送后，先把提问带到面板。选区、补连接或读取配置失败时仍能编辑。
      const prefilled = homeTask && useHomeTask(homeTask, true);
      const settle = async () => { for (const end = Date.now() + 10000; wc().isSettling?.() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 50)); return !wc().isSettling?.(); };
      // 用户刚手动改了运行方式还没存完：先等它存完，否则下拉框禁用、套不回上次的运行方式。
      if (!await settle()) { setNotice('运行方式或账号还在保存，请稍候再按快速启动', 'warn'); return null; }
      if (stale()) return null;
      const result = await Promise.race([applyRecord(last, { quiet: true, cancelled: () => prepExpired }),
        new Promise(resolve => {
          prepTimer = setTimeout(() => { prepExpired = true; resolve({ expired: true }); }, PREP_LIMIT_MS);
          // 窗口看得见时用户自己动手选了，就不再套上次配置、也不替他点「创建」（光按 Ctrl、Shift 不算）。
          takeOver = event => { if (['Control', 'Shift', 'Alt', 'Meta'].includes(event.key) || document.documentElement.dataset.quickLaunching) return; prepExpired = true; if (!stale()) setNotice('已停止自动启动，选好后点「创建」'); resolve({ taken: true }); };
          menu.addEventListener('pointerdown', takeOver, true); menu.addEventListener('keydown', takeOver, true);
        })]);
      clearTimeout(prepTimer);
      if (result.taken) return null;
      if (result.expired) {
        if (!stale()) setNotice('读取模型清单或工作目录超过 30 秒没有回应，本次未启动；请检查网络或换个工作目录，再点「创建」', 'error');
        return null;
      }
      if (result.stale || stale()) return null; // 窗口已关或重开：这次快速启动作废，不在新窗口里报错
      if (homeTask && !prefilled && !prepExpired && !prompt.value) useHomeTask(homeTask, true);
      if (!result.ok) {
        // 缺区域：状态行一直写着原因和「去选所在区域」，不再叠一条 6 秒就消失的提示。
        if (result.needZone) { if (state.view === 'conn') showView('start'); schedulePaint(); return null; }
        if (result.needConn) showView('conn');
        setNotice(result.notes?.join('；') || '上次配置当前不可用，请检查后再启动', 'error');
        return null;
      }
      if (result.notes?.length) toast(result.notes.join('；'), 'warn');
      // 套回配置时运行方式、账号可能还在异步保存，期间「创建」按钮禁用、点了不生效：等存完再启动，最多 10 秒（审查 P1-2，12-16）。
      const settled = await settle();
      if (prepExpired || stale() || !sameKind(wc().launchSnapshot().kind, last.kind)) return null;
      if (!settled) { setNotice('运行方式或账号还在保存，请稍候再点「创建」', 'warn'); return null; }
      // 保存失败会回滚成原来的运行方式：不能按回滚后的方式悄悄建会话，留住报错让用户决定（审查 P1，12-16）。
      const runSel = $('new-session-run-mode');
      if (last.runMode && last.runMode !== 'remote' && runField && !runField.hidden && runSel && runSel.value !== last.runMode) {
        setNotice('没能切回上次的运行方式，本次未启动；请检查运行方式后再点「创建」', 'error');
        return null;
      }
      const before = state.createdCount;
      if (homeTask && (prompt.value.trim() !== homeTask.text || !useHomeTask(homeTask))) {
        setNotice('当前启动方式不接收主页提问。内容仍在主页，请选择 AI 会话。', 'warn');
        return null;
      }
      await launch();
      if (!waitMs) return before;
      // 排队等模型、校验没过停在面板上：都不再等，让调用方把窗口露出来。
      await new Promise(resolve => setTimeout(resolve, 50));
      for (const end = Date.now() + waitMs; Date.now() < end && state.createdCount === createdBefore && !state.queued && (busy() || lockHeld());) await new Promise(resolve => setTimeout(resolve, 100));
      return { created: state.createdCount > createdBefore };
    } finally {
      clearTimeout(prepTimer);
      if (takeOver) { menu.removeEventListener('pointerdown', takeOver, true); menu.removeEventListener('keydown', takeOver, true); }
      state.quickBusy = false;
      schedulePaint();
    }
  }

  // 建成后：记入最近配置；有初始指令就发出去（CLI 未就绪时重试，仍失败则填进输入框并说明）。
  state.createdCount = 0;
  window.addEventListener('launch-center:created', event => {
    const { session, record } = event.detail || {};
    state.createdCount += 1;
    // PowerShell 的初始指令会作为命令执行，绝不能转发原生终端的 AI 草稿。
    if (record?.taskMode === 'native') return;
    const labels = {
      permissionLabel: record?.permission ? (PERMISSION_TEXT[record.permission]?.[0] || record.permissionLabel) : '',
      mcpLabel: record?.mcpProfile ? `MCP ${MCP_TEXT[record.mcpProfile]?.[0] || record.mcpLabel}` : '',
      kindLabel: (KIND_META[record?.kind === 'deepseek-acp' ? 'deepseek' : record?.kind] || {}).name || record?.kindLabel,
    };
    try { history.add(storage, { ...record, ...labels, at: Date.now() }); } catch (error) { errors.push('history: ' + error.message); }
    const frozen = state.sentPrompt; state.sentPrompt = null;
    // 没有点创建时冻结的指令（旧路径）且建好时窗口已换成新的一次：初始指令框里是新窗口的内容，不发给这个会话、也不清掉（2026-12-13）。
    if (!frozen && event.detail?.staleWindow) return;
    // 冻结的指令只发给点「创建」时选的那个 Agent：途中换成 PowerShell 等别的 Agent，绝不能把 AI 指令当命令执行（复核 P0，12-16）。
    const text = frozen ? ((frozen.kind === 'powershell') !== (session?.kind === 'powershell') ? '' : frozen.text) : prompt.value.trim();
    // 只清这一次的面板；用户已经重开、在新面板里写的下一条留着——哪怕和这次写的一字不差（审查 P1，12-16）。
    // 窗口换没换以控制器给的 staleWindow 为准（建成时先关面板，panelGen 已变，不能拿它判断）。
    if (!event.detail?.staleWindow) prompt.value = '';
    if (session?.id && text) {
      const task = frozen ? frozen.homeTask : (!event.detail?.staleWindow && state.homeTask);
      void sendInitial(session, text, task && text === task.text && session.kind !== 'powershell' ? task : null);
    }
    if (!event.detail?.staleWindow) state.homeTask = null;
  });
  async function sendInitial(session, text, homeTask) {
    const sent = window.__launchF1Sent = window.__launchF1Sent || new Set();
    sent.add(session.id);
    // PowerShell 的「启动命令」：终端起来后直接写进去执行（PowerShell 没有 AI 输入框的就绪信号）。
    if (session.kind === 'powershell') {
      await new Promise(r => setTimeout(r, 1500));
      try { ipcRenderer.send('terminal-input', { sessionId: session.id, data: text.replace(/\r?\n/g, '\r') + '\r' }); }
      catch (error) { toast(`启动命令未执行：${error.message}`, 'warn'); }
      return;
    }
    const crypto = require('node:crypto');
    const id = crypto.randomUUID();
    let result = null;
    try { result = await ipcRenderer.invoke('session:send-prompt', { sessionId: session.id, text, clientSubmissionId: id, waitForCliReady: true }); }
    catch (error) { result = { ok: false, notSent: true, message: error.message }; }
    if (result?.ok) { homeTask?.accepted(); return; }
    if (result && !result.notSent) { toast(`初始指令提交结果未确认：${result.message || '请在会话中核对'}`, 'warn'); return; }
    // 没发出去：填进该会话输入框，不丢内容。
    let tries = 0;
    const fill = () => {
      const input = document.querySelector(`.floating-input-bar[data-session-id="${CSS.escape(session.id)}"] .floating-input-box`);
      if (!input) { if (++tries < 40) setTimeout(fill, 250); return; }
      if (!input.textContent.trim()) { input.textContent = text; input.dispatchEvent(new Event('input', { bubbles: true })); }
    };
    fill();
    toast(`初始指令未发送（${result?.message || 'Agent 尚未就绪'}），已填入输入框，确认后按 ${keyName()} 发送`, 'warn');
  }

  right.addEventListener('click', guard('click', event => {
    const t = event.target;
    // 挪出配置区的分段按钮（运行方式、权限）：与 launch-config-layout.js 同一做法，替你选中并发出 change。
    const seg = t.closest('.lcc-seg [data-lcc-value]');
    if (seg && !seg.closest('#new-session-config-section')) {
      const select = $(seg.closest('.lcc-seg').dataset.for);
      if (select && !seg.disabled && !select.disabled && select.value !== seg.dataset.lccValue) { select.value = seg.dataset.lccValue; select.dispatchEvent(new Event('change', { bubbles: true })); }
      return;
    }
    const mcp = t.closest('[data-f1-mcp]');
    if (mcp && !mcp.disabled) { const select = $('new-session-mcp'); if (select && select.value !== mcp.dataset.f1Mcp) { select.value = mcp.dataset.f1Mcp; select.dispatchEvent(new Event('change', { bubbles: true })); } paintMcp(); return; }
    const recent = t.closest('[data-f1-recent]');
    if (recent) { const record = history.list(storage)[Number(recent.dataset.f1Recent)]; if (record) void applyRecord(record).then(r => { if (r.ok && !r.notes?.length) setNotice(`已应用该配置，按 ${keyName()} 启动`); }); return; }
    const act = t.closest('[data-f1-act]');
    if (act) {
      const a = act.dataset.f1Act;
      if (a === 'dsh-import') {
        if (state.dshImportBusy || event.detail > 1 || (state.dshPreview && Date.now() < state.dshConfirmAt)) return;
        state.dshImportBusy = true;
        state.claimTried = true;
        const approved = state.dshPreview;
        void wc().importDshRoute(approved).catch(() => null).then(result => {
          state.dshImportBusy = false;
          state.dshPreview = result?.preview;
          state.dshConfirmAt = Date.now() + 600;
          state.dshImportFailed = !result?.ok;
          if (!result?.ok) setNotice('无法导入 DSH 接口，请在连接管理中手动配置。', 'error');
          else if (result.refreshFailed) setNotice('接口已保存，请重新打开启动中心。', 'warn');
          else if (approved) setNotice('已导入 DSH 接口。');
          schedulePaint();
        });
        return;
      }
      if (a === 'conn') { closePops(); showView('conn'); return; }
      if (a === 'zone') { closePops(); void openZone(); return; }
      if (a === 'token') {
        closePops();
        launchCenter?.close?.();
        if (typeof window.__hubTokenOpen === 'function') window.__hubTokenOpen('overview');
        else document.getElementById('btn-rail-accounts')?.click();
        return;
      }
      if (a === 'claim') { const conn = connView(); if (conn?.claim) void conn.claim({ auto: false }); else showView('conn'); return; }
      if (a === 'mkdir') { $('new-session-root-create')?.click(); return; }
      if (a === 'dir') { openPop('dir', dirButton); return; }
    }
    const install = t.closest('[data-f1-install]');
    if (install) { startInstall(install.dataset.f1Install); return; }
    if (t.closest('#lc-f1-model')) { openPop('model', modelButton); return; }
    if (t.closest('#lc-f1-dir')) { openPop('dir', dirButton); return; }
    if (t.closest('#lc-f1-mcp')) { if (!mcpButton.disabled) openPop('mcp', mcpButton); return; }
    if (t.closest('#lc-f1-setdefault')) { saveDefault(); return; }
  }));
  // 选了模型卡 / 工作目录项后收起弹层。用捕获阶段判断：卡片点击后列表会重画，冒泡时目标已脱离弹层、判断会落空，弹层就一直挡在下面几行上。
  modelPop.addEventListener('click', event => {
    const card = event.target.closest('.session-model-card');
    if (card && !['more', 'gw-setup'].includes(card.dataset.modelCard)) setTimeout(closePops, 0);
  }, true);
  dirPop.addEventListener('click', event => {
    if (event.target.closest('.session-recent-item, [data-project-path], [data-recommended-path], .session-workspace-choice:not([data-workspace-mode="existing"])')) setTimeout(closePops, 0);
  }, true);
  left.addEventListener('click', guard('left-click', event => {
    const install = event.target.closest('[data-f1-install]');
    if (install) { event.preventDefault(); event.stopPropagation(); startInstall(install.dataset.f1Install); return; }
    if (event.target.closest('#lc-f1-conn-link')) { showView(state.view === 'conn' ? 'start' : 'conn'); return; }
    if (event.target.closest('.new-session-option') && state.view === 'conn') showView('start');
  }), true);
  footer.addEventListener('click', guard('footer-click', event => {
    const t = event.target;
    if (t.closest('#lc-f1-more')) { openPop('more', moreButton); return; }
    if (t.closest('#lc-f1-reset')) { void resetDefaults(); return; }
    if (t.closest('#lc-f1-undo')) { void undoReset(); return; }
    if (t.closest('[data-f1-act="notice-x"]')) { setNotice(''); return; }
  }));
  // 启动按钮：免费模型配置中排队；其余交给原逻辑。捕获阶段拦一次，防止连点重复建。
  submit?.addEventListener('click', event => {
    // 同一次启动还没结束：吞掉这次点击（防连点、Enter 与快捷键叠加重复建）。
    if (lockHeld() || busy()) { event.stopImmediatePropagation(); return; }
    if (state.passThrough) { lockLaunch(); return; }
    const claim = state.connStatus?.claim;
    const snap = wc().launchSnapshot?.();
    if (snap?.dshNeedsConnection && connView()) { event.stopImmediatePropagation(); void launch(); return; }
    if (snap && snap.modelCards && snap.modelState !== 'ready' && (claim?.phase === 'run' || (snap.modelState === 'suggest' && connView()?.claim))) {
      event.stopImmediatePropagation();
      void launch();
      return;
    }
    lockLaunch();
  }, true);

  // 键盘：Alt+1～4 切 Tab；Enter 启动（初始指令里 Shift+Enter 换行）；Ctrl+Shift+N 按上次配置启动（全局）；Esc 先关弹层。
  menu.addEventListener('keydown', guard('keydown', event => {
    if (event.key === 'Escape' && state.pop) { event.preventDefault(); event.stopPropagation(); closePops(); return; }
    if (event.key === 'Escape' && state.view === 'conn' && !event.target.closest('dialog')) { event.preventDefault(); event.stopPropagation(); showView('start'); return; }
    if (panel.hidden || state.view !== 'start') return;
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.isComposing) {
      const target = event.target;
      const inPrompt = target === prompt;
      // 设置成「回车换行」的人，在初始指令里按回车也是换行，Ctrl+回车才启动
      const keys = require('./composer-enter-key');
      if (inPrompt && !keys.isSendKey(event, keys.readMode(storage))) return;
      const onKind = target.closest && target.closest('.new-session-option');
      if (inPrompt || onKind || target === menu || target === document.body || event.ctrlKey) {
        event.preventDefault();
        void launch();
      }
    }
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && event.target.closest && event.target.closest('.new-session-option')) {
      const list = [...left.querySelectorAll('.new-session-option')].filter(b => !b.disabled && !b.hidden && b.offsetParent !== null);
      const i = list.indexOf(event.target.closest('.new-session-option'));
      const next = list[(i + (event.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length];
      if (next) { event.preventDefault(); next.focus(); if (!['missing', 'repair'].includes(kindInstallState(next))) next.click(); }
    }
  }), true);
  // 启动中心之上还盖着别的对话框（<dialog>）或模态层（成员详细配置、设置、命令面板）：快捷键不在它背后动作。
  const visible = id => { const node = document.getElementById(id); return !!(node && !node.hidden && node.style.display !== 'none' && node.getClientRects().length); };
  const blockingLayerOpen = () => [...document.querySelectorAll('dialog[open]')].some(d => !d.contains(menu))
    || ['member-detail-modal', 'group-member-dialog', 'config-modal', 'hub-cmdk-overlay'].some(visible);
  window.LaunchBlockingLayerOpen = blockingLayerOpen;
  document.addEventListener('keydown', event => {
    // 弹层开着时 Esc 只关弹层（焦点可能已随重画回到 body）。
    if (event.key === 'Escape' && !state.pop && state.view === 'conn' && menu.style.display !== 'none' && !(event.target.closest && event.target.closest('dialog[open]'))) {
      event.preventDefault(); event.stopPropagation(); showView('start'); return;
    }
    if (event.key === 'Escape' && state.pop && menu.style.display !== 'none' && !(event.target.closest && event.target.closest('dialog[open]'))) {
      event.preventDefault(); event.stopPropagation(); closePops(); return;
    }
    // Alt+1～4：启动中心开着时切 Tab（焦点不在面板里也生效）；上面盖着别的对话框或模态层时不切。
    if (event.altKey && !event.ctrlKey && !event.shiftKey && menu.style.display !== 'none' && /^Digit[1-4]$|^[1-4]$/.test(event.code || event.key)) {
      if (blockingLayerOpen()) return;
      const n = Number(String(event.code || event.key).replace('Digit', ''));
      if (n >= 1 && n <= 4) { event.preventDefault(); event.stopPropagation(); launchCenter?.selectIntent?.(['session', 'group', 'web', 'resume'][n - 1]); return; }
    }
    if (event.ctrlKey && event.shiftKey && !event.altKey && (event.key === 'N' || event.key === 'n' || event.code === 'KeyN')) {
      // 别的对话框（设置、安装窗等）开着时不响应，免得在背后建会话（审查 P2）。
      if (blockingLayerOpen()) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      // 启动中心停在群聊 / 网页 / 恢复页时，Ctrl+Shift+N 交给那一页的「按上次」（各页在 window.LaunchTabQuick[页名] 登记）。
      // 首页海报打开的独立群聊弹窗（启动中心没开）也算群聊页，不串到新建会话。
      const standaloneGroup = menu.style.display === 'none' && visible('meeting-create-modal');
      const intent = standaloneGroup ? 'group' : menu.style.display !== 'none' ? launchCenter?.getActiveIntent?.() : '';
      const tabQuick = intent && intent !== 'session' && window.LaunchTabQuick && window.LaunchTabQuick[intent];
      if (typeof tabQuick === 'function') { void Promise.resolve().then(tabQuick).catch(error => toast(String(error && error.message || error), 'error')); return; }
      void quickStart();
    }
  }, true);

  window.addEventListener('launch-center:session-opened', () => { void hubTools.refresh(); });
  // 面板代次：每次打开、关闭、切离「新建会话」页签都换一代，让在途的快速启动作废（审查 P1，12-16）。
  state.panelGen = 0;
  window.addEventListener('launch-center:intent', event => { if (event?.detail?.intent !== 'session') state.panelGen++; });
  window.addEventListener('launch-center:session-opened', event => {
    state.panelGen++;
    // 撤销只属于打开它的那个窗口：重开后不能撤回成上个窗口的负责人、目录和权限（345 复核 P1）。
    if (!event?.detail?.preserveDraft) state.undo = null;
    // 重开启动中心：上一次启动已经不忙了就放开启动锁，重开后的第一下点击一定算数（12-15 launch-early 首败）。
    if (state.lock && !busy()) releaseLock();
    else if (state.lock) state.lock.seenBusy = true;
    if (state.conn?.isOpen) state.conn.close();
    state.view = 'start'; main.hidden = false; connHost.hidden = true; connLink.classList.remove('on');
    closePops(); setNotice('');
    unqueue();
    // 初始指令不预填、不沿用上次：只有从账号页等处返回（preserveDraft）时保留用户刚填的内容（审查 P1-1）。
    if (!event?.detail?.preserveDraft) { prompt.value = ''; state.exampleDraft = false; state.homeTask = null; }
    adoptLead({ mount: false });
    // 连接管理：打开时读一次来源状态，点亮左下角状态灯与右栏状态行（不渲染、不发请求以外的动作）。
    try { const conn = connView(); if (conn && typeof conn.load === 'function') void conn.load().then(st => { state.connStatus = st; schedulePaint(); }).catch(() => {}); } catch { /* 无连接管理 */ }
    // 没有徽标的几家（Kimi、Qwen、pi）开面板时查一次安装状态，左栏分组才准（只查一次，各自主进程有缓存）。
    if (!state.probed) { state.probed = true; for (const kind of PROBE_KINDS) { if (menu.querySelector(`.new-session-option[data-kind="${kind}"]`)) void Promise.resolve(wc().loadModelCatalog?.(kind, ...(kind === 'glm' ? [{ background: true }] : []))).then(schedulePaint, () => {}); } }
    // 当场画，不等下一帧：晚一帧会先露出旧行序再换。自动领取仍等下一帧：直接进连接管理的，那时才知道不该领。
    state.opening = true; paint(); state.opening = false; schedulePaint();
  });
  // 关窗：收起连接管理、清掉本次打开期间的定时器与安装进度监视（怠速零开销，审查 P1-7）。
  window.addEventListener('launch-center:closed', () => {
    state.panelGen++; // 在途的快速启动作废（审查 P1，12-16）
    closePops();
    unqueue();
    clearTimeout(setNotice.timer); setNotice.timer = null;
    state.arranged = false;
    for (const watch of installWatches) clearInterval(watch);
    installWatches.clear();
    for (const b of menu.querySelectorAll('[data-f1-installing]')) delete b.dataset.f1Installing;
    if (state.conn) { try { state.conn.close(); } catch (error) { errors.push('conn.close: ' + error.message); } }
    state.view = 'start'; main.hidden = false; connHost.hidden = true; connLink.classList.remove('on'); bottom.hidden = false;
  });

  const api = {
    active: () => true,
    hasConn: () => !!connView(),
    state: () => ({ view: state.view, pop: state.pop, queued: state.queued, last: history.last(storage), recentCount: history.list(storage).length,
      defaults: readDefaults(), createdCount: state.createdCount, conn: state.connStatus }),
    openConn: () => { if (menu.style.display === 'none') launchCenter?.open?.('session'); else launchCenter?.selectIntent?.('session', { focus: false }); showView('conn'); },
    closeConn: () => showView('start'),
    quickStart,
    useHomeTask,
    // 会话栏快捷图标用：装没装、上次配置的一行说明、去安装（装好后自动开始会话）。
    kindState: kind => { const b = menu.querySelector(`.new-session-option[data-kind="${CSS.escape(kind)}"]`); return b ? kindInstallState(b) : 'missing'; },
    lastFor: kind => { const r = history.list(storage).find(x => sameKind(x.kind, kind)); return r ? [r.modelLabel || '', history.folderName(r)].filter(Boolean).join(' · ') : ''; },
    repairPlan,
    installKind,
    applyRecent: index => { const record = history.list(storage)[index]; return record ? applyRecord(record) : Promise.resolve({ ok: false }); },
    resetDefaults,
    undo: undoReset,
    setDefault: saveDefault,
    launch,
    history: { list: () => history.list(storage), clear: () => history.clear(storage), add: record => history.add(storage, record) },
    paint,
  };
  window.LaunchF1 = api;
  schedulePaint();
  return api;
}

module.exports = { installLaunchF1, launchLockState, PROBE_KINDS, KIND_META, PERMISSION_TEXT, RUN_TEXT, MCP_TEXT, OFF_KEY };
