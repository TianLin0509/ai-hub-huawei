'use strict';
// CodeAgent ACP 试点：用按公司真机 1.2615.02.03 抓取格式回放事件的假 serve，走完整卡片驱动。
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
// 2026-12-07：结果不明改成一行细条，按钮在细条的操作区里，界面断言按深度找节点。
const deep = el => [el, ...((el && el.children) || []).flatMap(deep)];
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
const { usesServeRuntime, normalizeRunMode, withRunModeInJson, configuredRunMode, hasRunModePreference } = require('../core/codeagent-run-mode');

const SID = '73ef6af8-c06d-4619-988b-ea0f99968c2f';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = check(); if (value) return value; await wait(5); }
  throw new Error('等待超时：' + label);
}

class FakeServe extends EventEmitter {
  constructor() {
    super();
    this.streams = new Set();
    this.calls = [];
    this.onPrompt = () => {};
    this.server = http.createServer((req, res) => this.handle(req, res));
    this.token = 'fake-token';
    this.proc = { pid: 4242 };
    this.refs = 0;
    this.status = { type: 'idle' };
    this.messages = new Map();
    this.promptCount = 0;
  }
  async listen() { await new Promise(resolve => this.server.listen(0, '127.0.0.1', resolve)); this.port = this.server.address().port; }
  get pid() { return this.proc.pid; }
  get url() { return `http://127.0.0.1:${this.port}`; }
  async ensure() { return this; }
  release() { this.refs -= 1; }
  send(type, properties) {
    if (type === 'session.status') this.status = properties.status;
    if (type === 'session.idle') this.status = { type: 'idle' };
    if (type === 'session.error') this.status = { type: 'error', error: properties.error };
    if (type === 'message.part.updated') {
      const part = properties.part;
      const message = this.messages.get(part.messageID) || { info: { id: part.messageID, role: 'assistant' }, parts: [] };
      const index = message.parts.findIndex(p => p.id === part.id);
      if (index < 0) message.parts.push(part); else message.parts[index] = part;
      this.messages.set(part.messageID, message);
    }
    if (type === 'session.error') {
      const message = [...this.messages.values()].at(-1);
      if (message) message.info.error = properties.error;
    }
    const frame = `data: ${JSON.stringify({ type, properties: { sessionID: SID, ...properties } })}\n\n`;
    for (const s of this.streams) s.write(frame);
  }
  crash() { for (const s of this.streams) s.destroy(); this.streams.clear(); }
  async close() { this.crash(); this.server.closeAllConnections?.(); await new Promise(resolve => this.server.close(resolve)); }
  handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      this.calls.push({ method: req.method, path: url.pathname, body });
      const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (url.pathname === '/api/v2/event') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write('data: {"type":"server.connected","properties":{}}\n\n'); this.streams.add(res); res.on('close', () => this.streams.delete(res)); return; }
      if (req.method === 'POST' && url.pathname === '/api/v2/session') return json(200, { id: SID, model: { providerID: 'w3', id: 'deepseek-v4.1-flash-1017' } });
      if (req.method === 'GET' && url.pathname === `/api/v2/session/${SID}`) return json(200, { id: SID, model: { providerID: 'w3', id: 'deepseek-v4.1-flash-1017' } });
      if (url.pathname.endsWith('/prompt_async')) { this.promptCount++; json(202, {}); setImmediate(() => this.onPrompt(body)); return; }
      if (url.pathname.endsWith('/abort')) { json(200, {}); setImmediate(() => { this.send('session.error', { error: { name: 'MessageAbortedError', message: 'Request was aborted.' }, result: 'aborted' }); this.idle(); }); return; }
      if (/\/(permission|question)\/.+\/(reply|reject)$/.test(url.pathname)) return json(200, true);
      json(404, {});
    });
  }
  busy() { this.send('session.status', { status: { type: 'busy' } }); }
  idle() { this.send('session.idle', { runningSubagents: 0 }); this.send('session.status', { status: { type: 'idle' } }); }
  reply(text, messageID = 'msg_' + this.promptCount) {
    if (this.messages.get(messageID)?.parts.some(p => p.type === 'text' && p.text)) {
      this.send('message.part.updated', { part: { id: 'prt_0', messageID, type: 'text', text } });
      return;
    }
    this.send('message.part.updated', { part: { id: 'prt_0', messageID, type: 'text', text: '' } });
    this.send('message.part.delta', { messageID, partID: 'block_0', field: 'text', delta: text.slice(0, 2) });
    this.send('message.part.delta', { messageID, partID: 'block_0', field: 'text', delta: text.slice(2) });
    this.send('message.part.updated', { part: { id: 'prt_0', messageID, type: 'text', text } });
  }
}

async function setup(t, extra = {}) {
  const serve = new FakeServe();
  await serve.listen();
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-session-'));
  const terminals = [];
  const session = new CodeAgentServeSession({ id: 'hub-1', kind: 'codeagent', cwd: storeDir, host: serve, model: 'deepseek-v4.1-flash-1017', provider: 'w3',
    recoverDelayMs: 10, permissionMode: 'default', profileId: 'codeagent-serve', storeDir, launch: { env: {} },
    spawnTerminal: options => {
      const term = new EventEmitter();
      Object.assign(term, { options, written: [], onData: fn => { term.on('data', fn); return { dispose: () => term.off('data', fn) }; }, onExit: fn => term.on('exit', fn), write: data => term.written.push(data), resize: (c, r) => { term.size = [c, r]; }, kill: () => { term.killed = true; term.emit('exit', {}); } });
      terminals.push(term);
      return term;
    }, ...extra });
  session.on('action-error', () => {});
  t.after(async () => { try { session.kill(); } catch {} await serve.close(); fs.rmSync(storeDir, { recursive: true, force: true }); });
  await session.start();
  return { serve, session, terminals };
}
// 退路开关：按旧的固定期限判「结果不明」（runtime.liteParity.activityTimeout = false）。
const LEGACY_TIMEOUT = { liteParity: { activityTimeout: false } };
const lastTurn = session => [...session.history.values()].at(-1);
const agentText = session => (session.active ? [...session.items.values()] : lastTurn(session).items).filter(item => item.type === 'agentMessage').map(item => item.text).join('');

test('普通一轮：增量和收尾全文不重复，结束信号来自 serve', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('你好世界'); serve.idle(); };
  await session.send('只回复你好');
  await until(() => session.runtime.state === 'completed', '本轮完成');
  assert.equal(agentText(session), '你好世界');
  assert.equal(lastTurn(session).status, 'completed');
});

test('上一轮残留的空闲信号不会提前结束下一轮', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.idle(); serve.busy(); serve.reply('完整回答'); serve.idle(); };
  await session.send('测试');
  await until(() => session.runtime.state === 'completed', '本轮完成');
  assert.equal(agentText(session), '完整回答');
});

test('新轮订阅就绪但 POST 尚未发出时，旧 busy/idle 不能结算本轮', async t => {
  const { serve, session } = await setup(t);
  const client = session.client, subscribe = client._subscribe.bind(client);
  client._subscribe = async (...args) => {
    await subscribe(...args);
    client.handleEvent({ type: 'session.status', properties: { sessionID: SID, status: { type: 'busy' } } });
    client.handleEvent({ type: 'session.idle', properties: { sessionID: SID } });
    assert.ok(client.pending, '尚未投递不能被旧终态提前结算');
  };
  serve.onPrompt = () => { serve.busy(); serve.reply('本轮回答'); serve.idle(); };
  await session.send('本轮');
  await until(() => session.runtime.state === 'completed', '本轮完成');
  assert.equal(agentText(session), '本轮回答');
});

test('恢复身份不调用未经证实的 HTTP 消息接口', async t => {
  const { serve, session } = await setup(t);
  await session.client.request('session/load', { sessionId: SID });
  assert.ok(!serve.calls.some(c => /\/(status|messages?)$/.test(c.path)));
});

test('工具调用显示在卡片上，完成后带输出', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => {
    serve.busy();
    serve.send('message.part.updated', { part: { id: 'prt_x', messageID: 'msg_2', type: 'tool', tool: 'Bash', callID: 'call-1', state: { status: 'running', input: {} } } });
    serve.send('message.part.updated', { part: { id: 'prt_x', messageID: 'msg_2', type: 'tool', tool: 'Bash', callID: 'call-1', state: { status: 'completed', input: { command: 'echo pilot' }, output: 'pilot' } } });
    serve.reply('完成', 'msg_3');
    serve.idle();
  };
  await session.send('跑个命令');
  await until(() => session.runtime.state === 'completed', '本轮完成');
  const tool = lastTurn(session).items.find(item => item.type === 'acpTool');
  assert.equal(tool.status, 'completed');
  assert.match(tool.title, /echo pilot/);
  assert.equal(tool.result[0].content.text, 'pilot');
});

test('权限确认在卡片里回答后发回 serve', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.send('permission.asked', { id: 'perm_1', permission: 'Write', metadata: { filepath: 'C:\\a.txt' }, tool: { callID: 'call-2' } }); };
  await session.send('写文件');
  const request = await until(() => session.runtime.requests[0], '权限请求');
  assert.match(request.params.toolCall.title, /Write/);
  await session.reply(request.id, { outcome: { outcome: 'selected', optionId: 'once' } }, session.runtime.epoch);
  const call = serve.calls.find(c => c.path === '/api/v1/permission/perm_1/reply');
  assert.deepEqual(call.body, { reply: 'once' });
  serve.reply('已写'); serve.idle();
  await until(() => session.runtime.state === 'completed', '本轮完成');
});

test('提问在卡片里回答，答案按 serve 的格式发回', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.send('question.asked', { id: 'q_1', questions: [{ question: '选 A 还是 B？', header: '选择', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false }], tool: { callID: 'call-3' } }); };
  await session.send('问我');
  const request = await until(() => session.runtime.requests[0], '提问');
  assert.equal(request.params.toolCall._meta.questionTitle, 'CodeAgent 需要你的回答');
  await session.reply(request.id, { outcome: { outcome: 'selected', optionId: 'answer' }, answers: { 0: 'B' } }, session.runtime.epoch);
  assert.deepEqual(serve.calls.find(c => c.path === '/api/v1/question/q_1/reply').body, { answers: [['B']] });
  serve.reply('B'); serve.idle();
  await until(() => session.runtime.state === 'completed', '本轮完成');
});

test('终端里已回答的权限，卡片按钮自动收起', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.send('permission.asked', { id: 'perm_2', permission: 'Write', metadata: {} }); };
  await session.send('写文件');
  await until(() => session.runtime.requests[0], '权限请求');
  serve.send('permission.replied', { requestID: 'perm_2', reply: 'once' });
  await until(() => session.runtime.requests.length === 0, '按钮收起');
  assert.equal(serve.calls.some(c => c.path.includes('/permission/perm_2/reply')), false);
});

test('停止：卡片走 abort，这一轮记为中断', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('数到一半'); };
  await session.send('数数');
  await until(() => agentText(session), '开始输出');
  await session.interrupt();
  await until(() => session.runtime.state === 'interrupted', '已中断');
  assert.equal(lastTurn(session).status, 'interrupted');
});

test('真实终端里发的话也进卡片', async t => {
  const { serve, session } = await setup(t);
  serve.busy();
  serve.send('message.updated', { info: { id: 'msg_u1', role: 'user', payload: { message: { role: 'user', content: '终端里打的字' } } } });
  await until(() => session.active, '接成一轮');
  serve.reply('收到终端消息', 'msg_4');
  serve.idle();
  await until(() => session.runtime.state === 'completed', '本轮完成');
  assert.equal(lastTurn(session).items[0].content[0].text, '终端里打的字');
  assert.equal(agentText(session), '收到终端消息');
  assert.equal(serve.calls.filter(c => c.path.endsWith('/prompt_async')).length, 0, '不能把终端里的话再发一遍');
});

test('后台终端：按需打开，离开后保温，再回来复用，关闭不影响会话', async t => {
  const { serve, session, terminals } = await setup(t);
  assert.equal(terminals.length, 0, '默认不开终端');
  const first = await session.attachTerminal({ cols: 100, rows: 40 });
  assert.equal(first.reused, false);
  assert.ok(terminals[0].options.args.includes('--server-url'));
  assert.equal(terminals[0].options.args.at(-1), SID);
  session.detachTerminal({ delayMs: 60_000 });
  assert.equal((await session.attachTerminal({})).reused, true);
  assert.equal(terminals.length, 1);
  session.write('x');
  assert.deepEqual(terminals[0].written, ['x']);
  session.detachTerminal({ delayMs: 1 });
  await until(() => terminals[0].killed, '保温到期关闭');
  serve.onPrompt = () => { serve.busy(); serve.reply('还在'); serve.idle(); };
  await session.send('继续');
  await until(() => session.runtime.state === 'completed', '终端关闭后继续');
});

test('R-03：仅事件流断线不清当前轮次，重连后的最终输出完整归档且不重发', async t => {
  const { serve, session } = await setup(t);
  const notices = [];
  session.on('action-error', message => notices.push(message));
  serve.onPrompt = () => { serve.busy(); serve.reply('写到一半'); };
  await session.send('长任务').catch(() => {});
  await until(() => agentText(session), '开始输出');
  const active = session.active, client = session.client;
  const terminal = await session.attachTerminal({});
  assert.equal(terminal.ok, true);
  serve.crash();
  // 12-07 起「已自动接上」只写在状态行（runtime.liteLink），不再当报错弹出。
  await until(() => session.runtime.liteLink?.state === 'reconnected', '自动恢复', 5000);
  assert.ok(notices.every(text => !text.includes('已自动接上')), '不再当报错弹出');
  assert.equal(session.runtime.connection, 'connected');
  assert.equal(session.active, active);
  assert.equal(session.client, client);
  assert.equal(session.runtime.submission.status, 'accepted');
  assert.equal(lastTurn(session).status, 'inProgress');
  assert.ok(session.terminal, '单独事件流断线不关闭后台终端');
  assert.equal(serve.calls.filter(c => c.path.endsWith('/prompt_async')).length, 1, '不自动重发');
  serve.send('message.part.updated', { part: { id: 'prt_0', messageID: 'msg_1', type: 'text', text: '写到一半，最终完成' } });
  serve.idle();
  await until(() => session.runtime.state === 'completed', '恢复后的原轮次完成');
  assert.equal(agentText(session), '写到一半，最终完成');
  assert.equal(lastTurn(session).status, 'completed');
  assert.ok(notices.every(text => !text.includes('没有跑完')));
  serve.onPrompt = () => { serve.busy(); serve.reply('恢复后正常'); serve.idle(); };
  await session.send('继续');
  await until(() => agentText(session) === '恢复后正常', '恢复后回答');
});

for (const missingBusy of [false, true]) {
  test(`断线窗口错过终态（busy丢失=${missingBusy}）：保留未知及轮次，不查询假设接口`, async t => {
    const { serve, session } = await setup(t);
    session.client.recoveryResultMs = 60;
    serve.onPrompt = () => {
      if (!missingBusy) { serve.busy(); serve.reply('前半'); }
      setTimeout(() => { serve.crash(); serve.busy(); serve.reply('窗口内最终结果'); serve.idle(); }, 10);
    };
    await session.send('断线任务').catch(() => {});
    await until(() => session.runtime.submission.status === 'unknown', '结果未知');
    assert.ok(session.active);
    assert.ok(session.client.pending);
    assert.equal(await session.readOutcome(session.active.turnId), null);
    assert.equal(lastTurn(session).status, 'inProgress');
    assert.match(session.runtime.submission.error, /服务端结果未知.*后台终端/);
    await assert.rejects(session._send('第二轮', {}), /尚未结束/);
    assert.equal(serve.promptCount, 1);
    assert.ok(!serve.calls.some(c => /\/(status|messages?)$/.test(c.path)));
  });
}

