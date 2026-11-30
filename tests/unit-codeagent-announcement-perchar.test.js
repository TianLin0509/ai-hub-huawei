'use strict';
// 2026-11-30 黄区、绿区同时出现（黄区 10:53 首例）：CodeAgent 公告换成长文后改成逐字重画——
// 每个字前面各有一次光标定位，每秒约 6 帧、1 万多字符；「★ 公告」「Close(Alt+X)」只在启动时画一次。
// 11-28 的「忽略公告行」只在最近 5 万字符里找公告标记、只认整段对得上公告原文的写入，于是画面永远「不稳定」，
// 60 秒报 cli-not-ready，新开的 CodeAgent 会话一条都发不出去。夹具里的两帧是两区现场文件末尾的真实字节（浅色 / 深色主题）。
const test = require('node:test');
const assert = require('node:assert/strict');
const detector = require('../core/group-chat-cli-ready-detector');
const REAL = require('./fixtures/codeagent-announcement-perchar-20261130.json').frames;

const TEXT = '📢📢 预告同步：CodeAgent 桌面版以任务为中心构建可视化交互界面，支持任务统一管理和过程&结果丰富展示等，当前正在最后打磨中，即将上线，上线信息后续将统一同步，敬请期待~';
const RING = [...(TEXT + ' '.repeat(30))];
const wide = ch => /[⺀-꓏＀-｠]/.test(ch) || ch.codePointAt(0) >= 0x1F300;
const FROM = 12, WIDTH = 80;
const SGR = '\x1b[38;2;0;0;0m\x1b[48;2;240;240;240m';

// 按真实字节的样子画一帧：ASCII 连着写，遇到中文字（两格）就结束这一段，下一段重新定位。
function frame(offset, row = 1, ring = RING) {
  let out = '\x1b[?2026h\x1b[?25l', col = FROM, k = offset, seg = '', segCol = col;
  const flush = () => { if (seg) out += `\x1b[${row};${segCol}H${SGR}${seg}\x1b[0m`; seg = ''; };
  while (col < FROM + WIDTH) {
    const g = ring[k++ % ring.length];
    if (!seg) segCol = col;
    seg += g; col += wide(g) ? 2 : 1;
    if (wide(g)) flush();
  }
  flush();
  return out + '\x1b[0m\x1b[13;18H\x1b[?25h\x1b[?2026l';
}

// 启动首屏：第 1 行是横幅（前缀、正文、关闭提示），下面是 Logo 与输入框（与 11-28 实录同形）。
const SCREEN = [
  '',
  '              ██████   ██████  ███████  ████████  ██████   ███████ ████████ ██    ██ ████████            ',
  '      ╭────────────────────────────────────────────────────────────────────────────────────────────╮     ',
  '      │ > Anything I can assist you with? (Ctrl+J 换行 · esc×2 清空 · ↑↓ 历史)                     │     ',
  '      │                                                                                            │     ',
  '      │ Bypass (Cycle shift+tab) | GLM-5.2-WX-Auto                                    @  ✲  ↵  ▷   │     ',
  '      ╰────────────────────────────────────────────────────────────────────────────────────────────╯     ',
].join('\r\n');
const START_WITH_PREFIX = '\x1b[1;1H ★ 公告 ｜ ' + TEXT.slice(0, 30) + ' Close(Alt+X) \r\n' + SCREEN;
const START_NO_PREFIX = '\x1b[1;1H\r\n' + SCREEN;

function withClock(fn) {
  const real = Date.now; let now = 2_000_000;
  Date.now = () => now;
  try { return fn(ms => { now += ms; }); } finally { Date.now = real; }
}

// 每 100ms 来问一次（与 waitCliReady 相同），其间 CLI 画了 frames 帧；返回第几毫秒判就绪，没判就绪返回 -1。
function readyAfter(sid, start, { ms = 8000, perPoll = 1, offset = 0, ring = RING, extra = () => '' } = {}) {
  return withClock(tick => {
    detector.cleanup(sid);
    let buf = start, k = offset;
    for (let t = 0; t <= ms; t += 100) {
      for (let i = 0; i < perPoll; i++) buf += frame(k++, 1, ring);
      buf += extra(t);
      if (detector.isReady(sid, 'codeagent', buf)) { detector.cleanup(sid); return t; }
      tick(100);
    }
    detector.cleanup(sid);
    return -1;
  });
}

test('逐字重画的长公告在滚：输入框早已就绪 → 几秒内判就绪（有「★ 公告」前缀）', () => {
  const at = readyAfter('pc-prefix', START_WITH_PREFIX);
  assert.ok(at >= 0 && at <= 3000, `应在 3 秒内判就绪，实际 ${at}`);
});

