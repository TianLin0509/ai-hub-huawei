'use strict';
// 结构化会话的静默兜底行（renderer/live-silence-line.js）：回合在跑、卡片 15 秒没有新可见内容时写正在做什么、做了多久、
// 是否可能卡住；只对 channelPrimary==='structured' 的会话挂出。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { silenceLine, lastStep, visibleSignature } = require('../renderer/live-silence-line');

const T0 = Date.parse('2026-11-30T15:20:42Z');
const tools = n => Array.from({ length: n }, (_, i) => ({ id: 't' + i, name: i % 2 ? 'Bash' : 'Read', status: 'completed',
  input: i % 2 ? { command: 'cd C:/x && grep -n foo core/a.js' } : { file_path: 'C:/Users/x/claude-session-hub/core/session-manager.js' },
  startedAt: T0 + i * 1000, completedAt: T0 + i * 1000 + 500 }));

test('兜底行：15 秒内有新可见内容不出；超过 15 秒写「正在工作 · 已 N 分钟 · 最近一步：读 xxx.js（N 秒前）」', () => {
  const turns = [{ role: 'user', id: 'u' }, { role: 'assistant', id: 'a', toolCalls: tools(40) }];
  const last = T0 + 39 * 1000 + 500;
  assert.equal(silenceLine({ now: last + 10000, startedAt: T0, lastVisibleAt: last, lastEventAt: last, turns }), null);
  const now = T0 + 18 * 60000 + 54000;
  const line = silenceLine({ now, startedAt: T0, lastVisibleAt: last, lastEventAt: now - 3000, turns });
  assert.equal(line.stuck, false);
  assert.match(line.text, /^Claude 正在工作 · 已 18 分钟 · 最近一步：/);
  assert.equal(lastStep(turns).text, '跑 grep -n foo core/a.js', '命令去掉 cd 前缀');
  assert.equal(lastStep([{ role: 'assistant', toolCalls: tools(1) }]).text, '读 session-manager.js', '文件只留文件名');
});

test('兜底行：非结构化卡片保持 3 分钟门限（全关零影响）；结构化卡片以状态行结论（3 分钟）为准', () => {
  const turns = [{ role: 'assistant', id: 'a', toolCalls: tools(2) }];
  const now = T0 + 10 * 60000;
  // 不传 stale（非结构化卡片）：3 分钟门限不变。
  assert.equal(silenceLine({ now, startedAt: T0, lastVisibleAt: now - 240000, lastEventAt: now - 95000, turns }).stuck, false, '非结构化 95 秒不报');
  assert.equal(silenceLine({ now, startedAt: T0, lastVisibleAt: now - 240000, lastEventAt: now - 170000, turns }).stuck, false, '不到 3 分钟');
  const stuck = silenceLine({ now, startedAt: T0, lastVisibleAt: now - 240000, lastEventAt: now - 185000, turns });
  assert.equal(stuck.stuck, true); assert.match(stuck.text, /^可能卡住：3 分钟没有收到 Claude 的任何输出 · 已 10 分钟/);
  assert.equal(require('../renderer/live-silence-line').STUCK_MS, 3 * 60 * 1000);
  // 结构化卡片：状态行 3 分钟判没输出（stale=true）就说卡住
  assert.equal(silenceLine({ now, startedAt: T0, lastVisibleAt: now - 240000, lastEventAt: now - 185000, turns, stale: true }).stuck, true);
  assert.equal(silenceLine({ now, startedAt: T0, lastVisibleAt: now - 240000, lastEventAt: now - 95000, turns, stale: false }).stuck, false);
  assert.equal(silenceLine({ now, startedAt: T0, lastVisibleAt: now - 240000, lastEventAt: now - 20000, turns, stale: true }).stuck, true);
});

test('兜底行：最近一个工具还在跑（长命令 5 分钟、CLI 不发流事件）不判卡住，写「正在跑 xxx · 已 N 分钟」（审查 P1）', () => {
  const longRun = { id: 'long', name: 'Bash', status: 'running', input: { command: 'cd C:/x && npm test' }, startedAt: T0 };
  const turns = [{ role: 'assistant', id: 'a', toolCalls: [...tools(2), longRun] }];
  const now = T0 + 5 * 60000;
  const line = silenceLine({ now, startedAt: T0 - 60000, lastVisibleAt: T0, lastEventAt: T0, turns });
  assert.equal(line.stuck, false);
  assert.equal(line.text, 'Claude 正在跑 npm test · 已 5 分钟');
});

