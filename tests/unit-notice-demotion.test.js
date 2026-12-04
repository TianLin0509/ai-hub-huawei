'use strict';
// 打扰用户的提示降级（2026-12-04，合成数据）：
// D24 CodeAgent 版本过旧：启动不再弹模态框，只在 CodeAgent 卡片读不到回答时就地提示「升级 CodeAgent」；
// B01 常驻提示条：只是告知的 persistent 提示收进会话状态行 ⓘ，带动作按钮的仍是常驻浮条。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const inline = require('../renderer/codeagent-version-inline');
const infoNotes = require('../renderer/session-info-notes');
const sticky = require('../renderer/sticky-notice');

const OLD = { installed: true, version: '1.2605.05.01', min: '1.2615.02.01', outdated: true };
const NEW = { installed: true, version: '1.2615.02.01', min: '1.2615.02.01', outdated: false };

// ---------- D24 ----------

function loadVersionNotice(versionInfo, opts = {}) {
  const created = [], timers = [], docListeners = [], clicked = [], queried = [];
  const fakeDialog = () => {
    const upgrade = { click() { clicked.push('upgrade'); } };
    return { tagName: 'dialog', open: false, listeners: {}, set innerHTML(v) { this.html = v; }, addEventListener(t, f) { this.listeners[t] = f; },
      querySelector: sel => (sel === '[data-cav="upgrade"]' ? upgrade : null), showModal() { this.open = true; } };
  };
  const document = {
    head: { appendChild() {} }, body: { appendChild(el) { el.isConnected = true; } },
    createElement(tag) { created.push(tag); return tag === 'dialog' ? (opts.makeDialog || fakeDialog)() : { tagName: tag }; },
    getElementById: id => (opts.getById ? opts.getById(id) : null), querySelector: () => null,
    querySelectorAll(sel) { queried.push(sel); return (opts.all && opts.all[sel]) || []; },
    addEventListener(type, fn) { docListeners.push([type, fn]); },
  };
  const modules = {
    '../core/distribution': { kindAllowed: () => true },
    electron: { ipcRenderer: { invoke: async channel => (channel === 'codeagent:version-check' ? versionInfo : null), on() {} }, shell: { openExternal() {} } },
    './codeagent-version-inline': inline,
    ...(opts.modules || {}),
  };
  const window = {};
  vm.runInNewContext(read('renderer/codeagent-version-notice.js'), {
    require: name => { if (!(name in modules)) throw new Error('unexpected require ' + name); return modules[name]; },
    window, document, setTimeout: (fn, ms) => timers.push({ fn, ms }), setInterval: () => 0, clearInterval() {}, console,
  });
  return { created, timers, docListeners, clicked, queried, window };
}

test('D24 启动后只在后台查版本，版本过旧也不弹模态框', async () => {
  inline.setVersionInfo(null);
  const env = loadVersionNotice(OLD);
  assert.equal(env.timers.length, 1);
  await env.timers[0].fn();
  assert.equal(env.created.includes('dialog'), false, '启动不再创建弹窗');
  assert.equal(inline.isOutdated(), true, '查到的版本记下来给卡片用');
  assert.ok(env.queried.some(sel => sel.includes(inline.SLOT_ATTR)), '把提示补进已画好的读不到回答的卡片');
});

test('D24 卡片上的「升级 CodeAgent」复用原弹窗里的一键升级', async () => {
  inline.setVersionInfo(null);
  const env = loadVersionNotice(OLD);
  await env.timers[0].fn();
  const [, onClick] = env.docListeners.find(([type]) => type === 'click');
  const button = { dataset: {} };
  onClick({ target: { closest: sel => (sel === '[data-cav-inline-upgrade]' ? button : null) }, preventDefault() {}, stopPropagation() {} });
  assert.equal(env.created.includes('dialog'), true, '点了才打开升级弹窗');
  assert.deepEqual(env.clicked, ['upgrade'], '直接触发弹窗原有的一键升级');
  // 普通点击不受影响
  onClick({ target: { closest: () => null }, preventDefault() { assert.fail(); }, stopPropagation() { assert.fail(); } });
});

function cardRenderer(sessions) {
  return require('../renderer/turn-card-renderer.js').createTurnCardRenderer({ document: { addEventListener() {} }, window: {}, navigator: {}, escapeHtml: esc,
    marked: { parse: s => '<p>' + esc(s) + '</p>' }, DOMPurify: { sanitize: s => s }, formatAbsoluteTime: () => '', normalizeMarkdownPathBreaks: s => s,
    getSessionContext: id => sessions[id] || null });
}

