'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-pi-acp-'));
const gate = () => import(pathToFileURL(path.join(root, 'core', 'pi-hub-gate.mjs')).href);
// 假的 pi 安装（只要入口文件和包信息在）：buildPi*Options 只找文件、不起进程。
function fakeRuntime() {
  const prefix = tmp();
  const pkg = path.join(prefix, 'node_modules', '@earendil-works', 'pi-coding-agent');
  fs.mkdirSync(path.join(pkg, 'dist', 'bundle'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '1.5.2', bin: { pi: 'dist/bundle/cli.js' } }));
  fs.writeFileSync(path.join(pkg, 'dist', 'bundle', 'cli.js'), '');
  return prefix;
}
const baseEnv = extra => ({ PATH: path.dirname(process.execPath), SystemRoot: process.env.SystemRoot || 'C:\\Windows', ...extra });

test('关卡判定：完全放开全放行；工作目录里的读直接做；每步确认问改文件和命令；自动改文件只放工作目录里的写；只讨论不改拒改文件和命令；卡片一律交给 Hub', async () => {
  const { decide, toolKind } = await gate();
  const cwd = tmp();
  const outside = path.join(path.dirname(cwd), 'elsewhere.txt');
  assert.equal(toolKind('bash'), 'execute'); assert.equal(toolKind('write'), 'edit'); assert.equal(toolKind('edit'), 'edit');
  assert.equal(toolKind('grep'), 'read'); assert.equal(toolKind('mcp_x'), 'other');
  const table = [
    ['bypassPermissions', 'bash', { command: 'rm -rf x' }, 'allow'],
    ['bypassPermissions', 'write', { path: outside }, 'allow'],
    ['default', 'read', { path: 'a.txt' }, 'allow'],
    ['default', 'grep', { pattern: 'x' }, 'allow'],
    ['default', 'read', { path: outside }, 'ask'],
    ['default', 'bash', { command: 'echo hi' }, 'ask'],
    ['default', 'write', { path: 'a.txt' }, 'ask'],
    ['default', 'custom_tool', {}, 'ask'],
    ['acceptEdits', 'write', { path: 'a.txt' }, 'allow'],
    ['acceptEdits', 'edit', { path: path.join(cwd, 'sub', 'b.txt') }, 'allow'],
    ['acceptEdits', 'write', { path: '../escape.txt' }, 'ask'],
    ['acceptEdits', 'write', { path: outside }, 'ask'],
    ['acceptEdits', 'bash', { command: 'echo hi' }, 'ask'],
    ['plan', 'write', { path: 'a.txt' }, 'deny'],
    ['plan', 'bash', { command: 'ls' }, 'deny'],
    ['plan', 'read', { path: 'a.txt' }, 'allow'],
    ['plan', 'custom_tool', {}, 'deny'],
    ['plan', 'powershell', { command: 'Set-Content x 1' }, 'deny'],
    ['plan', 'mcp_anything', {}, 'deny'],
    ['default', 'powershell', { command: 'ls' }, 'ask'],
    ['card', 'read', { path: 'a.txt' }, 'allow'],
    // .env 类存钥匙的文件读也先问（卡片交 Hub，只讨论不改也问）；样例文件不算。
    ['default', 'read', { path: '.env' }, 'ask'],
    ['default', 'read', { path: 'sub/.env.local' }, 'ask'],
    ['plan', 'read', { path: '.env' }, 'ask'],
    ['card', 'read', { path: '.env.production' }, 'ask'],
    ['default', 'read', { path: '.env.example' }, 'allow'],
    ['default', 'read', { path: 'my.envrc' }, 'allow'],
    ['bypassPermissions', 'read', { path: '.env' }, 'allow'],
    ['card', 'write', { path: 'a.txt' }, 'ask'],
    ['card', 'bash', { command: 'echo hi' }, 'ask'],
    // 不认得的档（比如被改坏的环境变量）按每步确认，不按完全放开。
    ['yolo', 'bash', { command: 'echo hi' }, 'ask'],
    [undefined, 'write', { path: 'a.txt' }, 'ask'],
  ];
  for (const [mode, tool, input, want] of table) assert.equal(decide(mode, tool, input, cwd), want, `${mode} ${tool} ${JSON.stringify(input)}`);
});

