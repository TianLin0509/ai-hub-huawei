'use strict';
// Issue #176（2026-12-05 同事，v5.6.224）：选了模型之后 CodeAgent 迟迟没回到输入框，Hub 只按过一次 Esc（被吞掉）就放弃，
// 提示「请点后台退出模型菜单」，这一轮没发出去。假 CodeAgent 终端复现：回车后菜单停着不动 9 秒，这期间的 Esc 都被吞掉。
// 修后：Hub 隔一会儿再按 Esc，回到输入框；状态栏已是目标模型就算切成，不是就如实报告现在用的是哪个；
// 用户点发送/重发时终端还停在菜单里，Hub 先退出菜单再照发；用户刚在终端里按过键就不动。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const IDS = ['GLM-5.2-Auto', 'GLM-5.3-Volc'];
const menuFrame = cursor => ['Select model', '模型名称  Credit消耗系数  Token用量/配额  负载  模型描述', 'Built-in',
  ...IDS.map((id, i) => `${cursor === i ? '❯' : ' '} ${i + 1}. ${id}   0-1x   Day 1M/400M (0.25%)   ● 低负载   description`),
  'Navigate ↑ ↓ | Select enter | Back esc'];
const inputFrame = model => ['❯ ', `  Bypass (Cycle shift+tab) | ${model}      @  ✲  ↵  ▷`];

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-model-recover-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function pickerVm(screen) {
  const file = path.join(__dirname, '..', 'core', 'codeagent-model-picker.js'), localRequire = createRequire(file);
  const state = { clock: 1000 };
  const FakeDate = class extends Date { static now() { return state.clock; } };
  const context = vm.createContext({ module: { exports: {} }, process, Buffer, Date: FakeDate, screen, console,
    setTimeout: (fn, ms) => { state.clock += ms || 0; fn(); return 0; }, clearTimeout: () => {}, require: localRequire });
  new vm.Script(fs.readFileSync(file, 'utf8') + '\nopenSessionScreen = async () => screen;', { filename: file }).runInContext(context);
  return { api: context.module.exports, state };
}

// 假 CodeAgent：菜单 → 回车后「卡住」stuckMs（菜单还画着，Esc 被吞）→ 之后 Esc 关菜单回到输入框，状态栏显示 statusAfter。
function stuckTui({ stuckMs, statusAfter, cursor = 0 }) {
  const tui = { mode: 'menu', cursor, writes: [], stuckUntil: 0, fixture: null };
  tui.screen = { dispose() {}, lines: async () => tui.mode === 'input' ? inputFrame(statusAfter) : menuFrame(tui.cursor) };
  tui.manager = { getSession: () => ({ kind: 'codeagent', status: 'idle' }), writeToSession: (_sid, key) => {
    const now = tui.fixture.state.clock;
    tui.writes.push([JSON.stringify(key), now]);
    if (key === '\x1b[B') tui.cursor = Math.min(IDS.length - 1, tui.cursor + 1);
    if (key === '\x1b[A') tui.cursor = Math.max(0, tui.cursor - 1);
    if (key === '\r' && tui.mode === 'menu' && !tui.stuckUntil) tui.stuckUntil = now + stuckMs;
    if (key === '\x1b' && now >= tui.stuckUntil) tui.mode = 'input';
  } };
  tui.fixture = pickerVm(tui.screen);
  return tui;
}

test('#176 repro: Esc swallowed while CodeAgent is still busy after Enter; Hub retries Esc and returns to the input box', async t => {
  const tui = stuckTui({ stuckMs: 9000, statusAfter: 'GLM-5.3-Volc' });
  const result = await tui.fixture.api.pickModel({ manager: tui.manager, sid: 's176', kind: 'codeagent', modelId: 'GLM-5.3-Volc', dataDir: temp(t) });
  assert.equal(tui.mode, 'input', `终端回到了输入框；按键：${JSON.stringify(tui.writes)}`);
  assert.equal(result.inputReady, true);
  // 状态栏已是目标模型：切成了，不再报「没等到回到输入框」。
  assert.equal(result.ok, true, result.message);
  assert.equal(result.confirmed, 'status-line');
  const escs = tui.writes.filter(([key]) => key === JSON.stringify('\x1b')).length;
  assert.ok(escs >= 2 && escs <= 6, `Esc 次数有上限：${escs}`);
});

