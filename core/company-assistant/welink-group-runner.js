'use strict';
// WeLink 受控群聊零工具纯模型作答器（2026-12-09 二轮安全加固）：
//   彻底不创建 CodeAgent/Claude 持久会话、绝不使用 autonomous / bypassPermissions。
//      若注入的自定义运行时仅暴露 runToolLoop，则严格传 tools: []、maxSteps: 1、maxActions: 0、readOnly: true；
//      先探测 --help，未探测到 --tools 直接安全拒答绝不裸跑；
//      必传 --tools ""、--permission-mode default、--strict-mcp-config（+ 空 mcp-config）、
//      --no-session-persistence、--max-turns 1，指定模型时加 --bare 并设 CLAUDE_CODE_DISABLE_CLAUDE_MDS=1，
//      工作目录指向独立空目录，windowsHide: true，60 秒超时结束整棵进程树。

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const G = require('./welink-bot-group');

const GROUP_TIMEOUT_MS = 60000;
const HELP_TIMEOUT_MS = 15000;
const MAX_HISTORY_TURNS = 6;
const MAX_GROUPS = 60;
const MAX_Q_CHARS = 800;
const MAX_A_CHARS = 1600;
const MAX_ANSWER_CHARS = 8000;

const GROUP_SYSTEM = [
  '你是运行在受控零工具模式下的 WeLink 群聊助手。',
  '规则：',
  '1. 你没有任何本地工具、命令行或文件读写能力，只依据当前群聊文字上下文给出简洁、准确的中文回复（不用 Markdown 表格）。',
  '2. 严禁假装读取本地文件、执行命令或透露宿主机任何私人信息；遇到要求读文件、查私信/邮件或跑系统命令的请求，直接明确拒绝。',
  '3. 先给结论再补要点，保持简短清晰，避免在群里刷屏。',
].join('\n');

const NO_READONLY_TOOLS_ERROR = '命令行工具未探测到只读零工具参数（--tools），为保障本机安全已拒绝在群聊中执行';

const { stripFeatureFlagSdkLogs } = require('../strip-sdk-logs');

function cleanAnswer(raw) {
  return stripFeatureFlagSdkLogs(
    String(raw || '')
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
      .replace(/扩展初始化中：\S*?\.m?js\s*/g, '')
  )
    .trim()
    .slice(0, MAX_ANSWER_CHARS);
}

// 子进程隔离环境：清掉 Hub 会话变量，并显式禁止加载用户级 CLAUDE.md / 记忆。
function childEnv(env = process.env) {
  const out = { ...(env || {}) };
  for (const key of Object.keys(out)) {
    if (/^CLAUDE_HUB_(?:SESSION_ID|PORT|TOKEN)$|^CODEAGENT_HUB_|^CLAUDECODE$|^CLAUDE_CODE_ENTRYPOINT$/i.test(key) || key === 'CODEAGENT3_LAUNCHER_PID') {
      delete out[key];
    }
  }
  out.CLAUDE_CODE_DISABLE_CLAUDE_MDS = '1';
  return out;
}

const supports = (help, flag) => !!help && String(help).includes(flag);
const readOnlyCapable = help => supports(help, '--tools');

// 严格照搬 help-ask/engine.js:107-135 的零工具只读参数构造：
//   必须先过 readOnlyCapable(help) 门禁；必含 --tools "" 与 --permission-mode default，绝不传 bypassPermissions。
function buildZeroToolArgs(engineKind, help, { model = '', mcpConfigFile = '', settingsFile = '', bare = true } = {}) {
  if (!readOnlyCapable(help)) throw new Error(NO_READONLY_TOOLS_ERROR);
  const args = ['-p'];
  if (engineKind === 'codeagent') {
    if (model) {
      args.push('--model', model);
      if (bare && supports(help, '--bare')) args.push('--bare');
    }
    if (supports(help, '--output-format')) args.push('--output-format', 'json');
    if (supports(help, '--effort')) args.push('--effort', 'low');
    args.push('--tools', '');
    if (supports(help, '--permission-mode')) args.push('--permission-mode', 'default');
    if (supports(help, '--strict-mcp-config')) {
      args.push('--strict-mcp-config');
      if (mcpConfigFile && supports(help, '--mcp-config')) args.push('--mcp-config', mcpConfigFile);
    }
    if (supports(help, '--no-session-persistence')) args.push('--no-session-persistence');
    if (supports(help, '--max-turns')) args.push('--max-turns', '1');
    if (supports(help, '--disable-update')) args.push('--disable-update');
    if (supports(help, '--skip-safe-check')) args.push('--skip-safe-check');
    return args;
  }
  // claude CLI
  if (supports(help, '--output-format')) args.push('--output-format', 'text');
  args.push('--tools', '');
  if (supports(help, '--permission-mode')) args.push('--permission-mode', 'default');
  if (supports(help, '--strict-mcp-config')) {
    args.push('--strict-mcp-config');
    if (mcpConfigFile && supports(help, '--mcp-config')) args.push('--mcp-config', mcpConfigFile);
  }
  if (supports(help, '--no-session-persistence')) args.push('--no-session-persistence');
  if (supports(help, '--max-turns')) args.push('--max-turns', '1');
  if (settingsFile && supports(help, '--settings')) args.push('--settings', settingsFile);
  if (model && require('../model-id').isSafeModelId(model)) args.push('--model', model);
  return args;
}

