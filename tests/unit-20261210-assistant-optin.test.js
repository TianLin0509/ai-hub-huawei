'use strict';
// 包1（2026-12-10）助理常驻开销：助理开着、但没有在答的问题、助理页也没打开时，
// 不留常驻 CodeAgent 会话、不留空转定时器（每分钟 tick 本体除外）。全部为合成数据。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CompanyAssistant } = require('../core/company-assistant/service');

const NOW = Date.parse('2026-11-05T15:20:00+08:00');
const DAY = '2026-11-05';

function fixture(t, { prewarm = true, noTimer = true, extra = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-optin-'));
  const sessions = new Map(), prompts = [], closed = [], finals = new Map(), busy = new Set(), welinkCalls = [];
  let clock = NOW;
  const deps = {
    dataDir: root, now: () => clock, noTimer, noTools: true, noPrewarm: !prewarm, noArchive: true, bus: { latest: () => [], publish: () => true },
    welinkRun: async args => { welinkCalls.push(args); return { code: 0, stdout: '{}', stderr: '' }; },
    createSession: async (kind, opts) => { sessions.set(opts.id, { id: opts.id, kind, ...opts, status: 'idle', transcriptPath: 'x.jsonl' }); return { id: opts.id, cwd: opts.cwd }; },
    getSession: id => sessions.get(id) || null,
    getSessionMetadata: id => (id ? { id } : null),
    closeSession: async id => { closed.push(id); sessions.delete(id); },
    sendPrompt: async (id, text) => { prompts.push({ id, text }); return { ok: true }; },
    interruptSession: async () => {},
    readFinals: meta => finals.get(meta.id) || [],
    isAgentTurnActive: id => busy.has(id),
    featureRuntime: { resolveRuntime: () => ({ mode: 'pty', chain: [] }) },
    ...extra,
  };
  const a = new CompanyAssistant(deps);
  const meterWrites = [], finishMetering = a.metering.finish.bind(a.metering);
  a.metering.finish = (...args) => { const pending = finishMetering(...args); if (pending) meterWrites.push(pending); return pending; };
  t.after(async () => {
    a.close();
    for (let i = 0; i < meterWrites.length; i++) await meterWrites[i];
    a.welinkGate.flush?.();
    fs.rmSync(root, { recursive: true, force: true });
  });
  a.cli = () => 'fixture-cli';
  a.auth.status = () => ({ state: 'online', login: { ok: true, uid: 'owner' } });
  a.write(`raw-${DAY}.json`, { at: NOW - 60000, day: DAY, login: { ok: true, uid: 'owner' }, conversations: [], messages: {}, meetings: [], calendar: [], mails: [], errors: [] });
  const markOf = id => ([...prompts].reverse().find(p => p.id === id)?.text.match(/\[助理回执:[^\]]+\]/) || [''])[0];
  const answer = (id, text) => { const list = finals.get(id) || []; list.push({ id: 'f' + (list.length + 1), text: text + '\n' + markOf(id) }); finals.set(id, list); };
  const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(r => setImmediate(r)); };
  return { a, sessions, prompts, closed, busy, welinkCalls, answer, settle, advance: ms => { clock += ms; } };
}

// ---------- A 预开会话：只在助理页开着时预开，默认空闲 1 分钟回收 ----------
test('包1#A 助理页没开：答完不预开；页面打开时预开 1 个，关页后不再预开', async t => {
  const f = fixture(t);
  f.a.started = true;
  assert.equal(f.a.prewarmTtlMs(), 60000, '默认档空闲 1 分钟回收');
  const q = f.a.ask('第一问'); await f.settle();
  const sid = f.a.lanes.chat.job.sessionId;
  f.answer(sid, '答完了'); await f.a.collectJob('chat'); await f.settle();
  assert.equal(f.a.chat().find(c => c.id === q.id).state, 'done');
  assert.equal(Object.keys(f.a.warm).length, 0, '页面没开：不留预开会话');
  assert.equal(f.sessions.size, 1, '只有答过这一问的会话');

  f.a.notePageView(true); await f.settle();
  const warm = f.a.warm.desk;
  assert.ok(warm && warm !== sid, '助理页打开：预开 1 个');
  f.a.notePageView(true); await f.settle();
  assert.equal(f.sessions.size, 2, '页面开着时的心跳不重复预开');

  f.advance(60000); f.a.retireExpiredWarm(); await f.settle();
  assert.ok(f.closed.includes(warm), '空闲满 1 分钟回收');
  f.a.notePageView(false);
  assert.equal(f.a.prewarm('desk'), null, '关页后不再预开');
});

