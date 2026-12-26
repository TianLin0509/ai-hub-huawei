'use strict';
// Astra 深度审查与交叉复审 407 数字分身全量旧码必败回归单测：
// - P0-2 + 高危 1/2/3 + 中危 1：原样保存保留显式关闭项与原实际发送权限（不把 scope=dm 扩到群聊、不给已有 groups 分身自动加私聊、保留 dm 草稿分身原样保存），扩围确认按签名绑定（换模式或换名单立即作废）
// - P0-4 + 高危 4/5：新旧两套向导均绑定已确认账号，重开在身份确认前禁止提交；后端两入口强制校验非空字符串 expectedOwner，每次异步等待后与 buildMemory 落盘前校验账号代次（切号零持久化副作用）
// - P0-5 + 中危 2：分身 S3 页面与本测试文件不含公开禁词

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const F = require('../core/avatar/fleet-rules');
const { FleetService } = require('../core/avatar/fleet');
const { createAvatarPage } = require('../renderer/avatar-page');

function fakeDom() {
  const store = new Map();
  const el = tag => {
    const node = {
      tagName: tag.toUpperCase(), hidden: false, style: {}, dataset: {}, children: [], listeners: {}, html: '',
      classList: { set: new Set(), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); } },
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
  };
}

function createTwoAccountFleet() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-astra-407-'));
  let now = Date.UTC(2026, 10, 18, 2, 0, 0);
  const accounts = {
    acctA: {
      conversations: [
        { id: 'ga1', name: '甲群', group: true },
        { id: 'ua1', name: '甲联系人', group: false },
        { id: 'ua2', name: '甲同事二', group: false },
      ],
      names: { ua1: '甲联系人', ua2: '甲同事二' },
      messages: {},
    },
    acctB: {
      conversations: [
        { id: 'gb1', name: '乙群', group: true },
        { id: 'ub1', name: '乙联系人', group: false },
        { id: 'ub2', name: '乙同事二', group: false },
      ],
      names: { ub1: '乙联系人', ub2: '乙同事二' },
      messages: {},
    },
  };
  let curUid = 'acctA';
  const assistant = {
    snapshot: () => ({
      at: now,
      login: { ok: true, uid: curUid },
      conversations: accounts[curUid].conversations,
      messages: accounts[curUid].messages,
      meetings: [],
    }),
    settings: () => ({ myName: curUid === 'acctA' ? '甲' : '乙' }),
    auth: { status: () => ({ state: 'online', login: { ok: true, uid: curUid } }) },
    archive: {
      owner: () => curUid,
      read: () => [],
      loadIndex: o => ({ names: accounts[o || curUid]?.names || {} }),
    },
    welink: async () => ({ code: 0, stdout: JSON.stringify({ code: 0, data: {} }), stderr: '' }),
  };
  const service = new FleetService({
    dataDir: dir,
    getAssistant: () => assistant,
    noTimer: true,
    now: () => now,
    pollMs: 1,
    listBackends: () => ({ rows: [{ id: 'auto', usable: true, models: [] }] }),
    createSession: async (_k, o) => ({ id: o.id }),
    getSession: () => null,
    closeSession: async () => {},
  });
  return {
    dir,
    accounts,
    service,
    setUid(uid) { curUid = uid; now += 1000; },
    getUid() { return curUid; },
    now: () => now,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function mountPage(ipcRenderer, extra = {}) {
  const { document, window, body } = fakeDom();
  const page = createAvatarPage({ document, window, ipcRenderer, ...extra });
  const section = () => body.children[0];
  const html = () => section().firstChild.innerHTML;
  const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0)); };
  const clickS3 = async dataset => {
    for (const fn of section().listeners.click) fn({ target: { closest: sel => (sel === '[data-s3]' ? { dataset, disabled: false } : null) } });
    await flush();
  };
  const clickAv = async dataset => {
    for (const fn of section().listeners.click) fn({ target: { closest: sel => (sel === '[data-av]' ? { dataset, disabled: false } : null) } });
    await flush();
  };
  const inputS3 = (s3In, value) => {
    for (const fn of section().listeners.input) fn({ target: { dataset: { s3In }, value }, isComposing: false });
  };
  return { page, html, flush, clickS3, clickAv, inputS3 };
}

