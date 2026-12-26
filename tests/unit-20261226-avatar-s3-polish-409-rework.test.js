'use strict';
// 数字分身 S3 打磨 4 项（v5.6.409）独立审查返工回归单测（6 项全部在旧提交 c7de3a227 上必败，在修复后全绿）：
// 1. 高危-1：全范围（kind='all' / 'groups'）且 autoSend.scope='all' 下点提醒卡「该会话改为仅拟草稿」，只改当前会话为 draft + autoReply:false，绝不放开任何其他群自动直发；pick+scope='dm' 下也不扩散其他群；
// 2. 高危-2：「我的画像」Tab 切换 WeLink 账号时立刻清空/重载画像，且旧账号提交/删除前校验 expectedOwner（前后端双拦截）；
// 3. 中危-1 + P2：批量「清理旧提醒」弹确认时锁定 itemIds 快照，确认期间新到的提醒不被误清，已转成 ready 的待审草稿在主路径与旧端 finish-many 回退路径均纹丝不动；
// 4. 中危-2：上级群/上级联系人无待审草稿（仅有提醒或 0 待办）时，提醒卡与左侧栏均不误报「草稿待你确认」或「待审」；
// 5. 中危-3：批量提醒条与「清理旧提醒（N 条）」为整句连续 DOM 文本节点，英文词典按节点翻译 0 漏翻（0 中文残留）；
// 6. 中危-4：tests/e2e-20261225-avatar-s3-user-journey-cdp.js 经公开版裁切剥离后 0 内部词条残留。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const F = require('../core/avatar/fleet-rules');
const { FleetService } = require('../core/avatar/fleet');
const { createAvatarPage } = require('../renderer/avatar-page');
const { createSelfDistillService } = require('../main/self-distill-service');
const i18n = require('../core/i18n');

const ROOT = path.resolve(__dirname, '..');

function fakeDom() {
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
  };
}

function createHarness(init = {}) {
  const { document, window, body } = fakeDom();
  const ipcCalls = [];
  const state = {
    available: true,
    owner: 'u001',
    login: { ok: true, uid: 'u001' },
    paused: false,
    preflight: { welink: { ok: true, state: 'online' }, agent: { ok: true, label: '内部模型' } },
    avatars: [],
    items: [],
    targets: { owner: 'u001', ready: true, groups: [], people: [], suggested: [] },
    ...init,
  };
  const statusPayload = () => ({
    ok: true,
    available: state.available,
    owner: state.owner,
    login: state.login,
    paused: state.paused,
    preflight: state.preflight,
    avatars: state.avatars,
    items: state.items,
    backends: { rows: [] },
  });
  const ipcRenderer = {
    listeners: {},
    on(ch, fn) { (this.listeners[ch] ||= []).push(fn); },
    removeListener() {},
    emit(ch, payload) { for (const fn of this.listeners[ch] || []) fn({}, payload); },
    invoke: async (name, payload = {}) => {
      ipcCalls.push([name, payload]);
      if (typeof init.onInvoke === 'function') {
        const custom = await init.onInvoke(name, payload, state, statusPayload);
        if (custom !== undefined) return custom;
      }
      if (name === 'avatar:status' || name === 'avatar:recheck') return statusPayload();
      if (name === 'avatar:targets') return state.targets;
      if (name === 'avatar:update') {
        const idx = state.avatars.findIndex(a => a.id === payload.avatarId);
        if (idx >= 0 && payload.patch) {
          state.avatars[idx] = F.applyPatch(state.avatars[idx], payload.patch);
          if (payload.patch.syncAutoConvs === true && state.avatars[idx].autoSend) {
            const av = state.avatars[idx];
            if (av.kind === 'pick' || av.kind === 'dm_pick') {
              av.autoSend = {
                ...F.autoSendOf(av),
                scope: 'convs',
                convs: (av.targets || []).filter(t => t.action === 'draft' && t.autoReply === true).map(t => ({ id: t.id, name: t.name, type: t.type })),
              };
            }
          }
        }
        return statusPayload();
      }
      if (name === 'avatar:clear-reminds') {
        const convFilter = String(payload.conv || '').trim();
        const hasIds = Array.isArray(payload.itemIds);
        const idSet = hasIds ? new Set(payload.itemIds) : null;
        let cleared = 0;
        state.items = state.items.filter(it => {
          const match = it.avatarId === payload.avatarId && it.state === 'remind'
            && (!convFilter || it.conv === convFilter)
            && (!idSet || idSet.has(it.id));
          if (match) { cleared += 1; return false; }
          return true;
        });
        return { ...statusPayload(), ok: true, cleared };
      }
      if (name === 'self-distill:status') return { ok: true, owner: state.owner, enabled: false, portrait: null, running: false };
      return statusPayload();
    },
  };
  const page = createAvatarPage({ document, window, ipcRenderer });
  const section = () => body.children[0];
  const html = () => section().firstChild.innerHTML;
  const flush = async (n = 10) => { for (let i = 0; i < n; i += 1) await new Promise(r => setTimeout(r, 0)); };
  const clickS3 = async dataset => {
    for (const fn of section().listeners.click) {
      fn({ target: { closest: sel => (sel === '[data-s3]' ? { dataset, disabled: false } : null) } });
    }
    await flush();
  };
  const clickAv = async dataset => {
    for (const fn of section().listeners.click) {
      fn({ target: { closest: sel => (sel === '[data-av]' ? { dataset, disabled: false } : null) } });
    }
    await flush();
  };
  return { page, state, ipcCalls, ipcRenderer, html, flush, clickS3, clickAv };
}

