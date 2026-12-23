'use strict';
// 卡片读不到后台 · 断流复现（负责人第 2 点，2026-12-23）：CodeAgent 卡片（serve）事件流断开期间后台继续出字，重订后卡片会不会一直空着。
// 真实 CodeAgentServeSession + 进程内迷你 serve（照 tests/unit-codeagent-groupcard-review-20261208.test.js）。断流：销毁所有 SSE 连接，
// 断开后、重订前发的事件全部丢失（同真机断流）；重订完成（sse-subscribed）后再发「断流之后」的事件。
// STREAM_GAP_ROOT=<另一份源码树> 可对旧代码跑同一组用例（只换 core，测试本身不变）。
// 这些用例记录的是「现状」：断言写成「卡片补上了」，旧代码 / 现状失败即复现。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const ROOT = process.env.STREAM_GAP_ROOT ? path.resolve(process.env.STREAM_GAP_ROOT) : path.join(__dirname, '..');
const { CodeAgentServeSession } = require(path.join(ROOT, 'core/codeagent-serve-session'));
const { projectSlugOf } = require(path.join(ROOT, 'core/codeagent-transcript-dirs'));

const SID = 'ses_gap_1223';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(cond, label, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await wait(20); }
  throw new Error('等待超时：' + label);
}
const settle = (cond, ms) => until(cond, '', ms).then(() => true, () => false);

class MiniServe extends EventEmitter {
  constructor() {
    super();
    this.streams = new Set();
    this.onPrompt = () => {};
    this.n = 0;
    this.server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
        const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
        if (url.pathname === '/api/v2/event') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"type":"server.connected","properties":{}}\n\n');
          this.streams.add(res);
          res.on('close', () => this.streams.delete(res));
          setImmediate(() => this.emit('sse-subscribed'));
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/v2/session') return json(200, { id: SID, model: { providerID: 'w3', id: 'm1' } });
        if (req.method === 'GET' && url.pathname === `/api/v2/session/${SID}/message`) return json(200, { data: [] });
        if (req.method === 'GET' && url.pathname === `/api/v2/session/${SID}`) return json(200, { id: SID, model: { providerID: 'w3', id: 'm1' } });
        if (url.pathname.endsWith('/prompt_async')) { const uid = 'msg-u-' + (++this.n); json(202, { messageID: uid }); setImmediate(() => this.onPrompt(body, uid)); return; }
        if (url.pathname.endsWith('/abort')) { json(200, {}); return; }
        if (url.pathname === '/api/v2/config/providers') return json(200, { providers: [] });
        json(404, {});
      });
    });
  }
  async start() {
    await new Promise(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.port = this.server.address().port; this.token = 'tok'; this.url = `http://127.0.0.1:${this.port}`;
  }
  send(type, properties = {}) {
    const frame = `data: ${JSON.stringify({ type, properties: { sessionID: SID, ...properties } })}\n\n`;
    for (const s of this.streams) s.write(frame);
  }
  busy() { this.send('session.status', { status: { type: 'busy' } }); }
  idle() { this.send('session.status', { status: { type: 'idle' } }); this.send('session.idle', {}); }
  user(id, text) { this.send('message.updated', { info: { id, role: 'user', sessionID: SID, time: { created: Date.now() }, payload: { message: { content: text } } } }); }
  assistant(id, parentID) { this.send('message.updated', { info: { id, role: 'assistant', parentID, sessionID: SID } }); }
  full(msgId, text) { this.send('message.part.updated', { part: { id: msgId + '_t', messageID: msgId, sessionID: SID, type: 'text', text } }); }
  delta(msgId, text) { this.send('message.part.delta', { messageID: msgId, partID: msgId + '_t', field: 'text', delta: text }); }
  // 断流：销毁现有连接；返回「重订完成」的 promise（之后发的事件卡片才收得到）。
  cut() {
    const resubscribed = new Promise(resolve => this.once('sse-subscribed', resolve));
    for (const s of [...this.streams]) { s.destroy(); this.streams.delete(s); }
    return resubscribed;
  }
  async close() { for (const s of [...this.streams]) s.destroy(); await new Promise(resolve => this.server.close(resolve)); }
}

