'use strict';
// CodeAgent-Lite 斜杠命令分流、思考强度、上下文用量：接口形状按公司真机 1.2615.02.05 实测（parity/20261204-serve真机探测-m9.md）。
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
const lite = require('../core/codeagent-lite-commands');

const SID = '253357d3-c8b8-48bc-9baf-e5bfdd2dae64';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = check(); if (value) return value; await wait(5); }
  throw new Error('等待超时：' + label);
}
// 真机 GET /api/v2/command/all?includeAll=true 的样子（节选）
const COMMANDS = [
  { name: 'git-ai', type: 'prompt', source: 'userSettings', description: 'Install, update, upgrade, and manage git-ai' },
  { name: 'sdd:proposal', type: 'prompt', source: 'userSettings', description: '提案' },
  { name: 'ultraplan', type: 'local-jsx', description: 'Enter plan mode' },
];
// 真机 GET /api/v2/session/{id}/context 的样子（节选）
const context = used => ({ session_id: SID, token_budget: { used, available: 409600, percentage: Math.round(used * 100 / 409600) },
  totalTokens: used, maxTokens: 409600, percentage: Math.round(used * 100 / 409600), autoCompactThreshold: 309657, isAutoCompactEnabled: true,
  categories: [{ name: 'Skills', tokens: 1376 }], messageBreakdown: { userMessageTokens: 13844, assistantMessageTokens: 2553, toolCallTokens: 471, toolResultTokens: 3849, attachmentTokens: 16352 } });

class FakeServe extends EventEmitter {
  constructor() {
    super();
    Object.assign(this, { streams: new Set(), calls: [], token: 'fake-token', proc: { pid: 4242 }, used: 40859, onPrompt: () => {} });
    this.server = http.createServer((req, res) => this.handle(req, res));
  }
  async listen() { await new Promise(resolve => this.server.listen(0, '127.0.0.1', resolve)); this.port = this.server.address().port; }
  get pid() { return this.proc.pid; }
  get url() { return `http://127.0.0.1:${this.port}`; }
  async ensure() { return this; }
  release() {}
  send(type, properties) { const frame = `data: ${JSON.stringify({ type, properties: { sessionID: SID, ...properties } })}\n\n`; for (const s of this.streams) s.write(frame); }
  async close() { for (const s of this.streams) s.destroy(); this.server.closeAllConnections?.(); await new Promise(resolve => this.server.close(resolve)); }
  handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      this.calls.push({ method: req.method, path: url.pathname, query: url.search, body });
      const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      const p = url.pathname;
      if (p === '/api/v2/event') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write('data: {"type":"server.connected","properties":{}}\n\n'); this.streams.add(res); res.on('close', () => this.streams.delete(res)); return; }
      if (req.method === 'POST' && p === '/api/v2/session') return json(200, { id: SID, model: { providerID: 'mock', id: 'deepseek-v4.1-flash-1017' } });
      if (req.method === 'GET' && p === `/api/v2/session/${SID}`) return json(200, { id: SID, ...(this.revertedId ? { revert: { messageID: this.revertedId, operation: 'both' } } : {}) });
      if (p === '/api/v2/config/providers') return json(200, { providers: [{ id: 'mock', status: 'available', models: { a: { id: 'deepseek-v4.1-flash-1017', supports_thinking: this.thinking ?? true, max_context_tokens: 409600 } } }] });
      if (p === '/api/v2/command/all') return this.commandsDown ? json(500, {}) : json(200, COMMANDS);
      if (p.endsWith('/context')) return json(200, context(this.used));
      if (p.endsWith('/summarize')) { this.used = this.usedAfterCompact ?? 9000; return json(200, { result: 'ok', summaryText: 'This session is being continued.\nSummary:\n1. 用户要求记住 ALPHA-7' }); }
      // 故意乱序返回（按创建时间排序后：u1 < a1 < u2 < a2），检验取「最新」不依赖返回顺序
      if (p.endsWith('/message') && this.messageRows) return json(200, { data: this.messageRows });
      if (p.endsWith('/message')) return json(200, { data: [
        { info: { id: 'msg_u2', role: 'user', time: { created: 3000 } }, parts: [{ type: 'text', text: '把 README 改成英文' }] },
        { info: { id: 'msg_u1', role: 'user', time: { created: 1000 } }, parts: [{ type: 'text', text: '第一问' }] },
        { info: { id: 'msg_a2', role: 'assistant', time: { created: 4000 } }, parts: [] },
        { info: { id: 'msg_a1', role: 'assistant', time: { created: 2000 } }, parts: [] }] });
      if (p.endsWith('/revert')) return json(200, { id: SID });
      if (p.endsWith('/prompt_async')) {
        if (this.rejectAll) return json(400, { error: { code: 'invalid_request', message: 'bad request' } });
        if (this.rejectThinking && body.thinking_config) return json(400, { error: { code: 'invalid_request', message: 'thinking not supported' } });
        if (this.rejectImages && (body.parts || []).some(x => x.type === 'file')) return json(this.rejectImages, { error: { code: 'invalid_request', message: this.imageError || 'image input not supported' } });
        json(202, { status: 'accepted' }); setImmediate(() => this.onPrompt(body)); return;
      }
      if (p.endsWith('/revert')) { this.revertedId = body.messageID; return json(200, { id: SID, revert: { messageID: body.messageID } }); }
      json(404, { error: { code: 'not_found' } });
    });
  }
  busy() { this.send('session.status', { status: { type: 'busy' } }); }
  idle() { this.send('session.idle', { runningSubagents: 0 }); }
  reply(text, messageID = 'msg_x') { this.send('message.part.updated', { part: { id: 'prt_0', messageID, type: 'text', text } }); }
}

