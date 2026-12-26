'use strict';
// 分身免确认自动回复（2026-12-04，可选，默认关）：默认不变、风险确认未勾不生效、开启后走自动发送路径、关闭后恢复确认。
// 测试夹具与 unit-avatar-fleet.test.js 相同（假助理、假会话、假 WeLink）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const F = require('../core/avatar/fleet-rules');
const { FleetService, findMessageId } = require('../core/avatar/fleet');
const { backendOptions } = require('../core/avatar/agent-session');
const welink = require('../core/company-assistant/welink');
const D = require('../core/company-assistant/data');

const ME = 'm00000001', T0 = Date.UTC(2026, 10, 18, 6, 0, 0);
let seq = 0;
const msg = (conv, account, text, at, extra = {}) => ({ key: String(++seq), conv, account, sender: account === ME ? '我' : account, mine: account === ME, text, at, contentType: 'TEXT_MSG', ...extra });
const G = { id: 'g1', name: '用户群', group: true }, H = { id: 'g2', name: '项目群', group: true }, P = { id: 'zhang', name: '张三', group: false }, BOSS = { id: 'boss', name: '周部长', group: false };

function harness({ reply } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-test-'));
  const world = { now: T0, messages: {}, sent: [], reads: [], prompts: [], created: [], closed: [], sessions: new Map(), tasks: [], cards: [] };
  const assistant = {
    snapshot: () => ({ at: world.now, login: { ok: true, uid: ME }, conversations: [G, H, P, BOSS], messages: world.messages }),
    settings: () => ({ myName: '测试员' }),
    auth: { status: () => ({ state: 'online', login: { ok: true } }) },
    archive: { owner: () => ME, read: () => [], loadIndex: () => ({ names: {} }) },
    welink: async (args, opts = {}) => {
      welink.checkArgs(args, opts);
      if (args[1] === 'query-history-message') {
        world.reads.push(args);
        if (world.limitOnce?.has(args[3])) { world.limitOnce.delete(args[3]); throw Object.assign(new Error('WeLink 限流，请稍后重试'), { code: 'WELINK_RATE_LIMITED' }); }
        if (world.failing?.has(args[3])) return { code: 1, stdout: '', stderr: 'no permission' };
        if (world.historyRaw?.[args[3]]) return { code: 0, stdout: world.historyRaw[args[3]], stderr: '' }; // 原样回执（msgId 是不带引号的长整数）
        return { code: 0, stdout: JSON.stringify({ chatInfo: (world.history || {})[args[3]] || [] }), stderr: '' };
      }
      if (args[1] === 'query-recent-conversation') { world.lists = (world.lists || 0) + 1; return { code: 0, stdout: JSON.stringify({ conversation_info: world.recent || [] }), stderr: '' }; }
      if (args[0] === 'search') return { code: 0, stdout: '{}', stderr: '' };
      if (world.hold) await world.hold;
      await opts.beforeRun?.(); world.sent.push({ args, opts }); return { code: 0, stdout: world.sendReceipt || JSON.stringify({ code: 0, data: { msgId: '9001' } }), stderr: '' };
    },
  };
  const service = new FleetService({ dataDir: dir, getAssistant: () => assistant, noTimer: true, now: () => world.now, pollMs: 1,
    listBackends: () => ({ rows: [{ id: 'auto', usable: true, models: [] }, { id: 'p1', pool: true, usable: true, models: ['GLM-5.2-WX'], activeSessions: 0 }] }),
    createSession: async (kind, opts) => { world.created.push({ kind, opts }); world.sessions.set(opts.id, { id: opts.id, status: 'idle', cwd: opts.cwd }); return { id: opts.id }; },
    getSession: id => world.sessions.get(id), closeSession: async id => { world.closed.push(id); world.sessions.delete(id); },
    sendPrompt: async (id, text) => {
      world.prompts.push(text);
      const cwd = world.sessions.get(id).cwd, file = /处理 (task-\d+\.json)/.exec(text)[1], task = JSON.parse(fs.readFileSync(path.join(cwd, file), 'utf8')), marker = /\[分身回执:[^\]]+\]/.exec(text)[0];
      world.tasks.push(task);
      const rows = reply ? reply(task) : task.items.map(i => ({ id: i.id, action: 'draft', reply: '先更新到最新版再试。', confidence: 80, basis: '手册', why: '有依据' }));
      world.final = { text: JSON.stringify(rows) + '\n' + marker }; return { ok: true };
    },
    lastFinal: () => world.final });
  // 等后台那一轮（创建分身时顺手触发的 tick）和起草都结束，测试里的 tick 才不会因「上一轮还在跑」被跳过。
  const settle = async () => { for (let i = 0; i < 200 && (service.running.size || service.ticking); i += 1) await new Promise(r => setTimeout(r, 2)); };
  const tick = async () => { await settle(); await service.tick(); await settle(); };
  const add = async input => { const r = await service.create({ expectedOwner: service.owner(), ...input }); await settle(); return r.avatars.find(a => a.id === r.createdId); };
  return { service, world, tick, add, settle, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const group = (extra = {}) => ({ tpl: 'qa', targets: [{ id: G.id, name: G.name, type: 'group' }], ...extra });

const dm = (extra = {}) => ({ tpl: 'blank', targets: [{ id: P.id, name: P.name, type: 'user' }, { id: G.id, name: G.name, type: 'group' }], ...extra });
const ask = (world, conv, text) => { world.now += 60000; world.messages[conv] = [...(world.messages[conv] || []), msg(conv, conv === 'g1' ? 'zhang' : conv, text, world.now)]; };

test('自动回复默认关：新建和老分身都没有 autoSend，起草后不发任何消息', async () => {
  const h = harness(); const { service, world } = h;
  try {
    const av = await h.add(dm());
    assert.equal(av.autoSend.on, false); assert.equal(av.autoSend.scope, 'dm');
    ask(world, 'zhang', '手册在哪下载？');
    await h.tick();
    assert.equal(service.status().items[0].state, 'ready');
    assert.equal(world.sent.length, 0, '默认仍要人工确认');
    // 通用的 update 接口传 autoSend 也不生效（只认带风险确认的专用开关）
    await service.update(av.id, { autoSend: { on: true, ackAt: 1 } });
    assert.equal(service.status().avatars[0].autoSend.on, false);
  } finally { h.cleanup(); }
});

test('风险确认没勾：打开被拒，开关保持关闭', async () => {
  const h = harness(); const { service } = h;
  try {
    const av = await h.add(dm());
    assert.throws(() => service.setAutoSend(av.id, { on: true }), /勾选「我已了解」/);
    assert.throws(() => service.setAutoSend(av.id, { on: true, ack: false }), /勾选/);
    assert.equal(service.status().avatars[0].autoSend.on, false);
    assert.throws(() => service.setAutoSend(av.id, { scope: 'everything' }), /范围/);
  } finally { h.cleanup(); }
});

test('开启后（只私聊）：私聊草稿直接发出、带 🤖 前缀、记本机记录；群消息仍等确认', async () => {
  const h = harness(); const { service, world } = h;
  try {
    const av = await h.add(dm());
    const st = service.setAutoSend(av.id, { on: true, ack: true });
    assert.equal(st.avatars[0].autoSend.on, true); assert.ok(st.avatars[0].autoSend.ackAt > 0);
    ask(world, 'zhang', '手册在哪下载？');
    ask(world, 'g1', '群里问一下：手册在哪？');
    await h.tick();
    assert.equal(world.sent.length, 1, '只自动发私聊那条');
    assert.deepEqual(world.sent[0].args.slice(0, 4), ['im', 'send-to-user', '--receiver', 'zhang']);
    assert.equal(world.sent[0].opts.sendUser, 'zhang', '收信方仍来自事项记录');
    assert.ok(world.sent[0].args[5].startsWith('🤖【测试员的数字分身】先更新到最新版再试。'));
    const s = service.status(), a = s.avatars[0];
    assert.equal(a.stats.auto, 1);
    assert.equal(a.autoLog.length, 1); assert.equal(a.autoLog[0].incoming, '手册在哪下载？'); assert.match(a.autoLog[0].text, /先更新到最新版/);
    assert.ok(a.log.some(r => r.act === 'auto-sent'), '运行记录里能看到自动发送');
    const left = s.items.filter(i => i.avatarId === av.id);
    assert.equal(left.length, 1); assert.equal(left[0].conv, 'g1');
    assert.match(left[0].autoHeld, /只对私聊/);
  } finally { h.cleanup(); }
});

test('范围选「只这些会话」：名单里的群自动发，空名单一条都不发', async () => {
  const h = harness(); const { service, world } = h;
  try {
    const av = await h.add(dm());
    service.setAutoSend(av.id, { on: true, ack: true, scope: 'convs' });
    ask(world, 'zhang', '手册在哪下载？');
    await h.tick();
    assert.equal(world.sent.length, 0, '名单为空不自动发');
    service.setAutoSend(av.id, { convs: [{ id: 'g1', name: '用户群', type: 'group' }] });
    ask(world, 'g1', '群里问一下：手册在哪？');
    await h.tick();
    assert.equal(world.sent.length, 1);
    assert.deepEqual(world.sent[0].args.slice(0, 4), ['im', 'send-to-group', '--group-id', 'g1']);
  } finally { h.cleanup(); }
});

test('开着自动回复，也始终留给本人：应承话、敏感内容、把握不足、对方是分身', () => {
  const av = { autoSend: { on: true, ackAt: 1, scope: 'all' } };
  const base = { state: 'ready', draft: '先更新到最新版再试。', text: '怎么办？', confidence: 80, flags: [], group: false, conv: 'zhang' };
  assert.equal(F.autoSendBlock(av, base), '');
  assert.match(F.autoSendBlock(av, { ...base, flags: ['leader'] }), /上级/);
  assert.match(F.autoSendBlock(av, { ...base, draft: '没问题，我今天给你' }), /应承/);
  assert.match(F.autoSendBlock(av, { ...base, confidence: 40 }), /把握不足/);
  assert.match(F.autoSendBlock(av, { ...base, sensitive: true }), /敏感/);
  assert.match(F.autoSendBlock(av, { ...base, auto: true }), /自动回复或另一个分身/);
  assert.match(F.autoSendBlock(av, base, { sentToday: F.AUTO_DAILY }), /上限/);
  assert.match(F.autoSendBlock({ autoSend: { on: true, scope: 'all' } }, base), /没开/, '没有风险确认时间就不算开');
});

test('关闭后恢复人工确认；排队中途关掉的那条不发出', async () => {
  const h = harness(); const { service, world } = h;
  try {
    const av = await h.add(dm());
    service.setAutoSend(av.id, { on: true, ack: true });
    const off = service.setAutoSend(av.id, { on: false });
    assert.equal(off.avatars[0].autoSend.on, false); assert.equal(off.avatars[0].autoSend.ackAt, 0);
    ask(world, 'zhang', '手册在哪下载？');
    await h.tick();
    assert.equal(world.sent.length, 0, '关掉后回到等确认');
    assert.equal(service.status().items[0].state, 'ready');
    // 再打开：发送排队时本人点了关闭，轮到执行时不发出，留在待确认并写明原因
    service.setAutoSend(av.id, { on: true, ack: true, scope: 'all' }); // 换一个会话：旧会话里开启前就在等的消息按规矩不自动发
    let release; world.hold = new Promise(r => { release = r; });
    ask(world, 'g1', '群里问一下：版本号是多少？');
    const run = h.tick();
    for (let i = 0; i < 200 && !service.sending.size; i += 1) await new Promise(r => setTimeout(r, 2));
    service.setAutoSend(av.id, { on: false });
    release(); world.hold = null; await run;
    assert.equal(world.sent.filter(s => s.args[1] === 'send-to-group').length, 0);
    const item = service.status().items.find(i => i.conv === 'g1');
    assert.equal(item.state, 'ready'); assert.match(item.autoHeld, /自动回复已关闭/);
  } finally { h.cleanup(); }
});

test('审查 r1 P2：发送排队期间把范围改小（全部 → 只私聊），已排队的群消息不发', async () => {
  const h = harness(); const { service, world } = h;
  try {
    const av = await h.add(dm());
    service.setAutoSend(av.id, { on: true, ack: true, scope: 'all' });
    let release; world.hold = new Promise(r => { release = r; });
    ask(world, 'g1', '群里问一下：手册在哪？');
    const run = h.tick();
    for (let i = 0; i < 200 && !service.sending.size; i += 1) await new Promise(r => setTimeout(r, 2));
    service.setAutoSend(av.id, { scope: 'dm' });
    release(); world.hold = null; await run;
    assert.equal(world.sent.filter(s => s.args[1] === 'send-to-group').length, 0);
    const item = service.status().items.find(i => i.conv === 'g1');
    assert.equal(item.state, 'ready'); assert.match(item.autoHeld, /只对私聊/);
  } finally { h.cleanup(); }
});

test('审查 r1 P2：对方在发送排队期间被设为上级，自动回复不发、留给本人', async () => {
  const h = harness(); const { service, world } = h;
  try {
    const av = await h.add(dm());
    service.setAutoSend(av.id, { on: true, ack: true });
    let release; world.hold = new Promise(r => { release = r; });
    ask(world, 'zhang', '手册在哪下载？');
    const run = h.tick();
    for (let i = 0; i < 200 && !service.sending.size; i += 1) await new Promise(r => setTimeout(r, 2));
    service.legacy.setEntry({ kind: 'person', id: 'zhang', name: '张三', rel: 'leader' });
    release(); world.hold = null; await run;
    assert.equal(world.sent.filter(s => s.args[1] === 'send-to-user').length, 0);
    assert.match(service.status().items.find(i => i.conv === 'zhang').autoHeld, /上级/);
  } finally { h.cleanup(); }
});

test('审查 r1 P2：分诊时还不是上级、起草后才设成上级，自动回复按最新名单留给本人', () => {
  const av = { autoSend: { on: true, ackAt: 1, scope: 'all' } };
  const item = { state: 'ready', draft: '先更新到最新版再试。', text: '怎么办？', confidence: 80, flags: [], group: false, conv: 'zhang' };
  assert.equal(F.autoSendBlock(av, item), '');
  assert.match(F.autoSendBlock(av, item, { flags: ['leader'] }), /上级/);
});

test('审查 r2 P0-1：本人点「让分身重写」的事项写好后回到人工确认，不自动发', async () => {
  const h = harness(); const { service, world } = h;
  try {
    const av = await h.add(dm());
    ask(world, 'zhang', '手册在哪下载？');
    await h.tick();
    const item = service.status().items.find(i => i.conv === 'zhang');
    service.setAutoSend(av.id, { on: true, ack: true });
    await service.redraft(av.id, item.id); await h.settle();
    assert.equal(world.sent.length, 0, '点名重写的不自动发');
    assert.equal(service.status().items.find(i => i.conv === 'zhang').state, 'ready');
  } finally { h.cleanup(); }
});

test('审查 r2 P0-2：开启前就在等的消息、可能已有人回过的，不自动发；发送前复核也算每日上限', () => {
  const av = { autoSend: { on: true, ackAt: 1, scope: 'all', since: 1000 } };
  const base = { state: 'ready', draft: '先更新到最新版再试。', text: '怎么办？', confidence: 80, flags: [], group: false, conv: 'zhang', since: 2000, at: 2000 };
  assert.equal(F.autoSendBlock(av, base), '');
  assert.match(F.autoSendBlock(av, { ...base, since: 500, at: 2000 }), /开启前/);
  assert.match(F.autoSendBlock(av, { ...base, maybeAnswered: { by: '李四' } }), /有人回过/);
  assert.match(F.autoSendBlock(av, { ...base, asked: true }), /等你确认/);
  assert.match(F.autoSendBlock(av, { ...base, externalTwin: true }), /等你确认/);
  assert.match(F.autoSendBlock(av, base, { sentToday: F.AUTO_DAILY }), /上限/);
});

test('审查 r2 P0-2：开关打开前到的消息，打开后不会被自动发出', async () => {
  const h = harness(); const { service, world } = h;
  try {
    const av = await h.add(dm());
    ask(world, 'zhang', '手册在哪下载？');
    world.now += 60000;
    service.setAutoSend(av.id, { on: true, ack: true });
    await h.tick();
    assert.equal(world.sent.length, 0);
    assert.match(service.status().items.find(i => i.conv === 'zhang').autoHeld, /开启前/);
  } finally { h.cleanup(); }
});

test('审查 r2 P1-3：自动发出的消息可以撤回，运行记录和自动发出记录都标已撤回', async () => {
  const h = harness(); const { service, world } = h;
  try {
    const av = await h.add(dm());
    service.setAutoSend(av.id, { on: true, ack: true });
    ask(world, 'zhang', '手册在哪下载？');
    await h.tick();
    let a = service.status().avatars[0];
    assert.equal(a.autoLog[0].canRecall, true);
    assert.equal(a.log.find(r => r.act === 'auto-sent').canRecall, true);
    await service.recall(av.id, a.autoLog[0].itemId);
    assert.deepEqual(world.sent.pop().args.slice(0, 3), ['im', 'recall-message', '--user-account']);
    a = service.status().avatars[0];
    assert.equal(a.autoLog[0].recalled, true); assert.equal(a.autoLog[0].canRecall, false);
    const row = a.log.find(r => r.act === 'auto-sent');
    assert.equal(row.canRecall, false); assert.equal(row.result, '已撤回');
  } finally { h.cleanup(); }
});
