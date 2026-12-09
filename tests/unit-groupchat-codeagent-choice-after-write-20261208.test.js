'use strict';
// 真机 K1（2026-12-08，S8IW / G3）：只读群聊 CodeAgent 成员改回终端后，终端里弹了选择框；
// 第一条群消息写进去、按了回车，CodeAgent 没开工，Hub 一直等开工（还会补回车替人选），群聊静默卡 300 秒，
// 第二条才报「CodeAgent 正在等你在终端里做选择」。要求：第一条就在几秒内认出选择框，按「未发出」落定、写清原因，不补回车。
// 复核 9437636da（m14）：只看渲染屏、只认画在输入框之后的整行底栏；问题回显、历史回答、流式回答里的同样字样不算；
// 卡片上透出「终端在等人选择、这条没发出」，不吞成「本轮异常结束」。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const IDLE = '\x1b[2J\x1b[H │ > Anything I can assist you with? │\r\n │ Bypass (Cycle shift+tab) | GLM │\r\n';
const DIALOG = '\r\n Do you want to create a.md?\r\n ❯ 1. Yes\r\n   2. No\r\n Select ↑ ↓ | Confirm Enter | 退出 Esc\r\n';
// 不带编号选项的框（输入守卫按「❯ 1.」认菜单，认不出这种）：只有底栏。
const BARE_DIALOG = '\r\n Quick safety check: do you trust this folder?\r\n Select ↑ ↓ | Confirm Enter | 退出 Esc\r\n';

// 原始缓冲只增；渲染屏由 Hub 的无头终端按 output 事件重放（和真机一样）。
function harness({ initial = IDLE, onWrite = null } = {}) {
  const writes = [];
  let activity = 0, buf = initial;
  const entry = { pty: { cols: 120, rows: 30 }, info: { id: 's1', kind: 'codeagent', agentRuntime: 'pty', status: 'idle', createdAt: Date.now() - 10 * 60_000 } };
  const sessionManager = Object.assign(new EventEmitter(), {
    sessions: new Map([['s1', entry]]),
    getSession: () => ({ ...entry.info }),
    getSessionBuffer: () => buf,
    getSessionBufferSnapshot: async () => ({ text: buf, cols: 120, rows: 30, seq: 0, operations: [] }),
    getGroupChatReady: () => true, setGroupChatReady() {},
    getGroupChatLastActivity: () => activity,
    writeToSession: (_id, data) => {
      writes.push(data); activity += 1;
      const add = onWrite ? onWrite(data) : '';
      if (add) { buf += add; sessionManager.emit('output', { sessionId: 's1', data: add }); }
    },
  });
  sessionManager.write = sessionManager.writeToSession;
  const watcher = require('../core/group-chat-watcher');
  const detector = require('../core/group-chat-cli-ready-detector');
  // 开工确认窗口取真实默认值（9 秒 + 补回车 6 秒），看第一条能不能在几秒内落定。
  watcher.init({ sessionManager, transcriptTap: null, cliReadyDetector: { isReady: () => true, isChoiceDialogVisible: detector.isChoiceDialogVisible } });
  return { watcher, writes, enters: () => writes.filter(w => w === '\r').length };
}
const send = (h, prompt = '请只回复 好的') => h.watcher.sendToPty('s1', prompt, 'codeagent', { requireReady: false }).then(r => ({ r }), e => ({ e }));
const show = out => out.e ? { message: out.e.message, code: out.e.code, notSent: out.e.notSent } : out.r;

test('第一条写进去后终端弹出选择框：几秒内按未发出落定，写清原因，不补回车替人选', { timeout: 30000 }, async () => {
  const h = harness({ onWrite: data => data === '\r' ? DIALOG : '' });
  const started = Date.now();
  const out = await send(h);
  const diag = JSON.stringify({ elapsed: Date.now() - started, out: show(out), enters: h.enters() });
  assert.ok(out.e, '不能当成送达或「待确认」：' + diag);
  assert.equal(out.e.code, 'cli-choice-pending', diag);
  assert.equal(out.e.notSent, true, diag);
  assert.match(out.e.message, /选择框/, diag);
  assert.match(out.e.message, /打开 CLI/, diag);
  assert.ok(Date.now() - started < 5000, '几秒内落定，不等开工窗口跑满：' + diag);
  assert.equal(h.enters(), 1, '只按过发送那一次回车，不补回车替人选：' + diag);
});

test('发之前只有底栏的选择框已经画在输入框之后（两者同屏）：不写正文、不按键，按未发出报选择框', { timeout: 30000 }, async () => {
  const h = harness({ initial: IDLE + BARE_DIALOG });
  const out = await send(h);
  const diag = JSON.stringify({ out: show(out), writes: h.writes });
  assert.ok(out.e, diag);
  assert.equal(out.e.code, 'cli-choice-pending', diag);
  assert.equal(out.e.notSent, true, diag);
  assert.deepEqual(h.writes, [], '不往终端写任何键：' + diag);
});

test('没有选择框：照常发出并等开工，不误报', { timeout: 30000 }, async () => {
  const h = harness();
  const out = await send(h);
  assert.equal(out.e, undefined, String(out.e?.message));
  assert.ok(h.writes.includes('\r'));
});