async function setup(t, extra = {}) {
  const serve = new FakeServe();
  await serve.listen();
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lite-cmd-'));
  const terminals = [];
  const session = new CodeAgentServeSession({ id: 'hub-1', kind: 'codeagent', cwd: storeDir, host: serve, model: 'deepseek-v4.1-flash-1017', provider: 'mock',
    recoverDelayMs: 10, permissionMode: 'default', profileId: 'codeagent-serve', storeDir, launch: { env: {} },
    spawnTerminal: options => {
      const term = new EventEmitter();
      Object.assign(term, { options, written: [], onData: fn => { term.on('data', fn); return { dispose: () => term.off('data', fn) }; }, onExit: fn => term.on('exit', fn), write: data => term.written.push(data), resize: () => {}, kill: () => { term.killed = true; term.emit('exit', {}); } });
      terminals.push(term);
      setTimeout(() => term.emit('data', '\x1b[2J CodeAgent ready'), 20);
      return term;
    }, ...extra });
  session.on('action-error', () => {});
  session.welinkHooks = require('./fixtures/codeagent-terminal-screen').hooksFor(session);
  t.after(async () => { try { session.kill(); } catch {} await serve.close(); fs.rmSync(storeDir, { recursive: true, force: true }); });
  await session.start();
  return { serve, session, terminals };
}
const prompts = serve => serve.calls.filter(c => c.path.endsWith('/prompt_async'));

test('分流：内置命令在卡片办，skill 照常发，终端专用开终端，拼错拦下给相近命令', () => {
  const engine = COMMANDS;
  assert.equal(lite.routeLiteSlash('/compact 保留接口', { engine }).action, 'compact');
  assert.equal(lite.routeLiteSlash('/compact 保留接口', { engine }).args, '保留接口');
  for (const name of ['help', 'context', 'effort', 'undo']) assert.equal(lite.routeLiteSlash('/' + name, { engine }).action, name);
  assert.equal(lite.routeLiteSlash('/git-ai', { engine }), null, 'skill 走发消息接口（真机会展开执行）');
  assert.equal(lite.routeLiteSlash('/sdd:proposal 新功能', { engine }), null);
  assert.equal(lite.routeLiteSlash('/model', { engine }), null, '/model 交给原有逻辑');
  assert.equal(lite.routeLiteSlash('/clear', { engine }), null, '/clear 由原有逻辑拦');
  assert.equal(lite.routeLiteSlash('/init', { engine }).action, 'terminal');
  assert.equal(lite.routeLiteSlash('/exit', { engine }).action, 'blocked');
  const typo = lite.routeLiteSlash('/compct', { engine });
  assert.equal(typo.action, 'unknown');
  assert.ok(typo.near.includes('/compact'));
  assert.equal(lite.routeLiteSlash('/compct', { engine: [], engineKnown: false }), null, '清单没读到时不误判');
  assert.equal(lite.routeLiteSlash('普通的话', { engine }), null);
  assert.equal(lite.routeLiteSlash('/compact\n第二行', { engine }), null, '多行不分流');
});

test('/help 列出卡片命令、serve 报的 skill 清单与终端命令，不发给模型', async t => {
  const { serve, session } = await setup(t);
  const result = await session.send('/help');
  assert.equal(result.mode, 'acp-command');
  assert.match(result.commandOutput, /\/compact/);
  assert.match(result.commandOutput, /\/git-ai/);
  assert.match(result.commandOutput, /\/init/);
  assert.equal(prompts(serve).length, 0);
});