test('#176: the pick did not take effect — input recovered, failure names the model CodeAgent is using', async t => {
  const tui = stuckTui({ stuckMs: 9000, statusAfter: 'GLM-5.2-Auto' });
  const result = await tui.fixture.api.pickModel({ manager: tui.manager, sid: 's176b', kind: 'codeagent', modelId: 'GLM-5.3-Volc', dataDir: temp(t) });
  assert.equal(result.ok, false);
  assert.equal(result.inputReady, true, '菜单已退出、输入框可用：调用方可以沿用当前模型照发');
  assert.equal(result.cliModel, 'GLM-5.2-Auto');
  assert.equal(result.pickFailure, 'unconfirmed');
});

test('a quick CodeAgent keeps the old key sequence (no extra Esc)', async t => {
  const tui = stuckTui({ stuckMs: 0, statusAfter: 'GLM-5.3-Volc' });
  // 回车后立刻回到输入框
  const write = tui.manager.writeToSession;
  tui.manager.writeToSession = (sid, key) => { write(sid, key); if (key === '\r') tui.mode = 'input'; };
  const result = await tui.fixture.api.pickModel({ manager: tui.manager, sid: 'quick', kind: 'codeagent', modelId: 'GLM-5.3-Volc', dataDir: temp(t) });
  assert.equal(result.ok, true);
  assert.deepEqual(tui.writes.map(([key]) => JSON.parse(key)), ['\x1b[B', '\r']);
});

test('recoverModelMenu waits on an unknown busy frame without pressing Esc, then gives up with ok=false', async () => {
  const { api } = pickerVm(null);
  let clock = 0; const writes = [];
  const result = await api.recoverModelMenu({ now: () => clock, pause: async ms => { clock += ms; }, timeoutMs: 5000,
    readLines: async () => ['Reconnecting MCP servers…'], write: key => writes.push(key) });
  assert.equal(result.ok, false);
  assert.deepEqual(writes, [], '没有菜单痕迹的画面不乱按 Esc');
});

test('recoverModelMenu answers a lingering Switch model? confirmation with Esc and stops at the input box', async () => {
  const { api } = pickerVm(null);
  let clock = 0, open = true; const writes = [];
  const dialog = ['Switch model?', '  ❯ 1. Yes, switch to GLM-5.3-Volc', '    2. No, go back'];
  const result = await api.recoverModelMenu({ now: () => clock, pause: async ms => { clock += ms; },
    readLines: async () => open ? dialog : inputFrame('GLM-5.2-Auto'), write: key => { writes.push(key); open = false; } });
  assert.equal(result.ok, true);
  assert.deepEqual(writes, ['\x1b']);
});

function promptManager(tui, extra = {}) {
  return { ...tui.manager, getSessionBufferSnapshot: () => '', emit: (name, payload) => (tui.events = tui.events || []).push([name, payload]), ...extra };
}

test('send/resend while the terminal is still in the model menu: Hub exits the menu and lets the message through', async () => {
  const tui = stuckTui({ stuckMs: 0, statusAfter: 'GLM-5.2-Auto' });
  await tui.fixture.api.beforePrompt(promptManager(tui), 'menu-left-open');
  assert.equal(tui.mode, 'input');
  const notice = (tui.events || []).find(([name]) => name === 'session-notice');
  assert.match(notice[1].message, /已替你退出菜单.*GLM-5\.2-Auto/);
});

test('send while the user just pressed keys in the terminal menu: Hub does not touch it', async () => {
  const tui = stuckTui({ stuckMs: 0, statusAfter: 'GLM-5.2-Auto' });
  tui.fixture.api.noteUserInput('user-in-menu', '\x1b[B', tui.fixture.state.clock);
  await assert.rejects(tui.fixture.api.beforePrompt(promptManager(tui), 'user-in-menu'), error => error.code === 'codeagent-model-menu-open');
  assert.deepEqual(tui.writes, []);
  assert.equal(tui.mode, 'menu');
});

// 审查 P1：选模型时 CLI 正在回答（正文恰好提到「切换模型」「Select model」）或弹着带 ↑↓ 的权限框，补救一个 Esc 都不按。
test('review P1: an answering screen that merely mentions the menu words gets no Esc', async () => {
  const { api } = pickerVm(null);
  let clock = 0; const writes = [];
  const busy = ['● 先在菜单里切换模型，再选 Select model 里的 GLM', '  Navigate ↑ ↓ 可以移动', '', '✻ Working… (12s · esc to interrupt)'];
  const result = await api.recoverModelMenu({ now: () => clock, pause: async ms => { clock += ms; }, timeoutMs: 8000,
    readLines: async () => busy, write: key => writes.push(key) });
  assert.equal(result.ok, false);
  assert.deepEqual(writes, []);
});

