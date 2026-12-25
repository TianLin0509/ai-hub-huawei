'use strict';
// 400 审查 3 条（2026-12-25）：① 连接页被当成普通选择题，组队重试用完会自动重启成员、断开连接；
// ② 补全、↑ 历史、第二次打 /welink 打开的连接页没有保护；③ 没用过 /welink、只留着半句草稿的会话被误拦。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createWelinkLinkDetector, atWelinkPage, UNSURE_MAX_MS } = require('../core/welink-native/link-detector');
const { renderScreenLines } = require('../core/welink-native/screen');
const watcher = require('../core/group-chat-watcher');

const fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures', 'welink-native', name), 'utf8').split(/\r?\n/);
const crlf = lines => '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n';
// 两种真机画面：窄屏没有右侧栏；宽屏有右侧栏但没有「Update detected」
const menuTail = fixture('screen-menu-first.txt').slice(-14).filter((l, i, a) => l.trim() || i < a.length - 4);
const NARROW = menuTail.map(l => l.slice(0, 100).trimEnd());
const NO_UPDATE = menuTail.map(l => l.replace(/Update detected.*/, '').trimEnd());
const IDLE = [' │ > Anything I can assist you with? │', ' │ Bypass (Cycle shift+tab) | GLM │'];
const PICK = ['  选择要连接的机器人', '  ❯ 我的机器人', '    另一个'];

function harness(lines, { cols = 160 } = {}) {
  let buf = crlf(lines), clock = 1000; const out = {}, writes = [], reads = { n: 0 };
  const read = () => { reads.n += 1; return renderScreenLines({ text: buf, cols, rows: 30 }); };
  const detector = createWelinkLinkDetector({ dataDir: null, now: () => clock, readScreen: read, setTimeout: () => 0, clearTimeout() {} });
  const entry = { pty: { cols, rows: 30 }, info: { id: 's1', kind: 'codeagent', agentRuntime: 'pty', status: 'idle', createdAt: Date.now() - 600000 } };
  const manager = Object.assign(new EventEmitter(), {
    sessions: new Map([['s1', entry]]), getSession: () => ({ ...entry.info }), getSessionBuffer: () => buf,
    getSessionBufferSnapshot: async () => ({ text: buf, cols, rows: 30, seq: 0, operations: [] }),
    getGroupChatReady: () => true, setGroupChatReady() {}, getGroupChatLastActivity: () => writes.length,
    writeToSession: (_id, data) => { writes.push(data); out.onWrite?.(data); }, welinkAtPage: sid => atWelinkPage(detector.status(sid), read),
  });
  manager.write = manager.writeToSession;
  watcher.init({ sessionManager: manager, transcriptTap: null, cliReadyDetector: { isReady: () => true, isChoiceDialogVisible: () => false }, agentTurnStartAckMs: 300, agentTurnStartRecoveryMs: 300 });
  // 画出新的一屏：输出经过检测器，再按产品做法读一次屏
  const paint = async next => { buf = crlf(next); detector.noteOutput('s1', buf); await detector.evaluate('s1'); };
  return Object.assign(out, { detector, writes, reads, paint, tick: ms => { clock += ms; }, blocked: () => atWelinkPage(detector.status('s1'), read) });
}
const send = async (options = {}) => { try { return await watcher.sendToPty('s1', '请只回复 好的', 'codeagent', { requireReady: false, ...options }); } catch (error) { return error; } };

for (const [name, lines, cols] of [['窄屏没有右侧栏', NARROW, 100], ['右侧没有 Update detected', NO_UPDATE, 150]]) for (const preserveInput of [false, true]) {
  // 完整打出 /welink 的，入口处更早的检查就会拦；没记到打开过程的（鼠标点选补全等）以前走到选择题检查
  for (const [how, keys] of [['完整打出', '/welink\r'], ['↑ 调历史', '\x1b[A\r'], ['没有按键记录', '']]) test(`连接页菜单（${name}，${how}打开${preserveInput ? '，组队' : ''}）：真实发送入口报 welink-page，不报选择题，不送键`, { timeout: 20000 }, async () => {
    const h = harness(IDLE, { cols });
    if (keys) h.detector.noteInput('s1', keys); await h.paint(lines);
    const out = await send({ preserveInput });
    assert.equal(out.code, 'welink-page', out.message); assert.equal(out.notSent, true); assert.match(out.message, /WeLink 连接页/);
    assert.deepEqual(h.writes, []);
  });
}

test('对话里提到过 WeLink 菜单的字：别的选择题照旧按原来的方式处理', { timeout: 20000 }, async () => {
  const other = ['● 已把 Connect to Welink 这一行加上，Confirm enter 也改好了', ...Array(18).fill('● 普通输出'), '  Allow this command?', '  ❯ Allow once', '    Reject', '', '  Navigate ↑ ↓ | Select enter | Back esc'];
  assert.equal((await (harness(other, { cols: 100 }), send())).code, 'codeagent-menu-open');
});