function makeHost(serve, configDir) {
  const host = new EventEmitter();
  host.running = true; host.configDir = configDir;
  Object.defineProperty(host, 'port', { get: () => serve.port });
  Object.defineProperty(host, 'token', { get: () => serve.token });
  Object.defineProperty(host, 'url', { get: () => serve.url });
  host.ensure = async () => {}; host.release = () => {};
  return host;
}
let seq = 0;
const iso = ts => new Date(ts || Date.now()).toISOString();
const userRow = (text, ts) => ({ type: 'user', uuid: 'u-' + (++seq), timestamp: iso(ts), sessionId: SID, message: { role: 'user', content: text } });
const answerRow = (text, ts, stop = 'end_turn') => ({ type: 'assistant', uuid: 'a-' + (++seq), timestamp: iso(ts), sessionId: SID,
  message: { id: 'm-' + (++seq), role: 'assistant', model: 'm1', content: [{ type: 'text', text }], stop_reason: stop } });
const endMark = ts => ({ type: 'system', subtype: 'stop_hook_summary', timestamp: iso(ts) });

async function fixture(t, name) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gap-' + name + '-'));
  const serve = new MiniServe(); await serve.start();
  const configDir = path.join(tmp, 'cfg'), cwd = path.join(tmp, 'cwd'), storeDir = path.join(tmp, 'store');
  fs.mkdirSync(cwd, { recursive: true });
  const host = makeHost(serve, configDir);
  const sessions = [];
  const make = (extra = {}) => {
    const s = new CodeAgentServeSession({ id: name + '-sess', kind: 'codeagent', cwd, host: extra.host || host, storeDir, recoverDelayMs: 20, ...extra });
    s.on('error', () => {});
    sessions.push(s); return s;
  };
  const transcript = () => { const dir = path.join(configDir, 'projects', projectSlugOf(cwd)); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, SID + '.jsonl'); };
  const append = rows => fs.appendFileSync(transcript(), rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  const warn = console.warn; console.warn = () => {};
  t.after(async () => {
    console.warn = warn;
    for (const s of sessions) { try { s.kill(); } catch {} }
    await serve.close();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  });
  return { serve, configDir, cwd, storeDir, host, make, append };
}
const cardText = s => [...s.history.values()].map(turn => (turn.items || []).map(i => i.text || '').join('')).join('\n') + '\n' + [...(s.items?.values?.() || [])].map(i => i.text || '').join('');
// 卡片历史里各轮的全文（不含 s.items：那是最后一轮的实时副本，算进来会把同一段数两次）。
const historyText = s => [...s.history.values()].map(turn => (turn.items || []).map(i => i.text || '').join('')).join('\n');
const turnTexts = s => [...s.history.values()].map(turn => ({ status: turn.status, text: (turn.items || []).map(i => i.text || '').join('').slice(0, 80) }));

async function firstTurn(f, s) {
  f.serve.onPrompt = (b, uid) => { f.serve.busy(); f.serve.assistant('msg-a-0', uid); f.serve.full('msg-a-0', '第一轮回答'); setTimeout(() => f.serve.idle(), 20); };
  await s.send('第一轮');
  await until(() => !s.active, '第一轮答完');
}

test('a. 卡片自己发的一轮在答，断流期间答完（终态落在空档）：重订后按会话记录补齐', async t => {
  const f = await fixture(t, 'a');
  const s = f.make();
  await firstTurn(f, s);
  const asked = Date.now();
  f.serve.onPrompt = (b, uid) => { f.serve.busy(); f.serve.assistant('msg-a-1', uid); f.serve.full('msg-a-1', '前半句'); };
  await s.send('第二问 a');
  await until(() => cardText(s).includes('前半句'), '前半句');
  const back = f.serve.cut();
  // 空档：后台答完（事件丢失），会话记录写下完整回答和终点
  f.serve.full('msg-a-1', '前半句后半句A'); f.serve.idle();
  f.append([userRow('第二问 a', asked), answerRow('前半句后半句A', Date.now()), endMark(Date.now() + 5)]);
  await back;
  const done = await settle(() => !s.active, 8000);
  const diag = JSON.stringify({ done, active: !!s.active, turns: turnTexts(s), sub: s.runtime.submission?.status });
  t.diagnostic('a ' + diag);
  assert.ok(done, '本轮收尾：' + diag);
  assert.match(cardText(s), /前半句后半句A/, '卡片补上完整回答：' + diag);
  assert.equal(historyText(s).split('前半句后半句A').length - 1, 1, '补完只有一份，不重复显示');
});

