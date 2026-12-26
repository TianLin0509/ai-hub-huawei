'use strict';
// 数字分身 v2.1 新版默认界面（对话主页风 S3）与后端能力升级单元测试：
// 覆盖：一键开启默认自动回复、零已同步群聊冷启动兜底、统一部分回复范围（含全部私聊+指定群与按会话设自动回/拟草稿/仅提醒）、
// 权限护栏真实生效、自定义规则与前缀防重复冠标、上下文（实时动态告知/职责背景/标准问答卡/会话窗口/提取群问答）、
// 主页底部交代框与沙盒试答、新旧界面一键无损切换。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const F = require('../core/avatar/fleet-rules');
const R = require('../core/avatar/rules');
const { FleetService } = require('../core/avatar/fleet');
const welink = require('../core/company-assistant/welink');
const { createAvatarPage } = require('../renderer/avatar-page');
const { classifyQuickInstruction } = require('../renderer/avatar-page-s3');

const ME = 'u0001001';
// 2026-11-18 10:00 北京时间（周三工作时段）
const T_WED_WORK = Date.UTC(2026, 10, 18, 2, 0, 0);
// 2026-11-18 23:00 北京时间（周三非工作时段）
const T_WED_NIGHT = Date.UTC(2026, 10, 18, 15, 0, 0);

let seq = 0;
const mkMsg = (conv, account, text, at, extra = {}) => ({
  key: String(++seq), conv, account, sender: account === ME ? '我' : account,
  mine: account === ME, text, at, contentType: 'TEXT_MSG', ...extra,
});

function createFleetHarness({ conversations, reply, meetings = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-s3-unit-'));
  const convs = conversations ?? [
    { id: 'g1', name: '算法讨论群', group: true },
    { id: 'g2', name: '日常通知群', group: true },
    { id: 'c1', name: '李明', group: false },
    { id: 'c2', name: '陈工', group: false },
    { id: 'boss1', name: '王主管', group: false },
  ];
  const world = { now: T_WED_WORK, messages: {}, archiveRows: {}, sent: [], tasks: [], meetings };
  const assistant = {
    snapshot: () => ({ at: world.now, login: { ok: true, uid: ME }, conversations: convs, messages: world.messages, meetings: world.meetings }),
    settings: () => ({ myName: '张工' }),
    auth: { status: () => ({ state: 'online', login: { ok: true, uid: ME } }) },
    archive: {
      owner: () => ME,
      read: (_o, cid) => world.archiveRows[cid] || [],
      loadIndex: () => ({ names: { c1: '李明', boss1: '王主管', c2: '陈工' } }),
    },
    welink: async (args, opts = {}) => {
      welink.checkArgs(args, opts);
      if (args[1] === 'query-history-message') return { code: 0, stdout: JSON.stringify({ chatInfo: [] }), stderr: '' };
      if (args[1] === 'query-recent-conversation') return { code: 0, stdout: JSON.stringify({ conversation_info: [] }), stderr: '' };
      if (args[0] === 'search') return { code: 0, stdout: '{}', stderr: '' };
      await opts.beforeRun?.();
      world.sent.push({ args, opts });
      return { code: 0, stdout: JSON.stringify({ code: 0, data: { msgId: '9100' + world.sent.length } }), stderr: '' };
    },
  };
  const sessions = new Map();
  const service = new FleetService({
    dataDir: dir,
    getAssistant: () => assistant,
    noTimer: true,
    now: () => world.now,
    pollMs: 1,
    listBackends: () => ({ rows: [{ id: 'auto', usable: true, models: [] }, { id: 'p1', pool: true, usable: true, models: ['GLM-5'], activeSessions: 0 }] }),
    createSession: async (_kind, opts) => { const s = { id: opts.id, status: 'idle', cwd: opts.cwd }; sessions.set(opts.id, s); return { id: opts.id }; },
    getSession: id => sessions.get(id),
    closeSession: async id => { sessions.delete(id); },
    sendPrompt: async (_id, promptText) => {
      const mFile = /处理 (task-\d+\.json)/.exec(promptText)[1];
      const marker = /\[分身回执:[^\]]+\]/.exec(promptText)[0];
      // find work dir
      const avId = service.status().avatars[0].id;
      const cwd = service.work(ME, avId);
      const task = JSON.parse(fs.readFileSync(path.join(cwd, mFile), 'utf8'));
      world.tasks.push({ task, rules: fs.readFileSync(path.join(cwd, 'rules.md'), 'utf8') });
      const rows = reply ? reply(task) : task.items.map(i => ({ id: i.id, action: 'draft', reply: '请参考共享知识库第二章说明。', confidence: 82, basis: '知识库', why: '命中标准口径' }));
      world.final = { text: JSON.stringify(rows) + '\n' + marker };
      return { ok: true };
    },
    lastFinal: () => world.final,
  });
  service.legacy.write(ME, 'settings.json', { roster: { people: { boss1: { name: '王主管', rel: 'leader', protected: true } }, groups: {} } });
  const settle = async () => { for (let i = 0; i < 150 && (service.running.size || service.ticking); i++) await new Promise(r => setTimeout(r, 2)); };
  const tick = async () => { await settle(); await service.tick(); await settle(); };
  const incoming = (conv, account, text, extra = {}) => {
    world.now += 65000;
    world.messages[conv] = [...(world.messages[conv] || []), mkMsg(conv, account, text, world.now, extra)];
  };
  return { dir, service, world, settle, tick, incoming, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function fakeDomWithStorage() {
  const store = new Map();
  const el = tag => {
    const node = {
      tagName: tag.toUpperCase(), hidden: false, style: {}, dataset: {}, children: [], listeners: {}, html: '',
      classList: { set: new Set(), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); }, [Symbol.iterator]() { return this.set.values(); } },
      setAttribute() {}, addEventListener(type, fn) { (node.listeners[type] ||= []).push(fn); },
      querySelectorAll: () => [], querySelector: () => null,
      append(child) { node.children.push(child); }, remove() {},
      getBoundingClientRect: () => ({ width: 0, height: 0, right: 0, bottom: 0 }), contains: () => false,
    };
    Object.defineProperty(node, 'innerHTML', {
      get: () => node.html,
      set: v => { node.html = v; if (/^<div class="avx-root">/.test(v)) node.firstChild = el('div'); },
    });
    return node;
  };
  const body = el('body');
  const localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  };
  return {
    document: { body, createElement: el, getElementById: () => null, activeElement: null },
    window: { innerHeight: 900, localStorage, addEventListener() {}, removeEventListener() {} },
    body,
    store,
  };
}

test('一键配置（oneClickSetup）：默认开启自动回复、同步勾选会话、上级与低把握自动转草稿、前缀不重复叠加', async () => {
  const h = createFleetHarness();
  try {
    const res = await h.service.oneClickSetup({
      expectedOwner: ME,
      targets: [
        { id: 'g1', name: '算法讨论群', type: 'group', action: 'draft', autoReply: true },
        { id: 'c1', name: '李明', type: 'user', action: 'draft', autoReply: true },
      ],
      liveStatus: '今天下午评审开会，急事请打语音',
    });
    await h.settle();
    const av = res.avatars[0];
    assert.ok(av, '创建出默认数字分身');
    assert.equal(av.autoSend.on, true, '默认开启自动回复');
    assert.equal(av.autoSend.scope, 'convs');
    assert.deepEqual(av.autoSend.convs.map(c => c.id), ['g1', 'c1'], '自动回复范围与所选目标一致');
    assert.equal(av.permissions.minConf, 70);
    assert.equal(av.permissions.dailyCap, 50);

    // 1) 已勾选群聊常规提问 -> 直接自动回复，且即使草稿自带【前缀】也不双重叠加
    h.incoming('g1', 'c1', '请问共享知识库说明在哪？');
    await h.tick();
    assert.equal(h.world.sent.length, 1, '已选群聊常规问题直接自动回复');
    assert.deepEqual(h.world.sent[0].args.slice(0, 4), ['im', 'send-to-group', '--group-id', 'g1']);

    // 2) 未勾选群聊 g2 -> 不介入不误发
    h.incoming('g2', 'c1', '日常通知群里问一个问题？');
    await h.tick();
    assert.equal(h.world.sent.length, 1, '未纳入范围的群聊绝不自动回复');

    // 3) 勾选把 c1 改为「仅拟草稿（autoReply: false）」后 -> 只生成草稿，不再直发
    await h.service.update(av.id, {
      targets: [
        { id: 'g1', name: '算法讨论群', type: 'group', action: 'draft', autoReply: true },
        { id: 'c1', name: '李明', type: 'user', action: 'draft', autoReply: false },
      ],
      syncAutoConvs: true,
    });
    h.incoming('c1', 'c1', '下午有空对一下接口吗？');
    await h.tick();
    assert.equal(h.world.sent.length, 1, '改为仅拟草稿的会话留待人工确认');
    const pendingItem = h.service.status().items.find(i => i.conv === 'c1');
    assert.ok(pendingItem);
    assert.equal(pendingItem.state, 'ready');

    // 4) 手动发送时若用户改稿里自己写了【张工的数字分身】，不重复拼成两个前缀
    await h.service.update(av.id, { tpl: 'qa' });
    await h.service.send(av.id, pendingItem.id, `【${av.prefix}】四点半之后可以。`);
    const lastSentText = h.world.sent.at(-1).args[5];
    assert.equal((lastSentText.match(new RegExp(av.prefix, 'g')) || []).length, 1, '前缀不双重叠加');
  } finally {
    h.cleanup();
  }
});