test('可见内容签名：工具数、工具状态、正文长度变化都算有新内容', () => {
  const base = [{ role: 'assistant', id: 'a', toolCalls: [{ id: 'x', status: 'running' }], text: '' }];
  const s0 = visibleSignature(base);
  assert.notEqual(s0, visibleSignature([{ ...base[0], toolCalls: [{ id: 'x', status: 'completed' }] }]));
  assert.notEqual(s0, visibleSignature([{ ...base[0], toolCalls: [{ id: 'x', status: 'running' }, { id: 'y', status: 'running' }] }]));
  assert.notEqual(s0, visibleSignature([{ ...base[0], text: '进展' }]));
  assert.equal(s0, visibleSignature(JSON.parse(JSON.stringify(base))));
});

test('兜底行：时间夹到不早于本轮开始——上一轮的旧时间不让新一轮刚开始就报静止或卡住（agy 方 P1）', () => {
  const turns = [{ role: 'assistant', id: 'a', toolCalls: tools(2) }];
  const start = T0 + 60 * 60000;
  // 上一轮留下的可见 / 流事件时间都在一小时前；新一轮 2 秒前才开始。
  assert.equal(silenceLine({ now: start + 2000, startedAt: start, lastVisibleAt: T0, lastEventAt: T0, turns }), null);
  const later = silenceLine({ now: start + 20000, startedAt: start, lastVisibleAt: T0, lastEventAt: T0, turns });
  assert.equal(later.stuck, false, '新一轮 20 秒：只写正在工作，不报卡住');
});

test('兜底行：流式输出在同一条进展里增长也算新可见内容（签名含末条长度）', () => {
  const t = text => [{ role: 'assistant', id: 'a', toolCalls: [], displayMessages: [{ id: 'm', text }] }];
  assert.notEqual(visibleSignature(t('正在')), visibleSignature(t('正在检查')));
});

test('测试钩子：缩短阈值只在设置了 __HUB_SILENCE_MS 时生效', () => {
  const turns = [{ role: 'assistant', id: 'a', toolCalls: tools(1) }];
  assert.equal(silenceLine({ now: T0 + 5000, startedAt: T0, lastVisibleAt: T0, lastEventAt: T0, turns }), null);
  globalThis.__HUB_SILENCE_MS = { quiet: 3000, stuck: 8000 };
  try {
    assert.ok(silenceLine({ now: T0 + 5000, startedAt: T0, lastVisibleAt: T0, lastEventAt: T0, turns }));
    assert.equal(silenceLine({ now: T0 + 9000, startedAt: T0, lastVisibleAt: T0, lastEventAt: T0, turns }).stuck, true);
  } finally { delete globalThis.__HUB_SILENCE_MS; }
});

// Claude 方第 9 轮 P1/P2：「最近一步」与「在跑的工具」只认本轮；在跑工具 30 分钟无任何流事件也报可能卡住。
test('兜底行：旧回合残留的 running 工具（中断、结果丢失）不让新一轮挂成「正在跑 … · 已 N 小时」，卡住判定照常', () => {
  const old = { id: 'old:assistant', role: 'assistant', ts: T0 - 3 * 3600e3,
    toolCalls: [{ id: 'o1', name: 'Bash', status: 'running', input: { command: 'npm test' }, startedAt: T0 - 3 * 3600e3 }] };
  const turns = [old, { id: 'u2', role: 'user', ts: T0 }];
  assert.equal(lastStep(turns, T0), null, '只认本轮：旧回合的工具不算最近一步');
  const quiet = silenceLine({ now: T0 + 30e3, startedAt: T0, lastVisibleAt: T0, lastEventAt: T0, turns });
  assert.doesNotMatch(quiet.text, /正在跑|npm test|小时/);
  assert.match(quiet.text, /正在工作 · 已 30 秒$/, '最近一步也不写旧回合的');
  const stuck = silenceLine({ now: T0 + 4 * 60e3, startedAt: T0, lastVisibleAt: T0, lastEventAt: T0, turns });
  assert.equal(stuck.stuck, true, '3 分钟没动静：照常报可能卡住，停止按钮出得来');
  // 本轮自己的工具照常认（工具没写开始时间时取所在助手卡的时间）。
  const mine = { id: 'new:assistant', role: 'assistant', ts: T0 + 1000, toolCalls: [{ id: 'n1', name: 'Bash', status: 'running', input: { command: 'npm run build' } }] };
  const run = silenceLine({ now: T0 + 5 * 60e3, startedAt: T0, lastVisibleAt: T0 + 1000, lastEventAt: T0 + 1000, turns: [...turns, mine] });
  assert.equal(run.stuck, false);
  assert.match(run.text, /正在跑 npm run build · 已 4 分钟/);
});