test('review P1: a titled menu frame whose bottom shows esc to interrupt or a permission prompt gets no Esc', async () => {
  const { api } = pickerVm(null);
  for (const tail of ['✻ Working… (3s · esc to interrupt)', 'Do you want to proceed?', '是否允许执行这条命令？']) {
    let clock = 0; const writes = [];
    await api.recoverModelMenu({ now: () => clock, pause: async ms => { clock += ms; }, timeoutMs: 6000,
      readLines: async () => [...menuFrame(0), tail], write: key => writes.push(key) });
    assert.deepEqual(writes, [], tail);
  }
});

test('review P2: the recovery reports its progress (menu-recovering → menu-recovered) for the input-bar indicator', async () => {
  const tui = stuckTui({ stuckMs: 0, statusAfter: 'GLM-5.2-Auto' });
  await tui.fixture.api.beforePrompt(promptManager(tui), 'phase');
  const phases = (tui.events || []).filter(([name]) => name === 'codeagent-launch-phase').map(([, p]) => p.phase);
  assert.deepEqual(phases, ['menu-recovering', 'menu-recovered']);
});

test('review P2: two sends at once run one recovery; the second waits and does not press Esc again', async () => {
  const tui = stuckTui({ stuckMs: 0, statusAfter: 'GLM-5.2-Auto' });
  const manager = promptManager(tui);
  await Promise.all([tui.fixture.api.beforePrompt(manager, 'double'), tui.fixture.api.beforePrompt(manager, 'double')]);
  assert.equal(tui.writes.filter(([key]) => key === JSON.stringify('\x1b')).length, 1);
  assert.equal(tui.mode, 'input');
});

test('review P2: the user starts typing in the terminal during recovery — Hub stops pressing keys', async () => {
  const tui = stuckTui({ stuckMs: 0, statusAfter: 'GLM-5.2-Auto' });
  // 菜单一直不关（Esc 无效），第一下 Esc 之后用户开始在终端里按键
  tui.manager.writeToSession = (_sid, key) => { tui.writes.push([JSON.stringify(key), tui.fixture.state.clock]);
    tui.fixture.api.noteUserInput('typing', 'a', tui.fixture.state.clock); };
  await assert.rejects(tui.fixture.api.beforePrompt(promptManager(tui), 'typing'), error => error.code === 'codeagent-model-menu-open');
  assert.equal(tui.writes.length, 1, '只按了用户接手前的那一下');
});

// ---------------- 第二轮审查（Antigravity P1-1 / P1-2 / P1-3 / P2）
test('P1-2: a lone "Select model" line in an answer is not a menu to press Esc on', async () => {
  const { api } = pickerVm(null);
  let clock = 0; const writes = [];
  const answer = ['● 打开菜单后会看到：', 'Select model', '然后用方向键选 GLM。', '', '> '];
  await api.recoverModelMenu({ now: () => clock, pause: async ms => { clock += ms; }, timeoutMs: 6000, readLines: async () => answer, write: key => writes.push(key) });
  assert.deepEqual(writes, []);
  assert.equal(api.strictModelMenu(answer), false);
  assert.equal(api.strictModelMenu(menuFrame(0)), true);
});

test('review 3: send-time check never ignores the turn flag (user may be steering mid-turn): menu on screen + flag lit → 0 Esc', async () => {
  const tui = stuckTui({ stuckMs: 0, statusAfter: 'GLM-5.2-Auto' });
  await assert.rejects(tui.fixture.api.beforePrompt(promptManager(tui, { isAgentTurnActive: () => true }), 'turn-lit'), error => error.code === 'codeagent-model-menu-open');
  assert.equal(tui.writes.length, 0);
  assert.equal(tui.mode, 'menu');
});

test('review 3: only the pick-time cleanup right after Hub typed /model may treat a lit turn flag as the post-Stop leftover (bottom menu on screen)', async t => {
  // 回合标记在 Stop 后最长约 30 秒才收口；绿区实测刚答完就切模型时它还亮着，补救因此一直不按、切换拖到 70 秒。
  const tui = stuckTui({ stuckMs: 9000, statusAfter: 'GLM-5.3-Volc' });
  tui.manager.isAgentTurnActive = () => true;
  tui.mode = 'input'; // Hub 敲 /model 前输入框空闲
  const sendToPty = async () => { tui.mode = 'menu'; tui.cursor = 0; return { ok: true, sendStatus: 'ok' }; };
  const result = await tui.fixture.api.pickModel({ manager: tui.manager, sid: 'stale-turn', kind: 'codeagent', modelId: 'GLM-5.3-Volc', dataDir: temp(t), sendToPty });
  assert.equal(tui.mode, 'input');
  assert.equal(result.inputReady, true);
});