test('历史消息和旧错误不能结算恢复中的新轮次', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('旧回答', 'old'); serve.idle(); };
  await session.send('上一轮');
  await until(() => session.runtime.state === 'completed', '上一轮完成');
  serve.messages.get('old').info.error = { name: 'APIError', message: 'Old failure' };
  serve.onPrompt = () => { serve.busy(); serve.reply('新轮前缀', 'new'); };
  await session.send('新一轮');
  const previousStream = session.client.sse;
  serve.crash();
  // 等假 serve 那头也登记上新订阅再发事件：只看客户端换了连接，机器忙时事件会先于订阅到达而丢掉（12-07 并发压测 16 次里 3 次，改前就有）。
  await until(() => session.client.sse && session.client.sse !== previousStream && serve.streams.size, '恢复仍在执行的新一轮', 10000);
  assert.ok(session.active);
  assert.equal(lastTurn(session).status, 'inProgress');
  serve.reply('新轮前缀与结果', 'new'); serve.idle();
  // 恢复后的事件流在机器负载高时可能晚于 3 秒到达（v5.6.82 预检 3.5 秒超时），与上一步一样给 5 秒。
  await until(() => session.runtime.state === 'completed', '本轮完成', 10000);
  assert.equal(agentText(session), '新轮前缀与结果');
});

for (const aborted of [true, false]) {
  test(`重订后收到${aborted ? ' abort' : '报错'}终态，才按真实结果结算`, async t => {
    const { serve, session } = await setup(t);
    serve.onPrompt = () => { serve.busy(); serve.reply('部分结果'); };
    await session.send('执行');
    const previous = session.client.sse;
    serve.crash();
    await until(() => session.client.sse && session.client.sse !== previous && serve.streams.size, '重订');
    serve.send('session.error', { error: { name: aborted ? 'MessageAbortedError' : 'APIError', message: aborted ? 'Request was aborted.' : 'Quota exhausted' } });
    serve.idle();
    await until(() => session.runtime.state === (aborted ? 'interrupted' : 'failed'), '真实终态');
    if (!aborted) assert.match(lastTurn(session).error, /Quota exhausted/);
  });
}

test('delta 缺口续接：重订后的无位置 delta 不污染前缀，SSE 全文追上后继续去重', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('AB'); };
  await session.send('字母');
  await until(() => agentText(session) === 'AB', '前缀');
  serve.crash();
  serve.send('message.part.updated', { part: { id: 'prt_0', messageID: 'msg_1', type: 'text', text: 'ABCDEF' } });
  const client = session.client, subscribe = client._subscribe.bind(client);
  client._subscribe = async () => {
    await subscribe();
    serve.send('message.part.delta', { messageID: 'msg_1', partID: 'block_0', field: 'text', delta: 'EF' });
  };
  await until(() => client.sse && serve.streams.size, '重订', 5000);
  await wait(25);
  assert.equal(agentText(session), 'AB', '无位置 delta 不能拼接缺口');
  serve.send('message.part.updated', { part: { id: 'prt_0', messageID: 'msg_1', type: 'text', text: 'ABCDEFG' } });
  serve.send('message.part.delta', { messageID: 'msg_1', partID: 'block_0', field: 'text', delta: 'H' });
  await until(() => agentText(session) === 'ABCDEFGH', '全文追上后恢复增量');
  serve.send('message.part.updated', { part: { id: 'prt_0', messageID: 'msg_1', type: 'text', text: 'ABCDEFGH' } });
  serve.idle();
  await until(() => session.runtime.state === 'completed', '续接完成');
  assert.equal(agentText(session), 'ABCDEFGH');
});

test('R-06：重订在途再次断线必须继续重订，不能声称已恢复', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('A'); };
  await session.send('竞态');
  const client = session.client, subscribe = client._subscribe.bind(client);
  const notices = [];
  session.on('action-error', text => notices.push(text));
  let attempts = 0;
  client._subscribe = async (...args) => {
    await subscribe(...args);
    if (++attempts === 1) { serve.crash(); await wait(30); }
  };
  serve.crash();
  await until(() => attempts === 2 && client.sse && serve.streams.size, '再次重订');
  assert.ok(!notices.some(text => text.includes('已恢复') || text.includes('已自动恢复')));
  serve.reply('ABC'); serve.idle();
  await until(() => session.runtime.state === 'completed', '真实终态');
});

test('R-05：pending 超时保留 unknown、Stop 和原轮次；迟到结果不串轮', async t => {
  const { serve, session } = await setup(t, LEGACY_TIMEOUT);
  session.client.pendingTimeoutMs = 40;
  serve.onPrompt = () => { serve.busy(); serve.reply('未完成'); };
  await session.send('不回终态');
  const active = session.active;
  await until(() => session.runtime.submission.status === 'unknown', '等待兜底');
  assert.match(session.runtime.submission.error, /等待结果超时/);
  assert.equal(session.runtime.connection, 'connected');
  assert.equal(session.active, active);
  assert.ok(session.client.pending);
  assert.equal(await session.readOutcome(active.turnId), null);
  await assert.rejects(session._send('第二轮', {}), /尚未结束/);
  assert.equal(serve.promptCount, 1);
  serve.reply('未完成的迟到结果'); serve.idle();
  await until(() => session.runtime.state === 'completed', '迟到终态');
  assert.equal(session.runtime.submission.status, 'accepted');
  assert.equal(agentText(session), '未完成的迟到结果');
  serve.onPrompt = () => { serve.busy(); serve.reply('新轮'); };
  await session.send('下一轮');
  const next = session.active;
  session.client.handleEvent({ type: 'session.idle', properties: { sessionID: SID } }, session.client.round - 1);
  assert.equal(session.active, next, '旧订阅代次的终态不能结算新轮');
  serve.reply('旧轮污染', 'msg_1'); serve.idle();
  await wait(25);
  assert.equal(session.active, next);
  assert.equal(agentText(session), '新轮');
  serve.reply('新轮完成'); serve.idle();
  await until(() => session.runtime.state === 'completed', '新轮终态');
  assert.equal(agentText(session), '新轮完成');
});

test('R-05：未知轮次仍可以 Stop，服务端确认后才记中断', async t => {
  const { serve, session } = await setup(t, LEGACY_TIMEOUT);
  session.client.pendingTimeoutMs = 30;
  serve.onPrompt = () => { serve.busy(); serve.reply('仍忙'); };
  await session.send('执行');
  await until(() => session.runtime.submission.status === 'unknown', '未知');
  await session.interrupt();
  await until(() => session.runtime.state === 'interrupted', '停止确认');
  assert.ok(serve.calls.some(c => c.path.endsWith('/abort')));
});

test('R-05：没有早期执行证据时超时，迟到正文仍保留 unknown，直到终态', async t => {
  const { serve, session } = await setup(t, LEGACY_TIMEOUT);
  session.client.pendingTimeoutMs = 30;
  await session.send('没有早期证据').catch(() => {});
  assert.equal(session.runtime.submission.status, 'unknown');
  const active = session.active;
  serve.reply('迟到正文');
  await until(() => agentText(session) === '迟到正文', '迟到正文');
  assert.equal(session.runtime.submission.status, 'unknown');
  assert.equal(session.active, active);
  serve.idle();
  await until(() => session.runtime.state === 'completed', '迟到终态');
  assert.equal(session.runtime.submission.status, 'accepted');
});

test('重订次数有限：耗尽后保留 unknown，不切换后端或放行下一轮', async t => {
  const { serve, session } = await setup(t);
  let attempts = 0, fallbacks = 0;
  serve.onPrompt = () => { serve.busy(); serve.reply('仍忙'); };
  await session.send('执行');
  session.on('serve-fallback', () => fallbacks++);
  session.client._subscribe = async () => { attempts++; throw new Error('fixture reconnect error'); };
  serve.crash();
  await until(() => session.runtime.submission.status === 'unknown', '次数耗尽');
  await wait(40);
  assert.equal(attempts, 3);
  assert.equal(fallbacks, 0);
  assert.ok(session.active);
  assert.equal(serve.promptCount, 1);
});

test('连续失败超过上限，请 Hub 改回 PTY', async t => {
  const { serve, session } = await setup(t);
  const fallback = new Promise(resolve => session.once('serve-fallback', resolve));
  session.failures = [Date.now(), Date.now(), Date.now()];
  serve.crash();
  const event = await fallback;
  assert.match(event.reason, /断开/);
});

test('事件流首次重连失败后继续重试，只有服务端确认 abort 才记中断', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('仍在执行'); };
  await session.send('长任务');
  const client = session.client, active = session.active;
  const subscribe = client._subscribe.bind(client);
  let attempts = 0;
  client._subscribe = () => ++attempts === 1 ? Promise.reject(new Error('暂时不可用')) : subscribe();
  serve.crash();
  await until(() => attempts === 2 && serve.streams.size > 0, '第二次重连', 5000);
  assert.equal(session.active, active);
  assert.equal(lastTurn(session).status, 'inProgress');
  serve.send('session.error', { error: { name: 'MessageAbortedError', message: 'Request was aborted.' }, result: 'aborted' });
  serve.idle();
  await until(() => session.runtime.state === 'interrupted', '服务端确认中断');
  assert.equal(lastTurn(session).status, 'interrupted');
});

test('终端里发斜杠命令不进卡片，卡片下一条消息照常发出', async t => {
  const { serve, session } = await setup(t);
  serve.busy();
  serve.send('message.updated', { info: { id: 'msg_cmd', role: 'user', payload: { message: { role: 'user', content: '/status' } } } });
  serve.idle();
  await wait(30);
  assert.ok(!session.active, '斜杠命令不接成卡片轮次');
  serve.onPrompt = () => { serve.busy(); serve.reply('正常回答'); serve.idle(); };
  await session.send('卡片消息');
  await until(() => session.runtime.state === 'completed', '本轮完成');
  assert.equal(serve.calls.filter(c => c.path.endsWith('/prompt_async')).length, 1, '卡片消息不能被吞');
});

test('终端消息接管失败时清掉接管标记，下一条不被吞', async t => {
  const { serve, session } = await setup(t);
  const realSend = session._send;
  session._send = async () => { throw new Error('模拟接管失败'); };
  serve.busy();
  serve.send('message.updated', { info: { id: 'msg_x', role: 'user', payload: { message: { role: 'user', content: '终端消息' } } } });
  await until(() => session.client.adopting === null, '接管标记清除');
  session._send = realSend;
  serve.idle();
  await wait(20);
  serve.onPrompt = () => { serve.busy(); serve.reply('正常'); serve.idle(); };
  await session.send('卡片消息');
  await until(() => session.runtime.state === 'completed', '本轮完成');
  assert.equal(serve.calls.filter(c => c.path.endsWith('/prompt_async')).length, 1);
});

test('终端里的短回复先结束也能收尾，用户消息先于 busy 到达也能接管', async t => {
  const { serve, session } = await setup(t);
  serve.send('message.updated', { info: { id: 'msg_early', role: 'user', payload: { message: { role: 'user', content: '先到的消息' } } } });
  serve.busy();
  serve.reply('短回复', 'msg_5');
  serve.idle();
  await until(() => session.runtime.state === 'completed', '本轮完成');
  assert.equal(lastTurn(session).items[0].content[0].text, '先到的消息');
});

test('终端连接中切回卡片：开好后进入保温倒计时，不留常驻进程', async t => {
  const { session, terminals } = await setup(t);
  const opening = session.attachTerminal({ cols: 100, rows: 30 });
  session.detachTerminal({ delayMs: 1 });
  await opening;
  await until(() => terminals[0]?.killed, '保温到期关闭');
  assert.equal(session.terminal, null);
});

test('恢复期间重复断线只改回 PTY 一次', async t => {
  const { serve, session } = await setup(t);
  let fallbacks = 0;
  session.on('serve-fallback', () => { fallbacks += 1; });
  session.failures = [Date.now(), Date.now(), Date.now()];
  const client = session.client;
  serve.crash();
  await until(() => fallbacks === 1, '改回 PTY');
  await session.recover(client, new Error('再次断线'));
  await wait(30);
  assert.equal(fallbacks, 1);
});

test('发送结果不明时保留 unknown，不宣称中断或自动重发', async t => {
  const { serve, session } = await setup(t);
  const notices = [];
  session.on('action-error', message => notices.push(message));
  const call = session.client.call.bind(session.client);
  session.client.call = (method, pathname, body, timeout) => (pathname.includes('/prompt_async')
    ? Promise.resolve({ status: 0, text: '请求超时', json: null }) : call(method, pathname, body, timeout));
  await session.send('可能没送到').catch(() => {});
  await until(() => notices.some(text => text.includes('结果不明')), '结果不明', 5000);
  assert.equal(session.runtime.submission.status, 'unknown');
  assert.equal(lastTurn(session).status, 'inProgress');
  assert.ok(session.active);
  assert.equal(serve.calls.filter(c => c.path.endsWith('/prompt_async')).length, 0);
});

test('R-02：serve 快速 attach 保留 bypass 确认监听但不投递 shell 命令，默认 PTY 照常启动', () => {
  const source = fs.readFileSync(path.join(__dirname, '../core/session-manager.js'), 'utf8');
  const from = source.indexOf('    const agentPtyLaunch = claudePtyLaunch || codeagentLaunch;');
  const to = source.indexOf('\n    if (isGemini)', from);
  assert.ok(from > 0 && to > from);
  for (const isCodeAgentServe of [true, false]) {
    for (const trigger of ['deadline', 'quiet']) {
    const writes = [], timers = [], listeners = [];
    const command = ' codeagent --disable-update --skip-safe-check\r\n';
    const driver = { terminal: { write: text => writes.push(text) }, write: CodeAgentServeSession.prototype.write,
      onData: fn => { listeners.push(fn); return { dispose() {} }; } };
    let bypassTarget;
    const context = { isCodeAgentServe, claudePtyLaunch: null, codeagentLaunch: { cmd: command, settingsModel: 'demo', bypassLaunch: true },
      ptyProcess: driver, id: 'fixture', kind: 'codeagent', codeagentPool: null, codeagentPickFirst: false,
      pendingTimers: [], sessions: new Map([['fixture', { pty: driver }]]), emit() {}, console: { log() {} },
      getHubDataDir: () => 'fixture', setTimeout: (fn, ms) => { const token = { fn, ms }; timers.push(token); return token; },
      clearTimeout() {}, queueMicrotask() {}, require: name => {
        if (name === './claude-trust-dialog.js') return {
          watchBypassWarning: target => { bypassTarget = target; return () => {}; },
          createTrustScreen: () => ({ dispose() {}, write() {}, lines: async () => [] }),
        };
        if (name === './codeagent-model-picker') return { resetFailure() {} };
        if (name === './codeagent-models') return { appendModelLog() {} };
        throw new Error('Unexpected dependency ' + name);
      } };
    vm.runInNewContext(source.slice(from, to), context);
    assert.equal(bypassTarget, isCodeAgentServe ? undefined : driver);
    if (isCodeAgentServe) {
      assert.equal(timers.length, 0, 'serve 创建时不注册监听或投递 shell');
      assert.equal(listeners.length, 0);
      assert.deepEqual(writes, []);
    } else {
      assert.ok(listeners.length > 0);
      if (trigger === 'quiet') listeners.at(-1)('terminal output');
      timers.find(timer => timer.ms === (trigger === 'quiet' ? 200 : 3000)).fn();
      assert.deepEqual(writes, [command]);
      listeners.at(-1)('terminal output');
      assert.deepEqual(writes, [command], '启动命令只投递一次');
    }
    }
  }
});

test('R-07：晚 attach、保温重接和关闭后重开均注册真实 bypass 监听；detach 清理', async t => {
  const { watchBypassWarning } = require('../core/claude-trust-dialog');
  const warning = ['WARNING: CodeAgent running in Bypass Permissions mode', '',
    'By proceeding, you accept all responsibility for actions taken while running in Bypass Permissions mode.',
    '❯ 1. No, exit', '  2. Yes, I accept', 'Enter to confirm · Esc to cancel'];
  let registrations = 0;
  const { session, terminals } = await setup(t, { permissionMode: 'bypassPermissions', watchBypassWarning: pty => {
    registrations++;
    return watchBypassWarning(pty, { createScreen: () => ({ write() {}, lines: async () => warning, dispose() {} }), settleMs: 5, pollMs: 2 });
  } });
  assert.equal(registrations, 0, '创建后不消耗 attach 的监听期限');
  const realNow = Date.now;
  Date.now = () => realNow() + 90_001;
  try { await session.attachTerminal(); } finally { Date.now = realNow; }
  assert.equal(registrations, 1);
  assert.equal(terminals[0].listenerCount('data'), 2);
  terminals[0].emit('data', 'warning');
  await until(() => terminals[0].written.length === 2, '实际确认按键');
  assert.deepEqual(terminals[0].written, ['\x1b[B', '\r']);
  session.detachTerminal({ delayMs: 1000 });
  assert.equal(terminals[0].listenerCount('data'), 1, '只保留输出转发');
  await session.attachTerminal();
  assert.equal(registrations, 2);
  assert.equal(terminals[0].listenerCount('data'), 2);
  terminals[0].emit('data', 'warning');
  session.detachTerminal({ delayMs: 1 });
  await until(() => terminals[0].killed, '关闭');
  await wait(90);
  assert.equal(terminals[0].written.length, 2, 'detach 后不再向旧终端按确认键');
  await session.attachTerminal();
  assert.equal(registrations, 3);
  terminals[1].emit('data', 'warning');
  await until(() => terminals[1].written.length === 2, '重开后的确认按键');
  assert.deepEqual(terminals[1].written, ['\x1b[B', '\r']);
  session.closeTerminal();
  assert.equal(session.stopBypassWatch, null);
});

