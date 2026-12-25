'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { createAscendCheckin } = require('../main/ascend-daily-checkin');
const { createTokenWizard, deriveSteps } = require('../renderer/token-wizard');

const balance = { quota: 500_000, usedQuota: 0 };
const done = { ok: true, checkin: { done: true, quota: 250_000 }, account: balance };
const denied = { ok: false, code: 'needs_login' };
function gate() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}
function fixture(t, { reachable = () => true, account = () => done } = {}) {
  let has = true, elapsed = 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-race-'));
  const calls = [];
  const api = createAscendCheckin({
    dataDir: dir, now: () => new Date(2026, 11, 18, 12).getTime() + elapsed, hasAccount: () => has,
    account: opts => { calls.push(opts.checkin); return account(opts); }, reachable,
    setTimer: () => 1, clearTimer() {}, logger: {},
  });
  t.after(() => { api.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { api, calls, dir, advance: ms => { elapsed += ms; }, revoke: () => { has = false; } };
}
for (const mode of ['关闭自动签到', '退出', '移除账号', '领取时已签', '手动已签', '重复唤醒']) {
  test('等网络探测返回前' + mode + '，不再额外发起签到', async t => {
    const hold = gate();
    const { api, calls, revoke } = fixture(t, { reachable: () => hold.promise });
    const jobs = [api.tick()];
    if (mode === '关闭自动签到') api.setAuto(false);
    if (mode === '退出') api.stop();
    if (mode === '移除账号') revoke();
    if (mode === '领取时已签') api.recordCheckin(done.checkin);
    if (mode === '手动已签') await api.checkinNow();
    if (mode === '重复唤醒') jobs.push(api.tick());
    hold.release(true);
    await Promise.all(jobs);
    assert.deepEqual(calls, mode === '重复唤醒' || mode === '手动已签' ? [true] : []);
    assert.equal(api.view().triesToday, mode === '重复唤醒' ? 1 : 0);
    if (mode === '关闭自动签到') assert.equal(api.view().auto, false);
  });
}
test('查余额中点两次签到，等查完只签一次，两个调用得到同一个确认结果', async t => {
  const hold = gate();
  const { api, calls } = fixture(t, { account: ({ checkin }) => checkin ? done : hold.promise });
  const jobs = [api.refreshBalance(), api.checkinNow(), api.checkinNow()];
  assert.deepEqual(calls, [false]);
  hold.release({ ok: true, account: balance });
  const [, a, b] = await Promise.all(jobs);
  assert.deepEqual(calls, [false, true]);
  assert.ok(a.ok && a.today && b.ok && b.today);
  assert.equal(a.awardedUsd, 0.5);
  assert.equal(b.awardedUsd, a.awardedUsd);
});
test('查余额失败，先后点击的两个请求都得到失败原因', async t => {
  const { api, calls } = fixture(t, { account: () => denied });
  const pair = await Promise.all([api.refreshBalance(), api.refreshBalance()]);
  assert.deepEqual(calls, [false]);
  for (const r of pair) { assert.equal(r.ok, false); assert.equal(r.code, denied.code); }
});
test('签到中刷新余额，无余额回执不报成功', async t => {
  const { api, calls } = fixture(t, { account: () => ({ ...done, account: null }) });
  const [s, b] = await Promise.all([api.checkinNow(), api.refreshBalance()]);
  assert.deepEqual(calls, [true]);
  assert.ok(s.ok && s.today);
  assert.equal(b.ok, false);
});
test('未登录时签到失败，立即点向导重试，冷却提示不能当作签到成功', async t => {
  const { api, calls } = fixture(t, { account: () => denied });
  const wizard = createTokenWizard({ minRunMs: 0, ipcRenderer: { async invoke(name) {
    if (name === 'token-channels:status') return { channels: [{ id: 'ascend', state: 'ready',
      sources: [{ group: 'free' }], checkin: api.view() }] };
    assert.equal(name, 'token-channels:checkin');
    return api.checkinNow();
  } } });
  for (const code of ['needs_login', 'cooldown']) {
    assert.equal(wizard.retry('ck'), true);
    while (wizard.isRunning()) await new Promise(resolve => setImmediate(resolve));
    const step = wizard.view().steps.find(s => s.id === 'ck');
    assert.equal(step.st, 'fail');
    assert.equal(step.code, code);
    assert.doesNotMatch(step.msg, /已签到|完成签到|签到成功/);
  }
  assert.deepEqual(calls, [true]);
  assert.equal(api.view().today, false);
});
test('网关未开放签到，重开页面也不显示已签到', () => {
  const snap = { channels: [{ id: 'ascend', checkin: { today: false, disabled: true }, sources: [{ group: 'free' }] }] };
  const step = deriveSteps(snap).ck;
  assert.equal(step.st, 'skip');
  assert.match(step.msg, /未开放/);
  const html = require('../renderer/token-page-view').checkinLine(snap);
  assert.match(html, /未开放/);
  assert.doesNotMatch(html, /今日已签到/);
});
test('未开放签到时保持当日自动任务停止，按钮和状态页都不能报成功', async t => {
  const { api, calls, dir } = fixture(t, { account: () => ({ ok: true, account: balance, checkin: { done: false, enabled: false } }) });
  const handlers = new Map();
  require('../main/ipc/token-channels-handlers').registerTokenChannelsIpc({ handle: (name, fn) => handlers.set(name, fn) },
    { dataDir: () => dir, isCompany: () => true, checkin: api });
  const r = await handlers.get('token-channels:checkin')({}, { id: 'ascend' });
  assert.equal(r.ok, false);
  assert.equal(r.today, false);
  assert.equal(r.code, 'checkin_disabled');
  assert.equal(r.channels[0].checkin.disabled, true);
  assert.equal(r.channels[0].checkin.lastDate, '');
  assert.equal(r.channels[0].checkin.today, false);
  assert.equal((await api.tick()).skipped, 'done');
  assert.deepEqual(calls, [true]);
});
test('查余额时已退出或移除账号，排队的签到不能再执行', async t => {
  for (const change of ['stop', 'remove']) {
    const hold = gate();
    const { api, calls, revoke } = fixture(t, { account: () => hold.promise });
    const read = api.refreshBalance(), sign = api.checkinNow();
    if (change === 'stop') api.stop(); else revoke();
    hold.release({ ok: true, account: balance });
    await read;
    assert.equal((await sign).ok, false);
    assert.deepEqual(calls, [false]);
  }
});
test('当天先签成、后关闭，仍保留奖励。关闭后再登录失败，返回本次的真实原因', async t => {
  const closed = { ok: true, checkin: { done: false, enabled: false } };
  for (const sequence of [[done, closed], [closed, denied]]) {
    const replies = [...sequence];
    const { api, dir, advance } = fixture(t, { account: () => replies.shift() });
    const handlers = new Map();
    require('../main/ipc/token-channels-handlers').registerTokenChannelsIpc({ handle: (name, fn) => handlers.set(name, fn) },
      { dataDir: () => dir, isCompany: () => true, checkin: api });
    const attempt = () => handlers.get('token-channels:checkin')({}, { id: 'ascend' });
    await attempt();
    advance(61_000);
    const r = await attempt(), ck = r.channels[0].checkin;
    if (sequence[0] === done) {
      assert.equal(ck.today, true);
      assert.equal(ck.awardedUsd, 0.5);
      assert.equal(r.ok, true);
      assert.equal(r.already, true);
      assert.equal(ck.disabled, false);
    } else {
      assert.equal(r.ok, false);
      assert.equal(r.code, 'needs_login');
      assert.equal(r.today, false);
      assert.equal(ck.today, false);
      assert.equal(ck.lastDate, '');
    }
  }
});
test('退出或删除免费令牌后，旧窗口的签到按钮不得继续签', async t => {
  for (const reason of ['退出', '移除']) {
    const { api, calls, revoke } = fixture(t);
    if (reason === '退出') api.stop(); else revoke();
    const r = await api.checkinNow();
    assert.equal(r.ok, false);
    assert.deepEqual(calls, []);
  }
});
test('按钮复核磁盘的免费来源，同时兼容旧的 free 分组和手动签到', async t => {
  const { dir } = fixture(t);
  const folder = path.join(dir, 'api-gateway');
  fs.mkdirSync(folder);
  const put = source => fs.writeFileSync(path.join(folder, 'gateway.json'), JSON.stringify({ ...source, encryptedKey: 'fixture' }));
  const calls = [];
  const api = createAscendCheckin({ dataDir: dir, now: () => new Date(2026, 11, 18, 12).getTime(), logger: {}, account: async q => { calls.push(q.checkin); return done; } });
  api.setAuto(false);
  put({ group: 'department' });
  assert.equal((await api.checkinNow()).ok, false);
  assert.deepEqual(calls, []);
  put({ group: 'free' });
  assert.equal((await api.checkinNow()).ok, true);
  assert.deepEqual(calls, [true]);
});
test('概览和免费 API 额度卡都标明当天未开放', () => {
  const snap = { channels: [{ id: 'ascend', state: 'ready', checkin: { today: false, disabled: true }, sources: [{ group: 'free' }] }] };
  const w = createTokenWizard({ ipcRenderer: {} });
  w.adopt(snap);
  const model = { ...snap, wiz: w.view(), deptSources: [] };
  const v = require('../renderer/token-page-view');
  for (const html of [v.overviewHtml(model), v.freeHtml(model)]) {
    assert.match(html, /今日签到<\/span><b[^>]*>未开放<\/b>/);
    assert.doesNotMatch(html, /今日已签到/);
  }
});
test('Windows 带 UTF-8 标记的原配置，默认、另存免费来源均能手动签，自动关闭仍然有效', async t => {
  for (const named of [false, true]) {
    const { dir } = fixture(t);
    const folder = path.join(dir, 'api-gateway');
    fs.mkdirSync(folder);
    const source = { id: named ? 'sample' : 'default', group: 'free', encryptedKey: 'fixture' };
    const write = (file, data) => fs.writeFileSync(file, '\uFEFF' + JSON.stringify(data));
    write(path.join(folder, named ? 'sources.json' : 'gateway.json'), named ? { schema: 1, sources: [source] } : source);
    fs.mkdirSync(path.join(dir, 'token-channels'));
    write(path.join(dir, 'token-channels', 'ascend.json'), { auto: false });
    const calls = [];
    const api = createAscendCheckin({ dataDir: dir, now: () => new Date(2026, 11, 18, 12).getTime(), logger: {}, reachable: () => true, account: async q => { calls.push(q.checkin); return done; } });
    assert.equal((await api.tick()).skipped, 'off');
    assert.deepEqual(calls, []);
    assert.equal((await api.checkinNow()).ok, true);
    assert.deepEqual(calls, [true]);
    assert.equal(api.view().auto, false);
  }
});
