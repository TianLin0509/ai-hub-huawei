'use strict';
// WeLink 轮询降频（2026-12-22）：真实业务代码 + 假时钟，数每小时真正发出的 welink-cli 请求；限流逐级加长与恢复；手机和本人优先。
// 起因：一位用户近 1 小时成功 576 次（助理 315、手机 181、分身 80），账号一直在限流冷却里。旧代码在这里应超标失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { WelinkGate, withWelinkPriority, WELINK_RATE_LIMITED } = require('../core/company-assistant/welink-gate');
const { WelinkBlackboard } = require('../core/company-assistant/welink-blackboard');
const { PhoneChannel, POLL_MS } = require('../core/company-assistant/phone');
const { FleetService } = require('../core/avatar/fleet');
const MIN = 60000, HOUR = 3600000, NOW = Date.parse('2026-11-02T10:00:00+08:00'); // 工作日
const ok = v => ({ code: 0, stdout: JSON.stringify(v), stderr: '' });
const limited = () => ({ code: 1, stdout: '', stderr: 'HTTP 429' });
const isRate = e => e.code === WELINK_RATE_LIMITED;

function assistant(t, { conversations = 100, pins = 10, movePerRound = 6 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-poll-')); let clock = NOW;
  const pinned = Array.from({ length: pins }, (_, i) => 'pin' + i); let rest = Array.from({ length: conversations - pins }, (_, i) => 'c' + i);
  const starts = [], login = { ok: true, uid: 'owner' };
  const a = new CompanyAssistant({ dataDir: root, now: () => clock, sleep: async ms => { clock += ms; }, noTools: true, noTimer: true, bus: { latest: () => [] }, welinkRun: async args => {
    starts.push({ at: clock, args });
    if (args[1] === 'query-recent-conversation') return ok({ conversation_info: [...pinned, ...rest].map(id => ({ group_id: '0', native_name: id, recent_conversation_type: 'CHAT_TYPE_P2P_MSG', target_account: id, staff_name: id })) });
    if (args[1] === 'query-history-message') return ok({ chatInfo: [] });
    if (args[0] === 'meeting') return ok({ code: 200, data: { total: 0, page: 1, size: 30 } });
    if (args[0] === 'mail') return ok({ code: 0, mails: [] });
    return ok([]);
  } });
  t.after(() => { a.welinkGate.flush(); fs.rmSync(root, { recursive: true, force: true }); });
  a.cli = () => 'x'; a.auth.check = async () => ({ login }); a.auth.status = () => ({ state: 'online', login });
  a.write('settings.json', { email: 'x@example.invalid' });
  return { a, starts, clock: () => clock, set: v => { clock = v; }, move() { const m = rest.splice(-movePerRound); rest = [...m, ...rest]; },
    async rounds(hours) { for (let i = 0; i < hours * 6; i += 1) { const at = clock; this.move(); await a.refresh(); clock = Math.max(clock, at + 10 * MIN); } } };
}

test('助理取数：100 个会话、每 10 分钟有 6 个来新消息，稳定后每小时不超过 240 次；每个会话最久 2.5 小时查一遍', async t => {
  const f = assistant(t);
  await f.a.refresh(); f.set(NOW + 10 * MIN); await f.rounds(2); // 第一次全读和首个周期不计
  f.starts.length = 0; const begin = f.clock(); await f.rounds(4);
  const hours = (f.clock() - begin) / HOUR, perHour = f.starts.length / hours;
  console.log(`# 助理每小时 ${perHour.toFixed(0)} 次`);
  assert.ok(perHour <= 240, `每小时 ${perHour.toFixed(0)} 次`);
  const read = new Set(f.starts.filter(x => x.args[1] === 'query-history-message').map(x => x.args[x.args.indexOf('--user-account') + 1]));
  assert.equal(read.size, 100, '兜底全读不能漏会话');
  // 每个会话两次查看之间最久隔多久（从第一次全读算起的整段都量）
  const at = new Map(); let gap = 0;
  for (const x of f.starts) if (x.args[1] === 'query-history-message') { const id = x.args[x.args.indexOf('--user-account') + 1]; if (at.has(id)) gap = Math.max(gap, x.at - at.get(id)); at.set(id, x.at); }
  console.log(`# 单个会话最久 ${(gap / MIN).toFixed(0)} 分钟查一遍`);
  assert.ok(gap <= 2.5 * HOUR, `最久 ${(gap / MIN).toFixed(0)} 分钟`);
  const pinReads = f.starts.filter(x => x.args.includes('pin9')).map(x => x.at);
  const pinGap = Math.max(...pinReads.slice(1).map((x, i) => x - pinReads[i])); assert.ok(pinGap <= 33 * MIN, `置顶最久 ${(pinGap / MIN).toFixed(0)} 分钟`);
  assert.ok(pinReads.length >= 2 * hours - 1, '置顶会话仍约 30 分钟查一遍：' + pinReads.length);
  // 连发时长：任何一段间隔不超过 3 秒的连续请求都不超过 2.5 分钟（原来约 5 分钟）
  let run = 0, longest = 0; for (let i = 1; i < f.starts.length; i += 1) { const d = f.starts[i].at - f.starts[i - 1].at; run = d <= 3000 ? run + d : 0; longest = Math.max(longest, run); }
  console.log(`# 助理最长连发 ${(longest / 1000).toFixed(0)} 秒`);
  assert.ok(longest <= 150000, `最长连发 ${longest / 1000} 秒`);
});

test('7 天没打开助理页（30 分钟一轮）：每 2 小时全读一遍、分 3 轮，每个会话最久 3 小时，置顶 30 分钟左右', async t => {
  const f = assistant(t, { movePerRound: 1 }); f.a.pageIdle = () => true; f.a.refreshGapMs = () => 30 * MIN;
  const step = async n => { for (let i = 0; i < n; i += 1) { const at = f.clock(); f.move(); await f.a.refresh(); f.set(Math.max(f.clock(), at + 30 * MIN)); } };
  await f.a.refresh(); f.set(NOW + 30 * MIN); await step(20);
  const at = new Map(); let gap = 0, pin = 0;
  for (const x of f.starts) if (x.args[1] === 'query-history-message') { const id = x.args[x.args.indexOf('--user-account') + 1], d = at.has(id) ? x.at - at.get(id) : 0; gap = Math.max(gap, d); if (id.startsWith('pin')) pin = Math.max(pin, d); at.set(id, x.at); }
  assert.ok(gap <= 3 * HOUR, `最久 ${(gap / MIN).toFixed(0)} 分钟`); assert.ok(pin <= 35 * MIN, `置顶最久 ${(pin / MIN).toFixed(0)} 分钟`);
});

test('手机群：安静 30 分钟到 2 小时仍 30 秒一查，满 2 小时后 60 秒，一有消息回到 6 秒', async () => {
  let now = NOW, messages = []; const files = {}, q = [];
  const a = { now: () => now, snapshot: () => ({ login: { ok: true, uid: 'me01' } }), settings: () => ({ phone: { enabled: true, groupId: '1', since: 0 } }),
    read: (n, f) => files[n] ?? f, write: (n, v) => { files[n] = v; }, changed() {}, ask: () => ({ id: '1' }),
    welink: async args => { if (args[1] === 'query-history-message') q.push(now); return ok({ chatInfo: messages }); } };
  const phone = new PhoneChannel(a, { noTimer: true });
  const count = async ms => { const n = q.length; for (let t = 0; t < ms; t += POLL_MS) { now += POLL_MS; await phone.poll(); } return q.length - n; };
  await count(35 * MIN);
  const mid = await count(HOUR); assert.ok(mid >= 115 && mid <= 125, `30 分钟后 ${mid} 次/小时`);
  await count(30 * MIN);
  const idle = await count(HOUR); console.log(`# 手机群安静 2 小时后每小时 ${idle} 次`);
  assert.ok(idle <= 62, `2 小时后 ${idle} 次/小时`);
  messages = [{ msgId: '9', sender: 'me01', content: 'hi', contentType: 'TEXT', serverSendTime: now }];
  await count(MIN); assert.ok(await count(MIN) >= 9, '有消息后回到 6 秒');
});

test('数字分身：助理刚读过的列表和会话不再各查一遍，换了账号或过了时间照常查', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-poll-av-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = NOW; const calls = [];
  const raw = { conversation_info: ['a', 'b'].map(id => ({ group_id: id, group_name: id, recent_conversation_type: 'CHAT_TYPE_GROUP_MSG', group_type: 'NORMAL_GROUP' })) };
  const a = { auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'owner' } }) }, settings: () => ({}), snapshot: () => null,
    welink: async args => { calls.push(args); return args[1] === 'query-recent-conversation' ? ok(raw) : ok({ chatInfo: [] }); } };
  const fleet = new FleetService({ dataDir: root, getAssistant: () => a, now: () => now, noTimer: true });
  fleet.owner = () => 'owner'; fleet.current = () => true;
  const hot = { avatars: [{ enabled: true, kind: 'pick', targets: [{ id: 'a' }] }] }, wide = { avatars: [{ enabled: true, kind: 'all' }] }, convs = [{ id: 'a', name: 'a', group: true }];
  a.sharedReads = { owner: 'owner', listAt: now - 50000, listRaw: raw, readAt: new Map([['a', now - 10000]]) };
  await fleet.readHot('owner', hot, convs); await fleet.readWide('owner', wide, new Set());
  assert.equal(calls.length, 0, '刚读过，不重复请求'); assert.equal(fleet.wideOrder.length, 2);
  now += 25000; await fleet.readHot('owner', hot, convs); assert.equal(calls.length, 1, '超过 30 秒照常读');
  now += 2 * MIN; await fleet.readWide('owner', wide, new Set()); assert.equal(calls.filter(x => x[1] === 'query-recent-conversation').length, 1, '列表过期照常查');
  fleet.widePending = [{ id: 'a', fails: 0 }]; a.sharedReads = { owner: 'owner', listAt: now, listRaw: { conversation_info: [] }, readAt: new Map() };
  now += 2 * MIN; a.sharedReads.listAt = now - 1000; const m = calls.length; await fleet.readWide('owner', wide, new Set()); assert.ok(calls.length > m, '共用的是空表时自己查');
  const keep = raw.conversation_info; fleet.widePending = [{ id: 'zz', fails: 0 }]; raw.conversation_info = []; now += 3 * MIN; await fleet.readWide('owner', wide, new Set());
  assert.equal(fleet.widePending.length, 1, '自己查到的也是空表：待补队列保留'); raw.conversation_info = keep; fleet.widePending = [];
  a.sharedReads = { owner: 'other', listAt: now, listRaw: raw, readAt: new Map([['a', now]]) };
  const n = calls.length; await fleet.readHot('owner', hot, convs); assert.equal(calls.length, n + 1, '别的账号的结果不用');
});