test('未知轮次提供可点击的后台查看入口，默认用户不出现入口', async () => {
  const { createCodexNativeControls } = require('../renderer/codex-native-controls');
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.handlers = {}; this.dataset = {}; }
    setAttribute() {}
    append(...children) { for (const c of children) { c.parent = this; this.children.push(c); } }
    insertBefore(child, next) { child.parent = this; const i = this.children.indexOf(next); this.children.splice(i < 0 ? this.children.length : i, 0, child); }
    addEventListener(type, fn) { this.handlers[type] = fn; }
    get childElementCount() { return this.children.length; }
    get lastElementChild() { return this.children.at(-1); }
    remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
  }
  let opens = 0;
  const controls = createCodexNativeControls({ sessionId: 'fixture', document: { createElement: tag => new Element(tag) },
    invoke: () => { throw new Error('不能重发'); }, openBackstage: async () => { opens++; } });
  const session = { runtimeBackend: 'acp', codeagentRunMode: 'serve', nativeRuntime: { connection: 'connected', state: 'running', submission: { status: 'unknown', error: 'fixture' } } };
  controls.update(session);
  const button = deep(controls.element.children[0]).find(e => e.tag === 'button');
  assert.equal(button.textContent, '在后台终端查看');
  await button.handlers.click();
  assert.equal(opens, 1);
  controls.update({ ...session, codeagentRunMode: 'pty' });
  assert.equal(controls.element.childElementCount, 0);
});

test('运行方式：没有偏好时默认卡片，沿用旧版保存的选择', () => {
  assert.equal(configuredRunMode(undefined), 'serve');
  assert.equal(configuredRunMode('unknown'), 'serve');
  assert.equal(hasRunModePreference(undefined), false);
  assert.equal(hasRunModePreference('unknown'), false);
  for (const mode of ['pty', 'serve']) {
    const saved = withRunModeInJson({ runtime: { agent: 'pty' }, x: 1 }, mode);
    assert.equal(saved.runtime.agent, 'pty');
    assert.equal(saved.x, 1);
    assert.equal(configuredRunMode(saved.runtime.codeagentRunMode), mode);
    assert.equal(hasRunModePreference(saved.runtime.codeagentRunMode), true);
  }
});

test('运行方式：会议成员可走卡片，受守卫保护的成员使用终端', () => {
  assert.equal(normalizeRunMode(undefined), 'pty');
  assert.equal(normalizeRunMode('乱写'), 'pty');
  assert.equal(usesServeRuntime('codeagent', {}), false);
  assert.equal(usesServeRuntime('claude', { codeagentRunMode: 'serve' }), false);
  assert.equal(usesServeRuntime('codeagent', { codeagentRunMode: 'serve' }), true);
  assert.equal(usesServeRuntime('codeagent', { meetingId: 'm', codeagentRunMode: configuredRunMode() }), true);
  assert.equal(usesServeRuntime('codeagent', { meetingId: 'm', codeagentRunMode: configuredRunMode('pty') }), false);
  for (const extra of [{ teamId: 't' }, { hubTeamMember: true }, { memberGuard: true }, { workspaceGuard: true },
    { purpose: 'avatar-agent' }, { purpose: 'hub-assistant' }, { resumePicker: true }]) {
    assert.equal(usesServeRuntime('codeagent', { codeagentRunMode: 'serve', ...extra }), false);
  }
});

// R61（2026-11-27 反馈：前台一直「等待终态」或显示结果不明，后台其实已经答完）：事件流断开的空档里 serve 正好答完，
// session.idle 丢了。CodeAgent 自己的会话记录 <配置目录>/projects/<目录>/<会话号>.jsonl 里已有终态，按它补齐正文并结束这一轮。
const { projectSlugOf } = require('../core/codeagent-transcript-dirs');
const { transcriptTurnOutcome } = require('../core/codeagent-serve-client');
const { RECONNECTED_NOTICE } = require('../core/codeagent-serve-session');
function transcriptFixture(t, serve, cwd) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-config-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  serve.configDir = configDir;
  const dir = path.join(configDir, 'projects', projectSlugOf(fs.realpathSync.native(cwd)));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, SID + '.jsonl');
  const write = rows => fs.appendFileSync(file, rows.map(row => JSON.stringify({ sessionId: SID, timestamp: new Date().toISOString(), ...row }) + '\n').join(''));
  return { file, write };
}
const userRow = (text, extra = {}) => ({ type: 'user', uuid: 'u-' + text, message: { role: 'user', content: text }, ...extra });
const answerRow = (text, stop = 'end_turn', extra = {}) => ({ type: 'assistant', uuid: 'a-' + text.slice(0, 8),
  message: { id: 'm-' + text.slice(0, 8), role: 'assistant', model: 'deepseek-v4.1-flash-1017', content: [{ type: 'text', text }], stop_reason: stop }, ...extra });
async function gapSetup(t, extra = {}) {
  const ctx = await setup(t, extra);
  const notices = [], cleared = [];
  ctx.session.on('action-error', message => notices.push(message));
  ctx.session.on('action-error-cleared', message => cleared.push(message));
  ctx.session.client.transcriptPollMs = 20;
  ctx.session.client.liveQuietMs = 30;
  ctx.session.client.recoveryResultMs = 60;
  return { ...ctx, notices, cleared, transcript: transcriptFixture(t, ctx.serve, ctx.session.options.cwd) };
}

test('R61：断线空档里答完、终态丢失：按会话记录补齐正文并结束这一轮，断线提示收起，不重发', async t => {
  const { serve, session, notices, cleared, transcript } = await gapSetup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('前半段'); setTimeout(() => serve.crash(), 10); };
  await session.send('断线任务').catch(() => {});
  await until(() => session.runtime.liteLink?.state === 'reconnected', '自动接上');
  assert.ok(!notices.includes(RECONNECTED_NOTICE), '已自动接上只写状态行，不当报错弹出');
  assert.equal(lastTurn(session).status, 'inProgress');
  // 空档里 serve 写完了回答（会话记录里有），事件流上什么都没再来。
  transcript.write([userRow('断线任务'), answerRow('前半段，后半段也写完了。')]);
  await until(() => session.runtime.state === 'completed', '按会话记录收尾');
  assert.equal(lastTurn(session).status, 'completed');
  assert.equal(agentText(session), '前半段，后半段也写完了。', '断开期间丢的正文补在原来那段后面，不重复');
  assert.notEqual(session.runtime.submission.status, 'unknown');
  assert.equal(session.runtime.liteLink ?? null, null, '答完后收起断线提示');
  assert.equal(serve.promptCount, 1, '不自动重发');
  serve.onPrompt = () => { serve.busy(); serve.reply('下一轮正常'); serve.idle(); };
  await session.send('继续');
  await until(() => agentText(session) === '下一轮正常', '下一轮照常');
});

test('R61：已判「结果不明」之后会话记录出现终态：解除未知、按记录完成，结果不明的提示也收起', async t => {
  const { serve, session, cleared, transcript } = await gapSetup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('写了一半'); setTimeout(() => serve.crash(), 10); };
  await session.send('长任务').catch(() => {});
  await until(() => session.runtime.submission.status === 'unknown', '结果不明');
  transcript.write([userRow('长任务'), answerRow('写了一半，然后写完。')]);
  await until(() => session.runtime.state === 'completed', '迟到终态从会话记录来');
  assert.equal(session.runtime.submission.status, 'accepted');
  assert.equal(agentText(session), '写了一半，然后写完。');
  assert.ok(cleared.some(message => /服务端结果未知/.test(message)));
});

test('R61：会话记录里是模型接口报错：这一轮按失败结束并写明原因，不停在「结果不明」', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('开始'); setTimeout(() => serve.crash(), 10); };
  await session.send('会失败的任务').catch(() => {});
  transcript.write([userRow('会失败的任务'), { type: 'assistant', uuid: 'err-1', isApiErrorMessage: true,
    message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 公司模型的回复中途失败：和公司上游的连接中途断开' }], stop_reason: 'stop_sequence' } }]);
  await until(() => session.runtime.state === 'failed', '按记录失败');
  assert.match(lastTurn(session).error, /和公司上游的连接中途断开/);
});

test('R61：会话记录里最后的提问不是本轮（旧提问、或还在调工具）：不按记录收尾，保持原来的结果未知', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('处理中'); setTimeout(() => serve.crash(), 10); };
  await session.send('本轮问题').catch(() => {});
  transcript.write([userRow('上一轮问题', { timestamp: new Date(Date.now() - 10 * 60_000).toISOString() }), answerRow('上一轮的回答')]);
  await until(() => session.runtime.submission.status === 'unknown', '结果不明');
  await wait(120);
  assert.equal(lastTurn(session).status, 'inProgress');
  transcript.write([userRow('本轮问题'), answerRow('我先读一下文件', 'tool_use')]);
  await wait(120);
  assert.equal(lastTurn(session).status, 'inProgress', '工具调用中途的开场白不算答完');
  assert.ok(session.active);
});

test('R61：事件流正常在出字时不按会话记录抢先收尾', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  session.client.liveQuietMs = 5000;
  serve.onPrompt = () => { serve.busy(); serve.reply('第一段'); };
  await session.send('正常任务');
  const previous = session.client.sse;
  serve.crash();
  await until(() => session.client.sse && session.client.sse !== previous && serve.streams.size, '重订');
  serve.reply('第一段，第二段'); // 重订后的事件流在送内容
  // 先等这条出字真的到了卡片再写会话记录：否则机器忙时 20 毫秒一次的记录核对可能抢在出字之前读到终态，
  // 那测的就成了「事件流没在送内容」的情形（12-07 并发跑时偶发，修复前后的代码都是这条时序）。
  await until(() => agentText(session) === '第一段，第二段', '重订后的出字先到');
  transcript.write([userRow('正常任务'), answerRow('第一段，第二段，第三段')]);
  await wait(150);
  assert.equal(lastTurn(session).status, 'inProgress');
  serve.reply('第一段，第二段，第三段'); serve.idle();
  await until(() => session.runtime.state === 'completed', '终态照常从事件流来');
  assert.equal(agentText(session), '第一段，第二段，第三段');
});

test('R61：会话记录判定：一条回答拆成多行时收齐正文块；max_tokens 照实交出', () => {
  const at = Date.now();
  const rows = [
    { type: 'user', timestamp: new Date(at).toISOString(), message: { content: [{ type: 'text', text: '问题 A' }] } },
    { type: 'assistant', uuid: 'x1', message: { id: 'm1', content: [{ type: 'thinking', thinking: '' }], stop_reason: null } },
    { type: 'assistant', uuid: 'x2', message: { id: 'm1', content: [{ type: 'text', text: '第一块' }], stop_reason: null } },
    { type: 'assistant', uuid: 'x3', message: { id: 'm1', content: [{ type: 'text', text: '第二块' }], stop_reason: 'end_turn' } },
  ].map(row => JSON.stringify(row));
  // 回答是最后一行：先记下（tentative），下一次核对记录没变才收尾（2026-12-07 审查 r2：Stop hook 可能还在跑）
  assert.deepEqual(transcriptTurnOutcome(rows, { startedAt: at, promptText: '问题 A' }), { status: 'completed', id: 'x3', stopReason: 'end_turn', blocks: ['第一块', '第二块'], tentative: true });
  assert.equal(transcriptTurnOutcome(rows, { startedAt: at, promptText: '别的问题' }), null, '正文对不上不认');
  const cut = [rows[0], JSON.stringify({ type: 'assistant', uuid: 'y', message: { id: 'm2', content: [{ type: 'text', text: '太长被截断' }], stop_reason: 'max_tokens' } })];
  assert.equal(transcriptTurnOutcome(cut, { startedAt: at, promptText: '问题 A' }).stopReason, 'max_tokens');
});

// R61 审查修复：上一轮的同文问答不能结算本轮（P1-2）；合成 user 行不挡匹配（P2-4）；按记录补的块不被下一轮当前缀（P2-3）。
test('R61 审查：上一轮刚答完又发同一句，本轮提问还没落盘就断流：不拿上一轮的回答结案', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('第一次的回答'); serve.idle(); };
  await session.send('继续');
  await until(() => session.runtime.state === 'completed', '第一轮');
  transcript.write([userRow('继续', { uuid: 'u-old' }), answerRow('第一次的回答')]);
  serve.onPrompt = () => { serve.busy(); setTimeout(() => serve.crash(), 5); };
  await session.send('继续').catch(() => {});
  await until(() => session.runtime.submission.status === 'unknown', '结果不明');
  await wait(120);
  assert.equal(lastTurn(session).status, 'inProgress', '记录里只有上一轮的问答');
  transcript.write([userRow('继续', { uuid: 'u-new' }), answerRow('第二次的回答')]);
  await until(() => session.runtime.state === 'completed', '本轮按自己的记录收尾');
  assert.equal(agentText(session), '第二次的回答');
});

test('R61 审查：本轮中间夹着后台任务通知这类 CLI 自己写的 user 行，照样认出本轮并收尾', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('开始处理'); setTimeout(() => serve.crash(), 10); };
  await session.send('跑一下测试').catch(() => {});
  transcript.write([userRow('跑一下测试'), answerRow('我先在后台跑', 'tool_use'),
    userRow('<task-notification><task-id>b1</task-id><status>completed</status></task-notification>'), answerRow('测试全部通过。')]);
  await until(() => session.runtime.state === 'completed', '收尾');
  assert.match(agentText(session), /测试全部通过。$/);
});

test('R61 审查：上一轮按记录补出的回答，不会被下一轮当成开头截掉', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  serve.onPrompt = () => { serve.busy(); setTimeout(() => serve.crash(), 5); };
  await session.send('改一下').catch(() => {});
  transcript.write([userRow('改一下'), answerRow('好的')]);
  await until(() => session.runtime.state === 'completed', '第一轮按记录收尾');
  assert.equal(agentText(session), '好的');
  await session.send('再改一下').catch(() => {});
  transcript.write([userRow('再改一下'), answerRow('好的，已改好')]);
  await until(() => session.runtime.state === 'completed' && agentText(session) !== '好的', '第二轮按记录收尾');
  assert.equal(agentText(session), '好的，已改好');
});

// S-09（2026-11-28 黄区 F05-3）：执行中 serve 进程退出（不是事件流断开）——以前只提示不重连，之后每句都报「ACP 未连接」。
test('S-09：执行中 serve 进程退出：本轮记结果不明、不自动重发，同时接上新 serve，之后能继续用', async t => {
  const { serve, session } = await setup(t, { liteParity: { quietResume: false } }); // 退路：旧的结果不明流程
  serve.onPrompt = () => { serve.busy(); serve.reply('答到一半'); };
  const turn = session.send('长任务').catch(() => {});
  await until(() => serve.promptCount === 1, '已提交');
  serve.emit('exit', new Error('CodeAgent serve 已退出'));
  await until(() => session.runtime.connection === 'connected' && !session.active, '已重连', 5000);
  await turn;
  assert.equal(serve.promptCount, 1, '不自动重发');
  serve.onPrompt = () => { serve.busy(); serve.reply('接上了'); serve.idle(); };
  assert.equal(session.runtime.submission.status, 'unknown', '上一轮如实标结果不明');
  // 用户核对过（界面上的「已核对」），就能接着发。
  session.reviewUnknownSubmission(session.runtime.submission.id, session.runtime.epoch);
  await session.send('继续').catch(error => assert.fail(error.message));
  await until(() => serve.promptCount === 2, '新一句发出');
});