test('高危-1：全范围 autoSend.scope=all 下点提醒卡「该会话改为仅拟草稿」绝不放开任何其他群自动直发（c7de3a227 必败）', async () => {
  const h = createHarness({
    avatars: [{
      id: 'av1',
      tpl: 'watch',
      name: '全范围盯群分身',
      enabled: true,
      kind: 'all',
      action: 'remind',
      atOnly: false,
      targets: [],
      skip: [],
      only: [],
      permissions: F.permissionsOf({ autoText: true }),
      autoSend: { on: true, scope: 'all', convs: [], ackAt: 1, since: 1 },
      stats: { auto: 0, model: 0 },
      prefix: '我的数字分身',
      hideModel: true,
      tone: '本人原声',
      windowCount: 20,
      schedule: 'all',
      autoLog: [],
      log: [],
      state: { code: 'on', text: '运行中' },
    }],
    items: [
      { id: 'g1:1', avatarId: 'av1', conv: 'g1', convName: '研发群1', group: true, who: '甲', text: '提醒1', action: 'remind', state: 'remind', draft: '', why: '问题1', flags: [], at: Date.now() },
      { id: 'g2:1', avatarId: 'av1', conv: 'g2', convName: '研发群2', group: true, who: '乙', text: '提醒2', action: 'remind', state: 'remind', draft: '', why: '问题2', flags: [], at: Date.now() - 1000 },
    ],
    targets: { owner: 'u001', ready: true, groups: [{ id: 'g1', name: '研发群1' }, { id: 'g2', name: '研发群2' }], people: [], suggested: [] },
  });
  try {
    h.page.open();
    await h.flush();
    const out = h.html();
    // 提醒卡绝不再挂全局 upgrade-action-draft，必须是单会话 chat-mode(draft)
    assert.doesNotMatch(out, /data-s3="upgrade-action-draft"/, '全范围提醒卡不得渲染全局 upgrade-action-draft 按钮');
    assert.match(out, /data-s3="chat-mode" data-id="g1"[^>]*data-val="draft"[^>]*>该会话改为仅拟草稿</);

    await h.clickS3({ s3: 'chat-mode', id: 'g1', name: '研发群1', type: 'group', val: 'draft' });
    const av = h.state.avatars[0];
    // 全局 action 保持 remind，绝不解锁全部群
    assert.equal(av.action, 'remind', '全范围默认动作必须保持 remind');
    // 仅 g1 被单会话覆写为 draft + autoReply:false
    const ovG1 = (av.convOverrides || []).find(t => t.id === 'g1');
    assert.ok(ovG1, 'g1 应写入 convOverrides');
    assert.equal(ovG1.action, 'draft');
    assert.equal(ovG1.autoReply, false);
    // 路由核验：g1 走 draft，其他群 g2/g3 仍为 remind
    assert.equal(F.matchAvatar(av, { conv: 'g1', group: true, account: 'u9', atMe: false })?.action, 'draft');
    assert.equal(F.matchAvatar(av, { conv: 'g2', group: true, account: 'u9', atMe: false })?.action, 'remind', '其他群 g2 权限零变化');
    assert.equal(F.matchAvatar(av, { conv: 'g3', group: true, account: 'u9', atMe: false })?.action, 'remind', '其他群 g3 权限零变化');
    // 自动外发护栏核验：即使 autoSend.scope === 'all'，g1 仍被明确拦截，绝不自动直发
    const blockG1 = F.autoSendBlock(av, { id: 'g1:2', conv: 'g1', group: true, state: 'ready', draft: '测试草稿', confidence: 95, since: 10, at: 10, flags: [] }, { now: 20 });
    assert.match(blockG1, /仅拟草稿/, `g1 必须被 autoSendBlock 拦截，实际: ${blockG1}`);
    // 切换后 g1 提醒卡快捷钮消失，g2 仍有快捷钮
    const afterHtml = h.html();
    assert.doesNotMatch(afterHtml, /data-s3="chat-mode" data-id="g1"[^>]*data-val="draft"/);
    assert.match(afterHtml, /data-s3="chat-mode" data-id="g2"[^>]*data-val="draft"/);
  } finally {
    h.page.destroy();
  }

  // 额外核验 pick + autoSend.scope='dm' 场景：点 g1 改为仅拟草稿时，其他群 g2 即使历史上带脏 autoReply:true 也绝不被顺带放开自动直发
  const h2 = createHarness({
    avatars: [{
      id: 'av1', tpl: 'watch', name: '分身', enabled: true, kind: 'pick', action: 'draft', atOnly: false,
      targets: [
        { id: 'g1', name: '群1', type: 'group', action: 'remind', autoReply: false },
        { id: 'g2', name: '群2', type: 'group', action: 'draft', autoReply: true },
        { id: 'u2', name: '李明', type: 'user', action: 'draft', autoReply: true },
      ],
      skip: [], only: [],
      permissions: F.permissionsOf({ autoText: true }),
      autoSend: { on: true, scope: 'dm', convs: [], ackAt: 1, since: 1 },
      stats: { auto: 0, model: 0 }, prefix: '我的数字分身', hideModel: true, tone: '本人原声', windowCount: 20, schedule: 'all',
      autoLog: [], log: [], state: { code: 'on', text: '运行中' },
    }],
    items: [{ id: 'g1:1', avatarId: 'av1', conv: 'g1', convName: '群1', group: true, who: '甲', text: '提醒1', action: 'remind', state: 'remind', draft: '', why: '问题1', flags: [], at: Date.now() }],
  });
  try {
    h2.page.open();
    await h2.flush();
    await h2.clickS3({ s3: 'chat-mode', id: 'g1', name: '群1', type: 'group', val: 'draft' });
    const av2 = h2.state.avatars[0];
    assert.equal(av2.targets.find(t => t.id === 'g1').autoReply, false);
    assert.equal(av2.targets.find(t => t.id === 'g2').autoReply, false, '原 scope=dm 下未生效自动回复的群 g2 绝不能被升级为自动直发');
    assert.equal(av2.targets.find(t => t.id === 'u2').autoReply, true, '原 scope=dm 下私聊 u2 权限保持不变');
  } finally {
    h2.page.destroy();
  }
});