test('包1#A 页面心跳 90 秒没来按关：界面崩溃不会一直算开着', t => {
  const f = fixture(t, { prewarm: false });
  f.a.notePageView(true);
  assert.equal(f.a.pageOpen(), true);
  f.advance(89999); assert.equal(f.a.pageOpen(), true);
  f.advance(1); assert.equal(f.a.pageOpen(), false);
});


// ---------- B 答完留着的会话：空闲 10 分钟回收，再看时按原生身份恢复 ----------
test('包1#B 答完留着的会话空闲 10 分钟关掉、清扫定时器随之停；在忙时不算空闲；正在看的不关', async t => {
  let shown = [];
  const f = fixture(t, { prewarm: false, noTimer: false, extra: { sessionsShown: async ids => ids.filter(id => shown.includes(id)) } });
  f.a.started = true;
  f.a.ask('第一问'); await f.settle();
  const sid = f.a.lanes.chat.job.sessionId;
  f.answer(sid, '答完了'); await f.a.collectJob('chat'); await f.settle();
  f.a.stopCollector();
  assert.equal(f.a.lastSessions.chat, sid, '答完留着看过程');
  assert.ok(f.a.warmSweepTimer, '有留着的会话：清扫定时器在转');

  f.advance(5 * 60000); f.busy.add(sid); await f.a.retireExpiredWarm(); f.busy.delete(sid);
  f.advance(9 * 60000); await f.a.retireExpiredWarm(); await f.settle();
  assert.ok(!f.closed.includes(sid), '会话里有动静（在忙）从最后一次算起，没满 10 分钟不关');
  shown = [sid];
  f.advance(60000); await f.a.retireExpiredWarm(); await f.settle();
  assert.ok(!f.closed.includes(sid), '用户正在看（窗口可见、主栏或分屏显示）：不关');
  shown = [];
  f.advance(9 * 60000); await f.a.retireExpiredWarm(); await f.settle();
  assert.ok(!f.closed.includes(sid), '离开后从离开那刻重新计 10 分钟');
  f.advance(60000); await f.a.retireExpiredWarm(); await f.settle();
  assert.ok(f.closed.includes(sid), '空闲满 10 分钟关掉');
  assert.equal(f.a.lastSessions.chat, undefined);
  assert.equal(f.a.warmSweepTimer, null, '没有要清扫的会话：定时器停');
});

test('复审#2 回收后「打开助理会话」恢复：放回会话池（原工具组）和留尾管理；再问后旧的照常关，关助理全部关掉；看完离开照常回收', async t => {
  const resumed = [];
  const f = fixture(t, { prewarm: false, noTimer: false, extra: { sessionsShown: async () => [], resumeSession: async id => { resumed.push(id); f.sessions.set(id, { id, status: 'idle' }); } } });
  f.a.started = true;
  f.a.ask('第一问'); await f.settle();
  const s1 = f.a.lanes.chat.job.sessionId;
  f.answer(s1, '答完了'); await f.a.collectJob('chat'); await f.settle();
  f.advance(10 * 60000); await f.a.retireExpiredWarm(); await f.settle();
  assert.ok(f.closed.includes(s1));
  assert.equal(await f.a.ensureSession(), s1, '按原生身份恢复原会话');
  assert.deepEqual(resumed, [s1]);
  assert.equal(f.a.lastSessions.chat, s1, '恢复后纳回留尾管理');
  assert.equal(f.a.toolsetFor(s1), 'desk', '恢复后工具身份仍是电脑问答那一组');
  assert.ok(f.a.warmSweepTimer, '清扫定时器跟着转');
  // 看完离开、不再提问：10 分钟后照常回收，定时器停（REPRO_B2）
  f.advance(10 * 60000); await f.a.retireExpiredWarm(); await f.settle();
  assert.equal(f.closed.filter(id => id === s1).length, 2, '看完离开照常回收');
  assert.equal(f.a.warmSweepTimer, null);
  // 再恢复一次、接着问第二问：旧的被新留尾替换后关掉；关助理时全部关（REPRO_B1）
  await f.a.ensureSession();
  f.a.ask('第二问'); await f.settle();
  const s2 = f.a.lanes.chat.job.sessionId;
  f.answer(s2, '第二问答完'); await f.a.collectJob('chat'); await f.settle();
  f.a.pause(); await f.settle();
  assert.ok(!f.sessions.has(s1) && !f.sessions.has(s2), '关助理后没有残留的助理会话');
});

