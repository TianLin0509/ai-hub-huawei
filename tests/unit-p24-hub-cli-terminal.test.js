'use strict';
// P24（2026-12-09）hub 命令「等回复」「超时」都要有终态：
// 1) --watch 盯的会话被关掉 / 删掉，或 24 小时没回复：以前静默丢掉，调用方一直以为还在等；现在发一条【hub 回报】说清。
// 2) 命令超时提示「用同一个 --key 重试」，但没写 --key 时操作键是随机生成、从不打印，没法照做；现在把这次的键写进提示。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHubCliService } = require('../core/hub-cli/service');
const hub = require('../scripts/hub');

function harness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cli-p24-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = Date.parse('2026-12-09T12:00:00Z');
  const live = new Map(), known = [], busy = new Set(), finals = new Map(), sent = [];
  const add = (id, extra = {}) => { const s = { id, kind: 'codeagent', title: id, cwd: dir, status: 'idle', ...extra }; live.set(id, s); return s; };
  add('lead-0001', { title: '负责人' });
  add('worker-0002', { title: '干活的' });
  const deps = {
    getSession: id => live.get(id) || null,
    getSessionMetadata: id => live.get(id) || known.find(k => k.hubId === id) || null,
    getAllSessions: () => [...live.values()],
    listKnownSessions: () => known.map(k => ({ ...k, id: k.hubId })),
    isAgentTurnActive: id => busy.has(id),
    sendPrompt: async (id, text) => { sent.push({ id, text }); return { ok: true }; },
    resumeSession: async () => {},
    readFinals: id => finals.get(id) || [],
    lastFinal: id => (finals.get(id) || []).at(-1) || null,
    listAccounts: () => ({ recommendedId: '', rows: [] }),
    teamOfMember: () => null,
    teamOfLead: id => (id === 'lead-0001' ? {} : null),
    getCards: () => [],
  };
  const make = () => createHubCliService({ dataDir: dir, deps, getConfig: () => ({}), now: () => clock, tickMs: 0, logger: { warn() {} } });
  const h = { svc: make(), live, known, busy, finals, sent, advance: ms => { clock += ms; } };
  // 模拟 Hub 重启：同一数据目录新建服务实例（内存状态清空，落盘的 watch 还在）。
  h.restart = () => { h.svc = make(); };
  return h;
}
const reports = h => h.sent.filter(s => s.id === 'lead-0001').map(s => s.text);

test('--watch 的会话被关掉：调用方收到【hub 回报】说没等到回复、它已关闭，watch 撤掉', async t => {
  const h = harness(t);
  h.finals.set('worker-0002', [{ id: 'f1', text: '旧回答' }]);
  await h.svc.invoke('lead-0001', 'session-send', { to: 'worker-0002', message: '做完告诉我', watch: true });
  await h.svc.tick();
  // 用户在侧栏关了它（进程没了，历史还在）。
  h.live.delete('worker-0002');
  h.known.push({ hubId: 'worker-0002', kind: 'codeagent', title: '干活的', updatedAt: 0 });
  await h.svc.tick();
  h.advance(5 * 60 * 1000);
  await h.svc.tick(); await h.svc.tick();
  const r = reports(h);
  assert.equal(r.length, 1, JSON.stringify(h.sent));
  assert.match(r[0], /【hub 回报】/);
  assert.match(r[0], /干活的/);
  assert.match(r[0], /关闭/);
  assert.equal(h.svc._state().watches.length, 0);
});

test('--watch 的会话被删掉（Hub 里已没有）：调用方收到【hub 回报】，watch 撤掉', async t => {
  const h = harness(t);
  await h.svc.invoke('lead-0001', 'session-send', { to: 'worker-0002', message: '做完告诉我', watch: true });
  h.live.delete('worker-0002');
  await h.svc.tick();
  h.advance(5 * 60 * 1000);
  await h.svc.tick(); await h.svc.tick();
  const r = reports(h);
  assert.equal(r.length, 1, JSON.stringify(h.sent));
  assert.match(r[0], /不在了|已删除|找不到/);
  assert.equal(h.svc._state().watches.length, 0);
});

