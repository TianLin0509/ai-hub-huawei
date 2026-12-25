'use strict';
// 结构化会话里斜杠命令的分流（只对 channelPrimary==='structured' 的会话；三类：卡片里办 / 交给引擎 / 需要真实终端）。
// 纯函数：只看命令文本、会话类型和引擎声明的命令清单，决定这条命令在哪儿办——
//   picker   ：Hub 现成的选择框（/model、/effort、/permissions 不带参数）
//   help     ：Hub 本地列出本会话可用命令
//   set-mode ：Hub 直接调结构化指令改权限档（/permissions <档位>）
//   engine   ：原样交给引擎（Claude 在 init 帧 slash_commands 里声明过的、Hub 已接好的）
//   terminal ：只能在真实终端交互的命令，自动打开真实终端并代为输入
//   unknown  ：这个引擎没有的命令，卡片里说清楚并给相近命令，不发给模型
// 2026-11-30 真机实测（Claude Code，Haiku）：引擎没声明的命令（/help /status /release-notes 等）送进去不回显，
// 60 秒后整条会话判「待核对」、后面排队的命令全卡住，所以不在清单里的命令一律不发给引擎。

const CLAUDE_HUB = {
  model: '切换模型（不带参数打开模型选择框）', effort: '思考档（不带参数打开思考档选择）', permissions: '权限档（/permissions <档位> 切换，不带参数看当前档）',
  plan: '计划模式：只讨论不改文件', fast: '快速模式开关（/fast on|off）', help: '列出本会话可用的命令', cost: '本轮与本会话用量（同 /usage）',
};
// 引擎自带命令的一句话说明（清单以 init 帧为准，这里只给说明）
const CLAUDE_DESC = {
  compact: '压缩上下文（可带保留要点）', clear: '清空对话，开新会话', context: '上下文占用构成', usage: '用量与额度',
  mcp: 'MCP 服务器状态', config: '设置（key=value；不带参数在终端里打开设置界面）', agents: '子 Agent 说明', init: '生成 CLAUDE.md',
  'output-style': '输出风格', rename: '重命名会话', goal: '设定目标', recap: '回顾本会话', insights: '会话洞察', autocompact: '自动压缩开关',
  color: '提示条颜色', focus: '专注模式', 'reload-plugins': '重新加载插件', 'reload-skills': '重新加载 skill', 'security-review': '安全审查',
  'extra-usage': '额外用量', 'usage-credits': '用量额度', 'list-agents': '列出子 Agent', doctor: '诊断安装与配置', review: '代码审查',
};
// 只能在真实终端交互（结构化下引擎拒绝或不回显）
const CLAUDE_TERMINAL = {
  login: '登录账号', theme: '主题', 'terminal-setup': '终端按键设置', vim: 'Vim 编辑模式',
  status: '状态面板', memory: '编辑记忆文件', hooks: '钩子设置', 'release-notes': '更新说明', bug: '反馈问题', feedback: '反馈问题',
  ide: '连接 IDE', 'install-github-app': '安装 GitHub App', 'privacy-settings': '隐私设置', upgrade: '升级', statusline: '状态栏设置',
  'add-dir': '添加工作目录', export: '导出对话', permissions: '权限规则设置界面', config: '设置界面', doctor: '诊断（终端版）',
};
const CLAUDE_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'];

const CODEX_HUB = {
  model: '切换模型（不带参数打开模型选择框）', effort: '思考档（不带参数打开思考档选择）', help: '列出本会话可用的命令',
  mcp: 'MCP 服务器状态', status: '会话状态', plan: '计划模式', rename: '重命名会话', goal: '设定目标', compact: '压缩上下文',
  review: '代码审查（可带说明）', skills: '列出 skill', hooks: '钩子列表', apps: '应用列表', plugins: '插件列表', usage: '用量与额度',
  'debug-config': '查看配置层', ps: '后台终端列表', stop: '清理后台终端', clean: '清理后台终端', context: '上下文用量', diff: '查看改动',
  init: '生成 AGENTS.md',
};
const CODEX_TERMINAL = {
  login: '登录账号', feedback: '反馈问题', permissions: '权限设置界面', vim: 'Vim 编辑模式', theme: '主题', statusline: '状态栏设置',
  ide: '连接 IDE', keymap: '按键设置', memories: '记忆设置', experimental: '实验功能', personality: '性格设置',
};

