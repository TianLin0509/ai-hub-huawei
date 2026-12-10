'use strict';
// 压测（2026-12-06）：一轮几百次工具调用时，每个工具 hook 都把整张工作中的卡片重画一遍、每次都把几百条进展重新过
// Markdown + DOMPurify，界面进程 225 秒里忙 202 秒，最后被 Hub 判定挂死、整窗重载。
// 这里钉住两处降载：同一段文字的渲染结果缓存；同一张卡的 hook 重画按耗时自适应合并（空闲时第一下仍立即画）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTextRenderCache, createRerenderCoalescer } = require('../renderer/render-throttle');

test('文字渲染缓存：同一段文字只渲染一次，结果一致', () => {
  let calls = 0;
  const render = createTextRenderCache(text => { calls++; return `<p>${text}</p>`; });
  assert.equal(render('第 1 步'), '<p>第 1 步</p>');
  assert.equal(render('第 1 步'), '<p>第 1 步</p>');
  assert.equal(render('第 2 步'), '<p>第 2 步</p>');
  assert.equal(calls, 2);
  assert.equal(render(undefined), '<p></p>');
});

test('文字渲染缓存：按条数淘汰最久没用的，总字数有上限，超长文字不进缓存', () => {
  let calls = 0;
  const render = createTextRenderCache(text => { calls++; return text.toUpperCase(); }, { maxEntries: 2, maxChars: 1000, maxTextChars: 50 });
  render('a'); render('b'); render('a'); render('c'); // b 最久没用，被挤掉
  assert.deepEqual(render.stats().entries, 2);
  calls = 0; render('a'); render('c'); assert.equal(calls, 0);
  render('b'); assert.equal(calls, 1);
  const long = 'x'.repeat(60);
  calls = 0; render(long); render(long); assert.equal(calls, 2, '超过单条上限的文字每次重算、不占缓存');
  const big = createTextRenderCache(t => t, { maxEntries: 100, maxChars: 30, maxTextChars: 50 });
  for (let i = 0; i < 10; i++) big(String(i).repeat(5));
  assert.ok(big.stats().chars <= 30, JSON.stringify(big.stats()));
});

function fakeClock() {
  let t = 0; const timers = [];
  return {
    now: () => t,
    setTimer: (fn, ms) => { const timer = { at: t + ms, fn }; timers.push(timer); return timer; },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > end) break;
        timers.shift(); t = next.at; next.fn();
      }
      t = end;
    },
    pending: () => timers.length,
    tick: ms => { t += ms; },
  };
}

test('hook 重画合并：空闲时第一下立即同步画，和原来一样', () => {
  const clock = fakeClock(); const drawn = [];
  const schedule = createRerenderCoalescer(id => drawn.push([id, clock.now()]), { now: clock.now, setTimer: clock.setTimer });
  assert.equal(schedule('turn-1'), 'now');
  assert.deepEqual(drawn, [['turn-1', 0]]);
  clock.advance(1000);
  assert.equal(schedule('turn-1'), 'now', '隔得够久的下一个 hook 也立即画');
  assert.equal(drawn.length, 2);
});

test('hook 重画合并：密集 hook 合成一次，最后一下一定画到', () => {
  const clock = fakeClock(); const drawn = [];
  const schedule = createRerenderCoalescer(id => drawn.push(id), { now: clock.now, setTimer: clock.setTimer, minGapMs: 120 });
  schedule('t'); // 立即
  for (let i = 0; i < 10; i++) { clock.advance(10); schedule('t'); }
  assert.equal(drawn.length, 1);
  assert.equal(clock.pending(), 1, '间隔内的 10 次只排了 1 次');
  clock.advance(200);
  assert.equal(drawn.length, 2, '间隔结束补画一次，最新状态不丢');
  assert.equal(clock.pending(), 0);
});

test('hook 重画合并：卡越大（重画越慢）间隔越长，重画最多占约 1/5 时间', () => {
  const clock = fakeClock(); let busy = 0;
  const cost = 200; // 每次重画 200ms（几百条进展的大卡）
  const schedule = createRerenderCoalescer(() => { clock.tick(cost); busy += cost; }, { now: clock.now, setTimer: clock.setTimer, minGapMs: 120, costFactor: 4 });
  // 每 150ms 来一个 hook，持续 60 秒（原来每个都同步重画：需要 400 次 × 200ms = 80 秒，跟不上、界面永远在忙）
  for (let elapsed = 0; elapsed < 60000; elapsed += 150) { schedule('big'); clock.advance(150); }
  clock.advance(5000);
  const share = busy / clock.now();
  assert.ok(share <= 0.22, `重画占比 ${share.toFixed(2)}`);
  assert.ok(busy >= cost * 50, `仍持续刷新（${busy / cost} 次）`);
});

test('hook 重画合并：不同卡互不影响，重画出错也不卡住后续', () => {
  const clock = fakeClock(); const drawn = [];
  let fail = true;
  const schedule = createRerenderCoalescer(id => { if (id === 'bad' && fail) { fail = false; throw new Error('boom'); } drawn.push(id); }, { now: clock.now, setTimer: clock.setTimer });
  assert.equal(schedule('a'), 'now');
  assert.equal(schedule('b'), 'now');
  assert.throws(() => schedule('bad'));
  clock.advance(500);
  assert.equal(schedule('bad'), 'now');
  assert.deepEqual(drawn, ['a', 'b', 'bad']);
});

test('hook 重画合并：大卡的间隔有上限（最长 1.5 秒）', () => {
  const clock = fakeClock(); const at = [];
  const schedule = createRerenderCoalescer(() => { at.push(clock.now()); clock.tick(2000); }, { now: clock.now, setTimer: clock.setTimer });
  schedule('huge'); schedule('huge');
  clock.advance(10000);
  assert.equal(at.length, 2);
  assert.equal(at[1] - (at[0] + 2000), 1500, '耗时 2 秒的重画之后最多再等 1.5 秒');
});