test('一键配置防静默全私聊外发（旧码必败回归）：未选定会话且未显式确认 confirmAllDm 时严禁静默改成全部私聊自动回复', async () => {
  const h = createFleetHarness({ conversations: [] });
  try {
    // 旧代码在 targets:[] 或冷启动无会话时会静默改成 kind='dm_pick' 并打开 autoSend.on=true；新代码必须拒绝并要求显式确认！
    await assert.rejects(
      () => h.service.oneClickSetup({ expectedOwner: ME, targets: [], autoReply: true }),
      /未选定任何会话.*将自动回复：全部私聊/,
      '传入空会话且未带 confirmAllDm 时必须拦下'
    );
    await assert.rejects(
      () => h.service.oneClickSetup({ expectedOwner: ME, autoReply: true }),
      /请明确传入已确认的会话列表/,
      '未传 targets 数组时必须直接报错拦截'
    );
    await assert.rejects(
      () => h.service.oneClickSetup({ expectedOwner: ME, kind: 'dm_pick', targets: [{ id: 'g1', name: '算法讨论群', type: 'group' }], autoReply: true }),
      /全部私聊/,
      '新建分身走 dm_pick 开启全部私聊自动回复也必须显式带 confirmAllDm'
    );
    assert.equal(h.service.status().avatars.length, 0, '拦下后磁盘不残留任何半成品分身');

    // 本人在界面明确勾选确认「将自动回复：全部私聊」（confirmAllDm:true）后才允许按 dm_pick 开启
    const res = await h.service.oneClickSetup({ expectedOwner: ME, targets: [], confirmAllDm: true, autoReply: true });
    await h.settle();
    const av = res.avatars[0];
    assert.equal(av.kind, 'dm_pick', '显式确认 confirmAllDm 后设为全部私聊 + 指定群范围');
    assert.equal(av.autoSend.on, true);
    assert.equal(av.autoSend.scope, 'convs');
    // 后续同步出群聊并勾选后，直接纳入 convs 并生效
    await h.service.update(av.id, {
      targets: [{ id: 'g1', name: '算法讨论群', type: 'group', action: 'draft', autoReply: true }],
      syncAutoConvs: true,
    });
    const updated = h.service.status().avatars[0];
    assert.deepEqual(updated.autoSend.convs.map(c => c.id), ['g1']);
  } finally {
    h.cleanup();
  }
});

test('oneClickSetup 后端防绕过（旧码必败回归 1）：有推荐群与同事时漏传 targets 严禁自动抓 3 群 + 2 人静默开启自动回复', async () => {
  const h = createFleetHarness();
  try {
    // createFleetHarness 默认有 g1、g2 群与 c1、c2 同事；旧代码在未传 targets 时会自动抓建议名单并直接开启自动回复！
    assert.ok((h.service.targets().suggested || []).length >= 1, '测试前置存在可推荐的群聊与联系人');
    await assert.rejects(
      () => h.service.oneClickSetup({ expectedOwner: ME, autoReply: true }),
      /请明确传入已确认的会话列表/,
      '有可推荐会话时未显式传 targets 也必须报错拒绝，绝不替用户自动勾选并开启自动外发'
    );
    await assert.rejects(
      () => h.service.oneClickSetup({ expectedOwner: ME, targets: null, autoReply: true }),
      /请明确传入已确认的会话列表/,
      'targets 为非数组时同样报错拒绝'
    );
    assert.equal(h.service.status().avatars.length, 0, '拒绝后未创建任何分身');
  } finally {
    h.cleanup();
  }
});