// 审查 P1-3：「已重新接上」只在真接上之后才说；点了「已核对，继续」旧提示随之收起。
test('P1-3：serve 退出后重连成功才提示「已重新接上」，点「已核对」后这条提示被收起', async t => {
  const { serve, session } = await setup(t, { liteParity: { quietResume: false } }); // 退路：旧的结果不明流程
  const shown = [], cleared = [];
  session.on('action-error', message => shown.push({ message, connected: session.runtime.connection === 'connected' }));
  session.on('action-error-cleared', message => cleared.push(message));
  serve.onPrompt = () => { serve.busy(); serve.reply('答到一半'); };
  const turn = session.send('长任务').catch(() => {});
  await until(() => serve.promptCount === 1, '已提交');
  serve.emit('exit', new Error('CodeAgent serve 已退出'));
  await until(() => session.runtime.connection === 'connected' && !session.active, '已重连', 5000);
  await turn;
  const reconnected = shown.filter(item => /已重新接上/.test(item.message));
  assert.equal(reconnected.length, 1);
  assert.equal(reconnected[0].connected, true, '说「已重新接上」时确实已经连上');
  session.reviewUnknownSubmission(session.runtime.submission.id, session.runtime.epoch);
  assert.ok(cleared.includes(reconnected[0].message), '点「已核对，继续」后提示收起');
});

test('P1-3：serve 退出后重连失败：不说「已重新接上」，改回终端', async t => {
  const { serve, session } = await setup(t);
  const shown = [], fallbacks = [];
  session.on('action-error', message => shown.push(message));
  session.on('serve-fallback', info => fallbacks.push(info));
  serve.onPrompt = () => { serve.busy(); serve.reply('答到一半'); };
  const turn = session.send('长任务').catch(() => {});
  await until(() => serve.promptCount === 1, '已提交');
  session.reconnect = async () => { throw new Error('新 serve 起不来'); };
  serve.emit('exit', new Error('CodeAgent serve 已退出'));
  await until(() => fallbacks.length === 1, '改回终端', 5000);
  await turn;
  assert.ok(!shown.some(message => /已重新接上/.test(message)), JSON.stringify(shown));
});

test('S-09：结果不明且已重新连上：出现「已核对，继续」，点它发 review-submission；执行中不出现', async () => {
  const { createCodexNativeControls } = require('../renderer/codex-native-controls');
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.handlers = {}; this.attrs = {}; this.dataset = {}; }
    setAttribute(k, v) { this.attrs[k] = v; }
    append(...children) { for (const c of children) { c.parent = this; this.children.push(c); } }
    insertBefore(child, next) { child.parent = this; const i = this.children.indexOf(next); this.children.splice(i < 0 ? this.children.length : i, 0, child); }
    addEventListener(type, fn) { this.handlers[type] = fn; }
    querySelectorAll() { return this.children.filter(c => c.tag === 'button'); }
    get childElementCount() { return this.children.length; }
    get lastElementChild() { return this.children.at(-1); }
    remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
  }
  const calls = [];
  const controls = createCodexNativeControls({ sessionId: 'fixture', document: { createElement: tag => new Element(tag) },
    invoke: async (channel, payload) => { calls.push([channel, payload]); return { ok: true }; }, openBackstage: async () => {} });
  const runtime = { connection: 'connected', state: 'idle', epoch: 3, submission: { id: 'sub-1', status: 'unknown', error: 'serve 退出，结果不明' } };
  controls.update({ runtimeBackend: 'acp', codeagentRunMode: 'serve', nativeRuntime: runtime });
  const review = deep(controls.element.children[0]).find(e => e.tag === 'button' && e.textContent === '已核对，继续');
  assert.ok(review, '出现「已核对，继续」');
  await review.handlers.click();
  assert.deepEqual(calls, [['codex:native-action', { sessionId: 'fixture', action: 'review-submission', submissionId: 'sub-1', epoch: 3 }]]);
  controls.update({ runtimeBackend: 'acp', codeagentRunMode: 'serve', nativeRuntime: { ...runtime, state: 'running', epoch: 4 } });
  assert.ok(!deep(controls.element.children[0]).some(e => e.textContent === '已核对，继续'), '执行中不出现');
});

// ── CodeAgent-Lite 体验补齐（2026-12-04）：结果不明误报、沉默提示、排队继续、关闭先中断、工具展示、子任务。用上面的 serve 替身。
const { RESUME_INTERRUPTED } = require('../core/codeagent-serve-session');
function reopen(session, extra = {}) {
  const { clientFactory, ...options } = session.options;
  void clientFactory;
  const next = new CodeAgentServeSession({ ...options, resumeId: undefined, ...extra });
  next.on('action-error', () => {});
  return next;
}

test('Lite 补齐：事件流连着、服务端已转忙碌就不判结果不明；忙碌信号即确认送达', async t => {
  const { serve, session } = await setup(t, { ackTimeoutMs: 40 });
  session.client.pendingTimeoutMs = 100;
  serve.onPrompt = () => { serve.busy(); };
  const ack = await session.send('长时间预填');
  assert.equal(ack.sendStatus, 'ok', '服务端转忙碌即确认送达，不等第一段正文');
  await wait(150);
  assert.notEqual(session.runtime.submission.status, 'unknown', '期限过了但事件流还连着：不判不明');
  assert.ok(session.active);
  serve.reply('终于答完'); serve.idle();
  await until(() => session.runtime.state === 'completed', '照常收尾');
  assert.equal(agentText(session), '终于答完');
});

test('Lite 补齐：期限从最近一次事件算起，有活动就一直不判不明', async t => {
  const { serve, session } = await setup(t);
  session.client.pendingTimeoutMs = 60;
  serve.onPrompt = () => { serve.busy(); };
  await session.send('持续出字');
  for (let i = 0; i < 6; i++) { serve.reply('第' + i + '段'); await wait(25); }
  assert.notEqual(session.runtime.submission.status, 'unknown');
  serve.idle();
  await until(() => session.runtime.state === 'completed', '收尾');
});

for (const variant of ['记录里已答完', '记录里没有终态', '退路关掉']) {
  test(`Lite 补齐：Hub 重启后上次没结束的一轮静默收尾（${variant}）`, async t => {
    const { serve, session } = await setup(t);
    const transcript = transcriptFixture(t, serve, session.options.cwd);
    serve.onPrompt = () => { serve.busy(); serve.reply('答到一半'); };
    await session.send('重启前的任务');
    await until(() => agentText(session) === '答到一半', '出字');
    if (variant === '记录里已答完') transcript.write([userRow('重启前的任务'), answerRow('答到一半，后来答完了。')]);
    session.kill();
    assert.ok(serve.calls.some(c => c.path.endsWith('/abort')) || await until(() => serve.calls.some(c => c.path.endsWith('/abort')), '关闭时中断'), '关闭时先让后台停下本轮');
    const next = reopen(session, variant === '退路关掉' ? { liteParity: { quietResume: false } } : {});
    try { await resumeChecks(next, serve, variant); } finally { next.kill(); }
  });
}
async function resumeChecks(next, serve, variant) {
  {
    await next.start();
    const turn = lastTurn(next);
    if (variant === '退路关掉') {
      assert.equal(next.runtime.submission.status, 'unknown', '退路：保持旧的结果不明');
      return;
    }
    assert.notEqual(next.runtime.submission.status, 'unknown', '不再误报结果不明');
    if (variant === '记录里已答完') {
      assert.equal(turn.status, 'completed');
      assert.match(turn.items.filter(i => i.type === 'agentMessage').map(i => i.text).join('\n'), /后来答完了/, JSON.stringify(turn.items));
    } else {
      assert.equal(turn.status, 'interrupted');
      assert.equal(turn.error, RESUME_INTERRUPTED);
    }
    serve.onPrompt = () => { serve.busy(); serve.reply('重启后照常'); serve.idle(); };
    await next.send('继续');
    await until(() => next.runtime.state === 'completed' && agentText(next) === '重启后照常', '下一条照常发出');
  }
}

test('Lite 补齐：关闭会话的中断可用退路关掉', async t => {
  const { serve, session } = await setup(t, { liteParity: { abortOnClose: false } });
  serve.onPrompt = () => { serve.busy(); };
  await session.send('跑着');
  session.kill();
  await wait(30);
  assert.ok(!serve.calls.some(c => c.path.endsWith('/abort')));
});

test('Lite 补齐：「已核对，继续」一并发出被暂停的排队消息', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); };
  await session.send('第一轮');
  const queued = await session.send('排队的第二句');
  assert.equal(queued.sendStatus, 'queued');
  // 模拟后台服务退出后重新接上：这一轮结果不明、排队消息被暂停（core/codeagent-serve-session.js recover）。
  clearTimeout(session.active.timer); session.client.pending = null; session.active = null;
  session.apply({ type: 'submission', submission: { ...session.runtime.submission, status: 'unknown', error: '结果不明' } });
  session.promptQueue.hold('结果不明，暂停');
  assert.equal(session.runtime.queued[0].status, 'held');
  serve.onPrompt = () => { serve.busy(); serve.reply('第二句的回答'); serve.idle(); };
  const result = session.reviewUnknownSubmission(session.runtime.submission.id, session.runtime.epoch);
  assert.equal(result.resumedQueued, 1);
  await until(() => serve.promptCount === 2 && session.runtime.state === 'completed', '排队消息自动发出');
  assert.equal(agentText(session), '第二句的回答');
});

test('Lite 补齐：无可见内容显示正在工作，没有工具在跑又无事件才提示可能卡住，答完收起', async t => {
  const { serve, session } = await setup(t, { liteWorkingMs: 40, liteStuckMs: 150, liteWatchTickMs: 10 });
  serve.onPrompt = () => { serve.busy(); };
  await session.send('想一想');
  await until(() => session.runtime.liteWatch?.phase === 'working' && session.runtime.liteWatch, '正在工作');
  const stuck = await until(() => session.runtime.liteWatch?.phase === 'stuck' && session.runtime.liteWatch, '可能卡住');
  assert.ok(stuck.since > 0);
  serve.reply('想好了');
  await until(() => !session.runtime.liteWatch, '有新内容就收起');
  serve.idle();
  await until(() => session.runtime.state === 'completed', '收尾');
  await wait(30);
  assert.equal(session.runtime.liteWatch ?? null, null);
});

test('Lite 补齐（12-07）：工具在跑且没超出它自己的时限时写「正在等 X」，不报可能卡住；超出时限仍没动静才报', async t => {
  const { serve, session } = await setup(t, { liteWorkingMs: 40, liteStuckMs: 150, liteWatchTickMs: 10, liteToolGraceMs: 200 });
  serve.onPrompt = () => { serve.busy(); serve.send('message.part.updated', { part: { id: 'prt_t', messageID: 'msg_1', type: 'tool', tool: 'TaskOutput', callID: 'c-1', state: { status: 'running', input: { task_id: 'b1', block: true, timeout: 1000 } } } }); };
  await session.send('等后台任务');
  const waiting = await until(() => session.runtime.liteWatch?.phase === 'tool' && session.runtime.liteWatch, '正在等工具');
  assert.equal(waiting.tool, 'TaskOutput');
  await wait(400);
  assert.equal(session.runtime.liteWatch?.phase, 'tool', '工具时限（1 秒 + 余量）内不报可能卡住');
  const stuck = await until(() => session.runtime.liteWatch?.phase === 'stuck' && session.runtime.liteWatch, '超出时限才报可能卡住', 5000);
  assert.equal(stuck.tool, 'TaskOutput');
  serve.send('message.part.updated', { part: { id: 'prt_t', messageID: 'msg_1', type: 'tool', tool: 'TaskOutput', callID: 'c-1', state: { status: 'completed', input: { task_id: 'b1' }, output: 'done' } } });
  serve.reply('任务结束');
  await until(() => !session.runtime.liteWatch, '有新内容就收起');
  serve.idle();
  await until(() => session.runtime.state === 'completed', '收尾');
});

test('Lite 补齐：沉默提示可用退路关掉', async t => {
  const { serve, session } = await setup(t, { liteParity: { silenceHint: false }, liteWorkingMs: 20, liteWatchTickMs: 5 });
  serve.onPrompt = () => { serve.busy(); };
  await session.send('静默');
  await wait(80);
  assert.equal(session.runtime.liteWatch ?? null, null);
});

test('Lite 补齐：工具按类型归一——diff、改动文件标签、待办清单；两种字段写法都认，缺字段不编', async t => {
  const { serve, session } = await setup(t);
  const tool = (callID, name, input) => serve.send('message.part.updated', { part: { id: 'prt_' + callID, messageID: 'msg_1', type: 'tool', tool: name, callID, state: { status: 'completed', input, output: 'ok' } } });
  serve.onPrompt = () => {
    serve.busy();
    tool('e1', 'Edit', { file_path: 'C:\\w\\a.js', old_string: 'const a = 1;', new_string: 'const a = 2;' });
    tool('e2', 'edit', { filePath: 'C:\\w\\b.js', oldString: 'x', newString: 'y\nz' });
    tool('e3', 'Edit', { file_path: 'C:\\w\\c.js' });
    tool('t1', 'TodoWrite', { todos: [{ content: '读代码', status: 'completed' }, { content: '改代码', status: 'in_progress', activeForm: '正在改代码' }] });
    tool('b1', 'Bash', { command: 'echo hi' });
    serve.reply('完成'); serve.idle();
  };
  await session.send('改文件');
  await until(() => session.runtime.state === 'completed', '收尾');
  const card = session.readTranscript({ toolPreviews: true }).find(c => c.role === 'assistant');
  const byId = Object.fromEntries(card.toolCalls.map(c => [String(c.input.id).split(':tool:')[1], c]));
  assert.equal(byId.e1.name, 'Edit');
  assert.deepEqual([byId.e1.editDiff.added, byId.e1.editDiff.removed, byId.e1.editDiff.file_path], [1, 1, 'C:\\w\\a.js']);
  assert.equal(byId.e2.name, 'Edit');
  assert.deepEqual([byId.e2.editDiff.added, byId.e2.editDiff.removed], [2, 1]);
  assert.equal(byId.e3.editDiff, undefined, '缺改动正文：不画空 diff');
  assert.equal(byId.t1.name, 'TodoWrite');
  assert.equal(byId.t1.input.todos.length, 2);
  assert.equal(byId.b1.name, 'Bash');
  assert.equal(byId.b1.input.command, 'echo hi');
  assert.ok(!('old_string' in byId.e1.input), '卡片只拿有上限的 diff，不传改动原文');
  const full = session.readTranscript({}).find(c => c.role === 'assistant');
  assert.equal(full.toolCalls.find(c => c.name === 'Edit').editDiff.added, 1);
});

test('Lite 补齐：工具展示可用退路关掉', async t => {
  const { serve, session } = await setup(t, { liteParity: { toolDisplay: false } });
  serve.onPrompt = () => { serve.busy(); serve.send('message.part.updated', { part: { id: 'p', messageID: 'msg_1', type: 'tool', tool: 'Edit', callID: 'e1', state: { status: 'completed', input: { file_path: 'a', old_string: 'a', new_string: 'b' }, output: '' } } }); serve.reply('完'); serve.idle(); };
  await session.send('改');
  await until(() => session.runtime.state === 'completed', '收尾');
  const card = session.readTranscript({ toolPreviews: true }).find(c => c.role === 'assistant');
  assert.match(card.toolCalls[0].name, /^Edit · /);
});

