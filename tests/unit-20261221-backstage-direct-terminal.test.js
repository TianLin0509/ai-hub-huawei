'use strict';
// 2026-12-21：HUB-H 所有「后台」按钮点了默认立即打开对应真实终端
// 覆盖：
//   1) 全部 8 个 backstage-jump 业务入口均已接入 recreate，且无论健康/卡住/报错/休眠，点击「后台」直接打开真实终端，不经诊断拦截层；
//   2) 诊断信息挪到终端顶部返回条单行摘要 + 二级「诊断…」按钮，完整保留诊断/修复/复制能力；
//   3) 会话未起或已退出时 2 秒内出可见启动反馈并就地拉起会话进终端；失败给人话原因 + 「重试」按钮（可重试成功）+ 「诊断…」；
//   4) 按钮文案保持「后台」不变（不静默改写成「需配置」）；
//   5) AvatarFleet.openSession 与 MeetingCompanion.openSession 复用既有拉起逻辑；
//   6) 群聊成员双屏「后台」在休眠时不被禁用，点击就地唤醒并切入 PTY 真实终端，失败给人话原因与「重试」按钮。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function createFakeDom() {
  const byId = new Map();
  let clickHandler = null;
  let keydownHandler = null;
  const makeNode = (tag = 'div') => {
    const children = [];
    const node = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      style: { setProperty() {} },
      dataset: {},
      hidden: false,
      disabled: false,
      textContent: '',
      title: '',
      innerHTML: '',
      isConnected: false,
      offsetWidth: 280,
      offsetHeight: 160,
      listeners: {},
      children,
      parentElement: null,
      classList: {
        _set: new Set(),
        toggle(c, f) { if (f === undefined) { if (this._set.has(c)) this._set.delete(c); else this._set.add(c); } else if (f) this._set.add(c); else this._set.delete(c); },
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        contains(c) { return this._set.has(c); },
      },
      setAttribute(k, v) { this['attr:' + k] = String(v); },
      getAttribute(k) { return this['attr:' + k] ?? null; },
      hasAttribute(k) { return ('attr:' + k) in this; },
      addEventListener(type, fn) { this.listeners[type] = fn; },
      append(...items) {
        for (const item of items) {
          if (item && typeof item === 'object') { item.parentElement = this; item.isConnected = true; children.push(item); }
        }
      },
      replaceChildren(...items) { children.length = 0; this.append(...items); },
      insertBefore(item) { this.append(item); return item; },
      matches: () => false,
      closest: () => null,
      getBoundingClientRect: () => ({ top: 40, bottom: 68, left: 800, right: 900, width: 100, height: 28 }),
      querySelector(sel) {
        if (sel === '[data-hub-bs-diag-summary]') {
          if (!this._diagSummary) this._diagSummary = makeNode('span');
          return this._diagSummary;
        }
        if (sel === '[data-hub-bs-elapsed]') {
          if (!this._elapsed) this._elapsed = makeNode('em');
          return this._elapsed;
        }
        if (sel === '.hub-bs-why') {
          if (!this._why) this._why = makeNode('p');
          return this._why;
        }
        return null;
      },
      querySelectorAll: () => [],
      remove() {
        this.isConnected = false;
        if (byId.get(this.id) === this) byId.delete(this.id);
      },
    };
    return node;
  };
  const body = {
    append(node) { node.isConnected = true; if (node.id) byId.set(node.id, node); },
  };
  const doc = {
    body,
    hidden: false,
    createElement: makeNode,
    getElementById: id => byId.get(id) || null,
    addEventListener(type, fn) { if (type === 'click') clickHandler = fn; if (type === 'keydown') keydownHandler = fn; },
    querySelectorAll: () => [],
  };
  return { doc, byId, makeNode, getClickHandler: () => clickHandler, getKeydownHandler: () => keydownHandler };
}

