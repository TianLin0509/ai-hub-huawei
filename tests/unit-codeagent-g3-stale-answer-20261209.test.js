'use strict';
// 负责人 #946（真机 final6 SMKC G3）：杀掉 serve 后再发一条，群里拿到的是上一轮的回答。
// 根因：CodeAgentServeClient 靠 pending.knownMessages（发出时这条连接见过的消息 id）挡住旧消息的事件；
// serve 重启后换了新连接，见过的集合是空的，接回原会话后 serve 再推上一轮 assistant 消息的事件，就被当成本轮正文。
// 用真实的 CodeAgentServeSession + CodeAgentServeClient（只把 serve 换成本地假 HTTP 服务），真实的宿主退出 → 断线 → recover。
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');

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
    if (type === 'message.updated' && properties.info?.id) {
      const prev = this.messages.get(properties.info.id) || { info: {}, parts: [] };
      this.messages.set(properties.info.id, { ...prev, info: { ...prev.info, ...properties.info } });
    }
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
      if (url.pathname === '/api/v2/event') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"type":"server.connected","properties":{}}\n\n');
        this.streams.add(res);
        res.on('close', () => this.streams.delete(res));
        this.emit('sse-subscribed');
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v2/session') return json(200, { id: SID, model: { providerID: 'w3', id: 'deepseek-v4.1-flash-1017' } });
      if (req.method === 'GET' && url.pathname === `/api/v2/session/${SID}`) return json(200, { id: SID, model: { providerID: 'w3', id: 'deepseek-v4.1-flash-1017' } });
      // 会话已有消息列表（新连接接回原会话后读它，把已有消息记成「旧的」）。
      if (req.method === 'GET' && url.pathname === `/api/v2/session/${SID}/message`) {
        const answer = () => this.listStatus ? json(this.listStatus, {})
          : json(200, this.fullPage ? Array.from({ length: 200 }, (_, i) => ({ info: { id: 'msg_page_' + i, role: 'user' }, parts: [] })) : [...this.messages.values()]);
        if (this.listGate) { this.listGate.then(answer); return; }
        return answer();
      }
      if (url.pathname.endsWith('/prompt_async')) { this.promptCount++; json(202, this.promptResponse || {}); setImmediate(() => this.onPrompt(body)); return; }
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

async function setup(t) {
  const serve = new FakeServe();
  await serve.listen();
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'g3-stale-'));
  const session = new CodeAgentServeSession({ id: 'hub-g3', kind: 'codeagent', cwd: storeDir, host: serve, model: 'deepseek-v4.1-flash-1017', provider: 'w3',
    recoverDelayMs: 10, permissionMode: 'default', profileId: 'codeagent-serve', storeDir, launch: { env: {} },
    spawnTerminal: () => Object.assign(new EventEmitter(), { onData: () => ({ dispose() {} }), onExit() {}, write() {}, resize() {}, kill() {} }) });
  session.on('action-error', () => {});
  t.after(async () => { try { session.kill(); } catch {} await serve.close(); try { session._historyStore?.close(); } catch {} try { fs.rmSync(storeDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* 接回的第二个会话还占着历史库 */ } });
  await session.start();
  return { serve, session };
}
const lastTurn = session => [...session.history.values()].at(-1);
const answerOf = turn => (turn.items || []).filter(item => item.type === 'agentMessage').map(item => item.text).join('');

test('G3：杀掉 serve、接回原会话后再发一条，serve 重推上一轮回答的事件——不算进本轮正文', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('上一轮的回答 P-S3-33-20b8', 'msg_old'); serve.idle(); };
  await session.send('上一轮的问题');
  await until(() => lastTurn(session)?.status === 'completed', '上一轮答完');
  assert.match(answerOf(lastTurn(session)), /P-S3-33-20b8/);

  // serve 进程被杀：事件流断开、宿主报退出 → 卡片按 serve 退出重连，换一条新连接接回原会话。
  const oldClient = session.client;
  serve.crash();
  serve.emit('exit', new Error('CodeAgent serve 已退出'));
  await until(() => session.client !== oldClient && session.runtime.connection === 'connected', '换新连接接回');

  // 本轮：serve 先把上一轮那条 assistant 消息的全文再推一遍，然后才写本轮的回答。
  serve.onPrompt = () => {
    serve.busy();
    serve.send('message.part.updated', { part: { id: 'prt_0', messageID: 'msg_old', type: 'text', text: '上一轮的回答 P-S3-33-20b8' } });
    serve.reply('本轮的回答 G3-NEW', 'msg_new');
    serve.idle();
  };
  await session.send('本轮的问题');
  await until(() => lastTurn(session)?.status === 'completed', '本轮答完');
  const answer = answerOf(lastTurn(session));
  assert.doesNotMatch(answer, /P-S3-33-20b8/, '上一轮的回答串进了本轮：' + answer);
  assert.match(answer, /G3-NEW/);
  assert.doesNotMatch(String(lastTurn(session).answerText || ''), /P-S3-33-20b8/);
});