test('数字分身：自己新查的列表里会话排上来了，助理在这之前读过它也要再读，不吞掉新消息', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-poll-av2-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = NOW; const reads = []; let ids = ['a', 'b', 'c'];
  const raw = () => ({ conversation_info: ids.map(id => ({ group_id: id, group_name: id, recent_conversation_type: 'CHAT_TYPE_GROUP_MSG', group_type: 'NORMAL_GROUP' })) });
  const a = { auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'owner' } }) }, settings: () => ({}), snapshot: () => null,
    welink: async args => { if (args[1] === 'query-recent-conversation') return ok(raw()); reads.push(args[3]); return ok({ chatInfo: [] }); } };
  const fleet = new FleetService({ dataDir: root, getAssistant: () => a, now: () => now, noTimer: true });
  fleet.owner = () => 'owner'; fleet.current = () => true;
  const wide = { avatars: [{ enabled: true, kind: 'all' }] };
  await fleet.readWide('owner', wide, new Set()); reads.length = 0;                      // 第一轮只记顺序
  const listAt = now + 5000, old = raw();                                              // 助理 5 秒取列表、70 秒读完 c
  a.sharedReads = { owner: 'owner', listAt, listRaw: old, readAt: new Map([['c', now + 70000]]) };
  now += 126000; ids = ['c', 'a', 'b'];                                                // 90 秒 c 来了新消息，分身 126 秒自己查列表
  await fleet.readWide('owner', wide, new Set());
  assert.ok(reads.includes('c'), '助理读 c 早于这份列表：必须再读');
  // 共用助理的列表时，助理在取列表之后读过的会话仍然不重复读
  reads.length = 0; now += 2 * MIN; ids = ['b', 'c', 'a'];
  a.sharedReads = { owner: 'owner', listAt: now - 50000, listRaw: raw(), readAt: new Map([['b', now - 10000]]) };
  await fleet.readWide('owner', wide, new Set()); assert.ok(!reads.includes('b'), '同一轮助理已读过，不重复请求');
});

