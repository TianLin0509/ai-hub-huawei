'use strict';
// 卡片视图样式（2026-12-11）：「经典」= 改版前的界面原样；「清爽 · 纸面」= 像读文档的极简外框与卡片。
// 这里只管取值、默认值判定和功能入口清单，不碰界面；界面在 renderer/clean-paper-view.js。
//
// 默认值：升级上来的老用户 = 经典；全新安装 = 清爽。判据只用本机已有记录，宁可把新用户判成经典，也不把老用户判成清爽：
// 本次启动之前数据目录里就有任一历史文件（会话、群聊、配置、状态、首启准备、新人引导、新人一道题等），就算老用户。
// 第一次判定后把结果记下（含原因），以后每次启动直接读记录，用户切换后以用户选择为准。
// 测试用的隔离实例默认经典（免得改变其他界面测试）；设 AI_HUB_CARD_STYLE=clean|classic 可指定，指定时优先于记录、只本次生效、不写记录。

// 判老用户用的历史文件 / 目录（数据目录下，本次启动前就存在才算）。
const HISTORY_ENTRIES = Object.freeze(['sessions', 'meetings', 'config.json', 'state.json', 'optional-features.json', 'onboarding.json', 'first-run-prep.json', 'first-steps.json', 'newbie-hints.json']);

// 数据目录里哪些历史文件 / 目录在（目录要非空）。before 给了时只算创建与修改都早于它的。
function listHistory({ fs, path, dir, before = Infinity }) {
  return HISTORY_ENTRIES.filter(name => {
    try {
      const p = path.join(dir, name);
      const st = fs.statSync(p);
      if (st.isDirectory() && !fs.readdirSync(p).length) return false;
      return Math.min(st.birthtimeMs || Infinity, st.mtimeMs || Infinity) < before;
    } catch { return false; }
  });
}
// 启动早期（状态自愈、可选功能初始化改写文件之前）由主进程拍一次快照：自愈会原子替换 state.json，
// Windows 上替换后创建时间与修改时间都变成本次启动之后，单看时间会把只剩 state.json 的老用户判成新装（复审建议 3）。
let historySnapshot = null;
function snapshotHistory({ fs, path, dir }) { historySnapshot = listHistory({ fs, path, dir }); return historySnapshot; }
function snapshottedHistory() { return historySnapshot; }

const STYLES = Object.freeze(['classic', 'clean']);
const STORAGE_KEY = 'hub.cardViewStyle.v1';

function normalizeStyle(value) {
  const v = String(value || '').trim().toLowerCase();
  return STYLES.includes(v) ? v : '';
}

// 读记录：{ style, by: 'user'|'default', reason, at }；坏记录当作没有。
function parseRecord(raw) {
  if (!raw) return null;
  try {
    const r = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const style = normalizeStyle(r && r.style);
    return style ? { style, by: r.by === 'user' ? 'user' : 'default', reason: String(r.reason || ''), at: Number(r.at) || 0 } : null;
  } catch { return null; }
}

// 第一次启动本版本时的默认值。
//   forced：环境变量指定的样式（测试用）；isolated：隔离实例；
//   onboardingExists：数据目录有 onboarding.json；sessions：已有会话数；historyFiles：本次启动前就存在的历史文件。
function decideDefault({ forced = '', isolated = false, onboardingExists = false, sessions = 0, historyFiles = [] } = {}) {
  const f = normalizeStyle(forced);
  if (f) return { style: f, reason: 'forced' };
  if (isolated) return { style: 'classic', reason: 'isolated' };
  if (onboardingExists || Number(sessions) > 0 || (Array.isArray(historyFiles) && historyFiles.length > 0)) return { style: 'classic', reason: 'upgrade' };
  return { style: 'clean', reason: 'fresh-install' };
}

// 环境变量指定（forced）优先、不写记录；否则有记录用记录；没有就按默认值判定并返回要写的新记录。
function resolve({ record = null, facts = {}, now = Date.now() } = {}) {
  const f = normalizeStyle(facts && facts.forced);
  if (f) return { style: f, record: null, changed: false, forced: true };
  const r = parseRecord(record);
  if (r) return { style: r.style, record: r, changed: false };
  const d = decideDefault(facts);
  return { style: d.style, record: { style: d.style, by: 'default', reason: d.reason, at: now }, changed: true };
}