test('--watch 24 小时没等到回复：到期时告诉调用方，不静默丢掉', async t => {
  const h = harness(t);
  h.finals.set('worker-0002', [{ id: 'f1', text: '旧回答' }]);
  await h.svc.invoke('lead-0001', 'session-send', { to: 'worker-0002', message: '做完告诉我', watch: true });
  h.busy.add('worker-0002');
  h.advance(25 * 60 * 60 * 1000);
  h.busy.delete('worker-0002');
  await h.svc.tick(); await h.svc.tick();
  const r = reports(h);
  assert.equal(r.length, 1, JSON.stringify(h.sent));
  assert.match(r[0], /24 小时/);
  assert.match(r[0], /hub session read/);
});

test('Hub 重启：重启前已盯了 1 分钟以上，重启后对方还没恢复时不误报；恢复后照常收到回复（审查 P1-1）', async t => {
  const h = harness(t);
  h.finals.set('worker-0002', [{ id: 'f1', text: '旧回答' }]);
  await h.svc.invoke('lead-0001', 'session-send', { to: 'worker-0002', message: '做完告诉我', watch: true });
  h.advance(10 * 60 * 1000);
  // 重启：worker 暂时不在活会话里（还在恢复）。
  h.live.delete('worker-0002');
  h.known.push({ hubId: 'worker-0002', kind: 'codeagent', title: '干活的', updatedAt: 0 });
  h.restart();
  await h.svc.tick();
  h.advance(5 * 1000);
  await h.svc.tick();
  assert.equal(reports(h).length, 0, '重启后 5 秒不该判关闭');
  // 30 秒后恢复，回复到达。
  h.advance(30 * 1000);
  h.live.set('worker-0002', { id: 'worker-0002', kind: 'codeagent', title: '干活的', status: 'idle' });
  h.finals.set('worker-0002', [{ id: 'f1', text: '旧回答' }, { id: 'f2', text: '做完了' }]);
  await h.svc.tick(); await h.svc.tick();
  const r = reports(h);
  assert.equal(r.length, 1);
  assert.match(r[0], /回复了/);
});

test('对方原地重启离线 10 秒再回来：不误报，watch 保留（审查 P1-1）', async t => {
  const h = harness(t);
  await h.svc.invoke('lead-0001', 'session-send', { to: 'worker-0002', message: '做完告诉我', watch: true });
  h.advance(5 * 60 * 1000);
  await h.svc.tick();
  const row = h.live.get('worker-0002');
  h.live.delete('worker-0002');
  h.known.push({ hubId: 'worker-0002', kind: 'codeagent', title: '干活的', updatedAt: 0 });
  await h.svc.tick();
  h.advance(10 * 1000);
  await h.svc.tick();
  h.live.set('worker-0002', row);
  h.advance(5 * 1000);
  await h.svc.tick();
  // 再离线 50 秒也不到「连续 60 秒」，因为中间回来过。
  h.live.delete('worker-0002');
  await h.svc.tick();
  h.advance(50 * 1000);
  await h.svc.tick();
  assert.equal(reports(h).length, 0);
  assert.equal(h.svc._state().watches.length, 1);
});

test('刚发出、对方还没起来时不误报：关掉的会话 1 分钟内不判定', async t => {
  const h = harness(t);
  await h.svc.invoke('lead-0001', 'session-send', { to: 'worker-0002', message: '做完告诉我', watch: true });
  h.live.delete('worker-0002');
  h.known.push({ hubId: 'worker-0002', kind: 'codeagent', title: '干活的', updatedAt: 0 });
  h.advance(10 * 1000);
  await h.svc.tick();
  assert.equal(reports(h).length, 0);
  assert.equal(h.svc._state().watches.length, 1);
});

test('hub 命令超时：提示里带上这次自动生成的操作键，照提示加 --key 重试', async () => {
  const errs = [];
  const timeout = () => Promise.reject(Error('Hub 没在 180 秒内回应，结果未知：用同一个 --key 重试不会重复执行'));
  let thrown;
  try { await hub.main(['session', 'send', '--to', 'worker-0002', '--message', '你好'], { env: {}, post: timeout, out: () => {}, err: s => errs.push(s) }); }
  catch (e) { thrown = e; }
  assert.ok(thrown, '超时仍然报错');
  const m = String(thrown.message).match(/--key ([0-9a-f-]{36})/);
  assert.ok(m, '提示里有可照抄的 --key <键>：' + thrown.message);
  // 自己写了 --key 的，提示里就是那个键。
  try { await hub.main(['session', 'send', '--to', 'w', '--message', 'x', '--key', 'my-key-1'], { env: {}, post: timeout, out: () => {}, err: () => {} }); }
  catch (e) { assert.match(e.message, /--key my-key-1/); }
});