test('Lite 补齐：子任务事件归到父卡片进度，不混进主对话正文', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => {
    serve.busy();
    serve.send('session.created', { sessionID: undefined, info: { id: 'ses_child1', parentID: SID, title: '查资料子任务' } });
    serve.send('session.status', { sessionID: 'ses_child1', status: { type: 'busy' } });
    serve.send('message.part.updated', { sessionID: 'ses_child1', part: { id: 'cp', sessionID: 'ses_child1', messageID: 'cm1', type: 'tool', tool: 'Grep', callID: 'cg', state: { status: 'running', input: { pattern: 'TODO' } } } });
    serve.send('message.part.delta', { sessionID: 'ses_child1', messageID: 'cm1', partID: 'x_0', field: 'text', delta: '子任务的正文' });
  };
  await session.send('派子任务');
  const view = await until(() => session.runtime.liteSubtasks?.running === 1 && session.runtime.liteSubtasks, '子任务进行中');
  assert.equal(view.items[0].title, '查资料子任务');
  serve.send('session.idle', { sessionID: 'ses_child1' });
  await until(() => session.runtime.liteSubtasks?.running === 0, '子任务结束');
  serve.reply('主回答'); serve.idle();
  await until(() => session.runtime.state === 'completed', '收尾');
  assert.equal(agentText(session), '主回答', '子任务正文不进主对话');
});

test('Lite 补齐：执行中 serve 进程退出：本轮按中断收尾、不报结果不明、不自动重发，接上后直接能发', async t => {
  const { serve, session } = await setup(t);
  const shown = [];
  session.on('action-error', message => shown.push(message));
  serve.onPrompt = () => { serve.busy(); serve.reply('答到一半'); };
  const turn = session.send('长任务').catch(() => {});
  await until(() => serve.promptCount === 1, '已提交');
  serve.emit('exit', new Error('CodeAgent serve 已退出'));
  await until(() => session.runtime.connection === 'connected' && !session.active, '已重连', 5000);
  await turn;
  assert.notEqual(session.runtime.submission.status, 'unknown');
  assert.equal(lastTurn(session).status, 'interrupted');
  assert.ok(shown.some(message => /中途退出/.test(message)));
  serve.onPrompt = () => { serve.busy(); serve.reply('接上了'); serve.idle(); };
  await session.send('继续').catch(error => assert.fail(error.message));
  await until(() => serve.promptCount === 2 && session.runtime.state === 'completed', '新一句发出');
  assert.equal(serve.promptCount, 2, '没有自动重发上一轮');
});

test('Lite 返工 r1：serve 还活着时手动重连，不把可能仍在跑的一轮收尾成已结束', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('还在跑'); };
  await session.send('长任务');
  await until(() => agentText(session) === '还在跑', '出字');
  // 模拟断线后落成「不明」、用户点「重连」（serve 进程仍在）。
  clearTimeout(session.active.timer);
  session.active.reject?.(new Error('x'));
  session.active = null;
  session.apply({ type: 'submission', submission: { ...session.runtime.submission, status: 'unknown', error: '结果不明' } });
  await session.reconnect();
  assert.equal(lastTurn(session).status, 'inProgress', '没有被判成「Hub 关闭时已结束」');
  assert.equal(session.runtime.submission.status, 'unknown', '仍要求核对，不放行并发发送');
});

test('Lite 返工 r1：serve 假死一个事件都不发，首包等待最多 2 倍期限后照旧判不明', async t => {
  const { serve, session } = await setup(t, { ackTimeoutMs: 40 });
  session.client.pendingTimeoutMs = 60_000;
  serve.onPrompt = () => {};
  session.send('假死').catch(() => {});
  await wait(50);
  assert.notEqual(session.runtime.submission.status, 'unknown', '第一个期限内顺延');
  await until(() => session.runtime.submission.status === 'unknown', '2 倍期限后判不明', 2000);
});

test('Lite 返工 r1：事件流连着但连续两个期限无事件，30 分钟期限不再无限顺延', async t => {
  const { serve, session } = await setup(t);
  session.client.pendingTimeoutMs = 40;
  serve.onPrompt = () => { serve.busy(); };
  await session.send('假死二');
  await until(() => session.runtime.submission.status === 'unknown', '判不明', 2000);
  assert.ok(session.active, '轮次保留，迟到终态仍归原轮');
});

test('Lite 返工 P2：主轮结束时没收到结束信号的子任务一并收起', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => {
    serve.busy();
    serve.send('session.created', { sessionID: undefined, info: { id: 'ses_child9', parentID: SID, title: '挂着的子任务' } });
    serve.send('message.part.updated', { sessionID: 'ses_child9', part: { id: 'cp', sessionID: 'ses_child9', messageID: 'cm', type: 'tool', tool: 'Grep', callID: 'cg', state: { status: 'running', input: {} } } });
  };
  await session.send('派子任务');
  await until(() => session.runtime.liteSubtasks?.running === 1, '子任务进行中');
  serve.reply('主回答'); serve.idle();
  await until(() => session.runtime.state === 'completed', '收尾');
  await until(() => session.runtime.liteSubtasks?.running === 0, '子任务随主轮收起');
});

test('Lite 返工 P2：撤回读取排队消息时附件一并交回（本地图片路径、内嵌图片落成临时文件）', () => {
  const handlers = {};
  require('../main/ipc/acp-handlers').registerAcpIpc({ handle: (name, fn) => { handlers[name] = fn; } }, { sessionManager: { getNativeSession: () => ({
    runtime: { epoch: 1 }, promptQueue: { records: [{ id: 'q1', text: '看图', attachments: [{ type: 'localImage', path: 'C:/a.png' },
      { type: 'image', url: 'data:image/png;base64,' + Buffer.from('png').toString('base64') }] }] } }) } });
  const result = handlers['acp:queue']({}, { sessionId: 's', id: 'q1', action: 'read', epoch: 1, withAttachments: true });
  assert.equal(result.text, '看图');
  assert.equal(result.attachmentPaths[0], 'C:/a.png');
  assert.ok(fs.existsSync(result.attachmentPaths[1]));
  assert.equal(fs.readFileSync(result.attachmentPaths[1], 'utf8'), 'png');
  fs.rmSync(result.attachmentPaths[1], { force: true });
});

// 2026-12-04 P0：Lite 在途回合在所有收会话的路径里都算忙；休眠 / 改回终端不替用户发关闭前中断。
test('Lite 在途：发出到收尾之间 turnInFlight 为真，答完为假；serve 已退出时为假', async t => {
  const { serve, session } = await setup(t);
  assert.equal(session.turnInFlight(), false, '空闲');
  serve.onPrompt = () => { serve.busy(); };
  await session.send('长任务');
  assert.equal(session.turnInFlight(), true, '在跑');
  serve.running = false;
  assert.equal(session.turnInFlight(), false, 'serve 已退出：这一轮不可能再跑');
  serve.running = true;
  assert.equal(session.turnInFlight(), true);
  serve.idle();
  await until(() => session.runtime.state === 'completed', '收尾');
  assert.equal(session.turnInFlight(), false, '答完');
});

test('Lite 休眠 / 改回终端（closeReason=suspend）不发关闭前中断；用户关闭照常中断', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); };
  await session.send('跑着');
  const refs = serve.refs;
  session.closeReason = 'suspend';
  session.kill();
  await wait(30);
  assert.ok(!serve.calls.some(c => c.path.endsWith('/abort')), '休眠不中断共享 serve 里的这一轮');
  assert.equal(serve.refs, refs - 1, '引用照常释放一次');
});

test('审查 P1-2：结果不明时 turnStuck 为真（用户可收）；连接已断时 turnInFlight 为假（不锁死）', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); };
  await session.send('长任务');
  assert.equal(session.turnStuck(), false, '健康在跑');
  session.client.markUnknown();
  assert.equal(session.turnInFlight(), true, '结果不明：自动路径仍算忙');
  assert.equal(session.turnStuck(), true);
  session.client.closed = true;
  assert.equal(session.turnInFlight(), false, '连接已断：收不到终态，不锁死');
  session.client.closed = false;
});

// ── S29（2026-12-04）：上一条结果不明不再挡住新消息。只防那条旧消息被重发；新消息照常发（旧轮还在跑就排在它后面）；
// 「结果不明，请核对」的标记与「已核对」按钮仍指向那条旧消息（runtime.submission.priorUnknown）。
const promptTexts = serve => serve.calls.filter(c => c.path.endsWith('/prompt_async')).map(c => JSON.stringify(c.body));
test('S29：结果不明且已重连：不先核对也能发新消息；旧消息不重发，标记与核对入口留在旧消息上', async t => {
  const { serve, session } = await setup(t, { liteParity: { quietResume: false } });
  serve.onPrompt = () => { serve.busy(); serve.reply('答到一半'); };
  const turn = session.send('长任务').catch(() => {});
  await until(() => serve.promptCount === 1, '已提交');
  serve.emit('exit', new Error('CodeAgent serve 已退出'));
  await until(() => session.runtime.connection === 'connected' && !session.active, '已重连', 5000);
  await turn;
  const old = session.runtime.submission;
  assert.equal(old.status, 'unknown');
  // 旧消息按原提交 ID 再来：不重发
  await assert.rejects(session.send('长任务', { clientSubmissionId: old.id }), error => error.notSent === true && /不会自动重发/.test(error.message));
  serve.onPrompt = () => { serve.busy(); serve.reply('接上了'); serve.idle(); };
  const sent = await session.send('继续');
  assert.equal(sent.sendStatus, 'ok', '新消息照常发出');
  await until(() => session.runtime.state === 'completed', '新一轮答完');
  assert.equal(serve.promptCount, 2);
  const texts = promptTexts(serve);
  assert.equal(texts.filter(body => body.includes('长任务')).length, 1, '旧消息只发过一次');
  assert.ok(texts[1].includes('继续'));
  assert.equal(session.runtime.submission.priorUnknown?.[0]?.id, old.id, '结果不明的标记仍挂在旧消息上');
  assert.equal(session.runtime.submission.priorUnknown[0].status, 'unknown');
  // 「已核对」只收起旧消息的标记
  const reviewed = session.reviewUnknownSubmission(old.id, session.runtime.epoch);
  assert.equal(reviewed.resent, false);
  assert.equal(session.runtime.submission.priorUnknown, undefined);
  assert.notEqual(session.runtime.submission.status, 'unknown');
});

test('S29：结果不明但旧轮可能还在跑：新消息不报错，排在它后面；旧轮收尾后自动发出', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); };
  await session.send('第一轮');
  // serve 报这一轮结果不明（事件流还在）：本轮仍 active
  session.client.emit('turn-unknown', '结果不明：等不到终态');
  await until(() => session.runtime.submission.status === 'unknown', '结果不明');
  assert.ok(session.active);
  const queued = await session.send('第二句');
  assert.equal(queued.sendStatus, 'queued', '排队，不拦');
  assert.equal(serve.promptCount, 1, '旧轮没结束前不并发发出');
  serve.onPrompt = () => { serve.busy(); serve.reply('第二句的回答'); serve.idle(); };
  serve.reply('第一轮的回答'); serve.idle();
  await until(() => serve.promptCount === 2 && session.runtime.state === 'completed', '旧轮收尾后排队消息发出');
  assert.equal(promptTexts(serve).filter(body => body.includes('第一轮')).length, 1, '旧消息不重发');
});

test('S29 界面：旧消息结果不明、新一轮在跑：标记与「已核对」仍在，点它核对的是旧消息', async () => {
  const { createCodexNativeControls } = require('../renderer/codex-native-controls');
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.handlers = {}; this.attrs = {}; this.dataset = {}; }
    setAttribute(k, v) { this.attrs[k] = v; }
    append(...children) { for (const c of children) { c.parent = this; this.children.push(c); } }
    insertBefore(child, next) { child.parent = this; const i = this.children.indexOf(next); this.children.splice(i < 0 ? this.children.length : i, 0, child); }
    addEventListener(type, fn) { this.handlers[type] = fn; }
    querySelectorAll() { return this.children.filter(c => c.tag === 'button'); }
    get childElementCount() { return this.children.length; }
    get lastElementChild() { return this.children.at(-1); }
    remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
  }
  const calls = [];
  const controls = createCodexNativeControls({ sessionId: 'fixture', document: { createElement: tag => new Element(tag) },
    invoke: async (channel, payload) => { calls.push([channel, payload]); return { ok: true }; }, openBackstage: async () => {} });
  const runtime = { connection: 'connected', state: 'running', epoch: 3,
    submission: { id: 'sub-2', status: 'accepted', priorUnknown: { id: 'sub-1', status: 'unknown', error: 'serve 退出，结果不明' } } };
  controls.update({ runtimeBackend: 'acp', codeagentRunMode: 'serve', nativeRuntime: runtime });
  const row = controls.element.children[0];
  assert.ok(deep(row).some(e => e.textContent === 'serve 退出，结果不明'), '旧消息的结果不明说明还在');
  const review = deep(row).find(e => e.tag === 'button' && e.textContent === '已核对，继续');
  assert.ok(review, '新一轮执行中也能核对旧消息');
  await review.handlers.click();
  assert.deepEqual(calls, [['codex:native-action', { sessionId: 'fixture', action: 'review-submission', submissionId: 'sub-1', epoch: 3 }]]);
  controls.update({ runtimeBackend: 'acp', codeagentRunMode: 'serve', nativeRuntime: { ...runtime, submission: { id: 'sub-2', status: 'accepted' } } });
  assert.ok(!controls.element.children.some(r => deep(r).some(e => e.textContent === '已核对，继续')), '核对后收起');
});

// ── S29 返工（审查 P1-1）：priorUnknown 改成列表；守卫比对列表里所有 ID；核对按 ID 只移除那一条。
async function makeUnknown(serve, session, text) {
  serve.onPrompt = () => { serve.busy(); serve.reply('答到一半'); };
  const before = serve.promptCount;
  const turn = session.send(text).catch(() => {});
  await until(() => serve.promptCount === before + 1, '已提交');
  serve.emit('exit', new Error('CodeAgent serve 已退出'));
  await until(() => session.runtime.connection === 'connected' && !session.active, '已重连', 5000);
  await turn;
  assert.equal(session.runtime.submission.status, 'unknown');
  return session.runtime.submission.id;
}
test('S29 返工：两条连续结果不明都保留；带任一旧 ID 重试都被拦；可分别核对', async t => {
  const { serve, session } = await setup(t, { liteParity: { quietResume: false } });
  const first = await makeUnknown(serve, session, '第一条');
  const second = await makeUnknown(serve, session, '第二条');
  assert.deepEqual(session.runtime.submission.priorUnknown.map(item => item.id), [first], '第一条挪进 priorUnknown，第二条是当前');
  serve.onPrompt = () => { serve.busy(); serve.reply('好'); serve.idle(); };
  await session.send('第三条');
  await until(() => session.runtime.state === 'completed', '第三条答完');
  assert.deepEqual(session.runtime.submission.priorUnknown.map(item => item.id), [first, second], '两条结果不明都留着核对入口');
  assert.ok(session.runtime.submission.priorUnknown.every(item => item.priorUnknown === undefined), '列表里每条不再嵌套');
  // 新消息发出后，带着旧 ID 重试：两条都拦，不重发
  for (const id of [first, second]) {
    await assert.rejects(session.send('重试', { clientSubmissionId: id }), error => error.notSent === true && /不会自动重发/.test(error.message));
  }
  assert.equal(promptTexts(serve).filter(body => body.includes('重试')).length, 0, '旧消息没有被重发');
  // 核对第一条：只移除它，第二条的标记还在
  session.reviewUnknownSubmission(first, session.runtime.epoch);
  assert.deepEqual(session.runtime.submission.priorUnknown.map(item => item.id), [second]);
  await assert.rejects(session.send('重试', { clientSubmissionId: second }), /不会自动重发/, '核对一条后，另一条仍防重发');
  session.reviewUnknownSubmission(second, session.runtime.epoch);
  assert.equal(session.runtime.submission.priorUnknown, undefined);
});