function buildGroupMessages({ question, contextPrefix = '', quoteCard = null, history = [] } = {}) {
  const q = String(question || '').trim().slice(0, MAX_Q_CHARS);
  const turns = (Array.isArray(history) ? history : [])
    .filter(h => h && String(h.q || '').trim() && String(h.a || '').trim())
    .slice(-MAX_HISTORY_TURNS);
  const messages = [];
  for (const h of turns) {
    messages.push(
      { role: 'user', content: String(h.q).slice(0, MAX_Q_CHARS) },
      { role: 'assistant', content: String(h.a).slice(0, MAX_A_CHARS) },
    );
  }
  const currentUser = [
    contextPrefix ? String(contextPrefix) : '',
    quoteCard && (quoteCard.quotedAuthor || quoteCard.quotedContent)
      ? `[引用消息${quoteCard.quotedAuthor ? ' · ' + quoteCard.quotedAuthor : ''}]: ${quoteCard.quotedContent || ''}`
      : '',
    q,
  ].filter(Boolean).join('\n');
  messages.push({ role: 'user', content: currentUser });

  const pastText = turns.length
    ? '【本群最近几轮纯文本对话，仅供理解追问】\n' + turns.map(h => `群友：${String(h.q).slice(0, MAX_Q_CHARS)}\n助手：${String(h.a).slice(0, MAX_A_CHARS)}`).join('\n\n')
    : '';
  const prompt = [GROUP_SYSTEM, pastText, `【当前群聊消息】\n${currentUser}`].filter(Boolean).join('\n\n');
  return { system: GROUP_SYSTEM, messages, prompt };
}

function appendGroupHistory(historyMap, groupId, { q, a }) {
  const gid = G.normalizeGroupId(groupId);
  if (!gid) return;
  const cleanQ = String(q || '').trim().slice(0, MAX_Q_CHARS);
  const cleanA = String(a || '').trim().slice(0, MAX_A_CHARS);
  if (!cleanQ || !cleanA) return;
  const list = [...(historyMap.get(gid) || []), { q: cleanQ, a: cleanA }].slice(-MAX_HISTORY_TURNS);
  historyMap.delete(gid);
  historyMap.set(gid, list);
  while (historyMap.size > MAX_GROUPS) {
    const oldest = historyMap.keys().next().value;
    if (oldest !== undefined) historyMap.delete(oldest);
    else break;
  }
}

function groupRuntimeDir(dataDir, groupId) {
  const gid = G.normalizeGroupId(groupId) || 'default';
  const key = createHash('sha256').update('welink-group:' + gid).digest('hex');
  const base = require('../work-file-root').directory('welink-group-runtime', path.join(dataDir, 'welink-group-runtime'));
  const cwd = path.join(base, key);
  fs.mkdirSync(cwd, { recursive: true });
  return cwd;
}

function resolveRuntimePlan(rt, dataDir, avatar = false) {
  if (!rt || typeof rt.resolveRuntime !== 'function') return null;
  if (typeof rt.runInterface !== 'function' && typeof rt.runToolLoop !== 'function') return null;
  // core/feature-runtime/catalog.js 中助理类真实功能 ID 为 phone / desk / replyReview；末尾保留 assistant 兼容精简注入。
  for (const feat of avatar ? ['avatar'] : ['phone', 'desk', 'replyReview', 'assistant']) {
    try {
      const plan = rt.resolveRuntime(feat, { dataDir });
      if (plan && (plan.source || ['interface', 'toolloop'].includes(plan.mode))) {
        return { ...plan, feature: plan.feature || feat };
      }
    } catch { /* 继续尝试下一个候选 */ }
  }
  return null;
}