test('final review: input box not idle before the pick (answer ends with a fake menu block) + turn flag lit → pick-time cleanup presses no Esc', async t => {
  const tui = stuckTui({ stuckMs: 1e9, statusAfter: 'GLM-5.3-Volc' });
  tui.manager.isAgentTurnActive = () => true;
  const result = await tui.fixture.api.pickModel({ manager: tui.manager, sid: 'not-idle', kind: 'codeagent', modelId: 'GLM-5.3-Volc', dataDir: temp(t) });
  // 只算回车之后、收尾补救阶段的 Esc（closeModelMenu 的第一下属原有流程）
  const enterAt = tui.writes.findIndex(([key]) => key === JSON.stringify('\r'));
  const after = tui.writes.slice(enterAt + 1).filter(([key]) => key === JSON.stringify('\x1b'));
  assert.ok(after.length <= 1, `收尾补救没有追加 Esc（回车后共 ${after.length} 下，含原有关菜单的一下）`);
  assert.equal(result.ok, false);
});

test('review 3: Running counts as busy only as a status row, not inside prose', () => {
  const { api } = pickerVm(null);
  assert.equal(api.strictModelMenu([...menuFrame(0)].concat(['⠋ Running…'])), false);
  assert.equal(api.strictModelMenu(['Running the menu demo:', ...menuFrame(0)]), true);
});

test('P1-2: turn flag lit and the screen is not a recognisable model menu frame for the runtime classifier: no Esc', async () => {
  const { api } = pickerVm(null);
  let clock = 0; const writes = [];
  // 带标题与底栏（strictModelMenu 认），但下面还在跑（esc to interrupt）：既是忙碌画面，也不按
  await api.recoverModelMenu({ now: () => clock, pause: async ms => { clock += ms; }, timeoutMs: 6000,
    readLines: async () => [...menuFrame(0), '✻ Thinking… (esc to interrupt)'], write: key => writes.push(key),
    canPress: () => false });
  assert.deepEqual(writes, []);
});
test('P2: a menu that never closes ends early after the 4th Esc, and the send says how many Esc were tried (no resend loop)', async () => {
  const tui = stuckTui({ stuckMs: 1e9, statusAfter: 'GLM-5.2-Auto' });
  tui.stuckUntil = 1e12; // 回车前也吞 Esc：菜单永远关不掉
  tui.manager.writeToSession = (_sid, key) => tui.writes.push([JSON.stringify(key), tui.fixture.state.clock]);
  const started = tui.fixture.state.clock;
  await assert.rejects(tui.fixture.api.beforePrompt(promptManager(tui), 'never'), error => /已替你按了 \d 次 Esc/.test(error.message) && !/重发/.test(error.message));
  assert.ok(tui.writes.length <= 4);
  assert.ok(tui.fixture.state.clock - started < 10000 + 1000, `用时 ${tui.fixture.state.clock - started} ms`);
});

test('P1-3: status-line confirmation is not used for provider-routed picks', async t => {
  const tui = stuckTui({ stuckMs: 9000, statusAfter: 'GLM-5.3-Volc' });
  const result = await tui.fixture.api.pickModel({ manager: tui.manager, sid: 'prov', kind: 'codeagent', modelId: 'GLM-5.3-Volc', provider: 'volc', dataDir: temp(t) });
  assert.notEqual(result.confirmed, 'status-line');
});

test('sendToPty path: /model typed by Hub, menu stuck after Enter, Hub recovers to the input box', async t => {
  const tui = stuckTui({ stuckMs: 9000, statusAfter: 'GLM-5.3-Volc' });
  tui.mode = 'input';
  const typed = [];
  const sendToPty = async (_sid, text) => { typed.push(text); tui.mode = 'menu'; tui.cursor = 0; return { ok: true, sendStatus: 'ok' }; };
  const result = await tui.fixture.api.pickModel({ manager: tui.manager, sid: 'pty', kind: 'codeagent', modelId: 'GLM-5.3-Volc', dataDir: temp(t), sendToPty });
  assert.deepEqual(typed, ['/model']);
  assert.equal(tui.mode, 'input');
  assert.equal(result.inputReady, true);
});