test('b1. 卡片在答，断流期间继续出字，重订后又出字（只有增量、最后才给全文）：卡片最终有完整回答', async t => {
  const f = await fixture(t, 'b1');
  const s = f.make();
  await firstTurn(f, s);
  f.serve.onPrompt = (b, uid) => { f.serve.busy(); f.serve.assistant('msg-a-1', uid); f.serve.full('msg-a-1', '壹'); };
  await s.send('第二问 b1');
  await until(() => cardText(s).includes('壹'), '壹');
  const back = f.serve.cut();
  f.serve.delta('msg-a-1', '贰'); // 空档里的增量：丢失
  await back;
  f.serve.delta('msg-a-1', '叁'); // 重订后的增量：没有位置，按设计等全文快照
  f.serve.full('msg-a-1', '壹贰叁肆');
  f.serve.idle();
  const done = await settle(() => !s.active, 8000);
  const diag = JSON.stringify({ done, turns: turnTexts(s) });
  t.diagnostic('b1 ' + diag);
  assert.ok(done, diag);
  assert.match(cardText(s), /壹贰叁肆/, diag);
  assert.equal(historyText(s).split('壹贰叁肆').length - 1, 1, '补完只有一份，不重复显示');
});

test('b2. 卡片在答，断流后重订只来增量、全文快照不再来就结束：卡片缺空档那段', async t => {
  const f = await fixture(t, 'b2');
  const s = f.make();
  await firstTurn(f, s);
  const asked = Date.now();
  f.serve.onPrompt = (b, uid) => { f.serve.busy(); f.serve.assistant('msg-a-1', uid); f.serve.full('msg-a-1', '壹'); };
  await s.send('第二问 b2');
  await until(() => cardText(s).includes('壹'), '壹');
  const back = f.serve.cut();
  f.serve.delta('msg-a-1', '贰');
  await back;
  f.serve.delta('msg-a-1', '叁');
  f.append([userRow('第二问 b2', asked), answerRow('壹贰叁', Date.now()), endMark(Date.now() + 5)]);
  f.serve.idle();
  const done = await settle(() => !s.active, 8000);
  const diag = JSON.stringify({ done, turns: turnTexts(s) });
  t.diagnostic('b2 ' + diag);
  assert.ok(done, diag);
  assert.match(cardText(s), /壹贰叁/, '卡片应有完整回答（会话记录里有）：' + diag);
  assert.equal(historyText(s).split('壹贰叁').length - 1, 1, '补完只有一份，不重复显示');
});

test('b3（R21 P1-3）. 同 b2，但会话记录在空闲事件之后才写完：补读多核几次，仍补齐', async t => {
  const f = await fixture(t, 'b3');
  const s = f.make();
  await firstTurn(f, s);
  const asked = Date.now();
  f.serve.onPrompt = (b, uid) => { f.serve.busy(); f.serve.assistant('msg-a-1', uid); f.serve.full('msg-a-1', '壹'); };
  await s.send('第二问 b3');
  await until(() => cardText(s).includes('壹'), '壹');
  const back = f.serve.cut();
  f.serve.delta('msg-a-1', '贰');
  await back;
  f.serve.delta('msg-a-1', '叁');
  f.append([userRow('第二问 b3', asked)]);
  f.serve.idle();
  setTimeout(() => f.append([answerRow('壹贰叁', Date.now()), endMark(Date.now() + 5)]), 1400);
  const done = await settle(() => !s.active, 10000);
  const diag = JSON.stringify({ done, turns: turnTexts(s) });
  t.diagnostic('b3 ' + diag);
  assert.ok(done, diag);
  assert.match(cardText(s), /壹贰叁/, diag);
  assert.equal(historyText(s).split('壹贰叁').length - 1, 1, '补完只有一份，不重复显示');
});

test('c1. 卡片空闲，断流期间后台（同一对话的终端）答完一轮：重订后卡片补不补', async t => {
  const f = await fixture(t, 'c1');
  const s = f.make();
  await firstTurn(f, s);
  const back = f.serve.cut();
  const at = Date.now();
  f.serve.user('msg-u-ext', '终端里问的C1'); f.serve.busy(); f.serve.full('msg-a-ext', '终端那一轮的回答C1'); f.serve.idle();
  // 会话记录里也有卡片自己那一轮（真机如此）：补轮次按卡片最后几轮在记录里对位。
  f.append([userRow('第一轮', at - 1000), answerRow('第一轮回答', at - 900), endMark(at - 800), userRow('终端里问的C1', at), answerRow('终端那一轮的回答C1', at + 10), endMark(at + 20)]);
  await back;
  await wait(3000);
  const diag = JSON.stringify({ active: !!s.active, turns: turnTexts(s) });
  t.diagnostic('c1 ' + diag);
  assert.match(cardText(s), /终端那一轮的回答C1/, '卡片补上断流期间终端里答的一轮：' + diag);
});