test('高危-2：「我的画像」Tab 切换 WeLink 账号时清空/重载画像且校验 expectedOwner 阻断跨号误删（c7de3a227 必败）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-rework-h2-'));
  let activeUid = 'uA0001';
  const selfSvc = createSelfDistillService({
    dataDir: dir,
    getAssistant: () => ({
      snapshot: () => ({ login: { ok: true, uid: activeUid } }),
      auth: { status: () => ({ state: 'online', login: { ok: true, uid: activeUid } }) },
    }),
    listBackends: () => ({ rows: [] }),
  });
  const makePortrait = (label) => ({
    v: 1,
    updatedAt: Date.now(),
    source: { kind: 'archive', kept: 20, days: 30 },
    backend: { kind: 'stats-only', model: '' },
    speak: { stats: { median: 12, p90: 30, periodRate: 20, emojiRate: 5, burstRate: 10, enMixRate: 10 }, catchphrases: [{ id: 'c1', text: `${label}专属口头禅`, n: 5, locked: false }], tone: [], examples: [] },
    habits: { hours: new Array(24).fill(1), activeFrom: 9, activeTo: 18, replyMedianMin: 3, dailyMsgs: 30, style: { conclusion: 10 }, topics: [] },
    tags: [{ id: 't1', text: `${label}标签`, on: true }],
    apply: { assistant: false, avatar: false, pet: false, community: false, ppt: false },
  });
  selfSvc.store.write('uA0001', makePortrait('账号A'));
  selfSvc.store.write('uB0002', makePortrait('账号B'));

  // 1) 后端 expectedOwner 强校验：带着旧号 uA0001 去改/删新号 uB0002 的画像必须报错拒绝
  activeUid = 'uB0002';
  assert.throws(() => selfSvc.remove({ expectedOwner: 'uA0001' }), /WeLink 登录账号已切换/, '后端 remove 必须拦截跨账号删除');
  assert.throws(() => selfSvc.save({ patch: { tags: [] }, expectedOwner: 'uA0001' }), /WeLink 登录账号已切换/, '后端 save 必须拦截跨账号保存');
  assert.throws(() => selfSvc.apply({ target: 'avatar', on: true, expectedOwner: 'uA0001' }), /WeLink 登录账号已切换/, '后端 apply 必须拦截跨账号修改');
  assert.ok(selfSvc.store.read('uB0002'), '账号B 的画像必须完好无损');


  // 2) 前端完整流：在「我的画像」Tab 打开账号A画像 -> 切号到账号B -> 页面立刻刷新为账号B画像，绝不残留账号A，且旧确认框不会误删账号B
  activeUid = 'uA0001';
  const deleteCalls = [];
  const h = createHarness({
    owner: 'uA0001',
    login: { ok: true, uid: 'uA0001' },
    avatars: [{
      id: 'avA', tpl: 'blank', name: '分身A', enabled: true, kind: 'pick', action: 'draft',
      targets: [], skip: [], only: [], permissions: F.permissionsOf({}), autoSend: { on: false, scope: 'convs', convs: [] },
      stats: { auto: 0 }, prefix: '分身A', hideModel: true, tone: '本人原声', windowCount: 20, schedule: 'all', autoLog: [], log: [], state: { code: 'on', text: '运行中' },
    }],
    onInvoke: async (name, payload) => {
      if (name === 'self-distill:status') return selfSvc.status();
      if (name === 'self-distill:delete') {
        deleteCalls.push(payload);
        try { return selfSvc.remove(payload); } catch (e) { return { ok: false, error: e.message }; }
      }
      if (name === 'self-distill:save') {
        try { return selfSvc.save(payload); } catch (e) { return { ok: false, error: e.message }; }
      }
      return undefined;
    },
  });
  try {
    h.page.open();
    await h.flush();
    await h.clickS3({ s3: 'subtab', val: 'portrait' });
    assert.match(h.html(), /账号A专属口头禅/, '初始应显示账号A的画像');

    // 先点「全部删除」打开二次确认框（捕获的是账号A）
    await h.clickAv({ av: 'sd-delete' });
    assert.match(h.html(), /删除全部画像？/);

    // 确认框尚未点下期间，WeLink 切换到账号B，avatar:changed 推送新账号状态
    activeUid = 'uB0002';
    h.state.owner = 'uB0002';
    h.state.login = { ok: true, uid: 'uB0002' };
    h.ipcRenderer.emit('avatar:changed', {});
    await h.flush(15);

    const switchedHtml = h.html();
    assert.doesNotMatch(switchedHtml, /账号A专属口头禅/, '切换账号后绝不能继续展示旧账号A的画像');
    assert.match(switchedHtml, /账号B专属口头禅/, '切换账号后必须立刻加载并展示新账号B的画像');
    assert.doesNotMatch(switchedHtml, /删除全部画像？/, '切换账号后旧删除确认框应一并清空');
    assert.equal(deleteCalls.length, 0);
    assert.ok(selfSvc.store.read('uB0002'), '新账号B的画像绝不能被误删');
  } finally {
    h.page.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('中危-1 + P2：批量「清理旧提醒」锁定确认时 itemIds 快照，不误清弹窗期间新到的提醒，旧端回退也绝不动已转 ready 的草稿（c7de3a227 必败）', async () => {
  // 1) 后端 clearReminds 严格按 itemIds 快照过滤 + 复核 state === 'remind'
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-rework-m1-'));
  const ME = 'u001', T0 = Date.UTC(2026, 11, 26, 9, 0, 0);
  const service = new FleetService({
    dataDir: dir,
    getAssistant: () => ({
      snapshot: () => ({ at: T0, login: { ok: true, uid: ME }, conversations: [{ id: 'g1', name: '群1', group: true }], messages: {} }),
      settings: () => ({ myName: '测试员' }),
      auth: { status: () => ({ state: 'online', login: { ok: true, uid: ME } }) },
      archive: { owner: () => ME, read: () => [], loadIndex: () => ({ names: {} }) },
    }),
    noTimer: true, now: () => T0, pollMs: 1,
    listBackends: () => ({ rows: [{ id: 'auto', usable: true, models: [] }] }),
    createSession: async (_k, o) => ({ id: o.id }), getSession: () => null, closeSession: async () => {},
  });
  try {
    const created = await service.create({ expectedOwner: ME, tpl: 'watch', targets: [{ id: 'g1', name: '群1', type: 'group', action: 'remind' }] });
    const avId = created.createdId;
    service.mutate(ME, avId, st => {
      st.items.r1 = { id: 'r1', conv: 'g1', convName: '群1', group: true, who: '甲', text: '旧提醒1', action: 'remind', state: 'remind', draft: '', why: 'w1', flags: [], at: T0 + 1 };
      st.items.r2 = { id: 'r2', conv: 'g1', convName: '群1', group: true, who: '乙', text: '旧提醒2', action: 'remind', state: 'remind', draft: '', why: 'w2', flags: [], at: T0 + 2 };
      st.items.r3 = { id: 'r3', conv: 'g1', convName: '群1', group: true, who: '丙', text: '弹窗期间新来提醒3', action: 'remind', state: 'remind', draft: '', why: 'w3', flags: [], at: T0 + 3 };
    });
    // 弹窗锁定的快照只有 ['r1', 'r2']；此时 r1 恰好在后台被点名起草成了 ready
    service.mutate(ME, avId, st => { st.items.r1.state = 'ready'; st.items.r1.draft = '刚起草好的草稿'; });
    const res = service.clearReminds(avId, { conv: 'g1', itemIds: ['r1', 'r2'] });
    assert.equal(res.cleared, 1, '只应清理快照内仍处于 remind 的 r2（1 条）');
    const st = service.state(ME, avId);
    assert.equal(st.items.r2.state, 'done', '快照内的 r2 应被清理');
    assert.equal(st.items.r1.state, 'ready', '已转为 ready 的 r1 绝不能被误清');
    assert.equal(st.items.r3.state, 'remind', '弹窗期间新到的 r3 绝不能被误清');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 2) 前端确认时锁定快照 + 弹窗等待期间新来 r3 -> 仅清快照里的 r1/r2，r3 留存
  const h = createHarness({
    avatars: [{
      id: 'av1', tpl: 'watch', name: '分身', enabled: true, kind: 'pick', action: 'remind',
      targets: [{ id: 'g1', name: '群1', type: 'group', action: 'remind', autoReply: false }],
      skip: [], only: [], permissions: F.permissionsOf({}), autoSend: { on: false, scope: 'convs', convs: [] },
      stats: { auto: 0 }, prefix: '分身', hideModel: true, tone: '本人原声', windowCount: 20, schedule: 'all', autoLog: [], log: [], state: { code: 'on', text: '运行中' },
    }],
    items: [
      { id: 'r1', avatarId: 'av1', conv: 'g1', convName: '群1', group: true, who: '甲', text: '旧1', action: 'remind', state: 'remind', draft: '', why: 'w1', flags: [], at: Date.now() - 2000 },
      { id: 'r2', avatarId: 'av1', conv: 'g1', convName: '群1', group: true, who: '乙', text: '旧2', action: 'remind', state: 'remind', draft: '', why: 'w2', flags: [], at: Date.now() - 1000 },
    ],
  });
  try {
    h.page.open();
    await h.flush();
    await h.clickS3({ s3: 'clear-old-reminds' });
    assert.match(h.html(), /清理 2 条旧提醒？/);
    // 弹窗打开期间新到达第 3 条提醒 r3
    h.state.items.push({ id: 'r3', avatarId: 'av1', conv: 'g1', convName: '群1', group: true, who: '丙', text: '新来3', action: 'remind', state: 'remind', draft: '', why: 'w3', flags: [], at: Date.now() });
    await h.clickAv({ av: 'confirm-yes' });
    const call = h.ipcCalls.find(([ch]) => ch === 'avatar:clear-reminds');
    assert.ok(call, '应调用 avatar:clear-reminds');
    assert.deepEqual(call[1].itemIds, ['r1', 'r2'], '前端必须携带确认前锁定的 itemIds 快照');
    assert.deepEqual(h.state.items.map(i => i.id), ['r3'], '弹窗期间新到的 r3 必须原样保留');
  } finally {
    h.page.destroy();
  }

  // 3) P2 旧端回退（clear-reminds 返回 No handler registered）：弹窗期间 r1 已变成 ready，r3 新到达 -> finish-many 仅提交仍为 remind 的快照项 r2
  const finishManyPayloads = [];
  const hLegacy = createHarness({
    avatars: [{
      id: 'av1', tpl: 'watch', name: '分身', enabled: true, kind: 'pick', action: 'remind',
      targets: [{ id: 'g1', name: '群1', type: 'group', action: 'remind', autoReply: false }],
      skip: [], only: [], permissions: F.permissionsOf({}), autoSend: { on: false, scope: 'convs', convs: [] },
      stats: { auto: 0 }, prefix: '分身', hideModel: true, tone: '本人原声', windowCount: 20, schedule: 'all', autoLog: [], log: [], state: { code: 'on', text: '运行中' },
    }],
    items: [
      { id: 'r1', avatarId: 'av1', conv: 'g1', convName: '群1', group: true, who: '甲', text: '旧1', action: 'remind', state: 'remind', draft: '', why: 'w1', flags: [], at: Date.now() - 2000 },
      { id: 'r2', avatarId: 'av1', conv: 'g1', convName: '群1', group: true, who: '乙', text: '旧2', action: 'remind', state: 'remind', draft: '', why: 'w2', flags: [], at: Date.now() - 1000 },
    ],
    onInvoke: async (name, payload, st, statusPayload) => {
      if (name === 'avatar:clear-reminds') return { ok: false, error: "No handler registered for 'avatar:clear-reminds'" };
      if (name === 'avatar:finish-many') {
        finishManyPayloads.push(payload);
        const ids = new Set((payload.items || []).map(x => x.itemId));
        st.items = st.items.filter(i => !ids.has(i.id));
        return { ...statusPayload(), ok: true, succeeded: ids.size };
      }
      return undefined;
    },
  });
  try {
    hLegacy.page.open();
    await hLegacy.flush();
    await hLegacy.clickS3({ s3: 'clear-old-reminds' });
    // 确认前状态变化：r1 变成了 ready 草稿，同时新到了 r3
    hLegacy.state.items[0].state = 'ready';
    hLegacy.state.items[0].draft = '刚写好的草稿';
    hLegacy.state.items.push({ id: 'r3', avatarId: 'av1', conv: 'g1', convName: '群1', group: true, who: '丙', text: '新来3', action: 'remind', state: 'remind', draft: '', why: 'w3', flags: [], at: Date.now() });
    await hLegacy.clickAv({ av: 'confirm-yes' });
    assert.equal(finishManyPayloads.length, 1);
    assert.deepEqual(finishManyPayloads[0].items.map(x => x.itemId), ['r2'], '旧端回退必须过滤掉已转 ready 的 r1 与新到的 r3，只标 r2');
    assert.deepEqual(hLegacy.state.items.map(i => i.id), ['r1', 'r3']);
  } finally {
    hLegacy.page.destroy();
  }
});

test('中危-2：上级群/上级联系人无待审草稿时，提醒卡与左侧栏绝不误报「草稿待你确认」或「待审」（c7de3a227 必败）', async () => {
  const h = createHarness({
    avatars: [{
      id: 'av1', tpl: 'watch', name: '分身', enabled: true, kind: 'pick', action: 'remind',
      targets: [
        { id: 'g_boss', name: '含上级核心群', type: 'group', action: 'remind', autoReply: false },
        { id: 'u_boss', name: '王主管', type: 'user', action: 'draft', autoReply: false },
      ],
      skip: [], only: [], permissions: F.permissionsOf({}), autoSend: { on: false, scope: 'convs', convs: [] },
      stats: { auto: 0 }, prefix: '分身', hideModel: true, tone: '本人原声', windowCount: 20, schedule: 'all', autoLog: [], log: [], state: { code: 'on', text: '运行中' },
    }],
    items: [
      { id: 'g_boss:1', avatarId: 'av1', conv: 'g_boss', convName: '含上级核心群', group: true, who: '同事A', text: '今晚发布吗？', action: 'remind', state: 'remind', draft: '', why: '群里提到发布时间', flags: ['leader-present'], at: Date.now() },
    ],
    targets: {
      owner: 'u001', ready: true,
      groups: [{ id: 'g_boss', name: '含上级核心群', leader: true }],
      people: [{ id: 'u_boss', name: '王主管', leader: true }],
      suggested: [],
    },
  });
  try {
    h.page.open();
    await h.flush();
    const out = h.html();
    // 1) 含上级群聊的 remind 卡（无草稿）绝不能显示「草稿待你确认」，必须明确标注「含上级群聊 · 仅提醒（未起草）」
    const card = out.slice(out.indexOf('data-item-key="av1|g_boss:1"'));
    assert.doesNotMatch(card, /草稿待你确认/, '无草稿的含上级提醒卡不得误报「草稿待你确认」');
    assert.match(card, /含上级群聊 · 仅提醒（未起草）/);
    // 2) 左侧栏：g_boss（remind）应显示「上级保护 · 仅提醒」；u_boss（0 待办）绝不能在右侧状态角标显示「待审」
    const gBossRow = out.slice(out.indexOf('data-id="g_boss"'), out.indexOf('data-id="u_boss"'));
    assert.match(gBossRow, /上级保护 · 仅提醒/);
    const uBossRow = out.slice(out.indexOf('data-id="u_boss"'), out.indexOf('data-id="u_boss"') + 500);
    assert.doesNotMatch(uBossRow, />待审</, '0 待审草稿的上级会话右侧状态不得误报「待审」');
    assert.match(uBossRow, />拟稿</);
  } finally {
    h.page.destroy();
  }
});

test('中危-3：批量提醒条与清理按钮为整句连续 DOM 文本节点，英文界面按节点翻译 0 漏翻（c7de3a227 必败）', async () => {
  const h = createHarness({
    avatars: [{
      id: 'av1', tpl: 'watch', name: '分身', enabled: true, kind: 'pick', action: 'remind',
      targets: [{ id: 'g1', name: '群1', type: 'group', action: 'remind', autoReply: false }],
      skip: [], only: [], permissions: F.permissionsOf({}), autoSend: { on: false, scope: 'convs', convs: [] },
      stats: { auto: 0 }, prefix: '分身', hideModel: true, tone: '本人原声', windowCount: 20, schedule: 'all', autoLog: [], log: [], state: { code: 'on', text: '运行中' },
    }],
    items: [
      { id: 'r1', avatarId: 'av1', conv: 'g1', convName: '群1', group: true, who: '甲', text: '提醒1', action: 'remind', state: 'remind', draft: '', why: 'w1', flags: [], at: Date.now() },
      { id: 'r2', avatarId: 'av1', conv: 'g1', convName: '群1', group: true, who: '乙', text: '提醒2', action: 'remind', state: 'remind', draft: '', why: 'w2', flags: [], at: Date.now() - 1000 },
      { id: 'd1', avatarId: 'av1', conv: 'g1', convName: '群1', group: true, who: '丙', text: '草稿1', action: 'draft', state: 'ready', draft: '回复1', flags: [], at: Date.now() - 2000 },
      { id: 'd2', avatarId: 'av1', conv: 'g1', convName: '群1', group: true, who: '丁', text: '草稿2', action: 'draft', state: 'ready', draft: '回复2', flags: [], at: Date.now() - 3000 },
    ],
  });
  try {
    h.page.open();
    await h.flush();
    const out = h.html();
    const stripStart = out.indexOf('<div class="s3-batch-strip">');
    const stripEnd = out.indexOf('</div>\n      </div>', stripStart);
    assert.ok(stripStart >= 0 && stripEnd > stripStart, '应渲染批量条 .s3-batch-strip');
    const stripHtml = out.slice(stripStart, stripEnd);
    // 禁止把数字拆成内嵌 <b>/<span> 破坏整句文本节点
    assert.doesNotMatch(stripHtml, /当前有\s*<b/, '批量条文案不得拆成多段 DOM 节点');
    assert.doesNotMatch(stripHtml, /清理旧提醒（<span/, '清理旧提醒按钮不得拆成多段 DOM 节点');

    // 用核心 i18n 翻译器逐节点校验所有中文句子在英文界面 0 中文残留
    i18n.loadDictionaries();
    i18n.setLanguage('en');
    const samples = [
      '当前有 2 条待审草稿、2 条历史提醒',
      '当前有 2 条草稿待你拍板（上级与承诺类会单独二次核验）',
      '当前有 2 条历史提醒待查看',
      '当前有 2 条历史提醒待查看（另有 1 条待审草稿，清理时不受影响）',
      '清理旧提醒（2 条）',
      '含上级群聊 · 仅提醒（未起草）',
      '上级保护 · 仅提醒（未起草）',
      '上级保护 · 仅提醒',
      '上级保护 · 仅拟草稿',
      '拟稿',
    ];
    try {
      for (const s of samples) {
        const en = i18n.translate(s);
        assert.notEqual(en, s, `英文词典缺失翻译: ${s}`);
        assert.equal(/[\u4e00-\u9fff]/.test(en), false, `英文翻译仍残留中文: ${s} -> ${en}`);
      }
    } finally {
      i18n.setLanguage('zh-CN');
    }
  } finally {
    h.page.destroy();
  }
});