test('P1-1: the input guard leaves a model menu to the send-time check (no Esc), and keeps hands off other menus right after user keys', async () => {
  const { createCodeAgentInputGuard } = require('../core/codeagent-input-guard');
  const picker = require('../core/codeagent-model-picker');
  const writes = [];
  const manager = { getSession: () => ({ kind: 'codeagent', permissionMode: 'default' }), writeToSession: (_sid, key) => writes.push(key) };
  let frame = menuFrame(0);
  const guard = createCodeAgentInputGuard(manager, { openScreen: async () => ({ lines: async () => frame, dispose() {} }), sleep: async () => {}, diagnose: () => {} });
  const result = await guard.check('guard-model-menu', {});
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(writes, [], '模型菜单不在这里按 Esc');
  // 其它选择菜单 + 用户刚按过键：不按 Esc，直接说明
  frame = ['Allow this tool to run?', '❯ 1. Yes', '  2. No', '', 'Navigate ↑ ↓ | Select enter | Back esc'];
  assert.equal(require('../core/choice-menu-screen').detectChoiceMenu(frame) != null || /Navigate/.test(frame.at(-1)), true, '夹具前提：认得出是选择框');
  picker.noteUserInput('guard-other-menu', '\x1b[B');
  const other = await guard.check('guard-other-menu', {});
  assert.equal(other.ok, false, JSON.stringify(other));
  assert.equal(other.code, 'codeagent-menu-open');
  assert.deepEqual(writes, [], '用户刚按过键：一个 Esc 都不按');
});

// ---------------- 第三轮审查：回答正文里的完整「伪菜单块」（标题 + 编号模型行 + 底栏）
const FAKE_BLOCK = ['● 打开 /model 后你会看到这样的菜单：', 'Select model', '❯ 1. GLM-5.2-Auto   0-1x', '  2. GLM-5.3-Volc   0-1x',
  'Navigate ↑ ↓ | Select enter | Back esc', '用方向键选好回车即可。'];
function fakeBlockManager(tui, extra = {}) { return promptManager(tui, { isAgentTurnActive: () => true, ...extra }); }

test('review 3 (a): fake menu block in the answer + a permission box below → 0 Esc, even when the user presses Send', async () => {
  const { api } = pickerVm(null);
  const screen = [...FAKE_BLOCK, '', 'Proceed with this command?', '❯ 1. Yes', '  2. No'];
  assert.equal(api.strictModelMenu(screen), false);
  const tui = stuckTui({ stuckMs: 0, statusAfter: 'GLM-5.2-Auto' });
  tui.screen.lines = async () => screen;
  await tui.fixture.api.beforePrompt(fakeBlockManager(tui), 'fake-perm').catch(() => {});
  assert.equal(tui.writes.filter(([key]) => key === JSON.stringify('\x1b')).length, 0);
});

test('review 3 (b): fake menu block + idle input box below, turn flag still lit → 0 Esc and the send is not blocked by it', async () => {
  const { api } = pickerVm(null);
  const screen = [...FAKE_BLOCK, '', '> Anything I can assist you with?', '  Bypass (Cycle shift+tab) | GLM-5.2-Auto      @  ✲  ↵  ▷'];
  assert.equal(api.strictModelMenu(screen), false);
  const tui = stuckTui({ stuckMs: 0, statusAfter: 'GLM-5.2-Auto' });
  tui.screen.lines = async () => screen;
  await tui.fixture.api.beforePrompt(fakeBlockManager(tui), 'fake-idle'); // 不拦：伪菜单块下面已是空闲输入框
  assert.equal(api.menuBuriedInOutput(screen), true);
  assert.equal(tui.writes.filter(([key]) => key === JSON.stringify('\x1b')).length, 0);
  let clock = 0; const writes = [];
  await api.recoverModelMenu({ now: () => clock, pause: async ms => { clock += ms; }, timeoutMs: 8000, readLines: async () => screen, write: key => writes.push(key) });
  assert.deepEqual(writes, [], '收尾补救也不按');
});

test('review 3: a real menu at the bottom is still strict; title must come before the footer', () => {
  const { api } = pickerVm(null);
  assert.equal(api.strictModelMenu(menuFrame(0)), true);
  assert.equal(api.strictModelMenu([...menuFrame(0), '']), true, '末尾空行不算');
  assert.equal(api.strictModelMenu(['Navigate ↑ ↓ | Select enter | Back esc', 'Select model']), false);
});

