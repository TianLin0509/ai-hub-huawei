'use strict';
// 蒸馏自己 · 取到 0 条本人消息时（2026-12-04 同事反馈「点了只显示 0 条」）：
//   查清是哪一环断了（登录失效 / 这台电脑还没取过数 / 认不出本人 / 时间范围里没发言），就地给原因和下一步按钮；
//   不调模型、不覆盖已有画像；档案没建好时读本机保留的各天快照（不只当天），36 小时没有就放宽到 14 天；
//   「立即取数并重试」先让助理取一轮再蒸馏；「扩大到近 100 天」补建长期档案，建好后自动重新蒸馏。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSelfDistillService } = require('../main/self-distill-service');

const NOW = Date.UTC(2026, 11, 4, 2, 0), H = 3600000;
const LINES = ['行', '好嘞', '我看下', '仿真结果出来了吗', '这个调度方案再对一下', '这周把仿真的结果整理成一页发给大家'];
const mineRows = (n, base) => Array.from({ length: n }, (_, i) => ({ key: 'k' + base + i, at: NOW - base - i * 60000, account: 'me', mine: true, text: LINES[i % LINES.length] }));
const otherRows = (n, base) => Array.from({ length: n }, (_, i) => ({ key: 'o' + base + i, at: NOW - base - i * 60000, account: 'u1', sender: '张三', text: '别人的话' + i }));

// days：{ 'YYYY-MM-DD': snapshot }；auth：助理的登录状态。
function setup({ days = {}, auth = { state: 'online', login: { ok: true, uid: 'me' } }, archiveOwner = 'me', archiveStart, refresh, portrait } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-empty-'));
  const keys = Object.keys(days).sort().reverse(), today = keys[0] || '2026-12-04';
  const calls = { refresh: 0, start: 0, model: 0 };
  const a = {
    dir: dataDir,
    auth: { status: () => auth },
    snapshotDays: () => keys,
    snapshot: (d = today) => days[d] || null,
    manualRefresh: async () => { calls.refresh += 1; if (refresh) await refresh(days); return { joined: false }; },
    archive: {
      owner: () => archiveOwner,
      status: () => ({ available: true, enabled: true, messages: 0, job: null }),
      loadIndex: () => ({ convs: {}, names: {} }),
      read: () => [],
      start: () => { calls.start += 1; return archiveStart ? archiveStart() : Promise.resolve({ ok: true }); },
    },
  };
  const events = [];
  const svc = createSelfDistillService({
    dataDir, now: () => NOW, getAssistant: () => a,
    sendToRenderer: (ch, ev) => { if (ch === 'self-distill:progress') events.push(ev); },
    resolveBackend: () => ({ kind: 'codeagent', model: 'fake-model' }),
    runModel: async () => { calls.model += 1; return JSON.stringify({ tone: ['先给判断再说理由'], examples: [{ cat: 'chat', text: '周末去哪玩' }] }); },
    logger: { warn() {} },
  });
  if (portrait) svc.store.write('me', portrait);
  const empty = () => events.find(e => e.step === 'empty');
  return { dataDir, svc, events, calls, a, empty };
}
const snap = (rows, { uid = 'me', ok = true, conv = 'u1', group = false } = {}) => ({ at: NOW, login: { ok, ...(uid ? { uid } : {}) }, conversations: [{ id: conv, name: '张三', group }], messages: { [conv]: rows } });

test('这台电脑还没取过数（没有快照、档案空）：给「立即取数并重试」，不调模型', async () => {
  const { svc, empty, calls, events } = setup();
  svc.run({}); await svc.lastJob;
  const e = empty();
  assert.equal(e.code, 'no-data');
  assert.match(e.text, /还没从 WeLink 取过/);
  assert.equal(e.actions[0].op, 'sd-fetch');
  assert.ok(e.actions.some(x => x.op === 'sd-archive'), '可以直接扩大到近 100 天');
  assert.equal(calls.model, 0);
  assert.ok(!events.some(x => x.step === 'done'));
  assert.equal(svc.status().empty.code, 'no-data', '重开页面也看得到原因');
});

test('WeLink 登录失效（令牌过期、被挤下线）：给「重新登录 WeLink」', async () => {
  const { svc, empty } = setup({ auth: { state: 'needs-scan', login: { ok: false, reason: 'expired' } }, days: { '2026-12-04': snap([], { ok: false }) } });
  svc.run({}); await svc.lastJob;
  assert.equal(empty().code, 'login');
  assert.equal(empty().actions[0].op, 'scan');
  assert.match(empty().actions[0].label, /重新登录 WeLink/);
});

