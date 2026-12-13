'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createTeammatesService, dayKey } = require('../core/teammates/service');
const { createUsageExchange, CAP } = require('../core/teammates/usage');
const { createTeammatesMain } = require('../main/teammates-service');

const stamp = new Date(2026, 11, 13, 12, 30).getTime();
const now = () => stamp + 5000;
const timers = { setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {} };
function makeBook() {
  return {
    state: () => assert.fail('读取团队用量不需账号信息'),
    sync: () => assert.fail('读取和握手不能发起扫描'),
    ledger: { syncedAt: stamp, days: {
      '2026-12-13': [['svc', 'hidden-model', 'hidden-account', 10, 20, 30, 40], ['other', 'm', 'a', 1, 1, 1, 1]],
      '2026-12-12': [],
      '2026-10-13': [['svc', 'm', 'a', 5, 0, 0, 0]],
      '2026-10-12': [['svc', 'm', 'a', 6, 0, 0, 0]],
      '2026-12-14': [['svc', 'm', 'a', 7, 0, 0, 0]],
      private: [['svc', 'm', 'a', 8, 0, 0, 0]],
    } },
  };
}
const expected = { '2026-12-13': 104, '2026-12-12': 0, '2026-10-13': 5 };
const exchange = (tokenUsage, enabled = true) => createUsageExchange({ tokenUsage, enabled: () => enabled, dayKey, now, notify() {} });
function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mates-usage-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^mates-usage-/);
    fs.rmSync(root, { recursive: true });
  });
  return root;
}

test('只读现有账本，未建、首扫、出错、无记录、真零和部分统计各自可辨', () => {
  const book = makeBook(), ledger = book.ledger;
  const u = exchange(book, false);
  book.ledger = {};
  assert.equal(u.snapshot([]).self.state, 'empty');
  book.running = true;
  assert.equal(u.snapshot([]).self.state, 'running');
  book.running = false;
  book.error = 'secret-path';
  assert.equal(u.snapshot([]).self.state, 'error');
  assert.doesNotMatch(JSON.stringify(u.snapshot([])), /secret-path/);
  book.error = '';
  book.ledger = ledger;
  assert.deepEqual(u.snapshot([]).self, { state: 'ready', syncedAt: stamp, days: expected, running: false, partial: false });
  book.ledger.errors = 1;
  assert.equal(u.snapshot([]).self.partial, true);
  assert.equal(u.snapshot([]).self.days['2026-12-11'], undefined);
});

test('只向启用的新端返回白名单日总量，统计时间不变不重传', () => {
  const u = exchange(makeBook()), m = { id: 'peer', caps: [CAP] };
  assert.deepEqual(u.query({ caps: ['mate1'] }), {});
  assert.deepEqual(u.answer(m, { caps: [], usageSince: 0 }), {});
  assert.deepEqual(u.answer(m, { ...m, usageSince: null }), {});
  assert.deepEqual(u.answer(m, { ...m, usageSince: '0' }), {});
  assert.deepEqual(u.answer(m, { ...m, usageSince: 0 }), { usage: { syncedAt: stamp, days: expected, partial: false } });
  assert.deepEqual(u.answer(m, { ...m, usageSince: stamp }), { usage: { syncedAt: stamp } });
  assert.deepEqual(exchange(makeBook(), false).answer(m, { ...m, usageSince: 0 }), { usage: null });
  assert.deepEqual(exchange(null).answer(m, { ...m, usageSince: 0 }), { usage: { syncedAt: 0 } });
});

test('队友统计时间超前 5 分钟以上标明时间异常，校时后下轮握手自动恢复', () => {
  const u = exchange(null), m = { id: 'peer', caps: [CAP] };
  const usage = { syncedAt: now() + 301000, days: expected };
  u.accept(m, u.query(m), { ...m, usage });
  assert.equal(u.snapshot([m]).mates.peer.state, 'clock');
  assert.deepEqual(u.snapshot([m]).mates.peer.days, {});
  u.accept(m, u.query(m), { ...m, usage: { ...usage, syncedAt: stamp } });
  assert.equal(u.snapshot([m]).mates.peer.state, 'ready');
});

