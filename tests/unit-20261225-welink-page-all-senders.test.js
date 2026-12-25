'use strict';
// 终端停在 WeLink 连接页时，不论谁发的消息都不往里送键（2026-12-25）：以前只有用户在输入框里发的会查，
// 群聊、组队派工和「自动选模型期间发的」都不经过那道检查，回车可能替用户确认、清输入框的按键可能关掉正在扫的码。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createWelinkLinkDetector, atWelinkPage, UNSURE_MAX_MS } = require('../core/welink-native/link-detector');
const { renderScreenLines } = require('../core/welink-native/screen');
const watcher = require('../core/group-chat-watcher');
const { codeAgentInputGuard } = require('../core/codeagent-input-guard');
const picker = require('../core/codeagent-model-picker');

const crlf = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
const IDLE = crlf([' │ > Anything I can assist you with? │', ' │ Bypass (Cycle shift+tab) | GLM │']);
const MENU = crlf(fs.readFileSync(path.join(__dirname, 'fixtures', 'welink-native', 'screen-menu-first.txt'), 'utf8').split(/\r?\n/).slice(-28));
const UNKNOWN = crlf(['  新版连接页', '  my-bot']);

async function harness(initial, deps = {}) {
  let onEnter = null;
  const writes = []; let buf = initial, clock = 1000, typing = true;
  const entry = { pty: { cols: 160, rows: 30 }, info: { id: 's1', kind: 'codeagent', agentRuntime: 'pty', status: 'idle', createdAt: Date.now() - 600000 } };
  const read = () => renderScreenLines({ text: buf, cols: 160, rows: 30 });
  const detector = createWelinkLinkDetector({ dataDir: null, now: () => clock, readScreen: read });
  const manager = Object.assign(new EventEmitter(), {
    sessions: new Map([['s1', entry]]), getSession: () => ({ ...entry.info }), getSessionBuffer: () => buf,
    getSessionBufferSnapshot: async () => ({ text: buf, cols: 160, rows: 30, seq: 0, operations: [] }),
    getGroupChatReady: () => true, setGroupChatReady() {}, getGroupChatLastActivity: () => writes.length,
    writeToSession: (_id, data) => { writes.push(data); if (data === '\r') onEnter?.();
      // 与真机一样：打进去的字显示在输入框里（typing 关掉就是被吞）
      const text = data.replace(/\x1b\[20[01]~/g, ''); if (typing && /^\/\w/.test(text)) draw(crlf([` │ > ${text} │`, ' │ Bypass (Cycle shift+tab) | GLM │'])); },
    welinkAtPage: sid => atWelinkPage(detector.status(sid), read),
  });
  const draw = text => { buf = text; manager.emit('output', { sessionId: 's1', data: text }); };
  manager.write = manager.writeToSession;
  watcher.init({ sessionManager: manager, transcriptTap: null, cliReadyDetector: { isReady: () => true, isChoiceDialogVisible: () => false }, agentTurnStartAckMs: 300, agentTurnStartRecoveryMs: 300, interactiveTypedMs: 600, interactiveOutcomeMs: 600, ...deps });
  return { writes, onEnter: fn => { onEnter = fn; }, detector, check: () => codeAgentInputGuard(manager).check('s1', { preserveInput: true }), tick: ms => { clock += ms; }, swallow: () => { typing = false; }, show: async text => { draw(text); await detector.evaluate('s1'); } };
}
const send = async options => { try { return await watcher.sendToPty('s1', '请只回复 好的', 'codeagent', { requireReady: false, ...options }); } catch (error) { return error; } };

for (const [who, options] of [['群聊', {}], ['组队（保留输入框草稿）', { preserveInput: true }]]) {
  test(who + '派工时终端停在 WeLink 页：一个键都不送，马上带原因退回派工方', { timeout: 20000 }, async () => {
    const h = await harness(IDLE);
    h.detector.noteInput('s1', '/welink\r'); await h.show(MENU);
    const started = Date.now(), out = await send(options);
    assert.deepEqual(h.writes, [], '正文、回车、Esc、Ctrl+U 都不能送');
    assert.equal(out.code, 'welink-page'); assert.equal(out.notSent, true);
    assert.match(out.reason, /WeLink 连接页.*按 Esc/);
    assert.ok(Date.now() - started < 5000, '当场退回，不挂着等');
    const failure = require('../core/groupchat-attempt-protocol').classifyProviderFailure({ reason: out.reason, code: out.code, notSent: true, force: true });
    assert.equal(failure.code, 'welink_page'); assert.match(failure.summary, /这条没有发出/); assert.match(failure.detail, /按 Esc/);
  });
}

test('入口处还没进连接页、等选模型期间进了：写入前再查一次，不送字', { timeout: 20000 }, async t => {
  const h = await harness(IDLE), original = picker.beforePrompt; let waited = false;
  t.after(() => { picker.beforePrompt = original; });
  picker.beforePrompt = async () => { if (!waited) { waited = true; h.detector.noteInput('s1', '/welink\r'); await h.show(MENU); } };
  const out = await send();
  assert.equal(waited, true);
  assert.equal(out.code, 'welink-page'); assert.deepEqual(h.writes, []);
});

test('认不出的画面：群聊派工最多被拦 1 分钟，之后不再因 WeLink 拦下；没用过 /welink 的成员不受影响', { timeout: 20000 }, async () => {
  const h = await harness(IDLE);
  h.detector.noteInput('s1', '/welink\r'); await h.show(MENU); await h.show(UNKNOWN);
  assert.equal((await send()).code, 'welink-page');
  h.tick(UNSURE_MAX_MS); assert.notEqual((await h.check()).code, 'welink-page');
  const other = await harness(UNKNOWN);
  assert.notEqual((await other.check()).code, 'welink-page'); assert.equal(other.detector.status('s1'), null);
});

const enters = h => h.writes.filter(data => data === '\r').length;

test('任何入口发 /welink 都只按一次回车：菜单出来后不补回车替用户选「扫码新建」', { timeout: 30000 }, async () => {
  const h = await harness(IDLE);
  h.onEnter(() => { h.detector.noteInput('s1', '/welink\r'); void h.show(MENU); });
  const out = await watcher.sendToPty('s1', '/welink', 'codeagent', { requireReady: false });
  assert.equal(out.ok, true); assert.equal(out.mode, 'interactive-command'); assert.equal(enters(h), 1);
  assert.equal(out.unconfirmed, undefined, '看到菜单就是执行了');
});

test('终端会话直接发 /welink：字被吞了就不按回车，说没有执行；回车没生效就说没确认，不报成功、不补回车', { timeout: 30000 }, async () => {
  const lost = await harness(IDLE); lost.swallow();
  const a = await watcher.sendToPty('s1', '/welink', 'codeagent', { requireReady: false });
  assert.equal(a.ok, false); assert.equal(a.notSent, true); assert.equal(enters(lost), 0); assert.match(a.message, /没有按回车，命令没有执行/);
  const stuck = await harness(IDLE);
  const b = await watcher.sendToPty('s1', '/welink', 'codeagent', { requireReady: false });
  assert.equal(b.unconfirmed, true); assert.notEqual(b.sendStatus, 'ok'); assert.equal(enters(stuck), 1); assert.match(b.message, /没确认.*请到终端看一眼/);
  const wiped = await harness(IDLE); wiped.onEnter(() => { void wiped.show(IDLE); });
  const w = await watcher.sendToPty('s1', '/about', 'codeagent', { requireReady: false, codeagentInteractiveCommand: true });
  assert.equal(w.unconfirmed, true); assert.match(w.message, /没确认 \/about 是否执行/); assert.equal(enters(wiped), 1);
  const done = await harness(IDLE); done.onEnter(() => { void done.show(crlf([' ┃  /about', ' ┃  1分钟前', 'Commit ID: x', ' │ > Anything I can assist you with? │', ' │ Bypass (Cycle shift+tab) | GLM │'])); });
  const d = await watcher.sendToPty('s1', '/about', 'codeagent', { requireReady: false, codeagentInteractiveCommand: true });
  assert.equal(d.ok, true); assert.equal(d.unconfirmed, undefined);
});

test('发出后等开工期间终端进了 WeLink 页：不补回车；点「补发」也不送字，并说明原因', { timeout: 30000 }, async () => {
  const h = await harness(IDLE);
  h.onEnter(() => { h.detector.noteInput('s1', '/welink\r'); void h.show(MENU); });
  await send(); assert.equal(enters(h), 1);
  const before = h.writes.length;
  const out = await watcher.resendCurrentPrompt({ sid: 's1', kind: 'codeagent', prompt: '请只回复 好的', promptHeader: '请只回复 好的' });
  assert.equal(out.reason, 'welink-page'); assert.match(out.detail, /按 Esc/, '群聊提示取 detail'); assert.equal(h.writes.length, before);
});
