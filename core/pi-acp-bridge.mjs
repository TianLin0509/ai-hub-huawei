// pi 卡片桥（2026-12-08）：pi 没有官方 ACP，但自带 `--mode rpc`（stdin / stdout 上的 JSONL 命令与事件）。
// 这个小进程对 Hub 说 ACP（换行分隔的 JSON-RPC 2.0，由通用 AcpSession 驱动），对下起一个 `pi --mode rpc`，两边互译：
//   initialize / session/new / session/load（回放历史）/ session/prompt / session/cancel / session/set_mode / session/set_config_option（模型、思考强度）
//   pi 的流式事件 → session/update（agent_message_chunk、agent_thought_chunk、tool_call、tool_call_update、usage_update）
//   Hub 权限关卡（core/pi-hub-gate.mjs，card 档）的确认框 → session/request_permission，Hub 按会话的权限档代答或交卡片确认。
// 会话就是 pi 自己的会话（~/.pi/agent/sessions/…jsonl），新建由 pi 定编号，接回用 --session-id <编号>；终端里 pi --session-id 同一个编号就是同一段对话。
//
// 子进程一律隐藏窗口；Hub 结束会话时按桥的 PID 结束整棵进程树（main/acp-client.js），桥自己在 stdin 关闭时也会收掉 pi。
import { spawn, spawnSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { GATE_PREFIX, toolKind, inspectPaths } from './pi-hub-gate.mjs';

const launch = (() => { try { return JSON.parse(process.env.AI_HUB_PI_RPC || '{}'); } catch { return {}; } })();
const gateToken = String(process.env.AI_HUB_PI_GATE_TOKEN || '');
const log = text => { try { process.stderr.write('[pi-bridge] ' + text + '\n'); } catch {} };

// ---------- 对 Hub：ACP ----------
let nextOutId = 1;
const outPending = new Map();
const writeHub = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const respond = (id, result) => writeHub({ id, result: result ?? null });
const respondError = (id, message, code = -32000) => writeHub({ id, error: { code, message: String(message) } });
const notify = (method, params) => writeHub({ method, params });
const requestHub = (method, params) => new Promise((resolve, reject) => {
  const id = 'pi-bridge-' + nextOutId++;
  outPending.set(id, { resolve, reject });
  writeHub({ id, method, params });
});
const update = u => session && notify('session/update', { sessionId: session.id, update: u });

// ---------- 对下：pi --mode rpc ----------
let pi = null;
let session = null;        // { id, file, cwd }
let piSeq = 1;
const piPending = new Map();
function sendPi(command) {
  const id = 'b' + piSeq++;
  return new Promise((resolve, reject) => {
    if (!pi || pi.exitCode != null) return reject(new Error('pi 已退出'));
    piPending.set(id, { resolve, reject });
    pi.stdin.write(JSON.stringify({ id, ...command }) + '\n');
  });
}
async function piCommand(command) {
  const r = await sendPi(command);
  if (!r.success) throw new Error(r.error || `pi 命令失败：${command.type}`);
  return r.data;
}
function startPi(cwd, sessionArgs) {
  if (!launch.command) throw new Error('缺少 pi 启动参数（AI_HUB_PI_RPC）');
  const args = [...(launch.args || []), '--mode', 'rpc', ...sessionArgs];
  // 桥自己的启动参数不传给 pi（扩展能读到环境变量）。
  const env = { ...process.env }; delete env.AI_HUB_PI_RPC;
  pi = spawn(launch.command, args, { cwd, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
  pi.stdin.on('error', error => log('写给 pi 失败：' + error.message));
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  pi.stdout.on('data', bytes => {
    buffer += decoder.write(bytes);
    let i;
    // 只按 LF 切（pi 的 JSON 里可以有 U+2028 / U+2029，不能用 readline）。
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i).replace(/\r$/, ''); buffer = buffer.slice(i + 1);
      if (!line.trim()) continue;
      let record; try { record = JSON.parse(line); } catch { log('pi 输出了无法解析的一行'); continue; }
      try { onPi(record); } catch (error) { log('处理 pi 事件出错：' + error.message); }
    }
  });
  pi.stderr.on('data', d => { try { process.stderr.write(d); } catch {} });
  pi.on('error', error => { log('pi 启动失败：' + error.message); process.exit(1); });
  pi.on('exit', (code, signal) => {
    for (const p of piPending.values()) p.reject(new Error('pi 已退出'));
    piPending.clear();
    if (!shuttingDown) { log(`pi 已退出（${code ?? signal}）`); process.exit(typeof code === 'number' && code !== 0 ? code : 1); }
  });
}

// ---------- 会话状态 ----------
let mode = 'build';              // build / plan（plan 时桥自己也拒掉改文件、运行命令，Hub 侧再兜一层）
let turn = null;                 // { id, resolve, msgSeq, assistantId, aborted }
const gateDialogs = new Map();   // pi 的对话框 id → { toolCallId }
let model = null, thinking = null, thinkingLevels = [], models = [];
const modelId = m => m ? `${m.provider}/${m.id}` : '';

function modes() {
  return { currentModeId: mode, availableModes: [{ id: 'build', name: '执行', description: '按 Hub 权限档执行' }, { id: 'plan', name: '只讨论不改', description: '改文件、运行命令一律拒绝' }] };
}
function configOptions() {
  const opts = [];
  // 显示给界面的模型表：当前模型、Hub 线路（deepseek / hub-tokenplan / company-proxy）排前，最多 80 个；切模型时按完整表校验。
  const hubFirst = m => modelId(m) === modelId(model) ? 0 : /^(deepseek|hub-|company-)/.test(m.provider || '') ? 1 : 2;
  const list = (models.length ? [...models].sort((a, b) => hubFirst(a) - hubFirst(b)) : model ? [model] : []).slice(0, 80);
  if (list.length) opts.push({ id: 'model', name: '模型', category: 'model', type: 'select', currentValue: modelId(model),
    options: list.map(m => ({ value: modelId(m), name: `${m.name || m.id} · ${m.provider}` })) });
  if (thinkingLevels.length) opts.push({ id: 'reasoning_effort', name: '思考强度', category: 'thought_level', type: 'select', currentValue: thinking || thinkingLevels[0],
    options: thinkingLevels.map(v => ({ value: v, name: v })) });
  return opts;
}
async function refreshState() {
  const state = await piCommand({ type: 'get_state' });
  model = state.model || null; thinking = state.thinkingLevel || null;
  try { models = ((await piCommand({ type: 'get_available_models' })).models || []); } catch { models = []; }
  if (model && !models.some(m => modelId(m) === modelId(model))) models.unshift(model);
  try { thinkingLevels = (await piCommand({ type: 'get_available_thinking_levels' })).levels || []; } catch { thinkingLevels = []; }
  return state;
}
async function announceCommands() {
  try {
    const data = await piCommand({ type: 'get_commands' });
    const list = (data.commands || []).map(c => ({ name: String(c.name || '').replace(/^\//, ''), description: c.description || '' })).filter(c => c.name);
    update({ sessionUpdate: 'available_commands_update', availableCommands: list });
  } catch { /* 拿不到命令清单不影响对话 */ }
}

// ---------- pi 消息 → ACP 更新 ----------
const textOf = content => typeof content === 'string' ? content
  : (content || []).filter(b => b?.type === 'text').map(b => b.text || '').join('\n');
const toolTitle = (name, args) => {
  if (name === 'bash' || name === 'powershell') return name + ': ' + String(args?.command || '').slice(0, 200);
  if (args && typeof args.path === 'string') return `${name}: ${args.path}`;
  return name;
};
const toolCallUpdate = (name, id, args, status) => ({ sessionUpdate: 'tool_call', toolCallId: id, title: toolTitle(name, args), kind: toolKind(name),
  status, rawInput: args || {}, ...locationsOf(name, args) });
// 工具卡上的路径：和关卡同一套解析（pi 自己的规则 + 真实路径）；解析不了或是 .env 类文件就不给，Hub 的自动改文件因此不会自动放行它。
function locationsOf(name, args) {
  if (!session?.cwd || typeof args?.path !== 'string') return {};
  const info = inspectPaths(name, args, session.cwd);
  return info.unresolved || info.secret || !info.resolved.length ? {} : { locations: info.resolved.map(path => ({ path })) };
}
const resultContent = result => {
  const text = textOf(result?.content);
  return text ? [{ type: 'content', content: { type: 'text', text } }] : [];
};
// 接回时把 pi 记下的历史按 ACP 回放（AcpSession 开了 importReplayTurns，会把卡片里没有的尾部轮次补进来）。
function replay(messages) {
  let n = 0;
  for (const message of messages || []) {
    const id = `pi-${message.role}-${Number(message.timestamp) || 0}-${n++}`;
    if (message.role === 'user') update({ sessionUpdate: 'user_message_chunk', messageId: id, content: { type: 'text', text: textOf(message.content) } });
    else if (message.role === 'assistant') {
      for (const block of message.content || []) {
        if (block.type === 'text' && block.text) update({ sessionUpdate: 'agent_message_chunk', messageId: id, content: { type: 'text', text: block.text } });
        else if (block.type === 'thinking' && block.thinking) update({ sessionUpdate: 'agent_thought_chunk', messageId: id + ':t', content: { type: 'text', text: block.thinking } });
        else if (block.type === 'toolCall') update(toolCallUpdate(block.name, block.id, block.arguments, 'pending'));
      }
      if (message.stopReason === 'error' && message.errorMessage) update({ sessionUpdate: 'agent_message_chunk', messageId: id + ':e', content: { type: 'text', text: `API Error（pi 报错）: ${String(message.errorMessage).replace(/\s+/g, ' ')}` } });
    } else if (message.role === 'toolResult') {
      update({ sessionUpdate: 'tool_call_update', toolCallId: message.toolCallId, status: message.isError ? 'failed' : 'completed', content: resultContent(message) });
    }
  }
}

function onPi(r) {
  if (r.type === 'response') {
    const p = r.id && piPending.get(r.id);
    if (p) { piPending.delete(r.id); p.resolve(r); }
    return;
  }
  if (r.type === 'extension_ui_request') return onDialog(r);
  if (!turn) return;
  if (r.type === 'message_start' && r.message?.role === 'assistant') turn.assistantId = `${turn.id}-a${++turn.msgSeq}`;
  else if (r.type === 'message_update') {
    const e = r.assistantMessageEvent || {};
    const messageId = turn.assistantId || `${turn.id}-a0`;
    if (e.type === 'text_delta' && e.delta) update({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: e.delta } });
    else if (e.type === 'thinking_delta' && e.delta) update({ sessionUpdate: 'agent_thought_chunk', messageId: messageId + ':t', content: { type: 'text', text: e.delta } });
  } else if (r.type === 'message_end' && r.message?.role === 'assistant') {
    const m = r.message;
    if (m.stopReason === 'error' && m.errorMessage) update({ sessionUpdate: 'agent_message_chunk', messageId: (turn.assistantId || turn.id) + ':e',
      content: { type: 'text', text: `API Error（pi 报错）: ${String(m.errorMessage).replace(/\s+/g, ' ')}` } });
    const used = Number(m.usage?.totalTokens), size = Number(model?.contextWindow);
    if (used > 0 && size > 0) update({ sessionUpdate: 'usage_update', used, size });
  } else if (r.type === 'tool_execution_start') {
    update(toolCallUpdate(r.toolName, r.toolCallId, r.args, 'pending'));
  } else if (r.type === 'tool_execution_update') {
    update({ sessionUpdate: 'tool_call_update', toolCallId: r.toolCallId, status: 'in_progress', content: resultContent(r.partialResult) });
  } else if (r.type === 'tool_execution_end') {
    update({ sessionUpdate: 'tool_call_update', toolCallId: r.toolCallId, status: r.isError ? 'failed' : 'completed', content: resultContent(r.result),
      rawOutput: { isError: !!r.isError, durationMs: r.durationMs } });
  } else if (r.type === 'agent_settled') {
    const t = turn; turn = null;
    t.resolve({ stopReason: r.aborted || t.aborted ? 'cancelled' : 'end_turn' });
  }
}

// pi 的扩展对话框：Hub 关卡的权限确认 → ACP 权限请求；别的扩展的对话框卡片里显示不了，直接取消（扩展按「用户取消」处理）。
async function onDialog(r) {
  if (!['select', 'confirm', 'input', 'editor'].includes(r.method)) return;   // 通知、状态栏这些不用回
  const answer = payload => { try { pi.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: r.id, ...payload }) + '\n'); } catch {} };
  const title = String(r.title || '');
  let info = null;
  if (r.method === 'select' && title.startsWith(GATE_PREFIX)) { try { info = JSON.parse(title.slice(GATE_PREFIX.length)); } catch { info = null; } }
  if (!info || !gateToken || info.t !== gateToken) { log('卡片里显示不了 pi 扩展的对话框，已取消：' + title.slice(0, 80)); return answer({ cancelled: true }); }
  if (!session || !turn || turn.aborted) return answer({ value: 'reject' });
  // 只讨论不改：只读工具以外桥里先拒（白名单，和关卡同口径；Hub 侧 planRejectKinds 也会拒），告诉 pi 是「只讨论不改」拦下的。
  if (mode === 'plan' && info.kind !== 'read') return answer({ value: 'plan_deny' });
  gateDialogs.set(r.id, { toolCallId: info.toolCallId });
  try {
    const result = await requestHub('session/request_permission', { sessionId: session.id,
      toolCall: { toolCallId: info.toolCallId, title: info.title, kind: info.kind, status: 'pending', rawInput: info.input || {},
        ...(Array.isArray(info.paths) && info.paths.length ? { locations: info.paths.map(path => ({ path })) } : {}) },
      options: [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }, { optionId: 'reject', name: '拒绝', kind: 'reject_once' }] });
    if (!gateDialogs.has(r.id)) return;   // 已被停止收掉
    const allowed = result?.outcome?.outcome === 'selected' && result.outcome.optionId === 'allow';
    answer({ value: allowed ? 'allow' : mode === 'plan' ? 'plan_deny' : 'reject' });
    if (allowed) update({ sessionUpdate: 'tool_call_update', toolCallId: info.toolCallId, status: 'in_progress' });
  } catch (error) {
    if (gateDialogs.has(r.id)) answer({ value: 'reject' });
    log('权限请求失败，已拒绝：' + error.message);
  } finally { gateDialogs.delete(r.id); }
}