// 关卡跑在 pi 里：用一个最小的 pi 扩展宿主调它，核对询问、拒绝、冻结参数。
async function runGate(mode, { answer = '允许一次', hasUI = true, token = '' } = {}) {
  const prev = { p: process.env.AI_HUB_PI_PERMISSION, t: process.env.AI_HUB_PI_GATE_TOKEN };
  process.env.AI_HUB_PI_PERMISSION = mode; process.env.AI_HUB_PI_GATE_TOKEN = token;
  try {
    const mod = await import(pathToFileURL(path.join(root, 'core', 'pi-hub-gate.mjs')).href + '?m=' + mode + Date.now());
    const handlers = [];
    mod.default({ on: (name, fn) => handlers.push([name, fn]) });
    const asked = [];
    const call = async (toolName, input) => {
      const event = { toolName, toolCallId: 'c1', input };
      const ctx = { cwd: os.tmpdir(), hasUI, ui: { select: async (title, options) => { asked.push({ title, options }); return typeof answer === 'function' ? answer(options) : answer; } } };
      let result;
      for (const [name, fn] of handlers) if (name === 'tool_call') result = await fn(event, ctx);
      return { result, event };
    };
    return { handlers, asked, call };
  } finally {
    if (prev.p === undefined) delete process.env.AI_HUB_PI_PERMISSION; else process.env.AI_HUB_PI_PERMISSION = prev.p;
    if (prev.t === undefined) delete process.env.AI_HUB_PI_GATE_TOKEN; else process.env.AI_HUB_PI_GATE_TOKEN = prev.t;
  }
}

test('关卡运行：终端里弹「Hub 权限确认」、点允许放行并冻结参数（后加载的扩展改不了）；点拒绝拦下；没有界面一律拒绝；完全放开不挂钩子', async () => {
  const allow = await runGate('default');
  const ok = await allow.call('bash', { command: 'echo hi' });
  assert.equal(ok.result, undefined);
  assert.match(allow.asked[0].title, /^Hub 权限确认 · 运行命令：/);
  assert.deepEqual(allow.asked[0].options, ['允许一次', '拒绝']);
  assert.ok(Object.isFrozen(ok.event.input));
  assert.throws(() => { 'use strict'; ok.event.input.command = 'echo MUTATED'; }, TypeError);
  const deny = await runGate('default', { answer: '拒绝' });
  assert.equal((await deny.call('write', { path: 'a.txt', content: 'x' })).result.block, true);
  const cancelled = await runGate('default', { answer: () => undefined });
  assert.equal((await cancelled.call('bash', { command: 'ls' })).result.block, true, '取消、超时也算拒绝');
  const headless = await runGate('default', { hasUI: false });
  assert.equal((await headless.call('bash', { command: 'ls' })).result.block, true);
  assert.equal(headless.asked.length, 0);
  const plan = await runGate('plan');
  const planned = await plan.call('bash', { command: 'ls' });
  assert.equal(planned.result.block, true); assert.match(planned.result.reason, /只讨论不改/);
  assert.equal(plan.asked.length, 0);
  const free = await runGate('bypassPermissions');
  assert.equal(free.handlers.length, 0);
});

test('关卡运行（卡片）：标题带关卡记号与工具信息（桥据此转成 ACP 权限请求），选项是 allow / reject', async () => {
  const card = await runGate('card', { token: 'tok-1', answer: options => options[0] });
  const r = await card.call('write', { path: 'sub/a.txt', content: 'x' });
  assert.equal(r.result, undefined);
  const title = card.asked[0].title;
  assert.ok(title.startsWith('AI_HUB_PI_GATE '));
  const info = JSON.parse(title.slice('AI_HUB_PI_GATE '.length));
  assert.equal(info.t, 'tok-1'); assert.equal(info.kind, 'edit'); assert.equal(info.toolCallId, 'c1');
  assert.equal(info.paths[0], path.resolve(os.tmpdir(), 'sub/a.txt'), '路径给绝对路径，Hub 的自动改文件按它判断在不在工作目录');
  assert.deepEqual(card.asked[0].options, ['allow', 'reject']);
  const rejected = await runGate('card', { token: 'tok-1', answer: options => options[1] });
  assert.equal((await rejected.call('bash', { command: 'ls' })).result.block, true);
});