test('对端异常数字和多余字段剔除，撤销后迟到的应答不能恢复数字', () => {
  const u = exchange(null), m = { id: 'peer', caps: [CAP] };
  const peer = () => u.snapshot([m]).mates.peer;
  const response = { ...m, usage: { syncedAt: stamp, secret: 'hidden-account',
    days: { '2026-12-13': 0, '2026-12-12': -1, '2026-12-11': '4', hidden: 32, '2026-12-10': 2 ** 55 } } };
  u.accept(m, u.query(m), response);
  assert.deepEqual(peer(), { state: 'ready', syncedAt: stamp, partial: true, days: { '2026-12-13': 0 } });
  const late = u.query(m);
  u.answer(m, { ...m, usageSince: null });
  u.accept(m, late, response);
  assert.equal(peer().state, 'off');
  assert.deepEqual(peer().days, {});
  const other = u.query(m);
  u.reset();
  u.accept(m, other, response);
  assert.equal(peer().state, 'pending');
  assert.equal(u.snapshot([{ ...m, caps: ['mate1'] }]).mates.peer.state, 'old');
});

// 两个独立服务通过内存互送协议原始字节。用真实邀请码、签名、加密和认证，不开端口。
async function pair(t) {
  const root = scratch(t);
  const routes = new Map();
  function add(port) {
    const book = makeBook();
    const spec = { dataDir: path.join(root, String(port)), timers, now, tokenUsage: book,
      bridge: () => ({ ready: async () => {}, myIp: () => '127.0.0.1', myPort: () => port, crews: () => [] }),
      request: async req => {
        const target = routes.get(req.port);
        if (!target) throw new Error('offline');
        const r = await target.handle({ pathname: req.reqPath, body: req.body, headers: req.headers, remoteIp: '127.0.0.1' });
        return { status: r.status, buf: r.body };
      } };
    const svc = createTeammatesService(spec);
    routes.set(port, svc);
    svc.start();
    t.after(() => svc.stop());
    return { svc, book, spec, share: enabled => svc.handlers['usage-share']({ enabled }),
      peer: () => Object.values(svc.handlers.usage().mates)[0] };
  }
  const a = add(17701), b = add(17702);
  const { line } = await a.svc.handlers['invite-create']();
  await b.svc.handlers.join({ text: line });
  return { a, b, routes };
}

test('已配对的双方都启用才互通，离线保留统计时间，撤销同步清空，不进落盘消息', async t => {
  const { a, b, routes } = await pair(t);
  assert.equal(a.svc.handlers.usage().enabled, false);
  assert.throws(() => a.share('false'), /请选择/);
  a.share(true);
  await a.svc.helloAll();
  assert.equal(a.peer().state, 'off');
  assert.deepEqual(b.peer().days, {});
  b.share(true);
  await Promise.all([a.svc.helloAll(), b.svc.helloAll()]);
  assert.deepEqual(a.peer().days, expected);
  assert.deepEqual(b.peer().days, expected);
  assert.equal(a.svc._state().outbox.length, 0);
  const saved = fs.readFileSync(path.join(a.spec.dataDir, 'teammates', 'state.json'), 'utf8');
  assert.doesNotMatch(saved, /hidden-account|hidden-model|2026-12-13|usageSince|syncedAt/);
  const restored = createTeammatesService(a.spec);
  assert.equal(restored.handlers.usage().enabled, true);
  assert.equal(Object.values(restored.handlers.usage().mates)[0].state, 'pending');
  routes.delete(17702);
  await a.svc.helloAll();
  assert.equal(a.peer().syncedAt, stamp);
  routes.set(17702, b.svc);
  b.book.ledger.syncedAt++;
  b.book.ledger.days['2026-12-13'][0][3]++;
  await a.svc.helloAll();
  assert.equal(a.peer().days['2026-12-13'], 105);
  b.share(false);
  assert.deepEqual(b.peer().days, {});
  await b.svc.helloAll();
  assert.equal(a.peer().state, 'off');
  assert.deepEqual(a.peer().days, {});
});