test('oneClickSetup 后端防绕过（旧码必败回归 2）：400 老草稿分身范围同为 all/groups/dm_pick/dm 但原 autoSend 未开启时严禁免确认升级为自动外发', async () => {
  const h = createFleetHarness();
  try {
    const fleetPath = h.service.legacy.file(ME, 'fleet.json');
    fs.mkdirSync(path.dirname(fleetPath), { recursive: true });
    fs.writeFileSync(fleetPath, JSON.stringify({
      version: 1,
      paused: false,
      avatars: [
        {
          id: 'v400_all_draft', tpl: 'draft', name: '帮我起草回复', enabled: true, kind: 'all', action: 'draft', atOnly: true,
          targets: [], only: [], skip: [], persona: '', notes: '', authorities: [], sources: [], prefix: '我的数字分身',
          backend: { account: 'auto', model: '', effort: '' }, hideModel: true, createdAt: 1795000000000,
        },
        {
          id: 'v400_dm_draft', tpl: 'blank', name: '私聊草稿分身', enabled: true, kind: 'dm', action: 'draft', atOnly: false,
          targets: [{ id: 'c1', name: '李明', type: 'user', action: 'draft' }], only: [], skip: [], persona: '', notes: '', authorities: [], sources: [], prefix: '我的数字分身',
          backend: { account: 'auto', model: '', effort: '' }, hideModel: true, createdAt: 1795000010000,
        },
        {
          id: 'v400_groups_draft', tpl: 'qa', name: '全群草稿分身', enabled: true, kind: 'groups', action: 'draft', atOnly: false,
          targets: [], only: [], skip: [], persona: '', notes: '', authorities: [], sources: [], prefix: '我的数字分身',
          backend: { account: 'auto', model: '', effort: '' }, hideModel: true, createdAt: 1795000015000,
        },
        {
          id: 'v400_all_dm_only', tpl: 'draft', name: '仅私聊自动回老分身', enabled: true, kind: 'all', action: 'draft', atOnly: true,
          targets: [], only: [], skip: [], persona: '', notes: '', authorities: [], sources: [], prefix: '我的数字分身',
          backend: { account: 'auto', model: '', effort: '' }, hideModel: true, createdAt: 1795000020000,
          autoSend: { on: true, scope: 'dm', convs: [], ackAt: 1796000000000, since: 1796000000000 },
        },
      ],
    }, null, 2), 'utf8');

    // 1) 老「全部会话·只拟草稿」分身带 avatarId + kind='all' + autoReply=true 调后端，无 confirmWide 时必须报错拒绝（旧代码因 kind 相同会直接放行！）
    await assert.rejects(
      () => h.service.oneClickSetup({ expectedOwner: ME, avatarId: 'v400_all_draft', kind: 'all', targets: [], autoReply: true }),
      /明确确认生效范围/,
      '老草稿分身原 autoSend.on 为 false 时，同为 kind=all 也绝不免除 confirmWide 确认'
    );
    assert.equal(h.service.status().avatars.find(a => a.id === 'v400_all_draft').autoSend.on, false, '拦下后老分身仍保持只拟草稿');

    // 2) 老「全部私聊·只拟草稿」分身带 avatarId + kind='dm' + autoReply=true（空 targets 与非空 targets 两条分支）无 confirmAllDm 时均必须报错拒绝
    await assert.rejects(
      () => h.service.oneClickSetup({ expectedOwner: ME, avatarId: 'v400_dm_draft', kind: 'dm', targets: [], autoReply: true }),
      /全部私聊/,
      '老私聊草稿分身在空 targets 分支下同样绝不免除 confirmAllDm 确认'
    );
    await assert.rejects(
      () => h.service.oneClickSetup({ expectedOwner: ME, avatarId: 'v400_dm_draft', kind: 'dm', targets: [{ id: 'c1', name: '李明', type: 'user' }], autoReply: true }),
      /全部私聊/,
      '老私聊草稿分身在非空 targets 分支下同样绝不免除 confirmAllDm 确认'
    );
    assert.equal(h.service.status().avatars.find(a => a.id === 'v400_dm_draft').autoSend.on, false);

    // 2b) 老「全部群聊·只拟草稿」分身带 avatarId + kind='groups' + autoReply=true 无 confirmWide 时同样必须报错拒绝
    await assert.rejects(
      () => h.service.oneClickSetup({ expectedOwner: ME, avatarId: 'v400_groups_draft', kind: 'groups', targets: [], autoReply: true }),
      /明确确认生效范围/,
      '老全群草稿分身原 autoSend.on 为 false 时，同为 kind=groups 也绝不免除 confirmWide 确认'
    );
    assert.equal(h.service.status().avatars.find(a => a.id === 'v400_groups_draft').autoSend.on, false);

    // 3) 老「kind=all 但原先只开了 scope=dm 私聊自动回」的分身，无 confirmWide 时严禁借 kind=all 静默扩成全群+全私聊 scope=all
    await assert.rejects(
      () => h.service.oneClickSetup({ expectedOwner: ME, avatarId: 'v400_all_dm_only', kind: 'all', targets: [], autoReply: true }),
      /明确确认生效范围/,
      '原 scope=dm 的分身扩为全量 scope=all 自动回复时同样必须带 confirmWide'
    );
    assert.equal(h.service.status().avatars.find(a => a.id === 'v400_all_dm_only').autoSend.scope, 'dm');

    // 4) 原 dm_pick 分身改调 kind='dm'（跨 kind 变换）或缩减 skip 排除名单时，无 confirmAllDm 同样必须报错拒绝
    const dmPickRes = await h.service.oneClickSetup({
      expectedOwner: ME,
      kind: 'dm_pick',
      confirmAllDm: true,
      targets: [
        { id: 'g1', name: '算法讨论群', type: 'group' },
        { id: 'c1', name: '李明', type: 'user', action: 'draft', autoReply: false },
      ],
      skip: [{ id: 'c2', name: '陈工', type: 'user' }],
      autoReply: true,
    });
    await h.settle();
    const dmPickId = dmPickRes.createdId;
    await assert.rejects(
      () => h.service.oneClickSetup({ expectedOwner: ME, avatarId: dmPickId, kind: 'dm', targets: [], autoReply: true }),
      /全部私聊/,
      '原 dm_pick 分身跨 kind 改为 dm 时，无 confirmAllDm 必须拦下'
    );
    assert.equal(h.service.status().avatars.find(a => a.id === dmPickId).autoSend.scope, 'convs', '拦下后原 autoSend.scope 保持 convs 不变');
    await assert.rejects(
      () => h.service.oneClickSetup({ expectedOwner: ME, avatarId: dmPickId, kind: 'dm_pick', targets: [{ id: 'g1', name: '算法讨论群', type: 'group' }], autoReply: true }),
      /全部私聊/,
      'dm_pick 下漏传或放开原先设为仅拟草稿的私聊联系人（李明）时，无 confirmAllDm 同样必须拦下'
    );
    await assert.rejects(
      () => h.service.oneClickSetup({ expectedOwner: ME, avatarId: dmPickId, kind: 'dm_pick', targets: [{ id: 'g1', name: '算法讨论群', type: 'group' }, { id: 'c1', name: '李明', type: 'user', action: 'draft', autoReply: false }], skip: [], autoReply: true }),
      /全部私聊/,
      '清空原有 skip 排除名单导致自动回复范围扩大时，无 confirmAllDm 同样必须拦下'
    );

    // 5) 明确带 confirmWide: true 开启后，该分身 autoSend.on=true 且 scope='all'，此后再次同范围更新动态才免重复确认
    await h.service.oneClickSetup({ expectedOwner: ME, avatarId: 'v400_all_draft', kind: 'all', targets: [], autoReply: true, confirmWide: true, liveStatus: '评审中' });
    await h.settle();
    assert.equal(h.service.status().avatars.find(a => a.id === 'v400_all_draft').autoSend.on, true);
    await h.service.oneClickSetup({ expectedOwner: ME, avatarId: 'v400_all_draft', kind: 'all', targets: [], autoReply: true, liveStatus: '评审结束' });
    await h.settle();
    assert.equal(h.service.status().avatars.find(a => a.id === 'v400_all_draft').liveStatus, '评审结束');
  } finally {
    h.cleanup();
  }
});

test('部分范围「全部私聊 + 指定群（dm_pick）」与值守时段、权限护栏、上下文窗口与自定义规则全链路生效', async () => {
  const docFile = path.join(os.tmpdir(), `avatar-s3-doc-${Date.now()}.md`);
  fs.writeFileSync(docFile, '检查更新标准说明：客户端仅走内部软件源更新通道。\n', 'utf8');
  const h = createFleetHarness();
  try {
    const res = await h.service.oneClickSetup({
      expectedOwner: ME,
      kind: 'dm_pick',
      confirmAllDm: true,
      targets: [{ id: 'g1', name: '算法讨论群', type: 'group', action: 'draft', autoReply: true, atOnly: true }],
      sources: [{ path: docFile, name: '更新说明.md', type: 'file' }],
    });
    await h.settle();
    const avId = res.createdId;

    await h.service.update(avId, {
      tone: '干练专业',
      liveStatus: '正在架构评审会',
      roleBg: '负责无线算法与平台工具',
      windowCount: 10,
      customRules: [{ id: 'cr-1', title: '发版口径', desc: '每周二四晚发车', on: true }],
      qaCards: [{ id: 'qa-1', q: '检查更新走哪？', a: '只走内部软件源通道', on: true }],
      syncAutoConvs: true,
    });

    // g1 设了 atOnly: true -> 未 @我 的群提问不触发
    h.incoming('g1', 'c1', '检查更新走哪？', { atMe: false });
    await h.tick();
    assert.equal(h.world.sent.length, 0, '群聊设仅 @我 时普通群消息不触发');

    // 私聊 c1（不在 targets 里，但 dm_pick 涵盖全部私聊）-> 自动回复且 rules.md 含自定义规则、职责、动态告知与问答卡
    for (let k = 0; k < 14; k++) h.incoming('c1', k % 2 === 1 ? ME : 'c1', `历史沟通第 ${k} 句`);
    h.incoming('c1', 'c1', '请问检查更新走哪？');
    await h.tick();
    assert.equal(h.world.sent.length, 1, 'dm_pick 下私聊直接自动回复');
    const lastTask = h.world.tasks.at(-1);
    assert.ok(lastTask.task.items[0].history.length <= 10, '会话历史窗口条数严格按 windowCount=10 裁剪');
    assert.match(lastTask.rules, /发版口径/);
    assert.match(lastTask.rules, /负责无线算法与平台工具/);
    assert.match(lastTask.rules, /正在架构评审会/);
    assert.match(lastTask.rules, /只走内部软件源通道/);

    // 上级 boss1 私聊 -> 被 leaderDraft 护栏自动拦下转草稿，绝不自动直发
    h.incoming('boss1', 'boss1', '这周进展怎么样？');
    await h.tick();
    assert.equal(h.world.sent.length, 1, '上级私聊被护栏拦下不直发');
    assert.match(h.service.status().items.find(i => i.conv === 'boss1').autoHeld, /上级/);

    // 关闭 readDocs 权限后，外部挂载文件不再被读入 knowledge
    await h.service.update(avId, { permissions: { readDocs: false, autoText: false, minConf: 85, dailyCap: 30 } });
    const avNow = h.service.status().avatars[0];
    assert.equal(avNow.permissions.hideSensitive, true, '敏感拦截底线不可关闭');
    assert.equal(h.service.knowledge(ME, avNow).some(l => l.includes('检查更新标准说明')), false, '关闭本地目录读取权限后不再读取外部文档');

    // 工作时段护栏：在非工作时段（23:00）自动转草稿
    await h.service.update(avId, { schedule: 'work', permissions: { autoText: true, minConf: 70 } });
    const blockNight = F.autoSendBlock(h.service.status().avatars[0], {
      state: 'ready', draft: '收到，明天看。', text: '帮看下？', confidence: 90, flags: [], group: false, conv: 'c1', since: h.world.now + 1000,
    }, { now: T_WED_NIGHT });
    assert.match(blockNight, /工作时段/);

    // 提取群历史问答（rebuildMemory）
    h.world.archiveRows.g1 = [
      { id: '101', at: T_WED_WORK - 600000, a: 'c2', t: '请问仿真配置模板放在哪个仓库？', m: 0 },
      { id: '102', at: T_WED_WORK - 540000, a: ME, t: '统一放在团队知识库 templates 目录下。', replyTo: '101', m: 1 },
    ];
    const mined = h.service.rebuildMemory(avId);
    assert.equal(mined.minedLines, 1, '从群历史成功提取问答对');
  } finally {
    try { fs.unlinkSync(docFile); } catch {}
    h.cleanup();
  }
});