test('启动参数：终端与卡片都加载权限关卡；用户环境里的 AI_HUB_PI_* 被清掉；卡片走桥、关卡一律交给 Hub；终端只知道 id 时用 --session-id', () => {
  const pi = require('../core/pi-cli-profile');
  const env = baseEnv({ NPM_CONFIG_PREFIX: fakeRuntime(), AI_HUB_PI_PERMISSION: 'bypassPermissions', AI_HUB_PI_GATE_TOKEN: 'forged', ai_hub_pi_rpc: '{"command":"evil"}' });
  const config = { deepseekApiKey: 'sk-config' };
  const term = pi.buildPiCliOptions('pi', { id: 'h1', cwd: 'D:\\w', permissionMode: 'default', acpSid: '01abc-def' }, config, tmp(), env);
  assert.equal(term.launch.env.AI_HUB_PI_PERMISSION, 'default', '用户环境里的完全放开不能盖过会话的档');
  assert.equal(term.launch.env.AI_HUB_PI_GATE_TOKEN, undefined);
  assert.equal(term.launch.env.ai_hub_pi_rpc, undefined);
  assert.equal(term.permissionMode, 'default');
  assert.match(term.launch.args[4], /pi-hub-gate\.mjs$/);
  assert.deepEqual(term.launch.args.slice(-2), ['--session-id', '01abc-def']);
  // 自动运行（组队、群聊）与没选过档的老会话：完全放开。
  assert.equal(pi.buildPiCliOptions('pi', { id: 'h2', cwd: 'D:\\w', permissionMode: 'default', autonomous: true }, config, tmp(), env).launch.env.AI_HUB_PI_PERMISSION, 'bypassPermissions');
  assert.equal(pi.buildPiCliOptions('pi', { id: 'h3', cwd: 'D:\\w' }, config, tmp(), env).launch.env.AI_HUB_PI_PERMISSION, 'bypassPermissions');
  assert.equal(pi.buildPiCliOptions('pi', { id: 'h4', cwd: 'D:\\w', permissionMode: 'auto' }, config, tmp(), env).launch.env.AI_HUB_PI_PERMISSION, 'bypassPermissions', '不认得的档不进命令行');

  const card = pi.buildPiAcpOptions('pi', { id: 'h1', cwd: 'D:\\w', permissionMode: 'acceptEdits', acpSid: '01abc-def', model: 'deepseek/deepseek-flash' }, config, tmp(), env);
  assert.match(card.launch.args[0], /pi-acp-bridge\.mjs$/);
  assert.equal(card.launch.env.AI_HUB_PI_PERMISSION, 'card');
  assert.match(card.launch.env.AI_HUB_PI_GATE_TOKEN, /^[0-9a-f]{32}$/);
  assert.notEqual(card.launch.env.AI_HUB_PI_GATE_TOKEN, 'forged');
  const rpc = JSON.parse(card.launch.env.AI_HUB_PI_RPC);
  assert.equal(rpc.command, card.launch.command);
  assert.match(rpc.args[2], /pi-cli-observer\.mjs$/); assert.match(rpc.args[4], /pi-hub-gate\.mjs$/);
  assert.deepEqual(rpc.args.slice(5), ['--provider', 'deepseek', '--model', 'deepseek-flash']);
  assert.ok(!JSON.stringify(card.launch.args).includes('sk-config') && !card.launch.env.AI_HUB_PI_RPC.includes('sk-config'), '钥匙只经环境变量');
  assert.deepEqual(card.launch.secrets, ['sk-config']);
  assert.equal(card.resumeId, '01abc-def');
  assert.equal(card.permissionMode, 'acceptEdits'); assert.equal(card.permissionPolicy, 'acceptEdits'); assert.equal(card.defaultMode, 'build');
  assert.equal(card.acceptEditsNeedsPaths, true);
  assert.deepEqual(card.planRejectKinds, ['edit', 'execute']);
  assert.equal(card.importReplayTurns, true); assert.equal(card.applyModeOnResume, true);
  assert.equal(card.profileId, 'pi:deepseek'); assert.equal(card.hubModel, 'deepseek/deepseek-flash');
  assert.ok(card.permissionModes.plan && card.permissionModes.default);
  assert.equal(card.launch.timeoutMs, 120000);
});