// ---------- ACP 方法 ----------
async function newOrLoad(params, load) {
  if (session) throw new Error('这个 pi 卡片进程已有会话');
  const cwd = params.cwd || process.cwd();
  const id = load ? String(params.sessionId || '') : '';
  if (load && !/^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$|^[A-Za-z0-9]$/.test(id)) throw new Error('pi 会话编号不合法：' + id);
  startPi(cwd, load ? ['--session-id', id] : []);
  const state = await refreshState();
  if (load && state.sessionId !== id) throw new Error('pi 接回的不是原会话');
  session = { id: state.sessionId, file: state.sessionFile || null, cwd };
  if (load) replay((await piCommand({ type: 'get_messages' })).messages);
  announceCommands();
  return { sessionId: session.id, modes: modes(), configOptions: configOptions(), _meta: { piSessionFile: session.file } };
}
async function prompt(params) {
  if (!session || params.sessionId !== session.id) throw new Error('会话不存在');
  if (turn) throw new Error('上一轮还没结束');
  const text = (params.prompt || []).map(b => b?.type === 'text' ? b.text || '' : b?.type === 'resource_link' ? `@${b.uri || ''}` : '').join('\n');
  // /compact 在 rpc 里是单独的命令（不是斜杠文本），桥代为转发。
  const compact = /^\/compact(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (compact) {
    await piCommand({ type: 'compact', ...(compact[1] ? { customInstructions: compact[1] } : {}) });
    update({ sessionUpdate: 'agent_message_chunk', messageId: 'compact-' + Date.now(), content: { type: 'text', text: '已压缩上下文。' } });
    return { stopReason: 'end_turn' };
  }
  const t = { id: 't' + Date.now(), msgSeq: 0, assistantId: null, aborted: false };
  const done = new Promise(resolve => { t.resolve = resolve; });
  turn = t;
  let accepted;
  try { accepted = await piCommand({ type: 'prompt', message: text }); }
  catch (error) { if (turn === t) turn = null; throw error; }
  // 扩展命令等被直接处理掉、没起新一轮：不等 agent_settled。
  if (accepted?.disposition === 'handled') { if (turn === t) turn = null; return { stopReason: 'end_turn' }; }
  return done;
}
async function cancel() {
  if (!turn) return;
  turn.aborted = true;
  // 还挂着的权限确认先按拒绝收掉，pi 才能停下来。
  for (const [dialogId] of gateDialogs) { try { pi.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: dialogId, value: 'reject' }) + '\n'); } catch {} }
  gateDialogs.clear();
  try { await piCommand({ type: 'abort' }); } catch (error) { log('停止失败：' + error.message); }
}
async function setConfig(params) {
  const value = String(params.value ?? '');
  if (params.configId === 'model') {
    const m = models.find(x => modelId(x) === value);
    if (!m) throw new Error('pi 没有这个模型：' + value);
    model = await piCommand({ type: 'set_model', provider: m.provider, modelId: m.id });
    try { const s = await piCommand({ type: 'get_state' }); thinking = s.thinkingLevel || thinking; thinkingLevels = (await piCommand({ type: 'get_available_thinking_levels' })).levels || thinkingLevels; } catch {}
  } else if (params.configId === 'reasoning_effort') {
    await piCommand({ type: 'set_thinking_level', level: value });
    thinking = (await piCommand({ type: 'get_state' })).thinkingLevel || value;
  } else if (params.configId === 'mode') {
    if (!['build', 'plan'].includes(value)) throw new Error('没有这个模式：' + value);
    mode = value;
  } else throw new Error('没有这个设置：' + params.configId);
  return { configOptions: configOptions() };
}