test('新版默认 UI（对话主页风 S3）：默认进入新版、一键开启、6 子页签切换、底部交代框智能分流与新旧界面一键互切', async () => {
  assert.deepEqual(classifyQuickInstruction('今天 14:00-16:00 在参加评审会议，急事打语音'), {
    kind: 'status',
    text: '今天 14:00-16:00 在参加评审会议，急事打语音',
  });
  assert.equal(classifyQuickInstruction('如果有人问检查更新走哪个通道，统一答内部软件源').kind, 'rule');

  const { document, window, body, store } = fakeDomWithStorage();
  const calls = [];
  let created = false;
  const mkAv = () => ({
    id: 'av1', name: '我的数字分身', tpl: 'blank', kind: 'pick', action: 'draft',
    targets: [{ id: 'g1', name: '算法讨论群', type: 'group', action: 'draft', autoReply: true }],
    owners: {}, only: [], skip: [], authorities: [], sources: [],
    permissions: F.permissionsOf({ permissions: { minConf: 70, dailyCap: 50 } }),
    customRules: [], qaCards: [], tone: '本人原声', liveStatus: '', syncCalendar: true, roleBg: '', windowCount: 20, schedule: 'all',
    state: { code: 'on', text: '运行中' }, pending: 1, working: 0,
    stats: { read: 10, model: 3, ready: 1, remind: 0, sent: 0, auto: 5 },
    enabled: true, backend: { account: 'auto', model: '', effort: '' },
    prefix: '数字分身', hideModel: true, persona: '开门见山', notes: '',
    examples: 2, memoryLines: 6, session: { alive: true, questions: 3 },
    autoSend: { on: true, scope: 'convs', convs: [{ id: 'g1', name: '算法讨论群', type: 'group' }], ackAt: 1, since: 1 },
    autoLog: [{ at: T_WED_WORK, conv: 'g1', group: true, where: '算法讨论群', who: '陈工', incoming: '手册在哪？', text: '🤖【数字分身】在共享目录第 2 篇。', canRecall: true, itemId: 'g1:1' }],
    log: [],
  });
  const mkStatus = () => ({
    ok: true, available: true, owner: ME, login: { ok: true, uid: ME }, paused: false,
    preflight: { welink: { ok: true, state: 'online' }, agent: { ok: true, label: '内部模型 · GLM-5' }, groupsCount: 2 },
    avatars: created ? [mkAv()] : [],
    items: created ? [{ id: 'boss1:2', conv: 'boss1', convName: '王主管', group: false, who: '王主管', at: T_WED_WORK, since: T_WED_WORK, text: '下周三能出报告吗？', draft: '我下午核完队列给您准信。', state: 'ready', flags: ['leader', 'commit'], avatarId: 'av1', avatarName: '我的数字分身', prefix: '数字分身' }] : [],
    backends: { rows: [{ id: 'auto', label: '自动选择', usable: true, models: [] }] },
  });

  const ipcRenderer = {
    on() {}, removeListener() {},
    invoke: async (name, payload) => {
      calls.push([name, payload]);
      if (name === 'avatar:targets') return { ok: true, ready: true, groups: [{ id: 'g1', name: '算法讨论群', type: 'group', atMe: 3 }], people: [{ id: 'c1', name: '李明', type: 'user' }], suggested: [{ id: 'g1', name: '算法讨论群', type: 'group' }] };
      if (name === 'avatar:one-click-setup') { created = true; return { ...mkStatus(), createdId: 'av1' }; }
      if (name === 'avatar:tryout-samples') return { ok: true, samples: [], history: [] };
      if (name === 'avatar:corrections-list') return { ok: true, cards: [], examplesCount: 2, memoryLines: 6 };
      return mkStatus();
    },
  };

  const page = createAvatarPage({ document, window, ipcRenderer });
  const section = () => body.children[0];
  const html = () => section().firstChild.innerHTML;
  const clickS3 = async dataset => {
    for (const fn of section().listeners.click) fn({ target: { closest: sel => (sel === '[data-s3]' ? { dataset, disabled: false } : null) } });
    for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
  };
  const clickAv = async dataset => {
    for (const fn of section().listeners.click) fn({ target: { closest: sel => (sel === '[data-av]' ? { dataset, disabled: false } : null) } });
    for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
  };

  page.open();
  for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));

  // 1) 新用户默认看到一键开启数字分身（而非旧版 4 模板）
  assert.match(html(), /一键开启数字分身/);
  assert.match(html(), /一键开启自动回复/);

  // 2) 点击一键开启 -> 调 avatar:one-click-setup 并进入对话主页风工作台 (.s3-lay)
  await clickS3({ s3: 'oneclick-go' });
  assert.equal(calls.filter(c => c[0] === 'avatar:one-click-setup').length, 1);
  assert.match(html(), /class="s3-lay"/);
  assert.match(html(), /对话动态/);
  assert.match(html(), /上级保护 · 草稿待你确认/);
  assert.match(html(), /已自动回复/);

  // 3) 依次切换全部 6 个子页签均正常渲染无报错
  for (const [sub, expectedText] of [
    ['scope', '仅指定会话（推荐）'],
    ['perm', '发送与人工兜底边界'],
    ['custom', '身份标识与本人说话风格'],
    ['ctx', '实时状态与职责上下文'],
    ['try', '沙盒模拟试答'],
    ['overview', '全部对话动态'],
  ]) {
    await clickS3({ s3: 'subtab', val: sub });
    assert.ok(html().includes(expectedText), `子页签 ${sub} 应包含 ${expectedText}`);
  }

  // 4) 一键切回旧版界面 + 再一键切回新版界面，localStorage 持久化一致
  await clickS3({ s3: 'switch-legacy' });
  assert.equal(store.get('hubh_avatar_ui_legacy'), '1');
  assert.match(html(), /class="avx-head"/);
  assert.match(html(), /data-av="new-ui"/);

  await clickAv({ av: 'new-ui' });
  assert.equal(store.has('hubh_avatar_ui_legacy'), false);
  assert.match(html(), /class="s3-lay"/);

  page.destroy();
});