test('通道族与权限切换：pi 登记进 ACP 卡片一族；卡片会话中当场切，终端按新档冷重启；四档都可选', () => {
  const families = require('../core/acp-cli-families');
  assert.equal(families.isAcpCliKind('pi'), true);
  assert.equal(families.isAcpCliKind('pi-resume'), true);
  assert.equal(families.familyOf('pi').acpBuild, 'buildPiAcpOptions');
  assert.equal(families.familyOf('pi').unsupportedInCard.test('/login'), true);
  assert.equal(families.familyOf('pi').unsupportedInCard.test('/compact'), false);
  const registry = require('../core/channel/registry');
  assert.equal(registry.channelFamily('pi'), 'pi');
  assert.equal(registry.ADAPTER_FILE.pi, 'acp-cli');
  const adapter = require('../core/channel/adapters/acp-cli').forFamily('pi');
  assert.equal(adapter.kind, 'pi'); assert.equal(typeof adapter.stopStructured, 'function', '去终端前先停下在跑的一轮');
  assert.equal(adapter.nativeId({ acpSid: 'x1' }), 'x1');
  const sw = require('../core/session-permission-switch');
  assert.equal(sw.routeFor({ kind: 'pi', runtimeBackend: 'acp', cliRuntime: null }).route, 'live-acp');
  assert.equal(sw.routeFor({ kind: 'pi', runtimeBackend: 'acp', cliRuntime: { source: 'provider-cli' } }).route, 'restart');
  const modes = require('../core/permission-modes');
  assert.deepEqual(modes.modesFor('pi'), ['bypassPermissions', 'acceptEdits', 'default', 'plan']);
  assert.equal(modes.launchDefault('pi'), 'default');
  assert.match(modes.describe('pi', 'plan'), /拦下/);
  assert.ok(require('../package.json').build.asarUnpack.includes('core/pi-hub-gate.mjs'));
  assert.ok(require('../package.json').build.asarUnpack.includes('core/pi-acp-bridge.mjs'));
  const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
  assert.match(html, /id="cfg-structured-primary-pi"/);
  assert.ok(require('../renderer/config-structured-primary').KINDS.includes('pi'));
});

