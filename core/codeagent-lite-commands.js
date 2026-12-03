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
// 会让 Hub 的会话记录对不上的命令：一律不执行，说明该用哪个入口（/new /clear /fork /resume /login /logout 由 AcpSession 原有逻辑拦）
const BLOCKED = {
  exit: '会结束这个会话的引擎。要关会话请用会话列表的关闭', quit: '会结束这个会话的引擎。要关会话请用会话列表的关闭',
  branch: '会分叉出另一条对话，Hub 的会话记录会对不上。要分支请用消息菜单里的「从这里分支」',
};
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
function nearCommands(name, engine) {
  const all = [...new Set([...Object.keys(HUB), ...Object.keys(TERMINAL), ...engineNames(engine)])];
  return all.map(n => ({ n, d: n.startsWith(name) || name.startsWith(n) ? 0 : editDistance(name, n) }))
    .filter(x => x.d <= Math.max(2, Math.floor(name.length / 3))).sort((a, b) => a.d - b.d).slice(0, 4).map(x => '/' + x.n);
}

// engine：serve 报的命令清单；engineKnown=false 表示清单没读到，这时清单外的照常交给引擎，不误判「没有这个命令」。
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
  if (BLOCKED[name]) return { ...base, action: 'blocked', reason: BLOCKED[name] };
  if (HUB[name]) return { ...base, action: name };
  // skill、自定义命令、插件命令：发消息接口会展开执行（真机：/git-ai 跑了技能脚本）
  if (engineNames(engine).includes(name)) return null;
  if (TERMINAL[name]) return { ...base, action: 'terminal', reason: TERMINAL[name] };
  if (!engineKnown) return null;
  // 不认识的词后面还跟着话（「/tmp 满了怎么办」）：是一句普通的话，照常发。
  if (args) return null;
  return { ...base, action: 'unknown', near: nearCommands(name, engine) };
}

function helpText(engine = []) {
  const items = (Array.isArray(engine) ? engine : []).filter(item => item && item.name);
  const line = (n, d) => `/${n}  ${d}`;
  const engineLines = items.slice(0, 60).map(item => line(item.name, String(item.description || '').replace(/\s+/g, ' ').slice(0, 60) || 'skill / 自定义命令'));
  return ['在卡片里直接用：', ...Object.entries(HUB).map(([n, d]) => line(n, d)),
    '', `技能与自定义命令（${items.length} 个，照常发给 CodeAgent 执行）：`, ...(engineLines.length ? engineLines : ['（这次没读到清单）']),
    ...(items.length > 60 ? [`……另有 ${items.length - 60} 个，输入 / 可补全`] : []),
    '', '会自动在后台终端打开（结果在「后台」里看）：', ...Object.entries(TERMINAL).map(([n, d]) => line(n, d))].join('\n');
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

module.exports = { routeLiteSlash, helpText, unknownText, contextText, thinkingConfigFor, effortConfigOptions, EFFORTS, EFFORT_VALUES, EFFORT_BUDGET, HUB, TERMINAL, BLOCKED };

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