test('S29 返工 界面：两条结果不明各有一个标记与「已核对」，按各自 ID 核对；旧版单个对象也能显示', async () => {
  const { createCodexNativeControls } = require('../renderer/codex-native-controls');
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.handlers = {}; this.attrs = {}; this.dataset = {}; }
    setAttribute(k, v) { this.attrs[k] = v; }
    append(...children) { for (const c of children) { c.parent = this; this.children.push(c); } }
    insertBefore(child, next) { child.parent = this; const i = this.children.indexOf(next); this.children.splice(i < 0 ? this.children.length : i, 0, child); }
    addEventListener(type, fn) { this.handlers[type] = fn; }
    querySelectorAll() { return this.children.filter(c => c.tag === 'button'); }
    get childElementCount() { return this.children.length; }
    get lastElementChild() { return this.children.at(-1); }
    remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
  }
  const calls = [];
  const controls = createCodexNativeControls({ sessionId: 'fixture', document: { createElement: tag => new Element(tag) },
    invoke: async (channel, payload) => { calls.push([channel, payload]); return { ok: true }; }, openBackstage: async () => {} });
  const runtime = { connection: 'connected', state: 'running', epoch: 3,
    submission: { id: 'sub-3', status: 'accepted', priorUnknown: [{ id: 'sub-1', status: 'unknown', error: '第一条结果不明' }, { id: 'sub-2', status: 'unknown', error: '第二条结果不明' }] } };
  controls.update({ runtimeBackend: 'acp', codeagentRunMode: 'serve', nativeRuntime: runtime });
  const rows = controls.element.children.filter(r => deep(r).some(e => e.textContent === '已核对，继续'));
  assert.equal(rows.length, 2, '每条结果不明各一行');
  for (const row of rows) await deep(row).find(e => e.tag === 'button' && e.textContent === '已核对，继续').handlers.click();
  assert.deepEqual(calls.map(c => c[1].submissionId), ['sub-1', 'sub-2']);
  controls.update({ runtimeBackend: 'acp', codeagentRunMode: 'serve', nativeRuntime: { ...runtime, submission: { id: 'sub-3', status: 'accepted', priorUnknown: { id: 'sub-1', status: 'unknown', error: '旧版单条' } } } });
  assert.ok(controls.element.children.some(r => deep(r).some(e => e.textContent === '旧版单条')), '旧版存的单个对象照样显示');
});

test('S29 r3 P1-2：两条结果不明时核对第一条不放行暂停队列，最后一条核对完才发出；界面「继续发送（N 条）」只在剩一条时出现', async t => {
  const { serve, session } = await setup(t, { liteParity: { quietResume: false } });
  const first = await makeUnknown(serve, session, '第一条');
  serve.onPrompt = () => { serve.busy(); };
  await session.send('第二条');
  const queued = await session.send('排队的第三句');
  assert.equal(queued.sendStatus, 'queued');
  clearTimeout(session.active.timer); session.client.pending = null; session.active = null;
  session.apply({ type: 'submission', submission: { ...session.runtime.submission, status: 'unknown', error: '结果不明' } });
  session.promptQueue.hold('结果不明，暂停');
  const second = session.runtime.submission.id;
  assert.deepEqual(session.runtime.submission.priorUnknown.map(item => item.id), [first]);
  serve.onPrompt = () => { serve.busy(); serve.reply('第三句的回答'); serve.idle(); };
  const before = serve.promptCount;
  const r1 = session.reviewUnknownSubmission(first, session.runtime.epoch);
  assert.equal(r1.resumedQueued, undefined, '还有一条没核对：不放行');
  await wait(50);
  assert.equal(serve.promptCount, before, '暂停的消息没有提前发出');
  assert.equal(session.runtime.queued[0].status, 'held');
  const r2 = session.reviewUnknownSubmission(second, session.runtime.epoch);
  assert.equal(r2.resumedQueued, 1, '最后一条核对完才一并发出');
  await until(() => serve.promptCount === before + 1 && session.runtime.state === 'completed', '排队消息发出');

  const { createCodexNativeControls } = require('../renderer/codex-native-controls');
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.handlers = {}; this.attrs = {}; this.dataset = {}; }
    setAttribute(k, v) { this.attrs[k] = v; }
    append(...children) { for (const c of children) { c.parent = this; this.children.push(c); } }
    insertBefore(child, next) { child.parent = this; const i = this.children.indexOf(next); this.children.splice(i < 0 ? this.children.length : i, 0, child); }
    addEventListener(type, fn) { this.handlers[type] = fn; }
    querySelectorAll() { return this.children.filter(c => c.tag === 'button'); }
    get childElementCount() { return this.children.length; }
    get lastElementChild() { return this.children.at(-1); }
    remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
  }
  const controls = createCodexNativeControls({ sessionId: 'fixture', document: { createElement: tag => new Element(tag) }, invoke: async () => ({ ok: true }), openBackstage: async () => {} });
  const texts = () => controls.element.children.flatMap(r => deep(r).filter(e => e.tag === 'button').map(e => e.textContent));
  const held = [{ status: 'held', text: 'x' }];
  const two = { connection: 'connected', state: 'idle', epoch: 1, queued: held,
    submission: { id: 'b', status: 'unknown', error: '二', priorUnknown: [{ id: 'a', status: 'unknown', error: '一' }] } };
  controls.update({ runtimeBackend: 'acp', codeagentRunMode: 'serve', nativeRuntime: two });
  assert.ok(!texts().some(t => /继续（\d+ 条）/.test(t)), '两条都没核对：不出「继续（N 条）」');
  controls.update({ runtimeBackend: 'acp', codeagentRunMode: 'serve', nativeRuntime: { ...two, submission: { id: 'b', status: 'unknown', error: '二' } } });
  assert.ok(texts().includes('已核对，继续（1 条）'), '只剩一条时才出');
});

// ── S14 撤回（2026-12-04 审查）：CodeAgent 的 /clear、/new 换会话后后台终端、子任务与 Hub 归属锁跟不上，本批不放行，照旧拦下并说明原因。
test('S14 撤回：CodeAgent /clear、/new 不执行、不换会话，给出说明', async t => {
  const { session } = await setup(t);
  const before = session.threadId;
  for (const cmd of ['/clear', '/new']) await assert.rejects(session.send(cmd), /会话菜单/);
  assert.equal(session.threadId, before);
});

// 卡片统计行的数据来源：assistant 的 message.updated 带 tokens{input,output,reasoning,cache{read,write}}（真机探测确认）。
test('统计行用量：回答的 tokens 按消息取最新、跨消息合计，写进本轮记录并带到卡片（含缓存与思考 token）', async t => {
  const { serve, session } = await setup(t);
  const tokens = (input, output, reasoning, read, write) => ({ input, output, reasoning, cache: { read, write } });
  serve.onPrompt = () => {
    serve.busy();
    serve.send('message.updated', { info: { id: 'msg_a1', role: 'assistant', tokens: tokens(100, 10, 5, 0, 0) } });
    serve.send('message.updated', { info: { id: 'msg_a1', role: 'assistant', tokens: tokens(200, 40, 20, 3000, 500) } });
    serve.send('message.updated', { info: { id: 'msg_a2', role: 'assistant', tokens: tokens(300, 60, 0, 6000, 0) } });
    serve.reply('好了', 'msg_a2');
    serve.idle();
  };
  await session.send('算一下');
  await until(() => session.runtime.state === 'completed', '本轮完成');
  assert.deepEqual(lastTurn(session).hubUsage, { input_tokens: 500, output_tokens: 120, cache_read_input_tokens: 9000,
    cache_creation_input_tokens: 500, reasoning_output_tokens: 20, context_tokens: null });
  const card = session.readTranscript().find(c => c.role === 'assistant');
  assert.equal(card.usage.cache_read_input_tokens, 9000);
  assert.equal(card.usage.context_tokens, null, '跨调用合计的输入不能当上下文占用');
  assert.equal(card.turnSpeed?.includesReasoning, true, '速度按输出加思考 token 算，并标明含推理');
});

test('统计行用量：serve 没报 tokens 或全为 0 时，本轮不记用量（卡片不显示 0）', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => {
    serve.busy();
    serve.send('message.updated', { info: { id: 'msg_z1', role: 'assistant', tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } });
    serve.send('message.updated', { info: { id: 'msg_z2', role: 'assistant' } });
    serve.reply('好', 'msg_z2');
    serve.idle();
  };
  await session.send('不报用量');
  await until(() => session.runtime.state === 'completed', '本轮完成');
  assert.equal(lastTurn(session).hubUsage, undefined);
  assert.equal(session.readTranscript().find(c => c.role === 'assistant').usage, undefined);
});

// ---- 2026-12-07 黄区实证：后台终端拆实例 → 卡片事件流断 → 30 秒后误报「结果未知」、续跑轮永远「进行中」 ----
const endMark = () => ({ type: 'system', subtype: 'stop_hook_summary' });
const toolUseRow = (id, name, input = {}) => ({ type: 'assistant', uuid: 'a-' + id, message: { id: 'm-' + id, role: 'assistant', content: [{ type: 'tool_use', id, name, input }], stop_reason: 'tool_use' } });

const toolResultRow = id => ({ type: 'user', uuid: 'u-r-' + id, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
const interruptRow = () => ({ type: 'user', uuid: 'u-int-' + Math.random().toString(36).slice(2, 6), isMeta: true, message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } });

test('12-07：断线后会话记录还在长：过了断线计时也不判「结果不明」，之后按记录收尾', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  session.client.recoveryResultMs = 200;
  serve.onPrompt = () => { serve.busy(); serve.reply('先看看'); transcript.write([userRow('长任务A')]); setTimeout(() => serve.crash(), 10); };
  await session.send('长任务A').catch(() => {});
  await until(() => session.runtime.liteLink, '自动接上');
  // 断线之后这一轮还在往会话记录里写（每 50 毫秒一组，工具都已有结果，比断线计时 200 毫秒密）
  for (let i = 0; i < 8; i++) { transcript.write([toolUseRow('g' + i, 'Read', { file_path: 'a' + i }), toolResultRow('g' + i)]); await wait(50); }
  assert.notEqual(session.runtime.submission.status, 'unknown', '断线后会话记录还在长：这一轮还在跑，不误报结果未知');
  assert.equal(lastTurn(session).status, 'inProgress');
  transcript.write([answerRow('先看看，做完了。'), endMark()]);
  await until(() => session.runtime.state === 'completed', '按会话记录收尾');
  assert.equal(agentText(session), '先看看，做完了。');
  assert.equal(session.runtime.liteLink ?? null, null, '答完收起「已自动接上」');
});

// 审查 r1（2026-12-07）：只凭断线前写下的旧记录不撤计时；中断行是这一轮的终点；接管的一轮不认上一轮的同文提问；终端起不来时关掉转发口。
test('r1 审查：断线后会话记录没再长、也没有在跑的工具：断线计时照旧，到点判「结果不明」', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('开个头'); transcript.write([userRow('只有提问')]); setTimeout(() => serve.crash(), 10); };
  await session.send('只有提问').catch(() => {});
  await until(() => session.runtime.submission.status === 'unknown', '没有新证据：照旧判结果不明', 3000);
  assert.equal(lastTurn(session).status, 'inProgress', '结果不明不等于结束');
});

test('r1 审查：断线前开始的工具还在自己的时限内（阻塞等后台任务）：会话记录不长也不判结果不明；过了时限照旧判', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  session.client.recoveryResultMs = 300; // 记录核对 20 毫秒一次：计时窗口里能核对十几次，机器忙时也不抢跑
  serve.onPrompt = () => { serve.busy(); transcript.write([userRow('等后台任务'), toolUseRow('tw', 'TaskOutput', { task_id: 'b1', block: true, timeout: 600000 })]); setTimeout(() => serve.crash(), 10); };
  await session.send('等后台任务').catch(() => {});
  await until(() => session.runtime.liteLink, '自动接上');
  await wait(400);
  assert.notEqual(session.runtime.submission.status, 'unknown', '工具还在它的时限内：不误报结果未知');
  transcript.write([toolResultRow('tw'), answerRow('后台任务做完了。'), endMark()]);
  await until(() => session.runtime.state === 'completed', '按会话记录收尾');

  const old = new Date(Date.now() - 12 * 60_000).toISOString();
  serve.onPrompt = () => { serve.busy(); transcript.write([userRow('过时的工具'), toolUseRow('to', 'Bash', { command: 'scan' })].map((row, i) => (i ? { ...row, timestamp: old } : row))); setTimeout(() => serve.crash(), 10); };
  await session.send('过时的工具').catch(() => {});
  await until(() => session.runtime.submission.status === 'unknown', '工具早过了默认 10 分钟加 1 分钟宽限：照旧判结果不明', 3000);
});

test('r1 审查：断线后会话记录里本轮被中断（收不到 serve 的空闲）：按「已中断」收尾，下一句照常能发', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('开始扫'); setTimeout(() => serve.crash(), 10); };
  await session.send('会被终端停下').catch(() => {});
  await until(() => session.runtime.liteLink, '自动接上');
  transcript.write([userRow('会被终端停下'), toolUseRow('ti', 'Bash', { command: 'ping -n 100 127.0.0.1' }), toolResultRow('ti'), interruptRow()]);
  await until(() => lastTurn(session).status !== 'inProgress', '按会话记录收尾');
  assert.equal(lastTurn(session).status, 'interrupted');
  assert.notEqual(session.runtime.submission.status, 'unknown');
  serve.onPrompt = () => { serve.busy(); serve.reply('下一句照常'); serve.idle(); };
  await session.send('下一句');
  await until(() => agentText(session) === '下一句照常' && session.runtime.state === 'completed', '下一句照常');
});