// 桥：对上说 ACP，对下用一个假的 pi（按 rpc 协议回话，工具调用前弹 Hub 关卡的确认框）。
const FAKE_PI = `
const gateTitle = info => 'AI_HUB_PI_GATE ' + JSON.stringify({ t: process.env.AI_HUB_PI_GATE_TOKEN, ...info });
let buf = '', sessionId = process.argv.includes('--session-id') ? process.argv[process.argv.indexOf('--session-id') + 1] : 'new-sid-1';
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
let pendingDialog = null, aborted = false;
process.stdin.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) on(JSON.parse(line)); } });
const ok = (c, data) => out({ id: c.id, type: 'response', command: c.type, success: true, data });
function on(c) {
  if (c.type === 'get_state') return ok(c, { sessionId, sessionFile: null, thinkingLevel: 'off', model: { provider: 'deepseek', id: 'deepseek-flash', contextWindow: 1000 } });
  if (c.type === 'get_available_models') return ok(c, { models: [{ provider: 'deepseek', id: 'deepseek-flash' }, { provider: 'deepseek', id: 'deepseek-v4-pro' }] });
  if (c.type === 'get_available_thinking_levels') return ok(c, { levels: ['off', 'high'] });
  if (c.type === 'get_commands') return ok(c, { commands: [{ name: 'compact', description: 'x' }] });
  if (c.type === 'get_messages') return ok(c, { messages: [
    { role: 'user', content: [{ type: 'text', text: 'old question' }], timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: 'old answer' }, { type: 'toolCall', id: 't0', name: 'bash', arguments: { command: 'echo old' } }], timestamp: 2 },
    { role: 'toolResult', toolCallId: 't0', toolName: 'bash', content: [{ type: 'text', text: 'old' }], isError: false, timestamp: 3 }] });
  if (c.type === 'set_model') return ok(c, { provider: c.provider, id: c.modelId, contextWindow: 1000 });
  if (c.type === 'abort') { aborted = true; ok(c); if (pendingDialog) return; return out({ type: 'agent_settled', aborted: true }); }
  if (c.type === 'extension_ui_response') {
    if (c.id !== 'gate-1') { (global.otherAnswers ||= []).push(c); return; }
    const d = pendingDialog; pendingDialog = null;
    if (c.value === 'allow') { out({ type: 'tool_execution_end', toolCallId: 'call1', toolName: d.tool, result: { content: [{ type: 'text', text: 'ran' }] }, isError: false });
      out({ type: 'message_start', message: { role: 'assistant' } }); out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'done-' + d.tool } }); }
    else out({ type: 'tool_execution_end', toolCallId: 'call1', toolName: d.tool, result: { content: [{ type: 'text', text: 'blocked' }] }, isError: true });
    out({ type: 'message_end', message: { role: 'assistant', usage: { totalTokens: 42 } } });
    return out({ type: 'agent_settled', aborted });
  }
  if (c.type === 'prompt') {
    ok(c, { disposition: 'started' });
    out({ type: 'agent_start' });
    out({ type: 'message_start', message: { role: 'assistant' } });
    out({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'hmm' } });
    out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi ' } });
    const tool = /write/.test(c.message) ? 'write' : 'bash';
    const args = tool === 'write' ? { path: 'a.txt', content: 'x' } : { command: 'echo x' };
    out({ type: 'tool_execution_start', toolCallId: 'call1', toolName: tool, args });
    // 别的扩展的对话框（不带记号）：桥应直接取消。
    out({ type: 'extension_ui_request', id: 'other-1', method: 'confirm', title: 'some extension asks' });
    out({ type: 'extension_ui_request', id: 'forged-1', method: 'select', title: 'AI_HUB_PI_GATE ' + JSON.stringify({ t: 'wrong', toolCallId: 'call1', kind: 'execute' }), options: ['allow', 'reject'] });
    pendingDialog = { tool };
    out({ type: 'extension_ui_request', id: 'gate-1', method: 'select', title: gateTitle({ toolCallId: 'call1', tool, kind: tool === 'write' ? 'edit' : 'execute', title: tool, input: args, paths: [] }), options: ['allow', 'reject'] });
  }
}
`;

function startBridge(dir) {
  const fakePi = path.join(dir, 'fake-pi.js');
  fs.writeFileSync(fakePi, FAKE_PI);
  const child = spawn(process.execPath, [path.join(root, 'core', 'pi-acp-bridge.mjs')], { cwd: dir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, AI_HUB_PI_GATE_TOKEN: 'tok-9', AI_HUB_PI_RPC: JSON.stringify({ command: process.execPath, args: [fakePi] }) } });
  let buf = '', stderr = '';
  const messages = [], waiters = [];
  child.stderr.on('data', d => { stderr += d; });
  child.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue;
    const m = JSON.parse(line); messages.push(m); for (const w of [...waiters]) if (w.test(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); } } });
  let n = 1;
  const wait = (fn, ms = 8000) => new Promise((resolve, reject) => { const hit = messages.find(fn); if (hit) return resolve(hit);
    waiters.push({ test: fn, resolve }); setTimeout(() => reject(new Error('等不到：' + fn + '\n' + stderr)), ms); });
  const request = (method, params) => { const id = n++; child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); return wait(m => m.id === id); };
  const send = o => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
  return { child, messages, wait, request, send, stderr: () => stderr };
}