test('审查回归（H1/H2/H3/M1–M11）：老数据无 autoReply 不误扩自动外发、排除名单优先、忙碌时段防误放行与禁泄会议名、薪资保密词拦截与手动标上级', async () => {
  const h = createFleetHarness();
  try {
    // 1. H1 回归：老分身盯 g1、g2 两个群（无 autoReply 字段），autoSend 只开了「只私聊（dm）」；
    //    新增 c1（显式 autoReply: true）并 syncAutoConvs 时，g1 与 g2 绝不能被顺带写进 autoSend.convs！
    const created = await h.service.create({
      expectedOwner: ME,
      tpl: 'qa',
      name: '老答疑分身',
      kind: 'pick',
      targets: [
        { id: 'g1', name: '算法讨论群', type: 'group', action: 'draft' },
        { id: 'g2', name: '闲聊吹水群', type: 'group', action: 'draft' },
      ],
    });
    await h.settle();
    const avId = created.createdId;
    h.service.setAutoSend(avId, { on: true, ack: true, scope: 'dm' });

    await h.service.update(avId, {
      targets: [
        { id: 'g1', name: '算法讨论群', type: 'group', action: 'draft' },
        { id: 'g2', name: '闲聊吹水群', type: 'group', action: 'draft' },
        { id: 'c1', name: '李明', type: 'user', action: 'draft', autoReply: true },
      ],
      syncAutoConvs: true,
    });
    let av = h.service.status().avatars.find(x => x.id === avId);
    assert.deepEqual(av.autoSend.convs.map(c => c.id), ['c1'], 'H1：老数据无 autoReply 字段的群 g1/g2 绝不被误升级为自动外发');

    // 2. M8 回归：在旧界面通过 setAutoSend 显式增删 convs 时，双向同步 targets[].autoReply
    h.service.setAutoSend(avId, { scope: 'convs', convs: [{ id: 'g1', name: '算法讨论群', type: 'group' }] });
    av = h.service.status().avatars.find(x => x.id === avId);
    assert.equal(av.targets.find(t => t.id === 'g1').autoReply, true);
    assert.equal(av.targets.find(t => t.id === 'c1').autoReply, false);

    // 3. H2 回归：切到 dm_pick 并把原本在 targets 里的 c1 加入 skip -> skip 优先并自动把 c1 移出 targets，私聊消息绝不回
    await h.service.update(avId, {
      kind: 'dm_pick',
      targets: [{ id: 'c1', name: '李明', type: 'user', action: 'draft', autoReply: true }, { id: 'g1', name: '算法讨论群', type: 'group', action: 'draft', autoReply: true }],
      syncAutoConvs: true,
    });
    await h.service.update(avId, {
      skip: [{ id: 'c1', name: '李明', type: 'user' }],
    });
    av = h.service.status().avatars.find(x => x.id === avId);
    assert.ok(av.skip.some(s => s.id === 'c1'), 'H2：c1 保留在排除名单中');
    assert.ok(!av.targets.some(t => t.id === 'c1'), 'H2：c1 自动从 targets 中移除');
    assert.equal(F.matchAvatar(av, { conv: 'c1', account: 'c1', group: false, text: '在吗？' }), null, 'H2：已排除同事不再命中分身');

    // 4. H3 + 会议名保密回归：schedule='busy' 下，「正常值守」预设与超过 12 小时的过期忙碌状态均拦下不直发；规则不泄露会议原标题
    await h.service.update(avId, { schedule: 'busy', liveStatus: '正常值守，常规咨询直接自动答复' });
    av = h.service.status().avatars.find(x => x.id === avId);
    const sampleReady = { state: 'ready', draft: '在共享目录。', text: '文档在哪？', confidence: 90, flags: [], group: false, conv: 'c2', since: h.world.now + 1000 };
    assert.match(F.autoSendBlock(av, sampleReady, { now: h.world.now + 2000, inMeeting: false }), /未处于会议或忙碌状态/, 'H3：「正常值守」不能被当成忙碌放行');

    await h.service.update(avId, { liveStatus: '下午架构评审开会', liveStatusAt: h.world.now - 13 * 3600 * 1000 });
    av = h.service.status().avatars.find(x => x.id === avId);
    assert.match(F.autoSendBlock(av, sampleReady, { now: h.world.now, inMeeting: false }), /未处于会议或忙碌状态/, 'H3：隔夜过期的忙碌告知自动失效，不再跨天误放行');

    await h.service.update(avId, { liveStatus: '下午架构评审开会' });
    av = h.service.status().avatars.find(x => x.id === avId);
    assert.equal(F.autoSendBlock(av, sampleReady, { now: h.world.now + 1000, inMeeting: false }), '', '当天有效忙碌告知正常放行');

    const rulesMd = F.rulesMarkdown({ ...av, syncCalendar: true }, { activeMeeting: '核心人事晋升保密评审会' });
    assert.ok(!rulesMd.includes('核心人事晋升保密评审会'), '日历会议原标题绝不写进提示词，防对外泄密');
    assert.match(rulesMd, /正在开会忙碌中/);

    // 5. M10 回归：「薪资」「保密」「涉密」均命中敏感词硬底线，阻断自动回复与问答卡写入
    const R = require('../core/avatar/rules');
    assert.equal(R.sensitiveHit('请问今年薪资调整方案出来了吗？'), '人事');
    assert.equal(R.sensitiveHit('这份是涉密材料能发我吗？'), '凭据');
    assert.equal(F.qaCardsOf([{ q: '保密文档密码多少', a: '找管理员要' }]).length, 0);

    // 6. M11 回归：新界面 setLeader 一键把普通同事 c2 标为上级后，消息立即受上级护栏保护转草稿
    const leaderRes = h.service.setLeader({ account: 'c2', name: '陈工', leader: true });
    assert.equal(leaderRes.targets.people.find(p => p.id === 'c2')?.leader, true);
    await h.service.update(avId, { schedule: 'all' });
    h.incoming('c2', 'c2', '帮我看一下这份接口文档在哪？');
    await h.tick();
    const heldC2 = h.service.status().items.find(i => i.conv === 'c2');
    assert.ok(heldC2, '手动标为上级的同事私聊已自动拦下转草稿');
    assert.match(heldC2.autoHeld, /上级/);

    // 7. 原地重新一键配置（avatarId）不产生重复分身克隆
    const beforeCount = h.service.status().avatars.length;
    await h.service.oneClickSetup({ expectedOwner: ME, avatarId: avId, targets: [{ id: 'g1', name: '算法讨论群', type: 'group' }], autoReply: true });
    await h.settle();
    assert.equal(h.service.status().avatars.length, beforeCount, '传入 avatarId 重新一键配置不新增重复分身');

    // 8. H1-4 + M2 回归：只对单个群 g1 开了自动回（scope='convs'）后切到「全部会话（all）」，autoSend.scope 保持 'convs' 不静默放大成全公司自动外发；
    //    且 all 模式下残留的旧 targets 不会覆盖默认动作或提高抢路由权重（M2）
    h.service.setAutoSend(avId, { on: true, ack: true, scope: 'convs', convs: [{ id: 'g1', name: '算法讨论群', type: 'group' }] });
    await h.service.update(avId, {
      kind: 'all',
      targets: [{ id: 'g2', name: '日常通知群', type: 'group', action: 'watch', autoReply: false }],
      syncAutoConvs: true,
    });
    av = h.service.status().avatars.find(x => x.id === avId);
    assert.equal(av.autoSend.scope, 'convs', 'H1-4：切到全部会话不把原有局部自动回复静默升级为全局自动外发');
    assert.deepEqual(F.matchAvatar(av, { conv: 'g2', account: 'c2', group: true, text: '请问这版什么时候发？' }), { score: 1, action: 'draft' }, 'M2：all 模式下旧残留 targets 不干扰路由与动作');
  } finally {
    h.cleanup();
  }
});