// ---------- C 登录核对：取数时段外、助理页没开时跳过 ----------
test('包1#C 夜里 tick 不核对登录（0 次 welink-cli）；助理页开着或白天取数时段照常核对', async t => {
  const f = fixture(t, { prewarm: false });
  let checks = 0;
  f.a.auth.check = async () => { checks += 1; return f.a.auth.status(); };
  f.a.refresh = async () => ({});
  f.advance(Date.parse('2026-11-06T02:00:00+08:00') - NOW);
  await f.a.tick();
  assert.equal(checks, 0, '夜里 2 点、页面没开：不核对');
  assert.equal(f.welinkCalls.length, 0, '没有起 welink-cli');
  f.a.notePageView(true);
  assert.equal(checks, 1, '打开助理页当场核对一次');
  await f.a.tick();
  assert.equal(checks, 2, '助理页开着：tick 照常核对');
  f.a.notePageView(false);
  f.advance(Date.parse('2026-11-06T10:00:00+08:00') - Date.parse('2026-11-06T02:00:00+08:00'));
  await f.a.tick();
  assert.equal(checks, 3, '工作日 10 点在取数时段里：照常核对');
});

// ---------- D PPT 素材库状态：移出 tick，页面打开时才刷 ----------
test('包1#D tick 不再查 PPT 素材库状态；助理页打开时刷一次（带 10 分钟缓存）', async t => {
  const f = fixture(t, { prewarm: false, noTimer: false });
  let refreshes = 0;
  f.a.ppt.refresh = async () => { refreshes += 1; return { available: false }; };
  f.a.auth.check = async () => f.a.auth.status();
  f.a.refresh = async () => ({});
  await f.a.tick();
  assert.equal(refreshes, 0, 'tick 不查 PPT 状态');
  f.a.notePageView(true);
  assert.equal(refreshes, 1, '助理页打开时刷');
});

// ---------- E 4 秒收答：派出问题时启动，全部车道空闲且无迟到回答时停 ----------
test('包1#E 没问题在答时不收答；派出问题后收答器转起来，答完自动停；等迟到回答期间接着转', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const f = fixture(t, { prewarm: false, noTimer: false });
  f.a.started = true;
  f.a.startTimers();
  assert.equal(f.a.collector, null, '助理开着但没活：不起收答器');
  const q = f.a.ask('第一问'); await f.settle();
  assert.ok(f.a.collector, '派出问题：收答器在转');
  const sid = f.a.lanes.chat.job.sessionId;
  f.answer(sid, '答完了');
  t.mock.timers.tick(4000); await f.settle();
  assert.equal(f.a.chat().find(c => c.id === q.id).state, 'done');
  assert.equal(f.a.collector, null, '全部车道空闲：收答器停');

  // 超时判没答上、会话还在：等迟到回答期间收答器继续转，不等了就停。
  const q2 = f.a.ask('第二问'); await f.settle();
  const job = f.a.lanes.chat.job;
  f.a.failJob(job, '助理会话 6 分钟没给出回答'); await f.settle();
  assert.ok(f.a.lateAnswers.size, '在等迟到回答');
  t.mock.timers.tick(4000); await f.settle();
  assert.ok(f.a.collector, '等迟到回答期间收答器继续转');
  f.answer(job.sessionId, '迟到的回答');
  t.mock.timers.tick(4000); await f.settle();
  t.mock.timers.tick(8000); await f.settle();
  t.mock.timers.tick(4000); await f.settle();
  assert.equal(f.a.chat().find(c => c.id === q2.id).state, 'done', '迟到回答补收');
  assert.equal(f.a.collector, null, '补收完：收答器停');
  f.a.stopTimers();
});