test('/compact 调 summarize（带模型与保留要点），回报压缩前后用量，不发给模型', async t => {
  const { serve, session } = await setup(t);
  const usage = [];
  session.on('usage', u => usage.push(u));
  const result = await session.send('/compact 保留接口约定');
  const call = serve.calls.find(c => c.path.endsWith('/summarize'));
  assert.deepEqual(call.body, { providerID: 'mock', modelID: 'deepseek-v4.1-flash-1017', customInstructions: '保留接口约定' });
  assert.match(result.commandOutput, /40,859 → 9,000 tokens/);
  assert.match(result.commandOutput, /摘要：\n1\. 用户要求记住 ALPHA-7/);
  assert.equal(prompts(serve).length, 0);
  assert.equal(usage.at(-1).modelContextWindow, 409600);
});

test('/context 读 serve 的用量（同 CLI /context）并刷新状态行', async t => {
  const { serve, session } = await setup(t);
  const usage = [];
  session.on('usage', u => usage.push(u));
  const result = await session.send('/context');
  assert.match(result.commandOutput, /40,859 \/ 409,600 tokens（10%）/);
  assert.match(result.commandOutput, /自动压缩/);
  assert.deepEqual(usage.at(-1), { last: { totalTokens: 40859 }, modelContextWindow: 409600 });
  assert.equal(prompts(serve).length, 0);
});

test('/undo 两步确认：第一次只说明要撤哪一问、不调接口；60 秒内再发一次才回退（审查 P1-3）', async t => {
  const { serve, session } = await setup(t);
  await assert.rejects(session.send('/undo'), error => error.notSent === true && /再发一次 \/undo/.test(error.message) && /把 README 改成英文/.test(error.message));
  assert.equal(serve.calls.some(c => c.path.endsWith('/revert')), false, '第一次不撤');
  const result = await session.send('/undo');
  assert.deepEqual(serve.calls.find(c => c.path.endsWith('/revert')).body, { messageID: 'msg_u2', operation: 'both' }, '按创建时间取最新一问');
  assert.match(result.commandOutput, /撤销上一问「把 README 改成英文」/);
});

test('/undo 连撤：已记回退点的那一问不再重复撤，改撤更早的一问（审查 P1-3）', async t => {
  const { serve, session } = await setup(t);
  serve.revertedId = 'msg_u2';
  await assert.rejects(session.send('/undo'), /第一问/);
  await session.send('/undo');
  assert.equal(serve.calls.filter(c => c.path.endsWith('/revert')).at(-1).body.messageID, 'msg_u1');
});

test('/undo 带参数（「/undo 会删文件吗」）是一句话：不执行、照常发给模型（审查 P1-3）', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('ok'); serve.idle(); };
  await session.send('/undo 会删文件吗');
  await until(() => prompts(serve).length === 1, '当普通话发出');
  assert.equal(serve.calls.some(c => c.path.endsWith('/revert')), false);
});

test('拼错的命令不发给模型、报相近命令、标记未发送', async t => {
  const { serve, session } = await setup(t);
  await assert.rejects(session.send('/compct'), error => error.notSent === true && /\/compact/.test(error.message));
  assert.equal(prompts(serve).length, 0);
});

test('skill 命令照常经发消息接口送出（真机会展开执行）', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('done'); serve.idle(); };
  await session.send('/git-ai');
  await until(() => prompts(serve).length === 1, 'skill 已发出');
  assert.equal(prompts(serve)[0].body.parts[0].text, '/git-ai');
});

test('终端专用命令：开后台终端、等界面画完再代输入，并请界面切到后台', async t => {
  const { serve, session, terminals } = await setup(t);
  const result = await session.send('/init');
  assert.equal(result.openBackstage, true);
  assert.equal(terminals.length, 1);
  assert.deepEqual(terminals[0].written, ['/init', '\r']);
  assert.equal(prompts(serve).length, 0);
});