test('界面层审查闭环（H1 四条 UI 路径 + M1/M3/M4/M5/M6/M7/M9）：单开某群不牵连老私聊、暂停恢复不关开关、重新配置保留细节、失败不丢字', async () => {
  const { document, window, body } = fakeDomWithStorage();
  let failSave = false;
  let modelPickerOpened = 0;
  window.__featureAgents = { open: () => { modelPickerOpened += 1; } };

  let state = {
    paused: false,
    avatars: [],
    targets: {
      ok: true, ready: true,
      groups: [{ id: 'g1', name: '算法讨论群', type: 'group' }, { id: 'g2', name: '版本发布群', type: 'group' }],
      people: [{ id: 'c1', name: '李明', type: 'user' }],
      suggested: [{ id: 'g1', name: '算法讨论群', type: 'group' }],
    },
    tryHistory: [{ id: 'old-1', at: 100, question: '上一题', answer: '上一题旧答案', confidence: 88, action: 'draft', basis: [] }],
    failTry: false,
  };

  const lastAutoCalls = [];
  const lastUpdateCalls = [];
  const lastOneClickCalls = [];

  const mkStatus = () => ({
    ok: true, available: true, owner: ME, login: { ok: true, uid: ME }, paused: state.paused,
    preflight: { welink: { ok: true, state: 'online' }, agent: { ok: false, label: '模型不可用', avatarId: 'av1' }, groupsCount: 2 },
    avatars: state.avatars,
    items: state.items || [],
    backends: { rows: [{ id: 'auto', label: '自动选择', usable: true, models: [] }] },
  });

  const ipcRenderer = {
    on() {}, removeListener() {},
    invoke: async (name, payload) => {
      if (name === 'avatar:targets') return state.targets;
      if (name === 'avatar:tryout-samples') return { ok: true, samples: [], history: state.tryHistory };
      if (name === 'avatar:corrections-list') return { ok: true, cards: [], examplesCount: 0, memoryLines: 0 };
      if (name === 'avatar:tryout-run') {
        if (state.failTry) throw new Error('模型通道暂时超时');
        const row = { id: 'new-2', at: 200, question: payload.question, answer: '新试答结果', confidence: 91, action: 'draft', basis: [] };
        state.tryHistory = [row, ...state.tryHistory];
        return { ok: true, result: row };
      }
      if (name === 'avatar:pause-all') { state.paused = payload.paused; return mkStatus(); }
      if (name === 'avatar:update') {
        if (failSave) throw new Error('模拟写盘失败');
        lastUpdateCalls.push(payload);
        state.avatars = state.avatars.map(a => (a.id === payload.avatarId ? { ...a, ...F.applyPatch(a, payload.patch) } : a));
        return mkStatus();
      }
      if (name === 'avatar:auto-send') {
        lastAutoCalls.push(payload);
        state.avatars = state.avatars.map(a => (a.id === payload.avatarId ? {
          ...a,
          autoSend: {
            ...a.autoSend,
            ...(typeof payload.on === 'boolean' ? { on: payload.on, ackAt: payload.on ? 1 : 0 } : {}),
            ...(payload.scope ? { scope: payload.scope } : {}),
            ...(payload.convs ? { convs: payload.convs } : {}),
          },
        } : a));
        return mkStatus();
      }
      if (name === 'avatar:one-click-setup') {
        lastOneClickCalls.push(payload);
        return { ...mkStatus(), createdId: payload.avatarId || 'av1' };
      }
      return mkStatus();
    },
  };

  const page = createAvatarPage({ document, window, ipcRenderer });
  const section = () => body.children[0];
  const html = () => section().firstChild.innerHTML;
  const clickS3 = async dataset => {
    for (const fn of section().listeners.click) fn({ target: { closest: sel => (sel === '[data-s3]' ? { dataset, disabled: false } : null) } });
    for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
  };
  const clickAv = async dataset => {
    for (const fn of section().listeners.click) fn({ target: { closest: sel => (sel === '[data-av]' ? { dataset, disabled: false } : null) } });
    for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
  };
  const inputS3 = (s3In, value) => {
    for (const fn of section().listeners.input) fn({ target: { dataset: { s3In }, value }, isComposing: false });
  };

  page.open();
  for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));

  // 1) M9 + 开启前范围明细回归：开启前那一屏明确写出「将自动回复：N 个人、M 个群（名单）」；全取消后主按钮禁用，须显式勾选「将自动回复：全部私聊」才可开启
  assert.match(html(), /已选 <b class="s3-num">2<\/b> 个会话/);
  assert.match(html(), /<b>将自动回复：<\/b><span class="s3-num">1<\/span> 个人、<span class="s3-num">1<\/span> 个群（算法讨论群、李明）/, '开启前明确写出自动回复几个人几个群及具体名单');
  await clickS3({ s3: 'init-toggle-chat', id: 'g1', name: '算法讨论群', type: 'group' });
  await clickS3({ s3: 'init-toggle-chat', id: 'c1', name: '李明', type: 'user' });
  assert.match(html(), /已选 <b class="s3-num">0<\/b> 个会话/, 'M9：取消最后一个推荐会话后保持 0 个，不自动重勾');
  assert.match(html(), /当前未选定会话.*0<\/span> 个人.*0<\/span> 个群/, '空选时醒目提示 0 个人、0 个群');
  assert.match(html(), /data-s3="oneclick-go" disabled/, '未选会话且未确认全部私聊时主按钮禁用');
  await clickS3({ s3: 'init-toggle-confirm-dm' });
  assert.match(html(), /<b>将自动回复：全部私聊<\/b>/, '用户点击确认后明确展示「将自动回复：全部私聊」');
  assert.doesNotMatch(html(), /data-s3="oneclick-go" disabled/, '显式确认全部私聊后主按钮解锁');
  await clickS3({ s3: 'init-toggle-confirm-dm' });
  state.targets = { ...state.targets, people: [...state.targets.people, { id: 'c2', name: '陈工', type: 'user' }] };
  await clickS3({ s3: 'init-mode', val: 'draft' });
  assert.match(html(), /已选 <b class="s3-num">0<\/b> 个会话/, 'M9：名单刷新后依然保持用户手动清空的 0 勾选');

  // 2) H1-1 回归：老分身从未开过自动回复（autoSend.on=false, scope='dm'），含私聊 c1 和群 g1（均无 autoReply 字段）；
  //    在回复范围只给 g1 点「自动回」，c1 绝不能跟着变成 autoReply:true 或进 convs！
  state.avatars = [{
    id: 'av1', name: '老分身', tpl: 'qa', kind: 'pick', action: 'draft', enabled: true,
    targets: [
      { id: 'c1', name: '李明', type: 'user', action: 'draft' },
      { id: 'g1', name: '算法讨论群', type: 'group', action: 'draft', atOnly: true },
    ],
    owners: {}, only: [], skip: [], authorities: [], sources: [],
    permissions: F.permissionsOf({}), customRules: [], qaCards: [],
    tone: '本人原声', liveStatus: '', syncCalendar: false, roleBg: '', windowCount: 20, schedule: 'all',
    state: { code: 'on', text: '运行中' }, pending: 0, working: 0, stats: { auto: 0, model: 0 },
    backend: { account: 'auto', model: '' }, prefix: '分身', hideModel: true, persona: '', notes: '',
    examples: 0, memoryLines: 0, session: { alive: false, questions: 0 },
    autoSend: { on: false, scope: 'dm', convs: [], ackAt: 0, since: 0 },
    autoLog: [], log: [],
  }];
  page.open();
  for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));

  await clickS3({ s3: 'chat-mode', id: 'g1', val: 'auto' });
  assert.deepEqual(lastAutoCalls.at(-1).convs.map(c => c.id), ['g1'], 'H1-1：只给 g1 点自动回时，老私聊 c1 绝不被顺带开启');
  assert.equal(state.avatars[0].targets.find(t => t.id === 'c1').autoReply, false);

  // 3) H1-3 回归：「重新一键配置当前分身」保留各会话原有的 autoReply:false 与 atOnly:true，不粗暴覆盖
  await clickS3({ s3: 'open-init' });
  await clickS3({ s3: 'oneclick-go' });
  const reCfgTargets = lastOneClickCalls.at(-1).targets;
  assert.equal(reCfgTargets.find(t => t.id === 'c1').autoReply, false, 'H1-3：重新配置保留 c1 的仅拟草稿设置');
  assert.equal(reCfgTargets.find(t => t.id === 'g1').atOnly, true, 'H1-3：重新配置保留 g1 的 atOnly:true');

  // 3b) 402 复审旁路回归：dm_pick 范围且总开关关闭时，只给单个同事 c1 点「自动回」，范围必须收窄为 pick，另一同事 c2 的私聊必须被拦下！
  state.avatars[0].kind = 'dm_pick';
  state.avatars[0].autoSend = { on: false, scope: 'convs', convs: [], ackAt: 0, since: 0 };
  state.avatars[0].targets = [{ id: 'c1', name: '李明', type: 'user', action: 'draft', autoReply: false }, { id: 'g1', name: '算法讨论群', type: 'group', action: 'draft', atOnly: true, autoReply: false }];
  page.open();
  for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 0));
  await clickS3({ s3: 'chat-mode', id: 'c1', val: 'auto' });
  assert.equal(state.avatars[0].kind, 'pick', 'dm_pick 总开关关时对单人点自动回，自动收窄为 pick');
  assert.deepEqual(lastAutoCalls.at(-1).convs.map(c => c.id), ['c1']);
  assert.equal(
    F.autoSendBlock(state.avatars[0], { state: 'ready', draft: '在工位', conv: 'c2', group: false, confidence: 90, since: 100 }),
    '这个会话不在自动回复名单里',
    '未点的另一位同事 c2 私聊必须被拦下，绝不连带开启全部私聊'
  );

  // 4) H1-2 + M4 回归：全局暂停（paused=true）但分身原本 autoSend.on=true（且为旧版 scope='dm'）时，点总开关只恢复运行，不反关、不扩群
  state.paused = true;
  state.avatars[0].targets = [
    { id: 'c1', name: '李明', type: 'user', action: 'draft' },
    { id: 'g1', name: '算法讨论群', type: 'group', action: 'draft' },
  ];
  state.avatars[0].autoSend = { on: true, scope: 'dm', convs: [], ackAt: 1, since: 1 };
  lastAutoCalls.length = 0;
  lastUpdateCalls.length = 0;
  page.open();
  for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
  await clickS3({ s3: 'toggle-auto' });
  assert.equal(state.paused, false, 'M4：暂停态点总开关成功恢复运行');
  assert.equal(lastAutoCalls.length, 0, 'M4：原本已开自动回复的分身恢复后不再反向调 autoSet 关闭');
  assert.equal(lastUpdateCalls.length, 0, 'H1-2：暂停恢复绝不改写原有 targets');

  // 关掉再开总开关：旧版 pick + dm 范围仍保持 scope='dm'，不扩到群 g1
  state.avatars[0].autoSend.on = false;
  await clickS3({ s3: 'toggle-auto' });
  assert.equal(lastAutoCalls.at(-1).scope, 'dm', 'H1-2：旧版只私聊范围重开总开关后仍为 dm，不误扩到群');

  // 5) M1 + M3 回归：冷启动 dm 分身勾选群时界面自动升级 kind='dm_pick'；老 groups+remind 分身展示升级提示条并一键升为 draft
  state.avatars[0].kind = 'dm';
  state.avatars[0].targets = [];
  await clickS3({ s3: 'toggle-target', id: 'g2', name: '版本发布群', type: 'group' });
  assert.equal(lastUpdateCalls.at(-1).patch.kind, 'dm_pick', 'M1：dm 分身在界面勾选群时自动升级为 dm_pick');

  state.avatars[0].kind = 'groups';
  state.avatars[0].action = 'remind';
  await clickS3({ s3: 'subtab', val: 'scope' });
  assert.match(html(), /改为起草\/自动回复/, 'M3：老 groups+remind 分身显示明确动作升级入口');
  await clickS3({ s3: 'upgrade-action-draft' });
  assert.equal(state.avatars[0].action, 'draft');

  // 6) M5 + M6 + M7 回归：试答失败不拿旧历史冒充；保存失败不清空底部输入框与新增规则；模型报错修复按钮在新界面就地弹选择器
  await clickS3({ s3: 'subtab', val: 'overview' });
  await clickS3({ s3: 'comp-mode', val: 'try' });
  state.failTry = true;
  inputS3('quickAsk', '测试失败试答');
  await clickS3({ s3: 'quick-submit' });
  assert.match(html(), /试答未完成/, 'M5：试答失败明确提示未完成');
  assert.ok(!html().includes('上一题旧答案'), 'M5：绝不把上一题旧答案当成本题结果');

  await clickS3({ s3: 'comp-mode', val: 'teach' });
  failSave = true;
  inputS3('quickAsk', '如果有人问接口找陈工');
  await clickS3({ s3: 'quick-submit' });
  assert.match(html(), /如果有人问接口找陈工/, 'M6：保存失败时保留用户刚在底部交代框输入的文字不丢失');
  failSave = false;

  await clickAv({ av: 'fix', kind: 'open_account_card' });
  assert.equal(modelPickerOpened, 1, 'M7：新界面下 open_account_card 修复动作就地打开模型选择器');

  // 7) 真实用户走查回归：dm_pick / all 模式下左栏选中非显式 target 的私聊（如王主管 b1）并发出草稿后，
  //    会话留在左栏名册且 chatFilter 保持在 b1（显示「已确认发出」），不突然跳回全部动态把其他人的待办混进来
  state.avatars[0].kind = 'dm_pick';
  state.avatars[0].targets = [{ id: 'g1', name: '算法讨论群', type: 'group', action: 'draft', autoReply: true }];
  state.items = [
    { id: 'b1:1', avatarId: 'av1', conv: 'b1', convName: '王主管', group: false, who: '王主管', text: '报告发我', draft: '好的马上发', state: 'ready', flags: ['leader'], at: Date.now() },
    { id: 'c1:1', avatarId: 'av1', conv: 'c1', convName: '李明', group: false, who: '李明', text: '下午核对参数', draft: '四点半核对', state: 'ready', flags: [], at: Date.now() },
  ];
  page.open();
  for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 0));
  await clickS3({ s3: 'pick-chat', id: 'b1' });
  assert.ok(html().includes('报告发我') && !html().includes('下午核对参数'), '左栏过滤只显示王主管待办');
  // 模拟发出王主管草稿后：从 items 移入 log(act='sent')
  state.items = state.items.filter(i => i.conv !== 'b1');
  state.avatars[0].log = [{ at: Date.now(), itemId: 'b1:1', conv: 'b1', group: false, where: '私聊', who: '王主管', text: '报告发我', sentText: '好的马上发', act: 'sent', result: '你已发送' }];
  page.open();
  for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 0));
  assert.ok(html().includes('已确认发出') && html().includes('好的马上发'), '发出后当前会话原地展示已确认发出气泡');
  assert.ok(!html().includes('下午核对参数'), '发出后左栏焦点稳定留在王主管会话，不意外跳回全部动态');

  // 8) 真实用户走查回归：点开右上角 ⋯ 菜单后点击 data-av 菜单项（如我的说话画像 self-open），返回后菜单应已自动收起不残留悬空
  await clickS3({ s3: 'toggle-menu' });
  assert.ok(html().includes('class="s3-menu"'), '点击 ⋯ 打开下拉菜单');
  for (const fn of section().listeners.click) {
    fn({
      target: {
        closest: sel => {
          if (sel === '[data-av]' || sel === '.s3-menu [data-av]') return { dataset: { av: 'self-open' }, disabled: false };
          if (sel === '.s3-menu') return {};
          return null;
        },
      },
    });
  }
  for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 0));
  await clickAv({ av: 'self-back' });
  assert.ok(!html().includes('class="s3-menu"'), '从我的画像返回后右上角 ⋯ 菜单已自动收起不残留');

  page.destroy();
});