test('取到别人的消息但认不出本人（快照没带账号）：说明取到几条、给重新取数', async () => {
  const { svc, empty } = setup({ days: { '2026-12-04': snap(otherRows(5, H), { uid: '' }) } });
  svc.run({}); await svc.lastJob;
  assert.equal(empty().code, 'identity');
  assert.match(empty().text, /取到 5 条消息/);
  assert.equal(empty().actions[0].op, 'sd-fetch');
});

test('时间范围里本人没发言：说明范围，给「扩大到近 100 天」', async () => {
  const { svc, empty, calls } = setup({ days: { '2026-12-04': snap(otherRows(4, H)) } });
  svc.run({}); await svc.lastJob;
  assert.equal(empty().code, 'quiet');
  assert.match(empty().text, /没有你自己发的/);
  assert.equal(empty().actions[0].op, 'sd-archive');
  assert.equal(calls.model, 0);
});

test('当天快照没有（早上还没取数）也能用前几天的；36 小时没有本人消息就放宽到 14 天', async () => {
  const { svc, events, calls } = setup({ days: {
    '2026-12-04': snap(otherRows(3, H)),
    '2026-12-01': snap([...mineRows(30, 3 * 24 * H), ...otherRows(3, 3 * 24 * H)]),
    '2026-11-30': snap(mineRows(30, 3 * 24 * H)), // 与前一天重复的消息只算一次
  } });
  svc.run({}); await svc.lastJob;
  const c = events.filter(e => e.step === 'collect').pop();
  assert.equal(c.n, 30, '跨天快照按消息去重');
  assert.match(c.text, /已放宽到近 14 天/);
  assert.ok(events.some(e => e.step === 'done'));
  assert.equal(calls.model, 1);
});

test('别的账号留下的快照不读', async () => {
  const { svc, empty } = setup({ days: { '2026-12-04': snap([]), '2026-12-02': snap(mineRows(10, 2 * 24 * H), { uid: 'other' }) } });
  svc.run({}); await svc.lastJob;
  assert.equal(empty().code, 'quiet');
});

test('0 条不覆盖已有画像', async () => {
  const old = { v: 1, source: { kind: 'archive', kept: 300 }, speak: { tone: [{ id: 't', text: '老画像' }], examples: [], catchphrases: [] }, habits: {}, tags: [], apply: {} };
  const { svc } = setup({ portrait: old });
  const before = JSON.stringify(svc.store.read('me'));
  svc.run({}); await svc.lastJob;
  assert.equal(JSON.stringify(svc.store.read('me')), before);
});

test('「立即取数并重试」：先让助理取一轮，再用取到的消息蒸馏', async () => {
  const { svc, events, calls } = setup({ refresh: async days => { days['2026-12-04'] = snap(mineRows(30, H)); } });
  svc.run({}); await svc.lastJob;
  assert.equal(events.find(e => e.step === 'empty').code, 'no-data');
  events.length = 0;
  assert.equal(svc.run({ refresh: true }).started, true);
  await svc.lastJob;
  assert.equal(calls.refresh, 1);
  assert.match(events[0].text, /正在从 WeLink 取/);
  assert.ok(events.some(e => e.step === 'done'));
  assert.equal(svc.status().empty, null, '成功后原因条消失');
});

test('取数本身失败：落到一句原因 + 重新登录 / 重试，不留在「正在取」', async () => {
  const { svc, events } = setup({ refresh: async () => { throw new Error('WeLink 命令超时'); } });
  svc.run({ refresh: true }); await svc.lastJob;
  const e = events.find(x => x.step === 'empty');
  assert.equal(e.code, 'fetch-failed');
  assert.match(e.text, /WeLink 命令超时/);
  assert.deepEqual(e.actions.map(x => x.op), ['scan', 'sd-fetch']);
});

test('「扩大到近 100 天」：补建长期档案，建好后自动重新蒸馏；补建中不重复起', async () => {
  let done;
  const { svc, calls, events } = setup({ archiveStart: () => new Promise(r => { done = r; }) });
  assert.deepEqual(svc.startBackfill(), { ok: true, started: true });
  assert.equal(svc.startBackfill().started, false);
  assert.equal(calls.start, 1);
  assert.ok(svc.status().backfill, '状态里能看到正在补建');
  done({ ok: true }); await svc.lastBackfill; await svc.lastJob;
  assert.equal(svc.status().backfill, null);
  assert.ok(events.some(e => e.step === 'empty' || e.step === 'done'), '补建完自动跑了一次蒸馏');
});