test('未建账本不填零，移除后两边都停止展示', async t => {
  const { a, b } = await pair(t);
  b.book.ledger = { syncedAt: 0, days: {} };
  a.share(true); b.share(true);
  await Promise.all([a.svc.helloAll(), b.svc.helloAll()]);
  assert.equal(a.peer().state, 'empty');
  assert.deepEqual(a.peer().days, {});
  assert.deepEqual(b.peer().days, expected);
  await a.svc.handlers.remove({ id: a.svc._state().mates[0].id });
  assert.equal(a.peer(), undefined);
  await b.svc.helloAll();
  assert.equal(b.peer().state, 'removed');
  assert.deepEqual(b.peer().days, {});
});

test('纯离线可首次打开本机周报名单，只返回编号与称呼，原收发入口保持关闭', async t => {
  const ipc = new Map(), dataDir = scratch(t);
  const options = { dataDir, isEnabled: () => false, profile: () => ({ nick: '自己' }),
    crew: () => ({ mateBridge: { meId: () => '', myIp: () => assert.fail('不应读取网络端点') } }) };
  const service = createTeammatesMain(options);
  service.registerIpc({ handle: (key, fn) => ipc.set(key, fn) });
  service._state().mates.push({ id: 'test', nick: '昵称', alias: '备注名', pub: '不显示', ip: '不显示' });
  const roster = await ipc.get('teammates:local-roster')(null);
  assert.ok(roster.me.id);
  assert.deepEqual(roster, { ok: true, localOnly: true, me: { id: roster.me.id, nick: '自己' }, mates: [{ id: 'test', name: '备注名' }] });
  for (const op of ['snapshot','poll-now','multi-ask','usage','usage-share','avatar-self-test']) {
    assert.equal((await ipc.get('teammates:'+op)(null)).state, 'disabled');
  }
  const online = createTeammatesMain({ ...options, isEnabled: () => true });
  assert.equal(online._identity().id, roster.me.id);
});

test('主进程接口按需读账本，纯离线模式不可开共享，保存失败时先关闭再允许重试', async t => {
  const dataDir = scratch(t);
  const ipc = new Map();
  let online = true;
  const time = Date.now(), date = dayKey(time);
  const tokenUsage = { ledger: { syncedAt: time, days: { [date]: [['p', 'm', 'a', 1, 2, 3, 4]] } } };
  const options = { dataDir, tokenUsage, crew: () => null, isEnabled: () => online, logger: { warn() {} } };
  const service = createTeammatesMain(options);
  service.registerIpc({ handle: (key, fn) => ipc.set(key, fn) });
  const read = () => ipc.get('teammates:usage')(null);
  const share = enabled => ipc.get('teammates:usage-share')(null, { enabled });
  assert.equal((await read()).enabled, false);
  assert.deepEqual((await read()).self.days, { [date]: 10 });
  online = false;
  assert.equal((await share(true)).state, 'disabled');
  online = true;
  assert.equal((await read()).enabled, false);
  assert.equal((await share(true)).enabled, true);
  const obstacle = path.join(dataDir, 'teammates', 'state.json.' + process.pid + '.tmp');
  fs.mkdirSync(obstacle);
  assert.equal((await share(false)).ok, false);
  assert.equal((await read()).enabled, false);
  fs.rmdirSync(obstacle);
  assert.equal((await share(false)).ok, true);
  assert.equal(createTeammatesMain(options).handlers.usage().enabled, false);
});