test('连接页认不出名字、又像选择题（选已有助手页）：用过 /welink 的报 welink-page', { timeout: 20000 }, async () => {
  const h = harness(IDLE, { cols: 100 });
  h.detector.noteInput('s1', '/welink\r'); await h.paint([...PICK, '', '  Navigate ↑↓ | Space toggle | Back esc']);
  assert.equal((await send()).code, 'welink-page');
});

for (const [how, keys] of [['↑ 调历史', '\x1b[A\r'], ['没有按键记录', '']]) test(`组队：成员停在窄屏连接菜单（${how}打开），走真实发送入口，3 次重试用完也不重启`, { timeout: 60000 }, async t => {
  const h = harness(IDLE, { cols: 100 });
  if (keys) h.detector.noteInput('s1', keys); await h.paint(NARROW);
  const { createTeamService } = require('../main/team/service');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-review3-'));
  const sessions = new Map([['lead-0001', { id: 'lead-0001', title: '总控', kind: 'codeagent', cwd: dir, status: 'idle' }]]);
  const restarts = [], codes = []; let clock = 1_800_000_000_000, stuck = false, pending = [];
  const service = createTeamService({
    getHubDataDir: () => dir, getConfig: () => ({}), now: () => clock, logger: { warn() {} },
    sessionManager: { getSession: id => sessions.get(id) || null, isAgentTurnActive: () => false, getGroupChatLastActivity: () => 0 },
    createSession: async request => { const s = { id: 'member-1xx', kind: 'codeagent', title: request.opts.title, status: 'idle' }; sessions.set(s.id, s); return s; },
    submitPrompt: id => { if (id !== 'member-1xx' || !stuck) return Promise.resolve({ ok: true });
      // 与 prompt-submit-handlers 一致：抛出的错误带原代码退回
      const p = send({ preserveInput: true }).then(out => { codes.push(out.code); return { ok: false, notSent: true, code: out.code, error: out.error || 'send-threw', message: out.message }; }); pending.push(p); return p; },
    restartSession: async id => { restarts.push(id); return { ok: true }; },
    listAccounts: () => ({ recommendedId: 'acc-a', rows: [{ id: 'acc-a', usable: true, models: ['GLM-5.2'], modelsAuthoritative: true }] }), commandPath: () => 'hub-team.cmd',
  });
  const settle = async () => { for (let i = 0; i < 6; i++) { await new Promise(r => setImmediate(r)); const f = service.flush('lead-0001'); await Promise.all(pending); pending = []; await f; } };
  t.after(async () => { service.freeze(); service.stop(); await settle(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { planId } = await service.invoke('lead-0001', 'propose', { goal: 'g', members: [{ role: 'r', task: 't' }] });
  await service.decide({ leadSid: 'lead-0001', planId, approve: true }); await settle();
  stuck = true;
  const { messageId } = await service.invoke('lead-0001', 'send', { to: 'm1', message: '派一件活' }); await settle();
  for (const mins of [1, 3, 10, 31]) { clock += mins * 60000; await settle(); }
  assert.deepEqual(restarts, [], '重启会断开 WeLink'); assert.deepEqual(codes, Array(4).fill('welink-page'));
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'teams', 'lead-0001.json'), 'utf8')).messages;
  assert.equal(saved.find(m => m.id === messageId).state, 'failed');
  assert.ok(saved.some(m => m.from === 'hub' && /停在 WeLink 连接页，发给它的消息还没送出/.test(m.text)), '第一次就告诉负责人');
  assert.deepEqual(h.writes, []);
});