test('没有「★ 公告」前缀、只有滚动正文（📢 时有时无）→ 同样判就绪', () => {
  const at = readyAfter('pc-noprefix', START_NO_PREFIX);
  assert.ok(at >= 0 && at <= 3000, `应在 3 秒内判就绪，实际 ${at}`);
});

test('已经滚了很久（📢 滚出画面、只剩后半句）才来问 → 仍判就绪', () => {
  // 先滚 300 帧（约 50 秒、50 万字符，仍在 1 MB 环形缓冲以内），从后半句开始问。
  let start = START_WITH_PREFIX;
  for (let k = 0; k < 300; k++) start += frame(k);
  const at = readyAfter('pc-long', start, { offset: 300 + 50 });
  assert.ok(at >= 0 && at <= 3000, `应在 3 秒内判就绪，实际 ${at}`);
});

test('公告在滚，同时输入框后还有真实输出（MCP 逐个连上）→ 输出没停就不判就绪', () => {
  const at = readyAfter('pc-mcp', START_WITH_PREFIX, { ms: 3000, extra: t => `\x1b[30;1HConnecting MCP ${t}/9` });
  assert.equal(at, -1);
});

test('只有公告、还没画输入框 → 不判就绪', () => {
  const at = readyAfter('pc-banner-only', '\x1b[1;1H ★ 公告 ｜ \r\n' + ' '.repeat(600), { ms: 3000 });
  assert.equal(at, -1);
});

test('两区现场的真实帧（浅色、深色主题）：剔除后不留下任何公告文字', () => {
  for (const theme of ['light', 'dark']) {
    let raw = START_WITH_PREFIX;
    for (let k = 0; k < 120; k++) raw += frame(k);
    raw += REAL[theme].join('');
    const left = detector.terminalText(detector.stripAnnouncementWrites(raw)).slice(-240);
    assert.ok(/Anything I can assist you with|GLM-5\.2-WX-Auto|╯/.test(left), `${theme}: 尾部应回到输入框，实际 ${JSON.stringify(left.slice(-80))}`);
    assert.ok(!/桌面版|任务|敬请期待/.test(left), `${theme}: 不应留下公告文字`);
  }
});

test('横幅那一行被真实输出复用（清行后写 Connecting MCP）→ 保留，照常算变化', () => {
  let raw = START_WITH_PREFIX;
  for (let k = 0; k < 40; k++) raw += frame(k);
  raw += '\x1b[1;1H\x1b[K\x1b[38;2;200;200;200mConnecting MCP 3/9';
  assert.ok(detector.terminalText(detector.stripAnnouncementWrites(raw)).includes('Connecting MCP 3/9'));
});

test('1 MB 缓冲（公司 Hub 终端环形缓冲上限）每次判断的耗时有界', () => {
  let raw = START_WITH_PREFIX;
  for (let k = 0; raw.length < 1024 * 1024; k++) raw += frame(k);
  raw = raw.slice(-1024 * 1024);
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 5; i++) detector.stripAnnouncementWrites(raw);
  const each = Number(process.hrtime.bigint() - t0) / 5e6;
  assert.ok(each < 150, `每次 ${each.toFixed(1)} ms`);
});

// ---- 审查反例（Antigravity 与独立审查，2026-11-30）----

test('缓冲里只有一次公告标记 → 仍认出横幅行（全局正则 lastIndex 不能吞掉首个命中）', () => {
  const raw = '\x1b[1;1H ★ 公告 ｜ 新版本说明\r\n' + SCREEN;
  assert.ok(!detector.stripAnnouncementWrites(raw).includes('★ 公告'));
  assert.ok(!detector.stripAnnouncementWrites(raw).includes('★ 公告'), '第二次调用结果一致');
});

test('英文较多的公告：右边缘逐格露出的半截词不留残渣，几秒内判就绪', () => {
  const ring = [...('📢📢 Notice: CodeAgent Desktop preview, unified task management & rich results, coming soon ~' + ' '.repeat(30))];
  const at = readyAfter('pc-ascii', START_WITH_PREFIX, { ring });
  assert.ok(at >= 0 && at <= 3000, `应在 3 秒内判就绪，实际 ${at}`);
});

test('横幅行清行后被逐字状态复用（每 100ms 换一个字）→ 一直在变，不判就绪', () => {
  let raw = START_WITH_PREFIX;
  for (let k = 0; k < 40; k++) raw += frame(k);
  const at = readyAfter('pc-reuse-cjk', raw, { ms: 3000, perPoll: 0, extra: t => `\x1b[1;1H\x1b[2K\x1b[1;3H${'任务管理同步'[(t / 100) % 6]}` });
  assert.equal(at, -1);
});