test('兜底行：本轮工具在跑但 30 分钟没有任何流事件，也报「可能卡住」', () => {
  const turns = [{ id: 'a', role: 'assistant', ts: T0, toolCalls: [{ id: 'x', name: 'Bash', status: 'running', input: { command: 'sleep 9999' }, startedAt: T0 + 500 }] }];
  const at29 = silenceLine({ now: T0 + 29 * 60e3, startedAt: T0, lastVisibleAt: T0 + 500, lastEventAt: T0 + 500, turns });
  assert.equal(at29.stuck, false, '29 分钟：长命令照常算在跑');
  const at31 = silenceLine({ now: T0 + 31 * 60e3, startedAt: T0, lastVisibleAt: T0 + 500, lastEventAt: T0 + 500, turns });
  assert.equal(at31.stuck, true);
  assert.match(at31.text, /可能卡住：Claude 正在跑 sleep 9999/);
  const busy = silenceLine({ now: T0 + 31 * 60e3, startedAt: T0, lastVisibleAt: T0 + 500, lastEventAt: T0 + 30 * 60e3, turns });
  assert.equal(busy.stuck, false, '流事件还在来（子任务进度等）：不报');
});

test('兜底行：本轮有并行 / 子 Agent 工具仍在跑、最后一个已完成：不判卡住，写「正在跑」那个', () => {
  const turns = [{ id: 'a', role: 'assistant', ts: T0, toolCalls: [
    { id: 'p1', name: 'Bash', status: 'running', input: { command: 'npm test' }, startedAt: T0 + 1000 },
    { id: 'p2', name: 'Read', status: 'completed', input: { file_path: 'C:/x/a.js' }, startedAt: T0 + 1100, completedAt: T0 + 1200 }] },
  { id: 'b', role: 'assistant', ts: T0 + 2000, toolCalls: [
    { id: 'p3', name: 'Grep', status: 'completed', input: { pattern: 'foo' }, startedAt: T0 + 2000, completedAt: T0 + 2100 }] }];
  const m = silenceLine({ now: T0 + 6 * 60e3, startedAt: T0, lastVisibleAt: T0 + 2100, lastEventAt: T0 + 2100, turns });
  assert.equal(m.stuck, false, '还有工具在跑：不报卡住');
  assert.match(m.text, /正在跑 npm test/);
  turns[0].toolCalls[0].status = 'completed'; turns[0].toolCalls[0].completedAt = T0 + 5 * 60e3;
  const done = silenceLine({ now: T0 + 9 * 60e3, startedAt: T0, lastVisibleAt: T0 + 5 * 60e3, lastEventAt: T0 + 5 * 60e3, turns });
  assert.equal(done.stuck, true, '都跑完了且 4 分钟没动静：报卡住');
});

test('兜底行：上一轮的流事件 / 可见时间早于本轮开始时一律按本轮开始算', () => {
  const m = silenceLine({ now: T0 + 60e3, startedAt: T0, lastVisibleAt: T0 - 3600e3, lastEventAt: T0 - 3600e3, turns: [] });
  assert.equal(m.stuck, false, '本轮才 1 分钟：不因旧时间报卡住');
  assert.match(m.text, /已 1 分钟/);
});

test('门控：renderer.js 只对结构化会话挂兜底行，其他会话清掉；「可能卡住」读状态行的 stale 与 lastOutputAt', () => {
  const r = require('fs').readFileSync(require('path').join(__dirname, '../renderer/renderer.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(r, /if \(sess && sess\.channelPrimary === 'structured'\) paintSilenceLine\(sess, indicator, overlay, label\);\n\s*else removeSilenceLine\(overlay, sidStr\);/);
  const i = r.indexOf('function paintSilenceLine');
  assert.ok(i > 0);
  const body = r.slice(i, r.indexOf('\n}\n', i));
  assert.match(body, /channelUi\.statusFor\(sess/);
  assert.match(body, /channelStatus\.lastOutputAt\(sess, channelUi\.store\.get\(sess\.id\)\)/);
  assert.match(body, /stale: !!ch\.stale/);
  assert.doesNotMatch(r, /_structuredEventAt/, '不再另记一份事件时间');
});
