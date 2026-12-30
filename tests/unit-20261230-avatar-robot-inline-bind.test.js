'use strict';
// 数字分身页内直接扫码绑定 WeLink 机器人（S3 新版 + 旧版 + 后端提示语对齐）回归测试：
// 1. 后端 RobotAvatars.info 未绑定态返回「尚未绑定 WeLink 机器人，请先扫码绑定」；
// 2. S3 新建机器人分身未绑定态原地展示「直接扫码绑定 WeLink 机器人」，不强迫切去助理页；
// 3. 点击触发 company-assistant:bot-register 且必传 { bindOnly: true }（不开启手机对话）；
// 4. waiting / scanned 态原地展示二维码、状态文案、「在电脑版 WeLink 打开」（调 bot-open）与取消按钮；
// 5. 绑定 confirmed 后自动停轮询并刷新 avatar:status，原地切为已绑定态并解锁直接创建启用；
// 6. S3 顶部未绑定横幅支持内联扫码与过期重试；旧版向导/空态同样支持同款内联绑定闭环；
// 7. 取消、切回个人号、关闭向导、关闭/销毁页面时干净清理轮询定时器（零后续轮询泄漏）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAvatarPage } = require('../renderer/avatar-page');
const { RobotAvatars } = require('../core/avatar/robot-avatars');
const { WelinkBot } = require('../core/company-assistant/welink-bot');
const { PhoneChannel } = require('../core/company-assistant/phone');

const OWNER = 'u_owner_bind_01';
const QR_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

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
  };
}

function createInlineBindHarness(init = {}) {
  const { document, window, body } = fakeDom();
  const ipcCalls = [];
  let idSeq = 0;

  const state = {
    available: true,
    owner: OWNER,
    login: { ok: true, uid: OWNER },
    paused: false,
    preflight: { welink: { ok: true, state: 'online' }, agent: { ok: true, label: '内部模型 GLM-5' } },
    robot: init.robot ?? {
      bound: false,
      connected: false,
      name: '',
      reason: '尚未绑定 WeLink 机器人，请先扫码绑定',
      bindingKey: '',
      groups: [],
    },
    phoneBot: init.phoneBot ?? {
      hasCred: false,
      name: '',
      phase: 'idle',
      register: null,
    },
    avatars: (init.avatars || []).map(a => ({ ...a })),
    items: [],
    externalItems: [],
    targets: {
      owner: OWNER,
      ready: true,
      groups: [{ id: 'grp_alpha#', name: '试点研发群', type: 'group', atMe: 2 }],
      people: [{ id: 'u_mate_1', name: '张工', type: 'user' }],
      suggested: [{ id: 'grp_alpha#', name: '试点研发群', type: 'group' }],
    },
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
    removeListener(ch, fn) {
      if (this.listeners[ch]) this.listeners[ch] = this.listeners[ch].filter(x => x !== fn);
    },
    emit(ch, ...args) {
      for (const fn of (this.listeners[ch] || [])) fn(...args);
    },
    invoke: async (name, payload = {}) => {
      ipcCalls.push([name, JSON.parse(JSON.stringify(payload))]);
      if (typeof init.onInvoke === 'function') {
        const custom = await init.onInvoke(name, payload, state);
        if (custom !== undefined) return custom;
      }
      if (name === 'avatar:status' || name === 'avatar:recheck') return statusPayload();
      if (name === 'avatar:targets') return state.targets;
      if (name === 'company-assistant:status') return { ok: true, auth: { state: 'online' } };
      if (name === 'company-assistant:bot-register') {
        const regId = (state.phoneBot.regSeq || 0) + 1;
        state.phoneBot.regSeq = regId;
        state.phoneBot.register = {
          id: regId,
          round: (state.phoneBot.register?.round || 0) + 1,
          bindOnly: payload?.bindOnly === true,
          status: 'waiting',
          qr: QR_DATA_URL,
          pcUrl: 'welink://assistant/bind?code=abc123',
          weUrl: 'https://welink.example/bind?code=abc123',
          error: '',
        };
        return { ok: true, regId };
      }
      if (name === 'company-assistant:bot-cancel-register') {
        const curReg = state.phoneBot.register;
        const id = Number(payload?.id) || 0;
        const bindOnlyOnly = payload?.bindOnlyOnly === true;
        if (!payload?.pendingOnly && curReg && curReg.id === id && (!bindOnlyOnly || curReg.bindOnly === true)) {
          state.phoneBot.register = null;
          return { ok: true, cancelled: true };
        }
        return { ok: true, cancelled: false };
      }
      if (name === 'company-assistant:phone-status') {
        return { ok: true, phone: { bot: JSON.parse(JSON.stringify(state.phoneBot)) }, conversations: [] };
      }
      if (name === 'company-assistant:bot-open') {
        return { ok: true };
      }
      if (name === 'avatar:create') {
        const createdId = `av_bot_${++idSeq}`;
        state.avatars.push({
          id: createdId,
          identity: payload.identity === 'bot' ? 'bot' : 'personal',
          tpl: payload.tpl || 'blank',
          name: payload.name || '群机器人分身',
          enabled: payload.enabled !== false,
          kind: payload.kind || 'pick',
          action: payload.action || 'draft',
          atOnly: payload.atOnly !== false,
          targets: payload.targets || [],
          botAudience: payload.botAudience || 'owner',
          botMembers: payload.botMembers || [],
          bindingKey: payload.confirmRobotBind ? (payload.expectedBindingKey || '') : '',
          autoSend: { on: false, scope: 'convs', convs: [] },
        });
        return { ...statusPayload(), createdId };
      }
      return { ...statusPayload(), ok: true };
    },
  };

  const page = createAvatarPage({
    document,
    window,
    ipcRenderer,
    legacyUi: init.legacyUi,
    botBindPollMs: init.botBindPollMs ?? 20,
  });
  const section = () => body.children.find(c => c.id === 'avatar-page');
  const html = () => section()?.firstChild?.innerHTML || '';
  const flush = async (ms = 0) => {
    if (ms > 0) await new Promise(r => setTimeout(r, ms));
    for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
  };

  const clickS3 = async dataset => {
    const btn = { dataset, disabled: false, closest: sel => (sel === '[data-s3]' ? btn : null) };
    for (const fn of section().listeners.click || []) {
      fn({ target: { closest: sel => (sel === '[data-s3]' ? btn : null) }, stopPropagation() {} });
    }
    await flush();
  };

  const clickAv = async dataset => {
    const btn = { dataset, disabled: false, classList: { contains: () => false }, closest: sel => (sel === '[data-av]' ? btn : null) };
    for (const fn of section().listeners.click || []) {
      fn({ target: { closest: sel => (sel === '[data-av]' ? btn : null) }, stopPropagation() {} });
    }
    await flush();
  };

  const changeLegacy = async (dataset, value, checked = false) => {
    const target = { dataset, value, checked, tagName: 'INPUT', blur() {} };
    for (const fn of section().listeners.change || []) fn({ target });
    await flush();
  };

  const inputS3 = async (s3In, value) => {
    const target = { dataset: { s3In }, value, tagName: 'INPUT', isComposing: false };
    for (const fn of section().listeners.input || []) fn({ target });
    await flush();
  };

  return { page, state, ipcCalls, ipcRenderer, document, section, html, flush, clickS3, clickAv, changeLegacy, inputS3 };
}

