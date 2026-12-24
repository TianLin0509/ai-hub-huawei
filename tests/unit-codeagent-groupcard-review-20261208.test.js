'use strict';
// A 线（群聊 CodeAgent 卡片）全新审查（m14，2026-12-08）查出的问题：每条一个能抓住原缺陷的用例。
// 审查回执：D:\AIWork\20261206-hubh-gc-card\reviews\20261208-新审A-agy.md；探针改写自 D:\Temp\20261208-probe-A-agy.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { CodeAgentServeSession, SERVE_EXIT_INTERRUPTED, fillAnswerFromRecord } = require('../core/codeagent-serve-session');
const { transcriptTurnOutcome, createTranscriptTurnReader } = require('../core/codeagent-serve-client');
const { projectSlugOf } = require('../core/codeagent-transcript-dirs');

const SID = 'sess_review_a_1208';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(cond, label, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return;
    await wait(20);
  }
  throw new Error('等待超时：' + label);
}

class MiniServe extends EventEmitter {
  constructor() {
    super();
    this.streams = new Set();
    this.aborts = 0;
    this.abortIdleDelayMs = 150;
    this.onPrompt = () => {};
    this.server = http.createServer((req, res) => {
      // 进程被杀：连接直接断掉，什么都不回（真机按 PID 杀 serve）。
      if (this.dead) { req.socket.destroy(); return; }
      const url = new URL(req.url, 'http://127.0.0.1');
      // serve 活着但健康接口不应答（卡住）：留着请求不回，等客户端自己超时。
      if (this.hangHealth && url.pathname === '/api/v1/global/health') return;
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
        const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
        if (url.pathname === '/api/v2/event' && this.refuseEvents > 0) { this.refuseEvents -= 1; req.socket.destroy(); return; }
        if (url.pathname === '/api/v2/event') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"type":"server.connected","properties":{}}\n\n');
          this.streams.add(res);
          res.on('close', () => this.streams.delete(res));
          this.emit('sse-subscribed');
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/v2/session') return json(200, { id: SID, model: { providerID: 'w3', id: 'm1' } });
        if (req.method === 'GET' && url.pathname === `/api/v2/session/${SID}`) return json(200, { id: SID, model: { providerID: 'w3', id: 'm1' } });
        if (url.pathname.endsWith('/prompt_async')) { this.prompts = (this.prompts || 0) + 1; json(202, { messageID: 'msg-u-1' }); setImmediate(() => this.onPrompt(body)); return; }
        if (url.pathname.endsWith('/abort')) {
          this.aborts += 1;
          if (this.abortStatus) return json(this.abortStatus, { error: 'busy' });
          json(200, {});
          if (this.abortSilent) return; // 停止换来的状态事件落在断流的空档里，卡片收不到
          setTimeout(() => { this.send('session.error', { error: { name: 'MessageAbortedError', message: 'aborted' }, result: 'aborted' }); this.idle(); }, this.abortIdleDelayMs);
          return;
        }
        if (req.method === 'POST' && /^\/api\/v1\/permission\/[^/]+\/reply$/.test(url.pathname)) { this.permissionReplies = [...(this.permissionReplies || []), body]; return json(200, {}); }
        if (url.pathname === '/api/v2/config/providers') return json(200, { providers: [] });
        if (this.sessionStatus && url.pathname === '/api/v2/session/status') { this.statusAsks = (this.statusAsks || 0) + 1; return json(200, this.sessionStatus(this.statusAsks)); }
        json(404, {});
      });
    });
  }
  async start() {
    await new Promise(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.port = this.server.address().port;
    this.token = 'tok';
    this.url = `http://127.0.0.1:${this.port}`;
  }
  send(type, properties = {}) {
    const frame = `data: ${JSON.stringify({ type, properties: { sessionID: SID, ...properties } })}\n\n`;
    for (const stream of this.streams) stream.write(frame);
  }
  busy() { this.send('session.status', { status: { type: 'busy' } }); }
  idle() { this.send('session.status', { status: { type: 'idle' } }); this.send('session.idle', {}); }
  reply(text, msgId = 'msg-a-1') { this.send('message.part.updated', { part: { id: 'p_0', messageID: msgId, type: 'text', text } }); }
  dropStreams() { for (const stream of [...this.streams]) stream.destroy(); }
  async close() { this.dropStreams(); await new Promise(resolve => this.server.close(resolve)); }
}

function makeHost(serve, configDir) {
  const host = new EventEmitter();
  host.running = true;
  host.configDir = configDir;
  Object.defineProperty(host, 'port', { get: () => serve.port });
  Object.defineProperty(host, 'token', { get: () => serve.token });
  Object.defineProperty(host, 'url', { get: () => serve.url });
  host.ensure = async () => {};
  host.release = () => {};
  return host;
}

function transcriptFile(configDir, cwd) {
  const dir = path.join(configDir, 'projects', projectSlugOf(cwd));
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, SID + '.jsonl');
}
function writeTranscript(configDir, cwd, rows) {
  fs.writeFileSync(transcriptFile(configDir, cwd), rows.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8');
}
function appendTranscript(configDir, cwd, rows) {
  fs.appendFileSync(transcriptFile(configDir, cwd), rows.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8');
}

let seq = 0;
const iso = ts => new Date(ts || Date.now()).toISOString();
const userRow = (text, extra = {}) => ({ type: 'user', uuid: extra.uuid || 'u-' + (++seq), timestamp: iso(extra.ts), message: { role: 'user', content: text }, ...extra });
const answerRow = (text, stop = 'end_turn', extra = {}) => ({ type: 'assistant', uuid: extra.uuid || 'a-' + (++seq), timestamp: iso(extra.ts),
  message: { id: extra.msgId || 'm-' + (++seq), role: 'assistant', model: 'm1', content: [{ type: 'text', text }], stop_reason: stop }, ...extra });
const endMark = ts => ({ type: 'system', subtype: 'stop_hook_summary', timestamp: iso(ts) });

async function fixture(t, name, options = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'review-a-' + name + '-'));
  const serve = new MiniServe();
  await serve.start();
  const configDir = path.join(tmp, 'cfg'), cwd = path.join(tmp, 'cwd'), storeDir = path.join(tmp, 'store');
  fs.mkdirSync(cwd, { recursive: true });
  const host = makeHost(serve, configDir);
  const sessions = [];
  const make = (extra = {}) => {
    const session = new CodeAgentServeSession({ id: name + '-sess', kind: 'codeagent', cwd, host: extra.host || host, storeDir, recoverDelayMs: 20, ...options, ...extra });
    sessions.push(session);
    return session;
  };
  t.after(async () => {
    for (const session of sessions) { try { session.kill(); } catch {} }
    await serve.close();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  });
  return { tmp, serve, configDir, cwd, storeDir, host, make };
}

// ---------------------------------------------------------------- P0-3
test('P0-3 非群聊轮次 Hub 重启恢复照 main：后台通知续跑的回答不串进本轮', async t => {
  const f = await fixture(t, 'p03a');
  const session = f.make();
  f.serve.onPrompt = () => { f.serve.busy(); f.serve.reply('先查一下'); };
  const ack = await session.send('单会话普通问题');
  await until(() => session.runtime.submission?.status === 'accepted', '已受理');
  const now = Date.now();
  const rows = [
    userRow('单会话普通问题', { ts: now }),
    answerRow('单会话正确回答', 'end_turn', { ts: now + 10 }),
    endMark(now + 20),
    userRow('<task-notification><task-id>bg1</task-id><status>completed</status></task-notification>', { ts: now + 30 }),
    answerRow('后台任务续跑回答', 'end_turn', { ts: now + 40 }),
    endMark(now + 50),
  ];
  const main = transcriptTurnOutcome(rows.map(row => JSON.stringify(row)), { startedAt: now - 500, promptText: '单会话普通问题' });
  assert.deepEqual(main.blocks, ['单会话正确回答']);
  writeTranscript(f.configDir, f.cwd, rows);
  session.kill();
  const resumed = f.make({ host: makeHost(f.serve, f.configDir), resumeId: SID });
  await resumed.start();
  const outcome = await resumed.readOutcome(ack.turnId);
  assert.equal(outcome.status, 'completed');
  assert.doesNotMatch(outcome.text || '', /后台任务续跑回答/);
  assert.match(outcome.text || '', /单会话正确回答/);
});

