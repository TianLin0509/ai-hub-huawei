'use strict';
// CodeAgent-Lite（共享 serve 卡片模式）的斜杠命令分流、思考强度与上下文用量（2026-12-04 公司真机 1.2615.02.05 实测）。
// 真机事实（parity/20261204-serve真机探测-m9.md）：
//   - 发消息接口只展开 skill / 自定义命令 / 插件命令（清单 = GET /api/v2/command/all?includeAll=true）；
//     /compact /undo /help /init 这类内置命令会被当普通文字交给模型，模型回一段「这是 CLI 内置命令」，白花一轮；
//   - 命令接口对内置命令一律 404；压缩、撤销、上下文各有专用接口（summarize / revert / context）；
//   - 思考强度：prompt_async 认 thinking_config { type:'enabled', budget_tokens }，模型清单不列档位。
// 纯函数：只看命令文本与 serve 报的命令清单，决定这条命令在哪儿办。
const { parse } = require('./slash-command-route');

// 卡片里直接办（调 serve 专用接口或 Hub 自己的入口）
const HUB = {
  help: '列出本会话可用的命令', compact: '压缩上下文（可带保留要点，如 /compact 保留接口约定）', context: '上下文用量',
  effort: '思考强度（/effort low|medium|high|max|off；不带参数看当前档）', undo: '撤销上一问（对话与文件改动一起回退；要再发一次确认）',
  model: '切换模型（不带参数打开模型选择框）', status: '会话状态',
};
// 只在 CodeAgent 终端界面里有的内置命令（CodeAgent 是 Claude Code 系）：自动开后台终端代输入，结果在终端里看。
const TERMINAL = {
  init: '生成项目说明文件', config: '设置界面', memory: '编辑记忆文件', hooks: '钩子设置', agents: '子 Agent 管理', mcp: 'MCP 服务器管理',
  permissions: '权限规则设置', doctor: '诊断安装与配置', 'release-notes': '更新说明', theme: '主题', vim: 'Vim 编辑模式', export: '导出对话',
  'add-dir': '添加工作目录', rewind: '回到更早的一步', usage: '用量与额度', cost: '用量与额度', tasks: '后台任务', todos: '待办列表',
  statusline: '状态栏设置', 'output-style': '输出风格', review: '代码审查', 'security-review': '安全审查', ide: '连接 IDE', feedback: '反馈问题', bug: '反馈问题',
};
// 2026-12-24 按公司真机 1.2615.02.03 的完整内置命令表补齐（以前不在表里的会被报成「没有这个命令」）。
// 只认单独一行的写法：后面带了字的（「/commit 规范是什么」「/docs 目录里有什么」）分不清是命令还是普通的话，照旧发给模型。
const ADDED = {
  welink: '连接 WeLink 个人助手', xiaoluban: '连接小鲁班', 'model-config': '模型配置管理', update: '检查并升级 CodeAgent', info: '系统信息（会话、模型、成本、缓存）',
  credit: '额度用量明细', health: '健康检查', about: '运行环境信息', perf: '性能监控', privacy: '隐私政策', docs: '打开官方文档', guide: '使用指南问答',
  '12345': '客服与反馈', logger: '上传日志', plugin: '插件管理', 'market-packages': '组件包管理', reload: '重载技能、设置与插件', workflows: '工作流管理',
  goal: '目标管理', summarize: '摘要', recap: '会话回顾', also: '旁注提问', subtask: '后台子任务', 'resume-subagent': '恢复子 Agent', plan: '计划模式', ultraplan: '计划模式（浏览器里审批）',
  loop: '按间隔循环执行', optimize: '优化提示词', commit: '创建 git 提交', diff: '查看未提交的改动', 'review-rule-manage': '审查规则管理', files: '上下文里的文件',
  tags: '会话标签', rename: '重命名 CodeAgent 里的会话', timeline: '提问时间线', copy: '复制回答', insights: '使用情况报告', obs: 'AI 观测平台',
  command: '命令面板', panel: '右侧面板设置', sandbox: '沙箱设置', keybindings: '快捷键方案', editor: '外部编辑器', 'get-assets-from-oc': '从 OpenCode 迁移',
};
Object.assign(TERMINAL, ADDED);
// 别名（真机同一张表）：按正名说明，代输入时照用户打的原文发。
const ALIASES = { 'welink-access': 'welink', settings: 'config', 'cache-stats': 'info', btw: 'also', away: 'recap', catchup: 'recap', tag: 'tags', enhance: 'optimize',
  'user-manual': 'guide', tutorial: 'guide', 'allowed-tools': 'permissions', kb: 'keybindings', profile: 'keybindings', commands: 'command' };