test('思考强度：启动档位按 thinking_config 预算随消息发出；/effort 切换下一条生效；卡片报出四档', async t => {
  const { serve, session } = await setup(t, { effort: 'high' });
  serve.onPrompt = () => { serve.busy(); serve.reply('ok'); serve.idle(); };
  assert.equal(session.configOptions.find(o => o.category === 'thought_level').currentValue, 'high');
  await session.send('第一句');
  await until(() => session.runtime.state === 'completed', '第一轮完成');
  assert.deepEqual(prompts(serve)[0].body.thinking_config, { type: 'enabled', budget_tokens: 20000 });
  const switched = await session.send('/effort low');
  assert.match(switched.commandOutput, /low/);
  await session.send('第二句');
  await until(() => prompts(serve).length === 2, '第二句已发出');
  assert.deepEqual(prompts(serve)[1].body.thinking_config, { type: 'enabled', budget_tokens: 4000 });
  await assert.rejects(session.configure({ effort: 'ultra' }), /low \/ medium \/ high \/ max/);
});

test('没选档位就不传 thinking_config（沿用 serve 默认）；关掉 effort 开关照旧报暂不支持', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('ok'); serve.idle(); };
  await session.send('一句');
  await until(() => prompts(serve).length === 1, '已发出');
  assert.equal('thinking_config' in prompts(serve)[0].body, false);
  const off = await setup(t, { liteParity: { effort: false } });
  await assert.rejects(off.session.configure({ effort: 'high' }), /暂不支持/);
});

test('每轮结束读上下文用量写进本轮并报给状态行；关掉开关不读', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('ok'); serve.idle(); };
  const usage = [];
  session.on('usage', u => usage.push(u));
  await session.send('一句');
  await until(() => usage.length, '用量已报');
  assert.deepEqual([...session.history.values()].at(-1).contextUsage, { used: 40859, size: 409600 });
  const off = await setup(t, { liteParity: { contextUsage: false, slashRoute: false } });
  off.serve.onPrompt = () => { off.serve.busy(); off.serve.reply('ok'); off.serve.idle(); };
  await off.session.send('一句');
  await until(() => off.session.runtime.state === 'completed', '完成');
  await wait(50);
  assert.equal(off.serve.calls.some(c => c.path.endsWith('/context')), false);
});

test('关掉 slashRoute 开关：斜杠命令照旧原样发给 serve', async t => {
  const { serve, session } = await setup(t, { liteParity: { slashRoute: false } });
  serve.onPrompt = () => { serve.busy(); serve.reply('ok'); serve.idle(); };
  await session.send('/compact');
  await until(() => prompts(serve).length === 1, '原样发出');
  assert.equal(serve.calls.some(c => c.path.endsWith('/summarize')), false);
});

test('命令清单读不到时：清单外的命令照常交给引擎，不误拦', async t => {
  const { serve, session } = await setup(t);
  serve.commandsDown = true;
  serve.onPrompt = () => { serve.busy(); serve.reply('ok'); serve.idle(); };
  await session.send('/compct');
  await until(() => prompts(serve).length === 1, '交给引擎');
});

test('/compact 刚压完 serve 报 0 用量（真机如此）：不显示「→ 0」，说明下一轮更新', async t => {
  const { serve, session } = await setup(t);
  serve.usedAfterCompact = 0;
  const result = await session.send('/compact');
  assert.doesNotMatch(result.commandOutput, /→ 0/);
  assert.match(result.commandOutput, /压缩前 40,859 tokens，新用量下一轮显示/);
});

test('普通的话不误拦：/* 注释 */、「/tmp 满了怎么办」照常发；/help me 也当普通话（审查 P1-6）', async t => {
  for (const text of ['/* 注释 */', '/tmp 满了怎么办', '/help me', '/context 是什么']) assert.equal(lite.routeLiteSlash(text, { engine: COMMANDS }), null, text);
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('ok'); serve.idle(); };
  await session.send('/tmp 满了怎么办');
  await until(() => prompts(serve).length === 1, '照常发出');
});

test('「没有这个命令」再按一次 Enter（literal）按原文发给模型（审查 P1-6）', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('ok'); serve.idle(); };
  await assert.rejects(session.send('/tmp'), error => error.code === 'lite-unknown-command' && error.notSent === true);
  assert.equal(prompts(serve).length, 0);
  await session.send('/tmp', { literal: true });
  await until(() => prompts(serve).length === 1, 'literal 发出');
  assert.equal(prompts(serve)[0].body.parts[0].text, '/tmp');
});