test('桥：initialize / session/new / prompt 流式更新 / 关卡确认转成 session/request_permission（只认带记号的）/ 允许后跑完 / 模型与模式设置', async () => {
  const dir = tmp();
  const b = startBridge(dir);
  try {
    const init = await b.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    assert.equal(init.result.protocolVersion, 1);
    assert.equal(init.result.agentCapabilities.loadSession, true);
    const created = await b.request('session/new', { cwd: dir, mcpServers: [] });
    assert.equal(created.result.sessionId, 'new-sid-1');
    assert.deepEqual(created.result.modes.availableModes.map(m => m.id), ['build', 'plan']);
    const model = created.result.configOptions.find(o => o.category === 'model');
    assert.equal(model.currentValue, 'deepseek/deepseek-flash');
    assert.deepEqual(model.options.map(o => o.value), ['deepseek/deepseek-flash', 'deepseek/deepseek-v4-pro']);
    const promptId = 99;
    b.send({ id: promptId, method: 'session/prompt', params: { sessionId: 'new-sid-1', prompt: [{ type: 'text', text: 'run bash' }] } });
    const perm = await b.wait(m => m.method === 'session/request_permission');
    assert.equal(perm.params.toolCall.toolCallId, 'call1');
    assert.equal(perm.params.toolCall.kind, 'execute');
    assert.deepEqual(perm.params.options.map(o => o.kind), ['allow_once', 'reject_once'], '不给「始终允许」');
    assert.equal(b.messages.filter(m => m.method === 'session/request_permission').length, 1, '记号不对的、别的扩展的对话框都不当权限请求');
    b.send({ id: perm.id, result: { outcome: { outcome: 'selected', optionId: 'allow' } } });
    const done = await b.wait(m => m.id === promptId);
    assert.equal(done.result.stopReason, 'end_turn');
    const updates = b.messages.filter(m => m.method === 'session/update').map(m => m.params.update);
    assert.ok(updates.some(u => u.sessionUpdate === 'agent_thought_chunk' && u.content.text === 'hmm'));
    assert.ok(updates.some(u => u.sessionUpdate === 'agent_message_chunk' && u.content.text === 'done-bash'));
    assert.ok(updates.some(u => u.sessionUpdate === 'tool_call' && u.toolCallId === 'call1' && u.kind === 'execute' && u.title === 'bash: echo x'));
    assert.ok(updates.some(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'call1' && u.status === 'completed'));
    assert.ok(updates.some(u => u.sessionUpdate === 'usage_update' && u.used === 42 && u.size === 1000));
    assert.ok(updates.some(u => u.sessionUpdate === 'available_commands_update'));
    // 只讨论不改：桥里先拒改文件（不打扰 Hub）。
    assert.deepEqual((await b.request('session/set_mode', { sessionId: 'new-sid-1', modeId: 'plan' })).result, {});
    b.send({ id: 100, method: 'session/prompt', params: { sessionId: 'new-sid-1', prompt: [{ type: 'text', text: 'please write' }] } });
    const planned = await b.wait(m => m.id === 100);
    assert.equal(planned.result.stopReason, 'end_turn');
    assert.equal(b.messages.filter(m => m.method === 'session/request_permission').length, 1, '只讨论不改时改文件不再问 Hub');
    assert.ok(b.messages.some(m => m.method === 'session/update' && m.params.update.status === 'failed'));
    const set = await b.request('session/set_config_option', { sessionId: 'new-sid-1', configId: 'model', value: 'deepseek/deepseek-v4-pro' });
    assert.equal(set.result.configOptions.find(o => o.category === 'model').currentValue, 'deepseek/deepseek-v4-pro');
    const bad = await b.request('session/set_config_option', { sessionId: 'new-sid-1', configId: 'model', value: 'evil/model' });
    assert.ok(bad.error);
  } finally { b.child.stdin.end(); await new Promise(r => b.child.once('exit', r)); }
});

