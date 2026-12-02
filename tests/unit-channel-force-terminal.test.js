'use strict';
// 修订 6 K6：交接总时限 + 「强制用终端打开」（channel:force-pty）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ChannelController } = require('../core/channel/handoff-controller');

function setup({ hangStop = false, budgets } = {}) {
  const calls = [];
  const killed = [];
  let channelAlive = { structured: true, pty: false };
  const adapter = {
    nativeId: () => 'n-1',
    prelude: () => null,
    stopStructured: () => { calls.push('stopStructured'); if (hangStop) return new Promise(() => {}); channelAlive.structured = false; return Promise.resolve(); },
    stopPty: () => { calls.push('stopPty'); channelAlive.pty = false; return Promise.resolve(); },
    startPty: (_ctx, o) => { calls.push(['startPty', o.cols, o.rows]); channelAlive.pty = true; return Promise.resolve(); },
    startStructured: () => { calls.push('startStructured'); channelAlive.structured = true; return Promise.resolve(); },
    ready: () => Promise.resolve(),
    transcriptTail: () => Promise.resolve({ userEntries: [], complete: true }),
  };
  const host = {
    context: () => ({ info: {}, killTree: pid => { killed.push(pid); return Promise.resolve(true); } }),
    deliver: () => Promise.resolve({ ok: true }),
    channelPids: () => ({ killablePids: [{ pid: 111, birth: 1 }, { pid: 222, birth: 1 }], sharedHostPid: null, attachedPid: null }),
    isChannelDead: () => !channelAlive.structured,
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chforce-'));
  const processTree = { snapshot: async (pid, o) => (o?.killablePids?.some(x => x.pid === pid) ? [{ pid, birth: 1 }] : []), killFromSnapshot: async (snap, o) => { if (o?.killablePids) killed.push(...snap.map(x => x.pid)); return { ok: true, killed: [], skipped: [], failed: [] }; } };
  const c = new ChannelController({ dataDir: dir, host, registry: { adapterFor: () => adapter }, logger: { warn() {} }, budgets, processTree });
  c.register('s', { kind: 'claude', channel: 'structured', key: 'k' });
  return { c, calls, killed };
}

test('总时限：来源停不下时按总时限退回，人话写明并指向强制入口', async () => {
  const { c } = setup({ hangStop: true, budgets: { cold: 400 } });
  const t0 = Date.now();
  const r = await c.takeover('s', 'pty');
  assert.equal(r.ok, false);
  assert.ok(Date.now() - t0 < 3000, '不等满 15 秒停止上限');
  const st = c.getState('s');
  assert.equal(st.phase, 'failed');
  assert.notEqual(st.channel, 'pty');
  assert.match(st.reason, /交接超过 \d+ 秒没完成/);
  assert.match(st.reason, /强制用终端打开/);
});

test('强制用终端打开：不排队、作废卡住的交接、结束全部通道进程、同 id 起终端并标用户接管', async () => {
  const { c, calls, killed } = setup({ hangStop: true, budgets: { cold: 1500 } });
  const stuck = c.takeover('s', 'pty');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(c.getState('s').phase, 'handing-off');
  const r = await c.forceTerminal('s', { cols: 100, rows: 40 });
  assert.equal(r.ok, true);
  assert.deepEqual(killed, [111, 222]);
  assert.ok(calls.some(x => Array.isArray(x) && x[0] === 'startPty' && x[1] === 100 && x[2] === 40));
  const st = c.getState('s');
  assert.deepEqual([st.channel, st.phase, st.manual], ['pty', 'active', true]);
  const late = await stuck;
  assert.equal(late.superseded, true, '卡住的交接醒来后不回滚');
  assert.equal(c.getState('s').channel, 'pty');
  assert.ok(!calls.includes('startStructured'), '作废的交接不再拉起结构化');
});

test('带出：交接完成后带出模型与思考档；toolRunning 取宿主', async () => {
  const { c } = setup();
  const st = c.states.get('s');
  c.host.context = () => ({ info: { currentModel: { id: 'opus' }, effort: 'high' }, killTree: async () => true });
  c.host.isToolRunning = () => true;
  await c.forceTerminal('s', {});
  assert.deepEqual(c.getState('s').carried, { model: 'opus', effort: 'high' });
  assert.equal(c.getState('s').toolRunning, true);
  void st;
});

test('B9 原地重启唯一入口：交接进行中拒绝，空闲时登记 expectedRestart', async () => {
  const { c } = setup({ hangStop: true, budgets: { cold: 600 } });
  const t = c.takeover('s', 'pty', { immediate: true });
  await new Promise(r => setTimeout(r, 30));
  const busy = c.beginRestart('s', 'account-switch');
  assert.deepEqual([busy.ok, busy.busy], [false, true]);
  await t;
  assert.equal(c.beginRestart('s', 'account-switch').ok, true);
  assert.equal(c.states.get('s').expectedRestart.reason, 'account-switch');
  assert.equal(c.beginRestart('none').ok, true, '不受管的会话直接放行');
});

test('终审 P1：强制用终端打开开始即落盘交接标记（from/to/epoch/fence/pids），中途崩溃后重启识别并恢复；成功清掉、失败保留', async () => {
  const persisted = new Map();
  const mk = ({ startPty }) => {
    const adapter = {
      nativeId: () => 'n-1', prelude: () => null,
      stopStructured: () => Promise.resolve(), stopPty: () => Promise.resolve(),
      startPty, startStructured: () => Promise.resolve(), ready: () => Promise.resolve(),
      transcriptTail: () => Promise.resolve({ userEntries: [], complete: true }),
    };
    const host = {
      context: () => ({ info: {} }), deliver: () => Promise.resolve({ ok: true }),
      channelPids: () => ({ killablePids: [{ pid: 111, birth: 1 }, { pid: 222, birth: 1 }, { pid: 111, birth: 1 }], sharedHostPid: null, attachedPid: null }), isChannelDead: () => false,
      persistHandoff: (sid, h) => { if (h) persisted.set(sid, JSON.parse(JSON.stringify(h))); else persisted.delete(sid); },
    };
    const processTree = { snapshot: async pid => [{ pid, birth: 1 }], killFromSnapshot: async () => ({ ok: true, killed: [], skipped: [], failed: [] }) };
    return new ChannelController({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'chforce-persist-')), host, registry: { adapterFor: () => adapter }, logger: { warn() {} }, processTree });
  };
  // 1. 中途「崩溃」：终端一直起不来，看落盘的标记
  const crashed = mk({ startPty: () => new Promise(() => {}) });
  crashed.register('s', { kind: 'claude', channel: 'structured', key: 'kp' });
  void crashed.forceTerminal('s', {});
  await new Promise(r => setTimeout(r, 80));
  const mark = persisted.get('s');
  assert.ok(mark, '强制出口开始就要落盘交接标记');
  assert.equal(mark.phase, 'handing-off');
  assert.equal(mark.from, 'structured');
  assert.equal(mark.to, 'pty');
  assert.equal(mark.force, true);
  assert.deepEqual(mark.pids, [111, 222]);
  assert.equal(mark.fence, crashed.getState('s').fence, '标记带写权换代后的 fence');
  assert.equal(mark.epoch, crashed.getState('s').epoch);
  // 2. 重启：新控制器按落盘标记登记 → 识别「上次交接没有完成」并清掉标记
  const restarted = mk({ startPty: () => Promise.resolve() });
  restarted.register('s', { kind: 'claude', channel: 'pty', key: 'kp2', fence: mark.fence, epoch: mark.epoch, handoff: mark });
  assert.match(restarted.getState('s').reason, /上次交接没有完成/);
  assert.equal(persisted.has('s'), false, '恢复后清掉标记');
  // 3. 成功：标记清掉
  const ok = mk({ startPty: () => Promise.resolve() });
  ok.register('s', { kind: 'claude', channel: 'structured', key: 'kp3' });
  assert.equal((await ok.forceTerminal('s', {})).ok, true);
  assert.equal(persisted.has('s'), false, '成功后清掉标记');
  // 4. 失败：标记保留，供重启后恢复
  const bad = mk({ startPty: () => Promise.reject(new Error('起不来')) });
  bad.register('s', { kind: 'claude', channel: 'structured', key: 'kp4' });
  assert.equal((await bad.forceTerminal('s', {})).ok, false);
  assert.equal(persisted.get('s')?.phase, 'handing-off', '失败保留恢复标记');
});