test('r1 审查：会话记录判定：本轮开始后出现中断行就是终点；中断之后的续跑不算进这一轮', () => {
  const at = Date.now();
  const iso = ms => new Date(ms).toISOString();
  const rows = [
    { type: 'user', timestamp: iso(at), message: { content: '扫一下' } },
    { type: 'assistant', uuid: 'x1', timestamp: iso(at + 10), message: { id: 'm1', content: [{ type: 'tool_use', id: 'k1', name: 'Bash', input: {} }], stop_reason: 'tool_use' } },
    { type: 'user', uuid: 'i1', isMeta: true, timestamp: iso(at + 20), message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
    { type: 'user', timestamp: iso(at + 30), message: { content: '<task-notification><task-id>b9</task-id></task-notification>' } },
    { type: 'assistant', uuid: 'x2', timestamp: iso(at + 40), message: { id: 'm2', content: [{ type: 'text', text: '续跑的回答' }], stop_reason: 'end_turn' } },
  ].map(row => JSON.stringify(row));
  assert.deepEqual(transcriptTurnOutcome(rows, { startedAt: at, promptText: '扫一下' }), { status: 'interrupted', id: 'i1' });
  // 答完之后用户又按了一下停止：先答完的为准
  const done = [rows[0], JSON.stringify({ type: 'assistant', uuid: 'x3', timestamp: iso(at + 10), message: { id: 'm3', content: [{ type: 'text', text: '答完了' }], stop_reason: 'end_turn' } }),
    JSON.stringify({ type: 'system', subtype: 'stop_hook_summary' }), rows[2]];
  assert.equal(transcriptTurnOutcome(done, { startedAt: at, promptText: '扫一下' }).status, 'completed');
});

for (const withCreated of [true, false]) {
  test(`r1 审查：接管的一轮，上一轮刚答完同一句、本轮提问还没落盘：不拿上一轮的回答收尾（${withCreated ? '按 serve 给的创建时间' : 'serve 没给创建时间'}）`, async t => {
    const { serve, session, transcript } = await gapSetup(t);
    const prev = Date.now() - 8000;
    transcript.write([userRow('继续', { timestamp: new Date(prev).toISOString() }), answerRow('上一轮的回答', 'end_turn', { timestamp: new Date(prev + 500).toISOString() }),
      { ...endMark(), timestamp: new Date(prev + 600).toISOString() }]);
    serve.busy();
    serve.send('message.updated', { info: { id: 'u-now', role: 'user', ...(withCreated ? { time: { created: Date.now() } } : {}), payload: { message: { content: '继续' } } } });
    await until(() => session.active, '接管终端里发的这一句');
    serve.crash();
    await until(() => session.runtime.liteLink, '自动接上');
    await wait(150);
    assert.equal(lastTurn(session)?.status ?? 'inProgress', 'inProgress', '没拿上一轮的回答收尾');
    assert.notEqual(agentText(session), '上一轮的回答');
    transcript.write([userRow('继续'), answerRow('这一轮的回答'), endMark()]);
    await until(() => session.runtime.state === 'completed', '本轮落盘后按记录收尾');
    assert.equal(agentText(session), '这一轮的回答');
  });
}

test('r1 审查：会话记录判定：中断写在普通行或工具结果里也认；「答完」标记后紧跟 Stop hook 反馈不算终点；turn_duration 也算「答完」标记', () => {
  const at = Date.now();
  const iso = ms => new Date(ms).toISOString();
  const ask = JSON.stringify({ type: 'user', timestamp: iso(at), message: { content: '跑一下' } });
  const use = JSON.stringify({ type: 'assistant', uuid: 'u1', timestamp: iso(at + 5), message: { id: 'm1', content: [{ type: 'tool_use', id: 'k1', name: 'Bash', input: {} }], stop_reason: 'tool_use' } });
  const plain = JSON.stringify({ type: 'user', uuid: 'p1', timestamp: iso(at + 9), message: { content: '[Request interrupted by user]' } });
  assert.equal(transcriptTurnOutcome([ask, use, plain], { startedAt: at, promptText: '跑一下' }).status, 'interrupted', '普通行写的中断');
  const inResult = JSON.stringify({ type: 'user', uuid: 'r1', timestamp: iso(at + 9), message: { content: [{ type: 'tool_result', tool_use_id: 'k1', content: '[Request interrupted by user for tool use]', is_error: true }] } });
  assert.equal(transcriptTurnOutcome([ask, use, inResult], { startedAt: at, promptText: '跑一下' }).status, 'interrupted', '工具结果里写的中断');
  const draft = JSON.stringify({ type: 'assistant', uuid: 'd1', timestamp: iso(at + 10), message: { id: 'md', content: [{ type: 'text', text: '初稿' }], stop_reason: 'end_turn' } });
  const summary = JSON.stringify({ type: 'system', subtype: 'stop_hook_summary', timestamp: iso(at + 11) });
  const feedback = JSON.stringify({ type: 'user', uuid: 'f1', isMeta: true, timestamp: iso(at + 12), message: { content: 'Stop hook feedback:\n还没跑测试' } });
  const final = JSON.stringify({ type: 'assistant', uuid: 'd2', timestamp: iso(at + 20), message: { id: 'mf', content: [{ type: 'text', text: '测试也跑完了' }], stop_reason: 'end_turn' } });
  const duration = JSON.stringify({ type: 'system', subtype: 'turn_duration', timestamp: iso(at + 21) });
  assert.equal(transcriptTurnOutcome([ask, draft, summary, feedback], { startedAt: at, promptText: '跑一下' }).status, 'running', 'Stop hook 拦下了结束：初稿不算答完');
  const done = transcriptTurnOutcome([ask, draft, summary, feedback, final, duration], { startedAt: at, promptText: '跑一下' });
  assert.equal(done.status, 'completed');
  assert.deepEqual(done.blocks, ['测试也跑完了']);
});

test('r1 审查：按会话记录跟进了一阵、实时内容又来了：状态行换回「已自动接上」，「正在等 X」不再沿用记录里的旧工具', async t => {
  const { serve, session, transcript } = await gapSetup(t, { liteWorkingMs: 40, liteStuckMs: 5000, liteWatchTickMs: 10 });
  session.client.recoveryResultMs = 2000;
  serve.onPrompt = () => { serve.busy(); transcript.write([userRow('先等后台')]); setTimeout(() => serve.crash(), 10); };
  await session.send('先等后台').catch(() => {});
  await until(() => session.runtime.liteLink, '自动接上');
  transcript.write([toolUseRow('tq', 'TaskOutput', { task_id: 'b1', block: true, timeout: 600000 })]);
  await until(() => session.runtime.liteLink?.state === 'transcript' && session.runtime.liteWatch?.tool === 'TaskOutput', '按会话记录写正在等');
  serve.reply('后台跑完了，接着写');
  await until(() => session.runtime.liteLink?.state === 'reconnected', '实时内容又来了：换回已自动接上');
  assert.equal(session.liteActivity.transcriptTool, null, '不再沿用会话记录里的旧工具');
  serve.idle();
  await until(() => session.runtime.state === 'completed', '收尾');
});

test('r1b 审查：会话记录判定——回答后紧跟后台任务通知（缺「答完」标记）就是终点；接管轮的短句不按包含命中通知 XML；只读发出后那段时正序找起点', () => {
  const at = Date.now();
  const iso = ms => new Date(ms).toISOString();
  const row = obj => JSON.stringify(obj);
  // ① 缺 stop_hook_summary：本轮回答之后紧跟通知续跑，不能越过去拿续跑的回答
  const rows = [
    row({ type: 'user', timestamp: iso(at), message: { content: '整理结果' } }),
    row({ type: 'assistant', uuid: 'a1', timestamp: iso(at + 5), message: { id: 'm1', content: [{ type: 'text', text: '本轮的回答' }], stop_reason: 'end_turn' } }),
    row({ type: 'user', timestamp: iso(at + 9), message: { content: '<task-notification><task-id>b1</task-id><status>completed</status></task-notification>' } }),
    row({ type: 'assistant', uuid: 'a2', timestamp: iso(at + 20), message: { id: 'm2', content: [{ type: 'text', text: '续跑的回答' }], stop_reason: 'end_turn' } }),
  ];
  assert.deepEqual(transcriptTurnOutcome(rows, { startedAt: at, promptText: '整理结果' }).blocks, ['本轮的回答']);
  // ② 接管轮正文是短句「1」：通知 XML 里有「1」也不算对上
  const note = [row({ type: 'user', timestamp: iso(at + 1), message: { content: '<task-notification><task-id>1</task-id></task-notification>' } }),
    row({ type: 'assistant', uuid: 'a3', timestamp: iso(at + 3), message: { id: 'm3', content: [{ type: 'text', text: '通知那一轮' }], stop_reason: 'end_turn' } })];
  assert.equal(transcriptTurnOutcome(note, { startedAt: at, promptText: '1', adopted: true }), null);
  // ③ 只读了发出之后新写的那段：断线期间终端里又发了一句，起点仍是本轮提问
  const fresh = [
    row({ type: 'user', timestamp: iso(at + 1), message: { content: '本轮提问' } }),
    row({ type: 'assistant', uuid: 'a4', timestamp: iso(at + 4), message: { id: 'm4', content: [{ type: 'text', text: '本轮答完' }], stop_reason: 'end_turn' } }),
    row({ type: 'system', subtype: 'stop_hook_summary', timestamp: iso(at + 5) }),
    row({ type: 'user', timestamp: iso(at + 8), message: { content: '终端里又问了一句' } }),
  ];
  assert.equal(transcriptTurnOutcome(fresh, { startedAt: at, promptText: '本轮提问' }), null, '不正序找时只认最后一条提问，对不上');
  assert.deepEqual(transcriptTurnOutcome(fresh, { startedAt: at, promptText: '本轮提问', forward: true }).blocks, ['本轮答完']);
});

test('r1b 审查：断线重订后只来了状态事件（不是本轮在推进）：不撤断线计时，到点照旧判结果不明', async t => {
  const { serve, session } = await setup(t);
  session.client.recoveryResultMs = 150;
  serve.onPrompt = () => { serve.busy(); serve.reply('开个头'); setTimeout(() => serve.crash(), 10); };
  await session.send('只来状态').catch(() => {});
  await until(() => session.runtime.liteLink?.state === 'reconnected' && serve.streams.size, '自动接上');
  serve.send('session.status', { status: { type: 'retry', attempt: 1 } });
  await until(() => session.runtime.submission.status === 'unknown', '状态事件不算本轮还活着', 3000);
});

test('r1b 审查：serve 只报空闲、记录里还认不出终点：刚在后台终端按过停止且有工具停在进行中，即使已有正文也按已中断收尾', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => {
    serve.busy();
    serve.reply('先说两句');
    serve.send('message.part.updated', { part: { id: 'prt_t', messageID: 'msg_1', type: 'tool', tool: 'Bash', callID: 'c-ab', state: { status: 'running', input: { command: 'scan' } } } });
    session.tuiAbortAt = Date.now() + 5;
    setTimeout(() => serve.idle(), 20);
  };
  await session.send('有正文也被停').catch(() => {});
  await until(() => lastTurn(session).status !== 'inProgress', '收尾');
  assert.equal(lastTurn(session).status, 'interrupted');
  assert.match(String(lastTurn(session).error || ''), /后台终端/);
});

test('r3 审查：中断标记只认整句——工具输出碰巧以「[Request interrupted」开头（不是报错）不算中断；报错的工具结果整句是中断标记才算', () => {
  const at = Date.now();
  const iso = ms => new Date(ms).toISOString();
  const row = obj => JSON.stringify(obj);
  const ask = row({ type: 'user', timestamp: iso(at), message: { content: '查一下记录' } });
  const use = row({ type: 'assistant', uuid: 'g1', timestamp: iso(at + 3), message: { id: 'mg', content: [{ type: 'tool_use', id: 'kg', name: 'Bash', input: { command: 'grep -o ...' } }], stop_reason: 'tool_use' } });
  const grepOut = row({ type: 'user', uuid: 'go', timestamp: iso(at + 5), message: { content: [{ type: 'tool_result', tool_use_id: 'kg', content: '[Request interrupted by user]\n[Request interrupted by user for tool use]' }] } });
  const answer = row({ type: 'assistant', uuid: 'ga', timestamp: iso(at + 8), message: { id: 'mga', content: [{ type: 'text', text: '记录里有两处中断' }], stop_reason: 'end_turn' } });
  const mark = row({ type: 'system', subtype: 'stop_hook_summary', timestamp: iso(at + 9) });
  assert.equal(transcriptTurnOutcome([ask, use, grepOut, answer, mark], { startedAt: at, promptText: '查一下记录' }).status, 'completed');
  const notError = row({ type: 'user', uuid: 'ne', timestamp: iso(at + 5), message: { content: [{ type: 'tool_result', tool_use_id: 'kg', content: '[Request interrupted by user for tool use]' }] } });
  assert.equal(transcriptTurnOutcome([ask, use, notError], { startedAt: at, promptText: '查一下记录' }).status, 'running', '不是报错的工具结果不认');
  const isError = row({ type: 'user', uuid: 'ie', timestamp: iso(at + 5), message: { content: [{ type: 'tool_result', tool_use_id: 'kg', is_error: true, content: '[Request interrupted by user for tool use]' }] } });
  assert.equal(transcriptTurnOutcome([ask, use, isError], { startedAt: at, promptText: '查一下记录' }).status, 'interrupted');
});

test('r3 审查：按「最后一行」认出的终点先记下，下一次核对记录没变才收尾——Stop hook 反馈接着写进来时拿最终回答', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  session.client.transcriptPollMs = 60_000; // 不自动轮询，下面手动一次次核对
  serve.onPrompt = () => { serve.busy(); setTimeout(() => serve.crash(), 10); };
  await session.send('跑测试再答').catch(() => {});
  await until(() => session.runtime.liteLink, '自动接上');
  const check = () => session.client.reconcileNow();
  transcript.write([userRow('跑测试再答'), answerRow('初稿')]);
  assert.equal(await check(), false, '第一次看到「最后一行」：先不收尾');
  transcript.write([endMark(), { type: 'user', uuid: 'u-hook', message: { role: 'user', content: 'Stop hook feedback:\n还没跑测试' } }]);
  assert.equal(await check(), false, 'Stop hook 拦下了：接着等');
  transcript.write([answerRow('测试跑完了，结论如下'), endMark()]);
  assert.equal(await check(), false);
  assert.equal(await check(), true, '记录过了一个核对周期没变：收尾');
  await until(() => !session.active, '收尾');
  assert.match(agentText(session), /测试跑完了，结论如下$/);
  assert.ok(!/初稿$/.test(agentText(session)));
});

test('Antigravity 复核 P1-1：等文件信息的空档里事件流又送来本轮内容、或等的那一轮已换掉，都不按旧草稿收尾', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  const client = session.client;
  client.transcriptPollMs = 60_000; // 不自动轮询，下面手动核对
  serve.onPrompt = () => { serve.busy(); setTimeout(() => serve.crash(), 10); };
  await session.send('跑测试再答').catch(() => {});
  await until(() => session.runtime.liteLink, '自动接上');
  transcript.write([userRow('跑测试再答'), answerRow('初稿')]);
  assert.equal(await client.reconcileNow(), false, '先记下「最后一行」草稿');
  const fsp = require('node:fs').promises;
  const realStat = fsp.stat;
  t.after(() => { fsp.stat = realStat; });
  fsp.stat = async (...args) => { const st = await realStat(...args); if (client.pending) client.pending.lastLiveAt = Date.now(); return st; };
  assert.equal(await client.reconcileNow(), false, '事件流又在送本轮内容：终态从事件流来，不按旧草稿收尾');
  assert.ok(session.active, '这一轮没被提前结束');
  fsp.stat = realStat;
  client.pending.lastLiveAt = 0;
  transcript.write([answerRow('第二版草稿')]);
  assert.equal(await client.reconcileNow(), false, '记下新的草稿');
  const mine = client.pending;
  fsp.stat = async (...args) => { const st = await realStat(...args); client.pending = { ...mine }; return st; };
  const settled = await client.reconcileNow();
  fsp.stat = realStat;
  client.pending = mine;
  assert.equal(settled, false, '等的那一轮已换掉：不收尾，不把旧回答写进新一轮');
  assert.ok(session.active);
  assert.ok(!/第二版草稿$/.test(agentText(session)), '旧草稿没被写进来');
});

test('Antigravity 复核 P1-2：不带 isMeta 的 Stop hook 反馈行、不含 by user 的中断行都不算提问——接管轮、恢复时照样找到本轮起点', () => {
  const at = Date.now();
  const iso = ms => new Date(ms).toISOString();
  const row = obj => JSON.stringify(obj);
  const ask = row({ type: 'user', timestamp: iso(at), message: { content: '修一下登录' } });
  const draft = row({ type: 'assistant', uuid: 'd1', timestamp: iso(at + 3), message: { id: 'md1', content: [{ type: 'text', text: '初稿' }], stop_reason: 'end_turn' } });
  const summary = row({ type: 'system', subtype: 'stop_hook_summary', timestamp: iso(at + 4) });
  const hook = row({ type: 'user', uuid: 'h1', timestamp: iso(at + 5), message: { content: 'Stop hook feedback:\n还没跑测试' } });
  const final = row({ type: 'assistant', uuid: 'f1', timestamp: iso(at + 9), message: { id: 'mf1', content: [{ type: 'text', text: '测试跑完了' }], stop_reason: 'end_turn' } });
  const mark = row({ type: 'system', subtype: 'stop_hook_summary', timestamp: iso(at + 10) });
  const lines = [ask, draft, summary, hook, final, mark];
  for (const opts of [{ adopted: true }, {}]) {
    const out = transcriptTurnOutcome(lines, { startedAt: at, promptText: '修一下登录', ...opts });
    assert.equal(out?.status, 'completed', '起点认得出、按最终回答收尾：' + JSON.stringify(opts));
  }
  const toolUse = row({ type: 'assistant', uuid: 't1', timestamp: iso(at + 3), message: { id: 'mt1', content: [{ type: 'tool_use', id: 'k1', name: 'Bash', input: { command: 'make' } }], stop_reason: 'tool_use' } });
  const cut = row({ type: 'user', uuid: 'c1', timestamp: iso(at + 6), message: { content: '[Request interrupted for tool use]' } });
  for (const opts of [{ adopted: true }, {}]) {
    assert.equal(transcriptTurnOutcome([ask, toolUse, cut], { startedAt: at, promptText: '修一下登录', ...opts })?.status, 'interrupted', '中断行不挡起点：' + JSON.stringify(opts));
  }
});

test('r3 审查：判定不再是「进行中」（遇到下一轮提问认不出）后不再按旧工具顺延断线计时', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  session.client.recoveryResultMs = 300;
  serve.onPrompt = () => { serve.busy(); setTimeout(() => serve.crash(), 10); };
  await session.send('轮 A').catch(() => {});
  await until(() => session.runtime.liteLink, '自动接上');
  transcript.write([userRow('轮 A'), toolUseRow('ta', 'Bash', { command: 'scan' })]);
  await wait(400);
  assert.notEqual(session.runtime.submission.status, 'unknown', '工具在时限内：顺延');
  transcript.write([toolResultRow('ta'), userRow('轮 B 的提问')]);
  await until(() => session.runtime.submission.status === 'unknown', '认不出之后不再按旧工具顺延：照旧判结果不明', 3000);
});