test('桥：session/load 按 --session-id 接回同一编号并回放历史；停止时挂着的确认按拒绝收掉、这一轮报 cancelled', async () => {
  const dir = tmp();
  const b = startBridge(dir);
  try {
    await b.request('initialize', { protocolVersion: 1 });
    const loaded = await b.request('session/load', { cwd: dir, sessionId: 'sid-77', mcpServers: [] });
    assert.ok(!loaded.error, JSON.stringify(loaded.error));
    const replay = b.messages.filter(m => m.method === 'session/update').map(m => m.params.update);
    assert.deepEqual(replay.filter(u => /chunk$/.test(u.sessionUpdate)).map(u => [u.sessionUpdate, u.content.text]),
      [['user_message_chunk', 'old question'], ['agent_message_chunk', 'old answer']]);
    assert.ok(replay.some(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 't0' && u.status === 'completed'));
    const bogus = await b.request('session/new', { cwd: dir });
    assert.match(bogus.error.message, /已有会话/);
    b.send({ id: 50, method: 'session/prompt', params: { sessionId: 'sid-77', prompt: [{ type: 'text', text: 'run bash' }] } });
    await b.wait(m => m.method === 'session/request_permission');
    b.send({ method: 'session/cancel', params: { sessionId: 'sid-77' } });
    const done = await b.wait(m => m.id === 50);
    assert.equal(done.result.stopReason, 'cancelled');
  } finally { b.child.stdin.end(); await new Promise(r => b.child.once('exit', r)); }
  // 不合 pi 规则的编号不交给 pi。
  const c = startBridge(tmp());
  try {
    await c.request('initialize', { protocolVersion: 1 });
    const r = await c.request('session/load', { cwd: tmp(), sessionId: '--fork x' });
    assert.match(r.error.message, /不合法/);
  } finally { c.child.kill(); }
});

test('真实终端开着时后台视图顶部按终端会话自己的状态显示（不再误报「状态待核对」）', () => {
  const { backstageStatus } = require('../core/native-backstage-status');
  const ready = backstageStatus({ kind: 'pi', runtimeBackend: 'acp', cliRuntime: { connection: 'connected', state: 'idle' } });
  assert.notEqual(ready.title, '状态待核对');
  assert.match(ready.title, /就绪/);
  assert.equal(backstageStatus({ kind: 'pi', runtimeBackend: 'acp' }).title, '状态待核对', '什么状态都没有时照旧待核对');
});