test('旧技能菜单拦截：Lite 开着 slashRoute 时只管 /skills 与 /model，其余交给 Lite 分流（审查 P1-1）', () => {
  const liteSession = { codeagentRunMode: 'serve', nativeRuntime: { liteParity: { slashRoute: true } } };
  for (const text of ['/compact', '/context', '/help', '/undo', '/init']) assert.equal(lite.legacyMenuAllowed(liteSession, text), false, text);
  assert.equal(lite.legacyMenuAllowed(liteSession, '/skills'), true);
  assert.equal(lite.legacyMenuAllowed(liteSession, '/model'), true);
  assert.equal(lite.legacyMenuAllowed(liteSession, '/model glm'), false);
  assert.equal(lite.legacyMenuAllowed({ ...liteSession, nativeRuntime: { liteParity: { slashRoute: false } } }, '/compact'), true, '退路关掉照旧');
  assert.equal(lite.legacyMenuAllowed({ kind: 'codeagent' }, '/compact'), true, 'PTY CodeAgent 照旧');
  const source = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.match(source, /isCommand\(userText\)\)\s*\n\s*\/\/[^\n]*\n\s*&& require\('\.\.\/core\/codeagent-lite-commands'\)\.legacyMenuAllowed\(/, '渲染层拦截条件接上了 legacyMenuAllowed');
});

test('思考档按钮：Lite 会话点档位直接调 configure 并更新档位，不再无反应（审查 P1-2）', async () => {
  const document = { createElement() {
    const el = { children: [], dataset: {}, style: {}, className: '', handlers: {}, addEventListener(n, f) { this.handlers[n] = f; }, setAttribute() {}, appendChild(c) { this.children.push(c); }, append(...c) { this.children.push(...c); }, remove() {},
      contains: () => false, querySelector: () => null, getBoundingClientRect: () => ({ top: 0, bottom: 20, left: 0, width: 200, height: 20 }) };
    el.classList = { add() {}, remove() {}, toggle() {} };
    Object.defineProperty(el, 'innerHTML', { get() { return ''; }, set() { this.children = []; } });
    return el;
  }, body: { appendChild() {} }, addEventListener() {}, removeEventListener() {} };
  const session = { kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', currentModel: { id: '' } };
  const calls = [];
  const ui = require('../renderer/model-ui').createModelUiController({ document, terminalPanelEl: {}, sessions: new Map([['s1', session]]),
    getActiveSessionId: () => 's1', escapeHtml: String, setTimeoutFn() {}, ipcRenderer: { on() {}, invoke: async (name, payload) => { calls.push([name, payload]); return { ok: true, result: { effort: payload.effort } }; } } });
  const result = await ui.switchEffort('s1', 'high', document.createElement('div'), document.createElement('span'));
  assert.deepEqual(calls[0], ['codex:native-action', { sessionId: 's1', action: 'configure', effort: 'high' }]);
  assert.equal(result.effort, 'high');
  assert.equal(session.effort, 'high');
});

test('恢复会话回放 { configId:effort } 时思考强度照样生效（审查 P1-2）', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('ok'); serve.idle(); };
  await session.configure({ configId: 'effort', value: 'max' }, true);
  await session.send('一句');
  await until(() => prompts(serve).length === 1, '已发出');
  assert.deepEqual(prompts(serve)[0].body.thinking_config, { type: 'enabled', budget_tokens: 32000 });
});

test('模型清单标明不支持思考：不发 thinking_config（审查 P1-4）', async t => {
  const { serve, session } = await setup(t, { effort: 'high' });
  serve.onPrompt = () => { serve.busy(); serve.reply('ok'); serve.idle(); };
  serve.thinking = false;
  await session.client.checkThinking();
  await session.send('一句');
  await until(() => prompts(serve).length === 1, '已发出');
  assert.equal('thinking_config' in prompts(serve)[0].body, false);
});

test('serve 以 4xx 拒收思考参数：去掉重发一次、提示一声，后续不再带（审查 P1-4）', async t => {
  const { serve, session } = await setup(t, { effort: 'high' });
  const notices = [];
  session.on('action-error', message => notices.push(message));
  serve.rejectThinking = true;
  serve.onPrompt = () => { serve.busy(); serve.reply('ok'); serve.idle(); };
  await session.send('一句');
  await until(() => session.runtime.state === 'completed', '这一轮照常完成');
  const sent = prompts(serve);
  assert.equal(sent.length, 2);
  assert.ok(sent[0].body.thinking_config && !sent[1].body.thinking_config);
  assert.ok(notices.some(m => /不接受思考强度/.test(m)));
  await session.send('第二句');
  await until(() => prompts(serve).length === 3, '第二句');
  assert.equal('thinking_config' in prompts(serve)[2].body, false);
});

