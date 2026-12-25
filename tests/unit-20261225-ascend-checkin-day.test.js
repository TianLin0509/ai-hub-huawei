'use strict';
// 自动签到显示「已签到」却没有额度（2026-12-25 同事反馈）：网关不是零点换日，00:05 去签得到的「已签过」是前一天的。
// 假网关的换日时刻可调；时间由假时钟推进，定时器按真实挂的时刻触发。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const daily = require('../main/ascend-daily-checkin'), free = require('../main/ascend-free-key');
process.env.TZ = 'Asia/Shanghai'; // 固定时区；改时区那条用完要写回，Windows 上只 delete 不会还原
const H = 3600_000, at = (...a) => new Date(...a).getTime();
const cn = ms => new Date(ms + 8 * H).toISOString().slice(0, 10);

function world(t, { start, switchHour = 8, dated = true, state = null, signed = [], auto = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-ckday-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (state) { fs.mkdirSync(path.join(dir, 'token-channels'), { recursive: true }); fs.writeFileSync(daily.stateFile(dir), JSON.stringify(state)); }
  const w = { now: start, online: true, runs: [], days: new Map(signed.map(d => [d, 1_000_000])), timer: null };
  const gatewayDay = () => cn(w.now - switchHour * H);
  const account = async () => {
    w.runs.push(w.now); const day = gatewayDay(), had = w.days.has(day);
    if (!had) w.days.set(day, 2_000_000);
    return { ok: true, account: { quota: 1, usedQuota: 0 }, checkin: { done: true, ...(had ? { already: true } : { quota: 2_000_000 }), ...(dated ? { date: day, quota: w.days.get(day) } : {}) } };
  };
  w.s = daily.createAscendCheckin({ dataDir: dir, now: () => w.now, hasAccount: () => true, reachable: async () => w.online, account, logger: { info() {}, warn() {} },
    setTimer: (fn, ms) => (w.timer = { fn, at: w.now + ms }), clearTimer: h => { if (w.timer === h) w.timer = null; } });
  if (!auto) w.s.setAuto(false);
  w.until = async end => { while (w.timer && w.timer.at <= end) { const x = w.timer; w.timer = null; w.now = Math.max(w.now, x.at); await x.fn(); } w.now = end; };
  w.gatewayDay = gatewayDay;
  return w;
}

test('昨天签过、开着机过零点：当天的额度要真签上，签上之前不说今天已签到', async t => {
  const w = world(t, { start: at(2026, 11, 24, 20), signed: ['2026-12-24'] }); w.s.start();
  await w.until(at(2026, 11, 25, 1)); assert.equal(w.s.view().today, false, '网关还算 24 日，不能写今天已签到');
  await w.until(at(2026, 11, 25, 9));
  assert.ok(w.days.has('2026-12-25'), '当天额度真签上了'); assert.equal(w.s.view().today, true); assert.equal(w.s.view().awardedUsd, 4);
  assert.ok(w.runs.at(-1) >= at(2026, 11, 25, 8, 5) && w.runs.at(-1) < at(2026, 11, 25, 8, 35), '在 08:05–08:35 之间');
  await w.until(at(2026, 11, 26, 7)); assert.equal(w.runs.filter(r => r > at(2026, 11, 25)).length, 1, '签上后当天不再开浏览器');
});
test('昨天没签过：零点后不会拿昨天的额度冒充今天', async t => {
  const w = world(t, { start: at(2026, 11, 25, 0, 1) }); w.s.start(); await w.until(at(2026, 11, 25, 23));
  assert.ok(w.days.has('2026-12-25')); assert.equal(w.s.view().today, true);
});
test('网关比 8 点更晚换日：先写待确认，复查最多 2 次，中午后一定签上', async t => {
  const w = world(t, { start: at(2026, 11, 25, 6), switchHour: 11.5, signed: ['2026-12-24'] }); w.s.start();
  await w.until(at(2026, 11, 25, 8, 40)); assert.deepEqual([w.s.view().today, w.s.view().pending, w.s.view().awardedUsd], [false, 'auto', null]);
  await w.until(at(2026, 11, 25, 13)); assert.ok(w.days.has('2026-12-25')); assert.deepEqual([w.s.view().today, w.s.view().pending], [true, '']);
  assert.ok(w.runs.length <= 3, '首次加 2 次复查');
});
test('手动在零点后点：如实说网关还没到新的一天；8 点后自动补上。自动签到关着就请用户再点', async t => {
  const w = world(t, { start: at(2026, 11, 25, 0, 30), signed: ['2026-12-24'] }); w.s.start();
  const r = await w.s.checkinNow(); assert.deepEqual([r.ok, r.code, r.today], [false, 'pending_day', false]); assert.match(r.message, /稍后自动再签/);
  await w.until(at(2026, 11, 25, 9)); assert.ok(w.days.has('2026-12-25'));
  const off = world(t, { start: at(2026, 11, 25, 0, 30), signed: ['2026-12-24'], auto: false });
  const m = await off.s.checkinNow(); assert.equal(m.pending, 'manual'); assert.match(m.message, /再点一次/);
});
test('手机上先签过今天的：照常显示已签到和金额，不报错', async t => {
  const w = world(t, { start: at(2026, 11, 25, 9), signed: ['2026-12-25'] }); const r = await w.s.checkinNow();
  assert.deepEqual([r.ok, r.today, r.already, r.awardedUsd], [true, true, true, 2]);
});
test('网关不给签到日期：上午的「已签过」只算待确认，北京中午后才认', async t => {
  const w = world(t, { start: at(2026, 11, 25, 9), dated: false, signed: ['2026-12-25'] }); w.s.start();
  await w.until(at(2026, 11, 25, 9, 5)); assert.equal(w.s.view().today, false);
  await w.until(at(2026, 11, 25, 13)); assert.equal(w.s.view().today, true); assert.ok(w.runs.length <= 3);
});
test('跨月跨年：1 月 1 日零点后网关仍是 12 月 31 日，当天照样签上', async t => {
  const w = world(t, { start: at(2026, 11, 31, 22), signed: ['2026-12-31'] }); w.s.start();
  await w.until(at(2027, 0, 1, 9)); assert.ok(w.days.has('2027-01-01')); assert.equal(w.s.view().today, true);
});
test('改了系统时区：洛杉矶、东京都每天签上当地日期那天，不重复开浏览器', async t => {
  const tz = process.env.TZ; t.after(() => { process.env.TZ = tz; });
  for (const zone of ['America/Los_Angeles', 'Asia/Tokyo']) {
    process.env.TZ = zone; const w = world(t, { start: at(2026, 11, 24, 20), signed: ['2026-12-24'] }); w.s.start(); await w.until(at(2026, 11, 26, 22));
    assert.ok(w.days.has('2026-12-25') && w.days.has('2026-12-26'), zone); assert.equal(w.s.view().today, true, zone); assert.ok(w.runs.length <= 6, zone + ' ' + w.runs.length);
  }
});
test('早上断网：不算次数，恢复后补签', async t => {
  const w = world(t, { start: at(2026, 11, 25, 7), signed: ['2026-12-24'] }); w.online = false; w.s.start();
  await w.until(at(2026, 11, 25, 15)); assert.equal(w.runs.length, 0); w.online = true;
  await w.until(at(2026, 11, 25, 16)); assert.ok(w.days.has('2026-12-25')); assert.equal(w.s.view().today, true);
});
test('升级时旧状态文件已把今天误记成签过：重新去签；下午真签过的不动', async t => {
  const old = { auto: true, lastCheckinDate: '2026-12-25', tryDate: '2026-12-25', tries: 1, lastTryAt: at(2026, 11, 25, 0, 5), lastAwardQuota: 1, lastAwardDate: '2026-12-24', lastManualAt: 0, lastCode: '' };
  const w = world(t, { start: at(2026, 11, 25, 10), signed: ['2026-12-24'], state: old }); assert.equal(w.s.view().today, false); w.s.start();
  await w.until(at(2026, 11, 25, 10, 5)); assert.ok(w.days.has('2026-12-25')); assert.equal(w.s.view().awardedUsd, 4);
  const ok = world(t, { start: at(2026, 11, 25, 15), state: { ...old, lastManualAt: at(2026, 11, 25, 14), lastAwardDate: '2026-12-25' } });
  assert.equal(ok.s.view().today, true); ok.s.start(); await ok.until(at(2026, 11, 25, 23)); assert.equal(ok.runs.length, 0);
});
test('页面脚本把最近一条签到记录的日期和额度带回来', async () => {
  const reply = { '/api/user/auth/refresh': { data: { access_token: 'x', user: { id: 1 } } }, '/api/user/self': { data: { quota: 5 } },
    '/api/user/checkin': { data: { enabled: true, stats: { checked_in_today: true, records: [{ checkin_date: '2026-12-23', quota_awarded: 1 }, { checkin_date: '2026-12-24', quota_awarded: 7 }] } } } };
  const v = await vm.runInNewContext(free.buildAccountScript({ origin: 'https://gw.example.test' }), { fetch: async p => ({ status: 200, json: async () => reply[p] }), AbortController, setTimeout: () => 0, sessionStorage: { getItem: () => null }, location: {}, URL });
  assert.deepEqual({ ...v.checkin }, { done: true, already: true, date: '2026-12-24', quota: 7 });
});
test('界面：待确认写清原因，不写今日已签到', () => {
  const { deriveSteps } = require('../renderer/token-wizard');
  if (deriveSteps) { const s = deriveSteps({ channels: [{ id: 'ascend', state: 'ready', sources: [{ group: 'free' }], checkin: { today: false, pending: 'auto', auto: true } }] }); assert.match(s.ck.msg, /网关还没到新的一天，稍后自动再签/); }
  assert.match(fs.readFileSync(path.join(__dirname, '../renderer/token-page-view.js'), 'utf8'), /ck\.pending \?/);
});
test('当天自动签到两次都失败后手动点出待确认：说了稍后自动再签，当天就真的再签', async t => {
  const w = world(t, { start: at(2026, 11, 25, 9), switchHour: 11.5, signed: ['2026-12-24'],
    state: { v: 1, auto: true, tryDate: '2026-12-25', tries: 2, lastTryAt: at(2026, 11, 25, 8, 55), lastCode: 'rate_limited' } }); w.s.start();
  const r = await w.s.checkinNow(); assert.deepEqual([r.code, r.pending], ['pending_day', 'auto']);
  await w.until(at(2026, 11, 25, 13)); assert.ok(w.days.has('2026-12-25')); assert.equal(w.s.view().today, true);
});
test('一键配齐：领 key 时已得到待确认，第 4 步不马上再开一趟浏览器', async () => {
  const { createTokenWizard } = require('../renderer/token-wizard');
  let hasKey = false, opened = 0;
  const channels = () => [{ id: 'ascend', state: hasKey ? 'ready' : 'none', sources: hasKey ? [{ group: 'free' }] : [], checkin: { auto: true, today: false, pending: hasKey ? 'auto' : '' } }];
  const replies = { 'token-channels:status': () => ({ ok: true, channels: channels() }), 'api-gateway:claim-free': () => { hasKey = true; return { ok: true, target: 'default', checkin: { done: true, already: true, notToday: true } }; },
    'token-channels:claim-default': () => ({ ok: true, already: true, channels: channels() }), 'token-channels:checkin': () => { opened += 1; return { ok: false, code: 'pending_day', pending: 'auto' }; }, 'token-channels:set-auto-checkin': () => ({ ok: true }) };
  const w = createTokenWizard({ minRunMs: 0, ipcRenderer: { invoke: async ch => replies[ch](), on() {}, removeListener() {} }, setInterval: () => 1, clearInterval() {} });
  w.start(); while (w.isRunning()) await new Promise(r => setImmediate(r));
  const ck = w.view().steps.find(s => s.id === 'ck');
  assert.equal(opened, 0); assert.equal(ck.st, 'skip'); assert.match(ck.msg, /稍后自动再签/);
});
test('Token 页：停在待确认时后台签上了，状态行跟着变成今日已签到和金额', async () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/codeagent-accounts-page.js'), 'utf8');
  const changed = src.match(/function channelsChanged\([^\n]*\n/)[0], note = src.match(/state\.ckNote = r\?\.code === 'pending_day'[^\n]*;/)[0];
  const snap = checkin => ({ channels: [{ id: 'ascend', state: 'ready', sources: [{ group: 'free' }], checkin: { auto: true, ...checkin } }] });
  const state = { ckNote: '', channels: snap({ today: false, pending: 'auto' }) };
  const line = () => require('../renderer/token-page-view').checkinLine({ channels: state.channels.channels, ckNote: state.ckNote });
  const box = vm.createContext({ state, page: { hidden: false }, wizard: () => ({ adopt() {} }), render() {}, require: id => require(path.join(__dirname, '../renderer', id)), r: { ok: false, code: 'pending_day', message: '网关还没到新的一天，稍后自动再签', channels: state.channels.channels } });
  vm.runInContext(`${note}\n${changed}`, box);
  assert.match(line(), /网关还没到新的一天，稍后自动再签/);
  const signed = () => { box.snap = snap({ today: true, awardedUsd: 4 }); vm.runInContext('channelsChanged(null, snap)', box); };
  signed(); assert.match(line(), /今日已签到 \+\$4\.00/); assert.doesNotMatch(line(), /还没到新的一天/);
  state.ckNote = '签到未完成：连不上'; signed(); assert.doesNotMatch(line(), /签到未完成/, '失败提示也不盖住后来的到账');
});