test('v5.6.400 老用户真实格式配置原位升级前后对比：草稿分身仍是草稿，开关、范围、名单、30条每日上限与磁盘文件零变化', async () => {
  const h = createFleetHarness();
  try {
    const fleetPath = h.service.legacy.file(ME, 'fleet.json');
    fs.mkdirSync(path.dirname(fleetPath), { recursive: true });
    // 真实 v5.6.400 落盘格式：无 permissions / tone / customRules / qaCards / schedule / windowCount / targets[].autoReply
    const legacy400Fleet = {
      version: 1,
      paused: false,
      avatars: [
        {
          id: 'vqa400', tpl: 'qa', name: '工具答疑', enabled: true, kind: 'pick', action: 'draft', atOnly: false,
          targets: [{ id: 'g1', name: '算法讨论群', type: 'group', action: 'draft' }],
          only: [{ id: 'c1', name: '李明', type: 'user' }],
          skip: [{ id: 'c2', name: '陈工', type: 'user' }],
          persona: '我发消息很短。', notes: '不确定就转我',
          authorities: [{ id: 'c1', name: '李明', type: 'user' }],
          sources: [], prefix: '工具答疑分身',
          backend: { account: 'auto', model: '', effort: '' },
          hideModel: true, createdAt: 1795000000000,
        },
        {
          id: 'vdm400', tpl: 'draft', name: '帮我起草回复', enabled: true, kind: 'all', action: 'draft', atOnly: true,
          targets: [], only: [], skip: [{ id: 'g2', name: '版本发布群', type: 'group' }],
          persona: '直接给结论。', notes: '', authorities: [], sources: [], prefix: '我的数字分身',
          backend: { account: 'auto', model: '', effort: '' },
          hideModel: true, createdAt: 1795000100000,
          autoSend: { on: true, scope: 'dm', convs: [], ackAt: 1796000000000, since: 1796000000000 },
        },
      ],
    };
    const rawBefore = JSON.stringify(legacy400Fleet, null, 2);
    fs.writeFileSync(fleetPath, rawBefore, 'utf8');

    const st = h.service.status();
    const rawAfter = fs.readFileSync(fleetPath, 'utf8');
    assert.equal(rawAfter, rawBefore, '升级后读取 status 绝不篡改老用户原有 fleet.json 落盘内容');

    const avDraft = st.avatars.find(a => a.id === 'vqa400');
    const avDmAuto = st.avatars.find(a => a.id === 'vdm400');

    // 1) 原「只拟草稿」分身（vqa400）：开关、范围、名单、上限、行为一个不变，升级后仍是只拟草稿
    assert.equal(avDraft.autoSend.on, false, '老草稿分身升级后 autoSend.on 仍为 false');
    assert.equal(avDraft.kind, 'pick');
    assert.equal(avDraft.action, 'draft');
    assert.deepEqual(avDraft.targets.map(t => ({ id: t.id, action: t.action, autoReply: t.autoReply })), [{ id: 'g1', action: 'draft', autoReply: undefined }]);
    assert.deepEqual(avDraft.only.map(x => x.id), ['c1']);
    assert.deepEqual(avDraft.skip.map(x => x.id), ['c2']);
    assert.deepEqual(avDraft.authorities.map(x => x.id), ['c1']);
    assert.equal(avDraft.permissions.dailyCap, 30, '老用户未配 permissions 时严格沿用 400 的每日 30 条上限，绝不静默变成 50');
    assert.equal(avDraft.permissions.minConf, 60, '老用户未配 permissions 时严格沿用 400 的 60 分把握阈值');
    assert.equal(
      F.autoSendBlock(avDraft, { state: 'ready', draft: '在设置里导出', conv: 'g1', group: true, confidence: 95, since: 1797000000000 }),
      '没开自动回复',
      '原只拟草稿分身升级后收到消息绝不自动外发'
    );

    // 2) 原「只对私聊开自动回复」分身（vdm400）：仍只发私聊、不发群，且第 30 条达上限拦截（不是 50 条）
    assert.equal(avDmAuto.autoSend.on, true);
    assert.equal(avDmAuto.autoSend.scope, 'dm');
    assert.equal(avDmAuto.kind, 'all');
    assert.equal(avDmAuto.atOnly, true);
    assert.deepEqual(avDmAuto.skip.map(x => x.id), ['g2']);
    assert.equal(avDmAuto.permissions.dailyCap, 30, '老自动回复分身每日上限仍保持 30 条');
    assert.equal(avDmAuto.permissions.minConf, 60, '老自动回复分身最低把握度仍保持 60 分');
    assert.equal(
      F.autoSendBlock(avDmAuto, { state: 'ready', draft: '已同步文档', conv: 'g1', group: true, confidence: 92, since: 1797000000000 }),
      '只对私聊自动回复，群消息留给你确认'
    );
    assert.equal(
      F.autoSendBlock(avDmAuto, { state: 'ready', draft: '下午四点在工位', conv: 'c1', group: false, confidence: 65, since: 1797000000000 }, { sentToday: 29 }),
      '',
      '65 分（≥60）且今日已发 29 条（<30）时正常放行私聊'
    );
    assert.match(
      F.autoSendBlock(avDmAuto, { state: 'ready', draft: '下午四点在工位', conv: 'c1', group: false, confidence: 90, since: 1797000000000 }, { sentToday: 30 }),
      /今天已自动发了 30 条，到上限了/,
      '满 30 条立即按旧版上限拦停转人工确认'
    );
  } finally {
    h.cleanup();
  }
});

