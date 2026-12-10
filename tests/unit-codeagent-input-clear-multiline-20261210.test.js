'use strict';
// Issue #928（负责人 #1341/#1372）：小队停止后重启或重发失败。停止时群聊给终端成员按 Esc 打断，CodeAgent 会把被打断的多行任务放回输入框；
// 下一次发送前，输入守卫原来只按 1 次 Ctrl+U 清残留。
// 实测真实 Claude Code（CodeAgent 同源，node-pty + headless xterm，不按回车）：3 行草稿时，第 1 次 Ctrl+U 删掉最后一行的内容，
//   第 2 次删掉换行……共 6 次才清空；按 Esc 不清空。readline 类编辑框（仓库已有的 CodeAgent 替身）Ctrl+U 不删换行，要靠退格。
// 所以现在每行按一组「Ctrl+U + 退格」，两种编辑框都能清干净；有批数和单批键数上限；用户刚在终端打过字、或出现菜单就停手。
// 绿区真机（#1381，真 CodeAgent 终端成员）：停止后放回输入框的是 Hub 发出的整段提示（几十行），光标停在最前面，Ctrl+U / 退格删不动，
//   5 人次全部「终端输入框未能清空」；CodeAgent 输入框连按两次 Esc 整框清空（实测）。所以多行先按两次 Esc，单行 Ctrl+U 没进展也补两次 Esc。
// 这里用三种编辑框语义的屏幕回放（codeagent = 真机实测语义），走真实的输入守卫。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCodeAgentInputGuard } = require('../core/codeagent-input-guard');
const picker = require('../core/codeagent-model-picker');

const box = rows => [
  '      ╭────────────────────────────────────────────────────────────────────╮     ',
  ...rows.map(row => `      │ ${row.padEnd(66)} │     `),
  '      │ Bypass (Cycle shift+tab) | GLM-5.2-WX-Auto          @  ✲  ↵  ▷   │     ',
  '      ╰────────────────────────────────────────────────────────────────────╯     ',
];