test('P0-2 + 高危 1/2/3 + 中危 1（旧码必败）：原样保存不扩权限、不改 groups 为含私聊、dm 草稿可原样保存、扩围确认随模式与名单作废', async () => {
  const h = createTwoAccountFleet();
  try {
    const oneClickCalls = [];
    const ipcRenderer = {
      on() {}, removeListener() {},
      invoke: async (name, payload) => {
        if (name === 'avatar:status' || name === 'avatar:recheck') return h.service.status();
        if (name === 'avatar:targets') return h.service.targets();
        if (name === 'avatar:one-click-setup') {
          oneClickCalls.push(payload);
          return h.service.oneClickSetup(payload);
        }
        return h.service.status();
      },
    };
    const ui = mountPage(ipcRenderer);

    // 1) dm_pick + 单人显式关闭原样保存
    const created = await h.service.oneClickSetup({
      expectedOwner: 'acctA',
      kind: 'dm_pick',
      confirmAllDm: true,
      autoReply: true,
      targets: [{ id: 'ua1', name: '甲联系人', type: 'user', action: 'draft', autoReply: false }],
    });
    const avId = created.createdId;
    const sampleMsg = { state: 'ready', draft: '好的收到', conv: 'ua1', group: false, confidence: 92, since: Date.now() + 10000 };
    const otherDmMsg = { state: 'ready', draft: '好的收到', conv: 'ua2', group: false, confidence: 92, since: Date.now() + 10000 };
    const groupMsg = { state: 'ready', draft: '群里回复', conv: 'ga1', group: true, confidence: 92, since: Date.now() + 10000 };

    ui.page.open();
    await ui.flush();
    await ui.clickS3({ s3: 'open-init' });
    await ui.clickS3({ s3: 'oneclick-go' });
    assert.equal(oneClickCalls.at(-1).confirmAllDm, false);
    assert.equal(F.autoSendBlock(h.service.status().avatars[0], sampleMsg), '这个会话设为仅拟草稿，留给你确认');
    assert.equal(F.autoSendBlock(h.service.status().avatars[0], otherDmMsg), '');

    // 2) 高危 1：旧版切换出 autoSend.scope='dm' 但 targets 中群聊 ga1 曾带 autoReply:true -> 原样保存绝不扩大到群聊
    const fleetPath = h.service.legacy.file('acctA', 'fleet.json');
    const writeAv = patch => {
      const raw = JSON.parse(fs.readFileSync(fleetPath, 'utf8'));
      Object.assign(raw.avatars[0], patch);
      fs.writeFileSync(fleetPath, JSON.stringify(raw, null, 2), 'utf8');
    };
    writeAv({
      kind: 'pick',
      autoSend: { on: true, scope: 'dm', convs: [], ackAt: 1000, since: 1000 },
      targets: [
        { id: 'ua1', name: '甲联系人', type: 'user', action: 'draft', autoReply: true },
        { id: 'ga1', name: '甲群', type: 'group', action: 'draft', autoReply: true },
      ],
    });
    assert.equal(F.autoSendBlock(h.service.status().avatars[0], groupMsg), '只对私聊自动回复，群消息留给你确认', '前提：保存前群消息被拦');
    ui.page.open();
    await ui.flush();
    await ui.clickS3({ s3: 'open-init' });
    await ui.clickS3({ s3: 'oneclick-go' });
    const afterDmScope = h.service.status().avatars[0];
    assert.equal(afterDmScope.autoSend.scope, 'dm', '原样保存保留仅私聊 scope=dm');
    assert.equal(afterDmScope.targets.find(t => t.id === 'ga1').autoReply, false, '按实际发送权限求交集，群聊不升为自动回');
    assert.match(F.autoSendBlock(afterDmScope, groupMsg), /仅拟草稿|只对私聊/, '原样保存后群消息仍被拦截');
    assert.equal(F.autoSendBlock(afterDmScope, { ...groupMsg, conv: 'ga2' }), '只对私聊自动回复，群消息留给你确认', '其他群聊同样受 scope=dm 拦截');
    // 后端直接拒绝未确认把 scope=dm 扩到群聊
    await assert.rejects(
      () => h.service.oneClickSetup({
        expectedOwner: 'acctA', avatarId: avId, kind: 'pick', autoReply: true,
        targets: [{ id: 'ga1', name: '甲群', type: 'group', action: 'draft', autoReply: true }],
      }),
      /仅限私聊自动回复/
    );

    // 3) 高危 2：已有 groups 分身（targets:[]）原样保存 -> 不自动加推荐群或私聊，保留 kind='groups'
    writeAv({
      kind: 'groups',
      autoSend: { on: true, scope: 'all', convs: [], ackAt: 1000, since: 1000 },
      targets: [],
    });
    assert.equal(F.matchAvatar(h.service.status().avatars[0], { conv: 'ua1', group: false }), null, '前提：保存前私聊 ua1 不匹配 groups 分身');
    ui.page.open();
    await ui.flush();
    await ui.clickS3({ s3: 'open-init' });
    await ui.clickS3({ s3: 'oneclick-go' });
    const afterGroups = h.service.status().avatars[0];
    assert.equal(afterGroups.kind, 'groups', '已有 groups 分身原样保存必须保留 groups');
    assert.deepEqual(afterGroups.targets, [], '编辑已有分身绝不自动预选私聊与推荐群');
    assert.equal(F.matchAvatar(afterGroups, { conv: 'ua1', group: false }), null, '原样保存后私聊 ua1 仍不匹配分身');
    assert.ok(F.matchAvatar(afterGroups, { conv: 'ga1', group: true }), '原样保存后群聊 ga1 仍匹配 groups 分身');

    // 4) 中危 1：旧版全部私聊草稿分身（kind:'dm', autoReply:false, targets:[]）原样保存成功
    writeAv({
      kind: 'dm',
      autoSend: { on: false, scope: 'dm', convs: [], ackAt: 0, since: 0 },
      targets: [],
    });
    ui.page.open();
    await ui.flush();
    await ui.clickS3({ s3: 'open-init' });
    const callsBeforeDmDraft = oneClickCalls.length;
    await ui.clickS3({ s3: 'oneclick-go' });
    assert.equal(oneClickCalls.length, callsBeforeDmDraft + 1, 'dm 草稿分身原样保存正常提交');
    assert.equal(oneClickCalls.at(-1).kind, 'dm', '保留原 dm 类型');
    assert.equal(h.service.status().avatars[0].kind, 'dm');
    assert.equal(h.service.status().avatars[0].autoSend.on, false);

    // 5) 高危 3 反例 A：清空名单 -> 切仅拟草稿 -> 确认全部私聊拟草稿 -> 切回自动回复，旧确认必须作废
    writeAv({
      kind: 'pick',
      autoSend: { on: true, scope: 'convs', convs: [{ id: 'ga1', name: '甲群', type: 'group' }], ackAt: 1000, since: 1000 },
      targets: [{ id: 'ga1', name: '甲群', type: 'group', action: 'draft', autoReply: true }],
    });
    ui.page.open();
    await ui.flush();
    await ui.clickS3({ s3: 'open-init' });
    await ui.clickS3({ s3: 'init-toggle-chat', id: 'ga1', name: '甲群', type: 'group' });
    await ui.clickS3({ s3: 'init-mode', val: 'draft' });
    await ui.clickS3({ s3: 'init-toggle-confirm-dm' });
    assert.doesNotMatch(ui.html(), /data-s3="oneclick-go" disabled/, '草稿模式确认后可用');
    await ui.clickS3({ s3: 'init-mode', val: 'auto' });
    assert.match(ui.html(), /data-s3="oneclick-go" disabled/, '切到自动回复后旧草稿确认必须立刻作废');
    const callsBeforeModeReuse = oneClickCalls.length;
    await ui.clickS3({ s3: 'oneclick-go' });
    assert.equal(oneClickCalls.length, callsBeforeModeReuse, '切模式未重新确认时严禁提交');

    // 6) 高危 3 反例 B：两人均仅拟草稿 -> 移除第一人并确认 -> 再移除第二人，旧确认必须作废
    writeAv({
      kind: 'dm_pick',
      autoSend: { on: true, scope: 'convs', convs: [], ackAt: 1000, since: 1000 },
      targets: [
        { id: 'ua1', name: '甲联系人', type: 'user', action: 'draft', autoReply: false },
        { id: 'ua2', name: '甲同事二', type: 'user', action: 'draft', autoReply: false },
      ],
    });
    ui.page.open();
    await ui.flush();
    await ui.clickS3({ s3: 'open-init' });
    await ui.clickS3({ s3: 'init-toggle-chat', id: 'ua1', name: '甲联系人', type: 'user' });
    await ui.clickS3({ s3: 'init-reconfirm-dm' });
    assert.doesNotMatch(ui.html(), /data-s3="oneclick-go" disabled/, '移除第一人并确认后可提交');
    await ui.clickS3({ s3: 'init-toggle-chat', id: 'ua2', name: '甲同事二', type: 'user' });
    assert.match(ui.html(), /data-s3="oneclick-go" disabled/, '继续移除第二人后旧确认必须作废');
    const callsBeforeSecondDrop = oneClickCalls.length;
    await ui.clickS3({ s3: 'oneclick-go' });
    assert.equal(oneClickCalls.length, callsBeforeSecondDrop, '继续扩围未再次确认前严禁提交');
    await ui.clickS3({ s3: 'init-reconfirm-dm' });
    await ui.clickS3({ s3: 'oneclick-go' });
    assert.equal(oneClickCalls.length, callsBeforeSecondDrop + 1, '再次明确确认后才允许提交扩围');

    // 7) 轻快档复核收口 2：dm_pick 混合分身原为 scope:'dm'，新增自动回复群聊（及同时移除仅草稿私聊）须触发扩围确认，确认后前后端一致保存成功
    writeAv({
      kind: 'dm_pick',
      autoSend: { on: true, scope: 'dm', convs: [], ackAt: 1000, since: 1000 },
      targets: [
        { id: 'ua1', name: '甲联系人', type: 'user', action: 'draft', autoReply: false },
      ],
    });
    ui.page.open();
    await ui.flush();
    await ui.clickS3({ s3: 'open-init' });
    // 新增勾选群 ga1 并移除 ua1 仅草稿限制 -> 同时命中 dm 扩围与 scope:'dm' 扩到群聊
    await ui.clickS3({ s3: 'init-toggle-chat', id: 'ga1', name: '甲群', type: 'group' });
    await ui.clickS3({ s3: 'init-toggle-chat', id: 'ua1', name: '甲联系人', type: 'user' });
    assert.match(ui.html(), /data-s3="oneclick-go" disabled/, 'dm_pick 从 scope=dm 新增自动回复群聊未确认前必须禁用提交');
    const callsBeforeDmPickGroup = oneClickCalls.length;
    await ui.clickS3({ s3: 'oneclick-go' });
    assert.equal(oneClickCalls.length, callsBeforeDmPickGroup, '未确认前严禁提交');
    await ui.clickS3({ s3: 'init-reconfirm-dm' });
    assert.doesNotMatch(ui.html(), /data-s3="oneclick-go" disabled/, '确认后可提交');
    await ui.clickS3({ s3: 'oneclick-go' });
    assert.equal(oneClickCalls.length, callsBeforeDmPickGroup + 1, '确认后提交应被后端放行');
    assert.equal(oneClickCalls.at(-1).confirmAllDm, true, '双条件并存时同步携带 confirmAllDm:true');
    assert.equal(oneClickCalls.at(-1).confirmWide, true, '双条件并存时同步携带 confirmWide:true');
    assert.equal(oneClickCalls.at(-1).confirmScopeExpand, true, '双条件并存时同步携带 confirmScopeExpand:true');
    assert.equal(h.service.status().avatars[0].autoSend.scope, 'convs', '后端已同步落盘新范围');
  } finally {
    h.cleanup();
  }
});