test('c2. 卡片空闲，断流只吞掉开头（用户消息 + busy），重订后回答和结束照常到：卡片显不显示', async t => {
  const f = await fixture(t, 'c2');
  const s = f.make();
  await firstTurn(f, s);
  const back = f.serve.cut();
  const at = Date.now();
  f.serve.user('msg-u-ext', '终端里问的C2'); f.serve.busy();
  f.append([userRow('第一轮', at - 1000), answerRow('第一轮回答', at - 900), endMark(at - 800), userRow('终端里问的C2', at)]);
  await back;
  f.serve.full('msg-a-ext', '终端那一轮的回答C2');
  f.append([answerRow('终端那一轮的回答C2', Date.now()), endMark(Date.now() + 5)]);
  f.serve.idle();
  await wait(3000);
  const diag = JSON.stringify({ active: !!s.active, turns: turnTexts(s) });
  t.diagnostic('c2 ' + diag);
  assert.match(cardText(s), /终端那一轮的回答C2/, '卡片显示终端那一轮：' + diag);
});

test('e. 不断流也丢：卡片空闲、终端里答的一轮，serve 照常先报 assistant message.updated（parentID=终端那条用户消息）→ 卡片接管后正文被当成旧消息、整轮挂着', async t => {
  const f = await fixture(t, 'c0');
  const s = f.make();
  await firstTurn(f, s);
  const at = Date.now();
  f.append([userRow('终端里问的C0', at)]);
  f.serve.user('msg-u-ext', '终端里问的C0'); f.serve.busy();
  await wait(300);
  f.serve.assistant('msg-a-ext', 'msg-u-ext'); f.serve.full('msg-a-ext', '终端那一轮的回答C0');
  f.append([answerRow('终端那一轮的回答C0', Date.now()), endMark(Date.now() + 5)]);
  f.serve.idle();
  await settle(() => cardText(s).includes('终端那一轮的回答C0') && !s.active, 5000);
  const diag = JSON.stringify({ active: !!s.active, turns: turnTexts(s) });
  t.diagnostic('c0 ' + diag);
  assert.match(cardText(s), /终端那一轮的回答C0/, diag);
});

test('d. 断流期间终端答了一轮、卡片没补；Hub 重启（新会话对象接回同一对话）后卡片能不能补进来', async t => {
  const f = await fixture(t, 'd');
  const s = f.make();
  await firstTurn(f, s);
  const back = f.serve.cut();
  const at = Date.now();
  f.serve.user('msg-u-ext', '终端里问的D'); f.serve.busy(); f.serve.full('msg-a-ext', '终端那一轮的回答D'); f.serve.idle();
  f.append([userRow('第一轮', at - 1000), answerRow('第一轮回答', at - 900), endMark(at - 800),
    userRow('终端里问的D', at), answerRow('终端那一轮的回答D', at + 10), endMark(at + 20)]);
  await back;
  await wait(500);
  const before = cardText(s).includes('终端那一轮的回答D');
  s.kill();
  const again = f.make({ host: makeHost(f.serve, f.configDir), resumeId: SID });
  await again.start();
  await wait(1500);
  const diag = JSON.stringify({ beforeRestart: before, afterRestart: turnTexts(again) });
  t.diagnostic('d ' + diag);
  assert.match(cardText(again), /终端那一轮的回答D/, '重启接回后卡片补上：' + diag);
});

test('c0. 对照（不断流、无 assistant message.updated）：终端里答的一轮被卡片接管显示', async t => {
  const f = await fixture(t, 'c0b');
  const s = f.make();
  await firstTurn(f, s);
  const at = Date.now();
  f.append([userRow('终端里问的C0B', at)]);
  f.serve.user('msg-u-extb', '终端里问的C0B'); f.serve.busy();
  await wait(300);
  f.serve.full('msg-a-extb', '终端那一轮的回答C0B');
  f.append([answerRow('终端那一轮的回答C0B', Date.now()), endMark(Date.now() + 5)]);
  f.serve.idle();
  await settle(() => cardText(s).includes('终端那一轮的回答C0B') && !s.active, 5000);
  const diag = JSON.stringify({ active: !!s.active, turns: turnTexts(s) });
  t.diagnostic('c0b ' + diag);
  assert.match(cardText(s), /终端那一轮的回答C0B/, diag);
});