test('P0-3 非群聊轮次 serve 退出后按记录补齐时提示「已按会话记录补齐」，不误报停在这里', async t => {
  const f = await fixture(t, 'p03b');
  const session = f.make();
  const notices = [];
  session.on('action-error', message => notices.push(message));
  f.serve.onPrompt = () => { f.serve.busy(); f.serve.reply('半句'); };
  await session.send('普通单会话serve退出问题');
  await until(() => session.runtime.submission?.status === 'accepted', '已受理');
  writeTranscript(f.configDir, f.cwd, [
    userRow('普通单会话serve退出问题', { ts: Date.now() }),
    answerRow('serve退出前已完整答完', 'end_turn', { ts: Date.now() + 10 }),
    endMark(Date.now() + 20),
  ]);
  f.host.emit('exit', new Error('CodeAgent serve 已退出'));
  await until(() => notices.length > 0, '恢复提示');
  assert.equal([...session.history.values()].at(-1)?.status, 'completed');
  assert.notEqual(notices[0], SERVE_EXIT_INTERRUPTED);
  assert.match(notices[0], /已按会话记录补齐/);
});

test('Hub 被强杀、盘上只存了半截正文：重开后按会话记录补成全文，不把半截和全文各显示一遍', async t => {
  const f = await fixture(t, 'cut-tail');
  const session = f.make();
  f.serve.onPrompt = () => { f.serve.busy(); f.serve.reply('第一段已经写到盘上，第二'); };
  const ack = await session.send('半截正文问题');
  await until(() => session.finalText().includes('第二'), '收到半截');
  const now = Date.now(), full = '第一段已经写到盘上，第二段没来得及写。';
  writeTranscript(f.configDir, f.cwd, [userRow('半截正文问题', { ts: now }), answerRow(full, 'end_turn', { ts: now + 10 }), endMark(now + 20)]);
  session.kill();
  const check = async () => {
    const resumed = f.make({ host: makeHost(f.serve, f.configDir), resumeId: SID });
    await resumed.start();
    assert.equal((await resumed.readOutcome(ack.turnId)).status, 'completed');
    assert.deepEqual(resumed.history.get(ack.turnId).items.filter(item => item.type === 'agentMessage').map(item => item.text), [full]);
    resumed.kill();
  };
  await check();
  await check(); // 再开一次：补齐的正文已存进历史库
});

test('按会话记录补正文：只补整轮最后那条半截，已存好的独立正文、群聊初稿、思考块前的正文都不动', () => {
  const fill = (rows, blocks, identity = false) => {
    const items = [{ id: 'u', type: 'userMessage' }, ...rows.map(([type, text], i) => ({ id: 'i' + i, type, text }))];
    fillAnswerFromRecord(items, blocks, { identity, idPrefix: 'r', now: 1 });
    return items.slice(1).map(item => [item.type, item.text]);
  };
  const say = text => ['agentMessage', text], think = text => ['reasoning', text], tool = ['acpTool', undefined];
  for (const identity of [false, true]) {
    assert.deepEqual(fill([say('全文的前半')], ['全文的前半和后半'], identity), [say('全文的前半和后半')]);
    // 第一段已存好、第二段一个字没收到，且第二段恰好以第一段开头
    assert.deepEqual(fill([say('总结')], ['总结', '总结与下一步'], identity), [say('总结'), say('总结与下一步')]);
    assert.deepEqual(fill([say('总结'), say('总结与')], ['总结', '总结与下一步'], identity), [say('总结'), say('总结与下一步')]);
    // 初稿被拦下后改写终稿：记录里只有终稿，初稿留着，半截终稿补全
    assert.deepEqual(fill([say('结论'), say('结论补充')], ['结论补充细节'], identity), [say('结论'), say('结论补充细节')]);
    // 半截后面还有思考块、或工具卡：不挪动，全文加在后面
    assert.deepEqual(fill([say('全文'), think('想')], ['全文后半'], identity), [say('全文'), think('想'), say('全文后半')]);
    assert.deepEqual(fill([say('全文'), tool], ['全文后半'], identity), [say('全文'), tool, say('全文后半')]);
    assert.deepEqual(fill([say('已完整')], ['已完整'], identity), [say('已完整')]);
    assert.deepEqual(fill([], ['全文'], identity), [say('全文')]);
  }
});

// ---------------------------------------------------------------- P0-4
const groupPrefix = '【群聊规则与背景】' + '这是一段超过两百字的公共群聊规则和上下文头部信息。'.repeat(12);

test('P0-4 群聊轮次收尾按身份认中断：2 秒内重发、提示头前 200 字相同时，上一轮的中断行不算到刚答完的这一轮', async t => {
  const f = await fixture(t, 'p04a');
  const session = f.make();
  const now = Date.now();
  writeTranscript(f.configDir, f.cwd, [
    userRow(groupPrefix + '\n## 用户\n第1轮问题', { uuid: 'u-old-1', ts: now - 1500 }),
    userRow('[Request interrupted by user]', { uuid: 'u-int-1', ts: now - 500 }),
  ]);
  f.serve.onPrompt = () => {
    f.serve.send('message.updated', { info: { id: 'msg-u-1', role: 'user', payload: { message: { content: groupPrefix + '\n## 用户\n第2轮完全不同的问题' } } } });
    f.serve.busy();
    f.serve.reply('第2轮完整且正确的回答', 'msg-a-2');
    setTimeout(() => f.serve.idle(), 60);
  };
  const ack = await session.send(groupPrefix + '\n## 用户\n第2轮完全不同的问题', { clientSubmissionId: 'att-p04-2', requireTranscriptIdentity: true });
  await until(() => !session.active, '本轮收尾');
  const turn = session.history.get(ack.turnId);
  assert.equal(turn.status, 'completed');
  assert.equal(turn.error ?? null, null);
});

test('P0-4 群聊轮次本轮自己的中断行（按绑定的 uuid）仍判中断', async t => {
  const f = await fixture(t, 'p04b');
  const session = f.make();
  f.serve.onPrompt = () => {
    f.serve.send('message.updated', { info: { id: 'msg-u-1', role: 'user', payload: { message: { content: '群聊本轮问题' } } } });
    f.serve.busy();
    f.serve.reply('写了一半', 'msg-a-3');
    const now = Date.now();
    appendTranscript(f.configDir, f.cwd, [
      userRow('群聊本轮问题', { uuid: 'msg-u-1', ts: now }),
      answerRow('写了一半', 'tool_use', { ts: now + 5 }),
      userRow('[Request interrupted by user]', { uuid: 'u-int-2', ts: now + 10 }),
    ]);
    setTimeout(() => f.serve.idle(), 60);
  };
  writeTranscript(f.configDir, f.cwd, []);
  const ack = await session.send('群聊本轮问题', { clientSubmissionId: 'att-p04b', requireTranscriptIdentity: true });
  await until(() => !session.active, '本轮收尾');
  assert.equal(session.history.get(ack.turnId).status, 'interrupted');
});