test('review 3: no execution identity (session object gone) → no Esc', async () => {
  const tui = stuckTui({ stuckMs: 0, statusAfter: 'GLM-5.2-Auto' });
  const manager = promptManager(tui); delete manager.getSession;
  await tui.fixture.api.beforePrompt(manager, 'no-exec').catch(() => {});
  assert.equal(tui.writes.length, 0);
});

test('review 3: pick-time recovery also stops as soon as the user types in the terminal', async t => {
  const tui = stuckTui({ stuckMs: 1e9, statusAfter: 'GLM-5.3-Volc' });
  const write = tui.manager.writeToSession;
  let escs = 0;
  tui.manager.writeToSession = (sid, key) => {
    write(sid, key);
    if (key === '\x1b' && ++escs === 2) tui.fixture.api.noteUserInput('pick-typing', 'a', tui.fixture.state.clock); // 第二下 Esc 之后用户开始打字
  };
  const result = await tui.fixture.api.pickModel({ manager: tui.manager, sid: 'pick-typing', kind: 'codeagent', modelId: 'GLM-5.3-Volc', dataDir: temp(t) });
  assert.equal(escs, 2, `用户接手后没有再按 Esc（共 ${escs} 下）`);
  assert.equal(result.ok, false);
});

test('review 3 P1-3: a status-line confirmation is never used when Hub picked the supplier group itself (multi-supplier disambiguation)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'codeagent-model-picker.js'), 'utf8');
  assert.match(src, /!routeDisambiguated && !result\?\.ok/);
  assert.equal((src.match(/routeDisambiguated = true/g) || []).length, 2);
  assert.match(src, /confirmed: 'status-line'[\s\S]{0,200}substituted: \{ \.\.\.substituted, id: idForLabel\(substituted\.to\) \}/);
});

test('review 3: dormant pi history uses the same message ids as a live session', () => {
  const { PiCliSession } = require('../core/pi-cli-session');
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'pi-cli-session.js'), 'utf8');
  assert.equal((src.match(/stableId\(item\.message\) \|\| item\.uuid/g) || []).length, 2, 'bind 与休眠读历史两处都用 stableId');
  assert.equal(typeof PiCliSession.prototype.stableId, 'function');
});

// ---------------- 终审画面
const WRAPPED = ['Select model', '❯ 1. GLM-5.2-Auto', '  2. GLM-5.3-Volc', 'Navigate ↑ ↓ | Config ctrl+a | Default ctrl+b | Select enter |', 'Back esc'];
test('final review 1: a real menu whose footer wraps onto two rows is not "buried in output"; the send is refused, not typed into the menu', async () => {
  const { api } = pickerVm(null);
  assert.equal(api.menuBuriedInOutput(WRAPPED), false);
  assert.equal(api.strictModelMenu(WRAPPED), true);
  const noBack = WRAPPED.slice(0, 3).concat('Navigate ↑ ↓ | Select enter');
  assert.equal(api.menuBuriedInOutput(noBack), false, '底栏缺 Back esc 也不算埋住');
});

test('final review 2: (y/n) / [y/N] questions under a menu-looking block → not strict, 0 Esc', async () => {
  const { api } = pickerVm(null);
  for (const ask of ['Run this command? (y/n)', 'Continue? [y/N]', 'Overwrite file? (y/n)']) {
    const screen = [...menuFrame(0), ask];
    assert.equal(api.strictModelMenu(screen), false, ask);
    let clock = 0; const writes = [];
    await api.recoverModelMenu({ now: () => clock, pause: async ms => { clock += ms; }, timeoutMs: 6000, readLines: async () => screen, write: key => writes.push(key) });
    assert.deepEqual(writes, [], ask);
  }
});

test('final review 4: answer ending with a fake menu block, nothing below, turn flag lit, not Hub-typed → send-time check presses 0 Esc', async () => {
  const tui = stuckTui({ stuckMs: 0, statusAfter: 'GLM-5.2-Auto' });
  const screen = ['● 打开 /model 后会看到：', 'Select model', '❯ 1. GLM-5.2-Auto', '  2. GLM-5.3-Volc', 'Navigate ↑ ↓ | Select enter | Back esc'];
  tui.screen.lines = async () => screen;
  await tui.fixture.api.beforePrompt(promptManager(tui, { isAgentTurnActive: () => true }), 'fake-tail').catch(() => {});
  assert.equal(tui.writes.length, 0);
  assert.equal(tui.fixture.api.menuBuriedInOutput(screen), false);
});