// CodeAgent（serve 结构化）：引擎经服务接口执行的命令照发；只在它的终端界面里有的命令（主题、会话列表、撤销等）需要真实终端，
// 而且终端里执行的本地命令结果不保证回到卡片。自定义命令、skill 清单拿不全，清单外的照常交给引擎。
const CODEAGENT_HUB = {
  model: '切换模型（不带参数打开模型选择框）', help: '列出本会话可用的命令', skills: '列出 skill', compact: '压缩上下文',
  init: '生成 AGENTS.md', review: '代码审查（可带说明）',
};
const CODEAGENT_TERMINAL = {
  themes: '主题', editor: '外部编辑器', sessions: '会话列表', share: '分享会话', unshare: '取消分享', undo: '撤销上一步', redo: '重做上一步',
  export: '导出对话', details: '工具详情开关', connect: '连接服务商', login: '登录账号', config: '设置界面',
  welink: '连接 WeLink 个人助手', 'welink-access': '连接 WeLink 个人助手（旧写法）', xiaoluban: '连接小鲁班', 'model-config': '模型配置管理', update: '检查并升级 CodeAgent',
};
// 装了同名 skill 时让 skill 先执行（CodeAgent 自己也是这样）；其余终端命令照旧。
const CODEAGENT_SKILL_FIRST = new Set(['welink', 'welink-access', 'xiaoluban', 'model-config', 'update']);

const AGY_HUB = { model: '切换模型（不带参数打开模型选择框）', help: '列出本会话可用的命令', status: '会话状态', quota: '额度' };
const AGY_TERMINAL = { login: '登录账号', auth: '认证' };

// 不自动执行的命令（Claude 审查 P1）：退出登录会让同一账号的所有会话掉线；退出 / 换线程（新建、清空、分叉、恢复）
// 会让 Hub 的会话编号与终端里实际的对话对不上、记录分叉。一律拦下，告诉用户走 Hub 自己的入口。
const BLOCKED = {
  logout: '会让同一账号下的所有会话退出登录。要换号请用输入框的「账号」按钮；确实要退出登录，请点「后台」打开真实终端后手动输入',
  exit: '会结束这个会话的引擎。要关会话请用会话列表的关闭；要暂停可以直接不发消息',
  quit: '会结束这个会话的引擎。要关会话请用会话列表的关闭',
  resume: '会在终端里换到另一条对话，Hub 的会话记录会对不上。要打开历史会话请用左侧会话列表或「昨日之我」',
  new: '会在终端里开一条新对话，Hub 的会话记录会对不上。要新开会话请用「＋启动」',
  fork: '会在终端里分叉出另一条对话，Hub 的会话记录会对不上。要分支请用消息菜单里的「从这里分支」',
  branch: '会分叉出另一条对话（换新会话编号），Hub 的会话记录会对不上。要分支请用消息菜单里的「从这里分支」',
};
// 各家要拦的命令：Claude 的 /clear 引擎在结构化下原生支持（换新 id 后 Hub 会跟上），不拦；Codex、ACP 的 /clear 会换线程，拦。
// Claude 的 /branch（别名 /fork）会分叉出新会话编号、Hub 跟不上：2.1.322 的 init 帧没声明它们，但新版本一旦声明也不该透传，
// 所以按 blocked 处理（Hub 有自己的「从这里分支」）。
const BLOCKED_BY_FAMILY = {
  claude: ['logout', 'exit', 'quit', 'resume', 'branch', 'fork'],
  codex: ['logout', 'exit', 'quit', 'resume', 'new', 'fork', 'clear'],
  agy: ['logout', 'exit', 'quit', 'resume', 'new', 'fork', 'clear'],
  codeagent: ['logout', 'exit', 'quit', 'resume', 'new', 'fork', 'clear'],
};
const CLEAR_BLOCKED = '会清空并换到一条新对话，Hub 的会话记录会对不上。要重新开始请用「＋启动」新建会话';
// Claude 的 /clear 只认不带参数的写法（真机 A10/A11：「/clear xx」照样清空换 id，后面的字被吞掉；
// 输入框补全把「/clear 」和下一句拼在一起时，下一句就这样丢了）。带参数一律拦下，原文留在输入框。
const CLEAR_ARGS_BLOCKED = '后面带了别的字。清空对话只认单独一行「/clear」；带上的字不会发给模型，对话却会被清空换新';
// 模型名只能是一个词、不以「/」开头（真机 A16：「/model /effort」把 /effort 当模型名写进去，下一句改由别的模型回答）。
function invalidModelArg(args) {
  const value = String(args || '').trim();
  if (!value) return false;
  return value.startsWith('/') || /\s/.test(value) || !/^[A-Za-z0-9]/.test(value);
}
const MODEL_ARG_BLOCKED = value => `后面的「${value}」不是模型名。不带参数发 /model 会打开模型选择框；要直接切换，请写 /model 加模型名`;