test('r3 审查：已判结果不明后会话记录又在长：不再挂「按会话记录同步」，免得和「结果待核对」并排', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  serve.onPrompt = () => { serve.busy(); setTimeout(() => serve.crash(), 10); };
  await session.send('会结果不明的轮').catch(() => {});
  await until(() => session.runtime.submission.status === 'unknown', '结果不明', 3000);
  transcript.write([userRow('会结果不明的轮'), toolUseRow('tu', 'Read', { file_path: 'a' })]);
  await wait(200);
  assert.equal(session.runtime.liteLink ?? null, null);
});

test('r1 审查：后台终端进程起不来：这次开的转发口当场关掉，不留到会话关闭', async t => {
  const guardModule = require('../core/codeagent-tui-guard');
  const original = guardModule.startTuiGuard;
  let made = null;
  guardModule.startTuiGuard = async options => (made = await original(options));
  t.after(() => { guardModule.startTuiGuard = original; });
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('好'); serve.idle(); };
  await session.send('任务E');
  await until(() => session.runtime.state === 'completed', '收尾');
  session.options.spawnTerminal = () => { throw new Error('终端进程起不来'); };
  await assert.rejects(session.attachTerminal({}), /终端进程起不来/);
  assert.ok(made, '开过转发口');
  assert.equal(session.tuiGuard ?? null, null);
  await assert.rejects(fetch(made.url + `/api/v2/session/${SID}`), '转发口已关');
});

test('12-07：断线重订后事件流又送来本轮事件：不判「结果不明」', async t => {
  const { serve, session } = await setup(t);
  session.client.recoveryResultMs = 80;
  serve.onPrompt = () => { serve.busy(); serve.reply('第一段'); setTimeout(() => serve.crash(), 10); };
  await session.send('长任务B').catch(() => {});
  await until(() => session.runtime.liteLink?.state === 'reconnected', '自动接上');
  serve.send('message.part.updated', { part: { id: 'prt_x', messageID: 'msg_1b', type: 'tool', tool: 'Bash', callID: 'c-9', state: { status: 'running', input: { command: 'sleep 600' } } } });
  await wait(250);
  assert.notEqual(session.runtime.submission.status, 'unknown', '重订后事件又来了：这一轮还活着');
  serve.send('message.part.updated', { part: { id: 'prt_x', messageID: 'msg_1b', type: 'tool', tool: 'Bash', callID: 'c-9', state: { status: 'completed', input: { command: 'sleep 600' }, output: 'ok' } } });
  serve.reply('完成了', 'msg_1c');
  serve.idle();
  await until(() => session.runtime.state === 'completed', '收尾');
  assert.equal(lastTurn(session).status, 'completed');
});

test('12-07：CodeAgent 收到后台任务通知自己续跑、卡片接管的那一轮：断线后按会话记录（系统插入的起点）收尾，不永远「进行中」', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  const note = '<task-notification><task-id>b1</task-id><status>completed</status><summary>扫描完成</summary></task-notification>';
  serve.busy();
  serve.send('message.updated', { info: { id: 'u-tn', role: 'user', payload: { message: { content: note } } } });
  await until(() => session.active, '接管成续跑这一轮');
  transcript.write([{ type: 'user', uuid: 'u-tn', message: { role: 'user', content: note } }, toolUseRow('t1', 'Read', { file_path: 'C:\\w\\a.txt' })]);
  serve.crash();
  await until(() => session.runtime.liteLink, '自动接上');
  await wait(200);
  assert.notEqual(session.runtime.submission?.status, 'unknown', '续跑轮在会话记录里能认出来：不误报');
  assert.equal(lastTurn(session).status, 'inProgress');
  transcript.write([answerRow('扫描结果整理好了。'), endMark(), { type: 'user', uuid: 'u-tn2', message: { role: 'user', content: '<task-notification><task-id>b2</task-id></task-notification>' } }]);
  await until(() => session.runtime.state === 'completed', '续跑这一轮按会话记录收尾');
  assert.equal(agentText(session), '扫描结果整理好了。', '只收到第一个「答完」为止，下一次续跑不算进这一轮');
});

test('12-07：会话记录里答完但没有正文：有「答完」标记才收尾（不补正文），没有标记先不认', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  serve.onPrompt = () => { serve.busy(); transcript.write([userRow('只改文件')]); setTimeout(() => serve.crash(), 10); };
  await session.send('只改文件').catch(() => {});
  await until(() => session.runtime.liteLink, '自动接上');
  transcript.write([{ type: 'assistant', uuid: 'a-empty', message: { id: 'm-empty', role: 'assistant', content: [{ type: 'thinking', thinking: '改完了' }], stop_reason: 'end_turn' } }]);
  await wait(150);
  assert.equal(lastTurn(session).status, 'inProgress', '还没写答完标记：可能还在写，先不认');
  transcript.write([endMark()]);
  await until(() => session.runtime.state === 'completed', '有答完标记就收尾');
  assert.equal(agentText(session), '');
});

test('12-07：事件流断开后一直收不到本轮事件（共享实例被拆）：按会话记录写「正在等 X」，不报可能卡住', async t => {
  const { serve, session, transcript } = await gapSetup(t, { liteWorkingMs: 40, liteStuckMs: 150, liteWatchTickMs: 10, liteToolGraceMs: 60_000 });
  session.client.recoveryResultMs = 2000; // 断线前只写了提问（不算新证据）：计时放长，等断线后写进来的工具行来顺延
  serve.onPrompt = () => { serve.busy(); transcript.write([userRow('扫一下盘')]); setTimeout(() => serve.crash(), 10); };
  await session.send('扫一下盘').catch(() => {});
  await until(() => session.runtime.liteLink, '自动接上');
  transcript.write([toolUseRow('tk-1', 'TaskOutput', { task_id: 'b1', block: true, timeout: 600000 })]);
  const waiting = await until(() => session.runtime.liteWatch?.phase === 'tool' && session.runtime.liteWatch, '按会话记录写正在等');
  assert.equal(waiting.tool, 'TaskOutput');
  assert.equal(session.runtime.liteLink.state, 'transcript');
  await wait(300);
  assert.notEqual(session.runtime.liteWatch?.phase, 'stuck', '工具在它的时限内：不报可能卡住');
  transcript.write([{ type: 'user', uuid: 'u-r1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tk-1', content: 'ok' }] } }, answerRow('扫完了，结果如下。'), endMark()]);
  await until(() => session.runtime.state === 'completed', '收尾');
  assert.equal(agentText(session), '扫完了，结果如下。');
});

test('12-07：serve 只报空闲、会话记录里本轮被中断：按「已中断」收尾，停在进行中的工具标成已中断，不写「本轮已完成」', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  serve.onPrompt = () => {
    serve.busy();
    serve.send('message.part.updated', { part: { id: 'prt_t', messageID: 'msg_1', type: 'tool', tool: 'TaskOutput', callID: 'c-int', state: { status: 'running', input: { task_id: 'b1', block: true } } } });
    transcript.write([userRow('会被停的任务'), toolUseRow('c-int', 'TaskOutput', { task_id: 'b1' }), { type: 'user', uuid: 'u-int', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }]);
    setTimeout(() => serve.idle(), 20);
  };
  await session.send('会被停的任务').catch(() => {});
  await until(() => ['interrupted', 'completed', 'failed'].includes(lastTurn(session).status), '收尾');
  assert.equal(lastTurn(session).status, 'interrupted');
  assert.match(String(lastTurn(session).error || ''), /被中途停止|后台终端/);
  const tool = lastTurn(session).items.find(item => item.type === 'acpTool');
  assert.equal(tool.status, 'interrupted', '不留转圈');
});

test('12-07：会话记录读不到时，没有正文、还有工具停在进行中也按已中断收尾；有正文照常算答完', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => {
    serve.busy();
    serve.send('message.part.updated', { part: { id: 'prt_t', messageID: 'msg_1', type: 'tool', tool: 'Bash', callID: 'c-x', state: { status: 'running', input: { command: 'scan' } } } });
    setTimeout(() => serve.idle(), 20);
  };
  session.tuiAbortAt = Date.now() + 5;
  await session.send('扫描').catch(() => {});
  await until(() => lastTurn(session).status !== 'inProgress', '收尾');
  assert.equal(lastTurn(session).status, 'interrupted');
  assert.match(String(lastTurn(session).error || ''), /后台终端/);
  serve.onPrompt = () => { serve.busy(); serve.reply('正常答完'); serve.idle(); };
  await session.send('再来');
  await until(() => agentText(session) === '正常答完' && session.runtime.state === 'completed', '正常一轮');
  assert.equal(lastTurn(session).status, 'completed');
});

test('12-07：后台终端经转发口连 serve：拆实例请求被拦下、卡片事件流不断；关终端时转发口一并关掉', async t => {
  const { serve, session, terminals } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('在跑'); };
  await session.send('长任务C').catch(() => {});
  await until(() => agentText(session), '开始输出');
  await session.attachTerminal({});
  const args = terminals[0].options.args;
  const url = args[args.indexOf('--server-url') + 1];
  assert.notEqual(url, serve.url, '终端改连转发口');
  const streamsBefore = serve.streams.size;
  const res = await fetch(url + '/api/v2/instance/dispose?directory=x', { method: 'POST', headers: { Authorization: 'Bearer fake-token' } });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'true');
  assert.ok(!serve.calls.some(c => c.path === '/api/v2/instance/dispose'), '拆实例请求没有转给 serve');
  assert.equal(serve.streams.size, streamsBefore, '卡片事件流没断');
  const ok = await fetch(url + `/api/v2/session/${SID}`, { headers: { Authorization: 'Bearer fake-token' } });
  assert.equal(ok.status, 200, '其余请求原样转给 serve');
  serve.idle();
  await until(() => session.runtime.state === 'completed', '收尾');
  session.closeTerminal();
  await assert.rejects(fetch(url + `/api/v2/session/${SID}`));
});

test('r2 审查：后台终端的拆实例请求一律拦下、不补发——有一轮在跑时、空闲时都不转给 serve，卡片事件流不断', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('在跑'); };
  await session.send('任务F').catch(() => {});
  await until(() => agentText(session) === '在跑', '开始输出');
  await session.attachTerminal({});
  const url = session.tuiGuard.url;
  const disposes = () => serve.calls.filter(c => c.path === '/api/v2/instance/dispose').length;
  const streams = serve.streams.size;
  const held = await fetch(url + '/api/v2/instance/dispose?directory=x', { method: 'POST', headers: { Authorization: 'Bearer fake-token' } });
  assert.equal(await held.text(), 'true');
  assert.equal(serve.streams.size, streams, '有一轮在跑：卡片事件流没断');
  serve.idle();
  await until(() => session.runtime.state === 'completed', '这一轮收尾');
  await fetch(url + '/api/v2/instance/dispose?directory=x', { method: 'POST', headers: { Authorization: 'Bearer fake-token' } });
  await wait(200);
  assert.equal(disposes(), 0, '空闲时也不转发，之后也不补发');
  const ok = await fetch(url + `/api/v2/session/${SID}`, { headers: { Authorization: 'Bearer fake-token' } });
  assert.equal(ok.status, 200, '其余请求照常转发');
});

test('r2 审查：接管的一轮，上一轮刚答完同一句（相隔不到 2 秒）、本轮提问还没落盘：只在上一轮结束后新写的记录里找起点，不拿上一轮的回答', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('上一轮的回答'); transcript.write([userRow('继续'), answerRow('上一轮的回答'), endMark()]); serve.idle(); };
  await session.send('继续');
  await until(() => session.runtime.state === 'completed', '上一轮答完');
  serve.busy();
  serve.send('message.updated', { info: { id: 'u-again', role: 'user', time: { created: Date.now() }, payload: { message: { content: '继续' } } } });
  await until(() => session.active, '接管终端里又发的同一句');
  serve.crash();
  await until(() => session.runtime.liteLink, '自动接上');
  await wait(150);
  assert.equal(session.active ? 'inProgress' : lastTurn(session).status, 'inProgress', '没拿上一轮的回答收尾');
  transcript.write([userRow('继续'), answerRow('这一轮的回答'), endMark()]);
  await until(() => !session.active && session.runtime.state === 'completed', '本轮落盘后按记录收尾');
  assert.equal(agentText(session), '这一轮的回答');
});

test('r2 审查：会话记录判定——本轮只写了工具行就出现下一轮的提问：认不出，不拿下一轮的回答或中断结算本轮', () => {
  const at = Date.now();
  const iso = ms => new Date(ms).toISOString();
  const row = obj => JSON.stringify(obj);
  const base = [
    row({ type: 'user', timestamp: iso(at), message: { content: '轮 A 的提问' } }),
    row({ type: 'assistant', uuid: 'a1', timestamp: iso(at + 5), message: { id: 'm1', content: [{ type: 'tool_use', id: 'k1', name: 'Bash', input: {} }], stop_reason: 'tool_use' } }),
    row({ type: 'user', timestamp: iso(at + 9), message: { content: '轮 B 的提问' } }),
  ];
  const withAnswer = [...base, row({ type: 'assistant', uuid: 'b1', timestamp: iso(at + 12), message: { id: 'mb', content: [{ type: 'text', text: '轮 B 的回答' }], stop_reason: 'end_turn' } })];
  const withStop = [...base, row({ type: 'user', uuid: 'bi', isMeta: true, timestamp: iso(at + 12), message: { content: '[Request interrupted by user]' } })];
  for (const rows of [withAnswer, withStop]) {
    assert.equal(transcriptTurnOutcome(rows, { startedAt: at, promptText: '轮 A 的提问', forward: true }), null);
  }
  // Stop hook 反馈不是新提问（即使不是元信息行）：照常接着认
  const hook = [
    row({ type: 'user', timestamp: iso(at), message: { content: '跑测试' } }),
    row({ type: 'assistant', uuid: 'h1', timestamp: iso(at + 5), message: { id: 'mh1', content: [{ type: 'text', text: '初稿' }], stop_reason: 'end_turn' } }),
    row({ type: 'system', subtype: 'stop_hook_summary', timestamp: iso(at + 6) }),
    row({ type: 'user', uuid: 'hf', timestamp: iso(at + 7), message: { content: 'Stop hook feedback:\n还没跑测试' } }),
    row({ type: 'assistant', uuid: 'h2', timestamp: iso(at + 15), message: { id: 'mh2', content: [{ type: 'text', text: '测试跑完了' }], stop_reason: 'end_turn' } }),
  ];
  assert.deepEqual(transcriptTurnOutcome(hook, { startedAt: at, promptText: '跑测试', forward: true }).blocks, ['测试跑完了']);
});

test('r2 审查：按会话记录收尾成「答完」的一轮，不再倒序重扫改判成后来同一句话那一轮的「已中断」', async t => {
  const { serve, session, transcript } = await gapSetup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('开始'); setTimeout(() => serve.crash(), 10); };
  await session.send('同一句').catch(() => {});
  await until(() => session.runtime.liteLink, '自动接上');
  transcript.write([userRow('同一句'), answerRow('开始，本轮答完了'), endMark(), userRow('同一句', { uuid: 'u-later' }), interruptRow()]);
  await until(() => !session.active, '按会话记录收尾');
  assert.equal(lastTurn(session).status, 'completed');
  assert.equal(agentText(session), '开始，本轮答完了');
});

test('r2 审查：已判「结果不明」时收起「已自动接上」，不和「结果待核对」并排', async t => {
  const { serve, session } = await setup(t);
  session.client.recoveryResultMs = 80;
  serve.onPrompt = () => { serve.busy(); serve.reply('开个头'); setTimeout(() => serve.crash(), 10); };
  await session.send('会结果不明').catch(() => {});
  await until(() => session.runtime.liteLink?.state === 'reconnected', '自动接上');
  await until(() => session.runtime.submission.status === 'unknown', '结果不明', 3000);
  assert.equal(session.runtime.liteLink ?? null, null);
});

test('12-07：退路开关 tuiDisposeGuard=false：后台终端直连 serve（旧行为）', async t => {
  const { serve, session, terminals } = await setup(t, { liteParity: { tuiDisposeGuard: false } });
  serve.onPrompt = () => { serve.busy(); serve.reply('在跑'); serve.idle(); };
  await session.send('任务D');
  await until(() => session.runtime.state === 'completed', '收尾');
  await session.attachTerminal({});
  const args = terminals[0].options.args;
  assert.equal(args[args.indexOf('--server-url') + 1], serve.url);
});