// ---------------------------------------------------------------- P0-2
test('P0-2 卡片成员 deny 自检失败抛 SERVE_HANDOVER 时，群聊发送等改回终端落定后再发，不抢先判成改道失败', async t => {
  const f = await fixture(t, 'p02');
  const { SessionManager } = require('../core/session-manager');
  const groupChatWatcher = require('../core/group-chat-watcher');
  const manager = new SessionManager();
  let resolveSelfcheck;
  const selfcheck = new Promise(resolve => { resolveSelfcheck = resolve; });
  const driver = f.make({ permissionGate: async () => ({ decision: 'allow' }),
    beforeSend: async () => ((await selfcheck) === 'ok' ? '' : 'Hub 还没确认卡片方式的禁用规则生效') });
  await driver.start();
  const id = 'p02-sess';
  const info = { id, kind: 'codeagent', cwd: f.cwd, runtimeBackend: 'acp', codeagentRunMode: 'serve', codeagentMemberCard: true };
  manager.sessions.set(id, { info, pty: driver, pendingTimers: [] });
  manager._wireGuardSwitchTransit?.(id, driver, info);
  const delivered = [];
  driver.on('serve-fallback', () => {
    manager._beginServeFallback(id, info);
    // 改建终端要一会儿：旧对象收尾后，同 ID 的终端会话接上。
    setTimeout(() => {
      const native = { isCliProvider: false, async send(text, options) { delivered.push({ text, options }); return { ok: true, sendStatus: 'ok', mode: 'pty' }; } };
      manager.sessions.set(id, { info: { ...info, codeagentRunMode: 'pty', codeagentMemberCard: false }, pty: native, pendingTimers: [] });
      manager.endServeFallback(id, true);
    }, 80);
  });
  // 与 session-manager._memberCardSelfcheck 一致：结论不是「生效」就请卡片改回终端。
  selfcheck.then(verdict => { if (verdict !== 'ok') void driver.guardFallback('自检失败', 'deny-drift'); });
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  groupChatWatcher.init({ sessionManager: manager });
  const sending = groupChatWatcher.sendToPty(id, '你好', 'codeagent', { clientSubmissionId: 'att-p02', metadata: { attemptId: 'att-p02' } });
  await wait(10);
  resolveSelfcheck('broken');
  const result = await sending;
  assert.notEqual(result?.error, 'card-fallback-failed', JSON.stringify(result));
  assert.equal(result?.ok, true);
  assert.equal(delivered.length, 1, '改回终端后原文发出一次');
  assert.equal(manager.serveFallbackPending(id), false);
});

test('守卫成员发送前事件流断了：群聊这条等改回终端后由终端发，恰好一次，旧后台一条没收到', async t => {
  const f = await fixture(t, 'handover-once');
  const { SessionManager } = require('../core/session-manager'), groupChatWatcher = require('../core/group-chat-watcher');
  const manager = new SessionManager(), driver = f.make({ permissionGate: async () => ({ decision: 'allow' }), guardAbortWaitMs: 2000 });
  await driver.start();
  const id = 'handover-once', info = { id, kind: 'codeagent', cwd: f.cwd, runtimeBackend: 'acp', codeagentRunMode: 'serve', codeagentMemberCard: true }, delivered = [];
  manager.sessions.set(id, { info, pty: driver, pendingTimers: [] });
  manager._wireGuardSwitchTransit(id, driver, info);
  driver.on('serve-fallback', () => {
    manager._beginServeFallback(id, info);
    setTimeout(() => {
      const native = { isCliProvider: false, async send(text) { delivered.push(text); return { ok: true, sendStatus: 'ok', mode: 'pty' }; } };
      manager.sessions.set(id, { info: { ...info, codeagentRunMode: 'pty', codeagentMemberCard: false }, pty: native, pendingTimers: [] });
      manager.endServeFallback(id, true);
    }, 80);
  });
  const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; });
  groupChatWatcher.init({ sessionManager: manager });
  f.serve.refuseEvents = 1;
  const result = await groupChatWatcher.sendToPty(id, '群里派的活', 'codeagent', { clientSubmissionId: 'att-once', metadata: { attemptId: 'att-once' } });
  await wait(300);
  assert.equal(result?.ok, true, JSON.stringify(result)); assert.deepEqual(delivered, ['群里派的活']); assert.equal(f.serve.prompts || 0, 0);
});

test('P0-2 守卫改回终端被挡住（serve 没确认停下）时结束过渡态：等待的消息按未发出结算，不永远挂着', async t => {
  const f = await fixture(t, 'p02b');
  const { SessionManager } = require('../core/session-manager');
  const manager = new SessionManager();
  const driver = f.make({ permissionGate: async () => ({ decision: 'allow' }), guardAbortWaitMs: 300 });
  await driver.start();
  const id = 'p02b-sess';
  const info = { id, kind: 'codeagent', cwd: f.cwd, runtimeBackend: 'acp', codeagentRunMode: 'serve', codeagentMemberCard: true };
  manager.sessions.set(id, { info, pty: driver, pendingTimers: [] });
  manager._wireGuardSwitchTransit?.(id, driver, info);
  driver.stopServeTurn = async () => false;
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  const switching = driver.guardFallback('守卫出错', 'guard-error');
  assert.equal(manager.serveFallbackPending(id), true, '开始改回终端时同步挂上过渡态');
  const waiting = manager.waitServeFallback(id, { timeoutMs: 5000 });
  await switching;
  assert.equal(await waiting, false, '被挡住：等待方立刻得到「没改成」');
  assert.equal(manager.serveFallbackPending(id), false);
});

test('P0-2 接线：建 CodeAgent serve 卡片时就挂上守卫改道的过渡态', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.match(src, /if \(isCodeAgentServe\) this\._wireGuardSwitchTransit\(id, ptyProcess, info\);/);
});

// ---------------------------------------------------------------- P0-1
// 守卫成员（permissionGate）断线的规则：
//   serve 进程已退出 → 不改回终端，起新 serve 接回原对话，按用户消息 uuid 从会话记录收尾这一轮；
//   serve 还活着、只是事件流断了 → 守卫要求改回终端：先按 uuid 从会话记录抢救已答完的回答并收尾，再停 serve、改道；
//   任何提前返回都清掉群聊「正在恢复」标记；serve 已退出时停 serve 算已停下，不卡在待切换。
const groupPrompt = (serve, text) => () => {
  serve.send('message.updated', { info: { id: 'msg-u-1', role: 'user', payload: { message: { content: text } } } });
  serve.busy();
  serve.reply('前半句');
};

test('P0-1 守卫成员 serve 被杀：不卡在待切换，重连后按 uuid 从会话记录收尾，之后照常能发', async t => {
  const f = await fixture(t, 'p01a');
  f.host.ensure = async () => { f.host.running = true; };
  const session = f.make({ permissionGate: async () => ({ decision: 'allow' }), guardAbortWaitMs: 300, groupRecoveryRecordIdleMs: 3000, groupRecoveryTentativeMs: 200 });
  let blocked = 0, fellBack = 0;
  session.on('guard-switch-blocked', () => { blocked++; });
  session.on('serve-fallback', () => { fellBack++; });
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  f.serve.onPrompt = groupPrompt(f.serve, '群聊问题1');
  const ack = await session.send('群聊问题1', { clientSubmissionId: 'att-p01a', requireTranscriptIdentity: true });
  await until(() => session.history.get(ack.turnId)?.userMessageIds?.includes('msg-u-1'), '绑定 uuid');
  writeTranscript(f.configDir, f.cwd, [userRow('群聊问题1', { uuid: 'msg-u-1' }), answerRow('完整记录回答'), endMark()]);
  f.host.running = false;
  f.host.emit('exit', new Error('CodeAgent serve 已退出'));
  await until(() => session.history.get(ack.turnId)?.status === 'completed' && !session.groupRecoveryPending, '按记录收尾', 8000);
  assert.equal(blocked, 0, '不卡在待切换');
  assert.equal(fellBack, 0, 'serve 已退出不必改回终端');
  assert.equal(session.guardPendingSwitch ?? null, null);
  assert.match((await session.readOutcome(ack.turnId)).answerText, /完整记录回答/);
  f.serve.onPrompt = () => { f.serve.busy(); f.serve.reply('第二句的回答'); setTimeout(() => f.serve.idle(), 30); };
  const next = await session.send('下一句');
  assert.equal(next.ok !== false, true, '之后照常能发');
});