test('整屏清掉后第 1 行只剩单字进度在变 → 不判就绪（旧公告残片不能让它被当成横幅）', () => {
  let raw = START_WITH_PREFIX;
  for (let k = 0; k < 40; k++) raw += frame(k);
  raw += '\x1b[2J\x1b[1;1HConnecting MCP 0/9' + '\r\n' + SCREEN;
  const at = readyAfter('pc-2j', raw, { ms: 3000, perPoll: 0, extra: t => `\x1b[1;16H${(t / 100) % 10}` });
  assert.equal(at, -1);
});

test('省略行号的 ESC[H、段内用 ESC[nC 右移的公告写法 → 同样剔除', () => {
  let raw = START_WITH_PREFIX;
  for (let k = 0; k < 40; k++) raw += frame(k);
  raw += '\x1b[H ★ 公告 ｜ ' + '\x1b[1;12H📢📢\x1b[1C预告同步：CodeAgent';
  const left = detector.terminalText(detector.stripAnnouncementWrites(raw)).slice(-120);
  assert.ok(!/公告|预告同步|CodeAgent/.test(left), JSON.stringify(left));
});

// ---- 复审反例（Antigravity 窄复审，2026-11-30）----

// 按真实节拍来问（轮询 100ms 加上每次耗时，常是 105–120ms，不与 300ms 整除）：0、105、…、1470，然后 1520 起每 105ms。
// 1365ms 起输入框下方开始逐个打出 MCP 连接（一直在变）；返回第一次判就绪的毫秒数，没判就绪返回 -1。
const LATE_TIMES = [...Array.from({ length: 15 }, (_, i) => i * 105), ...Array.from({ length: 15 }, (_, i) => 1520 + i * 105)];
function readyWithLateOutput(sid, start, { banner = true } = {}) {
  return withClock(tick => {
    detector.cleanup(sid);
    let buf = start, k = 0, prev = 0;
    try {
      for (const t of LATE_TIMES) {
        tick(t - prev); prev = t;
        if (banner) buf += frame(k++);
        if (t >= 1365) buf += `\r\nConnecting MCP ${t}/9`;
        if (detector.isReady(sid, 'codeagent', buf)) return t;
      }
      return -1;
    } finally { detector.cleanup(sid); }
  });
}

test('签名缓存：快到 1.5 秒时才来的真实输出 → 不能拿旧签名放行（有公告）', () => {
  assert.equal(readyWithLateOutput('pc-cache-banner', START_WITH_PREFIX), -1);
});

test('签名缓存：没有公告的会话不受缓存影响，快到 1.5 秒时的新输出照常拦住', () => {
  assert.equal(readyWithLateOutput('pc-cache-plain', '\x1b[1;1H\r\n' + SCREEN, { banner: false }), -1);
});

test('签名缓存：阻断弹窗出现又消失后，尾部仍在变 → 不判就绪', () => {
  withClock(tick => {
    const sid = 'pc-cache-blocker';
    detector.cleanup(sid);
    let buf = START_WITH_PREFIX + frame(0);
    assert.equal(detector.isReady(sid, 'codeagent', buf), false);
    tick(105); buf += '\r\n版本更新提醒';
    assert.equal(detector.isReady(sid, 'codeagent', buf), false);
    tick(105); buf += '\x1b[2J\x1b[1;1H ★ 公告 ｜ \r\n' + SCREEN;
    for (let t = 0, k = 1; t <= 3000; t += 105) {
      buf += frame(k++) + `\r\nConnecting MCP ${t}/9`;
      assert.equal(detector.isReady(sid, 'codeagent', buf), false, `t=${t}`);
      tick(105);
    }
    detector.cleanup(sid);
  });
});

test('公告段内用 ESC[nC 隔开词（不含 📢 / 预告同步）→ 同样剔除', () => {
  let raw = START_WITH_PREFIX;
  for (let k = 0; k < 40; k++) raw += frame(k);
  raw += '\x1b[1;12HCodeAgent\x1b[1C桌面版以任务为中心';
  const left = detector.terminalText(detector.stripAnnouncementWrites(raw)).slice(-120);
  assert.ok(!/CodeAgent|桌面版/.test(left), JSON.stringify(left));
});

test('120 列终端：首屏 Close(Alt+X) 画在滚动区右边之外 → 右缘露出的半截英文词照常剔除，几秒内判就绪', () => {
  const start = '\x1b[1;1H ★ 公告 ｜ ' + TEXT.slice(0, 30) + '\x1b[1;105HClose(Alt+X)\r\n' + SCREEN;
  const ring = [...('📢📢 Notice: CodeAgent Desktop preview, unified task management & rich results, coming soon ~' + ' '.repeat(30))];
  const at = readyAfter('pc-120col', start, { ring });
  assert.ok(at >= 0 && at <= 3000, `应在 3 秒内判就绪，实际 ${at}`);
});