test('补建失败：给原因和「再试一次」', async () => {
  const { svc, events } = setup({ archiveStart: () => Promise.reject(new Error('长期档案已在设置里关闭')) });
  svc.startBackfill(); await svc.lastBackfill;
  const e = events.find(x => x.step === 'empty');
  assert.equal(e.code, 'backfill-failed');
  assert.match(e.text, /设置里关闭/);
  assert.equal(e.actions[0].op, 'sd-archive');
});

test('Hub 确认不了登录（自动续期没成功）且一条都没取到：按登录问题处理，先给「重新登录 WeLink」', async () => {
  const { svc, empty } = setup({ auth: { state: 'unknown', login: { ok: false, reason: 'error' }, error: '自动续期没成功：网络不通' } });
  svc.run({}); await svc.lastJob;
  assert.equal(empty().code, 'login');
  assert.match(empty().text, /暂时确认不了你的 WeLink 登录（自动续期没成功：网络不通）/);
  assert.deepEqual(empty().actions.map(a => a.op), ['scan', 'sd-fetch']);
});

test('确认不了登录但本机快照里有消息、只是没有本人的：不误报成登录问题', async () => {
  const { svc, empty } = setup({ auth: { state: 'unknown', login: { ok: false }, error: '等待自动续期' }, days: { '2026-12-04': snap(otherRows(4, H)) } });
  svc.run({}); await svc.lastJob;
  assert.equal(empty().code, 'quiet');
});

test('审查 r1 P1：多天合读只收同一账号的快照，没写账号的快照一律跳过', async () => {
  const { svc, empty, events } = setup({ days: {
    '2026-12-04': snap(otherRows(2, H)),
    '2026-12-03': snap(mineRows(30, H), { uid: '' }), // 没写账号：可能是别人的，不读
  } });
  svc.run({}); await svc.lastJob;
  assert.equal(empty().code, 'quiet');
  assert.ok(!events.some(e => e.step === 'done'));
});

test('审查 r1 P1：只拿得到当天一份快照（没有按天列表）时，按旧逻辑放行没写账号的当天快照', async () => {
  const { svc, a, events } = setup();
  const today = snap(mineRows(30, H), { uid: '' });
  a.snapshotDays = undefined; a.snapshot = () => today;
  svc.run({}); await svc.lastJob;
  assert.ok(events.some(e => e.step === 'done'));
});

test('审查 r1 P2：0 条原因按账号记，换了账号不显示上一个账号的原因，发给界面时不带账号', async () => {
  const { svc, a, empty } = setup();
  svc.run({}); await svc.lastJob;
  assert.equal(empty().owner, undefined, '事件里不带账号');
  assert.equal(svc.status().empty.code, 'no-data');
  assert.equal(svc.status().empty.owner, undefined);
  a.archive.owner = () => 'someone-else';
  assert.equal(svc.status().empty, null);
});

test('审查 r2 P1-4：补档结束但返回 ok:false，按失败处理并给原因', async () => {
  const { svc, events } = setup({ archiveStart: () => Promise.resolve({ ok: false, error: '补档期间 WeLink 账号变了，已停止' }) });
  svc.startBackfill(); await svc.lastBackfill;
  const e = events.find(x => x.step === 'empty');
  assert.equal(e.code, 'backfill-failed');
  assert.match(e.text, /账号变了/);
  assert.ok(!events.some(x => x.step === 'done'));
});

test('审查 r2 P1-5：当天快照还没有（早上没取数）而前几天有别人的消息，不误报成「认不出本人」', async () => {
  const { svc, empty } = setup({ days: { '2026-12-02': snap(otherRows(3, 2 * 24 * H)) } });
  svc.run({}); await svc.lastJob;
  assert.equal(empty().code, 'quiet');
});

test('审查 r2 P2：补档进度按账号显示，换了账号不显示别人的补档', async () => {
  const { svc, a } = setup({ archiveStart: () => new Promise(() => {}) });
  svc.startBackfill();
  assert.ok(svc.status().backfill);
  a.archive.owner = () => 'someone-else';
  assert.equal(svc.status().backfill, null);
});
