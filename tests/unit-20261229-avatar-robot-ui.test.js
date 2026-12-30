'use strict';
// 公司 HUB-H · 机器人分身界面（S3 新版 + 旧版）全链路单元测试：
// 覆盖：新建双身份选择与存量身份锁死、零预选群与网关群+同步群合并（含 # 尾缀群 ID）、
// 未绑定/未选群保存停用配置、已绑定断开可启用但禁发送、确认机器人名称（enabled:true + confirmRobotBind + expectedBindingKey）、
// 已绑定未确认旧分身先停后开、普通改配置不隐式带确认字段、人和群全带 expectedOwner、
// S3 真实表单保存（名称/角色/职责切页签防丢/可提问成员 botAudience+botMembers/问答卡）、
// 资料来源仅限 .md/.txt/.csv/.json (<=2MB, 禁目录)、试答仅示例或手填、
// 硬禁用私人画像/日历/本人风格/群历史抽取/纠偏改配/转交/会话跳转/附件/撤回/私人模型/批量发机器人稿（允许批量忽略与清理提醒）、
// 审批发送不说已送达、新旧界面切换与存量个人号回归保护。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const F = require('../core/avatar/fleet-rules');
const Bot = require('../renderer/avatar-robot');
const { createAvatarPage } = require('../renderer/avatar-page');

const OWNER = 'u_owner_01';

test('机器人审批只渲染标题、强调和行内代码，不激活链接，也不执行群友提供的 HTML', () => {
  const esc = v => v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const text = '# 公告\n**入口** `下一步`\n**<img src=x>** [说明](https://example.invalid)';
  assert.equal(Bot.replyPreview(text, esc), '<strong>公告</strong>\n<strong>入口</strong> <code>下一步</code>\n<strong>&lt;img src=x&gt;</strong> [说明](https://example.invalid)');
  assert.equal(Bot.replyPreview('1 * 2 **未闭合', esc), '1 * 2 **未闭合');
});