function userRecord(style, now = Date.now()) {
  const s = normalizeStyle(style);
  if (!s) throw new Error('不认识的卡片视图样式');
  return { style: s, by: 'user', reason: 'user', at: now };
}

// 「≡ 全部功能」菜单：原左侧功能竖栏与底部状态栏里的入口。selector 指向经典界面里那个原按钮，
// 菜单项点下去就是点原按钮（行为与经典一致）。只列当前界面里存在且没被隐藏的入口。
// group：rail = 原功能竖栏；foot = 原状态栏与帮助入口。
const FUNCTION_ENTRIES = Object.freeze([
  { id: 'home', label: '主页', selector: '#btn-home', group: 'rail', icon: 'home' },
  { id: 'file-library', label: '文件库', selector: '#btn-file-library', group: 'rail', icon: 'folder' },
  { id: 'assistant', label: '助理', selector: '#btn-assistant', group: 'rail', icon: 'spark' },
  { id: 'company-assistant', label: '助理', selector: '#btn-company-assistant', group: 'rail', icon: 'spark' },
  { id: 'annual-badges', label: '年度徽章', selector: '#btn-annual-badges', group: 'rail', icon: 'spark' },
  { id: 'meeting', label: '会议', selector: '#btn-company-meeting', group: 'rail', icon: 'video' },
  { id: 'ppt', label: 'PPT', selector: '#btn-company-ppt', group: 'rail', icon: 'slides' },
  { id: 'rooms', label: '会议室', selector: '#btn-company-rooms', group: 'rail', icon: 'building' },
  { id: 'attendance', label: '考勤', selector: '#btn-company-attendance', group: 'rail', icon: 'cal' },
  { id: 'forum', label: '帖子', selector: '#btn-company-forum', group: 'rail', icon: 'chat' },
  { id: 'rules', label: '规则', selector: '#btn-rules', group: 'rail', icon: 'doc' },
  { id: 'capabilities', label: '资源', selector: '#btn-rail-capabilities', group: 'rail', icon: 'box' },
  { id: 'accounts', label: '账号', selector: '#btn-rail-accounts', group: 'rail', icon: 'key' },
  { id: 'memo', label: '回顾', selector: '#btn-rail-memo', group: 'rail', icon: 'clock' },
  { id: 'progress', label: '进展', selector: '#btn-progress', group: 'rail', icon: 'bars' },
  { id: 'organizer', label: '整理', selector: '#btn-desktop-organizer', group: 'rail', icon: 'folder' },
  { id: 'skill-plaza', label: '技能', selector: '#btn-skill-plaza', group: 'rail', icon: 'skill' },
  { id: 'web-workspace', label: '网页', selector: '#btn-web-workspace', group: 'rail', icon: 'open' },
  { id: 'team', label: '团队', selector: '#btn-team', group: 'rail', icon: 'team' },
  { id: 'avatar', label: '分身', selector: '#btn-avatar', group: 'rail', icon: 'user2' },
  { id: 'teammates', label: '队友', selector: '#btn-teammates', group: 'rail', icon: 'team' },
  { id: 'weclaw', label: 'WeClaw', selector: '#btn-weclaw', group: 'rail', icon: 'chat' },
  { id: 'qingzhou', label: '轻舟', selector: '#btn-qingzhou', group: 'rail', icon: 'swap' },
  { id: 'memory', label: '记忆', selector: '#btn-rail-memory', group: 'rail', icon: 'doc' },
  { id: 'community', label: '社区', selector: '#btn-community', group: 'rail', icon: 'bars' },
  { id: 'welink', label: 'WeLink', selector: '#btn-welink-blackboard', group: 'rail', icon: 'chat' },
  { id: 'profile', label: '个人', selector: '#btn-profile', group: 'rail', icon: 'user' },
  { id: 'theme', label: '主题', selector: '#btn-theme', group: 'rail', icon: 'palette' },
  { id: 'options', label: '设置', selector: '#btn-options', group: 'rail', icon: 'gear' },
  { id: 'status', label: '系统状态', selector: '', group: 'foot', icon: 'bars' },
  { id: 'guide', label: '新手指引', selector: '[data-hub-guide]', group: 'foot', icon: 'book' },
  { id: 'help-ask', label: '问问 Hub', selector: '[data-help-ask]', group: 'foot', icon: 'help' },
  { id: 'user-groups', label: '用户群', selector: '[data-welink-user-groups]', group: 'foot', icon: 'team' },
  { id: 'share', label: '分享', selector: '[data-hub-share]', group: 'foot', icon: 'share' },
  { id: 'feedback', label: '反馈', selector: '#options-feedback', group: 'foot', icon: 'chat' },
]);