test('P0-1 守卫成员事件流断了、serve 还活着：先按 uuid 抢救已答完的回答收尾，再改回终端，恢复标记清掉', async t => {
  const f = await fixture(t, 'p01b');
  const session = f.make({ permissionGate: async () => ({ decision: 'allow' }), guardAbortWaitMs: 1500 });
  let fallback = null;
  session.on('serve-fallback', event => { fallback = event; });
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  f.serve.onPrompt = groupPrompt(f.serve, '群聊问题2');
  const ack = await session.send('群聊问题2', { clientSubmissionId: 'att-p01b', requireTranscriptIdentity: true });
  await until(() => session.history.get(ack.turnId)?.userMessageIds?.includes('msg-u-1'), '绑定 uuid');
  writeTranscript(f.configDir, f.cwd, [userRow('群聊问题2', { uuid: 'msg-u-1' }), answerRow('断流前已经写完的回答'), endMark()]);
  f.serve.dropStreams();
  await until(() => fallback !== null, '改回终端', 5000);
  const turn = session.history.get(ack.turnId);
  assert.equal(turn.status, 'completed', '已答完的这一轮按记录收尾，不按中断丢掉');
  assert.match((await session.readOutcome(ack.turnId)).answerText, /断流前已经写完的回答/);
  assert.equal(fallback.guardReason, 'disconnect');
  assert.equal(session.groupRecoveryPending, false);
});

test('P0-1 守卫成员事件流断了、记录里还没答完：照守卫规则停下并按中断收尾、改回终端，恢复标记清掉', async t => {
  const f = await fixture(t, 'p01c');
  const session = f.make({ permissionGate: async () => ({ decision: 'allow' }), guardAbortWaitMs: 1500 });
  let fallback = null;
  session.on('serve-fallback', event => { fallback = event; });
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  f.serve.onPrompt = groupPrompt(f.serve, '群聊问题3');
  const ack = await session.send('群聊问题3', { clientSubmissionId: 'att-p01c', requireTranscriptIdentity: true });
  await until(() => session.history.get(ack.turnId)?.userMessageIds?.includes('msg-u-1'), '绑定 uuid');
  writeTranscript(f.configDir, f.cwd, [userRow('群聊问题3', { uuid: 'msg-u-1' }), answerRow('还在写', 'tool_use')]);
  f.serve.dropStreams();
  await until(() => fallback !== null, '改回终端', 5000);
  assert.equal(session.history.get(ack.turnId).status, 'interrupted');
  assert.equal(session.groupRecoveryPending, false);
  assert.ok(f.serve.aborts >= 1, '改道前先请 serve 停下');
});

test('P0-1 serve 已退出时请停 serve 算已停下，守卫改道不卡在待切换', async t => {
  const f = await fixture(t, 'p01d');
  const session = f.make({ permissionGate: async () => ({ decision: 'allow' }) });
  await session.start();
  session.client.closed = true;
  f.host.running = false;
  assert.equal(await session.stopServeTurn(), true);
  f.host.running = true;
  assert.equal(await session.stopServeTurn(), false, 'serve 还在、只是连接关了：确认不了');
});

// ---------------------------------------------------------------- P1-1 / P1-4（读取器）
const readGroup = (rows, ids = ['u-gc-1']) => {
  const reader = createTranscriptTurnReader({ startedAt: Date.now() - 60_000, promptText: '群聊问题', userMessageIds: ids, requireTranscriptIdentity: true, uuidOnly: true });
  for (const row of rows) reader.addLine(JSON.stringify(row));
  return reader.read();
};

test('P1-1 群聊读取器：本轮之后的后台任务通知续跑算下一轮，不串进本轮、也不让本轮挂成进行中', () => {
  const now = Date.now();
  const rows = [
    userRow('群聊问题', { uuid: 'u-gc-1', ts: now }),
    answerRow('群聊正确回答', 'end_turn', { ts: now + 10 }),
    endMark(now + 20),
    userRow('<task-notification><task-id>bg</task-id></task-notification>', { ts: now + 30 }),
  ];
  const before = readGroup(rows);
  assert.equal(before.outcome.status, 'completed', '续跑还没出回答：本轮照样已答完');
  assert.equal(before.outcome.answerText, '群聊正确回答');
  assert.equal(before.outcome.tentative, undefined, '后面已经开始下一轮：不用再等确认');
  const after = readGroup([...rows, answerRow('后台任务续跑回答', 'end_turn', { ts: now + 40 }), endMark(now + 50)]);
  assert.equal(after.outcome.answerText, '群聊正确回答', '续跑的回答不拼进本轮');
  assert.deepEqual(after.outcome.blocks, ['群聊正确回答']);
});

test('P1-4 群聊读取器：最后一行是没有正文的终态、后面还没写答完标记时按进行中，写了标记才收尾', () => {
  const now = Date.now();
  const empty = { type: 'assistant', uuid: 'a-empty', timestamp: iso(now + 10), message: { id: 'm-empty', role: 'assistant', model: 'm1', content: [], stop_reason: 'end_turn' } };
  const ask = userRow('群聊问题', { uuid: 'u-gc-1', ts: now });
  assert.equal(readGroup([ask, empty]).outcome.status, 'running');
  const marked = readGroup([ask, empty, endMark(now + 20)]).outcome;
  assert.equal(marked.status, 'completed');
});

// ---------------------------------------------------------------- P1-2
test('P1-2 serve 退出后第一次重连读到待确认的终点：不当场按初稿收尾，进按记录核对等确认，期间 Stop hook 拦下就等拦下后的回答', async t => {
  const f = await fixture(t, 'p12', { groupRecoveryTentativeMs: 600, groupRecoveryRecordIdleMs: 5000 });
  const session = f.make();
  f.serve.onPrompt = () => {
    f.serve.send('message.updated', { info: { id: 'msg-u-1', role: 'user', payload: { message: { content: '待确认问题' } } } });
    f.serve.busy();
    f.serve.reply('初稿');
  };
  const ack = await session.send('待确认问题', { clientSubmissionId: 'att-p12', requireTranscriptIdentity: true });
  await until(() => session.history.get(ack.turnId)?.userMessageIds?.includes('msg-u-1'), '绑定 uuid');
  const now = Date.now();
  writeTranscript(f.configDir, f.cwd, [userRow('待确认问题', { uuid: 'msg-u-1', ts: now }), answerRow('初稿（将被Stop hook拦下）', 'end_turn', { ts: now + 10 }), endMark(now + 20)]);
  let entered = false;
  session.on('group-recovery', () => { if (session.groupRecoveryRecordTurnId === ack.turnId) entered = true; });
  f.host.emit('exit', new Error('CodeAgent serve 已退出'));
  await until(() => entered, '进入按记录核对', 3000);
  assert.equal(session.history.get(ack.turnId).status, 'inProgress', '待确认：不当场收尾');
  appendTranscript(f.configDir, f.cwd, [userRow('Stop hook feedback:\n再检查一遍', { uuid: 'fb-1', isMeta: true, ts: now + 30 }),
    answerRow('拦下后的最终回答', 'end_turn', { ts: now + 40 }), endMark(now + 50)]);
  await until(() => session.history.get(ack.turnId)?.status === 'completed', '确认后收尾', 5000);
  assert.match((await session.readOutcome(ack.turnId)).answerText, /拦下后的最终回答$/);
});

// ---------------------------------------------------------------- P2-1
test('P2-1 CodeAgent 带前缀的 429 / 503 / 401 分别认成限流、服务不可用、鉴权失效，不再笼统成「本轮异常结束」', () => {
  const { classifyProviderFailure } = require('../core/groupchat-attempt-protocol');
  const code = reason => classifyProviderFailure({ reason, force: true }).code;
  assert.equal(code('CodeAgent 拒绝了这条消息：429 Too Many Requests'), 'rate_limited');
  assert.equal(code('API Error: 429 rate limit exceeded'), 'rate_limited');
  assert.equal(code('CodeAgent 拒绝了这条消息：503 Service Unavailable'), 'provider_unavailable');
  assert.equal(code('API Error: 502 Bad Gateway'), 'provider_unavailable');
  assert.equal(code('CodeAgent 拒绝了这条消息：401 Unauthorized'), 'auth_required');
  assert.equal(code('CodeAgent 拒绝了这条消息：400 tool_use ids must be unique'), 'provider_error', '其他错误照旧');
  assert.equal(classifyProviderFailure({ reason: 'CodeAgent 拒绝了这条消息：429 Too Many Requests', force: true }).summary, '请求触发限流');
});