test('G3：接回后 serve 只重推上一轮回答、本轮什么都没写就空闲——本轮不能拿上一轮的话当回答', async t => {
  const { serve, session } = await setup(t);
  serve.onPrompt = () => { serve.busy(); serve.reply('上一轮的回答 P-S3-33-20b8', 'msg_old'); serve.idle(); };
  await session.send('上一轮的问题');
  await until(() => lastTurn(session)?.status === 'completed', '上一轮答完');
  const oldClient = session.client;
  serve.crash();
  serve.emit('exit', new Error('CodeAgent serve 已退出'));
  await until(() => session.client !== oldClient && session.runtime.connection === 'connected', '换新连接接回');
  serve.onPrompt = () => {
    serve.busy();
    serve.send('message.part.updated', { part: { id: 'prt_0', messageID: 'msg_old', type: 'text', text: '上一轮的回答 P-S3-33-20b8' } });
    serve.idle();
  };
  await session.send('本轮的问题');
  await wait(300);
  const turn = lastTurn(session);
  // 旧消息的事件和随后的空闲都不算本轮的：本轮不按旧正文收尾（之后照常等本轮的事件 / 会话记录 / 超时）。
  assert.doesNotMatch(answerOf(turn) + String(turn.answerText || ''), /P-S3-33-20b8/);
  assert.notEqual(turn.status, 'completed');
});

const groupSend = (session, text, id) => session.send(text, { clientSubmissionId: id, requireTranscriptIdentity: true });
async function answerThenKill(serve, session, { userId = 'msg_u1', text = '上一轮的问题' } = {}) {
  serve.onPrompt = () => {
    serve.busy();
    serve.send('message.updated', { info: { id: userId, role: 'user', payload: { message: { content: text } } } });
    serve.reply('上一轮的回答 P-S3-33-20b8', 'msg_old');
    serve.idle();
  };
  await session.send(text);
  await until(() => lastTurn(session)?.status === 'completed', '上一轮答完');
  const oldClient = session.client;
  serve.crash();
  serve.emit('exit', new Error('CodeAgent serve 已退出'));
  await until(() => session.client !== oldClient && session.runtime.connection === 'connected' && !session.recovering, '换新连接接回');
}
// Hub 重启 / 卡片接力：同一个 serve 上新建一个卡片会话按原会话接回（resumeId）。
function resumedSession(t, serve, storeDir) {
  const session = new CodeAgentServeSession({ id: 'hub-g3b', kind: 'codeagent', cwd: storeDir, host: serve, model: 'deepseek-v4.1-flash-1017', provider: 'w3',
    recoverDelayMs: 10, permissionMode: 'default', profileId: 'codeagent-serve', storeDir: path.join(storeDir, 'b'), launch: { env: {} }, resumeId: SID,
    spawnTerminal: () => Object.assign(new EventEmitter(), { onData: () => ({ dispose() {} }), onExit() {}, write() {}, resize() {}, kill() {} }) });
  session.on('action-error', () => {});
  t.after(() => { try { session.kill(); } catch {} try { session._historyStore?.close(); } catch {} });
  return session;
}

test('复核 adc0b P1-2（撤严格模式）：旧消息清单到了分页上限 → 按读不全处理，群聊轮核对不上就「没取到」，不交出重推的旧回答', async t => {
  const { serve, session } = await setup(t);
  serve.fullPage = true;
  await answerThenKill(serve, session);
  assert.equal(session.client.seedFailed, true, '读不全按 seedFailed');
  serve.onPrompt = () => {
    serve.busy();
    serve.send('message.part.updated', { part: { id: 'prt_0', messageID: 'msg_old', type: 'text', text: '上一轮的回答 P-S3-33-20b8' } });
    serve.idle();
  };
  const receipt = await groupSend(session, '本轮的问题', 'full-page');
  await until(() => session.history.get(receipt.turnId)?.status !== 'inProgress', '本轮落定', 6000);
  const outcome = await session.readOutcome(receipt.turnId);
  assert.notEqual(outcome.status, 'completed');
  assert.doesNotMatch(String(outcome.answerText || ''), /P-S3-33-20b8/);
});