test('/effort off 明确关掉思考（thinking_config disabled）；非法档位不发、标未发送（审查 P1-4 / P2）', async t => {
  const { serve, session } = await setup(t, { effort: 'high' });
  serve.onPrompt = () => { serve.busy(); serve.reply('ok'); serve.idle(); };
  await session.send('/effort off');
  await session.send('一句');
  await until(() => prompts(serve).length === 1, '已发出');
  assert.deepEqual(prompts(serve)[0].body.thinking_config, { type: 'disabled' });
  await assert.rejects(session.send('/effort ultra'), error => error.notSent === true);
});

test('终端专用命令：serve 正忙（终端里另一条命令在跑）时不再代输入；复用终端框是空的就直接打，正文与回车分两次写（审查 P1-5）', async t => {
  const { serve, session, terminals } = await setup(t);
  await session.send('/init');
  assert.deepEqual(terminals[0].written, ['/init', '\r']);
  serve.busy();
  await until(() => session.client.busyWithoutPrompt, 'serve 忙');
  await assert.rejects(session.send('/memory'), error => error.notSent === true && /正在执行别的操作/.test(error.message));
  serve.idle();
  await until(() => !session.client.busyWithoutPrompt, 'serve 空闲');
  await session.send('/memory');
  assert.deepEqual(terminals[0].written.slice(2), ['/memory', '\r']);
});

test('终端里的命令还在跑时，卡片发的话等它结束再发，不并发分叉（审查 P1-5）', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('ok'); serve.idle(); };
  serve.busy();
  await until(() => session.client.busyWithoutPrompt, 'serve 忙');
  const sending = session.send('卡片里的一句');
  await wait(100);
  assert.equal(prompts(serve).length, 0, '忙时不发');
  serve.idle();
  await sending;
  await until(() => prompts(serve).length === 1, '空闲后发出');
});

test('后台终端到点收起时，若终端里的命令还在跑就顺延，不把它关掉（审查 P1-5）', async t => {
  const { serve, session, terminals } = await setup(t);
  await session.send('/init');
  serve.busy();
  await until(() => session.client.busyWithoutPrompt, 'serve 忙');
  session.detachTerminal({ delayMs: 30 });
  await wait(120);
  assert.equal(terminals[0].killed, undefined, '命令在跑，没关');
  serve.idle();
  await until(() => !session.client.busyWithoutPrompt, '空闲');
  await until(() => terminals[0].killed === true, '空闲后到点收起', 2000);
});

test('slashRoute 开、contextUsage 关：手动 /context 只回文字，不刷状态行（审查 ⑤）', async t => {
  const { session } = await setup(t, { liteParity: { contextUsage: false } });
  const usage = [];
  session.on('usage', u => usage.push(u));
  const result = await session.send('/context');
  assert.match(result.commandOutput, /上下文已用/);
  assert.equal(usage.length, 0);
});