test('D24 CodeAgent 卡片读不到回答 + 版本过旧：那张卡上就地一行原因和升级按钮', () => {
  const r = cardRenderer({ ca: { id: 'ca', kind: 'codeagent', status: 'idle' } });
  inline.setVersionInfo(OLD);
  for (const turn of [{ id: 'a', role: 'assistant', text: '' }, { id: 'b', role: 'assistant', text: '', stopReason: 'completed', nativeOutcome: 'completed' }]) {
    const html = r.renderTurnCard(turn, { sessionId: 'ca' });
    assert.match(html, /class="cav-inline"/);
    assert.match(html, /data-cav-inline-upgrade>升级 CodeAgent</);
  }
  // 有正文、正在生成、中断的卡不提示
  assert.doesNotMatch(r.renderTurnCard({ id: 'c', role: 'assistant', text: '答案' }, { sessionId: 'ca' }), /cav-inline/);
  assert.doesNotMatch(r.renderTurnCard({ id: 'd', role: 'assistant', text: '', nativeOutcome: 'interrupted' }, { sessionId: 'ca' }), /cav-inline/);
});

test('D24 版本够新或还没查到：不出提示；非 CodeAgent 会话：不留提示位', () => {
  const r = cardRenderer({ ca: { id: 'ca', kind: 'codeagent', status: 'idle' }, cl: { id: 'cl', kind: 'claude', status: 'idle' } });
  for (const info of [NEW, null]) {
    inline.setVersionInfo(info);
    const html = r.renderTurnCard({ id: 'e', role: 'assistant', text: '' }, { sessionId: 'ca' });
    assert.match(html, /这条消息没有正文/);
    assert.doesNotMatch(html, /class="cav-inline"/);
  }
  inline.setVersionInfo(OLD);
  assert.doesNotMatch(r.renderTurnCard({ id: 'f', role: 'assistant', text: '' }, { sessionId: 'cl' }), /cav-inline/);
});

test('D24 版本晚于卡片查到：已画好的空位补上提示，补过的不重复', () => {
  const slots = [{ innerHTML: '', querySelector() { return this.innerHTML ? {} : null; } }];
  const doc = { querySelectorAll: sel => (sel === `[${inline.SLOT_ATTR}]` ? slots : []) };
  inline.setVersionInfo(NEW);
  assert.equal(inline.fillMissingAnswerSlots(doc), 0);
  inline.setVersionInfo(OLD);
  assert.equal(inline.fillMissingAnswerSlots(doc), 1);
  assert.match(slots[0].innerHTML, /升级 CodeAgent/);
  assert.equal(inline.fillMissingAnswerSlots(doc), 0);
  inline.setVersionInfo(null);
});

test('D24 点过「以后再说」弹窗还在页面里：卡片上的「升级 CodeAgent」仍直接开始升级（审查 P2-5）', async () => {
  inline.setVersionInfo(null);
  const clicked = [];
  const go = { disabled: false, click() { clicked.push('go'); } };
  const existing = { open: false, showModal() { this.open = true; }, querySelector: sel => (sel === '[data-cav="upgrade"]' ? go : null) };
  const env = loadVersionNotice(OLD, { getById: id => (id === 'codeagent-version-notice' ? existing : null) });
  await env.timers[0].fn();
  const [, onClick] = env.docListeners.find(([type]) => type === 'click');
  const fire = () => onClick({ target: { closest: sel => (sel === '[data-cav-inline-upgrade]' ? {} : null) }, preventDefault() {}, stopPropagation() {} });
  fire();
  assert.equal(existing.open, true, '重新打开留在页面里的弹窗');
  assert.deepEqual(clicked, ['go'], '并直接开始一键升级');
  go.disabled = true;
  fire();
  assert.deepEqual(clicked, ['go'], '升级进行中再点不重复启动');
  assert.equal(env.created.includes('dialog'), false, '不另建第二个弹窗');
});