test('P0-4 + 高危 4/5（旧码必败）：新旧向导切号阻断、保存端强制身份校验、异步切号零写盘副作用、同账号刷新保留输入', async () => {
  const h = createTwoAccountFleet();
  try {
    let holdTargetsA = null;
    let holdStatusB = null;
    let forceNoOwner = false;
    const listeners = {};
    const oneClickCalls = [];
    const createCalls = [];
    const ipcRenderer = {
      on(ev, fn) { (listeners[ev] ||= []).push(fn); },
      removeListener() {},
      invoke: async (name, payload) => {
        if (name === 'avatar:status' || name === 'avatar:recheck') {
          if (forceNoOwner) return { ok: true, available: false, owner: '', reason: '尚未确认 WeLink 登录', avatars: [], items: [], backends: { rows: [] } };
          const snap = h.service.status();
          if (holdStatusB && snap.owner === 'acctB') {
            const p = holdStatusB;
            holdStatusB = null;
            return p.then(() => snap);
          }
          return snap;
        }
        if (name === 'avatar:targets') {
          const snap = h.service.targets();
          if (holdTargetsA && snap.owner === 'acctA') {
            const p = holdTargetsA;
            holdTargetsA = null;
            return p.then(() => snap);
          }
          return snap;
        }
        if (name === 'avatar:one-click-setup') {
          oneClickCalls.push(payload);
          return h.service.oneClickSetup(payload);
        }
        if (name === 'avatar:create') {
          createCalls.push(payload);
          return h.service.create(payload);
        }
        return h.service.status();
      },
    };

    // 1) 新版向导：同账号刷新保留草稿 + 切号清空并作废甲迟到取数
    const ui = mountPage(ipcRenderer);
    ui.page.open();
    await ui.flush();
    await ui.clickS3({ s3: 'init-toggle-chat', id: 'ga1', name: '甲群', type: 'group' });
    await ui.clickS3({ s3: 'init-toggle-chat', id: 'ua2', name: '甲同事二', type: 'user' });
    ui.inputS3('initLiveStatus', '甲的未提交动态');
    for (const fn of listeners['avatar:changed'] || []) fn();
    await ui.flush();
    assert.match(ui.html(), /已选 <b class="s3-num">1<\/b> 个会话/, '同账号刷新保留未提交勾选');
    assert.match(ui.html(), /甲的未提交动态/, '同账号刷新保留未提交输入');

    let resolveLateA;
    holdTargetsA = new Promise(r => { resolveLateA = r; });
    ui.page.close();
    ui.page.open();
    await new Promise(r => setTimeout(r, 0));
    h.setUid('acctB');
    for (const fn of listeners['avatar:changed'] || []) fn();
    await ui.flush();
    resolveLateA();
    await ui.flush();
    assert.doesNotMatch(ui.html(), /甲联系人/);
    assert.match(ui.html(), /乙联系人/);

    // 2) 高危 4：旧版模板向导切号重开、乙 status 未返回前禁止提交；返回后清掉甲向导
    h.setUid('acctA');
    const legacyUi = mountPage(ipcRenderer, { legacyUi: true });
    legacyUi.page.open();
    await legacyUi.flush();
    await legacyUi.clickAv({ av: 'new' });
    await legacyUi.clickAv({ av: 'tpl', t: 'blank' });
    await legacyUi.clickAv({ av: 'wiz-target', id: 'ua1', n: '甲联系人', ty: 'user' });
    assert.match(legacyUi.html(), /甲联系人/);
    legacyUi.page.close();

    // 切换到乙，挂起乙的 status 返回，此时重开页面立刻点创建必须被拦截
    h.setUid('acctB');
    let resolveStatusB;
    holdStatusB = new Promise(r => { resolveStatusB = r; });
    legacyUi.page.open();
    await new Promise(r => setTimeout(r, 0));
    assert.match(legacyUi.html(), /data-av="wiz-go" disabled/, '重开页面身份未确认前禁用旧版向导创建按钮');
    await legacyUi.clickAv({ av: 'wiz-go' });
    assert.equal(createCalls.length, 0, '身份未确认前点击旧版向导创建不得发出请求');
    resolveStatusB();
    await legacyUi.flush();
    assert.doesNotMatch(legacyUi.html(), /甲联系人/, '乙身份确认后立即清空甲的旧版向导草稿');
    assert.equal(h.service.status().avatars.length, 0, '乙名下零残留甲联系人分身');

    // 2b) 轻快档复核收口 1：返回 available:false, owner:'' 时必须撤销 identityConfirmed，禁止旧向导提交
    await legacyUi.clickAv({ av: 'new' });
    await legacyUi.clickAv({ av: 'tpl', t: 'blank' });
    forceNoOwner = true;
    for (const fn of listeners['avatar:changed'] || []) fn();
    await legacyUi.flush();
    await legacyUi.clickAv({ av: 'wiz-go' });
    assert.equal(createCalls.length, 0, '无账号状态（owner 为空）下旧向导点击创建必须被拦截');
    forceNoOwner = false;
    for (const fn of listeners['avatar:changed'] || []) fn();
    await legacyUi.flush();

    // 3) 高危 4：后端两个保存入口均强制校验非空字符串 expectedOwner（省略、空白、数字、错误账号一律拒绝）
    for (const bad of [{}, { expectedOwner: '' }, { expectedOwner: '   ' }, { expectedOwner: 123 }, { expectedOwner: 'acctA' }]) {
      await assert.rejects(
        () => h.service.oneClickSetup({ ...bad, targets: [{ id: 'ga1', name: '甲群', type: 'group' }] }),
        /缺少已确认的 WeLink 账号身份|WeLink 登录账号已切换/,
        `oneClickSetup 必须拒绝非法 expectedOwner: ${JSON.stringify(bad)}`
      );
      await assert.rejects(
        () => h.service.create({ ...bad, tpl: 'qa', targets: [{ id: 'ga1', name: '甲群', type: 'group' }] }),
        /缺少已确认的 WeLink 账号身份|WeLink 登录账号已切换/,
        `create 必须拒绝非法 expectedOwner: ${JSON.stringify(bad)}`
      );
    }
    assert.equal(h.service.status().avatars.length, 0);

    // 4) 高危 5：oneClickSetup 与 create 在异步 step 期间切号 -> 抛错且旧账号目录零写盘（不写 memory.md / state.json / fleet.json）
    h.setUid('acctA');
    h.accounts.acctB.messages.ga1 = [
      { key: '1', conv: 'ga1', account: 'ub1', sender: '乙同事', mine: false, text: '请问乙账号的内部问题怎么处理？', at: h.now() - 2000 },
      { key: '2', conv: 'ga1', account: 'acctB', sender: '乙', mine: true, text: '这是乙账号的私密回答。', at: h.now() - 1000 },
    ];
    const origStep = h.service.step.bind(h.service);
    const homeA = path.join(h.dir, 'avatars', 'acctA');
    const filesIn = root => {
      if (!fs.existsSync(root)) return [];
      const out = [];
      const walk = d => {
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, ent.name);
          if (ent.isDirectory()) walk(p); else out.push(path.relative(root, p));
        }
      };
      walk(root);
      return out.sort();
    };
    const beforeFiles = filesIn(homeA);

    h.service.step = async i => {
      await origStep(i);
      if (i === 0) h.setUid('acctB');
    };
    await assert.rejects(
      () => h.service.oneClickSetup({ expectedOwner: 'acctA', targets: [{ id: 'ga1', name: '甲群', type: 'group' }] }),
      /WeLink 登录账号已切换/
    );
    assert.deepEqual(filesIn(homeA), beforeFiles, 'oneClickSetup 切号中止后甲账号目录不得落盘 memory.md / state.json / fleet.json');

    h.setUid('acctA');
    h.service.step = async i => {
      await origStep(i);
      if (i === 1) h.setUid('acctB');
    };
    await assert.rejects(
      () => h.service.create({ expectedOwner: 'acctA', tpl: 'qa', targets: [{ id: 'ga1', name: '甲群', type: 'group' }] }),
      /WeLink 登录账号已切换/
    );
    assert.deepEqual(filesIn(homeA), beforeFiles, 'create 切号中止后甲账号目录不得落盘 memory.md / state.json / fleet.json');
    h.service.step = origStep;
  } finally {
    h.cleanup();
  }
});

test('P0-5 + 中危 2：分身 S3 页面源码与本测试文件均不含公开禁词', () => {
  const forbidden = /\u901a\u9053/;
  const s3Src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'avatar-page-s3.js'), 'utf8');
  const testSrc = fs.readFileSync(__filename, 'utf8');
  assert.doesNotMatch(s3Src, forbidden, 'renderer/avatar-page-s3.js 不应出现公开禁词');
  assert.doesNotMatch(testSrc, forbidden, '本测试文件不应残留字面公开禁词');
});