test('全部 7 个公开业务入口源码均已注册 recreate 且不拦截直接进终端', () => {
  const specs = [
    ['renderer/company-assistant-page.js', /registerBackstageSource\('assistant'[\s\S]*?recreate:/],
    ['renderer/avatar-page.js', /registerBackstageSource\('avatar'[\s\S]*?recreate:[\s\S]*?'open-session'/],
    ['renderer/company-meeting-layout.js', /registerBackstageSource\('meeting'[\s\S]*?recreate:[\s\S]*?'meeting-open-session'/],
    ['renderer/company-forum-page.js', /registerBackstageSource\('forum'[\s\S]*?recreate:/],
    ['renderer/company-ppt-page.js', /registerBackstageSource\('ppt'[\s\S]*?recreate:/],
    ['renderer/company-ppt-page.js', /registerBackstageSource\('ppt-make'[\s\S]*?recreate:/],
    ['renderer/company-ppt-page.js', /registerBackstageSource\('ppt-imgtext'[\s\S]*?recreate:/],
  ];
  for (const [file, re] of specs) {
    assert.match(read(file), re, `${file} 应配置 recreate`);
  }
  assert.match(read('main/ipc/avatar-handlers.js'), /'open-session':\s*\(s,\s*r\)\s*=>\s*s\.openSession/);
  assert.match(read('core/company-assistant/meeting-ipc.js'), /'meeting-open-session':\s*r\s*=>\s*m\.openSession/);
  assert.match(read('renderer/renderer.js'), /openRealTerminalFromMenu\(sessionId,\s*'pty'\)/);
});

test('会话未起或已退出：立即可见启动反馈、就地拉起并直进真实终端；顶部条异步补诊断摘要', async () => {
  const bs = require('../renderer/backstage-jump');
  bs._reset();
  const { doc, byId, makeNode, getClickHandler, getKeydownHandler } = createFakeDom();
  const opened = [];
  let resolveRecreate = null;
  let recreateCalls = 0;
  const win = {
    innerWidth: 1440, innerHeight: 900,
    setInterval: () => 1, clearInterval() {}, localStorage: null,
    __hubSessionRuntime: id => (id === 's-new' ? { state: 'running', lastOutputAt: Date.now() - 1000 } : null),
    __hubOpenBackstage: async id => {
      if (id === 's-dead') return { ok: false };
      opened.push(id);
      return { ok: true };
    },
  };
  bs.installBackstageJump({ document: doc, window: win });
  bs.registerBackstageSource('avatar', {
    label: '分身',
    reopen() {},
    diagnose: () => ({ error: '', capability: { codeagent: true, api: false } }),
    recreate: () => {
      recreateCalls += 1;
      return new Promise(resolve => { resolveRecreate = resolve; });
    },
  });

  // 场景 A：会话未起（sessionId === ''）
  const btn = makeNode('button');
  btn.isConnected = true;
  btn.dataset = { hubBackstage: '', hubBackstageFrom: 'avatar' };
  getClickHandler()({ target: { closest: sel => (sel === '[data-hub-backstage]' ? btn : null) }, preventDefault() {}, stopPropagation() {} });
  // 0ms 即出可见启动反馈（远小于 2 秒要求）
  const launching = byId.get('hub-bs-pop');
  assert.ok(launching, '点击未起会话的「后台」立即弹出启动反馈');
  assert.match(launching.className, /hub-bs-launching/);
  assert.match(launching.innerHTML, /正在启动分身后台会话/);
  assert.equal(recreateCalls, 1);

  resolveRecreate('s-new');
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(opened, ['s-new'], '拉起后直接打开真实终端');
  assert.equal(btn.dataset.hubBackstage, 's-new', '按钮缓存更新为新会话 id');
  assert.equal(byId.get('hub-bs-pop'), undefined, '成功后启动提示自动收起');
  const bar = byId.get('hub-bs-return');
  assert.ok(bar, '进入终端后顶部条出现');
  assert.match(bar.innerHTML, /返回分身/);
  assert.match(bar.innerHTML, /诊断…/);
  assert.equal(bar._diagSummary.hidden, false, '异步诊断摘要已填入顶部一行');
  assert.equal(bar._diagSummary.textContent, '后台正常');

  // 场景 B：会话已退出（__hubOpenBackstage 返回 ok:false）同样自动拉起
  opened.length = 0;
  const p2 = bs.openTerminal(btn, 's-dead', 'avatar');
  await new Promise(r => setTimeout(r, 5));
  assert.equal(recreateCalls, 2);
  resolveRecreate('s-new');
  const r2 = await p2;
  assert.equal(r2.ok, true);
  assert.equal(r2.launched, true);
  // 场景 C：启动期间点击页面空白不误关，按 Esc 取消后异步拉起完成不再误跳终端
  opened.length = 0;
  const p3 = bs.openTerminal(btn, '', 'avatar');
  await new Promise(r => setTimeout(r, 5));
  assert.ok(byId.get('hub-bs-pop'), '启动中弹层已出现');
  getClickHandler()({ target: { closest: () => null }, preventDefault() {}, stopPropagation() {} });
  assert.ok(byId.get('hub-bs-pop'), '点击空白处不误关启动中提示');
  getKeydownHandler()({ key: 'Escape' });
  assert.equal(byId.get('hub-bs-pop'), undefined, '按 Esc 取消启动提示');
  resolveRecreate('s-new');
  const r3 = await p3;
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, 'canceled');
  assert.deepEqual(opened, [], '取消后不再误跳进终端');
  bs._reset();
});

test('就地拉起失败：给出人话原因 + 「重试」按钮（重试成功直进终端）+ 「诊断…」入口', async () => {
  const bs = require('../renderer/backstage-jump');
  bs._reset();
  const { doc, byId, makeNode } = createFakeDom();
  const opened = [];
  let attempt = 0;
  const win = {
    innerWidth: 1440, innerHeight: 900,
    setInterval: () => 1, clearInterval() {}, localStorage: null,
    __hubSessionRuntime: () => null,
    __hubOpenBackstage: async id => { opened.push(id); return { ok: true }; },
  };
  bs.installBackstageJump({ document: doc, window: win });
  bs.registerBackstageSource('meeting', {
    label: '会议',
    reopen() {},
    diagnose: () => ({ error: 'CodeAgent 未安装', capability: { codeagent: false, api: false } }),
    recreate: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("Error invoking remote method 'company-assistant:meeting-open-session': Error: 请先开始或选择一场会议");
      return 's-meeting-2';
    },
  });

  const btn = makeNode('button');
  btn.isConnected = true;
  btn.dataset = { hubBackstage: '', hubBackstageFrom: 'meeting' };
  const r1 = await bs.openTerminal(btn, '', 'meeting');
  assert.equal(r1.ok, false);
  const errPop = byId.get('hub-bs-pop');
  assert.ok(errPop);
  assert.match(errPop.innerHTML, /请先开始或选择一场会议/);
  assert.doesNotMatch(errPop.innerHTML, /Error invoking remote method/, '剥离 Electron IPC 英文前缀，只给人话原因');
  assert.match(errPop.innerHTML, /data-hub-bs-retry/);
  assert.match(errPop.innerHTML, /data-hub-bs-open-diag/);

  // 点「重试」再次拉起并成功进入终端
  const retryBtn = { disabled: false, textContent: '重试' };
  await errPop.listeners.click({ target: { closest: sel => (sel === '[data-hub-bs-retry]' ? retryBtn : null) } });
  assert.equal(attempt, 2);
  assert.deepEqual(opened, ['s-meeting-2']);
  assert.ok(byId.get('hub-bs-return'));
  bs._reset();
});

test('群聊成员双屏「后台」：休眠时可点，点击就地唤醒并切入 PTY 真实终端，失败给原因与重试', async () => {
  const { createGroupMemberSplit } = require('../renderer/group-member-split');
  const { doc, makeNode } = createFakeDom();
  const host = makeNode('div');
  let sessionState = { id: 'm-1', status: 'dormant', kind: 'codeagent' };
  let mode = 'card';
  let resumeAttempts = 0;
  const split = createGroupMemberSplit({
    document: doc,
    host,
    before: null,
    services: {
      members: () => [{ sid: 'm-1', label: '成员A', kind: 'codeagent' }],
      session: sid => (sid === 'm-1' ? sessionState : null),
      logo: () => '',
      status: s => (s?.status === 'dormant' ? '休眠' : '空闲'),
      running: () => false,
      stop: async () => {},
      resume: async () => {
        resumeAttempts += 1;
        if (resumeAttempts === 1) throw new Error('网络抖动，唤醒超时');
        sessionState = { id: 'm-1', status: 'idle', kind: 'codeagent' };
      },
      createView: () => ({
        mode: () => mode,
        toggleMode: () => { mode = mode === 'pty' ? 'card' : 'pty'; },
        setVisible() {},
        updateStatus() {},
        captureReading: () => null,
        restoreReading() {},
        dispose() {},
      }),
    },
  });
  split.open({ id: 'room-1', focusedSub: 'm-1' });
  split.setMode('two');
  // 找到左屏「后台」按钮与错误区
  const stage = split.root.children.find(c => c.className === 'gms-stage');
  const leftPane = stage.children[0];
  const header = leftPane.children[0];
  const errBox = leftPane.children[1];
  const bsBtn = header.children.find(c => c.textContent === '后台');
  assert.ok(bsBtn, '存在文案为「后台」的按钮');
  assert.equal(bsBtn.disabled, false, '休眠成员的「后台」按钮不再被禁用');

  // 第 1 次点击：唤醒失败 → 显示人话原因 + 「重试」按钮
  await bsBtn.listeners.click();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(resumeAttempts, 1);
  assert.equal(errBox.hidden, false);
  const retryBtn = errBox.children.find(c => c.textContent === '重试');
  assert.ok(retryBtn, '失败后给出「重试」按钮');
  assert.match(errBox.children[0].textContent, /网络抖动，唤醒超时/);

  // 点「重试」→ 唤醒成功并立即切入 PTY 真实终端
  await retryBtn.listeners.click();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(resumeAttempts, 2);
  assert.equal(mode, 'pty', '唤醒后直接切入真实终端');
  assert.equal(errBox.hidden, true);
  assert.equal(bsBtn.textContent, '后台', '按钮文案保持「后台」不变');
});

test('MeetingCompanion.openSession 与 AvatarFleet.openSession 复用既有拉起逻辑', async () => {
  const { MeetingCompanion } = require('../core/company-assistant/meeting');
  let ensured = 0;
  const fakeMeetings = Object.create(MeetingCompanion.prototype);
  let loaded = { id: 'm1', sessionId: '', title: '周会' };
  fakeMeetings.load = () => loaded;
  fakeMeetings.deps = {
    getSession: sid => (sid === 'sess-m1' ? { id: sid } : null),
    getSessionMetadata: () => null,
  };
  fakeMeetings.ensureLane = async (id, slot) => {
    assert.equal(id, 'm1');
    assert.equal(slot, 'job');
    ensured += 1;
    loaded = { ...loaded, sessionId: 'sess-m1' };
  };
  await assert.rejects(() => fakeMeetings.openSession(''), /请先开始或选择一场会议/);
  const mr = await fakeMeetings.openSession('m1');
  assert.deepEqual(mr, { ok: true, sessionId: 'sess-m1' });
  assert.equal(ensured, 1);

  // 旧会话存在 metadata 但 resumeSession 抛错时，优雅降级走 ensureLane 重拉起
  loaded = { id: 'm1', sessionId: 'sess-stale', title: '周会' };
  fakeMeetings.deps = {
    getSession: sid => (sid === 'sess-reborn' ? { id: sid } : null),
    getSessionMetadata: sid => (sid === 'sess-stale' ? { id: sid } : null),
    resumeSession: async () => { throw new Error('resume failed'); },
  };
  fakeMeetings.ensureLane = async () => { ensured += 1; loaded = { ...loaded, sessionId: 'sess-reborn' }; };
  const mr2 = await fakeMeetings.openSession('m1');
  assert.deepEqual(mr2, { ok: true, sessionId: 'sess-reborn' });
  assert.equal(ensured, 2);

  const { FleetService } = require('../core/avatar/fleet');
  let avEnsured = 0;
  const fakeFleet = Object.create(FleetService.prototype);
  fakeFleet.accountEpoch = 1;
  fakeFleet.need = () => 'u1';
  fakeFleet.current = () => true;
  fakeFleet.exists = () => true;
  fakeFleet.find = () => ({ av: { id: 'a1', name: '分身1' } });
  fakeFleet.state = () => ({ session: null });
  fakeFleet.writeRules = () => {};
  fakeFleet.work = () => 'C:/fake-work';
  fakeFleet.runOptions = () => ({});
  fakeFleet.mutate = () => {};
  fakeFleet.changed = () => {};
  fakeFleet.sessions = {
    alive: () => false,
    ensure: async () => { avEnsured += 1; return { id: 'sess-a1' }; },
  };
  const ar = await fakeFleet.openSession('a1');
  assert.deepEqual(ar, { ok: true, sessionId: 'sess-a1' });
  assert.equal(avEnsured, 1);
});

test('主会话 #btn-backstage 新口径（替代设计 v2 §2.3）：结构化点「后台」触发真实终端；「⋯」保留「查看工作记录」；终端顶部条可互切工作记录', async () => {
  const { createBackstageMenu } = require('../renderer/backstage-menu');
  const { createCodexBackstage } = require('../renderer/codex-backstage');
  const { doc, makeNode } = createFakeDom();
  const root = makeNode('div'); root.id = 'backstage-control';
  const btn = makeNode('button'); btn.id = 'btn-backstage';
  const trigger = makeNode('button'); trigger.id = 'btn-backstage-menu';
  const menu = makeNode('div'); menu.id = 'backstage-menu'; menu.hidden = true;
  const forceItem = makeNode('button'); forceItem.dataset = { backstageAction: 'force-pty' }; forceItem.hidden = true;
  const altItem = makeNode('button'); altItem.dataset = { backstageAction: 'terminal-alt' }; altItem.hidden = true;
  const worklogItem = makeNode('button'); worklogItem.dataset = { backstageAction: 'worklog' }; worklogItem.hidden = true;
  menu.querySelector = sel => (sel.includes('force-pty') ? forceItem : sel.includes('terminal-alt') ? altItem : sel.includes('worklog') ? worklogItem : null);
  const byId = { 'backstage-control': root, 'btn-backstage': btn, 'btn-backstage-menu': trigger, 'backstage-menu': menu };
  const menuDoc = { ...doc, getElementById: id => byId[id] || null };
  let isStruct = true;
  let worklogClicked = 0;
  const api = createBackstageMenu({
    document: menuDoc,
    isSplit: () => false,
    onSingle() {}, onSplit() {}, onError() {},
    terminalItems: () => (isStruct ? [{ to: 'pty', label: '打开真实终端', desc: '约 8 秒', info: '' }] : []),
    onTerminal() {},
    canWorklog: () => isStruct,
    onWorklog: () => { worklogClicked += 1; },
  });
  api.sync(true);
  assert.equal(worklogItem.hidden, false, '结构化会话「⋯」菜单显示「查看工作记录」');
  assert.equal(root.dataset.realTerminal, '1');
  await worklogItem.listeners.click();
  assert.equal(worklogClicked, 1, '点「查看工作记录」回调触发');
  isStruct = false;
  api.sync(true);
  assert.equal(worklogItem.hidden, true, '非结构化会话不显示「查看工作记录」');
  assert.equal(root.dataset.realTerminal, '');

  // 真实终端打开时，顶部条暴露「真实终端」页签，可与「工作记录」一键互切
  global.localStorage = { getItem: () => null, setItem() {} };
  global.ResizeObserver = class { observe() {} disconnect() {} };
  global.requestAnimationFrame = () => 0;
  global.cancelAnimationFrame = () => {};
  const bdoc = { hidden: false, createElement: tag => makeNode(tag), createTextNode: t => ({ textContent: t }), addEventListener() {}, removeEventListener() {} };
  const cb = createCodexBackstage({
    document: bdoc,
    sessionId: 's-struct-1',
    getSession: () => ({ kind: 'claude', channelPrimary: 'structured' }),
    ipcRenderer: { invoke: async () => ({ entries: [] }), on() {} },
    focusComposer() {},
    renderProse: t => t,
  });
  const legacyTab = cb.root.children[0].children.find(n => n.className === 'cb-tabs').children[2];
  cb.setChannel({ channel: 'structured' });
  assert.equal(legacyTab.hidden, true, '未开真实终端时不显示原终端页签');
  cb.setChannel({ channel: 'pty-attached', text: '真实终端已打开' });
  assert.equal(legacyTab.hidden, false, '打开真实终端后顶部条显示「真实终端」切换页签');
  assert.equal(legacyTab.textContent, '真实终端');
  assert.equal(cb.stats().mode, 'legacy');
  cb.showWorklog();
  assert.equal(cb.stats().mode, 'readable', '可一键切到「工作记录」');
  cb.showTerminal();
  assert.equal(cb.stats().mode, 'legacy', '再点可一键切回「真实终端」');
  cb.dispose();

  // renderer.js 与 index.html 接线
  assert.match(read('renderer/index.html'), /data-backstage-action="worklog"/);
  assert.match(read('renderer/renderer.js'), /function openMainBackstage\(/);
  assert.match(read('renderer/renderer.js'), /plan\.action === 'open-pty'/);
  assert.match(read('renderer/renderer.js'), /canWorklog:/);
  assert.match(read('renderer/renderer.js'), /const takeover = await openRealTerminalFromMenu\(sessionId, 'pty'\)/);
  assert.match(read('renderer/renderer.js'), /window\.__hubEnsureMemberRealTerminal = async sessionId/);
  assert.match(read('renderer/meeting-room.js'), /openRealTerminal: sid => window\.__hubEnsureMemberRealTerminal\(sid\)/);
  // P1-2：PPT 未起会话仍保留后台入口
  assert.match(read('renderer/company-ppt-page.js'), /backstageButtonHtml\(\{ sessionId: ai\.chat\?\.sessionId \|\| '', from: 'ppt' \}\)/);
  assert.match(read('renderer/company-ppt-make.js'), /backstageButtonHtml\(\{ sessionId: sid \|\| '', from: 'ppt-make' \}\)/);
});

test('Codex P1-1 回归：CompanyAssistant.ensureSession 按 lane 隔离 PPT 与普通助理，绝不串进 CHAT 会话', async () => {
  const { CompanyAssistant } = require('../core/company-assistant/service');
  const svc = Object.create(CompanyAssistant.prototype);
  const live = new Map([['CHAT', { id: 'CHAT' }], ['PPT', { id: 'PPT' }], ['IMG', { id: 'IMG' }]]);
  svc.prepareWorkspace = () => {};
  svc.toolsReady = null;
  svc.lastSessions = { chat: 'CHAT', ppt: 'PPT', pptImgtext: 'IMG' };
  svc.state = () => ({ sessionId: 'CHAT', toolsVersion: 1 });
  svc.pool = new Map();
  svc.restorable = new Map();
  svc.now = () => Date.now();
  svc.workspaceFor = ts => `C:/ws/${ts}`;
  svc.keepLast = (lane, sid) => { svc.lastSessions[lane] = sid; };
  svc.saveState = () => {};
  svc.deps = { getSession: id => live.get(id) || null, getSessionMetadata: () => null };
  const taken = [];
  svc.takeSession = async (toolset, featureAgent) => {
    const id = `NEW-${toolset}-${featureAgent}`;
    taken.push({ toolset, featureAgent, id });
    live.set(id, { id });
    return id;
  };
  assert.equal(await svc.ensureSession({ lane: 'ppt', featureAgent: 'ppt' }), 'PPT', 'PPT 优先恢复 PPT 会话，绝不串去 CHAT');
  assert.equal(await svc.ensureSession({ lane: 'pptImgtext', featureAgent: 'pptImgtext' }), 'IMG', '图片转可编辑优先恢复 IMG 会话');
  live.delete('PPT');
  svc.lastSessions.ppt = '';
  const created = await svc.ensureSession({ sessionId: 'DEAD-PPT', lane: 'ppt', featureAgent: 'ppt' });
  assert.equal(created, 'NEW-ppt-ppt', 'PPT 会话已退出时新建 PPT 工作目录与工具集会话，绝不落回 CHAT');
  assert.deepEqual(taken, [{ toolset: 'ppt', featureAgent: 'ppt', id: 'NEW-ppt-ppt' }]);
});

test('Codex P1-6 回归：真实 ensureLane 在旧会议会话恢复失败后只尝试恢复 1 次即安全换新，账号/登录错直接抛原错', async () => {
  const os = require('node:os');
  const { MeetingCompanion } = require('../core/company-assistant/meeting');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-meeting-open-p1-6-'));
  try {
    const comp = Object.create(MeetingCompanion.prototype);
    let rec = { id: 'm1', title: '周会', sessionId: 'old-dead', minutesProtocol: 2, sessionTurns: 1, sessionChars: 100, sessionModel: 'm:k' };
    const resumed = [];
    const created = [];
    const live = new Map();
    comp.load = () => ({ ...rec });
    comp.save = next => { rec = { ...next }; };
    comp.dir = () => tmpDir;
    comp.now = () => Date.now();
    comp.a = { sessionBusy: () => false, deps: { dataDir: tmpDir } };
    comp.engineFor = () => ({ key: 'm:k', harness: 'codeagent', label: 'CodeAgent', source: 'auto', model: '' });
    comp.laneSession = (_picked, base) => ({ kind: 'codeagent', opts: base });
    comp.closePending = () => {};
    let resumeErr = new Error('session transcript corrupt');
    comp.deps = {
      getSession: sid => live.get(sid) || null,
      getSessionMetadata: sid => (sid === 'old-dead' ? { id: sid } : null),
      resumeSession: async sid => { resumed.push(sid); throw resumeErr; },
      createSession: async (_kind, opts) => { created.push(opts.id); live.set(opts.id, { id: opts.id }); },
    };
    const r = await comp.openSession('m1');
    assert.equal(r.ok, true);
    assert.deepEqual(resumed, ['old-dead'], '旧会话恢复失败只尝试 1 次，绝不重复恢复两次');
    assert.equal(created.length, 1, '直接安全换新会话');
    assert.notEqual(r.sessionId, 'old-dead');
    assert.equal(r.sessionId, created[0]);

    // 账号未登录等不可靠重建解决的错误：直接透传，不白建新会话
    rec = { id: 'm1', title: '周会', sessionId: 'old-dead', minutesProtocol: 2, sessionTurns: 1, sessionChars: 100, sessionModel: 'm:k' };
    live.clear();
    resumed.length = 0; created.length = 0;
    resumeErr = new Error('CodeAgent 未登录，请先登录后重试');
    await assert.rejects(() => comp.openSession('m1'), /CodeAgent 未登录/);
    assert.deepEqual(resumed, ['old-dead']);
    assert.equal(created.length, 0, '登录类错误不空转重建');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Codex P1-7 & P1-8 回归：不污染普通业务按钮、Esc 取消立即可重点、离开页面不误跳、异步诊断取消不复弹', async () => {
  const bs = require('../renderer/backstage-jump');
  bs._reset();
  const { doc, byId, makeNode, getClickHandler, getKeydownHandler } = createFakeDom();
  const opened = [];
  const resolvers = [];
  let diagResolver = null;
  const win = {
    innerWidth: 1440, innerHeight: 900, setInterval: () => 1, clearInterval() {}, localStorage: null,
    __hubSessionRuntime: () => null,
    __hubOpenBackstage: async id => { opened.push(id); return { ok: true }; },
  };
  bs.installBackstageJump({ document: doc, window: win });
  bs.registerBackstageSource('meeting', {
    label: '会议',
    reopen() {},
    diagnose: () => new Promise(resolve => { diagResolver = resolve; }),
    recreate: () => new Promise(resolve => { resolvers.push(resolve); }),
  });

  // P1-7：普通业务按钮（不带 data-hub-backstage）调用 jumpToBackstage 后，绝不回写 dataset.hubBackstage
  const plainBtn = makeNode('button');
  plainBtn.isConnected = true;
  plainBtn.dataset = { actLocal: 'lane-backstage' };
  const pPlain = bs.jumpToBackstage(plainBtn, '', 'meeting');
  resolvers.shift()('sess-meeting-A');
  await pPlain;
  assert.equal(Object.prototype.hasOwnProperty.call(plainBtn.dataset, 'hubBackstage'), false, '不给普通业务按钮写 data-hub-backstage');
  assert.deepEqual(opened, ['sess-meeting-A']);

  // P1-8a：按 Esc 取消启动后按钮立刻释放 busy，可以马上重试，旧请求完成也不误清后续请求的 busy
  opened.length = 0;
  const uBtn = makeNode('button');
  uBtn.isConnected = true;
  uBtn.dataset = { hubBackstage: '', hubBackstageFrom: 'meeting' };
  getClickHandler()({ target: { closest: sel => (sel === '[data-hub-backstage]' ? uBtn : null) }, preventDefault() {}, stopPropagation() {} });
  assert.equal(uBtn.dataset.busy, '1');
  getKeydownHandler()({ key: 'Escape' });
  assert.equal(uBtn.dataset.busy, undefined, '按 Esc 取消后立刻释放 busy');
  // 马上重点第 2 次
  getClickHandler()({ target: { closest: sel => (sel === '[data-hub-backstage]' ? uBtn : null) }, preventDefault() {}, stopPropagation() {} });
  assert.equal(uBtn.dataset.busy, '1', '可以立即发起第 2 次启动');
  assert.ok(byId.get('hub-bs-pop'), '第 2 次启动提示正常出现');
  // 第 1 次旧请求迟到返回：既不跳转，也不清除第 2 次的 busy
  resolvers.shift()('sess-stale-1');
  await new Promise(r => setTimeout(r, 15));
  assert.deepEqual(opened, []);
  assert.equal(uBtn.dataset.busy, '1', '旧请求完成绝不清除新请求的 busy');
  // 第 2 次完成：正常跳转
  resolvers.shift()('sess-fresh-2');
  await new Promise(r => setTimeout(r, 15));
  assert.deepEqual(opened, ['sess-fresh-2']);
  assert.equal(uBtn.dataset.busy, undefined);

  // P1-8b：启动期间卸载按钮（用户离开原页面），请求返回后不强行跳转
  opened.length = 0;
  const pLeft = bs.openTerminal(uBtn, '', 'meeting');
  uBtn.isConnected = false;
  resolvers.shift()('sess-after-leave');
  const rLeft = await pLeft;
  assert.equal(rLeft.ok, false);
  assert.equal(rLeft.reason, 'left-page');
  assert.deepEqual(opened, [], '离开原页面后不再误跳');

  // P1-8c：异步 openPanel 诊断返回前按 Esc 取消，诊断回来不再重新弹窗
  uBtn.isConnected = true;
  const pDiag = bs.openDiagnosticPanel(uBtn, 's1', 'meeting');
  getKeydownHandler()({ key: 'Escape' });
  diagResolver({ error: 'late diag', capability: { codeagent: true, api: false } });
  const rDiag = await pDiag;
  assert.equal(rDiag, null);
  assert.equal(byId.get('hub-bs-pop'), undefined, '取消后的异步诊断不再复弹');
  bs._reset();
});

test('Codex P1-3 & P1-9 回归：群聊双屏接管真实终端失败不假切 pty，切群后清空上一群错误与重试', async () => {
  const { createGroupMemberSplit } = require('../renderer/group-member-split');
  const { doc, makeNode } = createFakeDom();
  const host = makeNode('div');
  const stateById = {
    'm-a1': { id: 'm-a1', status: 'idle', kind: 'codeagent' },
    'm-b1': { id: 'm-b1', status: 'idle', kind: 'claude' },
  };
  const modes = { 'm-a1': 'card', 'm-b1': 'card' };
  const released = [];
  let termAttempts = 0;
  const split = createGroupMemberSplit({
    document: doc, host, before: null,
    services: {
      members: m => (m.id === 'room-A' ? [{ sid: 'm-a1', label: 'A成员', kind: 'codeagent' }] : [{ sid: 'm-b1', label: 'B成员', kind: 'claude' }]),
      session: sid => stateById[sid] || null,
      logo: () => '',
      status: () => '待命',
      running: () => false,
      stop: async () => {},
      resume: async () => {},
      openRealTerminal: async sid => {
        termAttempts += 1;
        if (sid === 'm-a1' && termAttempts === 1) throw new Error('本轮回答完后可打开真实终端');
        return { ok: true };
      },
      releaseRealTerminal: sid => { released.push(sid); },
      createView: sid => ({
        mode: () => modes[sid],
        toggleMode: () => { modes[sid] = modes[sid] === 'pty' ? 'card' : 'pty'; },
        setVisible() {}, updateStatus() {}, captureReading: () => null, restoreReading() {}, dispose() {},
      }),
    },
  });
  split.open({ id: 'room-A', focusedSub: 'm-a1' });
  split.setMode('two');
  const stage = split.root.children.find(c => c.className === 'gms-stage');
  const leftPane = stage.children[0];
  const bsBtn = leftPane.children[0].children.find(c => c.textContent === '后台');
  const errBox = leftPane.children[1];

  // P1-3：正常卡片模式成员点「后台」会真正调 openRealTerminal；失败时不假切 pty，并显示原因与重试
  await bsBtn.listeners.click();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(termAttempts, 1);
  assert.equal(modes['m-a1'], 'card', '真实终端接管失败时绝不假切到 pty');
  assert.equal(errBox.hidden, false);
  assert.match(errBox.children[0].textContent, /本轮回答完后可打开真实终端/);

  // P1-9：切到群 B 时彻底清空群 A 的错误提示与重试按钮
  split.open({ id: 'room-B', focusedSub: 'm-b1' });
  split.setMode('two');
  assert.equal(errBox.hidden, true, '切群后上一群的错误彻底清空');
  assert.equal(errBox.children.length, 0);

  // 群 B 点「后台」成功接管真实终端并切到 pty，再点「后台」切回 card 并释放挂接
  await bsBtn.listeners.click();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(modes['m-b1'], 'pty');
  await bsBtn.listeners.click();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(modes['m-b1'], 'card');
  assert.ok(released.includes('m-b1'));
});

test('Codex R2 全 8 项 P1 闭环回归：正常跳转隐藏来源页不误判离页、PPT做页独立模型通道、账号错误码不换新、双屏总览复位与异步配对释放、观看保活与工作记录刷新保留', async () => {
  // R2-1：__hubOpenBackstage 隐藏来源页导致 anchor.offsetParent = null，成功出返回条、失败出重试弹层，绝不误判 left-page
  const bs = require('../renderer/backstage-jump');
  bs._reset();
  const { doc, byId, makeNode } = createFakeDom();
  let failOpen = false;
  const win = {
    innerWidth: 1440, innerHeight: 900, setInterval: () => 1, clearInterval() {}, localStorage: null,
    __hubSessionRuntime: () => ({ state: 'running', lastOutputAt: Date.now() - 1000 }),
    __hubOpenBackstage: async () => {
      // 模拟真实 __hubOpenBackstage 隐藏来源业务页
      btn.offsetParent = null;
      return failOpen ? { ok: false, error: '接管失败模拟' } : { ok: true };
    },
  };
  bs.installBackstageJump({ document: doc, window: win });
  bs.registerBackstageSource('ppt', { label: 'PPT', reopen() {}, diagnose: () => ({}), recreate: async () => 's-ppt-new' });
  const btn = makeNode('button');
  btn.isConnected = true; btn.offsetParent = {};
  btn.dataset = { hubBackstage: 's-ppt-1', hubBackstageFrom: 'ppt' };
  const okRes = await bs.openTerminal(btn, 's-ppt-1', 'ppt');
  assert.equal(okRes.ok, true, '已有会话隐藏来源页后仍正常成功，不误判 left-page');
  assert.ok(byId.get('hub-bs-return'), '返回条正常出现');
  // 失败场景也必须保留重试弹层
  failOpen = true; btn.offsetParent = {};
  const errRes = await bs.openTerminal(btn, 's-ppt-1', 'ppt');
  assert.equal(errRes.ok, false);
  assert.equal(errRes.reason, 'open-failed', '接管失败不误判 left-page');
  assert.match(byId.get('hub-bs-pop')?.innerHTML || '', /data-hub-bs-retry/, '失败重试按钮保留');
  // 新建会话场景（recreate 时仍在页面，tryOpenSession 隐藏来源页）
  failOpen = false; btn.offsetParent = {};
  const newRes = await bs.openTerminal(btn, '', 'ppt');
  assert.equal(newRes.ok, true);
  assert.equal(newRes.launched, true);
  assert.ok(byId.get('hub-bs-return'));
  bs._reset();

  // R2-2：PPT 做页独立使用 lane=pptMake & featureAgent=pptMake，不复用找页会话
  const { CompanyAssistant } = require('../core/company-assistant/service');
  const svc = Object.create(CompanyAssistant.prototype);
  const live = new Map([['PPT-FIND', { id: 'PPT-FIND', featureAgent: 'ppt' }]]);
  svc.prepareWorkspace = () => {}; svc.toolsReady = null;
  svc.lastSessions = { chat: 'CHAT', ppt: 'PPT-FIND' };
  svc.state = () => ({ sessionId: 'CHAT', toolsVersion: 1 });
  svc.pool = new Map([['PPT-FIND', { toolset: 'ppt', featureAgent: 'ppt' }]]);
  svc.restorable = new Map(); svc.now = () => Date.now();
  svc.workspaceFor = ts => `C:/ws/${ts}`;
  svc.keepLast = (lane, sid) => { svc.lastSessions[lane] = sid; };
  svc.saveState = () => {};
  svc.deps = { getSession: id => live.get(id) || null, getSessionMetadata: () => null };
  const taken = [];
  svc.takeSession = async (toolset, featureAgent) => { const id = `NEW-${featureAgent}`; taken.push({ toolset, featureAgent }); live.set(id, { id, featureAgent }); return id; };
  const makeSid = await svc.ensureSession({ lane: 'pptMake', featureAgent: 'pptMake' });
  assert.equal(makeSid, 'NEW-pptMake', 'PPT 做页不复用找页会话，按 pptMake 独立创建');
  assert.deepEqual(taken, [{ toolset: 'ppt', featureAgent: 'pptMake' }]);
  assert.match(read('renderer/company-ppt-page.js'), /openPptLane\('pptMake',\s*'pptMake'\)/);

  // R2-3：会议恢复遇 FEATURE_ROUTE_UNAVAILABLE 真实错误码直接透传，不换新
  const os = require('node:os');
  const { MeetingCompanion } = require('../core/company-assistant/meeting');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-meeting-r2-3-'));
  try {
    const comp = Object.create(MeetingCompanion.prototype);
    let rec = { id: 'm1', title: '周会', sessionId: 'old-1', minutesProtocol: 2, sessionTurns: 0, sessionChars: 0, sessionModel: 'm:k' };
    let created = 0;
    comp.load = () => ({ ...rec }); comp.save = n => { rec = { ...n }; };
    comp.dir = () => tmpDir; comp.now = () => Date.now();
    comp.a = { sessionBusy: () => false, deps: { dataDir: tmpDir } };
    comp.engineFor = () => ({ key: 'm:k', harness: 'codeagent', label: 'CodeAgent', source: 'auto', model: '' });
    comp.laneSession = (_p, base) => ({ kind: 'codeagent', opts: base });
    comp.closePending = () => {};
    comp.deps = {
      getSession: () => null,
      getSessionMetadata: sid => (sid === 'old-1' ? { id: sid } : null),
      resumeSession: async () => { throw Object.assign(new Error('这个自有 API 账号已经不在了，请在「功能使用的 Agent」里重新选择'), { code: 'FEATURE_ROUTE_UNAVAILABLE', notSent: true }); },
      createSession: async () => { created += 1; },
    };
    await assert.rejects(() => comp.openSession('m1'), /FEATURE_ROUTE_UNAVAILABLE|已经不在了/);
    assert.equal(created, 0, 'FEATURE_ROUTE_UNAVAILABLE 绝不换新会话');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // R2-5 & R2-6：双屏切总览清错+复位 card+停报观看；异步挂接期间离开双屏自动配对释放
  const { createGroupMemberSplit } = require('../renderer/group-member-split');
  const host = makeNode('div');
  let mMode = 'card';
  const events = [];
  let resolveAttach = null;
  let attachCount = 0;
  const split = createGroupMemberSplit({
    document: doc, host, before: null,
    services: {
      members: () => [{ sid: 'm-1', label: '成员1', kind: 'claude' }],
      session: () => ({ id: 'm-1', status: 'idle', kind: 'claude' }),
      logo: () => '', status: () => '待命', running: () => false, stop: async () => {}, resume: async () => {},
      openRealTerminal: sid => { attachCount += 1; events.push('attach:' + sid); return new Promise(r => { resolveAttach = r; }); },
      releaseRealTerminal: sid => { events.push('detach:' + sid); },
      reportChannelView: (sid, v) => { events.push(`view:${sid}:${v}`); },
      createView: () => ({
        mode: () => mMode,
        toggleMode: () => { mMode = mMode === 'pty' ? 'card' : 'pty'; },
        setVisible() {}, updateStatus() {}, captureReading: () => null, restoreReading() {}, dispose() {},
      }),
    },
  });
  split.open({ id: 'room-1', focusedSub: 'm-1' });
  split.setMode('two');
  const stage = split.root.children.find(c => c.className === 'gms-stage');
  const bsBtn = stage.children[0].children[0].children.find(c => c.textContent === '后台');
  // 场景 A：正常打开后切回总览，再重开双屏 → 已复位回 card 且停报 viewing，重开点后台重新挂接
  const p1 = bsBtn.listeners.click();
  resolveAttach({ ok: true });
  await p1;
  assert.equal(mMode, 'pty');
  assert.ok(events.includes('view:m-1:true'), '打开真实终端后上报 channel:view=true');
  split.setMode('overview');
  assert.equal(mMode, 'card', '切回总览后复位为 card，不留假 pty 状态');
  assert.ok(events.includes('view:m-1:false') && events.includes('detach:m-1'));
  // 场景 B：挂接进行中切回总览，异步返回后必须补做 detach 配对释放
  split.setMode('two');
  const p2 = bsBtn.listeners.click();
  split.setMode('overview');
  resolveAttach({ ok: true });
  await p2;
  assert.equal(attachCount, 2);
  assert.equal(events.filter(e => e === 'detach:m-1').length >= 2, true, '异步挂接期间离开双屏后补做配对 detach');
  assert.equal(mMode, 'card');

  // R2-8a：codex-backstage 在真实终端打开后切到工作记录，后续状态刷新绝不强行切回终端
  const { createCodexBackstage } = require('../renderer/codex-backstage');
  global.localStorage = { getItem: () => null, setItem() {} };
  global.ResizeObserver = class { observe() {} disconnect() {} };
  global.requestAnimationFrame = () => 0;
  global.cancelAnimationFrame = () => {};
  const bdoc = { hidden: false, createElement: tag => makeNode(tag), createTextNode: t => ({ textContent: t }), addEventListener() {}, removeEventListener() {} };
  const cb = createCodexBackstage({
    document: bdoc, sessionId: 's-r2-8', getSession: () => ({ kind: 'claude', channelPrimary: 'structured' }),
    ipcRenderer: { invoke: async () => ({ entries: [] }), on() {} }, focusComposer() {}, renderProse: t => t,
  });
  cb.setChannel({ channel: 'structured' });
  cb.setChannel({ channel: 'pty-attached', text: '真实终端已打开' });
  assert.equal(cb.stats().mode, 'legacy');
  cb.showWorklog();
  assert.equal(cb.stats().mode, 'readable');
  cb.setChannel({ channel: 'pty-attached', text: '真实终端已打开 · 卡片同步' });
  assert.equal(cb.stats().mode, 'readable', '后续状态刷新绝不把用户主动选的工作记录切走');
  cb.dispose();

  // R2-8b（R3 唯一 P1 闭环）：真实 Codex / Claude / ACP 三类原生会话对象经 stopSessionForChannel 剥离并 kill/close 后，
  // 经 registerCodexBackstageIpc 读工作记录与原始记录均成功；_channelForget 正常关闭时无需额外读取即主动释放并关闭 store。
  const { registerCodexBackstageIpc } = require('../main/ipc/codex-backstage-handlers');
  const { methods: wiringMethods } = require('../core/session-channel-wiring');
  const { CodexNativeSession } = require('../core/codex-native-session');
  const { ClaudeNativeSession } = require('../core/claude-native-session');
  const { AcpSession } = require('../core/acp-session');
  const smSrc = read('core/session-manager.js').replace(/\r\n/g, '\n');
  const mStart = smSrc.indexOf('getBackstageReader(sessionId) {');
  const mEnd = smSrc.indexOf('\n  }\n', mStart);
  assert.ok(mStart > 0 && mEnd > mStart);
  // eslint-disable-next-line no-new-func
  const getBackstageReader = new Function('return function ' + smSrc.slice(mStart, mEnd + 4))();

  const nativeCases = [
    {
      name: 'Codex',
      sid: 's-cold-codex',
      backend: 'codex-app-server',
      make: () => {
        const s = new CodexNativeSession({ id: 's-cold-codex', cwd: ROOT, kind: 'codex' });
        s.backstage.note('冷接管前', 'codex-worklog-body');
        return s;
      },
      terminate: async s => { s.kill(); },
    },
    {
      name: 'Claude',
      sid: 's-cold-claude',
      backend: 'claude-stream-json',
      make: () => {
        const s = new ClaudeNativeSession({ id: 's-cold-claude', cwd: ROOT, kind: 'claude' });
        s.backstage.note('冷接管前', 'claude-worklog-body');
        return s;
      },
      terminate: async s => { await s.close(); },
    },
    {
      name: 'ACP',
      sid: 's-cold-acp',
      backend: 'acp',
      make: () => {
        const s = new AcpSession({ id: 's-cold-acp', cwd: ROOT, kind: 'deepseek-acp' });
        s.backstage.note('冷接管前', 'acp-worklog-body');
        return s;
      },
      terminate: async s => { s.kill(); },
    },
  ];

  for (const tc of nativeCases) {
    const nativePty = tc.make();
    const origBackstage = nativePty.backstage;
    const ipcHandlers = new Map();
    const fakeEntry = { info: { id: tc.sid, kind: 'claude', runtimeBackend: tc.backend }, pty: nativePty, pendingTimers: [] };
    const fakeSessions = new Map([[tc.sid, fakeEntry]]);
    const fakeSm = {
      sessions: fakeSessions,
      _channelController: { has: () => true, unregister() {} },
      _releaseBackstageReader: wiringMethods._releaseBackstageReader,
      _channelForget: wiringMethods._channelForget,
      _detachForChannel() { fakeEntry.channelDetached = true; },
      _noteChannelNativeEpoch() {},
      _treeOptions: () => ({}),
      channelPids: () => ({ killablePids: [], unverifiedPids: [] }),
      _terminatePty: async () => { await tc.terminate(nativePty); fakeEntry.confirmedExit = true; },
      getNativeSession: () => null,
      getNativeCodex: () => null,
      getNativeClaude: () => null,
      getBackstageReader,
    };
    fakeSm.stopSessionForChannel = wiringMethods.stopSessionForChannel;
    // 执行真实 stopSessionForChannel：剥离独立只读记录源并关闭原原生会话对象
    await fakeSm.stopSessionForChannel(tc.sid, { timeoutMs: 200 });
    // 模拟冷接管后会话变为纯 PTY
    fakeSessions.set(tc.sid, { info: { id: tc.sid, kind: 'claude', runtimeBackend: 'pty' }, pty: {} });
    assert.equal(nativePty.closed, true, `${tc.name} 原生会话对象已关闭`);
    assert.equal(origBackstage.closed, false, `${tc.name} 剥离出的只读记录源未被原生关闭带走`);

    registerCodexBackstageIpc({ handle: (ch, fn) => ipcHandlers.set(ch, fn) }, { sessionManager: fakeSm });
    const readable = await ipcHandlers.get('codex:backstage-read')({}, { sessionId: tc.sid, limit: 20 });
    assert.equal(readable.ok, true, `${tc.name} 冷接管后工作记录可读: ${readable.message || ''}`);
    assert.ok((readable.entries || []).length >= 1, `${tc.name} 保留接管前工作记录条目`);
    const raw = await ipcHandlers.get('codex:backstage-read')({}, { sessionId: tc.sid, mode: 'raw', limit: 20 });
    assert.equal(raw.ok, true, `${tc.name} 冷接管后原始记录可读: ${raw.message || ''}`);

    // 正常关闭会话：_channelForget 无需再读即主动释放缓存并关闭底层 store
    fakeSessions.delete(tc.sid);
    fakeSm._channelForget(tc.sid, { closeRequestedAt: Date.now() });
    assert.equal(fakeSm._channelBackstageReaders.has(tc.sid), false, `${tc.name} 正常关闭后立即从缓存释放`);
    assert.equal(origBackstage.closed, true, `${tc.name} 正常关闭后主动关闭底层记录 store`);
  }

  // R2-4 & R2-7 源码核对
  const rSrc = read('renderer/renderer.js');
  assert.match(rSrc, /async function openMainBackstage\(sessionId\)/);
  assert.match(rSrc, /const result = await openRealTerminalFromMenu\(sessionId, 'pty'\)/);
  assert.match(rSrc, /cached\?\._codexBackstage\?\.showTerminal\?\.\(\)/);
});