// ---------------------------------------------------------------- 增量 8d107edec 复核（m14）
test('8d107-1 Stop hook 拦下：群聊回答只取拦下后的那段，与卡片 blocks 完全一致', () => {
  const now = Date.now();
  const rows = [
    userRow('群聊问题', { uuid: 'u-gc-1', ts: now }),
    answerRow('初稿：看起来没问题，不用测', 'end_turn', { ts: now + 10 }),
    endMark(now + 11),
    userRow('Stop hook feedback:\n还没跑测试', { uuid: 'fb-1', isMeta: true, ts: now + 12 }),
    answerRow('抱歉，补跑测试后发现 2 个失败', 'end_turn', { ts: now + 20 }),
    endMark(now + 21),
  ];
  const { outcome } = readGroup(rows);
  assert.deepEqual(outcome.blocks, ['抱歉，补跑测试后发现 2 个失败']);
  assert.equal(outcome.answerText, '抱歉，补跑测试后发现 2 个失败');
});

test('8d107-2 本轮已答完、后台通知续跑又被停下：本轮照样按已答完收尾，不反判成中断', () => {
  const now = Date.now();
  const rows = [
    userRow('群聊问题', { uuid: 'u-gc-1', ts: now }),
    answerRow('本轮已完成回答', 'end_turn', { uuid: 'd1', ts: now + 10 }),
    endMark(now + 11),
    userRow('<task-notification><task-id>bg</task-id></task-notification>', { ts: now + 20 }),
    answerRow('续跑在跑工具', 'tool_use', { ts: now + 30 }),
    userRow('[Request interrupted by user]', { uuid: 'p2', ts: now + 40 }),
  ];
  const { outcome } = readGroup(rows);
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.id, 'd1');
  assert.equal(outcome.answerText, '本轮已完成回答');
  const interruptedFirst = readGroup([rows[0], answerRow('写到一半', 'tool_use', { ts: now + 5 }), userRow('[Request interrupted by user]', { uuid: 'p1', ts: now + 6 }), ...rows.slice(3)]);
  assert.equal(interruptedFirst.outcome.status, 'interrupted', '本轮自己先被停下：照样判中断');
});

// 下面三条不加速：用默认的 5 秒待确认间隔。
async function exitDuringGroupTurn(t, name, text) {
  const f = await fixture(t, name);
  const session = f.make();
  f.serve.onPrompt = () => {
    f.serve.send('message.updated', { info: { id: 'msg-u-1', role: 'user', payload: { message: { content: text } } } });
    f.serve.busy();
    f.serve.reply('初稿');
  };
  const ack = await session.send(text, { clientSubmissionId: 'att-' + name, requireTranscriptIdentity: true });
  await until(() => session.history.get(ack.turnId)?.userMessageIds?.includes('msg-u-1'), '绑定 uuid');
  return { f, session, ack };
}

test('8d107-3A 不加速：serve 退出后第一次重连读到待确认的初稿，5 秒内不收尾', async t => {
  const { f, session, ack } = await exitDuringGroupTurn(t, 'r3a', '测试恢复');
  writeTranscript(f.configDir, f.cwd, [userRow('测试恢复', { uuid: 'msg-u-1' }), answerRow('初稿'), endMark()]);
  const at = Date.now();
  f.host.emit('exit', new Error('CodeAgent serve 已退出'));
  await until(() => session.groupRecoveryRecordTurnId === ack.turnId, '进入按记录核对');
  await wait(1500);
  assert.equal(session.history.get(ack.turnId).status, 'inProgress', '还在 5 秒待确认里');
  await until(() => session.history.get(ack.turnId)?.status === 'completed', '确认后收尾', 9000);
  assert.ok(Date.now() - at >= 4500, '等满待确认间隔');
});

test('8d107-3B 不加速：待确认窗口里再次断线，不锁死在初稿，拿到拦下后的回答', async t => {
  const { f, session, ack } = await exitDuringGroupTurn(t, 'r3b', '测试断线');
  writeTranscript(f.configDir, f.cwd, [userRow('测试断线', { uuid: 'msg-u-1' })]);
  f.host.emit('exit', new Error('CodeAgent serve 已退出'));
  await until(() => session.groupRecoveryRecordTurnId === ack.turnId, '进入按记录核对');
  appendTranscript(f.configDir, f.cwd, [answerRow('未确认的初稿'), endMark()]);
  await wait(150);
  f.serve.dropStreams();
  await wait(1000);
  assert.equal(session.history.get(ack.turnId).status, 'inProgress', '二次断线不当场按初稿收尾');
  appendTranscript(f.configDir, f.cwd, [userRow('Stop hook feedback:\n再检查一遍', { uuid: 'fb-1', isMeta: true }), answerRow('拦下后的最终回答'), endMark()]);
  await until(() => session.history.get(ack.turnId)?.status === 'completed', '确认后收尾', 12000);
  assert.equal((await session.readOutcome(ack.turnId)).answerText, '拦下后的最终回答');
  await until(() => !session.groupRecoveryPending, '之后照常重连', 5000);
});

test('8d107-3C 不加速：待确认窗口里终端来了新提问，已落盘的回答照样收尾，不抹成中断', async t => {
  const { f, session, ack } = await exitDuringGroupTurn(t, 'r3c', '旧问题');
  writeTranscript(f.configDir, f.cwd, [userRow('旧问题', { uuid: 'msg-u-1' })]);
  f.host.emit('exit', new Error('CodeAgent serve 已退出'));
  await until(() => session.groupRecoveryRecordTurnId === ack.turnId, '进入按记录核对');
  appendTranscript(f.configDir, f.cwd, [answerRow('旧轮已经完整答完的正文'), endMark()]);
  await wait(300);
  f.serve.send('message.updated', { info: { id: 'ext-user-2', role: 'user', payload: { message: { role: 'user', content: '终端里新发一句' } } } });
  await until(() => !session.groupRecoveryPending && session.history.get(ack.turnId)?.status !== 'inProgress', '新提问后收尾', 3000);
  assert.equal(session.history.get(ack.turnId).status, 'completed');
  assert.equal((await session.readOutcome(ack.turnId)).answerText, '旧轮已经完整答完的正文');
});

// ---------------------------------------------------------------- 复核 bc52d0786（m14）
test('edge_1 镜像目录没建起来：建好会话的同一拍里发消息，也等改回终端落定后再发', async t => {
  const f = await fixture(t, 'edge1');
  const { SessionManager } = require('../core/session-manager');
  const groupChatWatcher = require('../core/group-chat-watcher');
  const manager = new SessionManager();
  const driver = f.make({ permissionGate: async () => ({ decision: 'allow' }) });
  const id = 'edge1-sess';
  const info = { id, kind: 'codeagent', cwd: f.cwd, runtimeBackend: 'acp', codeagentRunMode: 'serve', codeagentMemberCard: true };
  // 与 session-manager 建会话时一致：先挡住启动、改道排到下一拍，再接线、登记会话。
  const why = '镜像用户目录没建起来（测试），这名成员改用终端方式运行（终端方式有守卫）';
  driver.startBlockedReason = why;
  setTimeout(() => { void driver.guardFallback(why, 'member-mirror'); }, 0);
  manager._wireGuardSwitchTransit(id, driver, info);
  manager.sessions.set(id, { info, pty: driver, pendingTimers: [] });
  const delivered = [];
  driver.on('serve-fallback', () => {
    manager._beginServeFallback(id, info);
    setTimeout(() => {
      const native = { isCliProvider: false, async send(text, options) { delivered.push({ text, options }); return { ok: true, sendStatus: 'ok', mode: 'pty' }; } };
      manager.sessions.set(id, { info: { ...info, codeagentRunMode: 'pty', codeagentMemberCard: false }, pty: native, pendingTimers: [] });
      manager.endServeFallback(id, true);
    }, 60);
  });
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  groupChatWatcher.init({ sessionManager: manager });
  const result = await groupChatWatcher.sendToPty(id, '你好', 'codeagent', { clientSubmissionId: 'att-edge1', metadata: { attemptId: 'att-edge1' } });
  assert.notEqual(result?.error, 'card-fallback-failed', JSON.stringify(result));
  assert.equal(result?.ok, true);
  assert.equal(delivered.length, 1);
});