test('hook 重画合并：flush 立即画完排队的、cancel 丢掉排队的；按会话分组', () => {
  const clock = fakeClock(); const drawn = [];
  const c = createRerenderCoalescer(id => drawn.push(id), { now: clock.now, setTimer: clock.setTimer, clearTimer: t => { t.fn = () => {}; } });
  c.schedule('a1', { group: 'A' }); c.schedule('b1', { group: 'B' }); // 立即
  clock.tick(10);
  c.schedule('a1', { group: 'A' }); c.schedule('b1', { group: 'B' }); // 排队
  assert.equal(c.pending('a1'), true);
  assert.equal(c.flushGroup('A'), 1, '回合结束 / 切到 A：A 的排队立即画');
  assert.deepEqual(drawn, ['a1', 'b1', 'a1']);
  assert.equal(c.pending('a1'), false);
  assert.equal(c.cancelGroup('B'), 1, '新回合开始：B 的旧卡排队丢掉');
  clock.advance(5000);
  assert.deepEqual(drawn, ['a1', 'b1', 'a1'], '被 cancel 的不会再反刷旧卡');
  clock.tick(10); c.schedule('a1'); clock.tick(5); c.schedule('a1');
  assert.equal(c.cancel('a1'), 1, '回合已完成：丢掉这张卡排队的重画');
  assert.equal(c.flush('a1'), 0);
  clock.advance(5000);
  assert.equal(drawn.length, 4);
  assert.equal(c.flushGroup('nobody'), 0);
});

test('flush 里重画出错只记日志，不打断收尾 / 选会话', () => {
  const clock = fakeClock(); const warn = console.warn; const warned = [];
  let fail = false;
  const c = createRerenderCoalescer(() => { if (fail) throw new Error('boom'); }, { now: clock.now, setTimer: clock.setTimer, clearTimer: t => { t.fn = () => {}; } });
  console.warn = (...a) => warned.push(a.join(' '));
  try {
    c.schedule('t', { group: 'S' }); clock.tick(5);
    assert.equal(c.schedule('t', { group: 'S' }), 'scheduled');
    fail = true;
    assert.doesNotThrow(() => c.flushGroup('S'), '回合结束 / 选会话时不抛');
    clock.tick(500); fail = false; c.schedule('t'); clock.tick(5); c.schedule('t'); fail = true;
    assert.doesNotThrow(() => c.flush('t'));
  } finally { console.warn = warn; }
  assert.equal(warned.filter(w => /boom/.test(w)).length, 2);
});

test('文字渲染缓存：单条很大时只跳过，不清掉整张表', () => {
  let calls = 0;
  const render = createTextRenderCache(t => { calls++; return t; }, { maxEntries: 100, maxChars: 400, maxTextChars: 10000 });
  render('a'); render('b');
  render('x'.repeat(150)); // 150+150 > 400/4，不进缓存
  assert.equal(render.stats().entries, 2);
  calls = 0; render('a'); render('b'); assert.equal(calls, 0);
});

test('接线：工具 hook 走合并调度并在结束 / 新回合 / 完成 / 切会话时 flush 或 cancel；卡片 Markdown 走缓存', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8').split(String.fromCharCode(13)).join('');
  const fn = renderer.slice(renderer.indexOf('function _upsertLiveHookActivity('), renderer.indexOf('// Claude Code hooks drive the session state.'));
  assert.match(fn, /liveHookRerenders\(\)\.schedule\(card\.dataset\.turnId, \{ group: session\.id \}\)/);
  assert.doesNotMatch(fn, /\brerenderTurn\(card\.dataset\.turnId\)/);
  assert.match(renderer, /var liveHookRerenderCoalescer;[^\n]*\nfunction liveHookRerenders\(\)/, '函数声明 + var，没有暂时性死区');
  assert.match(renderer, /queueMicrotask\(\(\) => liveHookRerenders\(\)\.schedule\(turn\.id, \{ group: sessionId \}\)\)/);
  assert.match(renderer, /if \(event === 'stop' \|\| event === 'stop-failure'\) liveHookRerenders\(\)\.flushGroup\(sessionId\);\n  if \(event === 'stop'\) \{/);
  assert.equal((renderer.match(/if \(!transition\.applied\) return;\n  liveHookRerenders\(\)\.cancelGroup\(/g) || []).length, 2, '两条提问提交路径都 cancel');
  assert.match(renderer, /if \(!runtimeActive \|\| ownsLivePresentation\) \{\n      liveHookRerenders\(\)\.cancel\(turn\.id\);/);
  const selAt = renderer.indexOf('async function selectSession(id, opts = {}) {');
  const sel = renderer.slice(selAt, selAt + 600);
  assert.match(sel, /if \(activeSessionId && activeSessionId !== id\) liveHookRerenders\(\)\.flushGroup\(activeSessionId\);/, '切走前刷当前会话（卡还挂着），不是目标会话');
  assert.doesNotMatch(sel, /flushGroup\(id\)/);
  const cards = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'turn-card-renderer.js'), 'utf8').split(String.fromCharCode(13)).join('');
  assert.match(cards, /function renderMarkdownPreservingLocalPaths\(text\) \{ return markdownCache\(text\); \}/);
  assert.match(cards, /createTextRenderCache\(text => renderMarkdownUncached\(text\)\)/);
  assert.match(cards, /dispose\(\) \{ disposed = true;[^\n]*?markdownCache\.clear\(\);/, '公式按需加载后 dispose 先撤公式就绪监听，再清 Markdown 缓存');
});
