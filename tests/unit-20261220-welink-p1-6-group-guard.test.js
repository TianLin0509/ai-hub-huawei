'use strict';
// WeLink P1-6（2026-12-20）：自动发群前现拉最新消息、本人 3 分钟内发言转提醒、同群 >=60 秒冷却（不改直发门槛）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = process.env.P1_6_TEST_ROOT || path.join(__dirname, '..');
const F = require(path.join(ROOT, 'core/avatar/fleet-rules'));
const { FleetService } = require(path.join(ROOT, 'core/avatar/fleet'));
const welink = require(path.join(ROOT, 'core/company-assistant/welink'));

const ME = 'm00000001';
const T0 = Date.UTC(2026, 11, 15, 12, 20, 0);
let seq = 1000;
const msg = (conv, account, text, at, extra = {}) => ({
  key: String(++seq),
  conv,
  account,
  sender: account === ME ? '我' : account,
  mine: account === ME,
  text,
  at,
  contentType: 'TEXT_MSG',
  ...extra,
});
const rawMsg = (groupId, account, text, at, extra = {}) => ({
  msgId: String(++seq),
  groupId,
  sender: account,
  senderName: account === ME ? '测试员' : account,
  contentType: 'TEXT_MSG',
  content: text,
  serverSendTime: at,
  ...extra,
});

const G1 = { id: 'g1', name: '用户群1', group: true };
const G2 = { id: 'g2', name: '用户群2', group: true };
const P1 = { id: 'zhang', name: '张三', group: false };