// editor: 'claude' = 实测的 Claude Code（Ctrl+U：本行有字清本行，空行删换行；Esc 不清空）；'readline' = Ctrl+U 只清本行，退格在空行上并回上一行；
//   'codeagent' = 绿区实测的 CodeAgent（Ctrl+U、退格同 claude；连按两次 Esc 整框清空）。
// cursorAtStart：光标停在草稿最前面（停止后放回的整段提示），往前删的键都删不动。rewindAfterEsc：两次 Esc 清空后冒出回退菜单，再按 Esc 关掉。
// viewport：输入区只显示最后 N 行（长草稿滚动）。ignore：终端不响应任何键（卡死）。menuAfter：按过这么多批「Ctrl+U」类按键之后屏幕上冒出菜单。
// #1410：above / below = 输入框上方 / 下方另画的行（运行行、确认框）；rewindSticky = 回退菜单按 Esc 关不掉；
//   singleEscClears = 一次 Esc 就清空；afterEsc2 = 两次 Esc 后整屏换成这些行（例如冒出权限选择框）；onEsc(n) = 第 n 次 Esc 时的回调（改状态、模拟用户按键）。
function replayTerminal(draftLines, { editor = 'claude', viewport = 0, ignore = false, menuAfter = 0, cursorAtStart = false, rewindAfterEsc = false,
  above = [], below = [], rewindSticky = false, singleEscClears = false, afterEsc2 = null, onEsc = null } = {}) {
  let lines = draftLines.slice();
  const writes = [];
  let escPending = false, rewind = false, escN = 0, replaced = null;
  const state = { above, below };
  const key = ch => {
    if (ignore) return;
    if (ch === '\x1b') {
      escN += 1; onEsc?.(escN, state);
      if (rewind) { if (!rewindSticky) rewind = false; return; }
      if (editor === 'codeagent' && (escPending || singleEscClears)) { lines = ['']; escPending = false; rewind = rewindAfterEsc; if (afterEsc2) replaced = afterEsc2; }
      else escPending = true;
      return;
    }
    escPending = false;
    if (cursorAtStart && (ch === '\x15' || ch === '\x7f')) return;
    const last = lines.length - 1;
    if (ch === '\x15') {
      if (lines[last]) lines[last] = '';
      else if (editor === 'claude' && lines.length > 1) lines.pop();
    } else if (ch === '\x7f') {
      if (lines[last]) lines[last] = lines[last].slice(0, -1);
      else if (lines.length > 1) lines.pop();
    }
  };
  return {
    writes,
    write(data) { writes.push(data); for (const ch of String(data)) key(ch); },
    screen: () => {
      if (replaced) return replaced;
      const shown = viewport && lines.length > viewport ? lines.slice(-viewport) : lines;
      const rows = [...state.above, ...box(['> ' + shown[0], ...shown.slice(1)]), ...state.below];
      return rewind || (menuAfter && pairWrites(writes).length >= menuAfter) ? ['  Rewind to message', ...rows] : rows;
    },
    text: () => lines.join('\n'),
  };
}
const pairWrites = writes => writes.filter(w => w.includes('\x15'));
let seq = 0;
// 会话默认空闲（发送前 CLI 在等输入）；status / turnActive 模拟运行状态与回合标记（#1410 P0-1）
function guardFor(term, { status = 'idle', turnActive = false } = {}) {
  let t = 0;
  const sid = `clear-${++seq}`;
  const events = [];
  const manager = { getSession: () => ({ id: sid, kind: 'codeagent', status }), sessions: new Map(), writeToSession: (_sid, data) => term.write(data),
    isAgentTurnActive: () => turnActive };
  const guard = createCodeAgentInputGuard(manager, {
    openScreen: async () => ({ lines: async () => term.screen(), dispose() {} }),
    sleep: async ms => { t += ms; }, now: () => Date.now() + t, diagnose: (event, fields) => events.push([event, fields && fields.reason]),
  });
  return { guard, sid, events };
}
const keys = term => term.writes.join('');

for (const editor of ['claude', 'readline']) {
  test(`#928 多行残留（小队停止后放回输入框的 3 行任务，${editor} 编辑框）：能清干净，发送放行`, async () => {
    const term = replayTerminal(['请负责人按下面三步拆分任务：', '1. 先读需求文档', '2. 再列出改动文件'], { editor });
    const { guard, sid } = guardFor(term);
    const result = await guard.check(sid);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(term.text(), '', '输入框清空了');
    assert.ok(keys(term).length <= 40, `按了 ${keys(term).length} 个键`);
  });
}

test('#928 单行残留：只按 1 次 Ctrl+U（和原来一样）', async () => {
  const term = replayTerminal(['上次没发出去的一句话']);
  const { guard, sid } = guardFor(term);
  assert.equal((await guard.check(sid)).ok, true);
  assert.deepEqual(term.writes, ['\x15']);
});

test('#928 末行是空行（光标停在空的第 2 行）：按输入区真实行数清，不因 trim 少按', async () => {
  for (const editor of ['claude', 'readline']) {
    const term = replayTerminal(['请帮我重构登录模块', ''], { editor });
    const { guard, sid } = guardFor(term);
    const result = await guard.check(sid);
    assert.equal(result.ok, true, `${editor} ${JSON.stringify(result)}`);
    assert.equal(term.text(), '', editor);
  }
});

test('#928 长草稿滚动（输入区只显示最后 10 行、共 24 行、前面的行更长）：分多批清完，不因新露出的行更长而误判没进展', async () => {
  const draft = Array.from({ length: 24 }, (_, i) => (i < 12 ? `第 ${i + 1} 行，前半段写得比较长的一句说明文字` : `第 ${i + 1} 行`));
  const term = replayTerminal(draft, { viewport: 10 });
  const { guard, sid } = guardFor(term);
  const result = await guard.check(sid);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(term.text(), '');
  assert.ok(pairWrites(term.writes).length >= 2 && pairWrites(term.writes).length <= 5, `分了 ${pairWrites(term.writes).length} 批`);
  assert.ok(term.writes.every(w => w.length <= 40), '单批不超过 40 个键');
});