function fakeDom() {
  const store = new Map();
  const el = tag => {
    const node = {
      tagName: tag.toUpperCase(),
      hidden: false,
      style: {},
      dataset: {},
      children: [],
      listeners: {},
      html: '',
      value: '',
      checked: false,
      disabled: false,
      classList: {
        set: new Set(),
        add(c) { this.set.add(c); },
        remove(c) { this.set.delete(c); },
        contains(c) { return this.set.has(c); },
        [Symbol.iterator]() { return this.set.values(); },
      },
      setAttribute() {},
      getAttribute() { return null; },
      blur() {},
      addEventListener(type, fn) { (node.listeners[type] ||= []).push(fn); },
      querySelectorAll: () => [],
      querySelector: () => null,
      append(child) { node.children.push(child); },
      remove() {},
      getBoundingClientRect: () => ({ width: 0, height: 0, right: 0, bottom: 0 }),
      contains: () => false,
    };
    Object.defineProperty(node, 'innerHTML', {
      get: () => node.html,
      set: v => {
        node.html = String(v ?? '');
        if (/^<div class="avx-root">/.test(node.html)) node.firstChild = el('div');
      },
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

function createRobotUiHarness(init = {}) {
  const { document, window, body } = fakeDom();
  const ipcCalls = [];
  let idSeq = 0;

  const state = {
    available: true,
    owner: init.owner ?? OWNER,
    login: { ok: true, uid: init.owner ?? OWNER },
    paused: false,
    preflight: { welink: { ok: true, state: 'online' }, agent: { ok: true, label: '内部模型 GLM-5' } },
    robot: init.robot ?? {
      bound: true,
      connected: true,
      name: '小禾助手',
      reason: '',
      bindingKey: 'rk-xiaohe-001',
      groups: [
        { id: 'gw_group_1#', name: '网关可见试点群1', type: 'group' },
      ],
    },
    avatars: (init.avatars || []).map(a => ({ ...a })),
    items: (init.items || []).map(i => ({ ...i })),
    externalItems: (init.externalItems || []).map(x => ({ ...x })),
    targets: init.targets ?? {
      owner: init.owner ?? OWNER,
      ready: true,
      groups: [
        { id: 'sync_group_2#', name: '本机同步研发群2', type: 'group', atMe: 3 },
        { id: 'gw_group_1#', name: '网关可见试点群1', type: 'group', atMe: 1 },
      ],
      people: [
        { id: 'u_colleague_1', name: '李明', type: 'user' },
        { id: 'u_boss_1', name: '王主管', type: 'user', leader: true },
      ],
      suggested: [
        { id: 'sync_group_2#', name: '本机同步研发群2', type: 'group' },
      ],
    },
    pickSources: init.pickSources || [],
  };

  const applyBackendPatchSim = (av, patch) => {
    const base = F.applyPatch(av, patch);
    // 模拟后端对机器人新增字段的持久化（identity 在创建后锁死不可改）
    const out = { ...av, ...base, identity: av.identity };
    if ('botAudience' in patch) out.botAudience = patch.botAudience;
    if ('botMembers' in patch) out.botMembers = patch.botMembers;
    if ('enabled' in patch) out.enabled = patch.enabled !== false;
    if (patch.confirmRobotBind === true && patch.enabled === true) {
      out.bindingKey = patch.expectedBindingKey || state.robot?.bindingKey || '';
      out.confirmNeeded = false;
      out.botIssue = '';
    }
    // 模拟后端约定：权限收紧、群或可提问人变更需重新开自动
    const scopeOrPermChanged = ('targets' in patch) || ('botAudience' in patch) || ('botMembers' in patch);
    if (out.identity === 'bot' && scopeOrPermChanged && out.autoSend?.on) {
      out.autoSend = { ...out.autoSend, on: false };
    }
    return out;
  };

  const statusPayload = () => ({
    ok: true,
    available: state.available,
    owner: state.owner,
    login: state.login,
    paused: state.paused,
    preflight: state.preflight,
    robot: state.robot,
    avatars: state.avatars.map(a => ({
      stats: { read: 0, model: 0, ready: 0, remind: 0, sent: 0, auto: 0 },
      autoLog: [],
      log: [],
      sources: [],
      qaCards: [],
      customRules: [],
      authorities: [],
      only: [],
      skip: [],
      targets: [],
      backend: { account: 'auto', model: '' },
      session: { id: '', alive: false, questions: 0 },
      state: { code: a.enabled === false ? 'off' : 'on', text: a.enabled === false ? '已停用' : '运行中' },
      ...a,
    })),
    items: state.items,
    externalItems: state.externalItems,
    backends: { rows: [{ id: 'auto', label: '自动选择', usable: true, models: ['GLM-5'] }] },
  });

  const ipcRenderer = {
    listeners: {},
    on(ch, fn) { (this.listeners[ch] ||= []).push(fn); },
    removeListener() {},
    invoke: async (name, payload = {}) => {
      ipcCalls.push([name, JSON.parse(JSON.stringify(payload))]);
      if (typeof init.onInvoke === 'function') {
        const res = await init.onInvoke(name, payload, state, statusPayload);
        if (res !== undefined) return res;
      }
      if (name === 'avatar:status' || name === 'avatar:recheck') return statusPayload();
      if (name === 'avatar:pause-all') {
        state.paused = payload.paused !== false;
        return statusPayload();
      }
      if (name === 'avatar:targets') return state.targets;
      if (name === 'company-assistant:status') return { ok: true, auth: { state: 'online' } };
      if (name === 'avatar:create') {
        const createdId = `av_bot_${++idSeq}`;
        const newAv = {
          id: createdId,
          identity: payload.identity === 'bot' ? 'bot' : 'personal',
          tpl: payload.tpl || 'blank',
          name: payload.name || '分身',
          enabled: payload.enabled !== false,
          kind: payload.kind || 'pick',
          action: payload.action || 'draft',
          atOnly: payload.atOnly !== false,
          targets: payload.targets || [],
          only: payload.only || [],
          skip: payload.skip || [],
          authorities: [],
          sources: [],
          qaCards: [],
          customRules: [],
          botAudience: payload.botAudience || 'owner',
          botMembers: payload.botMembers || [],
          bindingKey: payload.confirmRobotBind ? (payload.expectedBindingKey || '') : '',
          roleBg: payload.roleBg || '',
          persona: payload.persona || '',
          tone: payload.tone || '干练专业',
          liveStatus: payload.liveStatus || '',
          syncCalendar: Boolean(payload.syncCalendar),
          windowCount: payload.windowCount || 20,
          schedule: payload.schedule || 'all',
          prefix: payload.prefix || '群助手',
          hideModel: payload.hideModel !== false,
          permissions: F.permissionsOf({ permissions: payload.permissions || {} }),
          autoSend: { on: false, scope: 'convs', convs: [] },
          botIssue: payload.identity === 'bot' && !state.robot?.bound ? '尚未绑定 WeLink 机器人' : '',
        };
        state.avatars.push(newAv);
        return { ...statusPayload(), createdId };
      }
      if (name === 'avatar:update') {
        const idx = state.avatars.findIndex(a => a.id === payload.avatarId);
        if (idx < 0) return { ok: false, error: '找不到分身' };
        state.avatars[idx] = applyBackendPatchSim(state.avatars[idx], payload.patch || {});
        return statusPayload();
      }
      if (name === 'avatar:auto-send') {
        const idx = state.avatars.findIndex(a => a.id === payload.avatarId);
        if (idx < 0) return { ok: false, error: '找不到分身' };
        const av = state.avatars[idx];
        av.autoSend = payload.on
          ? { on: true, scope: payload.scope || 'convs', convs: payload.convs || [], since: Date.now() }
          : { ...(av.autoSend || {}), on: false };
        return statusPayload();
      }
      if (name === 'avatar:send') {
        state.items = state.items.filter(i => !(i.avatarId === payload.avatarId && i.id === payload.itemId));
        return { ...statusPayload(), ok: true, canRecall: true };
      }
      if (name === 'avatar:finish-many') {
        if (payload.action === 'send') {
          const hasBot = (payload.items || []).some(it => {
            const av = state.avatars.find(a => a.id === it.avatarId);
            return av?.identity === 'bot';
          });
          if (hasBot) return { ok: false, error: '后端拒绝批量发送机器人草稿' };
        }
        const set = new Set((payload.items || []).map(x => `${x.avatarId}|${x.itemId}`));
        state.items = state.items.filter(i => !set.has(`${i.avatarId}|${i.id}`));
        return {
          ...statusPayload(),
          ok: true,
          succeeded: set.size,
          results: (payload.items || []).map(x => ({ avatarId: x.avatarId, itemId: x.itemId, ok: true })),
        };
      }
      if (name === 'avatar:clear-reminds') {
        const idSet = new Set(payload.itemIds || []);
        state.items = state.items.filter(i => !(i.avatarId === payload.avatarId && i.state === 'remind' && idSet.has(i.id)));
        return { ...statusPayload(), ok: true, cleared: idSet.size };
      }
      if (name === 'avatar:pick-source') {
        if (Array.isArray(state.pickSources) && state.pickSources.length > 1) {
          return { ok: true, sources: state.pickSources };
        }
        return { ok: true, source: state.pickSources[0] || null };
      }
      if (name === 'avatar:tryout-run') {
        return {
          ok: true,
          result: {
            id: `try_${++idSeq}`,
            at: Date.now(),
            question: payload.question,
            action: 'draft',
            answer: '本群共享规范文档位于项目 Wiki 首页。',
            confidence: 88,
            basis: ['群共享 FAQ.md'],
          },
        };
      }
      if (name === 'avatar:tryout-samples') {
        return { ok: true, samples: [{ id: 's_dm_1', kind: 'dm', question: '私聊样本题' }], history: [] };
      }
      if (name === 'avatar:corrections-list') {
        return { ok: true, cards: [], examplesCount: 0, persona: '', memoryLines: 0 };
      }
      return { ...statusPayload(), ok: true };
    },
  };

  const page = createAvatarPage({ document, window, ipcRenderer, legacyUi: init.legacyUi });
  const section = () => body.children.find(c => c.id === 'avatar-page');
  const html = () => section()?.firstChild?.innerHTML || '';
  const flush = async () => {
    for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
  };

  const clickS3 = async (dataset) => {
    const btn = { dataset, disabled: false, closest: sel => (sel === '[data-s3]' ? btn : null) };
    for (const fn of section().listeners.click || []) {
      fn({ target: { closest: sel => (sel === '[data-s3]' ? btn : null) }, stopPropagation() {} });
    }
    await flush();
  };

  const clickAv = async (dataset, extraClass = '') => {
    const btn = {
      dataset,
      disabled: false,
      classList: { contains: c => c === extraClass },
      closest: sel => (sel === '[data-av]' ? btn : null),
    };
    for (const fn of section().listeners.click || []) {
      fn({ target: { closest: sel => (sel === '[data-av]' ? btn : null) }, stopPropagation() {} });
    }
    await flush();
  };

  const inputS3 = async (key, value) => {
    const target = { dataset: { s3In: key }, value, tagName: 'INPUT' };
    for (const fn of section().listeners.input || []) fn({ target, isComposing: false });
    await flush();
  };

  const keydownS3 = async (key, eventKey = 'Enter') => {
    const target = { dataset: { s3In: key }, tagName: 'INPUT' };
    for (const fn of section().listeners.keydown || []) {
      fn({ key: eventKey, isComposing: false, target, preventDefault() {} });
    }
    await flush();
  };

  const changeS3 = async (dataset, value) => {
    const target = { dataset, value, tagName: 'INPUT' };
    for (const fn of section().listeners.change || []) fn({ target });
    await flush();
  };

  const inputLegacy = async (dataset, value) => {
    const target = { dataset, value, tagName: 'INPUT', blur() {} };
    for (const fn of section().listeners.input || []) fn({ target, isComposing: false });
    await flush();
  };

  const changeLegacy = async (dataset, value, checked = false) => {
    const target = { dataset, value, checked, tagName: 'INPUT', blur() {} };
    for (const fn of section().listeners.change || []) fn({ target });
    await flush();
  };

  return { page, state, ipcCalls, html, flush, clickS3, clickAv, inputS3, keydownS3, changeS3, inputLegacy, changeLegacy };
}

test('1. 新建双身份、零预选群、合并网关群与同步群（保留 # 尾缀）、新建启用必带 confirmRobotBind + expectedBindingKey 且不走 one-click-setup', async () => {
  const h = createRobotUiHarness();
  try {
    h.page.open();
    await h.flush();

    // 默认首次打开为个人号新建面板，会预选推荐群和联系人
    assert.match(h.html(), /data-s3="init-identity" data-val="personal"/);
    assert.match(h.html(), /data-s3="init-identity" data-val="bot"/);

    // 切换到「机器人分身」
    await h.clickS3({ s3: 'init-identity', val: 'bot' });
    const botInitHtml = h.html();
    assert.match(botInitHtml, /创建群聊机器人分身/);
    assert.match(botInitHtml, /将机器人拉入所选群，群成员从名单里 @它才会收到/);
    // 严格 0 预选群、0 私聊联系人
    assert.match(botInitHtml, /已选 0 个群/);
    assert.doesNotMatch(botInitHtml, /李明/, '机器人选群列表严禁出现私聊联系人');
    assert.doesNotMatch(botInitHtml, /王主管/, '机器人选群列表严禁出现私聊上级');
    // 合并去重：同时包含 robot.groups (gw_group_1#) 与 targets.groups (sync_group_2#)，不拿 robot.groups 当白名单
    assert.match(botInitHtml, /data-id="gw_group_1#"/);
    assert.match(botInitHtml, /data-id="sync_group_2#"/);

    // 未选群或未勾选确认机器人名称前，「确认并创建启用」处于 disabled，而「保存停用配置」可用
    assert.match(botInitHtml, /data-s3="bot-create-enable" disabled/);
    assert.doesNotMatch(botInitHtml, /data-s3="bot-create-disabled" disabled/);

    // 填写 S3 新建真实表单：名称、角色职责、勾选带 # 尾缀的同步群、设置可提问成员、勾选确认机器人名称
    await h.inputS3('botInitName', '研发答疑机器人');
    await h.inputS3('botInitRoleBg', '负责研发群构建与提测FAQ答疑');
    await h.clickS3({ s3: 'bot-init-toggle-group', id: 'sync_group_2#', name: '本机同步研发群2' });
    await h.clickS3({ s3: 'bot-init-audience', val: 'selected' });
    await h.inputS3('botInitMemberInput', '陈工 c009988');
    await h.clickS3({ s3: 'bot-init-add-member' });
    await h.clickS3({ s3: 'bot-init-confirm-bind' });

    assert.doesNotMatch(h.html(), /data-s3="bot-create-enable" disabled/);
    await h.clickS3({ s3: 'bot-create-enable' });

    // 断言绝不走 avatar:one-click-setup，必须走 avatar:create
    assert.equal(h.ipcCalls.some(([ch]) => ch === 'avatar:one-click-setup'), false, '机器人严禁调 one-click-setup');
    const createCall = h.ipcCalls.find(([ch]) => ch === 'avatar:create');
    assert.ok(createCall, '应调用 avatar:create');
    const p = createCall[1];
    assert.equal(p.expectedOwner, OWNER);
    assert.equal(p.identity, 'bot');
    assert.equal(p.enabled, true);
    assert.equal(p.confirmRobotBind, true);
    assert.equal(p.expectedBindingKey, 'rk-xiaohe-001');
    assert.equal(p.kind, 'pick');
    assert.equal(p.atOnly, true);
    assert.equal(p.name, '研发答疑机器人');
    assert.equal(p.roleBg, '负责研发群构建与提测FAQ答疑');
    assert.equal(p.syncCalendar, false);
    assert.equal(p.permissions.autoText, false, '机器人分身默认不自动直发');
    assert.equal(p.permissions.readSkills, false);
    assert.deepEqual(p.targets.map(t => ({ id: t.id, type: t.type, atOnly: t.atOnly })), [
      { id: 'sync_group_2#', type: 'group', atOnly: true },
    ]);
    assert.equal(p.botAudience, 'selected');
    assert.deepEqual(p.botMembers, [{ id: 'c009988', name: '陈工', type: 'user' }]);
    assert.deepEqual(p.only, [], '个人号 only 字段不得被污染');
  } finally {
    h.page.destroy();
  }
});

test('2. 未绑定且未选群可创建保存停用配置（不传 confirmRobotBind）；已绑定但断开也能确认启用（只禁发送）；旧未确认分身须先停后开', async () => {
  // 2A: 未绑定、未选群创建停用配置
  const hUnbound = createRobotUiHarness({
    robot: { bound: false, connected: false, name: '', reason: '尚未绑定员工助手', bindingKey: '', groups: [] },
  });
  try {
    hUnbound.page.open();
    await hUnbound.flush();
    await hUnbound.clickS3({ s3: 'init-identity', val: 'bot' });
    await hUnbound.inputS3('botInitName', '预配试点机器人');
    await hUnbound.clickS3({ s3: 'bot-create-disabled' });

    const createCall = hUnbound.ipcCalls.find(([ch]) => ch === 'avatar:create');
    assert.ok(createCall, '未绑定未选群应允许创建停用配置');
    assert.equal(createCall[1].identity, 'bot');
    assert.equal(createCall[1].enabled, false);
    assert.deepEqual(createCall[1].targets, []);
    assert.equal('confirmRobotBind' in createCall[1], false, '保存停用配置不得传 confirmRobotBind');
    assert.equal('expectedBindingKey' in createCall[1], false, '保存停用配置不得传 expectedBindingKey');
    assert.match(hUnbound.html(), /机器人分身已停用/);

    // 绑定恢复为「已绑定但当前断开连接（connected: false）」+ 选群后可启用
    hUnbound.state.robot = {
      bound: true,
      connected: false,
      name: '鲁班测试助手',
      reason: '网关休眠待重连',
      bindingKey: 'rk-luban-77',
      groups: [],
    };
    await hUnbound.clickS3({ s3: 'subtab', val: 'scope' });
    await hUnbound.clickS3({ s3: 'toggle-target', id: 'sync_group_2#', name: '本机同步研发群2', type: 'group' });

    // 普通选群保存绝不隐式带 confirmRobotBind
    const pickUpdate = hUnbound.ipcCalls.filter(([ch]) => ch === 'avatar:update').at(-1)[1];
    assert.equal(pickUpdate.expectedOwner, OWNER);
    assert.equal('confirmRobotBind' in pickUpdate.patch, false);
    assert.equal('expectedBindingKey' in pickUpdate.patch, false);

    // 点击横幅「确认并启用」-> 弹确认框 -> 确认后启用（尽管 connected === false）
    await hUnbound.clickS3({ s3: 'bot-enable-open' });
    assert.match(hUnbound.html(), /确认关联机器人「鲁班测试助手」并启用/);
    await hUnbound.clickAv({ av: 'confirm-yes' });

    const enableUpdate = hUnbound.ipcCalls.filter(([ch]) => ch === 'avatar:update').at(-1)[1];
    assert.equal(enableUpdate.expectedOwner, OWNER);
    assert.deepEqual(enableUpdate.patch, {
      enabled: true,
      confirmRobotBind: true,
      expectedBindingKey: 'rk-luban-77',
      expectedGroupIds: ['sync_group_2#'],
    });
    assert.equal(hUnbound.state.avatars[0].enabled, true, '已绑定且断开时也应成功启用');

    // 但断开期间待审草稿严禁发送！
    hUnbound.state.items.push({
      id: 'item_disc_1',
      avatarId: hUnbound.state.avatars[0].id,
      identity: 'bot',
      conv: 'sync_group_2#',
      convName: '本机同步研发群2',
      group: true,
      who: '李明',
      text: '@鲁班测试助手 请问构建脚本在哪？',
      state: 'ready',
      action: 'draft',
      draft: '在 scripts 目录下。',
      at: Date.now(),
    });
    await hUnbound.clickS3({ s3: 'subtab', val: 'overview' });
    assert.match(hUnbound.html(), /data-bot-send-blocked="1"/);
    // 即使强行触发 send 事件，前端也必须拦截不发 IPC
    const sendCountBefore = hUnbound.ipcCalls.filter(([ch]) => ch === 'avatar:send').length;
    await hUnbound.clickAv({ av: 'send', a: hUnbound.state.avatars[0].id, i: 'item_disc_1', key: `${hUnbound.state.avatars[0].id}|item_disc_1` });
    assert.equal(hUnbound.ipcCalls.filter(([ch]) => ch === 'avatar:send').length, sendCountBefore, '断开连接时前端必须硬阻断发送');
  } finally {
    hUnbound.page.destroy();
  }

  // 2B: 已绑定未确认的旧分身 / 更换绑定后须「先停后开」
  const hRebind = createRobotUiHarness({
    avatars: [{
      id: 'av_old_bot',
      identity: 'bot',
      name: '旧机器人分身',
      enabled: true,
      kind: 'pick',
      action: 'draft',
      atOnly: true,
      bindingKey: 'rk-old-key',
      botIssue: '机器人绑定已更换，请先停用后重新确认开启',
      targets: [{ id: 'gw_group_1#', name: '网关可见试点群1', type: 'group', action: 'draft', atOnly: true }],
    }],
  });
  try {
    hRebind.page.open();
    await hRebind.flush();
    assert.match(hRebind.html(), /data-bot-banner="rebind"/);
    assert.match(hRebind.html(), /先停用分身/);

    // 第一步：先停用
    await hRebind.clickS3({ s3: 'bot-stop' });
    const stopPatch = hRebind.ipcCalls.filter(([ch]) => ch === 'avatar:update').at(-1)[1].patch;
    assert.equal(stopPatch.enabled, false);
    assert.equal('confirmRobotBind' in stopPatch, false);

    // 停用后模拟后端清除旧告警进入待确认启用态，第二步：确认新机器人名称并启用
    hRebind.state.avatars[0].botIssue = '';
    await hRebind.clickS3({ s3: 'bot-enable-open' });
    await hRebind.clickAv({ av: 'confirm-yes' });
    const startPatch = hRebind.ipcCalls.filter(([ch]) => ch === 'avatar:update').at(-1)[1].patch;
    assert.deepEqual(startPatch, {
      enabled: true,
      confirmRobotBind: true,
      expectedBindingKey: 'rk-xiaohe-001',
      expectedGroupIds: ['gw_group_1#'],
    });
  } finally {
    hRebind.page.destroy();
  }
});

test('3. S3 真实表单保存与切页签防丢、普通改配置不带 confirmRobotBind、存量身份不可篡改', async () => {
  const h = createRobotUiHarness({
    avatars: [
      {
        id: 'av_personal_1',
        // 存量旧数据无 identity 字段 -> 默认视为 personal 且锁死
        tpl: 'draft',
        name: '我的个人分身',
        enabled: true,
        kind: 'pick',
        action: 'draft',
        targets: [{ id: 'u_colleague_1', name: '李明', type: 'user', action: 'draft', autoReply: false }],
      },
      {
        id: 'av_bot_1',
        identity: 'bot',
        name: '试点群机器人',
        enabled: true,
        kind: 'pick',
        action: 'draft',
        atOnly: true,
        bindingKey: 'rk-xiaohe-001',
        targets: [{ id: 'gw_group_1#', name: '网关可见试点群1', type: 'group', action: 'draft', atOnly: true }],
        botAudience: 'owner',
        botMembers: [],
      },
    ],
  });
  try {
    h.page.open();
    await h.flush();

    // 存量个人号打开编辑面板：身份锁定为 personal，不出现身份切换按钮
    await h.clickS3({ s3: 'open-init' });
    assert.match(h.html(), /data-s3-identity-locked="personal"/);
    assert.doesNotMatch(h.html(), /data-s3="init-identity"/, '编辑存量分身时严禁出现身份切换按钮');
    await h.clickS3({ s3: 'close-init' });

    // 切换到机器人分身
    await h.changeS3({ s3Chg: 'switch-av' }, 'av_bot_1');
    assert.match(h.html(), /data-s3-identity="bot"/);

    // 1) 回复范围页：切换 botAudience + 从通讯录选人 + 手填成员 -> 真实保存且不带 confirmRobotBind
    await h.clickS3({ s3: 'subtab', val: 'scope' });
    await h.clickS3({ s3: 'bot-set-audience', val: 'selected' });
    await h.changeS3({ s3Chg: 'bot-pick-member' }, 'u_colleague_1');
    await h.inputS3('botMemberInput', '赵敏 z005566');
    await h.clickS3({ s3: 'bot-add-member' });

    assert.equal(h.state.avatars[1].botAudience, 'selected');
    assert.deepEqual(h.state.avatars[1].botMembers, [
      { id: 'u_colleague_1', name: '李明', type: 'user' },
      { id: 'z005566', name: '赵敏', type: 'user' },
    ]);

    // 2) 角色与规则页：修改机器人分身名称、前缀、口吻、角色说明并点保存
    await h.clickS3({ s3: 'subtab', val: 'custom' });
    assert.doesNotMatch(h.html(), /本人原声/, '机器人口吻严禁出现本人原声');
    await h.inputS3('botName', '架构评审群助手');
    await h.inputS3('prefix', '评审助手');
    await h.inputS3('persona', '仅依据本群架构规范文档回答问题');
    await h.clickS3({ s3: 'save-persona' });
    assert.equal(h.state.avatars[1].name, '架构评审群助手');
    assert.equal(h.state.avatars[1].prefix, '评审助手');
    assert.equal(h.state.avatars[1].persona, '仅依据本群架构规范文档回答问题');

    // 3) 群共享资料页：填写 roleBg 后未点保存按钮，直接切换子页签 -> 自动保存防丢！同时支持切换上下文窗口与保存问答卡
    await h.clickS3({ s3: 'subtab', val: 'ctx' });
    assert.match(h.html(), /只参考本群已发出的机器人回答和对应问题/);
    await h.inputS3('roleBg', '负责架构群每周提单模板与准入检查答疑');
    // 直接切到权限页触发 flushPendingDraftInputs
    await h.clickS3({ s3: 'subtab', val: 'perm' });
    assert.equal(h.state.avatars[1].roleBg, '负责架构群每周提单模板与准入检查答疑', '切页签必须自动落盘未失焦的表单草稿');

    // 回到群共享资料页添加标准问答卡并切换窗口为 50 条
    await h.clickS3({ s3: 'subtab', val: 'ctx' });
    await h.clickS3({ s3: 'set-win', val: '50' });
    assert.equal(h.state.avatars[1].windowCount, 50);
    await h.clickS3({ s3: 'toggle-qa-add' });
    await h.inputS3('newQaQ', '准入检查清单在哪？');
    await h.inputS3('newQaA', '请查看群置顶的 release-checklist.md 第一节。');
    await h.clickS3({ s3: 'add-qa-save' });
    assert.equal(h.state.avatars[1].qaCards.length, 1);
    assert.equal(h.state.avatars[1].qaCards[0].q, '准入检查清单在哪？');

    // 核验上述全部普通改配置的 avatar:update 请求：全部携带 expectedOwner，且 0 次隐式带 confirmRobotBind / expectedBindingKey / identity
    const updates = h.ipcCalls.filter(([ch]) => ch === 'avatar:update');
    assert.ok(updates.length >= 6);
    for (const [, req] of updates) {
      assert.equal(req.expectedOwner, OWNER);
      assert.equal('identity' in req.patch, false, '任何 update 不得携带 identity');
      assert.equal('confirmRobotBind' in req.patch, false, '普通改配置绝不得隐式传 confirmRobotBind');
      assert.equal('expectedBindingKey' in req.patch, false, '普通改配置绝不得隐式传 expectedBindingKey');
    }
  } finally {
    h.page.destroy();
  }
});

test('4. 资料来源仅限 .md/.txt/.csv/.json (<=2MB, 禁目录)，试答只用示例或手填，私人能力与纠正改配撤回附件会话跳转全禁用', async () => {
  const h = createRobotUiHarness({
    avatars: [{
      id: 'av_bot_strict',
      identity: 'bot',
      name: '严格隔离机器人',
      enabled: true,
      kind: 'pick',
      action: 'draft',
      atOnly: true,
      bindingKey: 'rk-xiaohe-001',
      targets: [{ id: 'gw_group_1#', name: '网关可见试点群1', type: 'group', action: 'draft', atOnly: true }],
      autoLog: [{ at: Date.now() - 5000, conv: 'gw_group_1#', group: true, where: '网关可见试点群1', who: '李明', incoming: '@小禾助手 你好', text: '你好', canRecall: true, itemId: 'sent_1' }],
    }],
    items: [{
      id: 'it_bot_1',
      avatarId: 'av_bot_strict',
      identity: 'bot',
      conv: 'gw_group_1#',
      convName: '网关可见试点群1',
      group: true,
      who: '李明',
      text: '@小禾助手 版本号规则是什么？',
      state: 'ready',
      action: 'draft',
      draft: '主版本加次版本加修订号。',
      at: Date.now(),
    }],
    externalItems: [{
      id: 'ext_1',
      status: 'pending',
      askerName: '外部同事',
      convName: '外部群',
      question: '外部转交问题',
      answer: '外部草稿',
      at: Date.now(),
    }],
  });
  try {
    h.page.open();
    await h.flush();

    const overviewHtml = h.html();
    // 1) 禁外部转交混入、禁我的画像 Tab、禁附件、禁纠偏记忆、禁撤回、禁指定私人模型、禁后台会话跳转
    assert.doesNotMatch(overviewHtml, /外部转交问题/, '机器人动态严禁混入外部转交项');
    assert.doesNotMatch(overviewHtml, /data-s3="subtab" data-val="portrait"/, '机器人严禁显示我的画像页签');
    assert.doesNotMatch(overviewHtml, /data-av="att-add"/, '机器人待审卡严禁显示附件按钮');
    assert.doesNotMatch(overviewHtml, /data-av="fix-open"/, '机器人待审卡严禁显示纠偏记忆按钮');
    assert.doesNotMatch(overviewHtml, /data-av="recall"/, '机器人卡片严禁显示撤回按钮');
    assert.doesNotMatch(overviewHtml, /data-s3="pick-model"/, '机器人顶栏严禁渲染私人模型选择按钮');
    assert.match(overviewHtml, /data-bot-model-locked="1"/);
    assert.match(overviewHtml, /data-s3="bot-item-to-qa"/, '应提供问答卡替代纠偏入口');

    // 打开 ⋯ 菜单验证无「查看后台推理会话」
    await h.clickS3({ s3: 'toggle-menu' });
    assert.doesNotMatch(h.html(), /data-av="open-session"/, '机器人菜单严禁出现后台会话跳转');

    // 底部交代框输入忙碌日程词句，不得写入个人 liveStatus，必须记为群规则
    await h.inputS3('quickAsk', '今天下午评审开会不在工位，急事打语音');
    await h.clickS3({ s3: 'quick-submit' });
    assert.equal(h.state.avatars[0].liveStatus || '', '', '机器人严禁写入个人忙碌动态告知');
    assert.equal(h.state.avatars[0].customRules.length, 1);

    // 2) 群共享资料页：无文件夹按钮、无日历同步、无提取群历史问答；校验扩展名与 2MB 上限
    await h.clickS3({ s3: 'subtab', val: 'ctx' });
    const ctxHtml = h.html();
    assert.doesNotMatch(ctxHtml, /data-t="dir"/, '机器人严禁提供添加文件夹按钮');
    assert.doesNotMatch(ctxHtml, /data-s3="sw-cal"/, '机器人严禁提供日历忙碌同步开关');
    assert.doesNotMatch(ctxHtml, /data-s3="mine-qa"/, '机器人严禁提供自动提取群历史问答');

    // 测试添加文件夹事件被硬拦
    await h.clickAv({ av: 'source', t: 'dir' });
    assert.equal(h.ipcCalls.some(([ch]) => ch === 'avatar:pick-source'), false, 'dir 请求必须在前端直接拦截');

    // 测试一次选多个文件：含 .md(合规)、.json(合规)、.log(禁止)、超大 .txt(2.5MB 禁止)
    h.state.pickSources = [
      { path: 'D:/docs/faq.md', name: 'faq.md', type: 'file', size: 120 * 1024 },
      { path: 'D:/docs/spec.json', name: 'spec.json', type: 'file', size: 512 * 1024 },
      { path: 'D:/docs/run.log', name: 'run.log', type: 'file', size: 10 * 1024 },
      { path: 'D:/docs/huge.txt', name: 'huge.txt', type: 'file', size: 2.5 * 1024 * 1024 },
    ];
    await h.clickAv({ av: 'source', t: 'file' });
    assert.deepEqual(h.state.avatars[0].sources.map(s => s.name), ['faq.md', 'spec.json'], '仅允许 <=2MB 的 .md/.txt/.csv/.json 落盘');

    // 3) 沙盒试答页：不调 tryout-samples 拉取真实聊天样本，只用示例题或手填
    await h.clickS3({ s3: 'subtab', val: 'try' });
    assert.equal(h.ipcCalls.some(([ch]) => ch === 'avatar:tryout-samples'), false, '机器人试答不得拉取个人/群真实聊天样本');
    assert.doesNotMatch(h.html(), /私聊样本题/);
    await h.clickS3({ s3: 'try-fill', val: '请问本群的共享规范与操作说明文档在哪里查看？' });
    const tryCall = h.ipcCalls.find(([ch]) => ch === 'avatar:tryout-run');
    assert.ok(tryCall);
    assert.equal(tryCall[1].identity, 'bot');
    assert.equal(tryCall[1].expectedOwner, OWNER);
    assert.doesNotMatch(h.html(), /存入范例/, '机器人试答不得写入本人说话范例');

    // 4) 强行触发禁用操作码全部被硬拦截
    const beforeCalls = h.ipcCalls.length;
    for (const forbiddenAv of ['persona', 'work-cwd-pick', 'open-session', 'att-add', 'fix-open', 'recall']) {
      await h.clickAv({ av: forbiddenAv, a: 'av_bot_strict', i: 'it_bot_1', key: 'av_bot_strict|it_bot_1' });
    }
    assert.equal(h.ipcCalls.length, beforeCalls, '所有禁用操作均不得发出任何 IPC 调用');
  } finally {
    h.page.destroy();
  }
});

test('5. 自动回复契约（仅 scope:convs + group convs）、审批发送不说已送达、禁批量发机器人稿但允许批量忽略与清理提醒', async () => {
  const h = createRobotUiHarness({
    avatars: [{
      id: 'av_bot_send',
      identity: 'bot',
      name: '发版群机器人',
      enabled: true,
      kind: 'pick',
      action: 'draft',
      atOnly: true,
      bindingKey: 'rk-xiaohe-001',
      targets: [
        { id: 'gw_group_1#', name: '网关可见试点群1', type: 'group', action: 'draft', autoReply: false, atOnly: true },
        { id: 'sync_group_2#', name: '本机同步研发群2', type: 'group', action: 'remind', autoReply: false, atOnly: true },
      ],
    }],
    items: [
      { id: 'd1', avatarId: 'av_bot_send', identity: 'bot', conv: 'gw_group_1#', convName: '网关可见试点群1', group: true, who: '甲', text: '问题1', state: 'ready', action: 'draft', draft: '答复1', at: Date.now() },
      { id: 'd2', avatarId: 'av_bot_send', identity: 'bot', conv: 'gw_group_1#', convName: '网关可见试点群1', group: true, who: '乙', text: '问题2', state: 'ready', action: 'draft', draft: '答复2', at: Date.now() - 1000 },
      { id: 'r1', avatarId: 'av_bot_send', identity: 'bot', conv: 'sync_group_2#', convName: '本机同步研发群2', group: true, who: '丙', text: '提醒1', state: 'remind', action: 'remind', draft: '', why: '待看1', at: Date.now() - 2000 },
      { id: 'r2', avatarId: 'av_bot_send', identity: 'bot', conv: 'sync_group_2#', convName: '本机同步研发群2', group: true, who: '丁', text: '提醒2', state: 'remind', action: 'remind', draft: '', why: '待看2', at: Date.now() - 3000 },
    ],
  });
  try {
    h.page.open();
    await h.flush();

    // 1) 批量条：不渲染批量发出按钮，但保留清理旧提醒与全部忽略
    const batchHtml = h.html();
    assert.doesNotMatch(batchHtml, /data-s3="send-all-ready"/, '机器人动态严禁渲染批量发送按钮');
    assert.match(batchHtml, /data-s3="clear-old-reminds"/);
    assert.match(batchHtml, /data-s3="drop-all-filtered"/);

    // 强点 send-all-ready 也被拦截
    await h.clickS3({ s3: 'send-all-ready' });
    assert.equal(h.ipcCalls.some(([ch]) => ch === 'avatar:finish-many'), false);

    // 2) 单条审批发送：成功发出 avatar:send，且界面提示不说「已送达」，不带撤回按钮
    await h.clickAv({ av: 'send', a: 'av_bot_send', i: 'd1', key: 'av_bot_send|d1' });
    const sendCall = h.ipcCalls.find(([ch]) => ch === 'avatar:send');
    assert.ok(sendCall);
    assert.equal(sendCall[1].expectedOwner, OWNER);
    assert.equal(sendCall[1].text, '答复1');
    assert.doesNotMatch(h.html(), /已送达/, '审批发送 UI 严禁假称已送达');
    assert.match(h.html(), /已提交机器人回群请求/);
    assert.doesNotMatch(h.html(), /data-av="recall"/);

    // 3) 批量清理提醒 + 批量忽略丢弃均可正常工作
    await h.clickS3({ s3: 'clear-old-reminds' });
    await h.clickAv({ av: 'confirm-yes' });
    assert.equal(h.state.items.filter(i => i.state === 'remind').length, 0, '应成功批量清理提醒');

    h.state.items.push({ id: 'd3', avatarId: 'av_bot_send', identity: 'bot', conv: 'gw_group_1#', convName: '网关可见试点群1', group: true, who: '戊', text: '问题3', state: 'ready', action: 'draft', draft: '答复3', at: Date.now() });
    await h.clickS3({ s3: 'subtab', val: 'overview' });
    await h.clickS3({ s3: 'drop-all-filtered' });
    await h.clickAv({ av: 'confirm-yes' });
    assert.equal(h.state.items.length, 0, '应允许批量忽略丢弃机器人草稿');

    // 4) 开启自动回群：先弹明确风险确认框（展示机器人名、生效群名、提问范围、无需逐条审批、不能撤回），用户点确认后才传 ack:true + 显式选中草稿群 convs(含 type:'group')
    const callsBeforeToggle = h.ipcCalls.length;
    await h.clickS3({ s3: 'toggle-auto' });
    assert.equal(h.ipcCalls.length, callsBeforeToggle, '点击自动回群开关在未点确认前不得发出任何 IPC 写操作');
    const fullHtml = h.html();
    const dlgIdx = fullHtml.indexOf('data-keep="confirm"');
    assert.ok(dlgIdx > 0, '必须弹出确认对话框');
    const confirmHtml = fullHtml.slice(dlgIdx);
    assert.match(confirmHtml, /确认开启机器人「小禾助手」自动回群/);
    assert.match(confirmHtml, /网关可见试点群1/);
    assert.doesNotMatch(confirmHtml, /本机同步研发群2/, '仅提醒群严禁进入自动回群确认名单');
    assert.match(confirmHtml, /仅你本人从名单 @它/);
    assert.match(confirmHtml, /无需你逐条审批/);
    assert.match(confirmHtml, /不能撤回/);

    await h.clickAv({ av: 'confirm-yes' });
    const autoOnCall = h.ipcCalls.filter(([ch]) => ch === 'avatar:auto-send').at(-1)[1];
    assert.deepEqual(autoOnCall, {
      expectedOwner: OWNER,
      expectedBindingKey: 'rk-xiaohe-001',
      avatarId: 'av_bot_send',
      on: true,
      ack: true,
      scope: 'convs',
      convs: [{ id: 'gw_group_1#', name: '网关可见试点群1', type: 'group' }],
    });

    // 关闭自动回群：直接 on:false
    await h.clickS3({ s3: 'toggle-auto' });
    const autoOffCall = h.ipcCalls.filter(([ch]) => ch === 'avatar:auto-send').at(-1)[1];
    assert.deepEqual(autoOffCall, {
      expectedOwner: OWNER,
      avatarId: 'av_bot_send',
      on: false,
    });
  } finally {
    h.page.destroy();
  }
});

test('6. 旧版界面（legacyMode）机器人创建、范围设定、跨身份防混发与新旧界面无损切换', async () => {
  const h = createRobotUiHarness({
    legacyUi: true,
    avatars: [{
      id: 'av_p1',
      tpl: 'draft',
      name: '个人号分身1',
      enabled: true,
      kind: 'pick',
      action: 'draft',
      targets: [{ id: 'u_colleague_1', name: '李明', type: 'user', action: 'draft' }],
    }],
    items: [
      { id: 'p_it_1', avatarId: 'av_p1', conv: 'u_colleague_1', convName: '李明', group: false, who: '李明', text: '个人私聊提问', state: 'ready', action: 'draft', draft: '个人草稿', at: Date.now() },
    ],
  });
  try {
    h.page.open();
    await h.flush();

    // 在旧版点「新建分身」-> 切到「机器人分身（群聊）」创建
    await h.clickAv({ av: 'new' });
    await h.clickAv({ av: 'wiz-identity', val: 'bot' });
    assert.match(h.html(), /data-wiz-bot="1"/);
    assert.match(h.html(), /将机器人拉入所选群，群成员从名单里 @它才会收到/);

    await h.inputLegacy({ wiz: 'name' }, '旧版向导建机器人');
    await h.clickAv({ av: 'wiz-target', id: 'gw_group_1#', n: '网关可见试点群1', ty: 'group' });
    await h.changeLegacy({ chg: 'wiz-bot-confirm' }, '', true);
    await h.clickAv({ av: 'wiz-bot-go' });

    const createdBot = h.state.avatars.find(a => a.identity === 'bot');
    assert.ok(createdBot, '旧版向导应成功创建机器人分身');
    assert.equal(createdBot.name, '旧版向导建机器人');
    assert.equal(createdBot.bindingKey, 'rk-xiaohe-001');

    // 旧版机器人详情不渲染「它学到的」纠错卡页签与后台会话按钮
    assert.doesNotMatch(h.html(), /data-av="tab" data-k="learn"/);
    assert.doesNotMatch(h.html(), /data-av="open-session"/);

    // 放入一条机器人草稿，切到「全部待确认」（sel === 'all'），全选个人号草稿 + 机器人草稿
    h.state.items.push({
      id: 'b_it_1',
      avatarId: createdBot.id,
      identity: 'bot',
      conv: 'gw_group_1#',
      convName: '网关可见试点群1',
      group: true,
      who: '陈工',
      text: '@小禾助手 群提问',
      state: 'ready',
      action: 'draft',
      draft: '机器人草稿',
      at: Date.now(),
    });
    await h.clickAv({ av: 'sel', id: 'all' });
    await h.changeLegacy({ ipickAll: 'all' }, '', true);

    // 包含机器人草稿时，批量「确认发送」被禁用且强点 startBatch('send') 被拦截！
    assert.match(h.html(), /含机器人稿，仅可批量忽略/);
    await h.clickAv({ av: 'batch', op: 'send' });
    assert.doesNotMatch(h.html(), /发送选中的/, '含机器人稿时不得弹出批量发送确认框');

    // 而批量「忽略」正常允许！
    await h.clickAv({ av: 'batch', op: 'drop' });
    assert.match(h.html(), /忽略选中的 2 条/);
    await h.clickAv({ av: 'confirm-yes' });
    assert.equal(h.state.items.length, 0);

    // 一键切回新版 S3 界面，机器人分身完整保留
    await h.clickAv({ av: 'new-ui' });
    assert.match(h.html(), /\[机器人\] 旧版向导建机器人/);
  } finally {
    h.page.destroy();
  }
});

test('新旧界面来回切换时，旧编辑表单不能覆盖另一分身，个人号开关不能解除全局暂停', async () => {
  const robot = { id: 'bot-a', identity: 'bot', enabled: false, name: '问题答疑', kind: 'pick',
    targets: [{ id: 'gw_group_1#', type: 'group', name: '答疑群', action: 'draft' }] };
  for (const next of [{ ...robot, id: 'bot-b', name: '机器人二' },
    { id: 'personal-b', name: '个人号', kind: 'pick', enabled: true, targets: [] }]) {
    const h = createRobotUiHarness({ avatars: [robot, next] });
    try {
      h.page.open(); await h.flush();
      await h.clickS3({ s3: 'open-init' });
      assert.match(h.html(), /编辑机器人分身/);
      await h.inputS3('botInitName', '不应覆盖');
      await h.clickS3({ s3: 'open-legacy-wiz' });
      await h.clickAv({ av: 'wiz-close' });
      await h.clickAv({ av: 'sel', id: next.id });
      await h.clickAv({ av: 'new-ui' });
      assert.doesNotMatch(h.html(), /data-s3="bot-edit-save"/);
      await h.clickS3({ s3: 'bot-edit-save' });
      assert.equal(h.state.avatars[1].name, next.name);
      if (next.id === 'personal-b') {
        await h.clickAv({ av: 'pause-all' });
        const pos = h.ipcCalls.length;
        await h.clickS3({ s3: 'toggle-auto' });
        assert.equal(h.state.paused, true);
        assert.equal(h.ipcCalls.slice(pos).some(([ch]) => ch === 'avatar:pause-all'), false);
      }
    } finally { h.page.destroy(); }
  }
});

test('新旧向导勾选后重绑同名助手或修改群范围，必须重新确认，开关弹窗不授权后来的绑定', async () => {
  for (const legacyUi of [false, true]) {
    const h = createRobotUiHarness({ legacyUi });
    try {
      h.page.open(); await h.flush();
      if (legacyUi) {
        await h.clickAv({ av: 'new' });
        await h.clickAv({ av: 'wiz-identity', val: 'bot' });
        await h.clickAv({ av: 'wiz-target', id: 'gw_group_1#', n: '群', ty: 'group' });
        await h.changeLegacy({ chg: 'wiz-bot-confirm' }, '', true);
      } else {
        await h.clickS3({ s3: 'init-identity', val: 'bot' });
        await h.clickS3({ s3: 'bot-init-toggle-group', id: 'gw_group_1#', name: '群' });
        await h.clickS3({ s3: 'bot-init-confirm-bind' });
        assert.doesNotMatch(h.html(), /data-s3="bot-create-enable" disabled/);
      }
      h.state.robot.bindingKey = 'same-name-new-robot';
      if (legacyUi) await h.clickAv({ av: 'wiz-bot-go' });
      else await h.clickS3({ s3: 'bot-create-enable' });
      assert.equal(h.ipcCalls.some(([ch]) => ch === 'avatar:create'), false);
      if (!legacyUi) {
        await h.clickS3({ s3: 'bot-init-confirm-bind' });
        await h.clickS3({ s3: 'bot-init-toggle-group', id: 'sync_group_2#', name: '群二' });
        assert.match(h.html(), /data-s3="bot-create-enable" disabled/);
      }
    } finally { h.page.destroy(); }
  }
  const h = createRobotUiHarness({ avatars: [{ id: 'bot', identity: 'bot', enabled: false, name: '群助手', kind: 'pick',
    targets: [{ id: 'gw_group_1#', name: '群', type: 'group', action: 'draft' }] }] });
  try {
    h.page.open(); await h.flush();
    await h.clickS3({ s3: 'bot-enable-open' });
    assert.match(h.html(), /确认关联机器人/);
    h.state.robot.bindingKey = 'another-robot';
    await h.clickAv({ av: 'confirm-yes' });
    assert.equal(h.state.avatars[0].enabled, false);
  } finally { h.page.destroy(); }
});

test('同名或未识别的姓名不能直接授权，工号和明确选出的成员可授权', () => {
  const { parseManualBotMember } = require('../renderer/avatar-robot');
  const people = [{ name: '同名', id: 'a10001' }, { name: '同名', id: 'a10002' }];
  assert.equal(parseManualBotMember('同名', people), null);
  assert.equal(parseManualBotMember('未登记', people), null);
  assert.equal(parseManualBotMember('a10002', people).id, 'a10002');
  assert.equal(parseManualBotMember('同名（a10003）', people).id, 'a10003');
});

test('7. CSS 样式表零硬编码颜色值审查（全引 --hw-* 变量令牌）', () => {
  const cssPath = path.resolve(__dirname, '../renderer/styles/avatar-page.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  // 截取新增的机器人分身样式段核验 0 字面色值
  const marker = '/* 2026-12-29 机器人分身双身份与范围/成员表单样式';
  const idx = css.indexOf(marker);
  assert.ok(idx > 0, '应包含机器人分身新增样式区块');
  const addedCss = css.slice(idx);
  assert.equal(/#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/.test(addedCss), false, '新增机器人样式严禁出现任何硬编码颜色值');
});

test('8. 互审高风险专项负例与回归：禁暗中 pause-all 恢复全部分身、禁暗开已关护栏、单群升自动不扩围到其他草稿群或未选群、点取消零数据改动（含新旧版）', async () => {
  const h = createRobotUiHarness({
    avatars: [{
      id: 'av_bot_guard',
      identity: 'bot',
      name: '风控核验机器人',
      enabled: true,
      kind: 'pick',
      action: 'draft',
      atOnly: true,
      bindingKey: 'rk-xiaohe-001',
      botAudience: 'selected',
      botMembers: [{ id: 'u_colleague_1', name: '李明', type: 'user' }],
      permissions: F.permissionsOf({ permissions: { autoText: false } }),
      targets: [
        { id: 'gw_group_1#', name: '网关可见试点群1', type: 'group', action: 'draft', autoReply: false, atOnly: true },
        { id: 'sync_group_2#', name: '本机同步研发群2', type: 'group', action: 'draft', autoReply: false, atOnly: true },
      ],
    }],
  });
  try {
    h.page.open();
    await h.flush();

    // 负例 8.1：全部分身处于暂停态（paused:true）时，点击 S3 总开关、单群升自动、旧版自动开启均严禁暗调 pause-all 恢复其他个人号，且 0 数据写入
    await h.clickAv({ av: 'pause-all' });
    assert.equal(h.state.paused, true);
    const baseLen = h.ipcCalls.length;
    await h.clickS3({ s3: 'toggle-auto' });
    assert.match(h.html(), /全部暂停状态.*先手工恢复/);
    await h.clickS3({ s3: 'chat-mode', id: 'gw_group_1#', name: '网关可见试点群1', type: 'group', val: 'auto' });
    await h.clickS3({ s3: 'switch-legacy' });
    await h.clickAv({ av: 'sel', id: 'av_bot_guard' });
    await h.clickAv({ av: 'tab', k: 'auto' });
    assert.match(h.html(), /data-av="auto-open" disabled/);
    await h.clickAv({ av: 'auto-open' });
    await h.clickAv({ av: 'new-ui' });

    const pausedWrites = h.ipcCalls.slice(baseLen).filter(([ch]) => ['avatar:pause-all', 'avatar:update', 'avatar:auto-send'].includes(ch));
    assert.deepEqual(pausedWrites, [], '暂停态下所有机器人自动回群入口必须零写操作、严禁调 pause-all');

    // 解除暂停，继续测试护栏、范围与取消负例
    await h.clickAv({ av: 'pause-all' });
    assert.equal(h.state.paused, false);
    await h.clickS3({ s3: 'subtab', val: 'scope' });

    // 负例 8.2：对未纳入 targets 的群聊触发 chat-mode('auto')，必须拒绝扩围且零写入
    const beforeUnselected = h.ipcCalls.length;
    await h.clickS3({ s3: 'chat-mode', id: 'unselected_group_99#', name: '未选外部群', type: 'group', val: 'auto' });
    assert.match(h.html(), /不在当前机器人分身的选定群范围内/);
    assert.equal(h.ipcCalls.slice(beforeUnselected).some(([ch]) => ch === 'avatar:update' || ch === 'avatar:auto-send'), false);
    assert.equal(h.state.avatars[0].targets.length, 2);

    // 负例 8.3：用户关闭了 permissions.autoText 护栏时点总开关 -> 确认框必须显式告知将一并开启护栏、机器人名、群名、指定成员范围、免审与不可撤回；点「取消」必须 0 数据改动！
    const beforeMasterCancel = h.ipcCalls.length;
    await h.clickS3({ s3: 'toggle-auto' });
    const masterConfirmHtml = h.html();
    assert.match(masterConfirmHtml, /小禾助手/);
    assert.match(masterConfirmHtml, /网关可见试点群1、本机同步研发群2/);
    assert.match(masterConfirmHtml, /你本人及指定成员（李明）从名单 @它/);
    assert.match(masterConfirmHtml, /允许机器人自动回复文字.*一并开启/);
    assert.match(masterConfirmHtml, /无需你逐条审批/);
    assert.match(masterConfirmHtml, /不能撤回/);

    await h.clickAv({ av: 'confirm-no' });
    assert.equal(h.ipcCalls.slice(beforeMasterCancel).some(([ch]) => ch === 'avatar:update' || ch === 'avatar:auto-send'), false, '点取消不得发出任何 update 或 auto-send');
    assert.equal(h.state.avatars[0].permissions.autoText, false, '点取消后已关掉的 autoText 护栏必须保持关闭');
    assert.equal(Boolean(h.state.avatars[0].autoSend?.on), false);
    assert.deepEqual(h.state.avatars[0].targets.map(t => t.autoReply), [false, false]);

    // 负例 8.4 + 正例：单群从草稿升自动（仅点 gw_group_1# 的 auto）-> 弹窗只列 gw_group_1#（绝不扩大到 sync_group_2#）！先取消验证零改动，再确认验证仅 gw_group_1# 升级
    const beforeSingleCancel = h.ipcCalls.length;
    await h.clickS3({ s3: 'chat-mode', id: 'gw_group_1#', name: '网关可见试点群1', type: 'group', val: 'auto' });
    const singleConfirmHtml = h.html();
    assert.match(singleConfirmHtml, /自动回群生效群聊（共 1 个）：网关可见试点群1/);
    assert.match(singleConfirmHtml, /允许机器人自动回复文字.*一并开启/);
    await h.clickAv({ av: 'confirm-no' });
    assert.equal(h.ipcCalls.slice(beforeSingleCancel).some(([ch]) => ch === 'avatar:update' || ch === 'avatar:auto-send'), false, '单群升自动点取消必须零改动');

    // 再次点单群升自动并点确认：仅 gw_group_1# 进入 convs 且 autoReply:true，sync_group_2# 必须保持拟草稿（autoReply:false）！
    await h.clickS3({ s3: 'chat-mode', id: 'gw_group_1#', name: '网关可见试点群1', type: 'group', val: 'auto' });
    await h.clickAv({ av: 'confirm-yes' });
    assert.equal(h.state.avatars[0].permissions.autoText, true, '明确确认后才开启 autoText 护栏');
    assert.equal(h.state.avatars[0].autoSend.on, true);
    assert.deepEqual(h.state.avatars[0].autoSend.convs, [
      { id: 'gw_group_1#', name: '网关可见试点群1', type: 'group' },
    ], '单群升级自动绝不得把未点的第二个草稿群一并升为自动');
    assert.deepEqual(
      h.state.avatars[0].targets.map(t => [t.id, t.autoReply]),
      [['gw_group_1#', true], ['sync_group_2#', false]]
    );

    // 关闭总开关后再次点总开关：因为已有显式子集 gw_group_1# 为 autoReply:true，总开关确认框只恢复 gw_group_1#，绝不暗自扩大到 sync_group_2#！
    await h.clickS3({ s3: 'toggle-auto' });
    assert.equal(h.state.avatars[0].autoSend.on, false);
    await h.clickS3({ s3: 'toggle-auto' });
    assert.match(h.html(), /自动回群生效群聊（共 1 个）：网关可见试点群1/);
    await h.clickAv({ av: 'confirm-no' });

    // 负例 8.5 + 正例：旧版界面（legacyMode）auto-open / auto-no / auto-yes 完整校验
    h.state.avatars[0].permissions.autoText = false;
    await h.clickS3({ s3: 'switch-legacy' });
    await h.clickAv({ av: 'sel', id: 'av_bot_guard' });
    await h.clickAv({ av: 'tab', k: 'auto' });

    const beforeLegacyCancel = h.ipcCalls.length;
    await h.clickAv({ av: 'auto-open' });
    const legacyDlgHtml = h.html();
    assert.match(legacyDlgHtml, /确认开启机器人「小禾助手」自动回群/);
    assert.match(legacyDlgHtml, /会被自动发的群聊（共 1 个）：.*网关可见试点群1/);
    assert.doesNotMatch(legacyDlgHtml, /会被自动发的群聊.*本机同步研发群2/);
    assert.match(legacyDlgHtml, /你本人及指定成员（李明）从名单 @它/);
    assert.match(legacyDlgHtml, /允许机器人自动回复文字/);
    assert.match(legacyDlgHtml, /无需你逐条审批/);
    assert.match(legacyDlgHtml, /不能撤回/);

    // 旧版点取消：0 写入
    await h.clickAv({ av: 'auto-no' });
    assert.equal(h.ipcCalls.slice(beforeLegacyCancel).some(([ch]) => ch === 'avatar:update' || ch === 'avatar:auto-send'), false);
    assert.equal(h.state.avatars[0].permissions.autoText, false);
    assert.equal(h.state.avatars[0].autoSend.on, false);

    // 旧版勾选确认风险并点确认开启：仅对已确认的 1 个群开启
    await h.clickAv({ av: 'auto-open' });
    await h.changeLegacy({ chg: 'auto-ack' }, '', true);
    await h.clickAv({ av: 'auto-yes' });
    assert.equal(h.state.avatars[0].permissions.autoText, true);
    assert.equal(h.state.avatars[0].autoSend.on, true);
    assert.deepEqual(h.state.avatars[0].autoSend.convs, [
      { id: 'gw_group_1#', name: '网关可见试点群1', type: 'group' },
    ]);
  } finally {
    h.page.destroy();
  }
});

test('9. 回归 P1-1：机器人问答卡（S3 按钮、S3 回车、旧版界面）放行审批/薪资业务词、拦截路径/密钥/脚本，试答预判同口径且不破坏个人号', async () => {
  let tryAnswer = '先在系统提单，由主管批准后按流程发放薪资与审批。';
  const h = createRobotUiHarness({
    avatars: [
      {
        id: 'av_bot_qa',
        identity: 'bot',
        name: '审批答疑机器人',
        enabled: true,
        kind: 'pick',
        action: 'draft',
        atOnly: true,
        bindingKey: 'rk-xiaohe-001',
        botAudience: 'all',
        qaCards: [],
        permissions: F.permissionsOf({ permissions: { autoText: true, minConf: 60 } }),
        autoSend: { on: true, scope: 'convs', convs: [{ id: 'gw_group_1#', name: '网关可见试点群1', type: 'group' }] },
        targets: [{ id: 'gw_group_1#', name: '网关可见试点群1', type: 'group', action: 'draft', autoReply: true, atOnly: true }],
      },
      {
        id: 'av_personal_qa',
        identity: 'personal',
        name: '个人分身',
        enabled: true,
        kind: 'pick',
        action: 'draft',
        atOnly: false,
        qaCards: [],
        permissions: F.permissionsOf({ permissions: { autoText: true, minConf: 60 } }),
        autoSend: { on: true, scope: 'all', convs: [] },
        targets: [{ id: 'sync_group_2#', name: '本机同步研发群2', type: 'group', action: 'draft', autoReply: true }],
      },
    ],
    onInvoke: async (name, payload) => {
      if (name === 'avatar:tryout-run') {
        return {
          ok: true,
          result: {
            id: `try_${Date.now()}_${Math.random()}`,
            at: Date.now(),
            question: payload.question,
            action: 'draft',
            answer: tryAnswer,
            confidence: 92,
            basis: ['标准问答'],
          },
        };
      }
      return undefined;
    },
  });
  try {
    h.page.open();
    await h.flush();

    // 9.1 S3 界面点击「保存问答卡」：机器人分身含审批/批准/薪资字样必须保存成功
    await h.clickS3({ s3: 'subtab', val: 'ctx' });
    await h.clickS3({ s3: 'toggle-qa-add' });
    await h.inputS3('newQaQ', '公司审批流程和薪资调整怎么走？');
    await h.inputS3('newQaA', '先在系统提单，由主管批准后生效。');
    await h.clickS3({ s3: 'add-qa-save' });
    assert.equal(h.state.avatars[0].qaCards.length, 1, 'S3 点击保存机器人含审批/薪资问答卡应成功');
    assert.match(h.state.avatars[0].qaCards[0].a, /主管批准/);
    assert.doesNotMatch(h.html(), /问答卡包含敏感词/);

    // 9.2 S3 界面回车保存：机器人分身含绩效/审批字样同样保存成功
    await h.clickS3({ s3: 'toggle-qa-add' });
    await h.inputS3('newQaQ', '季度绩效审批截止时间？');
    await h.inputS3('newQaA', '每月 25 日前提交主管审批。');
    await h.keydownS3('newQaA', 'Enter');
    assert.equal(h.state.avatars[0].qaCards.length, 2, 'S3 回车保存机器人含绩效/审批问答卡应成功');

    // 9.3 S3 界面机器人问答卡命中真安全底线（路径/密钥/无双斜杠伪协议）仍必须拦截、零写入
    for (const [badQ, badA] of [
      ['配置在哪？', '在 D:/secret/config.json 查看'],
      ['怎么登录？', '用 token: abc123 登录'],
      ['点哪里？', '请点 [链接](javascript:alert(1))'],
      ['脚本样例', 'data:text/html;base64,PHNjcmlwdD4='],
    ]) {
      const before = h.ipcCalls.length;
      await h.clickS3({ s3: 'toggle-qa-add' });
      await h.inputS3('newQaQ', badQ);
      await h.inputS3('newQaA', badA);
      await h.clickS3({ s3: 'add-qa-save' });
      assert.equal(h.ipcCalls.slice(before).some(([ch]) => ch === 'avatar:update'), false, '危险机器人问答卡不得提交保存: ' + badA);
      assert.match(h.html(), /本机路径|密钥|脚本/);
    }
    assert.equal(h.state.avatars[0].qaCards.length, 2);

    // 9.4 S3 沙盒试答直发预判：机器人含审批/薪资词不得误判「命中敏感内容护栏」，含危险协议则仍转草稿
    await h.clickS3({ s3: 'subtab', val: 'try' });
    await h.clickS3({ s3: 'try-fill', val: '公司审批流程和薪资调整怎么走？' });
    assert.match(h.html(), /满足直发条件 → 将由绑定机器人自动回原群/, '机器人试答含审批/薪资词应预判可直发');
    assert.doesNotMatch(h.html(), /命中敏感内容护栏/);

    tryAnswer = '请点击 [入口](javascript:alert(1)) 查看';
    await h.clickS3({ s3: 'try-fill', val: '入口链接发我' });
    assert.doesNotMatch(h.html(), /满足直发条件/, '机器人试答含危险脚本协议不得预判直发');
    assert.match(h.html(), /自动转草稿/);

    // 9.5 旧版界面（bot-qa-save）：机器人含审批/批准问答卡保存成功，含危险路径/脚本被拦截
    await h.clickS3({ s3: 'switch-legacy' });
    await h.clickAv({ av: 'sel', id: 'av_bot_qa' });
    await h.clickAv({ av: 'tab', k: 'ctx' });
    await h.clickAv({ av: 'bot-qa-toggle' });
    await h.inputLegacy({ botQaQ: '' }, '请假审批单怎么提？');
    await h.inputLegacy({ botQaA: '' }, '在考勤系统提交并由主管批准即可。');
    await h.clickAv({ av: 'bot-qa-save' });
    assert.equal(h.state.avatars[0].qaCards.length, 3, '旧版界面保存机器人含审批/批准问答卡应成功');

    const beforeLegacyBad = h.ipcCalls.length;
    await h.clickAv({ av: 'bot-qa-toggle' });
    await h.inputLegacy({ botQaQ: '' }, '密钥文件在哪？');
    await h.inputLegacy({ botQaA: '' }, '在 D:/secret/token.txt 里');
    await h.clickAv({ av: 'bot-qa-save' });
    assert.equal(h.ipcCalls.slice(beforeLegacyBad).some(([ch]) => ch === 'avatar:update'), false, '旧版界面危险机器人问答卡必须拦截');
    assert.equal(h.state.avatars[0].qaCards.length, 3);

    // 9.6 个人号分身零回归：切回 S3 选中个人号，含审批/薪资的问答卡与试答仍由敏感词护栏拦截
    await h.clickAv({ av: 'new-ui' });
    await h.changeS3({ s3Chg: 'switch-av' }, 'av_personal_qa');
    await h.clickS3({ s3: 'subtab', val: 'ctx' });
    const beforePersonal = h.ipcCalls.length;
    await h.clickS3({ s3: 'toggle-qa-add' });
    await h.inputS3('newQaQ', '公司审批流程和薪资调整怎么走？');
    await h.inputS3('newQaA', '先在系统提单，由主管批准后生效。');
    await h.clickS3({ s3: 'add-qa-save' });
    assert.equal(h.ipcCalls.slice(beforePersonal).some(([ch]) => ch === 'avatar:update'), false, '个人号分身含审批/薪资问答卡仍须被敏感词拦截');
    assert.match(h.html(), /问答卡包含敏感词/);

    tryAnswer = '由主管批准后按流程处理薪资审批。';
    await h.clickS3({ s3: 'subtab', val: 'try' });
    await h.clickS3({ s3: 'try-fill', val: '公司审批流程怎么走？' });
    assert.match(h.html(), /命中敏感内容护栏 → 自动转草稿/, '个人号试答含审批/薪资词仍须命中敏感内容护栏');
  } finally {
    h.page.destroy();
  }
});