function parse(text) {
  const trimmed = String(text || '').trim();
  const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  return { raw: trimmed, name: match[1].toLowerCase(), original: match[1], args: (match[2] || '').trim() };
}
function familyOf(kind) {
  const k = String(kind || '').toLowerCase().replace(/-resume$/, '');
  if (k === 'codeagent' || k === 'opencode') return 'codeagent';
  // DSH（DeepSeek ACP）与其他 ACP 引擎：命令清单由引擎自己声明，原样交给引擎。
  if (k === 'dsh' || k === 'deepseek-acp') return 'acp';
  if (k === 'codex' || k === 'codex-app-server') return 'codex';
  if (k === 'agy' || k === 'gemini' || k === 'antigravity' || k === 'agy-acp') return 'agy';
  if (k === 'acp') return 'acp';
  return 'claude';
}
function namesOf(list) {
  return (Array.isArray(list) ? list : []).map(item => typeof item === 'string' ? item : item?.name).filter(Boolean)
    .map(name => String(name).replace(/^\//, '').toLowerCase());
}
function editDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]; row[0] = i;
    for (let j = 1; j <= b.length; j++) { const tmp = row[j]; row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = tmp; }
  }
  return row[b.length];
}

// 本会话可用命令清单（补全弹框与 /help 共用）：[{ name, desc, where: 'hub'|'engine'|'terminal' }]，按名字排序、去重。
function availableCommands({ kind, engineCommands = [], engineDescriptions = {} } = {}) {
  const family = familyOf(kind);
  const out = new Map();
  const add = (name, desc, where) => { if (!out.has(name)) out.set(name, { name, desc: desc || '', where }); };
  if (family === 'claude') {
    for (const [name, desc] of Object.entries(CLAUDE_HUB)) add(name, desc, 'hub');
    for (const name of namesOf(engineCommands)) add(name, engineDescriptions[name] || CLAUDE_DESC[name] || '自定义命令或 skill', 'engine');
    for (const [name, desc] of Object.entries(CLAUDE_TERMINAL)) add(name, desc + '（在真实终端打开）', 'terminal');
  } else if (family === 'codex') {
    for (const [name, desc] of Object.entries(CODEX_HUB)) add(name, desc, 'hub');
    for (const name of namesOf(engineCommands)) add(name, engineDescriptions[name] || 'skill', 'engine');
    for (const [name, desc] of Object.entries(CODEX_TERMINAL)) add(name, desc + '（在真实终端打开）', 'terminal');
  } else if (family === 'codeagent') {
    for (const [name, desc] of Object.entries(CODEAGENT_HUB)) add(name, desc, 'hub');
    for (const name of namesOf(engineCommands)) add(name, engineDescriptions[name] || '自定义命令或 skill', 'engine');
    for (const [name, desc] of Object.entries(CODEAGENT_TERMINAL)) add(name, desc + '（在真实终端打开）', 'terminal');
  } else if (family === 'agy') {
    for (const [name, desc] of Object.entries(AGY_HUB)) add(name, desc, 'hub');
    for (const name of namesOf(engineCommands)) add(name, engineDescriptions[name] || 'Antigravity 命令', 'engine');
    for (const [name, desc] of Object.entries(AGY_TERMINAL)) add(name, desc + '（在真实终端打开）', 'terminal');
  } else {
    // 普通 ACP（千问 / 智谱 / DeepSeek，runtimeBackend=acp）：不套 Antigravity 的表，补全只列引擎自己声明的命令
    for (const name of namesOf(engineCommands)) add(name, engineDescriptions[name] || '引擎命令', 'engine');
  }
  for (const name of BLOCKED_BY_FAMILY[family] || []) add(name, '不在这里执行（会让 Hub 记录对不上），会告诉你该用哪个入口', 'blocked');
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function suggestions(name, list) {
  return list.map(item => ({ item, d: item.name.startsWith(name) || name.startsWith(item.name) ? 0 : editDistance(name, item.name) }))
    .filter(x => x.d <= Math.max(2, Math.floor(name.length / 3))).sort((a, b) => a.d - b.d).slice(0, 4).map(x => '/' + x.item.name);
}

// engineCommands：Claude 用 init 帧 slash_commands；Codex 用 skill 名（可空）；Antigravity 用 available_commands_update。
// engineKnown=false 表示引擎清单还没到（会话刚起），这时按已知说法分流，清单外的照常交给引擎（不误判成「没有这个命令」）。
function routeSlash({ kind, text, engineCommands = [], engineKnown = engineCommands.length > 0 } = {}) {
  const cmd = parse(text);
  if (!cmd) return null;
  const family = familyOf(kind);
  const engine = new Set(namesOf(engineCommands));
  const { name, args } = cmd;
  const base = { name, args, raw: cmd.raw, family };
  // 普通 ACP（DSH 等）不归 Antigravity 的命令表：不分流、不拦，原样交给引擎。
  if (family === 'acp') return null;
  const blockedSet = BLOCKED_BY_FAMILY[family] || [];
  if (blockedSet.includes(name)) return { ...base, action: 'blocked', reason: name === 'clear' ? CLEAR_BLOCKED : BLOCKED[name] };
  // /help：Claude 引擎在结构化下不回显它，CodeAgent 的 /help 是终端界面里的面板，都由 Hub 列；Codex、Antigravity 各自的 /help 已由 Hub 原生接好。
  if (family === 'claude' && name === 'clear' && args) return { ...base, action: 'blocked', clearArgs: true, reason: CLEAR_ARGS_BLOCKED };
  if (family === 'claude' && name === 'model' && invalidModelArg(args)) return { ...base, action: 'blocked', badModel: true, reason: MODEL_ARG_BLOCKED(args) };
  if (name === 'help' && !args && (family === 'claude' || family === 'codeagent')) return { ...base, action: 'help' };
  if (name === 'model' && !args) return { ...base, action: 'picker', picker: 'model' };
  if (name === 'effort' && !args && family !== 'agy') return { ...base, action: 'picker', picker: 'effort' };
  if (family === 'claude') {
    if (name === 'permissions' && !args) return { ...base, action: 'picker', picker: 'permission' };
    if (name === 'permissions') {
      const mode = CLAUDE_MODES.find(m => m.toLowerCase() === args.toLowerCase());
      return mode ? { ...base, action: 'set-mode', mode } : { ...base, action: 'terminal', reason: '权限规则要在终端的设置界面里改' };
    }
    if (name === 'cost') return { ...base, action: 'engine', send: '/usage' + (args ? ' ' + args : ''), note: '/cost 是 /usage 的别名' };
    if (['model', 'effort', 'plan', 'fast'].includes(name)) return { ...base, action: 'engine', send: cmd.raw };
    if (name === 'config' && !args) return { ...base, action: 'terminal', reason: '设置界面要在终端里交互' };
    if (engine.has(name)) return { ...base, action: 'engine', send: cmd.raw };
    if (CLAUDE_TERMINAL[name]) return { ...base, action: 'terminal', reason: CLAUDE_TERMINAL[name] + '要在终端里交互' };
    if (!engineKnown) return { ...base, action: 'engine', send: cmd.raw };
  } else if (family === 'codeagent') {
    if (CODEAGENT_TERMINAL[name] && !(CODEAGENT_SKILL_FIRST.has(name) && (engine.has(name) || args))) return { ...base, action: 'terminal', reason: CODEAGENT_TERMINAL[name] + '只在终端界面里有，结果不保证回到卡片' };
    if (CODEAGENT_HUB[name] || engine.has(name) || !engineKnown || (args && CODEAGENT_SKILL_FIRST.has(name))) return { ...base, action: 'engine', send: cmd.raw };
  } else if (family === 'codex') {
    if (CODEX_TERMINAL[name]) return { ...base, action: 'terminal', reason: CODEX_TERMINAL[name] + '要在终端里交互' };
    if (CODEX_HUB[name] || engine.has(name) || !engineKnown) return { ...base, action: 'engine', send: cmd.raw };
  } else { // agy
    if (AGY_TERMINAL[name]) return { ...base, action: 'terminal', reason: AGY_TERMINAL[name] + '要在终端里交互' };
    if (AGY_HUB[name] || engine.has(name) || !engineKnown) return { ...base, action: 'engine', send: cmd.raw };
  }
  const near = suggestions(name, availableCommands({ kind, engineCommands }));
  return { ...base, action: 'unknown', near };
}

function helpText({ kind, engineCommands = [] } = {}) {
  const list = availableCommands({ kind, engineCommands });
  const group = where => list.filter(item => item.where === where).map(item => `/${item.name}  ${item.desc}`).join('\n');
  return ['在卡片里直接用：', group('hub'), group('engine'), '', '会自动在真实终端打开：', group('terminal')].filter(s => s !== undefined).join('\n').trim();
}

function unknownText(route, kindLabel = 'Claude') {
  return `${kindLabel} 没有 /${route.name} 这个命令，这条还没发出，原文留在输入框里。` + (route.near?.length ? `\n相近的命令：${route.near.join('  ')}` : '')
    + '\n如果这是一句普通的话（比如「/tmp 满了怎么办」），再按一次 Enter 就当普通消息发出去。';
}

function blockedText(route) {
  if (route.confirmable) return `/${route.name} 还没执行：${route.reason}。`;
  if (route.clearArgs || route.badModel) return `/${route.name} 没有执行：${route.reason}。原文留在输入框里，改好再发。`;
  return `/${route.name} 没有执行：它${route.reason}。原文留在输入框里，不需要可以删掉。`;
}

module.exports = { routeSlash, availableCommands, helpText, unknownText, blockedText, BLOCKED_BY_FAMILY, parse, familyOf, CLAUDE_MODES, invalidModelArg };

// 主进程统一拦截：破坏性 / 换线程命令在提交入口、送控制器和进待发箱之前判定，
// 按首行判：「/logout」下面再跟一行字也照拦。返回给用户看的说明，不拦时返回 null。
function familyOfSession(session) {
  const hubh = String(session?.kind || '').replace(/-resume$/, '').toLowerCase();
  if (hubh === 'codeagent') return 'codeagent';
  if (hubh === 'deepseek-acp') return 'acp';
  const backend = String(session?.runtimeBackend || '');
  if (backend === 'claude-stream-json') return 'claude';
  if (backend === 'codex-app-server') return 'codex';
  if (backend === 'agy-acp') return 'agy';
  if (backend === 'acp') return 'acp';
  const kind = String(session?.kind || '').replace(/-resume$/, '').toLowerCase();
  if (kind === 'claude') return 'claude';
  if (kind === 'codex') return 'codex';
  if (kind === 'gemini' || kind === 'agy' || kind === 'antigravity') return 'agy';
  try { if (require('./acp-profiles').isAcpKind(kind)) return 'acp'; } catch {}
  return null;
}
// source：'user' 是用户本人在输入框里打的；group / auto / 团队等是程序或别的 AI 发来的。
// 首行命中就一律拦，不论来源、不论参数：CLI 只认首个词，「/logout 是什么意思」「/exit now」照样按命令执行。
// 非用户来源被拦时回执写给发送方——它没有输入框可留原文。
function blockedForSession(session, text, { source = 'user' } = {}) {
  if (!session || typeof text !== 'string') return null;
  const managed = session.channelPrimary || require('./agent-runtime-mode').isStructuredBackend(session.runtimeBackend);
  if (!managed) return null;
  const family = familyOfSession(session);
  if (!family) return null;
  const firstLine = text.trimStart().split(/\r?\n/)[0];
  const route = routeSlash({ kind: family, text: firstLine, engineKnown: false });
  if (route?.action !== 'blocked') return null;
  if ((route.clearArgs || route.badModel) && session.channelPrimary !== 'structured') return null;
  if (source === 'user') return blockedText(route);
  if (route.clearArgs || route.badModel) return `/${route.name} 没有发给这个会话：${route.reason}。这条来自${source === 'group' ? '群聊' : '自动投递'}，已丢弃、不会重发；确实需要的话请用户本人操作。`;
  return `/${route.name} 没有发给这个会话：它${route.reason}。这条来自${source === 'group' ? '群聊' : '自动投递'}，已丢弃、不会重发；确实需要的话请用户本人操作。`;
}
module.exports.familyOfSession = familyOfSession;
module.exports.blockedForSession = blockedForSession;