test('复核 adc0b S1c：旧消息清单接口报 500 → 群聊轮核对不上就「没取到」，不交出重推的旧回答', async t => {
  const { serve, session } = await setup(t);
  serve.listStatus = 500;
  await answerThenKill(serve, session);
  assert.equal(session.client.seedFailed, true);
  serve.onPrompt = () => {
    serve.busy();
    serve.send('message.part.updated', { part: { id: 'prt_0', messageID: 'msg_old', type: 'text', text: '上一轮的回答 P-S3-33-20b8' } });
    serve.idle();
  };
  const receipt = await groupSend(session, '本轮的问题', 's1c');
  await until(() => session.history.get(receipt.turnId)?.status !== 'inProgress', '本轮落定', 6000);
  const outcome = await session.readOutcome(receipt.turnId);
  assert.notEqual(outcome.status, 'completed');
  assert.doesNotMatch(String(outcome.answerText || ''), /P-S3-33-20b8/);
});

test('复核 adc0b S1d：接回后空闲时 serve 重推上一轮的用户消息再报忙 → 不当成终端里新打的一问、不凭空多出一轮', async t => {
  const { serve, session } = await setup(t);
  await answerThenKill(serve, session);
  assert.equal(session.client.userMessages.has('msg_u1'), true, '旧用户消息已预读');
  const before = session.history.size, external = [];
  session.client.on('external-user-message', id => external.push(id));
  serve.send('message.updated', { info: { id: 'msg_u1', role: 'user', payload: { message: { content: '上一轮的问题' } } } });
  serve.busy();
  await wait(150);
  assert.deepEqual(external, []);
  assert.equal(session.history.size, before);
});

test('复核 adc0b S1e：接回时预读旧消息清单期间推来的旧事件不处理（会话编号预读完才设）', async t => {
  const { serve, session } = await setup(t);
  await answerThenKill(serve, session, { text: '旧用户话' });
  session.kill();
  let release;
  serve.listGate = new Promise(resolve => { release = resolve; });
  const storeDir = session.options.storeDir;
  const second = resumedSession(t, serve, storeDir);
  const starting = second.start();
  await until(() => serve.calls.some(c => c.path.endsWith('/message')), '正在预读');
  assert.notEqual(second.client.sessionId, SID, '预读期间还没设会话编号');
  serve.send('message.updated', { info: { id: 'msg_u1', role: 'user', payload: { message: { content: '旧用户话' } } } });
  await wait(30);
  assert.equal(second.client.unclaimedUser || '', '');
  serve.listGate = null;
  release();
  await starting;
  assert.equal(second.client.sessionId, SID);
  assert.equal(second.client.userMessages.has('msg_u1'), true);
});

test('复核 adc0b S4b：接回时预读旧消息清单期间点停止（取消启动）→ 启动按失败返回，不落成「已连接」', async t => {
  const { serve, session } = await setup(t);
  session.kill();
  let release;
  serve.listGate = new Promise(resolve => { release = resolve; });
  const second = resumedSession(t, serve, session.options.storeDir);
  const starting = second.start();
  await until(() => serve.calls.some(c => c.path.endsWith('/message')) && second.bootstrapping && second.runtime.connection === 'connecting', '正在预读');
  assert.deepEqual(await second.interrupt(), { ok: true, cancelledStart: true });
  serve.listGate = null;
  release();
  await assert.rejects(starting);
  assert.notEqual(second.runtime.connection, 'connected');
});

test('复核 9d3f P1_3：Hub 重启后接回、旧消息清单读不到 → 这条连接上同样布防，首轮重推的旧回答不交出', async t => {
  const { serve, session } = await setup(t);
  session.kill();
  serve.listStatus = 500;
  const second = resumedSession(t, serve, session.options.storeDir);
  await second.start();
  assert.equal(second.client.verifyAnswers, true);
  assert.equal(second.client.seedFailed, true);
  serve.onPrompt = () => {
    serve.busy();
    serve.send('message.part.updated', { part: { id: 'prt_0', messageID: 'msg_old_hub_restart', type: 'text', text: '重启前旧回答 P-S3-33-20b8' } });
    serve.idle();
  };
  const receipt = await groupSend(second, '重启后群聊第一问', 'p13');
  await until(() => second.history.get(receipt.turnId)?.status !== 'inProgress', '本轮落定', 6000);
  const outcome = await second.readOutcome(receipt.turnId);
  assert.notEqual(outcome.status, 'completed');
  assert.doesNotMatch(String(outcome.answerText || ''), /P-S3-33-20b8/);
});