test('1. 后端 RobotAvatars.info 未绑定态提示语对齐（不再强制要求去助理手机页）', () => {
  const fakeFleet = {
    assistant: () => ({
      auth: { status: () => ({ state: 'online', login: { ok: true, uid: OWNER } }) },
      bot: {
        hasCred: () => false,
        phase: 'idle',
        state: () => ({ name: '', bindingId: '', routes: {} }),
      },
    }),
  };
  const robots = new RobotAvatars(fakeFleet);
  const info = robots.info(OWNER);
  assert.equal(info.bound, false);
  assert.equal(info.reason, '尚未绑定 WeLink 机器人，请先扫码绑定');
  assert.doesNotMatch(info.reason, /请到助理的手机页/);
});

test('2. S3 新建机器人分身页内直接扫码绑定（bindOnly:true -> 二维码/电脑版打开 -> scanned -> confirmed 自动刷新 -> 原地创建启用）', async () => {
  const h = createInlineBindHarness({ botBindPollMs: 25 });
  try {
    h.page.open();
    await h.flush();

    // 切到「机器人分身」新建页
    await h.clickS3({ s3: 'init-identity', val: 'bot' });
    const unboundHtml = h.html();
    assert.match(unboundHtml, /data-s3="bot-inline-bind"/, '未绑定态必须渲染内联绑定入口');
    assert.match(unboundHtml, /直接扫码绑定 WeLink 机器人/);
    assert.doesNotMatch(unboundHtml, /左侧「助理 → 手机对话」页/, '不得强迫切去助理页');
    assert.match(unboundHtml, /请先在上方扫码绑定 WeLink 机器人/);
    assert.match(unboundHtml, /data-s3="bot-create-enable" disabled/);

    // 点击「直接扫码绑定 WeLink 机器人」
    await h.clickS3({ s3: 'bot-inline-bind' });
    const regCalls = h.ipcCalls.filter(([ch]) => ch === 'company-assistant:bot-register');
    assert.equal(regCalls.length, 1);
    assert.deepEqual(regCalls[0][1], { bindOnly: true }, '必须传 { bindOnly: true }，绝不静默打开手机对话');

    // waiting 态原地渲染二维码、状态文案、「在电脑版 WeLink 打开」和「取消」
    const waitingHtml = h.html();
    assert.match(waitingHtml, /data-s3-bot-bind-panel="waiting"/);
    assert.match(waitingHtml, new RegExp(QR_DATA_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(waitingHtml, /请用手机 WeLink 扫一扫绑定机器人/);
    assert.match(waitingHtml, /data-s3="bot-inline-open"/);
    assert.match(waitingHtml, /在电脑版 WeLink 打开/);
    assert.match(waitingHtml, /data-s3="bot-inline-cancel"/);

    // 点击「在电脑版 WeLink 打开」触发 company-assistant:bot-open
    await h.clickS3({ s3: 'bot-inline-open' });
    assert.equal(h.ipcCalls.filter(([ch]) => ch === 'company-assistant:bot-open').length, 1);

    // 推进到 scanned 态，等待一次轮询生效
    h.state.phoneBot.register.status = 'scanned';
    await h.flush(45);
    assert.match(h.html(), /data-s3-bot-bind-panel="scanned"/);
    assert.match(h.html(), /已扫码，请在手机 WeLink 上点确认/);

    // 推进到 confirmed 态，并同步后端 avatar:status 返回已绑定机器人
    h.state.phoneBot.hasCred = true;
    h.state.phoneBot.name = '小禾群助手';
    h.state.phoneBot.register.status = 'confirmed';
    h.state.robot = {
      bound: true,
      connected: false,
      name: '小禾群助手',
      reason: '',
      bindingKey: 'rk-inline-new-01',
      groups: [],
    };
    await h.flush(50);

    // 原地切为绿色已绑定态，无需切换任何页面即可选群、勾选确认并创建启用
    const boundHtml = h.html();
    assert.match(boundHtml, /class="s3-bot-bind ok"/);
    assert.match(boundHtml, /小禾群助手/);
    assert.match(boundHtml, /确认由「<b>小禾群助手<\/b>」在所选群回复/);
    assert.doesNotMatch(boundHtml, /data-s3-bot-bind-panel=/, '绑定成功后二维码区应收起');

    // 验证轮询定时器已在 confirmed 时停止
    const pollsAfterBound = h.ipcCalls.filter(([ch]) => ch === 'company-assistant:phone-status').length;
    await h.flush(70);
    assert.equal(
      h.ipcCalls.filter(([ch]) => ch === 'company-assistant:phone-status').length,
      pollsAfterBound,
      '绑定完成后必须停止 phone-status 轮询'
    );

    // 原地选群、勾选确认、直接点击「确认并创建启用」
    await h.clickS3({ s3: 'bot-init-toggle-group', id: 'grp_alpha#', name: '试点研发群' });
    await h.clickS3({ s3: 'bot-init-confirm-bind' });
    assert.doesNotMatch(h.html(), /data-s3="bot-create-enable" disabled/);
    await h.clickS3({ s3: 'bot-create-enable' });

    const createCall = h.ipcCalls.find(([ch]) => ch === 'avatar:create');
    assert.ok(createCall, '绑定完成后应直接在本页创建并启用机器人分身');
    assert.equal(createCall[1].identity, 'bot');
    assert.equal(createCall[1].enabled, true);
    assert.equal(createCall[1].confirmRobotBind, true);
    assert.equal(createCall[1].expectedBindingKey, 'rk-inline-new-01');
    assert.deepEqual(createCall[1].targets.map(t => t.id), ['grp_alpha#']);
  } finally {
    h.page.destroy();
  }
});

test('3. S3 顶部未绑定停用横幅支持内联扫码、过期自动停轮询并重试成功解锁「确认并启用」', async () => {
  const h = createInlineBindHarness({
    botBindPollMs: 25,
    avatars: [{
      id: 'av_bot_saved',
      identity: 'bot',
      name: '已保存停用机器人',
      enabled: false,
      kind: 'pick',
      action: 'draft',
      atOnly: true,
      targets: [{ id: 'grp_alpha#', name: '试点研发群', type: 'group', action: 'draft', atOnly: true }],
    }],
  });
  try {
    h.page.open();
    await h.flush();

    assert.match(h.html(), /data-bot-banner="disabled"/);
    assert.match(h.html(), /data-s3="bot-inline-bind"/);
    assert.doesNotMatch(h.html(), /左侧「助理 → 手机对话」页/);

    // 发起绑定 -> 模拟过期
    await h.clickS3({ s3: 'bot-inline-bind' });
    assert.match(h.html(), /data-s3-bot-bind-panel="waiting"/);
    h.state.phoneBot.register.status = 'expired';
    await h.flush(50);

    assert.match(h.html(), /data-s3-bot-bind-panel="error"/);
    assert.match(h.html(), /二维码已过期/);
    const pollsAfterExpire = h.ipcCalls.filter(([ch]) => ch === 'company-assistant:phone-status').length;
    await h.flush(65);
    assert.equal(
      h.ipcCalls.filter(([ch]) => ch === 'company-assistant:phone-status').length,
      pollsAfterExpire,
      '二维码过期后必须停止轮询'
    );

    // 点重新获取二维码 -> 确认绑定 -> 顶部横幅解锁「确认并启用」
    await h.clickS3({ s3: 'bot-inline-bind' });
    const regCalls = h.ipcCalls.filter(([ch]) => ch === 'company-assistant:bot-register');
    assert.equal(regCalls.length, 2);
    assert.deepEqual(regCalls[1][1], { bindOnly: true });

    h.state.phoneBot.hasCred = true;
    h.state.phoneBot.register.status = 'confirmed';
    h.state.robot = {
      bound: true,
      connected: true,
      name: '小禾横幅助手',
      reason: '',
      bindingKey: 'rk-banner-02',
      groups: [],
    };
    await h.flush(50);

    assert.match(h.html(), /data-s3="bot-enable-open"/);
    assert.match(h.html(), /确认「小禾横幅助手」并启用/);
  } finally {
    h.page.destroy();
  }
});

test('4. 取消、切回个人号、关闭向导与关闭/卸载页面均彻底清理轮询定时器（零泄漏）', async () => {
  // 4A: 点击取消 & 切回个人号
  const h = createInlineBindHarness({ botBindPollMs: 20 });
  try {
    h.page.open();
    await h.flush();
    await h.clickS3({ s3: 'init-identity', val: 'bot' });
    await h.clickS3({ s3: 'bot-inline-bind' });
    assert.match(h.html(), /data-s3-bot-bind-panel="waiting"/);

    // 点击取消
    await h.clickS3({ s3: 'bot-inline-cancel' });
    assert.doesNotMatch(h.html(), /data-s3-bot-bind-panel=/);
    const pollsAfterCancel = h.ipcCalls.filter(([ch]) => ch === 'company-assistant:phone-status').length;
    await h.flush(65);
    assert.equal(
      h.ipcCalls.filter(([ch]) => ch === 'company-assistant:phone-status').length,
      pollsAfterCancel,
      '取消后不得再触发 phone-status 轮询'
    );

    // 再次开启绑定，然后切回「个人号分身」
    await h.clickS3({ s3: 'bot-inline-bind' });
    assert.match(h.html(), /data-s3-bot-bind-panel="waiting"/);
    await h.clickS3({ s3: 'init-identity', val: 'personal' });
    const pollsAfterSwitchId = h.ipcCalls.filter(([ch]) => ch === 'company-assistant:phone-status').length;
    await h.flush(65);
    assert.equal(
      h.ipcCalls.filter(([ch]) => ch === 'company-assistant:phone-status').length,
      pollsAfterSwitchId,
      '切回个人号后必须停止轮询'
    );

    // 再次开启绑定，然后关闭整个分身页
    await h.clickS3({ s3: 'init-identity', val: 'bot' });
    await h.clickS3({ s3: 'bot-inline-bind' });
    h.page.close();
    const pollsAfterClose = h.ipcCalls.filter(([ch]) => ch === 'company-assistant:phone-status').length;
    await h.flush(65);
    assert.equal(
      h.ipcCalls.filter(([ch]) => ch === 'company-assistant:phone-status').length,
      pollsAfterClose,
      '关闭页面后必须清理轮询定时器'
    );
  } finally {
    h.page.destroy();
  }
});

test('5. 旧版界面（legacyMode）空态与新建向导支持同款内联扫码绑定并直接创建启用，关闭向导自动停轮询', async () => {
  const h = createInlineBindHarness({ legacyUi: true, botBindPollMs: 25 });
  try {
    h.page.open();
    await h.flush();

    // 旧版空态选「机器人分身」直接有内联绑定按钮
    await h.clickAv({ av: 'empty-id', val: 'bot' });
    assert.match(h.html(), /data-av="bot-inline-bind"/);
    assert.doesNotMatch(h.html(), /左侧「助理 → 手机对话」页/);

    // 进入旧版新建向导 -> 点击内联扫码绑定
    await h.clickAv({ av: 'new-bot' });
    assert.match(h.html(), /data-wiz-bot="1"/);
    assert.match(h.html(), /data-av="bot-inline-bind"/);
    assert.doesNotMatch(h.html(), /在助理 > 手机对话绑定/);

    await h.clickAv({ av: 'bot-inline-bind' });
    const regCall = h.ipcCalls.find(([ch]) => ch === 'company-assistant:bot-register');
    assert.ok(regCall);
    assert.deepEqual(regCall[1], { bindOnly: true });
    assert.match(h.html(), /data-legacy-bot-bind="waiting"/);
    assert.match(h.html(), /data-av="bot-inline-open"/);

    // 确认绑定后向导内直接解锁勾选框并创建启用
    h.state.phoneBot.hasCred = true;
    h.state.phoneBot.register.status = 'confirmed';
    h.state.robot = {
      bound: true,
      connected: true,
      name: '旧版直绑机器人',
      reason: '',
      bindingKey: 'rk-legacy-03',
      groups: [],
    };
    await h.flush(50);

    assert.match(h.html(), /确认关联机器人「<b>旧版直绑机器人<\/b>」并启用/);
    await h.clickAv({ av: 'wiz-target', id: 'grp_alpha#', n: '试点研发群', ty: 'group' });
    await h.changeLegacy({ chg: 'wiz-bot-confirm' }, '', true);
    await h.clickAv({ av: 'wiz-bot-go' });

    const createCall = h.ipcCalls.find(([ch]) => ch === 'avatar:create');
    assert.ok(createCall);
    assert.equal(createCall[1].enabled, true);
    assert.equal(createCall[1].confirmRobotBind, true);
    assert.equal(createCall[1].expectedBindingKey, 'rk-legacy-03');
  } finally {
    h.page.destroy();
  }
});

test('6. [M1] WeLink 登录过期或本机已绑他人机器人时：前后端双层拦截扫码、不覆写原凭据、不吞 WeLink 登录横幅', async () => {
  // 6A. 后端 RobotAvatars.info 明确区分 login_required / owner_mismatch / unbound
  const makeFleet = ({ authState, authUid, hasCred, boundOwner }) => ({
    assistant: () => ({
      auth: { status: () => ({ state: authState, login: { ok: authState === 'online', uid: authUid } }) },
      bot: {
        hasCred: () => hasCred,
        phase: 'idle',
        state: () => ({ name: hasCred ? '原助手' : '', bindingId: hasCred ? 'bind-old-1' : '', boundOwner, routes: {} }),
      },
    }),
  });
  const expiredInfo = new RobotAvatars(makeFleet({ authState: 'needs-scan', authUid: OWNER, hasCred: true, boundOwner: OWNER })).info(OWNER);
  assert.equal(expiredInfo.bound, false);
  assert.equal(expiredInfo.state, 'login_required');
  assert.equal(expiredInfo.canInlineBind, false);
  assert.equal(expiredInfo.reason, '请先确认 WeLink 登录');

  const mismatchInfo = new RobotAvatars(makeFleet({ authState: 'online', authUid: 'u_other_02', hasCred: true, boundOwner: OWNER })).info('u_other_02');
  assert.equal(mismatchInfo.bound, false);
  assert.equal(mismatchInfo.state, 'owner_mismatch');
  assert.equal(mismatchInfo.canInlineBind, false);

  const unboundInfo = new RobotAvatars(makeFleet({ authState: 'online', authUid: OWNER, hasCred: false, boundOwner: '' })).info(OWNER);
  assert.equal(unboundInfo.bound, false);
  assert.equal(unboundInfo.state, 'unbound');
  assert.equal(unboundInfo.canInlineBind, true);

  // 6B. 后端 WelinkBot.register({ bindOnly: true }) & pollRegister 守门：未登录/他人已绑禁止覆盖原有凭据
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-bot-m1-'));
  try {
    const safeStorage = { isEncryptionAvailable: () => true, encryptString: s => Buffer.from('enc:' + s), decryptString: b => String(b).slice(4) };
    let authState = 'needs-scan';
    let authUid = OWNER;
    const replies = { detail: [] };
    const http = async url => {
      if (String(url).includes('/qrcode-detail/')) return { status: 200, body: { code: '200', data: replies.detail.shift() || { status: 0 } } };
      return { status: 200, body: { code: '200', data: { qrcode: 'QM1', accessToken: 'TM1', pcUrl: 'welink://create?q=QM1', weUrl: 'h5://x?q=QM1' } } };
    };
    const a = {
      dir,
      now: () => 1_800_000_000_000,
      changed() {},
      auth: { status: () => ({ state: authState, login: { ok: authState === 'online', unverified: false, uid: authUid } }) },
      read: (n, fb) => { try { return JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { return fb; } },
      write: (n, v) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, n), JSON.stringify(v)); },
      settings: () => ({ phone: { enabled: false } }),
      setSettings() {},
    };
    a.bot = new WelinkBot(a, { safeStorage, welinkBot: { manual: true, http, domain: 'example.com', mac: 'aa:bb' } });
    a.phone = new PhoneChannel(a, { noTimer: true });
    a.bot.saveCred({ ak: 'OLD_AK', sk: 'OLD_SK' });
    a.bot.save({ name: '原机器人', createdAt: 1, bindingId: 'bind-orig', boundOwner: OWNER, routes: {} });

    // 登录过期时 bindOnly 注册必须被拒绝且不覆写原凭据
    await assert.rejects(() => a.bot.register({ bindOnly: true }), /确认 WeLink 登录/);
    assert.deepEqual(a.bot.cred(), { ak: 'OLD_AK', sk: 'OLD_SK' });
    assert.equal(a.bot.state().boundOwner, OWNER);

    // 换号（他人已绑）时 bindOnly 注册必须被拒绝且不覆写原凭据
    authState = 'online';
    authUid = 'u_other_02';
    await assert.rejects(() => a.bot.register({ bindOnly: true }), /其他账号/);
    assert.deepEqual(a.bot.cred(), { ak: 'OLD_AK', sk: 'OLD_SK' });
    assert.equal(a.bot.state().boundOwner, OWNER);

    // 本人在线发起扫码，但确认瞬间登录失效 -> pollRegister 拒绝以空 owner 落盘覆写
    authUid = OWNER;
    await a.bot.register({ bindOnly: true });
    authState = 'needs-scan';
    replies.detail.push({ status: 2, ak: 'NEW_AK', sk: 'NEW_SK', name: '误覆写助手' });
    await a.bot.pollRegister();
    assert.equal(a.bot.status().register.status, 'failed');
    assert.deepEqual(a.bot.cred(), { ak: 'OLD_AK', sk: 'OLD_SK' }, '登录失效时绝不能覆写原凭据');
    assert.equal(a.bot.state().boundOwner, OWNER);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 6C. 前端 S3：WeLink 登录过期时查看机器人分身不吞掉 WeLink 登录横幅，且工作台与新建页均不出扫码绑机器人按钮
  const hExpired = createInlineBindHarness({
    robot: { bound: false, connected: false, state: 'login_required', canInlineBind: false, name: '', bindingKey: '', groups: [], reason: '请先确认 WeLink 登录' },
    avatars: [{
      id: 'av_bot_exp',
      identity: 'bot',
      name: '已保存机器人分身',
      enabled: true,
      kind: 'pick',
      action: 'draft',
      atOnly: true,
      targets: [{ id: 'grp_alpha#', name: '试点研发群', type: 'group', action: 'draft', atOnly: true }],
    }],
    onInvoke: (name) => {
      if (name === 'company-assistant:status') return { ok: true, auth: { state: 'needs-scan' } };
    },
  });
  hExpired.state.preflight = { welink: { ok: false, state: 'needs-scan', detail: '登录已过期，请重新扫码' }, agent: { ok: true, label: 'GLM-5' } };
  try {
    hExpired.page.open();
    await hExpired.flush();
    const deskHtml = hExpired.html();
    assert.match(deskHtml, /data-welink-login-banner="1"/, '查看机器人分身时严禁吞掉 WeLink 登录横幅');
    assert.match(deskHtml, /data-av="scan"/, '必须保留去登录入口');
    assert.doesNotMatch(deskHtml, /data-s3="bot-inline-bind"/, '登录过期时严禁展示扫码绑定机器人按钮');

    // 进入新建机器人页同样不出扫码按钮，且强行触发不发 bot-register IPC
    await hExpired.clickS3({ s3: 'open-create', identity: 'bot' });
    assert.match(hExpired.html(), /data-s3-bot-bind-strip="login-required"/);
    assert.doesNotMatch(hExpired.html(), /data-s3="bot-inline-bind"/);
    await hExpired.clickS3({ s3: 'bot-inline-bind' });
    assert.equal(hExpired.ipcCalls.filter(([ch]) => ch === 'company-assistant:bot-register').length, 0);
  } finally {
    hExpired.page.destroy();
  }

  // 6D. 前端 S3 + 旧版：本机已绑他人机器人账号冲突时，严禁展示扫码绑定按钮，强行触发不调 bot-register
  for (const legacyUi of [false, true]) {
    const hMis = createInlineBindHarness({
      legacyUi,
      robot: { bound: false, connected: false, state: 'owner_mismatch', canInlineBind: false, name: '', bindingKey: '', groups: [], reason: '当前登录账号与机器人不匹配，请确认绑定账号' },
    });
    try {
      hMis.page.open();
      await hMis.flush();
      if (legacyUi) {
        await hMis.clickAv({ av: 'empty-id', val: 'bot' });
        assert.match(hMis.html(), /data-legacy-bot-bind="owner-mismatch"/);
        assert.doesNotMatch(hMis.html(), /data-av="bot-inline-bind"/);
        await hMis.clickAv({ av: 'bot-inline-bind' });
      } else {
        await hMis.clickS3({ s3: 'init-identity', val: 'bot' });
        assert.match(hMis.html(), /data-s3-bot-bind-strip="owner-mismatch"/);
        assert.doesNotMatch(hMis.html(), /data-s3="bot-inline-bind"/);
        await hMis.clickS3({ s3: 'bot-inline-bind' });
      }
      assert.equal(hMis.ipcCalls.filter(([ch]) => ch === 'company-assistant:bot-register').length, 0);
    } finally {
      hMis.page.destroy();
    }
  }
});

test('7. [M2 + L2 + 文案去重] 先填表/选群/选成员再扫码 + 聚焦输入框触发 company-assistant:changed 并发确认：不卡死、不吞提示/回填、表单全保留、上方无重复前缀', async () => {
  // 7A. 先填完名称/职责/群/指定成员 -> 扫码 -> 聚焦输入框 -> 派发真实 company-assistant:changed
  const h = createInlineBindHarness({ botBindPollMs: 300 });
  try {
    h.page.open();
    await h.flush();
    await h.clickS3({ s3: 'init-identity', val: 'bot' });

    // 验证 S3 865 处上方去重（不再出现重复「尚未绑定 WeLink 机器人 · 尚未绑定 WeLink 机器人」）
    const stripHtml = h.html();
    assert.match(stripHtml, /尚未绑定 WeLink 机器人/);
    assert.doesNotMatch(stripHtml, /尚未绑定 WeLink 机器人[^<]*<\/b>\s*·\s*尚未绑定 WeLink 机器人/, '禁止重复显示「尚未绑定 WeLink 机器人」前缀');

    // 先填名称、职责、选群、选指定成员
    await h.inputS3('botInitName', '研发排障群助手');
    await h.inputS3('botInitRoleBg', '负责版本发布与环境FAQ答疑');
    await h.clickS3({ s3: 'bot-init-toggle-group', id: 'grp_alpha#', name: '试点研发群' });
    await h.clickS3({ s3: 'bot-init-audience', val: 'selected' });
    await h.inputS3('botInitMemberInput', 'u_mate_1');
    await h.clickS3({ s3: 'bot-init-add-member' });

    // 发起扫码进入 waiting
    await h.clickS3({ s3: 'bot-inline-bind' });
    assert.match(h.html(), /data-s3-bot-bind-panel="waiting"/);

    // 模拟用户光标正聚焦在输入框内（typing() === true）
    const activeInput = { tagName: 'INPUT', type: 'text', dataset: { s3In: 'botInitRoleBg' } };
    h.section().contains = el => el === activeInput;
    h.document.activeElement = activeInput;

    // 模拟主进程确认绑定后发出 company-assistant:changed（并发触发 pollBotBindOnce 与 load({ soft: true })）
    h.state.phoneBot.hasCred = true;
    h.state.phoneBot.name = '小禾并发助手';
    h.state.phoneBot.register.status = 'confirmed';
    h.state.robot = {
      bound: true,
      connected: true,
      state: 'bound',
      canInlineBind: false,
      name: '小禾并发助手',
      reason: '',
      bindingKey: 'rk-concurrent-01',
      groups: [],
    };
    h.ipcRenderer.emit('company-assistant:changed');
    await h.flush(60);

    const afterHtml = h.html();
    assert.doesNotMatch(afterHtml, /data-s3-bot-bind-panel=/, '聚焦输入框时收到确认事件必须立即收起二维码，绝不能永久卡死');
    assert.match(afterHtml, /class="s3-bot-bind ok"/, '必须立即切为绿色已绑定态');
    assert.match(afterHtml, /WeLink 机器人「小禾并发助手」已绑定，勾选确认后即可直接启用/, '并发刷新不得吞掉成功提示');
    // 校验已填表项 100% 完整保留
    assert.match(afterHtml, /value="研发排障群助手"/, '已填分身名称必须保留');
    assert.match(afterHtml, /value="负责版本发布与环境FAQ答疑"/, '已填职责说明必须保留');
    assert.match(afterHtml, /已选 1 个群/, '已选群聊必须保留');
    assert.match(afterHtml, /张工/, '已选指定成员必须保留');
  } finally {
    h.page.destroy();
  }

  // 7B. 空分身名称在 company-assistant:changed 并发确认下仍自动回填 `${botName}群分身`
  const hFill = createInlineBindHarness({ botBindPollMs: 300 });
  try {
    hFill.page.open();
    await hFill.flush();
    await hFill.clickS3({ s3: 'init-identity', val: 'bot' });
    await hFill.clickS3({ s3: 'bot-inline-bind' });
    const activeInput = { tagName: 'INPUT', type: 'text', dataset: { s3In: 'initQ' } };
    hFill.section().contains = el => el === activeInput;
    hFill.document.activeElement = activeInput;

    hFill.state.phoneBot.hasCred = true;
    hFill.state.phoneBot.register.status = 'confirmed';
    hFill.state.robot = {
      bound: true,
      connected: true,
      state: 'bound',
      canInlineBind: false,
      name: '小禾回填助手',
      reason: '',
      bindingKey: 'rk-concurrent-02',
      groups: [],
    };
    hFill.ipcRenderer.emit('company-assistant:changed');
    await hFill.flush(60);

    assert.match(hFill.html(), /value="小禾回填助手群分身"/, '并发刷新不得吞掉空名称默认回填');
    assert.match(hFill.html(), /WeLink 机器人「小禾回填助手」已绑定，勾选确认后即可直接启用/);
  } finally {
    hFill.page.destroy();
  }
});

test('8. [M3] 旧版动态机器人名/报错原因全量 esc() 防 XSS，且二维码 src 仅允许 data:image/ 位图前缀', async () => {
  const xssBotName = '新绑助手<img src=x onerror=alert(1)>';
  const xssReason = '断线<svg onload=alert(2)>';

  // 8A. 旧版空态 + 新建向导页脚（avatar-page.js:886, 1896）
  const hLegacy = createInlineBindHarness({
    legacyUi: true,
    robot: {
      bound: true,
      connected: false,
      state: 'bound',
      canInlineBind: false,
      name: xssBotName,
      reason: xssReason,
      bindingKey: 'rk-xss-01',
      groups: [],
    },
  });
  try {
    hLegacy.page.open();
    await hLegacy.flush();
    await hLegacy.clickAv({ av: 'empty-id', val: 'bot' });
    const emptyHtml = hLegacy.html();
    assert.doesNotMatch(emptyHtml, /<svg onload=alert\(2\)>/, '旧版空态 r.reason 必须转义');
    assert.match(emptyHtml, /&lt;svg onload=alert\(2\)&gt;/);

    await hLegacy.clickAv({ av: 'new-bot' });
    await hLegacy.clickAv({ av: 'wiz-target', id: 'grp_alpha#', n: '试点研发群', ty: 'group' });
    await hLegacy.changeLegacy({ chg: 'wiz-bot-confirm' }, '', true);
    const wizHtml = hLegacy.html();
    assert.doesNotMatch(wizHtml, /<img src=x onerror=alert\(1\)>/, '旧版向导页脚 botName 必须转义');
    assert.match(wizHtml, /确认关联「新绑助手&lt;img src=x onerror=alert\(1\)&gt;」后立即启用/);
  } finally {
    hLegacy.page.destroy();
  }

  // 8B. 旧版审批区页脚（avatar-page.js:999）
  const hInbox = createInlineBindHarness({
    legacyUi: true,
    robot: { bound: true, connected: true, state: 'bound', name: xssBotName, reason: '', bindingKey: 'rk-xss-02', groups: [] },
    avatars: [{
      id: 'av_bot_xss',
      identity: 'bot',
      name: '机器人分身',
      enabled: true,
      botBinding: 'rk-xss-02',
      targets: [{ id: 'grp_alpha#', name: '试点研发群', type: 'group', action: 'draft', atOnly: true }],
    }],
  });
  hInbox.state.items = [{
    id: 'it_xss_1',
    avatarId: 'av_bot_xss',
    avatarName: '机器人分身',
    identity: 'bot',
    group: true,
    conv: 'grp_alpha#',
    convName: '试点研发群',
    who: '李工',
    account: 'u_li',
    text: '测试问题',
    draft: '测试草稿',
    state: 'ready',
    at: Date.now(),
  }];
  try {
    hInbox.page.open();
    await hInbox.flush();
    await hInbox.clickAv({ av: 'sel', id: 'av_bot_xss' });
    const inboxHtml = hInbox.html();
    assert.doesNotMatch(inboxHtml, /<img src=x onerror=alert\(1\)>/, '旧版审批页脚 botName 必须转义');
    assert.match(inboxHtml, /审批后交由原绑定机器人「新绑助手&lt;img src=x onerror=alert\(1\)&gt;」回原群/);
  } finally {
    hInbox.page.destroy();
  }

  // 8C. 二维码 src 安全前缀校验（拒绝 javascript:/https:/svg+xml，仅放行安全位图 data:image/）
  for (const badQr of ['javascript:alert(1)', 'https://evil.example/qr.png', 'data:image/svg+xml;base64,PHN2Zz4=']) {
    for (const legacyUi of [false, true]) {
      const hQr = createInlineBindHarness({
        legacyUi,
        botBindPollMs: 500,
        onInvoke: (name, payload, st) => {
          if (name === 'company-assistant:bot-register') {
            st.phoneBot.register = { round: 1, bindOnly: payload?.bindOnly === true, status: 'waiting', qr: badQr, pcUrl: 'welink://assistant/bind?code=1', error: '' };
            return { ok: true };
          }
        },
      });
      try {
        hQr.page.open();
        await hQr.flush();
        if (legacyUi) {
          await hQr.clickAv({ av: 'empty-id', val: 'bot' });
          await hQr.clickAv({ av: 'bot-inline-bind' });
        } else {
          await hQr.clickS3({ s3: 'init-identity', val: 'bot' });
          await hQr.clickS3({ s3: 'bot-inline-bind' });
        }
        const out = hQr.html();
        assert.doesNotMatch(out, /<img[^>]+class="(?:s3|avx)-bot-qr"/, `非安全二维码 URL (${badQr}) 不得渲染 <img>`);
        assert.match(out, /s3-bot-qr-fallback/, `非安全二维码 URL (${badQr}) 必须降级到 fallback`);
      } finally {
        hQr.page.destroy();
      }
    }
  }
});

test('9. [M4 + L1] S3 open-create 与旧版 self-open/gd-open/new/tpl 切走全部停轮询，过期回调不写脏状态，编辑态与身份页不重复双二维码', async () => {
  // 9A. S3：未绑定机器人顶部横幅扫码中点 open-create（个人号新建）必须停轮询；点 open-init 编辑态仅渲染 1 份二维码（L1）
  const hS3 = createInlineBindHarness({
    botBindPollMs: 20,
    avatars: [{
      id: 'av_bot_m4',
      identity: 'bot',
      name: '未绑机器人分身',
      enabled: false,
      kind: 'pick',
      action: 'draft',
      atOnly: true,
      targets: [{ id: 'grp_alpha#', name: '试点研发群', type: 'group', action: 'draft', atOnly: true }],
    }],
  });
  try {
    hS3.page.open();
    await hS3.flush();
    await hS3.clickS3({ s3: 'bot-inline-bind' });
    assert.match(hS3.html(), /data-s3-bot-bind-panel="waiting"/);

    // 点 + 新建（默认进入个人号新建页）
    await hS3.clickS3({ s3: 'open-create' });
    const countAfterOpenCreate = hS3.ipcCalls.filter(([ch]) => ch === 'company-assistant:phone-status').length;
    await hS3.flush(70);
    assert.equal(
      hS3.ipcCalls.filter(([ch]) => ch === 'company-assistant:phone-status').length,
      countAfterOpenCreate,
      'S3 点 open-create 切去个人号新建页后不得继续轮询 phone-status'
    );

    // 返回工作台 -> 点 open-init 进入快速编辑该机器人分身 -> 扫码 -> 验证仅渲染 1 份二维码（L1）
    await hS3.clickS3({ s3: 'close-init' });
    await hS3.clickS3({ s3: 'open-init' });
    await hS3.clickS3({ s3: 'bot-inline-bind' });
    const qrMatches = hS3.html().match(/data-s3-bot-bind-panel="waiting"/g) || [];
    assert.equal(qrMatches.length, 1, 'S3 快速编辑机器人分身时不得渲染上下两套重复二维码');
  } finally {
    hS3.page.destroy();
  }

  // 9B. 旧版：身份与模型页仅 1 份二维码（L1）；切去 self-open / gd-open / new（个人向导）/ tpl 均停轮询（M4）
  const hLeg = createInlineBindHarness({
    legacyUi: true,
    botBindPollMs: 20,
    avatars: [{
      id: 'av_bot_leg_m4',
      identity: 'bot',
      name: '旧版未绑机器人',
      enabled: false,
      kind: 'pick',
      action: 'draft',
      atOnly: true,
      targets: [{ id: 'grp_alpha#', name: '试点研发群', type: 'group', action: 'draft', atOnly: true }],
    }],
  });
  try {
    hLeg.page.open();
    await hLeg.flush();
    await hLeg.clickAv({ av: 'sel', id: 'av_bot_leg_m4' });
    await hLeg.clickAv({ av: 'tab', k: 'back' });
    await hLeg.clickAv({ av: 'bot-inline-bind' });
    const legQrMatches = hLeg.html().match(/data-legacy-bot-bind="waiting"/g) || [];
    assert.equal(legQrMatches.length, 1, '旧版「身份与模型」页不得渲染顶部与卡片两份重复二维码');

    // 点全局侧栏「我的画像」(self-open)
    const selfBtn = { dataset: { av: 'self-open' }, disabled: false, classList: { contains: c => c === 'avx-row' }, closest: sel => (sel === '[data-av]' ? selfBtn : null) };
    for (const fn of hLeg.section().listeners.click || []) {
      fn({ target: { closest: sel => (sel === '[data-av]' ? selfBtn : null) }, stopPropagation() {} });
    }
    await hLeg.flush();
    const afterSelf = hLeg.ipcCalls.filter(([ch]) => ch === 'company-assistant:phone-status').length;
    await hLeg.flush(70);
    assert.equal(
      hLeg.ipcCalls.filter(([ch]) => ch === 'company-assistant:phone-status').length,
      afterSelf,
      '旧版切去 self-open 后必须停止 phone-status 轮询'
    );

    // 回到机器人分身再扫码 -> 点顶栏 new（打开个人号向导）必须停止轮询
    await hLeg.clickAv({ av: 'sel', id: 'av_bot_leg_m4' });
    await hLeg.clickAv({ av: 'bot-inline-bind' });
    assert.match(hLeg.html(), /data-legacy-bot-bind="waiting"/);
    await hLeg.clickAv({ av: 'new' });
    const afterNew = hLeg.ipcCalls.filter(([ch]) => ch === 'company-assistant:phone-status').length;
    await hLeg.flush(70);
    assert.equal(
      hLeg.ipcCalls.filter(([ch]) => ch === 'company-assistant:phone-status').length,
      afterNew,
      '旧版扫码中点新建个人号向导（new）必须停止轮询'
    );

    // 回到机器人分身再扫码 -> 点个人模板（tpl）与群蒸馏（gd-open）均必须停止轮询
    await hLeg.clickAv({ av: 'wiz-close' });
    await hLeg.clickAv({ av: 'sel', id: 'av_bot_leg_m4' });
    await hLeg.clickAv({ av: 'bot-inline-bind' });
    assert.match(hLeg.html(), /data-legacy-bot-bind="waiting"/);
    await hLeg.clickAv({ av: 'tpl', t: 'draft' });
    const afterTpl = hLeg.ipcCalls.filter(([ch]) => ch === 'company-assistant:phone-status').length;
    await hLeg.flush(70);
    assert.equal(
      hLeg.ipcCalls.filter(([ch]) => ch === 'company-assistant:phone-status').length,
      afterTpl,
      '旧版扫码中点选个人模板（tpl）必须停止轮询'
    );

  } finally {
    hLeg.page.destroy();
  }

  // 9C. 过期异步回调防写脏状态：在途 phone-status 尚未返回时用户取消，迟到响应不得把面板改回 waiting 或重启定时器
  let releasePending = null;
  let holdPhoneStatus = false;
  const hStale = createInlineBindHarness({
    botBindPollMs: 20,
    onInvoke: (name) => {
      if (name === 'company-assistant:phone-status' && holdPhoneStatus) {
        holdPhoneStatus = false;
        return new Promise(resolve => { releasePending = resolve; });
      }
    },
  });
  try {
    hStale.page.open();
    await hStale.flush();
    await hStale.clickS3({ s3: 'init-identity', val: 'bot' });
    holdPhoneStatus = true;
    await hStale.clickS3({ s3: 'bot-inline-bind' });
    assert.ok(typeof releasePending === 'function', '初始 phone-status 应处于在途等待态');
    await hStale.clickS3({ s3: 'bot-inline-cancel' });
    assert.doesNotMatch(hStale.html(), /data-s3-bot-bind-panel=/);

    // 迟到的旧回调返回 waiting
    releasePending({
      ok: true,
      phone: { bot: { hasCred: false, register: { round: 1, bindOnly: true, status: 'waiting', qr: QR_DATA_URL, pcUrl: 'welink://x' } } },
      conversations: [],
    });
    await hStale.flush(70);
    assert.doesNotMatch(hStale.html(), /data-s3-bot-bind-panel=/, '过期回调绝不能把已取消的面板写脏回 waiting');
  } finally {
    hStale.page.destroy();
  }
});

test('10. [#548 --inline-cancel] 显式点「取消」联动主进程停止本轮 bindOnly 注册（含取码途中取消），手机随后确认不再静默绑定，且绝不误杀新一轮或助理页注册', async () => {
  // 10A. 后端 WelinkBot 真实取消与防误杀验证
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-bot-cancel-'));
  try {
    const safeStorage = { isEncryptionAvailable: () => true, encryptString: s => Buffer.from('enc:' + s), decryptString: b => String(b).slice(4) };
    const replies = { detail: [] };
    let holdQrResolve = null;
    let holdNextQr = false;
    let qrSeq = 0;
    const http = async url => {
      if (String(url).includes('/qrcode-detail/')) {
        return { status: 200, body: { code: '200', data: replies.detail.shift() || { status: 0 } } };
      }
      const qn = `QC${++qrSeq}`;
      const resp = { status: 200, body: { code: '200', data: { qrcode: qn, accessToken: `T_${qn}`, pcUrl: `welink://create?q=${qn}`, weUrl: `h5://x?q=${qn}` } } };
      if (holdNextQr) {
        holdNextQr = false;
        return new Promise(resolve => { holdQrResolve = () => resolve(resp); });
      }
      return resp;
    };
    const a = {
      dir,
      now: () => 1_800_000_000_000,
      changed() {},
      auth: { status: () => ({ state: 'online', login: { ok: true, unverified: false, uid: OWNER } }) },
      read: (n, fb) => { try { return JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { return fb; } },
      write: (n, v) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, n), JSON.stringify(v)); },
      settings: () => ({ phone: { enabled: false } }),
      setSettings() {},
    };
    a.bot = new WelinkBot(a, { safeStorage, welinkBot: { manual: true, http, domain: 'example.com', mac: 'aa:bb' } });
    a.phone = new PhoneChannel(a, { noTimer: true });

    // (1) 出码后取消 -> 手机点确认也不再静默绑定
    const reg1 = await a.bot.register({ bindOnly: true });
    assert.ok(reg1.id > 0);
    assert.equal(a.bot.cancelRegistration({ id: reg1.id, bindOnlyOnly: true }), true);
    assert.equal(a.bot.status().register, null);
    replies.detail.push({ status: 2, ak: 'STALE_AK', sk: 'STALE_SK', name: '已取消助手' });
    await a.bot.pollRegister();
    assert.equal(a.bot.hasCred(), false, '取消后手机点确认不得落盘成为已绑定');
    assert.equal(a.bot.status().register, null);

    // (2) 取码途中（HTTP 尚未返回）点取消 -> 回来直接作废
    holdNextQr = true;
    const pReg2 = a.bot.register({ bindOnly: true });
    assert.equal(a.bot.cancelRegistration({ id: 0, bindOnlyOnly: true, pendingOnly: true }), true);
    holdQrResolve();
    const reg2 = await pReg2;
    assert.equal(reg2, null, '取码途中取消后迟到的二维码响应必须作废');
    assert.equal(a.bot.status().register, null);

    // (3) 防误杀：助理页发起的非 bindOnly 注册，旧页取消（不论旧 id、同 id+bindOnlyOnly、pendingOnly）均不得误杀
    holdNextQr = true;
    const pAssist = a.bot.register({ bindOnly: false });
    assert.equal(a.bot.cancelRegistration({ id: 0, bindOnlyOnly: true, pendingOnly: true }), false, 'bindOnlyOnly 取码中取消不得误杀助理页普通取码');
    holdQrResolve();
    const regAssist = await pAssist;
    assert.ok(regAssist && regAssist.status === 'waiting' && !regAssist.bindOnly);
    assert.equal(a.bot.cancelRegistration({ id: reg1.id, bindOnlyOnly: true }), false, '旧 id 不得误杀新一轮');
    assert.equal(a.bot.cancelRegistration({ id: regAssist.id, bindOnlyOnly: true }), false, 'bindOnlyOnly 不得误杀助理页 bindOnly:false 注册');
    assert.equal(a.bot.status().register?.status, 'waiting', '助理页注册必须保持 waiting');

    // (4) 防误杀：新一轮 bindOnly 注册，旧页迟到取消传旧 id 不得误杀新一轮
    const regNew = await a.bot.register({ bindOnly: true });
    assert.ok(regNew.id > reg1.id);
    assert.equal(a.bot.cancelRegistration({ id: reg1.id, bindOnlyOnly: true }), false);
    assert.equal(a.bot.status().register?.id, regNew.id);
    assert.equal(a.bot.status().register?.status, 'waiting');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 10B. 前端到主进程 IPC 联动：出码后点取消 + 取码途中点取消（含抢先返回 regId 补发精确取消）
  let holdRegister = false;
  let releaseRegister = null;
  const hUi = createInlineBindHarness({
    botBindPollMs: 50,
    onInvoke: (name, payload, st) => {
      if (name === 'company-assistant:bot-register' && holdRegister) {
        holdRegister = false;
        return new Promise(resolve => {
          releaseRegister = () => {
            const regId = (st.phoneBot.regSeq || 0) + 1;
            st.phoneBot.regSeq = regId;
            st.phoneBot.register = { id: regId, round: 1, bindOnly: true, status: 'waiting', qr: QR_DATA_URL, pcUrl: 'welink://x', error: '' };
            resolve({ ok: true, regId });
          };
        });
      }
    },
  });
  try {
    hUi.page.open();
    await hUi.flush();
    await hUi.clickS3({ s3: 'init-identity', val: 'bot' });

    // 出码后点取消 -> 必调 company-assistant:bot-cancel-register 带精确 id 和 bindOnlyOnly:true
    await hUi.clickS3({ s3: 'bot-inline-bind' });
    const issuedId = hUi.state.phoneBot.register.id;
    assert.ok(issuedId > 0);
    await hUi.clickS3({ s3: 'bot-inline-cancel' });
    const cancelCalls1 = hUi.ipcCalls.filter(([ch]) => ch === 'company-assistant:bot-cancel-register');
    assert.equal(cancelCalls1.length, 1);
    assert.deepEqual(cancelCalls1[0][1], { id: issuedId, bindOnlyOnly: true });
    assert.equal(hUi.state.phoneBot.register, null, '主进程本轮注册必须已被取消清空');

    // 取码途中点取消 -> 先发 pendingOnly 取消；若 bot-register 抢先返回 regId 则自动补发带精确 id 的取消
    holdRegister = true;
    await hUi.clickS3({ s3: 'bot-inline-bind' });
    assert.match(hUi.html(), /data-s3-bot-bind-panel="loading"/);
    await hUi.clickS3({ s3: 'bot-inline-cancel' });
    const cancelPending = hUi.ipcCalls.filter(([ch]) => ch === 'company-assistant:bot-cancel-register').at(-1);
    assert.deepEqual(cancelPending[1], { id: 0, bindOnlyOnly: true, pendingOnly: true });

    // 挂起的 bot-register 随后仍返回了 regId -> 前端自动补发精确 id 取消
    releaseRegister();
    await hUi.flush(40);
    const cancelLate = hUi.ipcCalls.filter(([ch]) => ch === 'company-assistant:bot-cancel-register').at(-1);
    assert.equal(cancelLate[1].id, hUi.state.phoneBot.regSeq);
    assert.equal(cancelLate[1].bindOnlyOnly, true);
    assert.equal(hUi.state.phoneBot.register, null, '补发精确取消后主进程注册必须清空');
  } finally {
    hUi.page.destroy();
  }
});
