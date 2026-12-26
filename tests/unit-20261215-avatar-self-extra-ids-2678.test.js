'use strict';
// 分身判「是不是我发的」要并上助理设置里的「额外属于我的账号」（#2678）：
// 换过工号或用另一个账号发的消息，助理侧早已按本人认，分身却只认当前 WeLink 登录账号，本人消息成了待确认事项。
// 两条读消息路径都要接上：并入助理快照、分身自己增量读（query-history-message）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FleetService } = require('../core/avatar/fleet');
const F = require('../core/avatar/fleet-rules');

const ME = 'x00200002', EXTRA = '00300003', T0 = Date.UTC(2026, 11, 15, 6, 0, 0);
const G = { id: 'g1', name: '用户群', group: true };
const QUESTION = '新版本装完以后启动中心看不到模型列表怎么办？';

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-self-2678-'));
  const world = { now: T0, messages: {}, history: {}, tasks: [], sessions: new Map(), settings: { myName: '测试员', phone: { extraIds: [EXTRA], extraIdsOwner: ME } }, snap: null };
  const assistant = {
    // world.snap 设了就一直返回同一个对象：模拟当天快照文件没变（分身按对象相同判定「已并入过」）。
    snapshot: () => world.snap || ({ at: world.now, login: { ok: true, uid: ME }, conversations: [G], messages: world.messages }),
    settings: () => world.settings,
    auth: { status: () => ({ state: 'online', login: { ok: true } }) },
    archive: { owner: () => ME, read: () => [], loadIndex: () => ({ names: {} }) },
    welink: async args => {
      if (args[1] === 'query-history-message') return { code: 0, stdout: JSON.stringify({ chatInfo: world.history[args[3]] || [] }), stderr: '' };
      return { code: 0, stdout: '{}', stderr: '' };
    },
  };
  const service = new FleetService({ dataDir: dir, getAssistant: () => assistant, noTimer: true, now: () => world.now, pollMs: 1,
    listBackends: () => ({ rows: [{ id: 'auto', usable: true, models: [] }, { id: 'p1', pool: true, usable: true, models: ['GLM-5.2-WX'], activeSessions: 0 }] }),
    createSession: async (kind, opts) => { world.sessions.set(opts.id, { id: opts.id, status: 'idle', cwd: opts.cwd }); return { id: opts.id }; },
    getSession: id => world.sessions.get(id), closeSession: async id => { world.sessions.delete(id); },
    sendPrompt: async (id, text) => {
      const cwd = world.sessions.get(id).cwd, file = /处理 (task-\d+\.json)/.exec(text)[1], task = JSON.parse(fs.readFileSync(path.join(cwd, file), 'utf8')), marker = /\[分身回执:[^\]]+\]/.exec(text)[0];
      world.tasks.push(task);
      world.final = { text: JSON.stringify(task.items.map(i => ({ id: i.id, action: 'draft', reply: '先更新到最新版再试。', confidence: 80, basis: '手册' }))) + '\n' + marker }; return { ok: true };
    },
    lastFinal: () => world.final });
  const settle = async () => { for (let i = 0; i < 200 && (service.running.size || service.ticking); i += 1) await new Promise(r => setTimeout(r, 2)); };
  const tick = async () => { await settle(); await service.tick(); await settle(); };
  const add = async () => { await service.create({ expectedOwner: ME, tpl: 'qa', targets: [{ id: G.id, name: G.name, type: 'group' }] }); await settle(); };
  return { service, world, tick, add, cleanup: () => { service.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('助理快照里用额外工号发的提问：分身按本人消息处理，不生成待确认', async () => {
  const h = harness(); const { service, world } = h;
  try {
    await h.add(); world.now += 60000;
    // 快照行按登录账号判过 mine，额外工号发的这条是 mine:false（助理侧读时才按额外工号重认）。
    world.messages.g1 = [{ key: '7001', conv: 'g1', account: EXTRA, sender: '测试员', mine: false, text: QUESTION, at: world.now, contentType: 'TEXT_MSG' }];
    await h.tick();
    assert.equal(service.messages('g1').find(m => m.key === '7001')?.mine, true, '额外工号发的应认成本人');
    assert.equal(service.status().items.length, 0, '本人消息不该进待确认');
    assert.equal(world.tasks.length, 0);
  } finally { h.cleanup(); }
});

test('分身自己增量读到额外工号发的提问：同样按本人消息处理', async () => {
  const h = harness(); const { service, world } = h;
  try {
    await h.add(); world.now += 60000;
    world.history.g1 = [{ msgId: '7101', sender: EXTRA, content: QUESTION, contentType: 'TEXT_MSG', serverSendTime: world.now - 5000 }];
    await h.tick();
    assert.equal(service.messages('g1').find(m => m.account === EXTRA)?.mine, true, '额外工号发的应认成本人');
    assert.equal(service.status().items.length, 0, '本人消息不该进待确认');
  } finally { h.cleanup(); }
});

// ---- 第 1 轮审查返工 ----
const PEER = 'p00400004';
const snapRow = (key, account, sender, at, text = QUESTION) => ({ key, conv: 'g1', account, sender, mine: false, text, at, contentType: 'TEXT_MSG' });

test('Hub 运行中新增「额外属于我的账号」：已并入的快照行与增量读到的行都改认本人；再删掉又改回别人', async () => {
  const h = harness(); const { service, world } = h;
  try {
    world.settings = { myName: '测试员' };
    await h.add(); world.now += 60000;
    world.snap = { at: world.now, login: { ok: true, uid: ME }, conversations: [G], messages: { g1: [snapRow('7201', EXTRA, '旧号', world.now - 9000)] } };
    world.history.g1 = [{ msgId: '7202', sender: EXTRA, content: '第二个问题怎么处理？', contentType: 'TEXT_MSG', serverSendTime: world.now - 5000 }];
    await h.tick();
    assert.equal(service.messages('g1').find(m => m.key === '7201')?.mine, false, '未配额外账号时不认本人');
    assert.equal(service.messages('g1').find(m => m.key === '7202')?.mine, false);
    world.history.g1 = []; // 增量游标已越过，不会再读到 7202
    world.settings = { myName: '测试员', phone: { extraIds: [EXTRA], extraIdsOwner: ME } };
    world.now += 60000; await h.tick();
    assert.equal(service.messages('g1').find(m => m.key === '7201')?.mine, true, '快照没变也要按新名单重认（快照行）');
    assert.equal(service.messages('g1').find(m => m.key === '7202')?.mine, true, '快照没变也要按新名单重认（增量读到的行）');
    world.settings = { myName: '测试员' };
    world.now += 60000; await h.tick();
    assert.equal(service.messages('g1').find(m => m.key === '7201')?.mine, false, '删掉额外账号后改回别人（快照行）');
    const back = service.messages('g1').find(m => m.key === '7202');
    assert.equal(back?.mine, false, '删掉额外账号后改回别人（增量读到的行）');
    assert.notEqual(back?.sender, '我');
  } finally { h.cleanup(); }
});

test('反例：未配额外账号，同名不同账号的同事仍按别人处理（行为不变）', async () => {
  const h = harness(); const { service, world } = h;
  try {
    world.settings = { myName: '测试员' };
    await h.add(); world.now += 60000;
    world.messages.g1 = [snapRow('7301', PEER, '测试员', world.now)];
    await h.tick();
    assert.equal(service.messages('g1').find(m => m.key === '7301')?.mine, false);
    assert.equal(service.status().items.length, 1, '同事的提问照常进待确认');
  } finally { h.cleanup(); }
});

test('反例：配了额外账号，同名不同账号的同事不误认成本人', async () => {
  const h = harness(); const { service, world } = h;
  try {
    await h.add(); world.now += 60000;
    world.messages.g1 = [snapRow('7401', PEER, '测试员', world.now)];
    world.history.g1 = [{ msgId: '7402', sender: PEER, sender_name: '测试员', content: '还有一个问题怎么处理？', contentType: 'TEXT_MSG', serverSendTime: world.now - 5000 }];
    await h.tick();
    assert.equal(service.messages('g1').find(m => m.key === '7401')?.mine, false);
    assert.equal(service.messages('g1').find(m => m.key === '7402')?.mine, false);
  } finally { h.cleanup(); }
});

test('反例：额外账号是别的登录账号加的，不算现在这个人', async () => {
  const h = harness(); const { service, world } = h;
  try {
    world.settings = { myName: '测试员', phone: { extraIds: [EXTRA], extraIdsOwner: 'y00500005' } };
    await h.add(); world.now += 60000;
    world.messages.g1 = [snapRow('7501', EXTRA, '旧号', world.now)];
    await h.tick();
    assert.equal(service.messages('g1').find(m => m.key === '7501')?.mine, false);
  } finally { h.cleanup(); }
});

function itemHarness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-self-2678b-'));
  const world = { now: T0, messages: [] };
  const assistant = { settings: () => ({ myName: '测试员', phone: { extraIds: [EXTRA], extraIdsOwner: ME } }),
    snapshot: () => ({ login: { ok: true, uid: ME }, conversations: [], messages: { group: world.messages } }),
    auth: { status: () => ({ state: 'online', login: { ok: true, uid: ME } }) }, archive: { owner: () => ME, loadIndex: () => ({ names: {} }) } };
  const f = new FleetService({ dataDir: dir, noTimer: true, pollMs: 1, now: () => world.now, getAssistant: () => assistant,
    listBackends: () => ({ rows: [] }), createSession: async () => ({}), getSession: () => null, closeSession: async () => {}, sendPrompt: async () => ({ ok: true }), lastFinal: () => null });
  const av = F.newAvatar({ id: 'avatar-test', tpl: 'blank', now: world.now }, { kind: 'all' });
  f.saveFleet(ME, { avatars: [av], paused: false });
  f.saveState(ME, av.id, { items: { item: { id: 'item', text: '会议纪要导出格式怎么选择？', draft: '旧稿', state: 'ready', group: true, conv: 'group', convName: '测试群', who: '同事', account: PEER, lastKey: 'm1', messageKeys: ['m1'], action: 'draft', level: 3 } }, stats: {}, log: [], cursor: {} });
  t.after(() => { f.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { f, av, world };
}

test('改配候选：快照里本人额外账号发的消息不进候选', async t => {
  const { f, av, world } = itemHarness(t);
  world.messages = [{ key: 'm1', text: '会议纪要导出格式怎么选择？', sender: '同事', account: PEER, at: T0 - 9000 },
    { key: 'm2', text: '安装目录怎么选择？', sender: '旧号', account: EXTRA, mine: false, at: T0 - 5000 },
    { key: 'm3', text: '能发 PDF 吗？', sender: '另一同事', account: 'p00600006', at: T0 - 3000 }];
  const keys = f.status().items.find(i => i.id === 'item').targetCandidates.map(c => c.key);
  assert.ok(!keys.includes('m2'), '本人额外账号的消息不该出现在候选里');
  assert.ok(keys.includes('m3'));
});

test('改配回复对象：tick 已把本人额外账号的消息标好本人后，原始快照副本不能抢先命中、绕过本人校验', async t => {
  const { f, av, world } = itemHarness(t);
  world.messages = [{ key: 'm1', text: '会议纪要导出格式怎么选择？', sender: '同事', account: PEER, at: T0 - 9000 },
    { key: 'm2', text: '安装目录怎么选择？', sender: '旧号', account: EXTRA, mine: false, at: T0 - 5000 },
    { key: 'm3', text: '能发 PDF 吗？', sender: '另一同事', account: 'p00600006', at: T0 - 3000 }];
  f.merge('group', world.messages.map(m => m.account === EXTRA ? { ...m, mine: true, sender: '我' } : m)); // tick 已并入并标好本人
  await assert.rejects(f.reassignTarget(av.id, 'item', { action: 'retarget', targetMsgKey: 'm2', redraft: false }), /本群/);
  await f.reassignTarget(av.id, 'item', { action: 'retarget', targetMsgKey: 'm3', redraft: false });
  assert.equal(f.state(ME, av.id).items.item.lastKey, 'm3');
});

test('分身全暂停时后台不重标：缓存里旧标记的本人额外账号消息，改配候选和改配都按当前名单认本人', async t => {
  const { f, av, world } = itemHarness(t);
  const rows = [{ key: 'm1', text: '会议纪要导出格式怎么选择？', sender: '同事', account: PEER, at: T0 - 9000 },
    { key: 'm2', text: '安装目录怎么选择？', sender: '旧号', account: EXTRA, mine: false, at: T0 - 5000 },
    { key: 'm3', text: '能发 PDF 吗？', sender: '另一同事', account: 'p00600006', at: T0 - 3000 }];
  world.messages = [];
  f.merge('group', rows); // 缓存是加额外账号之前读的，仍是 mine:false，且没经过 tick 重标
  const keys = f.status().items.find(i => i.id === 'item').targetCandidates.map(c => c.key);
  assert.ok(!keys.includes('m2'), '缓存旧标记的本人消息不该进候选');
  await assert.rejects(f.reassignTarget(av.id, 'item', { action: 'retarget', targetMsgKey: 'm2', redraft: false }), /本群/);
});