test('#928 终端卡死（不响应按键）：只按 1 批就停，落到「未能清空」，不无限按', async () => {
  const term = replayTerminal(['甲', '乙'], { ignore: true });
  const { guard, sid } = guardFor(term);
  const result = await guard.check(sid);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'codeagent-input-residual');
  assert.match(result.message, /终端输入框未能清空/);
  assert.deepEqual(term.writes.slice(0, 2), ['\x1b', '\x1b'], '先按两次 Esc');
  assert.equal(pairWrites(term.writes).length, 1, '成组按键只按 1 批');
  assert.ok(keys(term).length <= 42);
});

test('#928 清到一半屏幕上冒出菜单：下一批之前复检到就停手，不往菜单里按键', async () => {
  const draft = Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行`);
  const term = replayTerminal(draft, { menuAfter: 1 });
  const { guard, sid } = guardFor(term);
  const result = await guard.check(sid);
  assert.equal(result.ok, false);
  assert.equal(pairWrites(term.writes).length, 1, '第一批之后出现菜单，不再按第二批');
});

test('#1372 P1-2 用户 5 秒内刚在终端里手打过字：不替他删草稿，这条先不发、说清原因', async () => {
  const term = replayTerminal(['我正在终端里写的第一行', '第二行', '第三行']);
  const { guard, sid } = guardFor(term);
  picker.noteUserInput(sid, 'abc');
  const result = await guard.check(sid);
  assert.equal(result.ok, false);
  assert.equal(result.userTyping, true);
  assert.match(result.message, /终端里刚有手动输入，本条消息未发送/);
  assert.deepEqual(term.writes, [], '一个键都没按');
  assert.equal(term.text(), '我正在终端里写的第一行\n第二行\n第三行');
});

test('#928 很长的残留（60 行）：分批清，最多 5 批、每批不超过 40 个键', async () => {
  const term = replayTerminal(Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 行`));
  const { guard, sid } = guardFor(term);
  const result = await guard.check(sid);
  // 60 行要 60 组，上限是 5 批 × 20 组 = 100 组，清得完
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(term.text(), '');
  assert.ok(pairWrites(term.writes).length <= 5);
  assert.ok(term.writes.every(w => w.length <= 40));
});

test('#1381 绿区真机形状：停止后放回 40 行整段提示、光标在最前面（Ctrl+U/退格删不动）——两次 Esc 一次清空、发送放行', async () => {
  const prompt = ['## 规则', '- 这里是AI群聊，你是成员 1', '- 独到见解 > 全面但泛泛而谈。', '', '## 群聊发言格式', ...Array.from({ length: 35 }, (_, i) => `任务第 ${i + 1} 行`)];
  const term = replayTerminal(prompt, { editor: 'codeagent', cursorAtStart: true, viewport: 10 });
  const { guard, sid } = guardFor(term);
  const result = await guard.check(sid);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(term.text(), '');
  assert.deepEqual(term.writes, ['\x1b', '\x1b'], '只按了两次 Esc');
});

test('#1381 单行残留光标在最前面：Ctrl+U 没进展，补两次 Esc 清空', async () => {
  const term = replayTerminal(['上次没发出去的一句话'], { editor: 'codeagent', cursorAtStart: true });
  const { guard, sid } = guardFor(term);
  assert.equal((await guard.check(sid)).ok, true);
  assert.deepEqual(term.writes, ['\x15', '\x1b', '\x1b']);
  assert.equal(term.text(), '');
});