test('审查 P1 返工：路径按 pi 自己的规则解析（~ @ file:// /c/ 盘符）再判越界与 .env；PowerShell 算命令；.env 变体、链接、grep 都管住', async () => {
  const { decide, resolvePiPath, isSecretEnvName, inspectPaths, toolKind, scrubGrepText } = await gate();
  const cwd = tmp();
  fs.writeFileSync(path.join(cwd, '.env'), 'K=1');
  const outsideDir = tmp();
  const outside = path.join(outsideDir, 'secret.txt');
  const fwd = s => s.split(path.sep).join('/');
  // 和 pi 一样解析
  assert.equal(resolvePiPath('@a.txt', cwd), path.join(cwd, 'a.txt'));
  assert.equal(resolvePiPath('~/x.txt', cwd, { home: path.join('C:', 'Users', 'u') }), path.join('C:', 'Users', 'u', 'x.txt'));
  assert.equal(resolvePiPath('/d/AIWork/x', cwd, { platform: 'win32' }), path.resolve('D:/AIWork/x'));
  assert.equal(resolvePiPath('/mnt/c/x', cwd, { platform: 'win32' }), path.resolve('C:/x'));
  assert.equal(resolvePiPath('file:///' + fwd(cwd) + '/%2eenv', cwd), path.join(cwd, '.env'));
  assert.equal(resolvePiPath('file://bad-host/%E0%A4', cwd), null, '解码失败返回 null（当越界）');
  // 越界写法一律要问（不再被当成工作目录里）
  for (const p of ['~/secret-home.txt', '@../outside.txt', '@' + outside, 'file:///' + fwd(outside), fwd(outside).replace(/^([A-Za-z]):/, (_, d) => '/' + d.toLowerCase())]) {
    assert.equal(decide('default', 'read', { path: p }, cwd), 'ask', 'read ' + p);
    assert.equal(decide('acceptEdits', 'write', { path: p }, cwd), 'ask', 'write ' + p);
    assert.equal(decide('card', 'grep', { pattern: 'x', path: p }, cwd), 'ask', 'grep ' + p);
  }
  // .env 变体
  for (const p of ['@.env', '.env::$DATA', '.env.', '.env ', 'file:///' + fwd(cwd) + '/%2eenv', 'sub/.ENV.local']) assert.equal(decide('default', 'read', { path: p }, cwd), 'ask', p);
  assert.ok(!isSecretEnvName('.env.example') && !isSecretEnvName('.env.sample') && !isSecretEnvName('my.env.txt') && isSecretEnvName('.env.production'));
  // 工作目录里的链接指向 .env、指向工作目录外：按真实路径判
  let linked = false;
  try { fs.symlinkSync(path.join(cwd, '.env'), path.join(cwd, 'safe.txt'), 'file'); linked = true; } catch { /* 没有建链接权限时跳过这一条 */ }
  if (linked) assert.equal(decide('default', 'read', { path: 'safe.txt' }, cwd), 'ask', '链接到 .env');
  fs.symlinkSync(outsideDir, path.join(cwd, 'junc-out'), 'junction');
  assert.equal(decide('acceptEdits', 'write', { path: '@junc-out/pwn.txt' }, cwd), 'ask', '@ + 目录链接逃逸');
  // 改 .env：自动改文件档也要问；卡片不给路径，Hub 交卡片确认
  assert.equal(decide('acceptEdits', 'write', { path: '.env' }, cwd), 'ask');
  assert.equal(decide('acceptEdits', 'edit', { path: '@.env' }, cwd), 'ask');
  assert.equal(inspectPaths('write', { path: '.env' }, cwd).secret, true);
  // grep 点名 .env：要问；样例不算
  assert.equal(decide('default', 'grep', { pattern: 'K', glob: '.env*' }, cwd), 'ask');
  assert.equal(decide('default', 'grep', { pattern: 'K', glob: '**/.env' }, cwd), 'ask');
  assert.equal(decide('default', 'grep', { pattern: 'K', glob: '*.ts' }, cwd), 'allow');
  assert.equal(decide('default', 'find', { pattern: '.env' }, cwd), 'ask');
  assert.equal(toolKind('powershell'), 'execute');
  // 自动放行的 grep 结果去掉 .env 类文件的行
  const s = scrubGrepText('src/a.ts:3: const k = 1\n.env:1: API_KEY=TOP\nsub/.env.local-2- X=1\n.env.example:1: API_KEY=');
  assert.equal(s.dropped, 2);
  assert.ok(!/TOP/.test(s.text) && /src\/a\.ts/.test(s.text) && /\.env\.example/.test(s.text) && /已隐去 2 行/.test(s.text));
});

test('关卡运行：自动放行的 grep 结果经 tool_result 去掉 .env 行；用户点允许过的 grep 不动', async () => {
  const run = await runGate('default');
  const toolResult = run.handlers.find(([n]) => n === 'tool_result')[1];
  const tc = run.handlers.find(([n]) => n === 'tool_call')[1];
  const ctx = { cwd: os.tmpdir(), hasUI: true, ui: { select: async () => '允许一次' } };
  await tc({ toolName: 'grep', toolCallId: 'g1', input: { pattern: 'KEY' } }, ctx);
  const r = await toolResult({ toolName: 'grep', toolCallId: 'g1', content: [{ type: 'text', text: '.env:1: KEY=SECRET\na.ts:1: KEY' }] });
  assert.ok(!/SECRET/.test(r.content[0].text) && /a\.ts/.test(r.content[0].text));
  await tc({ toolName: 'grep', toolCallId: 'g2', input: { pattern: 'KEY', glob: '.env' } }, ctx);
  assert.equal(await toolResult({ toolName: 'grep', toolCallId: 'g2', content: [{ type: 'text', text: '.env:1: KEY=SECRET' }] }), undefined, '用户点过允许：原样');
});