test('D24 一键升级成功：卡片上「版本较旧」的就地提示全部收掉，之后新画的卡也不再提示（审查 P2-4）', async () => {
  inline.setVersionInfo(null);
  const removed = [];
  const hints = [{ remove() { removed.push(1); } }, { remove() { removed.push(2); } }];
  const mk = () => ({ hidden: false, disabled: false, dataset: {}, textContent: '' });
  const upgradeBtn = { ...mk(), dataset: { cav: 'upgrade' } };
  const laterBtn = { ...mk(), dataset: { cav: 'later' } };
  const msg = { textContent: '', classList: { add() {}, remove() {} } };
  const foot = { querySelectorAll: () => [laterBtn, upgradeBtn], querySelector: sel => (sel === '[data-cav="later"]' ? laterBtn : null) };
  let dialog;
  const makeDialog = () => (dialog = { tagName: 'dialog', open: false, isConnected: false, listeners: {}, set innerHTML(v) { this.html = v; },
    addEventListener(t, f) { this.listeners[t] = f; }, showModal() { this.open = true; },
    querySelector: sel => ({ '[data-cav-msg]': msg, '.cav-foot': foot, '[data-cav="upgrade"]': null }[sel] ?? null) });
  const client = { subscribe: () => () => {}, start: async () => ({ phase: 'done', message: 'CodeAgent 已升级到新版' }) };
  const env = loadVersionNotice(OLD, { makeDialog, all: { '.cav-inline': hints }, modules: { './codeagent-install-client': { sharedClient: () => client } } });
  await env.timers[0].fn();
  assert.equal(inline.isOutdated(), true);
  env.window.__codeagentVersionNotice.show(OLD);
  await dialog.listeners.click({ target: { closest: sel => (sel === '[data-cav]' ? upgradeBtn : null) } });
  assert.deepEqual(removed, [1, 2], '页面上已有的就地提示全部移除');
  assert.equal(inline.isOutdated(), false, '版本记为已够新，新画的卡不再出提示');
  assert.equal(upgradeBtn.textContent, '完成');
  assert.equal(upgradeBtn.dataset.cav, 'close', '「完成」就是关闭');
  inline.setVersionInfo(null);
});

// ---------- B01 ----------

test('B01 按字段分流：带按钮 / requiresAction / 报错 / 模型降级 / 退回个人号仍常驻，纯说明进 ⓘ', () => {
  const s = { id: 's' };
  assert.equal(infoNotes.routeSessionNotice({ sessionId: 's', persistent: true, level: 'warning', message: '检测到 Claude 配置中的连接设置与 Hub 冲突（演示），本会话优先使用 Hub 选择的连接设置；原配置文件未修改。' }, s), 'info');
  assert.equal(infoNotes.routeSessionNotice({ sessionId: 's', persistent: true, level: 'warning', noticeKind: 'blocking', message: '这个 CodeAgent 会话是 Lite 模式，「只允许改工作目录内的文件」没有生效（演示）' }, s), 'sticky', 'noticeKind blocking 一律常驻');
  // 不按文案猜：同一句「已换成」不带字段仍算说明，带 noticeType 才算降级。
  assert.equal(infoNotes.routeSessionNotice({ sessionId: 's', persistent: true, level: 'warning', message: '原模型 X 不可用，已换成 Y' }, s), 'info');
  assert.equal(infoNotes.routeSessionNotice({ sessionId: 's', persistent: true, level: 'warning', noticeType: 'model-downgrade', message: '原模型 X 不可用，已换成 Y' }, s), 'sticky', '模型降级常驻');
  assert.equal(infoNotes.routeSessionNotice({ sessionId: 's', persistent: true, level: 'warning', noticeType: 'account-fallback', message: '已改用你的个人 CodeAgent 账号' }, s), 'sticky', '退回个人号常驻');
  assert.equal(infoNotes.routeSessionNotice({ sessionId: 's', persistent: true, level: 'warning', keepVisible: true, message: '要一直看得见的说明' }, s), 'sticky');
  assert.equal(infoNotes.routeSessionNotice({ sessionId: 's', persistent: true, level: 'warning', action: 'codeagent-login', message: '请登录' }, s), 'sticky');
  assert.equal(infoNotes.routeSessionNotice({ sessionId: 's', persistent: true, level: 'warning', action: 'open-backstage', message: '打开后台' }, s), 'sticky');
  assert.equal(infoNotes.routeSessionNotice({ sessionId: 's', persistent: true, level: 'warning', requiresAction: true, message: '本条没发出' }, s), 'sticky');
  assert.equal(infoNotes.routeSessionNotice({ sessionId: 's', persistent: true, level: 'error', message: '失败' }, s), 'sticky');
  assert.equal(infoNotes.routeSessionNotice({ sessionId: 's', level: 'warning', message: '轻提示' }, s), 'toast');
  assert.equal(infoNotes.routeSessionNotice({ sessionId: 'gone', persistent: true, level: 'warning', message: '会话已不在' }, null), 'sticky', '没处挂 ⓘ 时不丢');
});