test('命令记录：明确没执行的 Lite 命令可以删掉，卡片不留「发过」的气泡；主进程只对 Lite 且 notSent 时删', () => {
  const store = new (require('../core/command-transcript-store').CommandTranscriptStore)(fs.mkdtempSync(path.join(os.tmpdir(), 'cmd-store-')));
  store.begin('s1', 'a', '/compct');
  store.begin('s1', 'b', '/context');
  store.discard('s1', 'a');
  assert.deepEqual(store.read('s1').map(r => r.text), ['/context']);
  store.close();
  const source = fs.readFileSync(path.join(__dirname, '../main/ipc/prompt-submit-handlers.js'), 'utf8');
  // 另加：暂时状态拒收（busy-transient / CLAUDE_CANCELLING）的命令会排队重发，也不留失败气泡（提示盘点 S28）。
  assert.match(source, /result\.notSent === true && \(session\.codeagentRunMode === 'serve' \|\| transientRefusal\)[^\n]*store\.discard\(/);
});

// ---- 审查第 2 轮（r2）----
test('/undo 长会话：消息到了一页上限，不猜、不撤，请到后台用 /rewind（审查 r2-1）', async t => {
  const { serve, session } = await setup(t);
  serve.messageRows = Array.from({ length: 200 }, (_, i) => ({ info: { id: 'm' + i, role: i % 2 ? 'assistant' : 'user', time: { created: i } }, parts: [] }));
  await assert.rejects(session.send('/undo'), error => error.notSent === true && /\/rewind/.test(error.message));
  await assert.rejects(session.send('/undo'), /\/rewind/);
  assert.equal(serve.calls.some(c => c.path.endsWith('/revert')), false);
});

test('/undo：回退点不在读到的消息里，不退回去撤最后一条（审查 r2-1）', async t => {
  const { serve, session } = await setup(t);
  serve.revertedId = 'msg_not_in_page';
  await assert.rejects(session.send('/undo'), /\/rewind/);
  await assert.rejects(session.send('/undo'), /\/rewind/);
  assert.equal(serve.calls.some(c => c.path.endsWith('/revert')), false);
});

test('没选档位也查模型支不支持思考；之后 /effort high 对不支持的模型不发思考参数（审查 r2-2）', async t => {
  const serveThinkingOff = async () => { const r = await setup(t); return r; };
  const { serve, session } = await serveThinkingOff();
  serve.thinking = false;
  session.client.thinkingSupported = null;
  serve.onPrompt = () => { serve.busy(); serve.reply('ok'); serve.idle(); };
  const result = await session.send('/effort high');
  assert.match(result.commandOutput, /不支持思考/);
  await session.send('一句');
  await until(() => prompts(serve).length === 1, '已发出');
  assert.equal('thinking_config' in prompts(serve)[0].body, false);
});

test('建会话后不论有没有档位都查一次模型能力（审查 r2-2）', async t => {
  const { serve } = await setup(t);
  await until(() => serve.calls.some(c => c.path === '/api/v2/config/providers'), '查了模型清单');
});

test('带思考被 4xx 拒、不带思考重发也失败：不误判「不支持思考」，照常报错（审查 r2-2）', async t => {
  const { serve, session } = await setup(t, { effort: 'high' });
  await until(() => session.client.thinkingSupported === true, '模型能力已读');
  serve.rejectAll = true;
  await assert.rejects(session.send('一句'), /拒绝了这条消息/);
  assert.notEqual(session.client.thinkingSupported, false);
  assert.equal(prompts(serve).length, 2, '只重发一次');
});

test('终端里的命令在跑（serve 忙）时 /compact /undo 不执行（审查 r2-3）', async t => {
  const { serve, session } = await setup(t);
  serve.busy();
  await until(() => session.client.busyWithoutPrompt, 'serve 忙');
  // /compact 忙时带 lite-busy：输入框据此排队、空闲后自动执行（S22）；/undo 会回退文件，忙时照旧拦下、不排队。
  await assert.rejects(session.send('/compact'), error => error.notSent === true && error.code === 'lite-busy' && /正在执行别的操作/.test(error.message));
  await assert.rejects(session.send('/undo'), error => /正在执行别的操作/.test(error.message) && error.code !== 'lite-busy');
  assert.equal(serve.calls.some(c => c.path.endsWith('/summarize') || c.path.endsWith('/revert')), false);
});

test('终端代输入加锁：等终端就绪时再来一条，不交错写进终端（审查 r2-3）', async t => {
  const { session, terminals } = await setup(t);
  const first = session.send('/init');
  await wait(5);
  await assert.rejects(session.send('/memory'), error => error.notSent === true && error.code === 'lite-busy' && /上一条终端命令还在代输入/.test(error.message));
  await first;
  assert.deepEqual(terminals[0].written, ['/init', '\r']);
});

test('用户本来就开着后台终端：代输入后不把它设成到点收起（审查 r2-3）', async t => {
  const { session, terminals } = await setup(t);
  await session.attachTerminal({});
  await wait(60);
  await session.send('/init');
  assert.equal(session.terminalTimer, null, '没设收起计时');
  assert.equal(terminals[0].killed, undefined);
  assert.deepEqual(terminals[0].written, ['/init', '\r']);
});


// 工具按需网关后台（2026-12-13 自审）：/mcp 在卡片里直接列工具真实状态，不开后台终端、不发给模型；/help 把 /mcp 列在卡片一组。
test('工具按需网关后台：/mcp 在卡片里列工具状态、/mcp retry 清失败记忆；不开后台终端、不发给模型', async t => {
  const G = require('../core/codeagent-mcp-gateway');
  G.resetGatewayForTest();
  const gwDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lite-mcp-'));
  const gw = G.getGateway({ dataDir: gwDir });
  t.after(() => { G.resetGatewayForTest(); fs.rmSync(gwDir, { recursive: true, force: true }); });
  gw.register({ name: 'web-tool', config: { command: 'node', args: ['x.js'] }, cwd: gwDir, acct: 'acct-lite', baseEnv: {}, realHome: os.homedir() });
  gw.register({ name: 'ssh-remote', config: { command: 'node', args: ['y.js'] }, cwd: gwDir, acct: 'acct-lite', baseEnv: {}, realHome: os.homedir() });
  const { serve, session, terminals } = await setup(t);
  serve.lazyMcp = true; serve.configDir = 'acct-lite';
  const status = await session.send('/mcp');
  assert.equal(status.mode, 'acp-command');
  assert.match(status.commandOutput, /本机工具 2 个，由 Hub 按需启动/);
  assert.match(status.commandOutput, /按需（2，用到时再起）：ssh-remote·每会话一份、web-tool/);
  const retry = await session.send('/mcp retry web-tool');
  assert.match(retry.commandOutput, /web-tool 现在没在冷却/);
  const help = await session.send('/help');
  assert.match(help.commandOutput, /在卡片里直接用：[\s\S]*\/mcp  本机工具状态[\s\S]*会自动在后台终端打开/);
  assert.doesNotMatch(help.commandOutput.split('会自动在后台终端打开')[1], /\/mcp  /, '后台终端一组不再列 /mcp');
  assert.equal(terminals.length, 0, '没开后台终端');
  assert.equal(prompts(serve).length, 0, '没发给模型');
});

test('不经网关的卡片后台：/mcp 照旧开后台终端', async t => {
  const { session, terminals } = await setup(t);
  await session.send('/mcp');
  assert.equal(terminals.length, 1, '普通共享后台：交给后台终端里的 CodeAgent /mcp');
});

// ---- 会议伴侣附图（2026-12-12 M1 返工 r1）----
test('会议会话附图被 serve 拒收（415）：本轮去掉图片补一句说明重发一次，卡片提示「这一轮截图没能附上」', async t => {
  const img = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lite-img-')), 'page-1.jpg');
  fs.writeFileSync(img, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const { serve, session } = await setup(t, { meetingLane: 'job' });
  assert.equal(session.imageModel, '', '会议会话不按主模型名单拦图');
  const notices = []; session.on('action-error', m => notices.push(m));
  serve.rejectImages = 415;
  serve.onPrompt = () => { serve.busy(); serve.reply('收到'); serve.idle(); };
  await session.send('看图', { attachments: [{ type: 'localImage', path: img }] });
  await until(() => prompts(serve).length === 2, '去图重发');
  const [first, second] = prompts(serve);
  assert.ok(first.body.parts.some(x => x.type === 'file'));
  assert.equal(second.body.parts.some(x => x.type === 'file'), false);
  assert.match(second.body.parts.map(x => x.text || '').join(' '), /截图没能附上[\s\S]*415/);
  await until(() => session.imagesDroppedAt > 0, '记下去图时刻');
  assert.ok(notices.includes('这一轮截图没能附上，已按文字发送'));
});

test('普通卡片明确拒图时保留思考强度，只去图重发一次，提示不含会议用语', async t => {
  const { serve, session } = await setup(t, { meetingLane: false, effort: 'high' });
  const notices = []; session.on('action-error', m => notices.push(m));
  serve.rejectImages = 400;
  serve.onPrompt = () => { serve.busy(); serve.reply('收到'); serve.idle(); };
  await session.send('看图', { attachments: [{ type: 'localImage', path: path.join(__dirname, 'fixtures/vision-probe.png') }] });
  await until(() => prompts(serve).length >= 2 && !session.client.pending, '普通卡片拒图重发');
  const sent = prompts(serve);
  assert.equal(sent.length, 2);
  const [a, b] = sent.map(p => p.body);
  assert.ok(a.parts.some(x => x.type === 'file'));
  assert.ok(a.thinking_config);
  assert.deepEqual(b.thinking_config, a.thinking_config);
  assert.ok(b.parts.every(x => x.type === 'text'));
  assert.match(b.parts.map(x => x.text).join(' '), /看图[\s\S]*拒收了图片.*文字/);
  assert.equal(notices.filter(s => /拒收了图片.*文字/.test(s)).length, 1);
  assert.doesNotMatch(b.parts.at(-1).text + notices.join(' '), /截图|材料|会议/);
});

for (const [status, message] of [[400, 'invalid context'], [415, 'Unsupported image type: image/heic'], [403, 'image input not supported']]) {
  test('普通卡片其他报错不去图重试 ' + status, async t => {
    const { serve, session } = await setup(t, { meetingLane: false, effort: 'off' });
    serve.rejectImages = status;
    serve.imageError = message;
    session.client.thinkingConfig = null;
    await assert.rejects(session.client.request('session/prompt', { sessionId: SID, prompt: [
      { type: 'image', data: 'eA==', mimeType: 'image/png' }] }), new RegExp(String(status)));
    assert.equal(prompts(serve).length, 1);
  });
}