test('#1381 两次 Esc 清空后冒出回退菜单（Rewind to message）：按 Esc 关掉，发送放行', async () => {
  const term = replayTerminal(['第一行', '第二行', '第三行'], { editor: 'codeagent', rewindAfterEsc: true });
  const { guard, sid } = guardFor(term);
  const result = await guard.check(sid);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(term.text(), '');
  assert.deepEqual(term.writes, ['\x1b', '\x1b', '\x1b'], '第三次 Esc 是关回退菜单');
  assert.doesNotMatch(term.screen().join('\n'), /Rewind to message/);
});

test('#928 自动清不掉时的报错提示：除了「去后台」「仍然发送」，还有「清空并重启」（重启这位成员）', async () => {
  const card = require('../renderer/hub-error-card');
  const doc = { body: { appendChild() {} }, getElementById: () => null,
    createElement: () => ({ dataset: {}, innerHTML: '', classList: { add() {}, contains: () => false }, setAttribute() {}, addEventListener() {}, insertAdjacentHTML() {}, remove() {} }) };
  const el = card.showErrorToast(doc, '终端输入框未能清空，请到终端确认后再发送', { sessionId: 's1', forceSend: true });
  const acts = [...el.innerHTML.matchAll(/data-hub-err-act="([^"]+)"[^>]*>([^<]+)</g)].map(m => [m[1], m[2]]);
  assert.deepEqual(acts.map(a => a[1]), ['去后台', '仍然发送', '清空并重启']);
  assert.deepEqual(acts[2], ['known:session-restart', '清空并重启']);
  const restarted = [];
  const button = { textContent: '清空并重启', disabled: false, isConnected: true, closest: sel => (sel === '[data-session-id]' ? { dataset: { sessionId: 's1' } } : null) };
  await card.runKnownAction('known:session-restart', button, { doc: {}, win: { __hubRestartSessionInPlace: async id => { restarted.push(id); return { ok: true }; } }, ipcRenderer: {}, closeOverlays() {} });
  assert.deepEqual(restarted, ['s1']);
  const orphan = card.showErrorToast(doc, '终端输入框未能清空，请到终端确认后再发送', {});
  assert.doesNotMatch(orphan.innerHTML, /清空并重启/);
});

// ---- #1410（m20 审查 Esc 增量 P0-1 / P1-1 / P2-1）：Esc 只在 CLI 空闲时按；两次 Esc 之间复检；只自动关回退菜单 ----
const draft = () => ['第一行', '第二行', '第三行'];
const escs = term => term.writes.filter(w => w === '\x1b').length;

test('#1410 P0-1 CLI 正在跑（屏幕上有 Running 行）：不按 Esc（会打断这一轮），只用往前删的键', async () => {
  const term = replayTerminal(draft(), { editor: 'codeagent', above: ['  ⠋ Running… (esc to interrupt)'] });
  const { guard, sid, events } = guardFor(term);
  await guard.check(sid);
  assert.equal(escs(term), 0, JSON.stringify(term.writes));
  assert.ok(events.some(([e, r]) => e === 'input-clear-esc-skipped' && /screen=running/.test(r)), JSON.stringify(events));
});

test('#1410 P0-1 运行状态说在跑（屏幕看不出）：不按 Esc', async () => {
  const term = replayTerminal(draft(), { editor: 'codeagent' });
  const { guard, sid } = guardFor(term, { status: 'running' });
  await guard.check(sid);
  assert.equal(escs(term), 0, JSON.stringify(term.writes));
});

test('#1410 P0-1 回合标记说在跑：不按 Esc', async () => {
  const term = replayTerminal(draft(), { editor: 'codeagent' });
  const { guard, sid } = guardFor(term, { turnActive: true });
  await guard.check(sid);
  assert.equal(escs(term), 0, JSON.stringify(term.writes));
});

test('#1410 P0-1 终端在等确认（[y/N]）：一个键都不按，按「菜单未关」报', async () => {
  const term = replayTerminal(draft(), { editor: 'codeagent', below: ['  Allow tool execution? [y/N] Enter to confirm · Esc to cancel'] });
  const { guard, sid } = guardFor(term);
  const result = await guard.check(sid);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'codeagent-menu-open', JSON.stringify(result));
  assert.deepEqual(term.writes, [], '一个键都没按');
});