test('权限护栏（上级转草稿 / 应承转草稿）：默认双开、关闭时界面即时与持久展示后果提示、未识别职级按普通同事处理', async () => {
  const h = createFleetHarness();
  const { document, window, body } = fakeDomWithStorage();
  try {
    // 1) 新建与老分身默认均开启 leaderDraft 与 commitHold
    assert.equal(F.DEFAULT_PERMISSIONS.leaderDraft, true);
    assert.equal(F.DEFAULT_PERMISSIONS.commitHold, true);
    const created = await h.service.oneClickSetup({ expectedOwner: ME, targets: [{ id: 'g1', name: '算法讨论群', type: 'group' }], autoReply: true });
    await h.settle();
    const av0 = created.avatars[0];
    assert.equal(av0.permissions.leaderDraft, true, '一键开启后上级转草稿护栏默认开启');
    assert.equal(av0.permissions.commitHold, true, '一键开启后应承转草稿护栏默认开启');

    // 2) 职级识别口径核验：未识别出职级（无职位或非标准头衔）且未手动标记时，按普通同事处理；手动标为上级或识别出高职级后按上级保护
    const titlesPath = h.service.legacy.file(ME, 'titles.json');
    fs.mkdirSync(path.dirname(titlesPath), { recursive: true });
    fs.writeFileSync(titlesPath, JSON.stringify({
      [ME]: { title: '高级工程师', at: Date.now() },
      c_unknown: { title: '项目接口人', at: Date.now() }, // 无法识别职级高低
      c_empty: { title: '', at: Date.now() },             // 通讯录未返回职位
      c_senior: { title: '资深技术专家', at: Date.now() }, // 高于本人高级工程师
    }), 'utf8');
    const roster = h.service.legacy.roster(ME);
    assert.equal(Boolean(roster.people.c_unknown?.protected), false, '识别不出职级且未手动标记时按普通同事处理');
    assert.equal(Boolean(roster.people.c_empty?.protected), false, '职位为空且未手动标记时按普通同事处理');
    assert.deepEqual(R.decide({ conv: 'c_unknown', account: 'c_unknown', group: false, text: '参数核对一下' }, roster).flags, []);
    assert.equal(Boolean(roster.people.c_senior?.protected), true, '识别出高于本人的职级自动按上级保护');
    assert.ok(R.decide({ conv: 'c_senior', account: 'c_senior', group: false, text: '参数核对一下' }, roster).flags.includes('leader'));
    // 手动将识别不出职级的对象「标为上级」后立即获得上级保护
    h.service.setLeader({ account: 'c_unknown', name: '接口同事', leader: true });
    assert.ok(R.decide({ conv: 'c_unknown', account: 'c_unknown', group: false, text: '参数核对一下' }, h.service.legacy.roster(ME)).flags.includes('leader'));

    // 3) 界面关闭护栏时的后果提示核验
    const ipcRenderer = {
      on() {}, removeListener() {},
      invoke: async (name, payload) => {
        if (name === 'avatar:status') return h.service.status();
        if (name === 'avatar:targets') return h.service.targets();
        if (name === 'avatar:update') return h.service.update(payload.avatarId, payload.patch);
        return h.service.status();
      },
    };
    const page = createAvatarPage({ document, window, ipcRenderer });
    const section = () => body.children[0];
    const html = () => section().firstChild.innerHTML;
    const clickS3 = async dataset => {
      for (const fn of section().listeners.click) fn({ target: { closest: sel => (sel === '[data-s3]' ? { dataset, disabled: false } : null) } });
      for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
    };
    page.open();
    for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
    await clickS3({ s3: 'subtab', val: 'perm' });
    assert.match(html(), /未识别出职级且未手动标记时按普通同事处理/, '界面写明未识别出职级时的处理规则');
    assert.match(html(), /aria-checked="true" data-s3="perm-sw" data-key="leaderDraft"/);
    assert.match(html(), /aria-checked="true" data-s3="perm-sw" data-key="commitHold"/);

    await clickS3({ s3: 'perm-sw', key: 'leaderDraft' });
    assert.match(html(), /后果提示：已关闭上级转草稿护栏/, '关闭上级转草稿时顶部即时弹出后果提示');
    assert.match(html(), /后果提示：已关闭上级保护，分身将可能对上级私聊及含上级群聊直接自动发言/, '关闭状态下该行持久展示醒目后果警示');

    await clickS3({ s3: 'perm-sw', key: 'commitHold' });
    assert.match(html(), /后果提示：已关闭应承拦截护栏/, '关闭应承转草稿时顶部即时弹出后果提示');
    assert.match(html(), /后果提示：已关闭应承拦截，草稿中含“没问题我来 \/ 今天给”等排期与承诺语句也将直接外发/, '关闭状态下应承行持久展示醒目后果警示');

    page.destroy();
  } finally {
    h.cleanup();
  }
});