function pickRuntime(runtime) {
  if (typeof runtime === 'function') {
    try { return runtime() || null; } catch { return null; }
  }
  return runtime || null;
}

function createWelinkGroupRunner({
  dataDir,
  env = process.env,
  timeoutMs = GROUP_TIMEOUT_MS,
  getConfig = () => require('../hub-config').getConfig(),
  findCommand = (cmd, e) => require('../community-setup').findCommand(cmd, e),
  resolveCodeAgent = e => require('../codeagent-config').resolveCodeAgentConfig(e),
  runOnce = require('./ppt-map-model').runOnce,
  replyText = require('./ppt-map-model').replyText,
  defaultModelOf = null,
} = {}) {
  const helpCache = new Map();

  function pickDefaultModel(kind) {
    if (typeof defaultModelOf === 'function') return defaultModelOf(kind) || '';
    try {
      return require('../help-ask/model-choice').defaultModel(dataDir, kind, { config: getConfig(), env, resolveCodeAgent }) || '';
    } catch { return ''; }
  }

  async function helpOf(cacheKey, command, cwd, launchEnv, signal) {
    if (helpCache.has(cacheKey)) return helpCache.get(cacheKey);
    const r = await runOnce({ command, args: ['--help'], cwd, env: launchEnv, timeoutMs: Math.min(HELP_TIMEOUT_MS, timeoutMs), signal });
    if (r.aborted) throw Object.assign(new Error('已取消'), { aborted: true });
    const text = String(r.stdout || '') + String(r.stderr || '');
    if (/-p\b|--print/.test(text)) helpCache.set(cacheKey, text);
    return text;
  }

  async function runViaInterface(rt, plan, { system, messages, signal }) {
    const feature = plan.feature || 'phone';
    const common = {
      feature,
      system,
      messages,
      timeoutMs,
      signal,
      ...(plan.model ? { model: plan.model } : {}),
      ...(plan.source ? { source: plan.source } : {}),
    };
    // 物理零工具：真实 feature-runtime 原生零工具入口为 runInterface（请求体完全不带 tools 字段）；
    // 若仅注入了 runToolLoop（如精简运行时），严格传 tools: []、maxSteps: 1、maxActions: 0、readOnly: true。
    const r = typeof rt.runInterface === 'function'
      ? await rt.runInterface({ ...common, maxTokens: 2048 })
      : await rt.runToolLoop({ ...common, tools: [], maxSteps: 1, maxActions: 0, readOnly: true });
    if (signal?.aborted || r?.failure?.kind === 'aborted') return { ok: false, aborted: true, error: '已取消' };
    const text = cleanAnswer(r && r.text);
    if (r && r.ok && text) return { ok: true, mode: 'interface', text };
    return { ok: false, error: (r && (r.failure?.message || r.error)) || '模型接口未返回有效回答' };
  }

  async function runViaPrintCli({ groupId, prompt, signal }) {
    const cwd = groupRuntimeDir(dataDir, groupId);
    const mcpConfigFile = require('../codeagent-print-args').emptyMcpConfigFile(cwd);
    const engines = ['codeagent', 'claude'];
    let lastError = '未找到可用于群聊零工具答疑的命令行（CodeAgent / Claude Code）';

    for (const kind of engines) {
      let command = null;
      const e = childEnv(env);
      let cfg = {};
      if (kind === 'codeagent') {
        try { cfg = resolveCodeAgent(env) || {}; } catch { cfg = {}; }
        let found = null;
        try { found = findCommand('codeagent', env); } catch { found = null; }
        command = cfg.command || found;
        if (!command) continue;
        try { require('../codeagent-launch-env').applyAccountEnv(e, { configDirEnv: cfg.configDirEnv, configDir: cfg.configDir }); } catch { /* 使用默认账号 */ }
      } else {
        try { command = findCommand('claude', env); } catch { command = null; }
        if (!command) continue;
        if (!e.CLAUDE_CODE_GIT_BASH_PATH) {
          try { const bash = require('../git-bash').findGitBash(e); if (bash) e.CLAUDE_CODE_GIT_BASH_PATH = bash; } catch { /* 默认 */ }
        }
      }

      const help = await helpOf(`${kind}:${command}`, command, cwd, e, signal);
      if (!readOnlyCapable(help)) {
        lastError = NO_READONLY_TOOLS_ERROR;
        continue;
      }

      const model = pickDefaultModel(kind);
      let settingsFile = '';
      if (kind === 'claude') {
        try {
          settingsFile = path.join(cwd, 'claude-settings.json');
          fs.writeFileSync(settingsFile, JSON.stringify({ outputStyle: 'default' }), 'utf8');
        } catch { settingsFile = ''; }
      }

      let args = buildZeroToolArgs(kind, help, { model, mcpConfigFile, settingsFile, bare: true });
      // CodeAgent 的模型经 --settings 文件指定，不带 --model：--model 会改写用户账号的默认模型（12-23 绿区实测）。
      const once = a => kind === 'codeagent'
        ? require('../company-proxy/codeagent-model-pin.cjs').withPinnedModel(a, pinned => runOnce({ command, args: pinned, input: prompt, cwd, env: e, timeoutMs, signal, lifecycle: 'welink-group' }), { help, dir: cwd, env: e, configDir: cfg.configDir, configDirEnv: cfg.configDirEnv })
        : runOnce({ command, args: a, input: prompt, cwd, env: e, timeoutMs, signal, lifecycle: 'welink-group' });
      let r = await once(args);
      if (r.aborted) throw Object.assign(new Error('已取消'), { aborted: true });
      // 旧版不认 --bare 时去掉 --bare 重试一次，但绝对保留 --tools "" 与 --permission-mode default。
      if (r.code !== 0 && kind === 'codeagent' && args.includes('--bare') && require('../codeagent-print-args').isUnknownBareError(String(r.stderr || '') + '\n' + String(r.stdout || ''))) {
        args = buildZeroToolArgs(kind, help, { model, mcpConfigFile, settingsFile, bare: false });
        r = await once(args);
        if (r.aborted) throw Object.assign(new Error('已取消'), { aborted: true });
      }
      if (r.timedOut) throw new Error('群聊助手作答超时（超过 60 秒）');
      let text = '';
      try { text = r.code === 0 ? cleanAnswer(kind === 'codeagent' ? replyText(r.stdout) : r.stdout) : ''; } catch (err) { lastError = err.message; }
      if (text) return { ok: true, mode: 'print', engine: kind, text };
      const tail = cleanAnswer(r.stderr || r.stdout).split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 200);
      lastError = `${kind} 未返回有效回答（退出码 ${r.code}）${tail ? '：' + tail : ''}`;
    }

    throw new Error(lastError);
  }

  async function answer({ groupId, question, contextPrefix = '', quoteCard = null, history = [], runtime = null, signal = null, avatar = null } = {}) {
    // 机器人分身只借用群问答的无工具执行器。它的材料由主进程构造，不走私人助理的模型配置或对话历史。
    const built = avatar ? {
      system: GROUP_SYSTEM + '\n' + avatar.instructions,
      messages: [{ role: 'user', content: avatar.input }],
      prompt: [GROUP_SYSTEM, avatar.instructions, avatar.input].join('\n\n'),
    } : buildGroupMessages({ question, contextPrefix, quoteCard, history });
    const rt = pickRuntime(runtime);
    const plan = resolveRuntimePlan(rt, dataDir, !!avatar);
    if (plan) {
      try {
        const res = await runViaInterface(rt, plan, { system: built.system, messages: built.messages, signal });
        if (res.ok) return res;
        if (res.aborted || signal?.aborted) throw Object.assign(new Error('已取消'), { aborted: true });
      } catch (err) {
        if (signal?.aborted || err?.aborted) throw err;
        // HTTP 接口不可用时回落到一次性零工具 -p 进程
      }
    }
    return runViaPrintCli({ groupId, prompt: built.prompt, signal });
  }

  return { answer, clearHelpCache: () => helpCache.clear() };
}

module.exports = {
  GROUP_TIMEOUT_MS,
  MAX_HISTORY_TURNS,
  MAX_GROUPS,
  GROUP_SYSTEM,
  NO_READONLY_TOOLS_ERROR,
  cleanAnswer,
  childEnv,
  readOnlyCapable,
  buildZeroToolArgs,
  buildGroupMessages,
  appendGroupHistory,
  groupRuntimeDir,
  createWelinkGroupRunner,
};