// 会让 Hub 的会话记录对不上的命令：一律不执行，说明该用哪个入口（/new /clear /fork /resume /login /logout 由 AcpSession 原有逻辑拦）
const BLOCKED = {
  exit: '会结束这个会话的引擎。要关会话请用会话列表的关闭', quit: '会结束这个会话的引擎。要关会话请用会话列表的关闭',
  branch: '会分叉出另一条对话，Hub 的会话记录会对不上。要分支请用消息菜单里的「从这里分支」',
  sessions: '会换到另一条对话，Hub 的会话记录会对不上。要打开历史会话请用左侧会话列表', continue: '会换到另一条对话，Hub 的会话记录会对不上。要打开历史会话请用左侧会话列表',
  cd: '会换掉这个会话的工作目录，Hub 里显示的目录会对不上。要换目录请新建会话；只是多加一个目录请用 /add-dir', abort: '用来中止当前回答，请直接点输入框旁的停止按钮',
};
// 「/continue 刚才的话」「/sessions 是什么」这类带字的是普通话，不拦；/cd 带路径才是正常用法，照拦。
const BLOCKED_BARE = new Set(['sessions', 'continue', 'abort']);
const ADDED_BLOCKED = new Set([...BLOCKED_BARE, 'cd']);
// 交给 AcpSession 原有分支处理的命令（/model /status /quota 与换线程类拦截）
const PASS_THROUGH = new Set(['model', 'status', 'quota', 'new', 'clear', 'fork', 'resume', 'login', 'logout']);

const EFFORTS = Object.freeze(['low', 'medium', 'high', 'max']);
// /effort off：明确关掉思考（thinking_config disabled）；不在思考档按钮里列，避免和「没选过」混淆。
const EFFORT_VALUES = Object.freeze([...EFFORTS, 'off']);
// 只认不带参数写法的命令：带了参数多半是一句话（「/undo 会删文件吗」），按普通话发，不执行（审查 P1-3 / P1-6）。
const NO_ARGS = new Set(['help', 'context', 'undo']);
// 档位 → 思考预算（token）。serve 不给 budget 时默认 10000，对应 medium；CLI --effort 的内部映射在加密安装包里无法核对，这是 Hub 的映射。
const EFFORT_BUDGET = Object.freeze({ low: 4000, medium: 10000, high: 20000, max: 32000 });
function thinkingConfigFor(effort) {
  if (effort === 'off') return { type: 'disabled' };
  return EFFORT_BUDGET[effort] ? { type: 'enabled', budget_tokens: EFFORT_BUDGET[effort] } : null;
}
// 卡片输入框的思考档按钮读 ACP 的 thought_level 选项（core/acp-model-catalog.js），Lite 按这个格式报出四档。
function effortConfigOptions(current) {
  return [{ id: 'effort', name: '思考强度', category: 'thought_level', type: 'select', currentValue: EFFORTS.includes(current) ? current : null,
    options: EFFORTS.map(value => ({ value, name: value })) }];
}

function editDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]; row[0] = i;
    for (let j = 1; j <= b.length; j++) { const tmp = row[j]; row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = tmp; }
  }
  return row[b.length];
}
function engineNames(engine) {
  return (Array.isArray(engine) ? engine : []).map(item => String(typeof item === 'string' ? item : item?.name || '').replace(/^\//, '').toLowerCase()).filter(Boolean);
}
// 会被发消息接口展开执行的（skill、自定义命令、插件命令）：清单里 type 为 local / local-jsx 的是终端内置命令，发过去只会变成普通文字。
function engineRuns(engine, name) {
  return (Array.isArray(engine) ? engine : []).some(item => engineNames([item])[0] === name && !/^local/.test(String(item?.type || '')));
}
const ownTerminal = name => (Object.hasOwn(TERMINAL, name) ? name : Object.hasOwn(ALIASES, name) ? ALIASES[name] : '');
const WELINK_SHADOWED = '本机装了同名技能「welink」，/welink 执行的是这个技能，不是内置的 WeLink 连接；要连 WeLink 个人助手，请先停用或改名这个技能';
function nearCommands(name, engine) {
  const all = [...new Set([...Object.keys(HUB), ...Object.keys(TERMINAL), ...engineNames(engine)])];
  return all.map(n => ({ n, d: n.startsWith(name) || name.startsWith(n) ? 0 : editDistance(name, n) }))
    .filter(x => x.d <= Math.max(2, Math.floor(name.length / 3))).sort((a, b) => a.d - b.d).slice(0, 4).map(x => '/' + x.n);
}

// engine：serve 报的命令清单；engineKnown=false 表示清单没读到，这时清单外的照常交给引擎，不误判「没有这个命令」。
// 返回里带 added 的是 2026-12-24 新补的命令：清单没读到时可能其实是同名技能，由调用方补读一次再定。
// 返回 null（不是斜杠命令、或交给原有逻辑 / 引擎）或 { action, name, args, ... }。
function routeLiteSlash(text, { engine = [], engineKnown = true } = {}) {
  if (typeof text !== 'string' || text.trim().includes('\n')) return null;
  const cmd = parse(text);
  if (!cmd) return null;
  const { name, args } = cmd;
  const base = { name, args, raw: cmd.raw };
  // 命令名只认字母数字开头（「/* 注释 */」「/-x」不是命令）。
  if (!/^[a-z0-9][a-z0-9:_.-]*$/i.test(cmd.original)) return null;
  if (PASS_THROUGH.has(name)) return null;
  if (NO_ARGS.has(name) && args) return null;
  if (Object.hasOwn(BLOCKED, name) && !(BLOCKED_BARE.has(name) && args) && !(name === 'cd' && args && !/^(?:"[^"]+"|\S*[\\/.~:]\S*)$/.test(args)) && !engineRuns(engine, name)) {
    return { ...base, action: 'blocked', reason: BLOCKED[name], ...(ADDED_BLOCKED.has(name) ? { added: true } : {}) };
  }
  if (Object.hasOwn(HUB, name)) return { ...base, action: name };
  // skill、自定义命令、插件命令：发消息接口会展开执行（真机：/git-ai 跑了技能脚本）
  if (engineRuns(engine, name)) return null;
  const canonical = ownTerminal(name);
  const added = !!canonical && (name !== canonical || Object.hasOwn(ADDED, canonical));
  if (canonical && !(args && added)) {
    // 旧写法 /welink-access：现在的 CodeAgent 只认 /welink，换成它再代输；同名技能占用时代输只会跑到技能，拦下说明。
    if (name === 'welink-access' && engineRuns(engine, 'welink')) return { ...base, action: 'blocked', message: `/welink-access 没有执行：${WELINK_SHADOWED}。` };
    return { ...base, ...(canonical === 'welink' ? { name: 'welink', raw: '/welink' } : {}), action: 'terminal', reason: TERMINAL[canonical], ...(added ? { added: true } : {}) };
  }
  if (!engineKnown) return null;
  // 不认识的词后面还跟着话（「/tmp 满了怎么办」）：是一句普通的话，照常发。
  if (args) return null;
  return { ...base, action: 'unknown', near: nearCommands(name, engine) };
}

// gatewayMcp：这个会话的工具经 Hub 按需启动（工具按需网关）——/mcp 在卡片里直接看工具状态，不再列进「后台终端」一组。
function helpText(engine = [], { gatewayMcp = false } = {}) {
  const items = (Array.isArray(engine) ? engine : []).filter(item => item && item.name);
  const line = (n, d) => `/${n}  ${d}`;
  const hub = gatewayMcp ? { ...HUB, mcp: '本机工具状态（运行中、按需、起不来的原因；/mcp retry 工具名 立即重试）' } : HUB;
  const terminal = { ...TERMINAL };
  if (gatewayMcp) delete terminal.mcp;
  if (engineRuns(engine, 'welink')) terminal.welink = WELINK_SHADOWED;
  const engineLines = items.slice(0, 60).map(item => line(item.name, String(item.description || '').replace(/\s+/g, ' ').slice(0, 60) || 'skill / 自定义命令'));
  return ['在卡片里直接用：', ...Object.entries(hub).map(([n, d]) => line(n, d)),
    '', `技能与自定义命令（${items.length} 个，照常发给 CodeAgent 执行）：`, ...(engineLines.length ? engineLines : ['（这次没读到清单）']),
    ...(items.length > 60 ? [`……另有 ${items.length - 60} 个，输入 / 可补全`] : []),
    '', '会自动在后台终端打开（结果在「后台」里看）：', ...Object.entries(terminal).map(([n, d]) => line(n, d))].join('\n');
}

// 工具按需网关下卡片里的 /mcp（2026-12-13）：CodeAgent 自己的 /mcp 只看得到「连着网关」，看不到工具进程真实情况；
// 这里按网关此刻的状态列：运行中、按需（用到才起）、起不来（原因 + 怎么修 + 多久后再试）。
// 起不来的原因只认几类常见报错给建议，认不出就原样给最后一行，不猜。
function fixHint(error) {
  const text = String(error || '');
  let m;
  if ((m = text.match(/spawn (\S+) ENOENT/i)) || (m = text.match(/'([^']+)'\s*(?:不是内部或外部命令|is not recognized)/i))) return `找不到命令 ${m[1]}：装好它，或在 .cac.json 里把命令写成完整路径`;
  if (/ENOENT|not found on PATH|找不到/i.test(text)) return '找不到启动命令：装好它，或在 .cac.json 里把命令写成完整路径';
  if ((m = text.match(/No module named '?([\w.]+)'?/))) return `Python 缺模块 ${m[1]}：在这个工具用的 Python 里装上它`;
  if (/UnicodeDecodeError: 'gbk'/i.test(text)) return '读文件时按 GBK 解码出错（文件多半是 UTF-8）：可在这个工具的 env 里加 PYTHONUTF8=1';
  if (/ECONNREFUSED|ETIMEDOUT|timed out|getaddrinfo/i.test(text)) return '连不上它要访问的服务：检查网络、代理或服务地址';
  if (/没完成握手|握手被拒/.test(text)) return '启动了但没按 MCP 协议应答：可能启动太慢，或这个命令不是 MCP 服务';
  const last = text.split(/[\r\n；]+/).map(s => s.trim()).filter(Boolean).pop() || '';
  return last.length > 120 ? last.slice(0, 120) + '…' : last;
}
function toolStatusText(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return '这个会话没有经 Hub 按需启动的本机工具（.cac.json 里没有登记 stdio 类 MCP）。';
  const tag = r => r.name + (r.tools != null ? `（${r.tools} 个工具）` : '') + (r.isolate ? '·每会话一份' : '');
  const running = list.filter(r => r.running > 0 || r.starting);
  const failing = list.filter(r => r.coolSec > 0);
  const idle = list.filter(r => !(r.running > 0 || r.starting) && !(r.coolSec > 0));
  const out = [`本机工具 ${list.length} 个，由 Hub 按需启动：用到才起、多个卡片会话共用、闲置自动收。`];
  if (running.length) out.push('', `运行中（${running.length}）：` + running.map(r => tag(r) + (r.starting && !r.running ? '·启动中' : r.running > 1 ? `·${r.running} 份` : '')).join('、'));
  if (idle.length) out.push('', `按需（${idle.length}，用到时再起）：` + idle.map(r => tag(r) + (r.startMs ? `·上次启动 ${(r.startMs / 1000).toFixed(1)} 秒` : '')).join('、'));
  if (failing.length) {
    out.push('', `起不来（${failing.length}）：`);
    for (const r of failing) out.push(`· ${r.name}：${fixHint(r.error)}（${r.coolSec} 秒后再试）`);
    out.push('想马上再试：/mcp retry 工具名');
  }
  out.push('', '关掉不用的工具：资源页的 MCP 开关。CodeAgent 自己的 /mcp 管理界面：点「后台」后在终端里输入 /mcp。');
  return out.join('\n');
}

function unknownText(route) {
  return `CodeAgent 没有 /${route.name} 这个命令，这条没有发给模型。` + (route.near?.length ? `\n相近的命令：${route.near.join('  ')}` : '')
    + '\n输入 /help 看本会话能用的全部命令。原文已放回输入框；如果这是一句普通的话，再按一次 Enter 就按原文发出。';
}

const fmt = n => (Number.isFinite(n) ? n.toLocaleString('en-US') : '?');
function contextText(c) {
  if (!c || c.used == null || !c.size) return '这次没读到上下文用量，请稍后再试。';
  const lines = [`上下文已用 ${fmt(c.used)} / ${fmt(c.size)} tokens（${c.percent ?? Math.round(c.used * 100 / c.size)}%）`];
  if (c.autoCompactAt) lines.push(`到 ${fmt(c.autoCompactAt)} tokens 会${c.autoCompact ? '自动压缩' : '需要手动 /compact'}`);
  const b = c.breakdown || {};
  const parts = [['用户消息', b.userMessageTokens], ['回答', b.assistantMessageTokens], ['工具调用', b.toolCallTokens], ['工具结果', b.toolResultTokens], ['附件与提示', b.attachmentTokens]]
    .filter(([, v]) => Number.isFinite(v) && v > 0).map(([k, v]) => `${k} ${fmt(v)}`);
  if (parts.length) lines.push('构成：' + parts.join(' · '));
  for (const cat of (c.categories || []).slice(0, 6)) if (cat.tokens) lines.push(`${cat.name} ${fmt(cat.tokens)}`);
  return lines.join('\n');
}

// 卡片输入框「/」列表里的内置命令：Hub 自己办的 + 会自动开后台终端的，和 CodeAgent 读出来的清单（可能还没读到）并成一份。
// 读到过清单时以它为准，清单里没有的终端命令不列（各版本命令不同）；/welink 始终列出。被同名技能占用的不列，免得选错。
// run：选中就直接执行，不用再按一次回车。
function pickerCommands(cached = [], { skills = [], card = true } = {}) {
  const taken = new Set([...skills, ...cached.filter(row => row.kind === 'skill' || row.kind === 'custom-command')].map(row => String(row.name).toLowerCase()));
  const builtin = cached.filter(row => (row.kind || 'command') === 'command');
  const known = new Set(builtin.map(row => row.name.toLowerCase()));
  const out = new Map();
  const mark = row => (row.name.toLowerCase() === 'welink' ? { ...row, ...(card ? { run: true } : {}), description: '连接 WeLink 个人助手（打开后台终端，选助手或扫码）' } : row);
  for (const row of builtin) if (!(ownTerminal(row.name.toLowerCase()) && taken.has(row.name.toLowerCase()))) out.set(row.name.toLowerCase(), mark(row));
  const add = (name, description) => { if (!out.has(name) && !taken.has(name)) out.set(name, mark({ name, aliases: [], description, kind: 'command' })); };
  if (card) {
    for (const [name, description] of Object.entries(HUB)) add(name, description);
    for (const [name, description] of Object.entries(TERMINAL)) if (!known.size || known.has(name)) add(name, description);
  }
  add('welink', '');
  return [...out.values(), ...cached.filter(row => (row.kind || 'command') !== 'command')];
}

module.exports = { pickerCommands, WELINK_SHADOWED, routeLiteSlash, helpText, unknownText, contextText, fixHint, toolStatusText, thinkingConfigFor, effortConfigOptions, EFFORTS, EFFORT_VALUES, EFFORT_BUDGET, HUB, TERMINAL, BLOCKED };

// 输入框旧的「技能菜单」拦截（composer-codeagent-skills，读屏时代给 PTY 用）：Lite 开了 slashRoute 时只留 /skills 与不带参数的 /model
// 打开选择框，其余斜杠命令交给 liteSlash（否则 /compact /context /help /undo 会被它截走并强切后台，审查 P1-1）。
function legacyMenuAllowed(session, text) {
  const lite = session?.codeagentRunMode === 'serve' && session?.nativeRuntime?.liteParity?.slashRoute !== false;
  if (!lite) return true;
  const cmd = parse(String(text || '').trim());
  if (!cmd) return true;
  return cmd.name === 'skills' || (cmd.name === 'model' && !cmd.args);
}
module.exports.legacyMenuAllowed = legacyMenuAllowed;
