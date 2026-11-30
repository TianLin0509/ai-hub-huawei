'use strict';
// 2026-11-30 黄区群聊：成员（CodeAgent）一直 cli-not-ready，群聊里发给它的话没反应；在后台终端手动输入一次后才好。
// CodeAgent 当天换了长公告「📢📢 预告同步：CodeAgent 桌面版以任务为中心构建可视化交互界面…敬请期待~」，改为逐字定位重画
// （黄区 cli-start-timeouts 实录：ESC[1;78H…视 ESC[1;80H…化 ESC[1;82H…交）。字节流的「画面稳定」等不到，
// 滚久了还会把输入框挤出 1 MB 终端记录。修法：waitCliReady 对 CodeAgent 加画面镜像兜底，只有空闲输入框才算就绪。
const test = require('node:test');
const assert = require('node:assert/strict');
const detector = require('../core/group-chat-cli-ready-detector');
const watcher = require('../core/group-chat-watcher');

const TEXT = [...'📢📢 预告同步：CodeAgent 桌面版以任务为中心构建可视化交互界面，支持任务统一管理和过程&结果丰富展示等，当前正在最后打磨中，即将上线，上线信息后续将统一同步，敬请期待~      '];
const wide = ch => /[一-鿿＀-￯]|📢/u.test(ch);
// 实录画法：横幅窗口里每个格子单独定位、单独上色后写一个字。
function perCharStep(off) {
  let col = 30, out = '';
  for (let k = 0; k < 40; k++) {
    const ch = TEXT[(off + k) % TEXT.length];
    out += `\x1b[1;${col}H\x1b[38;2;0;0;0m\x1b[48;2;240;240;240m${ch}\x1b[0m`;
    col += wide(ch) ? 2 : 1;
  }
  return out;
}
const IDLE_BOX = ['      ╭────────────────────────────────────────────────────────────────────╮',
  '      │ > Anything I can assist you with? (Ctrl+J 换行 · esc×2 清空 · ↑↓ 历史)      │',
  '      │                                                                    │',
  '      │ Bypass (Cycle shift+tab) | GLM-5.2-WX-Auto          @  ✲  ↵  ▷   │',
  '      ╰────────────────────────────────────────────────────────────────────╯'];
const draw = (rows, at = 10) => '\x1b[2J\x1b[1;1H ★ 公告 ｜\x1b[1;110HClose(Alt+X)' + rows.map((line, i) => `\x1b[${i + at};1H${line}`).join('') + '\x1b[11;12H';

// 会话替身：ring 是字节流（可被挤满），snapshot 是完整终端状态；live 让测试在等待期间继续往终端写。
function fakeSession(sid, initial, { ringLimit = 1_048_576 } = {}) {
  let full = initial, listeners = [], snapshots = 0;
  const sm = {
    getSession: () => ({ id: sid, kind: 'codeagent' }),
    getSessionBuffer: () => full.slice(-ringLimit),
    getGroupChatLastActivity: () => Date.now(),
    getSessionBufferSnapshot: async () => { snapshots += 1; return { text: full, seq: 1, cols: 130, rows: 30 }; },
    on(event, fn) { if (event === 'output') listeners.push(fn); },
    removeListener(event, fn) { listeners = listeners.filter(item => item !== fn); },
  };
  return { sm, write(data) { full += data; for (const fn of listeners) fn({ sessionId: sid, data, seq: 2 }); }, snapshots: () => snapshots, full: () => full };
}
async function waitWithMarquee(session, sid, maxMs, extra = () => '') {
  detector.cleanup(sid);
  watcher.init({ sessionManager: session.sm, cliReadyDetector: detector });
  let off = 0;
  const timer = setInterval(() => session.write(perCharStep(off++) + extra(off)), 200);
  try { return await watcher.waitCliReady(sid, 'codeagent', maxMs); }
  finally { clearInterval(timer); detector.cleanup(sid); }
}

test('idle input box under the long per-char announcement → ready (screen mirror), screen opened once', async () => {
  const s = fakeSession('mq-idle', draw(IDLE_BOX));
  const started = Date.now();
  assert.equal(await waitWithMarquee(s, 'mq-idle', 12000), true);
  assert.ok(Date.now() - started < 8000, `took ${Date.now() - started}ms`);
  // 11-30 主干的 detector 修复已能在字节流里认出逐字公告：这时不用开屏；需要兜底时也只开一次。
  assert.ok(s.snapshots() <= 1, `snapshots ${s.snapshots()}`);
});

test('input box pushed out of the 1 MB terminal record → still ready from the screen mirror', async () => {
  let initial = draw(IDLE_BOX), off = 0;
  while (initial.length < 1_100_000) initial += perCharStep(off++);
  const s = fakeSession('mq-evicted', initial);
  assert.ok(!s.sm.getSessionBuffer().includes('Anything I can assist'), 'precondition: marker evicted from the ring');
  assert.equal(await waitWithMarquee(s, 'mq-evicted', 12000), true);
});

const notReady = {
  'answer still running': [' ⠋ Running… (12s · esc to interrupt)', '', ...IDLE_BOX],
  'arrow-key permission menu': [' ● Bash(dir)', '', ' Allow this command?', ' ❯ Allow once', '   Allow always', '   Reject', '', ' Navigate ↑ ↓ | Select enter | Back esc'],
  'bypass warning': ['  WARNING: CodeAgent running in Bypass Permissions mode', '', '  ❯ 1. No, exit', '    2. Yes, I accept', '', '  Enter to confirm · Esc to cancel'],
  'still starting, no input box': ['Connecting MCP 3/9', 'Loading…'],
};
for (const [name, rows] of Object.entries(notReady)) {
  test(`screen mirror does not pass: ${name}`, async () => {
    // 先滚够 1.1 MB，把就绪标记挤出字节流，只剩画面镜像能判断（专测兜底的拦截条件）。
    let initial = draw(rows, 5), off = 0;
    while (initial.length < 1_100_000) initial += perCharStep(off++);
    const s = fakeSession('mq-' + name, initial);
    assert.equal(await waitWithMarquee(s, 'mq-' + name, 6500), false);
  });
}

test('real output still changing below the idle box → not ready', async () => {
  let initial = draw(IDLE_BOX), off = 0;
  while (initial.length < 1_100_000) initial += perCharStep(off++);
  const s = fakeSession('mq-mcp', initial);
  assert.equal(await waitWithMarquee(s, 'mq-mcp', 6500, i => `\x1b[20;1HConnecting MCP ${i}/99`), false);
});