// 「⋯ 更多」菜单：原输入框工具行里被收起的控件（点菜单项 = 点原控件）。
const MORE_ENTRIES = Object.freeze([
  { id: 'tools', label: '工具', selector: '.composer-tools-toggle', icon: 'clip' },
  { id: 'claude-account', label: 'Claude 账号', selector: '.composer-claude-account', icon: 'user' },
  { id: 'codex-account', label: 'Codex 账号', selector: '.composer-codex-account', icon: 'user' },
  { id: 'antigravity-account', label: 'Antigravity 账号', selector: '.composer-antigravity-account', icon: 'user' },
  { id: 'scene', label: '场景', selector: '.composer-scene', icon: 'grid' },
  { id: 'permission', label: '权限', selector: '.composer-permission', icon: 'shield' },
  { id: 'thinking', label: '推理强度', selector: '.composer-thinking', icon: 'brain' },
  { id: 'speed', label: '速度', selector: '.composer-speed', icon: 'bolt' },
  { id: 'task-mode', label: '任务模式', selector: '.composer-task-mode', icon: 'grid' },
  { id: 'skills', label: '技能', selector: '.composer-skills', icon: 'skill' },
  { id: 'ask', label: '问一下', selector: '.ask-entry', icon: 'ask' },
  { id: 'backstage', label: '后台', selector: '#btn-backstage', icon: 'term' },
  { id: 'backstage-menu', label: '后台选项', selector: '#btn-backstage-menu', icon: 'term' },
  { id: 'codeagent-native', label: '另开原生', selector: '.composer-codeagent-native', icon: 'term' },
  { id: 'files', label: '文件夹', selector: '.composer-files-btn', icon: 'folder' },
  { id: 'answers-only', label: '只看回答', selector: '.composer-answers-only-btn', icon: 'eye' },
  { id: 'polish', label: '润色', selector: '.prompt-polish-button', icon: 'wand' },
  { id: 'collapse', label: '收起输入框', selector: '.composer-collapse', icon: 'down' },
]);

// Ctrl+K 指令面板固定指令（会话、功能页、模型等动态项由界面按当前状态补上）。
const PALETTE_COMMANDS = Object.freeze([
  { id: 'new-session', group: '会话', label: '新建会话', keys: 'Ctrl N' },
  { id: 'switch-session', group: '会话', label: '切换会话', note: '列出全部会话' },
  { id: 'search-history', group: '会话', label: '搜索历史', note: '跨全部会话全文搜索', keys: 'Ctrl Shift F' },
  { id: 'switch-model', group: '当前会话', label: '切换模型' },
  { id: 'ask', group: '当前会话', label: '问一下', note: '旁问，不打断当前任务' },
  { id: 'backstage', group: '当前会话', label: '后台', note: '打开真实终端' },
  { id: 'toc', group: '当前会话', label: '问题目录' },
  { id: 'skills', group: '当前会话', label: '技能', note: '输入 / 也可调用' },
  { id: 'thinking', group: '当前会话', label: '推理强度' },
  { id: 'permission', group: '当前会话', label: '权限' },
  { id: 'answers-only', group: '当前会话', label: '只看回答' },
  { id: 'team', group: '协作', label: '组队与群聊', note: '新建 AI 群聊或组队' },
  { id: 'view-classic', group: '视图', label: '切换到经典视图' },
  { id: 'status', group: '视图', label: '系统状态' },
  { id: 'split', group: '视图', label: '左右分屏' },
  { id: 'single', group: '视图', label: '切回单屏' },
  { id: 'fork', group: '当前会话', label: '创建当前会话分支', keys: 'Ctrl Shift B' },
  { id: 'fullscreen', group: '视图', label: '全屏沉浸' },
]);

module.exports = { STYLES, STORAGE_KEY, HISTORY_ENTRIES, listHistory, snapshotHistory, snapshottedHistory, normalizeStyle, parseRecord, decideDefault, resolve, userRecord, FUNCTION_ENTRIES, MORE_ENTRIES, PALETTE_COMMANDS };