for (const [name, keys] of [['/wel 后按 Tab 再回车', '/wel\t\r'], ['/wel 直接回车', '/wel\r'], ['↑ 调历史再回车', '\x1b[A\r'], ['应用键盘模式的 ↑', '\x1bOA\r'], ['/ 后用 ↓ 选中', '/\x1b[B\x1b[B\r']]) {
  test(`${name}打开的连接页有保护，二维码页也拦`, { timeout: 20000 }, async () => {
    const h = harness(IDLE);
    for (const part of keys.match(/\x1b(?:\[|O)[A-Z]|[\s\S]/g)) h.detector.noteInput('s1', part);
    assert.equal(h.reads.n, 0);
    await h.paint(fixture('screen-qr.txt'));
    assert.equal(await h.blocked(), true);
    assert.equal((await send()).code, 'welink-page'); assert.deepEqual(h.writes, []);
  });
}

for (const [name, first] of [['首次', false], ['第二次', true]]) {
  test(`${name}打 /welink 后停在认不出的页：拦住，最多 1 分钟；回到输入框马上放行`, { timeout: 20000 }, async () => {
    const h = harness(IDLE);
    if (first) { h.detector.noteInput('s1', '/welink\r'); await h.paint(NARROW); await h.paint(IDLE); assert.equal(await h.blocked(), false); }
    for (const ch of '/welink\r') h.detector.noteInput('s1', ch);
    await h.paint(PICK);
    assert.equal(await h.blocked(), true); assert.equal((await send()).code, 'welink-page');
    assert.equal(h.detector.protectedIds().has('s1'), false, '只是打开还没连：不当作连着');
    h.tick(UNSURE_MAX_MS); await h.paint(PICK); assert.equal(await h.blocked(), false);
    h.detector.noteInput('s1', '/welink\r'); await h.paint(PICK); assert.equal(await h.blocked(), true);
    await h.paint(IDLE); assert.equal(await h.blocked(), false);
  });
}

test('↑ 调历史第二次打开认不出的页也拦；画面一直没有新输出时同样 1 分钟后放行', { timeout: 20000 }, async () => {
  const h = harness(IDLE);
  h.detector.noteInput('s1', '/welink\r'); await h.paint(NARROW); await h.paint(IDLE);
  h.detector.noteInput('s1', '\x1b[A'); h.detector.noteInput('s1', '\r');
  await h.paint([' ┃ /welink', '', ...PICK]); assert.equal(await h.blocked(), true);
  const silent = harness(PICK); silent.detector.noteInput('s1', '/welink\r');
  assert.equal(await silent.blocked(), true); silent.tick(UNSURE_MAX_MS); assert.equal(await silent.blocked(), false);
});

test('用过 /welink 之后，填写的 AppID、AppKey 一个字都不留', async () => {
  const h = harness(IDLE);
  h.detector.noteInput('s1', '/welink\r'); await h.paint(fixture('screen-appid-form.txt').slice(-28));
  for (const ch of 'APPID-778899\tSecretKey-xyz\x7f/weSecret') h.detector.noteInput('s1', ch);
  h.detector.noteInput('s1', '\x1b[200~PastedSecret\x1b[201~\r');
  const kept = JSON.stringify([...h.detector._sessions.values()].map(e => ({ ...e, timer: null })));
  assert.doesNotMatch(kept, /778899|Secret|xyz|Pasted/i);
});

test('没用过 /welink 的会话：调历史、补全别的命令不读屏；半句草稿加历史文字不误拦', { timeout: 20000 }, async () => {
  const h = harness(IDLE);
  for (const keys of ['\x1b[A\r', '/hel\t\r', '/model\r', '半句草稿']) { h.detector.noteInput('s1', keys); await h.paint(['● 请先选择助手，然后打开 workspace', '', '正在执行…', '  /welink     WeLink 连接管理']); }
  assert.equal(h.detector.status('s1')?.armed, false);
  assert.equal(await h.blocked(), false); assert.equal(h.reads.n, 0);
});

// 发出后没等到开工回报会补一次回车；这期间用户在终端里打的字可能还没想发（v5.3.0 起就有，各家 CLI 都一样）。
for (const kind of ['codeagent', 'claude']) test(`${kind}：发出后用户在终端里打了字，不补回车替他发出去；没打字照旧补一次`, { timeout: 30000 }, async () => {
  const picker = require('../core/codeagent-model-picker');
  const run = async typed => {
    const h = harness(IDLE), entry = watcher; let once = false;
    h.onWrite = data => { if (data === '\r' && !once) { once = true; if (typed) picker.noteUserInput('s1', '我还没写完'); } };
    await entry.sendToPty('s1', '请只回复 好的', kind, { requireReady: false }).catch(() => {});
    return h.writes.filter(x => x === '\r').length;
  };
  assert.equal(await run(false), 2); assert.equal(await run(true), 1);
});

// 复核（2026-12-25）：终端自动上报混进输入行，动过鼠标之后打的 /welink 认不出，消息会写进二维码页。
for (const [name, report] of [['滚轮', '\x1b[<64;30;10M'], ['点击', '\x1b[<0;30;10M\x1b[<0;30;10m'], ['终端颜色应答', '\x1b]11;rgb:1e1e/1e1e/1e1e\x07']]) for (const cmd of ['/welink', '/wel']) for (const again of [false, true]) {
  test(`${name}之后打 ${cmd} 回车${again ? '（第二次打开）' : ''}：二维码页照样拦住，不送键`, { timeout: 20000 }, async () => {
    const h = harness(IDLE);
    if (again) { h.detector.noteInput('s1', '/welink\r'); await h.paint(NARROW); await h.paint(IDLE); }
    h.detector.noteInput('s1', report); for (const ch of cmd + '\r') h.detector.noteInput('s1', ch);
    await h.paint(fixture('screen-qr.txt'));
    assert.equal((await send()).code, 'welink-page'); assert.deepEqual(h.writes, []);
    if (cmd === '/welink') { await h.paint(IDLE); h.detector.noteInput('s1', report + '/welink\r'); await h.paint(PICK); assert.equal(await h.blocked(), true, '认不出的页也拦'); }
  });
}