for (const shared of [false, true]) test(`连续限流：后台冷却 30 秒→1→2→5 分钟逐级加长，手机和本人始终只等 30 秒（${shared ? '共享黑板' : '本进程'}）`, async t => {
  let clock = 1e6; const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-cool-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = () => clock, sleep = async ms => { clock += ms; };
  const board = shared ? new WelinkBlackboard({ dataDir: dir, now, sleep }) : null, gate = new WelinkGate({ now, sleep, blackboard: board });
  t.after(() => gate.flush());
  const starts = []; let mode = limited; const args = ['im', 'query-history-message', '--group-id', '1'];
  const call = p => withWelinkPriority(p, () => gate.run(args, async () => { starts.push(clock); return mode(); }));
  const left = () => Math.round((gate.syncPausedUntil(board?.read()), gate.pausedUntil - clock) / 1000);
  await assert.rejects(call('background'), isRate);            // 第 1 次 + 第一级后重试 1 次
  assert.equal(starts.length, 2); assert.equal(starts[1] - starts[0], 30000); assert.equal(left(), 60);
  await assert.rejects(call('background'), isRate); assert.equal(starts.length, 2, '长冷却里后台不发请求、不干等');
  for (const want of [120, 300, 300]) { clock += left() * 1000; await assert.rejects(call('background'), isRate); assert.equal(left(), want); }
  // 本人和手机：离上次限流 30 秒就能走
  mode = () => ok({}); const from = clock; await call('user'); assert.equal(starts.at(-1) - from, 30000);
  await call('phone'); assert.ok(left() > 200, '后台仍在长冷却');
});