test('包1#F 手机对话没开、没盯会话：0 个手机定时器；开启后建两个，盯会话只建盯会话那个，盯完即停', async t => {
  const f = fixture(t, { prewarm: false, noTimer: false });
  const phone = f.a.phone;
  phone.start();
  assert.deepEqual(phone.timers, [], '没开手机对话：不建定时器');
  f.a.setSettings({ phone: { enabled: true, groupId: 'g1', groupName: '手机' } });
  assert.ok(phone.pollTimer && phone.watchTimer, '开启手机对话：收消息与盯会话两个定时器');
  f.a.setSettings({ phone: { enabled: false } });
  assert.deepEqual(phone.timers, [], '关掉即停');
  phone.watch('s1', { title: '某会话' });
  assert.ok(!phone.pollTimer && phone.watchTimer, '没开手机对话但盯着会话：只建盯会话定时器');
  phone.update(() => ({ watches: {} }));
  phone.sync();
  assert.deepEqual(phone.timers, [], '盯完即停');
  phone.close();
});

test('包1#F 会议：没有待处理的会议不起每秒 tick；有录制中的会议才转，结束且无待处理即停；关助理停', t => {
  const f = fixture(t, { prewarm: false, noTimer: false });
  const m = f.a.meetings;
  m.tools = { start: async () => {}, close() {}, bind() {}, unbind() {} };
  m.start();
  assert.ok(!m.timer, '没有会议：不起 tick');
  const meeting = { id: 'mtg-x', state: 'recording', events: [], answers: [] };
  m.trackPending(meeting);
  assert.ok(m.timer, '录制中：tick 在转');
  m.trackPending({ ...meeting, state: 'done', endedAt: NOW });
  assert.equal(m.timer, null, '结束且没有待转写、待整理：tick 停');
  m.trackPending(meeting);
  m.stop();
  assert.equal(m.timer, null, '关助理：tick 停');
  m.start();
  assert.ok(m.timer, '再开：还有录制中的会议就接着转');
  m.trackPending({ ...meeting, state: 'done', endedAt: NOW });
});

// 关闭态总验收见 unit-20261210-assistant-optin-idle.test.js（子进程拦截须在 require 助理模块之前装好）。

test('包1 接线：助理页在用＝窗口可见＋助理页当前＋助理开着；收托盘/最小化、关页、页内关助理立即报关；心跳只在在用时报', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-assistant-page.js'), 'utf8');
  assert.match(page, /const pageInUse = \(\) => !!page && !page\.hidden && !document\.hidden && \(!gate \|\| gate\.isOn\(\)\);/);
  assert.match(page, /invoke\('company-assistant:page-view', \{ open: inUse \}\)/);
  assert.match(page, /document\.addEventListener\('visibilitychange', \(\) => \{ const was = viewSent; reportView\(\);/, '窗口收起/恢复立即报');
  const gateOff = page.slice(page.indexOf("window.addEventListener('hub-optional-features'"), page.indexOf('async function startData('));
  assert.match(gateOff, /if \(gate && !gate\.isOn\(\)\) \{ clearInterval\(timer\); timer = null; clearInterval\(tick\); tick = null; initialBrief = null; \}/, '页内关助理停轮询并取消首次简报');
  assert.match(gateOff, /reportView\(\);/);
  const startData = page.slice(page.indexOf('async function startData('), page.indexOf('function close()'));
  assert.match(startData, /timer = setInterval\(\(\) => \{ if \(!pageInUse\(\)\) return; reportView\(true\);/, '最小化/收托盘时心跳不续期');
  const close = page.slice(page.indexOf('function close()'), page.indexOf('nav();', page.indexOf('function close()')));
  assert.match(close, /reportView\(\);/);
  const handlers = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'company-assistant-handlers.js'), 'utf8');
  assert.match(handlers, /'page-view': request => service\.notePageView\(request\?\.open !== false\)/);
});

test('复审#1 关助理（paused）时页面心跳不算在用：不刷 PPT、不预开；预开途中关页，开好的会话直接关', async t => {
  const f = fixture(t, { noTimer: false });
  let refreshes = 0;
  f.a.ppt.refresh = async () => { refreshes += 1; return {}; };
  f.a.started = true; f.a.paused = true;
  assert.deepEqual(f.a.notePageView(true), { ok: true, open: false });
  assert.equal(refreshes, 0); assert.equal(f.a.pageOpen(), false); await f.settle();
  assert.equal(f.sessions.size, 0, '关着不预开');
  f.a.paused = false;
  f.a.notePageView(true); f.a.notePageView(false); await f.settle();
  assert.equal(Object.keys(f.a.warm).length, 0, '关页后开好的预开会话不留');
  assert.equal(f.closed.length, 1);
});

test('复审#2 接线：主进程问界面「正在看」用的是会话露在眼前的口径（窗口可见、主栏或分屏，助理页等整页面板遮住不算），5 秒超时按不在看', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  assert.match(renderer, /window\.__hubSessionShown = id => sessionShownNow\(String\(id \|\| ''\)\);/);
  const shown = renderer.slice(renderer.indexOf('function sessionShownNow(id)'), renderer.indexOf('function sessionShownNow(id)') + 600);
  assert.match(shown, /window\.__hubPageOpen\?\.\(\)/); assert.match(shown, /document\.visibilityState === 'visible'/); assert.match(shown, /sessionSplit\?\.isVisible\(id\)/);
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /sessionsShown: async ids => \{/);
  assert.match(main, /window\.__hubSessionShown\?\.\(id\)/);
  assert.match(main, /setTimeout\(\(\) => resolve\(\[\]\), 5000\)/);
});