test('复核 2A：问题里本身带「press enter to confirm」等字样、按回车后回显：不误判成选择框', { timeout: 30000 }, async () => {
  const h = harness({ onWrite: data => data });   // 终端把写进去的正文原样回显
  const out = await send(h, '请检查代码里关于 版本更新提醒 和 press enter to confirm 的匹配逻辑');
  const diag = JSON.stringify({ out: show(out), enters: h.enters() });
  assert.notEqual(out.e?.code, 'cli-choice-pending', '已提交的问题不能报成未发出：' + diag);
  assert.ok(h.writes.includes('\r'), diag);
});

test('复核 2B：上一轮回答里出现过这些字样、差量重绘没有重发底栏：之后的轮次照常发出，不被永久拦下', { timeout: 30000 }, async () => {
  const ring = IDLE + '\x1b[5;1H 上一轮回答：代码里检测到 Quick safety check 或 版本更新提醒 时会拦截。\r\n';
  const h = harness({ initial: ring });
  const out = await send(h, '继续分析下一步');
  const diag = JSON.stringify({ out: show(out), writes: h.writes.length });
  assert.notEqual(out.e?.code, 'cli-choice-pending', diag);
  assert.ok(h.writes.includes('\r'), '正文照常发出：' + diag);
});

test('复核 2C：已经开工、流式回答里带「Use ↑/↓ to move」、hook 还没到：不误报未发出', { timeout: 30000 }, async () => {
  const h = harness({ onWrite: data => data === '\r'
    ? '\r\n ⠋ Thinking... (esc to interrupt)\r\n 正在分析：键盘提示 Use ↑/↓ to move 出现在菜单组件里。\r\n' : '' });
  const out = await send(h, '分析菜单组件');
  const diag = JSON.stringify({ out: show(out) });
  assert.notEqual(out.e?.code, 'cli-choice-pending', diag);
});

test('复核 P1-2：终端在等人选择、这条没发出——卡片写清原因，给「打开 CLI」「重试」，不给「提取」', () => {
  const { classifyProviderFailure } = require('../core/groupchat-attempt-protocol');
  const CardState = require('../renderer/groupchat-answer-card-state');
  const reason = '终端里弹出了一个选择框在等人处理，CodeAgent 没有开始处理这条消息（未发出）；Hub 没有替你按回车选择。请点「打开 CLI」在终端里处理完，再重发这条。';
  // 和 main/groupchat/dispatcher.js 发送抛错时的调用一致。
  const failure = classifyProviderFailure({ code: 'cli-choice-pending', reason, force: true });
  const message = { id: 'a1', role: 'assistant', sid: 's1', turnNum: 1, status: 'errored', content: '', failure, statusReason: reason };
  const failureText = CardState.answerFailureText(message);
  const plan = CardState.plan({ message, opts: {}, state: { currentMode: 'idle', currentTurn: 1, turns: [] }, failureText });
  const diag = JSON.stringify({ code: failure?.code, failureText, exposed: plan.exposed });
  assert.match(failureText, /选择框/, '原因写清：' + diag);
  assert.match(failureText, /没有发出/, diag);
  assert.doesNotMatch(failureText, /本轮异常结束/, diag);
  assert.ok(plan.exposed.includes('openCli'), diag);
  assert.ok(plan.exposed.includes('retryFailed'), diag);
  assert.ok(!plan.exposed.includes('extract'), '没发出就没有可提取的回答：' + diag);
});

// 复核 99295072b（m14）：仓里有实录的三类真实框不能漏判。
const STATUS = ' │ Bypass (Cycle shift+tab) | GLM │\r\n';
for (const [name, frame] of [
  ['信任目录框（Select option ↑ ↓ | Confirm Enter | No, exit Esc）',
    '\r\n Quick safety check: Is this a project you created or one you trust?\r\n ❯ 1. Yes, I trust this folder\r\n   2. No, exit\r\n Select option ↑ ↓ | Confirm Enter | No, exit Esc\r\n'],
  ['OpenTUI 选择框（Navigate ↑ ↓ | Select enter | Back esc）',
    '\r\n 恢复会话方式\r\n   从中断处继续\r\n   重新开始\r\n Navigate ↑ ↓ | Select enter | Back esc\r\n'],
  ['居中弹窗盖住输入框、最底下还留着状态栏',
    '\x1b[2J\x1b[H\r\n   ┌ 版本更新提醒 ┐\r\n   │ 有新版本 │\r\n   Select ↑ ↓ | Confirm Enter | 退出 Esc\r\n' + STATUS],
]) test(`复核 99295072b：${name}在写入后弹出，同样几秒内按未发出落定`, { timeout: 30000 }, async () => {
  const h = harness({ onWrite: data => data === '\r' ? frame : '' });
  const started = Date.now();
  const out = await send(h);
  const diag = JSON.stringify({ elapsed: Date.now() - started, out: show(out), enters: h.enters() });
  assert.equal(out.e?.code, 'cli-choice-pending', diag);
  assert.ok(Date.now() - started < 5000, diag);
  assert.equal(h.enters(), 1, diag);
});