test('edge_3 守卫已判 serve 不安全、等着切终端时 serve 退出：不重连回去，直接改回终端', async t => {
  const f = await fixture(t, 'edge3');
  let ensures = 0;
  f.host.ensure = async () => { ensures++; f.host.running = true; };
  const session = f.make({ permissionGate: async () => ({ decision: 'allow' }), guardAbortWaitMs: 300 });
  await session.start();
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  let fallback = null;
  session.on('serve-fallback', event => { fallback = event; });
  // 守卫判出一步没经过守卫的操作，但 serve 没确认停下：挡在「待切换」。
  const stop = session.stopServeTurn;
  session.stopServeTurn = async () => false;
  await session.guardFallback('守卫没拦住一步危险操作', 'bypass');
  session.stopServeTurn = stop;
  assert.ok(session.guardPendingSwitch, '待切换');
  const before = ensures;
  f.host.running = false;
  f.host.emit('exit', new Error('CodeAgent serve 已退出'));
  await until(() => fallback !== null, '改回终端', 3000);
  await wait(100);
  assert.equal(ensures, before, '没有重连回不安全的 serve');
  assert.equal(fallback.guardReason, 'bypass');
  assert.equal(session.guardPendingSwitch ?? null, null);
  assert.equal(session.groupRecoveryPending ?? false, false);
});

// ---------------------------------------------------------------- 真机 G3（负责人 #594）：守卫成员空闲时 serve 被杀，之后再发
// 真机按 PID 杀 serve：事件流先断（transport-disconnect，连接还没标关），宿主随后报退出；Hub 之后起新 serve。
async function killServeWhileIdle(f, { gapMs = 300 } = {}) {
  f.serve.dead = true;
  f.serve.dropStreams();
  await wait(gapMs);
  f.host.running = false;
  f.host.emit('exit', new Error('CodeAgent serve 已退出'));
}
function reviveOnEnsure(f) {
  let ensures = 0;
  f.host.ensure = async () => { ensures++; f.serve.dead = false; f.host.running = true; };
  return () => ensures;
}

for (const deniedFirst of [false, true]) test(`G3 守卫成员${deniedFirst ? '（有一轮写操作被拦过）' : ''}空闲时 serve 被杀：之后群发能送达，不卡在「正在…」`, async t => {
  const f = await fixture(t, deniedFirst ? 'g3b' : 'g3a');
  const ensures = reviveOnEnsure(f);
  const decisions = [];
  const session = f.make({ permissionGate: async request => { decisions.push(request.toolName); return request.toolName === 'Write' || request.toolName === 'Edit'
    ? { decision: 'deny', reason: '只读成员不能写文件' } : { decision: 'allow' }; }, guardNoLeader: true, guardAbortWaitMs: 800 });
  const events = [];
  for (const name of ['serve-fallback', 'guard-switch-blocked']) session.on(name, event => events.push(name + ':' + (event?.guardReason || '')));
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  f.serve.onPrompt = () => {
    f.serve.busy();
    if (deniedFirst) f.serve.send('permission.asked', { id: 'perm_w', permission: 'edit', metadata: { filepath: 'a.md' }, tool: { callID: 'call-w' } });
    f.serve.reply('第一轮回答');
    setTimeout(() => f.serve.idle(), 80);
  };
  await session.send('第一轮');
  await until(() => !session.active, '第一轮答完');
  await killServeWhileIdle(f);
  await wait(300);
  f.serve.onPrompt = () => { f.serve.busy(); f.serve.reply('serve 重启后的回答', 'msg-a-2'); setTimeout(() => f.serve.idle(), 30); };
  const sending = session.send('serve 死后的下一条').then(r => ({ ok: true, r }), e => ({ ok: false, e }));
  const outcome = await Promise.race([sending, wait(6000).then(() => ({ timeout: true }))]);
  const diag = JSON.stringify({ outcome: outcome.timeout ? 'timeout' : outcome.ok ? 'sent' : String(outcome.e?.message || outcome.e), events, ensures: ensures(),
    guardPendingSwitch: !!session.guardPendingSwitch, guardReleased: !!session.guardReleased, fellBack: !!session.fellBack, active: !!session.active, decisions });
  assert.ok(!outcome.timeout, '不能一直停在进行中：' + diag);
  // serve 是被杀的（不是事件流断了、serve 还活着）：起新 serve 接回原对话送达，不改回终端。
  assert.ok(outcome.ok, '自动起新 serve 并送达：' + diag);
  assert.ok(!events.some(e => e.startsWith('serve-fallback')), '不走改回终端：' + diag);
  assert.ok(ensures() >= 1, '起了新 serve：' + diag);
  await until(() => !session.active, '第二条答完', 5000);
  assert.match(String([...session.history.values()].at(-1)?.items?.map(i => i.text).join('') || ''), /serve 重启后的回答/, diag);
});

// ---------------------------------------------------------------- 复核 e21639fc3（m14，负责人 #631）
const gated = { permissionGate: async () => ({ decision: 'allow' }), guardNoLeader: true, guardAbortWaitMs: 300 };
function trackGuardEvents(session) {
  const events = [];
  for (const name of ['serve-fallback', 'guard-switch-start', 'guard-switch-blocked']) session.on(name, event => events.push(name + ':' + (event?.guardReason || '')));
  return events;
}
async function firstRound(f, session) {
  f.serve.onPrompt = () => { f.serve.busy(); f.serve.reply('第一轮回答'); setTimeout(() => f.serve.idle(), 30); };
  await session.send('第一轮');
  await until(() => !session.active, '第一轮答完');
}
function quiet(t) { const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; }); }

test('复核 P0 G3 空档：serve 被杀、宿主还没报退出时群发进来，等宿主报退出起新 serve 后送达，不卡在待切换', async t => {
  quiet(t);
  const f = await fixture(t, 'rv-p0a', gated);
  const ensures = reviveOnEnsure(f);
  const session = f.make();
  const events = trackGuardEvents(session);
  await firstRound(f, session);
  f.serve.dead = true;
  f.serve.dropStreams();
  await wait(120);
  f.serve.onPrompt = () => { f.serve.busy(); f.serve.reply('空档里那条的回答', 'msg-a-2'); setTimeout(() => f.serve.idle(), 30); };
  const sending = session.send('空档期发的消息').then(r => ({ ok: true, r }), e => ({ ok: false, e }));
  await wait(280);
  f.host.running = false;
  f.host.emit('exit', new Error('CodeAgent serve 已退出'));
  const outcome = await Promise.race([sending, wait(6000).then(() => ({ timeout: true }))]);
  const diag = JSON.stringify({ outcome: outcome.timeout ? 'timeout' : outcome.ok ? 'sent' : String(outcome.e?.message || outcome.e), events, ensures: ensures(), pending: !!session.guardPendingSwitch });
  assert.ok(outcome.ok, '空档里的消息等重连后送达：' + diag);
  assert.equal(session.guardPendingSwitch ?? null, null, diag);
  assert.ok(ensures() >= 1, diag);
  assert.deepEqual(events, [], diag);
  await until(() => !session.active, '空档那条答完', 5000);
});

test('复核 P0 守卫底线：serve 活着、事件流断了、健康接口卡住时群发进来，不投给旧 serve，等确认后按改道未发出', async t => {
  quiet(t);
  const f = await fixture(t, 'rv-p0b', { ...gated, serveExitWaitMs: 300 });
  reviveOnEnsure(f);
  const session = f.make();
  const events = trackGuardEvents(session);
  await firstRound(f, session);
  const before = f.serve.prompts;
  f.serve.hangHealth = true;
  f.serve.dropStreams();
  await wait(150);
  f.serve.onPrompt = () => { f.serve.busy(); f.serve.reply('旧 serve 又跑了一轮'); };
  const outcome = await Promise.race([session.send('断流期间的新消息').then(r => ({ ok: true, r }), e => ({ ok: false, e })), wait(6000).then(() => ({ timeout: true }))]);
  const diag = JSON.stringify({ outcome: outcome.timeout ? 'timeout' : outcome.ok ? 'sent' : String(outcome.e?.message || outcome.e), events, prompts: f.serve.prompts - before });
  assert.equal(f.serve.prompts - before, 0, '不投给失信的旧 serve：' + diag);
  assert.ok(!outcome.timeout && !outcome.ok && outcome.e?.notSent === true, '按未发出结算，交给改道后的终端：' + diag);
  assert.ok(events.includes('serve-fallback:disconnect'), diag);
});