test('复审#3 手机对话没开、只残留待回执：不起 10 秒定时器；重启时没答完的手机提问顺带清掉待回执', async t => {
  const f = fixture(t, { prewarm: false, noTimer: false });
  const phone = f.a.phone;
  f.a.saveChat([{ id: 'c1', q: '手机上问的', state: 'running', via: 'phone', askedAt: NOW - 60000 }]);
  phone.save({ pending: { c1: { at: NOW - 60000, acked: true } } });
  phone.started = true; phone.sync();
  assert.deepEqual(phone.timers, [], '残留待回执不让盯会话定时器空转');
  f.a.meetings.tools = { start: async () => {}, close() {}, bind() {}, unbind() {} };
  f.a.start(); await f.settle();
  assert.deepEqual(phone.state().pending, {}, '重启恢复时清掉孤儿待回执');
  assert.equal(f.a.chat().find(c => c.id === 'c1').state, 'error');
  assert.deepEqual(phone.timers, []);
  f.a.stopTimers();
});

test('复审#4 会议理解失败且标了不自动重试（noAutoRetry）：不进待处理、不起每秒 tick', t => {
  const f = fixture(t, { prewarm: false, noTimer: false });
  const m = f.a.meetings;
  m.tools = { start: async () => {}, close() {}, bind() {}, unbind() {} };
  m.start();
  const meeting = { id: 'mtg-n', state: 'done', endedAt: NOW, finalRequested: true, events: [], answers: [], cursor: 0, job: { state: 'error', noAutoRetry: true } };
  m.trackPending(meeting);
  assert.equal(m.pending.has('mtg-n'), false, '等用户点「重新整理」，不轮询');
  assert.ok(!m.timer, '不起每秒 tick');
  m.trackPending({ ...meeting, job: { state: 'error' } });
  assert.ok(m.timer, '没标 noAutoRetry 的失败仍按自动重试轮询');
  m.trackPending({ ...meeting, job: null, finalRequested: false });
  assert.ok(!m.timer);
});

test('复审#6 夜里刚重启、登录状态未知：长期档案要补档时每个归档日按需核对一次登录；打开助理页当场核对一次', async t => {
  const f = fixture(t, { prewarm: false });
  let checks = 0, state = 'unknown';
  f.a.auth.status = () => ({ state, login: state === 'online' ? { ok: true, uid: 'owner' } : null });
  f.a.auth.check = async () => { checks += 1; state = 'online'; return f.a.auth.status(); };
  f.a.refresh = async () => ({});
  f.a.deps.noArchive = false;
  f.a.archive.maybeRun = () => false;
  f.advance(Date.parse('2026-11-06T02:00:00+08:00') - NOW);
  await f.a.tick();
  assert.equal(checks, 1, '归档窗口内、状态未知：核对一次');
  state = 'unknown'; f.advance(60000);
  await f.a.tick();
  assert.equal(checks, 1, '同一归档日不再为补档核对');
  f.a.notePageView(true); await f.settle();
  assert.equal(checks, 2, '打开助理页：当场核对一次（auth.check 自带 5 分钟缓存）');
  f.a.notePageView(true); await f.settle();
  assert.equal(checks, 2, '页面心跳不重复核对');
  f.a.notePageView(false);
  f.a.deps.noArchive = true; state = 'unknown'; f.a.archiveAuthDay = null; f.advance(60000);
  await f.a.tick();
  assert.equal(checks, 2, '不用长期档案：夜里不核对');
});