test('多进程：别的进程已连续成功 10 次，本进程再撞限流从第一级重新算', async t => {
  let clock = 1e6; const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-cool2-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = () => clock, sleep = async ms => { clock += ms; }, board = new WelinkBlackboard({ dataDir: dir, now, sleep });
  const A = new WelinkGate({ now, sleep, blackboard: board }), B = new WelinkGate({ now, sleep, blackboard: board }); t.after(() => { A.flush(); B.flush(); });
  const run = (g, r) => withWelinkPriority('background', () => g.run(['im', 'x'], async () => r()));
  await assert.rejects(run(A, limited), isRate); clock += 61000;
  for (let i = 0; i < 10; i += 1) await run(B, () => ok({}));
  let n = 0; await run(A, () => (n++ ? ok({}) : limited())); assert.equal(n, 2, '第一级：等 30 秒重试一次就成功');
});

test('恢复：偶尔成功一次不算，连续成功 10 次或 10 分钟没再限流才回到第一级；登录状态查询不算数', async () => {
  const C = require('../core/company-assistant/welink-cooldown');
  let c = C.onLimited(C.onLimited(null, 1000), 60000); assert.equal(c.until - 60000, 60000);
  for (let i = 0; i < 9; i += 1) c = C.onOk(c);
  assert.equal(C.onLimited(c, 120000).until - 120000, 120000, '成功 9 次又撞上，继续加长');
  c = C.onOk(c); assert.equal(C.onLimited(c, 120000).until - 120000, 30000, '成功 10 次后从头来');
  assert.equal(C.onLimited({ consecutive: 4, lastLimitedAt: 1000 }, 11 * MIN).until - 11 * MIN, 30000);
  assert.equal(C.countsForRecovery(['auth', 'status']), false); assert.equal(C.countsForRecovery(['im', 'query-history-message']), true);
  assert.equal(C.pausedUntil({ until: 99 }, false), 99, '旧版写的状态照旧全等');
});

test('后台等冷却时手机请求插进来：手机先走，后台随后补上', async () => {
  let clock = 1e6; const wakes = []; const gate = new WelinkGate({ now: () => clock, sleep: ms => new Promise(r => { wakes.push(() => { clock += ms; r(); }); }) });
  const order = []; let first = true;
  const bg = withWelinkPriority('background', () => gate.run(['im', 'x'], async () => { order.push('bg'); if (first) { first = false; return limited(); } return ok({}); }));
  const spin = async n => { for (let i = 0; i < n; i += 1) { await new Promise(r => setImmediate(r)); wakes.shift()?.(); } };
  await spin(3);
  const phone = withWelinkPriority('phone', () => gate.run(['im', 'y'], async () => { order.push('phone'); return ok({}); }));
  await spin(80); await Promise.all([bg, phone]); gate.flush();
  assert.deepEqual(order, ['bg', 'phone', 'bg']);
});