async function handle(message) {
  const { id, method, params = {} } = message;
  if (method === undefined) {   // Hub 回我们的请求
    const p = outPending.get(id);
    if (p) { outPending.delete(id); message.error ? p.reject(new Error(message.error.message || 'Hub 拒绝')) : p.resolve(message.result); }
    return;
  }
  const isRequest = id !== undefined && id !== null;
  try {
    let result;
    if (method === 'initialize') result = { protocolVersion: 1, agentInfo: { name: 'pi', title: 'pi (Hub bridge)' },
      agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: false }, mcpCapabilities: { http: false, sse: false } }, authMethods: [] };
    else if (method === 'session/new') result = await newOrLoad(params, false);
    else if (method === 'session/load') result = await newOrLoad(params, true);
    else if (method === 'session/prompt') result = await prompt(params);
    else if (method === 'session/cancel') { await cancel(); result = null; }
    else if (method === 'session/set_mode') {
      if (!['build', 'plan'].includes(params.modeId)) throw new Error('没有这个模式：' + params.modeId);
      mode = params.modeId; result = {};
    } else if (method === 'session/set_config_option') result = await setConfig(params);
    else if (method === 'session/set_model') result = (await setConfig({ configId: 'model', value: params.modelId }), {});
    else { if (isRequest) respondError(id, 'Method not found: ' + method, -32601); return; }
    if (isRequest) respond(id, result);
  } catch (error) {
    if (isRequest) respondError(id, error.message || String(error));
    else log(method + ' 失败：' + (error.message || error));
  }
}

// ---------- 入口 ----------
let shuttingDown = false;
function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (pi && pi.exitCode == null) {
    try { pi.stdin.end(); } catch {}
    // 3 秒没退：按 pi 的 PID 结束整棵进程树（pi 跑着的 bash / powershell 子进程一起收），不按名字杀。
    const timer = setTimeout(() => {
      try { if (process.platform === 'win32') spawnSync('taskkill.exe', ['/pid', String(pi.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore', timeout: 7000 }); else pi.kill('SIGKILL'); } catch {}
      process.exit(code);
    }, 3000);
    pi.once('exit', () => { clearTimeout(timer); process.exit(code); });
  } else process.exit(code);
}
const inDecoder = new StringDecoder('utf8');
let inBuffer = '';
process.stdin.on('data', bytes => {
  inBuffer += inDecoder.write(bytes);
  let i;
  while ((i = inBuffer.indexOf('\n')) >= 0) {
    const line = inBuffer.slice(0, i).replace(/\r$/, ''); inBuffer = inBuffer.slice(i + 1);
    if (!line.trim()) continue;
    let message; try { message = JSON.parse(line); } catch { log('收到无法解析的 ACP 消息'); continue; }
    handle(message);
  }
});
process.stdin.on('end', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