function harness({ dataDir = null, reply = null } = {}) {
  const ownDir = !dataDir;
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p16-'));
  const world = {
    now: T0,
    messages: {},
    history: {},
    sent: [],
    reads: [],
    sessions: new Map(),
    failNextHistory: false,
    onReadHistory: null,
  };
  const assistant = {
    snapshot: () => ({ at: world.now, login: { ok: true, uid: ME }, conversations: [G1, G2, P1], messages: world.messages }),
    settings: () => ({ myName: '测试员' }),
    auth: { status: () => ({ state: 'online', login: { ok: true } }) },
    archive: { owner: () => ME, read: () => [], loadIndex: () => ({ names: {} }) },
    welink: async (args, opts = {}) => {
      welink.checkArgs(args, opts);
      if (args[1] === 'query-history-message') {
        const convId = args[3];
        world.reads.push({ args: [...args], opts: { ...opts }, convId, at: world.now });
        world.onReadHistory?.(convId, args, opts);
        if (world.failNextHistory) {
          world.failNextHistory = false;
          throw Object.assign(new Error('WeLink 限流，请稍后重试'), { code: 'WELINK_RATE_LIMITED' });
        }
        const rows = world.history[convId] || [];
        return { code: 0, stdout: JSON.stringify({ chatInfo: rows }), stderr: '' };
      }
      if (args[1] === 'query-recent-conversation') {
        return { code: 0, stdout: JSON.stringify({ conversation_info: [] }), stderr: '' };
      }
      if (args[0] === 'search') return { code: 0, stdout: '{}', stderr: '' };
      if (args[1] !== 'send-to-group' && args[1] !== 'send-to-user') {
        return { code: 0, stdout: '{}', stderr: '' };
      }
      await opts.beforeRun?.();
      world.sent.push({ args: [...args], opts: { ...opts }, at: world.now });
      return { code: 0, stdout: JSON.stringify({ code: 0, data: { msgId: String(++seq) } }), stderr: '' };
    },
  };
  const service = new FleetService({
    dataDir: dir,
    getAssistant: () => assistant,
    noTimer: true,
    now: () => world.now,
    pollMs: 1,
    listBackends: () => ({ rows: [{ id: 'auto', usable: true, models: [] }] }),
    createSession: async (kind, opts) => {
      world.sessions.set(opts.id, { id: opts.id, status: 'idle', cwd: opts.cwd });
      return { id: opts.id };
    },
    getSession: id => world.sessions.get(id),
    closeSession: async id => { world.sessions.delete(id); },
    sendPrompt: async (id, text) => {
      const cwd = world.sessions.get(id).cwd;
      const file = /处理 (task-\d+\.json)/.exec(text)[1];
      const task = JSON.parse(fs.readFileSync(path.join(cwd, file), 'utf8'));
      const marker = /\[分身回执:[^\]]+\]/.exec(text)[0];
      const rows = reply
        ? reply(task, world)
        : task.items.map(i => ({ id: i.id, action: 'draft', reply: '请先更新到最新版再试。', confidence: 80, basis: '手册', why: '有依据' }));
      world.final = { text: JSON.stringify(rows) + '\n' + marker };
      return { ok: true };
    },
    lastFinal: () => world.final,
  });
  const settle = async () => {
    for (let i = 0; i < 200 && (service.running.size || service.ticking); i += 1) {
      await new Promise(r => setTimeout(r, 2));
    }
  };
  const tick = async () => { await settle(); await service.tick(); await settle(); };
  const add = async input => { const r = await service.create({ expectedOwner: ME, ...input }); await settle(); return r.avatars.find(a => a.id === r.createdId); };
  return {
    dir,
    service,
    world,
    tick,
    add,
    settle,
    cleanup: () => { if (ownDir) fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test('直发门槛保持不变（AUTO_MIN_CONFIDENCE 仍为 60），新增同群 60 秒冷却与本人 3 分钟内发言纯函数', () => {
  assert.equal(F.AUTO_MIN_CONFIDENCE, 60, 'P0-4 已定不改门槛');
  assert.equal(F.AUTO_GROUP_COOLDOWN_MS, 60000);
  assert.equal(F.RECENT_SELF_GROUP_MS, 180000);

  const av = { autoSend: { on: true, ackAt: 1, scope: 'all' } };
  const gItem = { state: 'ready', draft: '请更新到最新版。', text: '怎么升级？', confidence: 60, flags: [], group: true, conv: 'g1' };
  assert.equal(F.autoSendBlock(av, gItem, { lastGroupAutoSentAt: T0, now: T0 + 60000 }), '', '满 60 秒可发');
  assert.match(F.autoSendBlock(av, gItem, { lastGroupAutoSentAt: T0, now: T0 + 59000 }), /60 秒内刚自动回复过/);
  assert.equal(F.autoSendBlock(av, { ...gItem, group: false }, { lastGroupAutoSentAt: T0, now: T0 + 5000 }), '', '私聊不受同群冷却影响');

  // recentSelfInGroup：本人 3 分钟内真实发言命中，超过 3 分钟不命中，分身自己 🤖 前缀输出不误判为本人发言
  const selfFresh = msg('g1', ME, '这个问题新版本已修复', T0 + 10000);
  const selfOld = msg('g1', ME, '很久前说过', T0 - 200000);
  const botOwn = msg('g1', ME, '🤖【我的数字分身】先更新试试', T0 + 11000);
  assert.ok(F.recentSelfInGroup([selfFresh], gItem, { now: T0 + 12000 }), '2 秒前本人发言应命中');
  assert.equal(F.recentSelfInGroup([selfOld], gItem, { now: T0 + 12000 }), null, '超过 3 分钟不命中');
  assert.equal(F.recentSelfInGroup([botOwn], gItem, { now: T0 + 12000 }), null, '分身自身 🤖 输出不算本人发言');
});

test('发前现拉最新群消息 + 本人 3 分钟内已答（无引用）→ 立即拦下并转为提醒，不再撞车补发', async () => {
  const h = harness({
    reply: (task, world) => {
      // 模拟起草耗时期间（2 秒前）本人在 WeLink 群里直接回复了，但尚未进入旧缓存
      world.now += 15000;
      world.history.g1 = [rawMsg('g1', ME, '这个已经修好了，升级到最新版就行', world.now - 2000)];
      return task.items.map(i => ({ id: i.id, action: 'draft', reply: '待确认，请先重试。', confidence: 80, basis: '手册', why: '有依据' }));
    },
  });
  const { service, world } = h;
  try {
    const av = await h.add({ tpl: 'qa', targets: [{ id: 'g1', name: '用户群1', type: 'group' }] });
    service.setAutoSend(av.id, { on: true, ack: true, scope: 'all' });
    world.now += 60000;
    world.messages.g1 = [msg('g1', 'zhang', '请问更新失败报 ENOENT 怎么办？', world.now)];

    const readsBefore = world.reads.length;
    await h.tick();

    assert.equal(world.sent.length, 0, '本人刚回复后分身绝不能再发群撞车');
    assert.ok(world.reads.some((r, idx) => idx >= readsBefore && r.convId === 'g1' && r.opts.priority === 'user'), '自动发群前必须触发 user 优先级现拉');
    const item = service.status().items.find(i => i.conv === 'g1');
    assert.ok(item, '该条应留在待确认列表作为提醒');
    assert.equal(item.state, 'remind', '应降级为提醒状态');
    assert.equal(item.draft, '', '转提醒后清空待发草稿');
    assert.match(item.why, /3 分钟内已在该群发言/);
    assert.equal(item.maybeAnswered?.by, 'me');
  } finally {
    h.cleanup();
  }
});

test('发前现拉遇限流/失败 → 绝不盲发，留待本人确认并保留原草稿', async () => {
  const h = harness({
    reply: (task, world) => {
      world.failNextHistory = true;
      return task.items.map(i => ({ id: i.id, action: 'draft', reply: '先更新再试。', confidence: 85, basis: '手册', why: '有依据' }));
    },
  });
  const { service, world } = h;
  try {
    const av = await h.add({ tpl: 'qa', targets: [{ id: 'g1', name: '用户群1', type: 'group' }] });
    service.setAutoSend(av.id, { on: true, ack: true, scope: 'all' });
    world.now += 60000;
    world.messages.g1 = [msg('g1', 'zhang', '请问安装闪退怎么排查？', world.now)];
    await h.tick();

    assert.equal(world.sent.length, 0, '现拉失败时不得盲发');
    const item = service.status().items.find(i => i.conv === 'g1');
    assert.equal(item.state, 'ready', '保留草稿等本人确认');
    assert.ok(item.draft.includes('先更新再试'));
    assert.match(item.autoHeld, /发前核对最新群消息未成功/);
  } finally {
    h.cleanup();
  }
});

test('同群 >=60 秒冷却：同批两问只发第 1 条，第 2 条留待确认；不同群不受影响；满 60 秒且跨重启后仍精准生效', async () => {
  const h = harness();
  const { service, world } = h;
  try {
    const av = await h.add({
      tpl: 'qa',
      targets: [
        { id: 'g1', name: '用户群1', type: 'group' },
        { id: 'g2', name: '用户群2', type: 'group' },
      ],
    });
    service.setAutoSend(av.id, { on: true, ack: true, scope: 'all' });
    world.now += 60000;
    // 同批 g1 两人分别提问（2 条独立候选），g2 一人提问（1 条）
    world.messages.g1 = [
      msg('g1', 'zhang', '请问怎么切换模型版本？', world.now),
      msg('g1', 'lisi', '请问怎么重置默认工作目录？', world.now + 5000),
    ];
    world.messages.g2 = [msg('g2', 'wang', '请问怎么打开考勤统计？', world.now + 6000)];
    await h.tick();

    const g1Sent = world.sent.filter(s => s.args[3] === 'g1');
    const g2Sent = world.sent.filter(s => s.args[3] === 'g2');
    assert.equal(g1Sent.length, 1, '同群 60 秒内只允许自动发 1 条，杜绝连发刷屏');
    assert.equal(g2Sent.length, 1, '不同群 g2 不受 g1 冷却影响');
    const held = service.status().items.find(i => i.conv === 'g1' && i.state === 'ready');
    assert.ok(held, 'g1 第 2 条应留在待确认');
    assert.match(held.autoHeld, /60 秒内刚自动回复过/);

    // 模拟重启（新建同 dataDir 的 FleetService）：30 秒时仍应受持久化 autoLog 冷却约束，满 60 秒后放行
    const h2 = harness({ dataDir: h.dir });
    h2.world.now = world.now + 30000;
    h2.world.messages.g1 = [
      ...world.messages.g1,
      msg('g1', 'zhao', '请问哪里看更新日志？', h2.world.now),
    ];
    await h2.tick();
    assert.equal(h2.world.sent.length, 0, '重启后不足 60 秒同群冷却仍应生效');
    const held2 = h2.service.status().items.find(i => i.conv === 'g1' && i.who === 'zhao');
    assert.match(held2.autoHeld, /60 秒内刚自动回复过/);

    // 推进到距上次发送满 65 秒：新问题恢复正常自动发送
    h2.world.now = world.now + 65000;
    h2.world.messages.g1 = [
      ...h2.world.messages.g1,
      msg('g1', 'qian', '请问怎么安装插件组件？', h2.world.now),
    ];
    await h2.tick();
    assert.equal(h2.world.sent.filter(s => s.args[3] === 'g1').length, 1, '冷却满 60 秒后应恢复自动发群');
  } finally {
    h.cleanup();
  }
});

test('发前现拉命中精确引用回复结案 answered；超过 3 分钟的旧本人发言不误拦；跨分身共享同群 60 秒冷却', async () => {
  // 场景 A：本人 5 分钟前说过话（已过 3 分钟窗口），新提问正常自动发群
  const h1 = harness();
  try {
    const av = await h1.add({ tpl: 'qa', targets: [{ id: 'g1', name: '用户群1', type: 'group' }] });
    h1.service.setAutoSend(av.id, { on: true, ack: true, scope: 'all' });
    h1.world.now += 60000;
    const oldSelfAt = h1.world.now - 5 * 60 * 1000;
    h1.world.messages.g1 = [
      msg('g1', ME, '早些时候的同步', oldSelfAt),
      msg('g1', 'zhang', '请问怎么导出聊天记录？', h1.world.now),
    ];
    await h1.tick();
    assert.equal(h1.world.sent.filter(s => s.args[3] === 'g1').length, 1, '超过 3 分钟前的旧发言不应误拦');
  } finally {
    h1.cleanup();
  }

  // 场景 B：起草期间本人在群里用真实 CARD_MSG 精确引用回复原消息 → 发前现拉结案为 answered（不报 auto-failed、不重发）
  const h2 = harness({
    reply: (task, world) => {
      const origKey = world.messages.g1[0].key;
      world.now += 10000;
      const card = JSON.stringify({
        cardContext: {
          preMsg: { messageID: origKey },
          replyMsg: { content: '日志在数据目录的 logs 下' },
        },
      });
      world.history.g1 = [rawMsg('g1', ME, card, world.now - 1000, { contentType: 'CARD_MSG' })];
      return task.items.map(i => ({ id: i.id, action: 'draft', reply: '可以按手册操作。', confidence: 85, basis: '手册', why: '有依据' }));
    },
  });
  try {
    const av = await h2.add({ tpl: 'qa', targets: [{ id: 'g1', name: '用户群1', type: 'group' }] });
    h2.service.setAutoSend(av.id, { on: true, ack: true, scope: 'all' });
    h2.world.now += 60000;
    h2.world.messages.g1 = [msg('g1', 'zhang', '请问日志目录在哪里找？', h2.world.now)];
    await h2.tick();
    assert.equal(h2.world.sent.length, 0);
    const st = h2.service.state(ME, av.id);
    const cur = Object.values(st.items).find(i => i.conv === 'g1');
    assert.equal(cur.state, 'answered');
    assert.ok(!st.log.some(r => r.act === 'auto-failed'), '不应误记 auto-failed');
  } finally {
    h2.cleanup();
  }

  // 场景 C：跨分身同群冷却：分身 A 在 g1 自动发完 20 秒后，分身 B 同群也受 60 秒冷却约束
  const h3 = harness();
  try {
    const avA = await h3.add({ tpl: 'qa', targets: [{ id: 'g1', name: '用户群1', type: 'group' }], only: [{ id: 'zhang', name: '张三', type: 'user' }] });
    const avB = await h3.add({ tpl: 'qa', targets: [{ id: 'g1', name: '用户群1', type: 'group' }], only: [{ id: 'lisi', name: '李四', type: 'user' }] });
    h3.service.setAutoSend(avA.id, { on: true, ack: true, scope: 'all' });
    h3.service.setAutoSend(avB.id, { on: true, ack: true, scope: 'all' });
    h3.world.now += 60000;
    h3.world.messages.g1 = [msg('g1', 'zhang', '请问怎么开启托盘最小化？', h3.world.now)];
    await h3.tick();
    assert.equal(h3.world.sent.filter(s => s.args[3] === 'g1').length, 1);

    h3.world.now += 20000;
    h3.world.messages.g1 = [...h3.world.messages.g1, msg('g1', 'lisi', '请问怎么看剩余额度？', h3.world.now)];
    await h3.tick();
    assert.equal(h3.world.sent.filter(s => s.args[3] === 'g1').length, 1, '跨分身同群 20 秒内也应被冷却拦住');
    const heldB = h3.service.status().items.find(i => i.avatarId === avB.id && i.conv === 'g1');
    assert.match(heldB.autoHeld, /60 秒内刚自动回复过/);
  } finally {
    h3.cleanup();
  }
});

test('Codex R1 修复回归：满页翻页追到第 51 条本人回复；超 4 页未追平拒绝盲发；排队/限流重核零死锁；maybeAnswered 不抢先绕过转提醒', async () => {
  // 1) 活跃群新增 51 条消息（第 51 条为本人回复）→ 增量翻第 2 页命中并转提醒，绝不漏掉
  const h1 = harness({
    reply: (task, world) => {
      world.now += 20000;
      const baseId = Number(world.messages.g1[0].key);
      const page1 = Array.from({ length: 50 }, (_, idx) =>
        rawMsg('g1', 'colleague' + idx, '群里讨论 ' + idx, world.now - 15000 + idx * 100, { msgId: String(baseId + 1 + idx) }));
      const page2 = [rawMsg('g1', ME, '我刚处理完了，重启即可', world.now - 1000, { msgId: String(baseId + 51) })];
      world.pagedHistory = [page1, page2];
      world.onReadHistory = (convId, args) => {
        if (convId === 'g1' && args.includes('--message-id')) {
          world.history.g1 = world.pagedHistory.shift() || [];
        }
      };
      return task.items.map(i => ({ id: i.id, action: 'draft', reply: '请先重启试试。', confidence: 85, basis: '手册', why: '有依据' }));
    },
  });
  try {
    const av = await h1.add({ tpl: 'qa', targets: [{ id: 'g1', name: '用户群1', type: 'group' }] });
    h1.service.setAutoSend(av.id, { on: true, ack: true, scope: 'all' });
    h1.world.now += 60000;
    h1.world.messages.g1 = [msg('g1', 'zhang', '请问更新后卡死怎么办？', h1.world.now)];
    await h1.tick();
    assert.equal(h1.world.sent.length, 0, '第 51 条本人回复必须被翻页抓到并拦截');
    const item = h1.service.status().items.find(i => i.conv === 'g1');
    assert.equal(item.state, 'remind');
    assert.equal(item.draft, '');
  } finally {
    h1.cleanup();
  }

  // 2) 连续 4 页每页满 50 条仍未追到末尾 → 拒绝盲发，留在待确认保留原草稿
  const h2 = harness({
    reply: (task, world) => {
      world.now += 20000;
      let nextId = Number(world.messages.g1[0].key) + 1;
      world.onReadHistory = (convId, args) => {
        if (convId === 'g1' && args.includes('--message-id')) {
          world.history.g1 = Array.from({ length: 50 }, (_, idx) =>
            rawMsg('g1', 'colleague' + idx, '刷屏消息 ' + (nextId + idx), world.now - 5000 + idx, { msgId: String(nextId + idx) }));
          nextId += 50;
        }
      };
      return task.items.map(i => ({ id: i.id, action: 'draft', reply: '可以按文档排查。', confidence: 85, basis: '手册', why: '有依据' }));
    },
  });
  try {
    const av = await h2.add({ tpl: 'qa', targets: [{ id: 'g1', name: '用户群1', type: 'group' }] });
    h2.service.setAutoSend(av.id, { on: true, ack: true, scope: 'all' });
    h2.world.now += 60000;
    h2.world.messages.g1 = [msg('g1', 'zhang', '请问组件装不上怎么处理？', h2.world.now)];
    await h2.tick();
    assert.equal(h2.world.sent.length, 0, '翻满 4 页未追到最新时不得盲发');
    const item = h2.service.status().items.find(i => i.conv === 'g1');
    assert.equal(item.state, 'ready');
    assert.match(item.autoHeld, /未追到最新消息/);
  } finally {
    h2.cleanup();
  }

  // 3) 发送排队超过 10 秒（如限流冷却等待）：beforeRun 同步退锁 → 外层重拉最新群消息抓到等待期间的本人回复 → 转提醒不撞车
  const h3 = harness();
  try {
    const av = await h3.add({ tpl: 'qa', targets: [{ id: 'g1', name: '用户群1', type: 'group' }] });
    h3.service.setAutoSend(av.id, { on: true, ack: true, scope: 'all' });
    h3.world.now += 60000;
    h3.world.messages.g1 = [msg('g1', 'zhang', '请问怎么切模型账号？', h3.world.now)];
    let firstSend = true;
    const origWelink = h3.service.assistant().welink;
    h3.service.assistant().welink = async (args, opts = {}) => {
      if (args[1] === 'send-to-group' && firstSend) {
        firstSend = false;
        // 模拟 welink-gate 排队等待 15 秒，且期间本人在 WeLink 群里回复了
        h3.world.now += 15000;
        h3.world.history.g1 = [rawMsg('g1', ME, '我在 Token 页刚帮他处理了', h3.world.now - 1000)];
      }
      return origWelink(args, opts);
    };
    await h3.tick();
    assert.equal(h3.world.sent.length, 0, '排队 15 秒期间本人回复后，重核必须拦下并转提醒');
    const item = h3.service.status().items.find(i => i.conv === 'g1');
    assert.equal(item.state, 'remind');
    assert.equal(item.draft, '');
  } finally {
    h3.cleanup();
  }

  // 4) 巡检提前写入 maybeAnswered（本人发言）时，不被 autoSendBlock 抢先留成 ready+草稿，而是按规则转 remind 并清空草稿
  const h4 = harness();
  try {
    const av = await h4.add({ tpl: 'qa', targets: [{ id: 'g1', name: '用户群1', type: 'group' }] });
    h4.service.setAutoSend(av.id, { on: true, ack: true, scope: 'all' });
    h4.world.now += 60000;
    const qMsg = msg('g1', 'zhang', '请问怎么看报错日志？', h4.world.now);
    const selfReply = msg('g1', ME, '点一键反馈就能自动带脱敏日志', h4.world.now + 5000);
    h4.world.messages.g1 = [qMsg];
    await h4.service.tick();
    // 模拟模型起草期间巡检先写入了 maybeAnswered 并把本人消息并入缓存
    h4.world.now += 10000;
    h4.service.merge('g1', [selfReply]);
    const st = h4.service.state(ME, av.id);
    const itemId = Object.keys(st.items).find(k => st.items[k].conv === 'g1');
    h4.service.mutate(ME, av.id, s => {
      s.items[itemId].state = 'ready';
      s.items[itemId].draft = '可以看 logs 目录。';
      s.items[itemId].confidence = 85;
      s.items[itemId].maybeAnswered = { by: 'me', at: selfReply.at, snippet: selfReply.text };
    });
    await h4.service.autoSendReady(ME, av.id, [itemId], h4.service.accountEpoch);
    const after = h4.service.state(ME, av.id).items[itemId];
    assert.equal(after.state, 'remind', '已有 maybeAnswered 不应绕过本人 3 分钟内发言转 remind');
    assert.equal(after.draft, '', '转提醒必须清空草稿');
  } finally {
    h4.cleanup();
  }
});

test('Codex R2 修复回归：现拉期间用户关闭自动回复开关，即使返回了本人发言也不清空草稿，只停止自动发送', async () => {
  const h = harness();
  try {
    const av = await h.add({ tpl: 'qa', targets: [{ id: 'g1', name: '用户群1', type: 'group' }] });
    h.service.setAutoSend(av.id, { on: true, ack: true, scope: 'all' });
    h.world.now += 60000;
    h.world.messages.g1 = [msg('g1', 'zhang', '请问怎么备份会话记录？', h.world.now)];
    h.world.onReadHistory = (convId, args, opts) => {
      if (convId === 'g1' && opts.priority === 'user') {
        // 模拟发前现拉等待期间，用户关闭了自动回复，同时现拉返回了本人发言
        h.service.setAutoSend(av.id, { on: false });
        h.world.history.g1 = [rawMsg('g1', ME, '数据目录里直接备份就行', h.world.now - 1000)];
      }
    };
    await h.tick();
    assert.equal(h.world.sent.length, 0, '关闭开关后不得发送');
    const item = h.service.status().items.find(i => i.conv === 'g1');
    assert.equal(item.state, 'ready', '已关自动回复时应保留待确认草稿，不强行清空转提醒');
    assert.ok(item.draft.includes('请先更新到最新版再试'));
    assert.match(item.autoHeld, /自动回复已关闭/);
  } finally {
    h.cleanup();
  }
});