test('B01 触发源：要用户动手但没按钮的两处带 requiresAction；换模型、退回个人号带 noticeType；Lite 限制等纯说明不带', () => {
  const handlers = read('main/ipc/session-handlers.js');
  const modelChangeLines = src => src.split('\n').filter(line => /session-notice/.test(line) && /modelChangeMessage/.test(line));
  assert.equal(modelChangeLines(handlers).length, 2);
  for (const line of modelChangeLines(handlers)) assert.match(line, /noticeType: 'model-downgrade'/);
  assert.match(handlers, /persistent: true, requiresAction: true, \.\.\.\(result\.pickFailure/);
  assert.match(handlers, /persistent: true, level: 'warning', noticeKind: 'blocking', message: failure\.message, requiresAction: true/);
  const manager = read('core/session-manager.js');
  assert.doesNotMatch(manager, /requiresAction/);
  assert.doesNotMatch(manager.match(/Lite 模式，「只允许改工作目录内的文件」没有生效[^\n]*/)[0], /action/);
  assert.equal((manager.match(/noticeType: 'model-downgrade'/g) || []).length, 3, '主进程三处换模型提示都带降级字段');
  assert.doesNotMatch(manager.match(/Lite 模式，「只允许改工作目录内的文件」没有生效[^\n]*/)[0], /noticeType/);
  // 工作目录限制没生效：AI 可能改到工作目录外，是数据风险，显式 blocking 走常驻浮条。
  assert.match(manager, /workspaceGuard === 'dropped'\)\) \{\r?\n\s*setTimeout\(\(\) => this\.emit\('session-notice', \{ sessionId: id, level: 'warning', persistent: true, noticeKind: 'blocking',/);
  assert.match(read('main.js'), /notice\.type === 'fallback_personal' \? \{ noticeType: 'account-fallback' \}/);
});

test('B01 提示闸门：降级 / 退回个人号不因文案「已换成」「退回个人号」或 noticeKind auto 被静默', () => {
  const gate = require('../core/notice-gate');
  assert.equal(gate.classify({ level: 'warning', message: '原模型 X 不可用，已换成 Y' }), 'auto', '不带字段时照旧');
  assert.equal(gate.classify({ level: 'warning', noticeType: 'model-downgrade', message: '原模型 X 不可用，已换成 Y' }), 'blocking');
  assert.equal(gate.classify({ level: 'warning', noticeType: 'account-fallback', noticeKind: 'auto', message: '已改用你的个人 CodeAgent 账号' }), 'blocking');
  assert.equal(gate.createNoticeGate().decide({ sessionId: 's', level: 'warning', noticeType: 'model-downgrade', message: '原模型 X 不可用，已换成 Y' }).show, true);
});

function documentFixture() {
  const elements = new Map();
  const make = tag => ({ tagName: tag, dataset: {}, style: {}, children: [], listeners: {}, attrs: {},
    set textContent(value) { this.text = value; this.children = []; }, get textContent() { return this.text || ''; },
    classList: { toggle() {} }, setAttribute(k, v) { this.attrs[k] = v; }, querySelector() { return null; },
    addEventListener(name, handler) { this.listeners[name] = handler; },
    appendChild(child) { child.parent = this; this.children.push(child); if (child.id) elements.set(child.id, child); return child; },
    append(...children) { children.forEach(child => this.appendChild(child)); },
    remove() { this.parent?.children.splice(this.parent.children.indexOf(this), 1); },
  });
  return { createElement: make, body: make('body'), getElementById: id => elements.get(id) || null };
}

test('B01 主进程推来的纯告知不进常驻浮条、记到会话 ⓘ；带按钮的仍常驻', () => {
  const document = documentFixture(), listeners = new Map();
  let repaints = 0;
  const context = { document, sessions: new Map([['b01', { title: '会话' }]]),
    ipcRenderer: { on: (name, fn) => listeners.set(name, fn), invoke: async () => ({ ok: true }) },
    require: name => require('../renderer/' + name.replace(/^\.\//, '')), selectSession: async () => {}, applyViewMode: () => {},
    showToast: () => assert.fail('persistent 提示不该走轻提示'), scheduleFloatingBarState: () => { repaints += 1; },
    noticeGateAllows: () => true };
  vm.runInNewContext(read('renderer/renderer.js').match(/ipcRenderer.on\('session-notice',[\s\S]*?\n}\);/)[0], context);
  const notify = listeners.get('session-notice');
  notify(null, { sessionId: 'b01', persistent: true, level: 'warning', message: '检测到 Claude 配置中的连接设置与 Hub 冲突（演示），本会话优先使用 Hub 选择的连接设置；原配置文件未修改。' });
  assert.equal(document.getElementById(sticky.STACK_ID), null, '纯说明不再常驻');
  assert.deepEqual(infoNotes.getSessionInfoNotes('b01').map(n => n.message), ['检测到 Claude 配置中的连接设置与 Hub 冲突（演示），本会话优先使用 Hub 选择的连接设置；原配置文件未修改。']);
  assert.equal(repaints, 1, '记下后重画状态行，让 ⓘ 出现并高亮');
  notify(null, { sessionId: 'b01', persistent: true, level: 'warning', action: 'codeagent-login', message: '请先登录' });
  assert.equal(document.getElementById(sticky.STACK_ID).children.length, 1, '带「登录」按钮的仍常驻');
  notify(null, { sessionId: 'b01', persistent: true, level: 'warning', noticeType: 'model-downgrade', message: '原模型 X 不可用，已换成 Y。' });
  assert.equal(document.getElementById(sticky.STACK_ID).children.length, 2, '模型降级常驻浮条');
  notify(null, { sessionId: 'b01', persistent: true, level: 'warning', noticeType: 'account-fallback', message: '已改用你的个人 CodeAgent 账号。' });
  assert.equal(document.getElementById(sticky.STACK_ID).children.length, 3, '退回个人号常驻浮条');
  assert.equal(infoNotes.getSessionInfoNotes('b01').length, 1, '降级、换号不进 ⓘ');
  notify(null, { sessionId: 'b01', persistent: true, level: 'warning', noticeKind: 'blocking', message: '这个 CodeAgent 会话是 Lite 模式，「只允许改工作目录内的文件」没有生效（演示）' });
  assert.equal(document.getElementById(sticky.STACK_ID).children.length, 4, 'blocking 的工作目录限制告警常驻浮条');
  assert.equal(infoNotes.getSessionInfoNotes('b01').length, 1);
  infoNotes.clearSessionInfoNotes('b01');
});

test('B01 收进 ⓘ 的纯说明不被「要不要打扰」闸门丢掉；发出方标了静默类 noticeKind 的仍只进日志', () => {
  const document = documentFixture(), listeners = new Map();
  const context = { document, sessions: new Map([['b01-gate', { title: '会话' }]]),
    ipcRenderer: { on: (name, fn) => listeners.set(name, fn), invoke: async () => ({ ok: true }) },
    require: name => require('../renderer/' + name.replace(/^\.\//, '')), selectSession: async () => {}, applyViewMode: () => {},
    showToast: () => {}, scheduleFloatingBarState: () => {}, noticeGateAllows: () => false };
  vm.runInNewContext(read('renderer/renderer.js').match(/ipcRenderer.on\('session-notice',[\s\S]*?\n}\);/)[0], context);
  const notify = listeners.get('session-notice');
  notify(null, { sessionId: 'b01-gate', persistent: true, level: 'warning', message: '纯说明 A' });
  notify(null, { sessionId: 'b01-gate', persistent: true, level: 'warning', noticeKind: 'auto', message: '已自动处理 B' });
  assert.deepEqual(infoNotes.getSessionInfoNotes('b01-gate').map(n => n.message), ['纯说明 A']);
  assert.equal(document.getElementById(sticky.STACK_ID), null);
  infoNotes.clearSessionInfoNotes('b01-gate');
});

test('B01 ⓘ 详情展开时来了新说明：列表实时刷新；内容没变不重画；收起时不画', () => {
  const sid = 'b01-detail';
  const make = () => ({ className: '', dataset: {}, textContent: '', append(...kids) { this.kids = kids; } });
  const doc = { createElement: make };
  let renders = 0;
  const host = { hidden: false, dataset: {}, replaceChildren(...rows) { renders += 1; this.rows = rows; } };
  infoNotes.addSessionInfoNote(sid, { message: '第一条', level: 'warning' }, 1000);
  infoNotes.renderInfoNotesDetail(doc, host, sid);
  assert.equal(host.rows.length, 1);
  assert.equal(infoNotes.refreshInfoNotesDetail(doc, host, sid), false, '没变不重画');
  infoNotes.addSessionInfoNote(sid, { message: '第二条', level: 'warning' }, 2000);
  assert.equal(infoNotes.refreshInfoNotesDetail(doc, host, sid), true, '新说明到了就重画');
  assert.equal(host.rows.length, 2);
  host.hidden = true;
  infoNotes.addSessionInfoNote(sid, { message: '第三条', level: 'warning' }, 3000);
  assert.equal(infoNotes.refreshInfoNotesDetail(doc, host, sid), false, '收起着不画');
  assert.equal(renders, 2);
  assert.match(read('renderer/renderer.js'), /refreshInfoNotesDetail\(document, infoNotesDetail, sessionId\)/);
  infoNotes.clearSessionInfoNotes(sid);
});

test('B01 同一会话多条：按时间保留最近几条、同文只刷新时间；ⓘ 有新说明才高亮一次', () => {
  const sid = 'b01-many';
  for (let i = 0; i < infoNotes.MAX_NOTES + 2; i++) infoNotes.addSessionInfoNote(sid, { message: `说明 ${i}`, level: 'warning' }, 1000 + i);
  let notes = infoNotes.getSessionInfoNotes(sid);
  assert.equal(notes.length, infoNotes.MAX_NOTES);
  assert.equal(notes[0].message, '说明 2');
  infoNotes.addSessionInfoNote(sid, { message: '说明 3', level: 'warning' }, 5000);
  notes = infoNotes.getSessionInfoNotes(sid);
  assert.equal(notes.length, infoNotes.MAX_NOTES);
  assert.deepEqual(notes.at(-1), { message: '说明 3', level: 'warning', at: 5000 });
  assert.equal(notes.filter(n => n.message === '说明 3').length, 1);

  const classes = new Set(), flashes = [];
  const button = { hidden: true, title: '', dataset: {}, offsetWidth: 0, setAttribute() {},
    classList: { add: c => { classes.add(c); flashes.push(c); }, remove: c => classes.delete(c) } };
  infoNotes.paintInfoNotesButton(button, sid);
  assert.equal(button.hidden, false);
  assert.match(button.title, /说明 3/);
  assert.ok(button.title.indexOf('说明 3') < button.title.indexOf('说明 6'), '最新的在最上面');
  infoNotes.paintInfoNotesButton(button, sid);
  assert.equal(flashes.length, 1, '同样内容重画不再闪');
  infoNotes.addSessionInfoNote(sid, { message: '新的一条', level: 'warning' }, 6000);
  infoNotes.paintInfoNotesButton(button, sid);
  assert.equal(flashes.length, 2, '来了新说明高亮一次');
  infoNotes.paintInfoNotesButton(button, 'no-notes');
  assert.equal(button.hidden, true, '没有说明的会话不显示 ⓘ');
  infoNotes.clearSessionInfoNotes(sid);
});

test('B01 会话关闭（session-closed）时清掉它的 ⓘ 说明和按键被拦灰字', () => {
  const src = read('renderer/renderer.js');
  // 主干把关会话的收尾抽成 finishClosedSession（session-closed 与删群收尾共用），清理跟在 sessions.delete 之后。
  const handler = src.slice(src.indexOf('function finishClosedSession('));
  const body = handler.slice(0, handler.search(/\r?\n\}\r?\n/));
  assert.ok(src.slice(src.indexOf("ipcRenderer.on('session-closed'")).includes('finishClosedSession(sessionId);'), 'session-closed 走同一收尾');
  const deleteAt = body.indexOf('sessions.delete(sessionId);');
  assert.ok(deleteAt > 0);
  assert.ok(body.indexOf('.clearSessionInfoNotes(sessionId);') > deleteAt, '真正移除会话后清 ⓘ');
  assert.match(body, /inputDroppedNotes\.clear\(sessionId\);/);
  infoNotes.addSessionInfoNote('closing', { message: '说明', level: 'warning' });
  infoNotes.clearSessionInfoNotes('closing');
  assert.deepEqual(infoNotes.getSessionInfoNotes('closing'), []);
});