test('复核 P1-1 确认断开期间别的守卫路径已在改道：不重复改道、不把越过原因覆盖成断开', async t => {
  quiet(t);
  const f = await fixture(t, 'rv-p11', { ...gated, serveExitWaitMs: 400 });
  reviveOnEnsure(f);
  const session = f.make();
  const events = trackGuardEvents(session);
  await firstRound(f, session);
  f.serve.hangHealth = true;
  f.serve.abortStatus = 503;
  f.serve.dropStreams();
  await wait(100);
  await session.guardFallback('危险操作未拦住', 'bypass');
  assert.equal(session.guardPendingSwitch?.guardReason, 'bypass');
  await wait(2200);
  const diag = JSON.stringify({ events, reason: session.guardPendingSwitch?.guardReason });
  assert.equal(events.filter(e => e.startsWith('guard-switch-start')).length, 1, '只改道一次：' + diag);
  assert.equal(session.guardPendingSwitch?.guardReason, 'bypass', '原因保持越过：' + diag);
});

test('复核 P1-2 回答中途 serve 被杀：确认断开交棒给重连时不提前清掉「正在恢复」标记', async t => {
  quiet(t);
  const drops = [];
  for (const gapMs of [95, 100, 105, 195, 200, 205]) {
    const f = await fixture(t, 'rv-p12-' + gapMs, gated);
    reviveOnEnsure(f);
    const session = f.make();
    const trace = [];
    session.on('group-recovery', () => trace.push({ pending: !!session.groupRecoveryPending, recovering: !!session.recovering, closed: !!session.client?.closed }));
    f.serve.onPrompt = () => { f.serve.busy(); f.serve.reply('半截'); };
    const sending = session.send('中途被杀', { requireTranscriptIdentity: true, clientSubmissionId: 'sub-' + gapMs }).then(r => ({ ok: true, r }), e => ({ ok: false, e: String(e?.message || e) }));
    await until(() => session.runtime.submission?.status === 'accepted', '已受理');
    f.serve.dead = true;
    f.serve.dropStreams();
    await wait(gapMs);
    f.host.running = false;
    f.host.emit('exit', new Error('CodeAgent serve 已退出'));
    const outcome = await sending;
    await wait(400);
    const firstDrop = trace.findIndex(x => x.closed && !x.pending && !x.recovering);
    if (!outcome.ok || (firstDrop >= 0 && trace.slice(firstDrop + 1).some(x => x.pending || x.recovering))) drops.push({ gapMs, outcome, trace });
    session.kill();
  }
  assert.deepEqual(drops, [], JSON.stringify(drops));
});

// ---------------------------------------------------------------- 真机 SF1（负责人 #677）：停止后马上发下一条，下一轮拿到上一轮的内容
// 停止后 CodeAgent 那一轮没立刻停住、还在往记录里续写「1 2 3 …」；新问题的用户行夹在中间。
// 只按位置读，续写的行落在新用户行之后，被当成新问题的回答。按 parentUuid 认归属：父行属于上一轮的不算本轮。
test('SF1 停止后旧轮还在续写、新问题夹在中间：新问题的回答只取挂在它下面的行，不串进上一轮的「1 2 3 …」', () => {
  const now = Date.now();
  const rows = [
    userRow('从 1 数到 500', { uuid: 'u-old', parentUuid: null, ts: now }),
    answerRow('1 2 3 4 5 6', 'tool_use', { uuid: 'a-old-1', parentUuid: 'u-old', ts: now + 10 }),
    userRow('群聊问题 探针-7f3a', { uuid: 'u-gc-1', parentUuid: 'a-old-1', ts: now + 20 }),
    // 旧轮续写（父行是旧轮的回答），中间夹一条不进回答的系统行
    { type: 'system', subtype: 'informational', uuid: 's-old', parentUuid: 'a-old-1', timestamp: iso(now + 25) },
    answerRow('7 8 9 10 11 12 13 14 15', 'end_turn', { uuid: 'a-old-2', parentUuid: 's-old', ts: now + 30 }),
    // 新问题的回答挂在新用户行下面
    answerRow('探针-7f3a 的回答', 'end_turn', { uuid: 'a-gc-1', parentUuid: 'u-gc-1', ts: now + 40 }),
    { ...endMark(now + 50), uuid: 's-gc-end', parentUuid: 'a-gc-1' },
  ];
  const out = readGroup(rows);
  const diag = JSON.stringify(out.outcome);
  assert.equal(out.outcome?.status, 'completed', diag);
  assert.equal(out.outcome.answerText, '探针-7f3a 的回答', '只取本轮链上的回答：' + diag);
  assert.doesNotMatch(JSON.stringify(out.outcome.blocks || []), /7 8 9/, '上一轮续写不串进来：' + diag);
});

test('SF1 对照：记录不带 parentUuid 时仍按位置读，行为不变', () => {
  const now = Date.now();
  const out = readGroup([userRow('群聊问题', { uuid: 'u-gc-1', ts: now }), answerRow('群聊正确回答', 'end_turn', { ts: now + 10 }), endMark(now + 20)]);
  assert.equal(out.outcome?.answerText, '群聊正确回答');
});

// 复核 855536537（m14，负责人 #697）：按位置读、只剔除有确凿父链证据属于旧轮的行；边角情况不能整轮丢回答。
const readNew = rows => readGroup(rows, ['u2']);
const u = (uuid, parentUuid, text, ms, extra = {}) => ({ type: 'user', uuid, parentUuid, timestamp: iso(Date.now() + ms), message: { role: 'user', content: text }, ...extra });
const a = (uuid, parentUuid, text, ms, stop = 'end_turn') => ({ type: 'assistant', uuid, parentUuid, timestamp: iso(Date.now() + ms),
  message: { id: 'm-' + uuid, role: 'assistant', model: 'm1', content: [{ type: 'text', text }], stop_reason: stop } });
const end = (uuid, parentUuid, ms) => ({ type: 'system', subtype: 'stop_hook_summary', uuid, parentUuid, timestamp: iso(Date.now() + ms) });

test('复核 855536537 P1-1 轮中自动压缩（compact_boundary 父键为 null、靠 logicalParentUuid 接回，后跟压缩摘要行）：压缩后的回答照常取到', () => {
  const out = readNew([
    u('u2', 'a1', '群聊问题', 0),
    a('a2', 'u2', '压缩前的半截', 10, 'tool_use'),
    { type: 'system', subtype: 'compact_boundary', uuid: 'cb', parentUuid: null, logicalParentUuid: 'a2', timestamp: iso(Date.now() + 20) },
    u('cs', 'cb', 'This session is being continued from a previous conversation…', 30, { isCompactSummary: true }),
    a('a3', 'cs', '压缩后的最终回答', 40),
    end('e1', 'a3', 50),
  ]);
  assert.equal(out.outcome?.status, 'completed', JSON.stringify(out.outcome));
  assert.equal(out.outcome.answerText, '压缩后的最终回答');
});