test('#1410 P0-1 两次 Esc 后冒出权限选择框（不是回退菜单）：不按第 3 次 Esc 去拒它，停手', async () => {
  const term = replayTerminal(draft(), { editor: 'codeagent', afterEsc2: ['  Do you want to proceed?', '  ❯ 1. Yes', '    2. No'] });
  const { guard, sid } = guardFor(term);
  const result = await guard.check(sid);
  assert.equal(result.ok, false);
  assert.equal(escs(term), 2, JSON.stringify(term.writes));
  assert.equal(pairWrites(term.writes).length, 0, '也不往权限框里按删除键');
});

test('#1410 P1-1 第 1 次 Esc 后 CLI 开始跑：不按第 2 次 Esc', async () => {
  const term = replayTerminal(draft(), { editor: 'codeagent', onEsc: (n, st) => { if (n === 1) st.above = ['  ⠋ Running… (esc to interrupt)']; } });
  const { guard, sid } = guardFor(term);
  await guard.check(sid);
  assert.equal(escs(term), 1, JSON.stringify(term.writes));
});

test('#1410 P1-1 第 1 次 Esc 后用户在终端按了键：不按第 2 次 Esc，这条先不发', async () => {
  let sid = null;
  const term = replayTerminal(draft(), { editor: 'codeagent', onEsc: n => { if (n === 1) picker.noteUserInput(sid, 'x'); } });
  const g = guardFor(term); sid = g.sid;
  const result = await g.guard.check(sid);
  assert.equal(result.ok, false);
  assert.equal(result.userTyping, true);
  assert.equal(escs(term), 1, JSON.stringify(term.writes));
});

test('#1410 P1-1 第 1 次 Esc 就清空了：直接算成功，不再按第 2 次（免得空框上再按 Esc 打开回退菜单）', async () => {
  const term = replayTerminal(draft(), { editor: 'codeagent', singleEscClears: true });
  const { guard, sid } = guardFor(term);
  assert.equal((await guard.check(sid)).ok, true);
  assert.deepEqual(term.writes, ['\x1b']);
});

test('#1410 P2-1 回退菜单关不掉：保留「菜单未关」的原错误码，不改报成「输入框未能清空」', async () => {
  const term = replayTerminal(draft(), { editor: 'codeagent', rewindAfterEsc: true, rewindSticky: true });
  const { guard, sid } = guardFor(term);
  const result = await guard.check(sid);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'codeagent-menu-open', JSON.stringify(result));
});

test('#1430 P2 两次 Esc 前打开屏幕镜像超时：不按 Esc；镜像晚到时也关掉，不留终端输出监听', async () => {
  const term = replayTerminal(draft(), { editor: 'codeagent' });
  let calls = 0, lateResolve = null, lateDisposed = false;
  const manager = { getSession: () => ({ id: 'late', kind: 'codeagent', status: 'idle' }), sessions: new Map(), isAgentTurnActive: () => false,
    writeToSession: (_sid, data) => term.write(data) };
  const guard = createCodeAgentInputGuard(manager, {
    // 第 3 次打开屏幕是两次 Esc 前的镜像：让它在超时之后才打开
    openScreen: () => (++calls === 3 ? new Promise(resolve => { lateResolve = resolve; })
      : Promise.resolve({ lines: async () => term.screen(), dispose() {} })),
    setTimer: (fn, ms) => setTimeout(fn, Math.min(ms, 20)), clearTimer: clearTimeout,
    sleep: async () => {}, diagnose: () => {},
  });
  await guard.check('late');
  assert.equal(escs(term), 0, '镜像打不开就不按 Esc');
  assert.ok(lateResolve, '确实走到了打开镜像这一步');
  lateResolve({ lines: async () => term.screen(), dispose() { lateDisposed = true; } });
  await new Promise(setImmediate);
  assert.equal(lateDisposed, true, '晚到的镜像被关掉');
});