test('复核 855536537 P1-2 中间有一行缺 parentUuid：它后面的子行照常收进本轮', () => {
  const out = readNew([
    u('u2', 'a1', '群聊问题', 0),
    a('a2', 'u2', '先查一下', 10, 'tool_use'),
    { type: 'user', uuid: 'tr', timestamp: iso(Date.now() + 20), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    a('a3', 'tr', '工具后的最终回答', 30),
    end('e1', 'a3', 40),
  ]);
  assert.equal(out.outcome?.status, 'completed', JSON.stringify(out.outcome));
  assert.equal(out.outcome.answerText, '工具后的最终回答');
});

test('复核 855536537 P1-3 旧轮尾随的后台任务通知落在新问题之后：不把本轮提前截断', () => {
  const out = readNew([
    u('u2', 'a1', '群聊问题', 0),
    u('notif', 'a1', '<task-notification><task-id>old</task-id><status>completed</status></task-notification>', 10),
    a('a2', 'u2', '本轮正确回答', 20),
    end('e1', 'a2', 30),
  ]);
  assert.equal(out.outcome?.status, 'completed', JSON.stringify(out.outcome));
  assert.equal(out.outcome.answerText, '本轮正确回答');
});

test('SF1 旧轮行写在本轮起点之前（读不到）、续写和新问题挂在同一个父行下：续写不算本轮', () => {
  const out = readNew([
    u('u2', 'a-old-1', '群聊问题 探针-7f3a', 0),
    a('a-old-2', 'a-old-1', '7 8 9 10 11 12', 10),
    a('a2', 'u2', '探针-7f3a 的回答', 20),
    end('e1', 'a2', 30),
  ]);
  assert.equal(out.outcome?.status, 'completed', JSON.stringify(out.outcome));
  assert.equal(out.outcome.answerText, '探针-7f3a 的回答');
});

test('复核 e4467564a P2-1 本轮还没答完、下一条真人提问恰好挂在同一个父行下：不当成旧轮续写吞掉，本轮照常在它前面截止', () => {
  const out = readNew([
    u('u2', 'a1', '群聊问题', 0),
    a('a2', 'u2', '本轮回答', 10),
    end('e1', 'a2', 20),
    u('u3', 'a1', '下一个真人提问', 30),
  ]);
  assert.equal(out.outcome?.status, 'completed', JSON.stringify(out.outcome));
  assert.equal(out.outcome.answerText, '本轮回答');
  assert.equal(out.nextUser, true, '认出后面已经是下一条提问');
});

test('复核 e4467564a P2-2 旧轮续写行只带父键、自己没有 uuid：同样剔除，不串进本轮', () => {
  const out = readNew([
    u('u2', 'a-old-1', '群聊问题 探针-7f3a', 0),
    { type: 'assistant', parentUuid: 'a-old-1', timestamp: iso(Date.now() + 10),
      message: { id: 'm-old', role: 'assistant', model: 'm1', content: [{ type: 'text', text: '7 8 9 10' }], stop_reason: 'end_turn' } },
    a('a2', 'u2', '探针-7f3a 的回答', 20),
    end('e1', 'a2', 30),
  ]);
  assert.equal(out.outcome?.status, 'completed', JSON.stringify(out.outcome));
  assert.equal(out.outcome.answerText, '探针-7f3a 的回答');
});

// 并入 main bf9fb7442（负责人 #793）：main 的「启动中可停止」取消的是用户自己的启动，不是 serve 故障。
test('并入 main：CodeAgent 卡片启动中点停止（取消启动）不记 serve 故障冷却、不改回终端', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-cancel-'));
  const session = new CodeAgentServeSession({ id: 'hub-c', kind: 'codeagent', cwd: dir, host: {}, profileId: 'codeagent-serve', storeDir: dir, launch: { env: {} } });
  session.on('action-error', () => {});
  t.after(() => {
    try { session.kill(); } catch {}
    try { session._historyStore?.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  session.options.clientFactory = () => {
    const client = new EventEmitter();
    let fail;
    client.start = () => new Promise((_, reject) => { fail = reject; });
    client.close = () => fail?.(new Error('ACP 进程已退出'));
    return client;
  };
  const fallbacks = [];
  session.on('serve-fallback', info => fallbacks.push(info));
  const starting = session.start();
  await until(() => session.bootstrapping && session.runtime.connection === 'connecting', '正在启动');
  assert.deepEqual(await session.interrupt(), { ok: true, cancelledStart: true });
  await assert.rejects(starting);
  assert.deepEqual(fallbacks, [], '不改回终端');
  assert.ok(!session.fellBack, '没有标成改道');
  assert.match(session.runtime.reason || '', /已取消启动/);
});

// ---------------------------------------------------------------- 398：守卫成员空闲时断流（真后台实测：第 10 秒停在「待切换」，要人点）
for (const [name, status, want] of [
  ['后台答空闲：自己改回终端，不停在待切换', () => ({ [SID]: { type: 'idle' } }), 'serve-fallback:disconnect'],
  ['后台答还在忙：不切，照旧等用户「重试 / 强制切换」', () => ({ [SID]: { type: 'busy' } }), 'guard-switch-blocked:disconnect'],
  ['后台忙闲来回跳：没有连着两次空闲不算停下', n => ({ [SID]: { type: n % 2 ? 'idle' : 'busy' } }), 'guard-switch-blocked:disconnect'],
  ['后台没提这个会话：不当成空闲', () => ({}), 'guard-switch-blocked:disconnect'],
  ['旧版后台没有查状态的接口：和以前一样', null, 'guard-switch-blocked:disconnect'],
]) test(`398 守卫成员空闲时断流、停止后的空闲事件丢在空档里——${name}`, async t => {
  quiet(t);
  const f = await fixture(t, 'idle398', { ...gated, guardAbortWaitMs: 2500 });
  const session = f.make(), events = trackGuardEvents(session);
  await firstRound(f, session);
  await wait(100);
  Object.assign(f.serve, { abortSilent: true, sessionStatus: status });
  f.serve.dropStreams();
  await until(() => events.length >= 2, '有结论', 6000);
  assert.deepEqual(events, ['guard-switch-start:disconnect', want]);
  assert.equal(!!session.guardPendingSwitch, want.startsWith('guard-switch-blocked'));
  assert.equal(f.serve.aborts, 1);
});

// 398 审查 P0：主对话空闲，不等于这名成员派出去的活都停了——只要还有一样没结束，就停下等人，不自动切走。
for (const [name, arrange, status] of [
  ['子任务还在忙', c => c.children.set('child-1', { title: '子任务', done: false }), () => ({ [SID]: { type: 'idle' }, 'child-1': { type: 'busy' } })],
  ['子任务没结束、后台也没提它', c => c.children.set('child-1', { title: '子任务', done: false }), () => ({ [SID]: { type: 'idle' } })],
  ['独占的后台上有个没见过的会话在忙', c => { c.guardChildren = true; c.guardTracked = false; }, () => ({ [SID]: { type: 'idle' }, unseen: { type: 'busy' } })],
  ['后台任务没结束', c => c.backgroundTasks.set('call-1', { id: 'b1' }), () => ({ [SID]: { type: 'idle' } })],
  ['终端里发起的命令还在跑', c => { c.busyWithoutPrompt = true; }, () => ({ [SID]: { type: 'idle' } })],
]) test(`398 守卫成员空闲断流：主对话答空闲，但${name}——不自动切`, async t => {
  quiet(t);
  const f = await fixture(t, 'busy398', { ...gated, guardAbortWaitMs: 2500 });
  const session = f.make(), events = trackGuardEvents(session);
  await firstRound(f, session);
  await wait(100);
  arrange(session.client);
  Object.assign(f.serve, { abortSilent: true, sessionStatus: status });
  f.serve.dropStreams();
  await until(() => events.length >= 2, '有结论', 6000);
  assert.deepEqual(events, ['guard-switch-start:disconnect', 'guard-switch-blocked:disconnect']);
});
test('398 守卫成员空闲断流：子任务后台也答空闲、共用后台上别人的会话在忙——照常自动切', async t => {
  quiet(t);
  const f = await fixture(t, 'free398', { ...gated, guardAbortWaitMs: 2500 });
  const session = f.make(), events = trackGuardEvents(session);
  await firstRound(f, session);
  await wait(100);
  session.client.guardChildren = session.client.guardTracked = true;
  session.client.children.set('child-1', { title: '子任务', done: false }); // 断流时没收到它结束的事件
  Object.assign(f.serve, { abortSilent: true, sessionStatus: () => ({ [SID]: { type: 'idle' }, 'child-1': { type: 'idle' }, someone: { type: 'busy' } }) });
  f.serve.dropStreams();
  await until(() => events.length >= 2, '有结论', 6000);
  assert.equal(events[1], 'serve-fallback:disconnect');
});
