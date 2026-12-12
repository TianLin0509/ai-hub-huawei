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
    assert.match(html, /这一轮没有输出文字/);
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
  assert.equal(infoNotes.routeSessionNotice({ sessionId: 's', persistent: true, level: 'warning', noticeKind: 'blocking', message: '这个 CodeAgent 会话是 使用卡片模式，「只允许改工作目录内的文件」没有生效（演示）' }, s), 'sticky', 'noticeKind blocking 一律常驻');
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
  assert.doesNotMatch(manager.match(/使用卡片模式，「只允许改工作目录内的文件」没有生效[^\n]*/)[0], /action/);
  assert.equal((manager.match(/noticeType: 'model-downgrade'/g) || []).length, 3, '主进程三处换模型提示都带降级字段');
  assert.doesNotMatch(manager.match(/使用卡片模式，「只允许改工作目录内的文件」没有生效[^\n]*/)[0], /noticeType/);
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
  vm.runInNewContext(read('renderer/renderer.js').match(/ipcRenderer.on\('session-notice',[\s\S]*?\n\/\/ ---- session-notice 处理结束/)[0], context);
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
  notify(null, { sessionId: 'b01', persistent: true, level: 'warning', noticeKind: 'blocking', message: '这个 CodeAgent 会话是 使用卡片模式，「只允许改工作目录内的文件」没有生效（演示）' });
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
  vm.runInNewContext(read('renderer/renderer.js').match(/ipcRenderer.on\('session-notice',[\s\S]*?\n\/\/ ---- session-notice 处理结束/)[0], context);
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

test('属于会话的常驻提示只在该会话输入框露在屏上时显示，切走就藏、回来再出现；全局提示照旧常显', () => {
  const document = documentFixture();
  let onScreen = true;
  const bar = { getBoundingClientRect: () => (onScreen ? { left: 0, top: 700, width: 800, height: 120 } : { left: 0, top: 0, width: 0, height: 0 }), contains: () => false };
  let queried = '';
  document.querySelectorAll = sel => { queried = sel; return [bar]; };
  document.elementFromPoint = () => bar;
  const scoped = sticky.showStickyNotice(document, '会话 A：请点「打开后台」手动选一次', 'warning', { sessionId: 'a"1' });
  const global = sticky.showStickyNotice(document, '反代没就绪', 'warning');
  assert.equal(scoped.dataset.sessionId, 'a"1');
  assert.equal(queried, '.floating-input-bar[data-session-id="a\\"1"]', '会话编号转义后再拼选择器');
  assert.equal(scoped.style.display, 'flex');
  onScreen = false;
  assert.equal(sticky.syncSessionScopedNotices(document), 1);
  assert.equal(scoped.style.display, 'none', '切到别的页面就藏起来');
  assert.equal(global.style.display, 'flex', '不带会话的提示不受影响');
  onScreen = true;
  sticky.syncSessionScopedNotices(document);
  assert.equal(scoped.style.display, 'flex', '回到会话再出现');
  // 被弹窗或别的页面盖住（中心点命中的不是输入框）也算不在屏上
  document.elementFromPoint = () => ({});
  sticky.syncSessionScopedNotices(document);
  assert.equal(scoped.style.display, 'none');
});

test('只在该会话里才能处理的提示按会话显隐；登录失效、阻断、换模型/退回个人号、错误级照旧常显', () => {
  const document = documentFixture(), listeners = new Map();
  const context = { document, sessions: new Map([['b02', { title: '会话' }]]),
    ipcRenderer: { on: (name, fn) => listeners.set(name, fn), invoke: async () => ({ ok: true }) },
    require: name => require('../renderer/' + name.replace(/^\.\//, '')), selectSession: async () => {}, applyViewMode: () => {},
    showToast: () => {}, scheduleFloatingBarState: () => {}, noticeGateAllows: () => true };
  vm.runInNewContext(read('renderer/renderer.js').match(/ipcRenderer.on\('session-notice',[\s\S]*?\n\/\/ ---- session-notice 处理结束/)[0], context);
  const notify = listeners.get('session-notice');
  const scopeOf = message => document.getElementById(sticky.STACK_ID).children.find(item => item.dataset.text.endsWith(message)).dataset.sessionId;
  notify(null, { sessionId: 'b02', persistent: true, requiresAction: true, level: 'warning', action: 'open-backstage', message: '请打开后台手动选模型' });
  assert.equal(scopeOf('请打开后台手动选模型'), 'b02');
  notify(null, { sessionId: 'b02', persistent: true, level: 'warning', action: 'codeagent-login', message: '登录失效' });
  notify(null, { sessionId: 'b02', persistent: true, level: 'warning', noticeKind: 'blocking', message: '工作目录限制没生效' });
  notify(null, { sessionId: 'b02', persistent: true, level: 'warning', noticeType: 'account-fallback', message: '已改用个人号' });
  notify(null, { sessionId: 'b02', persistent: true, level: 'error', message: '额度用完' });
  for (const m of ['登录失效', '工作目录限制没生效', '已改用个人号', '额度用完']) assert.equal(scopeOf(m), undefined, m + ' 照旧常显');
  require('../renderer/session-info-notes').clearSessionInfoNotes('b02');
});

test('藏起期间暂停自动收起：会话不在屏上超过 15 秒仍在，回来后才开始计时', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const document = documentFixture();
  let onScreen = false;
  const bar = { getBoundingClientRect: () => (onScreen ? { left: 0, top: 700, width: 800, height: 120 } : { left: 0, top: 0, width: 0, height: 0 }), contains: () => false };
  document.querySelectorAll = () => [bar];
  document.elementFromPoint = () => bar;
  const item = sticky.showStickyNotice(document, '会话 B：说明', 'warning', { sessionId: 'b' });
  assert.equal(item.style.display, 'none', '会话不在屏上就藏起');
  t.mock.timers.tick(20000);
  assert.equal(document.getElementById(sticky.STACK_ID).children.includes(item), true, '藏着的 20 秒里不被收掉');
  onScreen = true; sticky.syncSessionScopedNotices(document);
  assert.equal(item.style.display, 'flex');
  t.mock.timers.tick(14000);
  assert.equal(document.getElementById(sticky.STACK_ID).children.includes(item), true, '露出来后才开始算 15 秒');
  t.mock.timers.tick(1500);
  assert.equal(document.getElementById(sticky.STACK_ID).children.includes(item), false);
});

test('会话还没挂输入框时按显示处理；会话关闭时收掉它的提示（含带按钮的），轮询随之停', () => {
  const document = documentFixture();
  document.querySelectorAll = () => [];
  document.elementFromPoint = () => null;
  let cleared = 0; const delays = [];
  document.defaultView = { setTimeout: (fn, ms) => { delays.push(ms); return 7; }, clearTimeout: id => { if (id === 7) cleared += 1; } };
  document.addEventListener = () => {};
  const a = sticky.showStickyNotice(document, '新会话：请打开后台', 'warning', { sessionId: 'new' });
  a.dataset.action = 'open-backstage';
  const other = sticky.showStickyNotice(document, '全局：反代没就绪', 'warning');
  assert.equal(a.style.display, 'flex', '还没有输入框不藏');
  assert.equal(document.defaultView.__hubStickyScopeTimer, 7);
  assert.deepEqual(delays.filter(ms => ms >= 400), [400], '有提示正显示：400ms 对一次');
  assert.equal(sticky.removeSessionNotices(document, 'new'), 1);
  const left = document.getElementById(sticky.STACK_ID).children;
  assert.equal(left.includes(a), false);
  assert.equal(left.includes(other), true, '全局提示不受影响');
  assert.equal(cleared, 1, '没有会话提示后轮询停止');
  assert.equal(document.defaultView.__hubStickyScopeTimer, null);
});

test('所有会话提示都藏着时轮询降到 2 秒一次，有提示露出来再回到 400ms', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 3_000_000 });
  const document = documentFixture();
  let onScreen = false;
  const bar = { getBoundingClientRect: () => (onScreen ? { left: 0, top: 700, width: 800, height: 120 } : { left: 0, top: 0, width: 0, height: 0 }), contains: () => false };
  document.querySelectorAll = () => [bar];
  document.elementFromPoint = () => bar;
  const delays = [];
  document.defaultView = { setTimeout: (fn, ms) => { delays.push(ms); return setTimeout(fn, ms); }, clearTimeout: id => clearTimeout(id) };
  document.addEventListener = () => {}; document.removeEventListener = () => {};
  const item = sticky.showStickyNotice(document, '后台会话：请打开后台', 'warning', { sessionId: 'bg' });
  item.dataset.action = 'open-backstage';
  assert.equal(item.style.display, 'none');
  assert.equal(delays.at(-1), 2000, '全藏着：2 秒一次');
  t.mock.timers.tick(2000);
  assert.equal(delays.at(-1), 2000);
  onScreen = true;
  t.mock.timers.tick(2000);
  assert.equal(item.style.display, 'flex');
  assert.equal(delays.at(-1), 400, '露出来：回到 400ms');
  sticky.removeSessionNotices(document, 'bg');
  assert.equal(document.defaultView.__hubStickyScopeTimer, null);
});

test('接线：会话关闭收尾里清掉该会话的提示；输入栏销毁时停掉工具条让位的观察器', () => {
  const renderer = read('renderer/renderer.js');
  assert.match(renderer, /clearSessionInfoNotes\(sessionId\);\r?\n\s*require\('\.\/sticky-notice'\)\.removeSessionNotices\(document, sessionId\);/);
  assert.match(renderer, /composerSize\.dispose\(\);\r?\n\s*bar\._composerFit\?\.dispose\(\);/);
  assert.match(renderer, /\} else require\('\.\/sticky-notice'\)\.removeSessionNotices\(document, sessionId\);/, '关掉（休眠）成功后也收掉');
});

test('输入框高 0（群聊成员、只读、折叠态）时按外层面板判断，不会永远藏起', () => {
  const document = documentFixture();
  const panel = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 900, height: 700 }), contains: () => true };
  const bar = { parentElement: panel, getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }), contains: () => false };
  document.querySelectorAll = () => [bar];
  let hit = panel;
  document.elementFromPoint = () => hit;
  const item = sticky.showStickyNotice(document, '折叠态会话：请打开后台', 'warning', { sessionId: 'fold' });
  assert.equal(item.style.display, 'flex', '面板在屏上就显示');
  hit = { other: true };
  panel.contains = () => false;
  sticky.syncSessionScopedNotices(document);
  assert.equal(item.style.display, 'none', '面板被别的页面盖住才藏');
});

test('去重按会话区分：两个会话的同名提示各显示一条；同一会话重复推送只留一条', () => {
  const document = documentFixture(), listeners = new Map();
  const context = { document, sessions: new Map([['s1', { title: '同名' }], ['s2', { title: '同名' }]]),
    ipcRenderer: { on: (name, fn) => listeners.set(name, fn), invoke: async () => ({ ok: true }) },
    require: name => require('../renderer/' + name.replace(/^\.\//, '')), selectSession: async () => {}, applyViewMode: () => {},
    showToast: () => {}, scheduleFloatingBarState: () => {}, noticeGateAllows: () => true };
  vm.runInNewContext(read('renderer/renderer.js').match(/ipcRenderer.on\('session-notice',[\s\S]*?\n\/\/ ---- session-notice 处理结束/)[0], context);
  const notify = listeners.get('session-notice');
  const p = sid => ({ sessionId: sid, persistent: true, level: 'warning', action: 'open-backstage', message: '请打开后台手动选模型' });
  notify(null, p('s1')); notify(null, p('s2')); notify(null, p('s1'));
  assert.deepEqual(document.getElementById(sticky.STACK_ID).children.map(item => item.dataset.sessionId), ['s1', 's2']);
});

test('自动收起按「露在屏上的累计时长」算：反复切走切回也会在累计 15 秒时收起；点 × 一并停表', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const document = documentFixture();
  let onScreen = true;
  const bar = { getBoundingClientRect: () => (onScreen ? { left: 0, top: 700, width: 800, height: 120 } : { left: 0, top: 0, width: 0, height: 0 }), contains: () => false };
  document.querySelectorAll = () => [bar];
  document.elementFromPoint = () => bar;
  const item = sticky.showStickyNotice(document, '会话 C：说明', 'warning', { sessionId: 'c' });
  const alive = () => document.getElementById(sticky.STACK_ID).children.includes(item);
  for (let i = 0; i < 3; i += 1) {          // 显示 4 秒、藏 30 秒，来回 3 次：累计显示 12 秒
    t.mock.timers.tick(4000);
    onScreen = false; sticky.syncSessionScopedNotices(document);
    t.mock.timers.tick(30000);
    onScreen = true; sticky.syncSessionScopedNotices(document);
  }
  assert.equal(alive(), true, '累计 12 秒还在');
  t.mock.timers.tick(2900);
  assert.equal(alive(), true, '累计 14.9 秒还在');
  t.mock.timers.tick(200);
  assert.equal(alive(), false, '累计满 15 秒收起');
  // 点 ×：移除并停表，没有会话提示后不再轮询
  const other = sticky.showStickyNotice(document, '会话 D：说明', 'warning', { sessionId: 'd' });
  const close = other.children[other.children.length - 1];
  close.listeners.click();
  assert.equal(document.getElementById(sticky.STACK_ID).children.includes(other), false);
  assert.doesNotThrow(() => t.mock.timers.tick(20000));
});

test('找不到该会话输入框：刚出现 10 秒内显示（输入框还没挂上），之后不当作在屏上', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000 });
  const document = documentFixture();
  document.querySelectorAll = () => [];
  document.elementFromPoint = () => null;
  const item = sticky.showStickyNotice(document, '会话 E：请打开后台', 'warning', { sessionId: 'e' });
  item.dataset.action = 'open-backstage';
  assert.equal(item.style.display, 'flex');
  t.mock.timers.tick(11000);
  sticky.syncSessionScopedNotices(document);
  assert.equal(item.style.display, 'none');
});

test('接线：休眠（自动休眠、一键归档，原地重启除外）和进程丢失时收掉该会话提示', () => {
  const renderer = read('renderer/renderer.js');
  assert.match(renderer, /if \(!_restartKeepOpen\.has\(sessionId\) && !serveFallbackKeepOpen\) require\('\.\/sticky-notice'\)\.removeSessionNotices\(document, sessionId\);/);
  const lost = renderer.slice(renderer.indexOf('function markSessionProcessLost'));
  assert.match(lost.slice(0, 1200), /require\('\.\/sticky-notice'\)\.removeSessionNotices\(document, sessionId\);/);
  // 已休眠会话删除时主进程不发 session-closed（closeSession 找不到活进程直接返回）：右键永久删除、收起空会话两处自己收掉。
  assert.match(read('renderer/context-menus.js'), /sessions\.delete\(sid\);\r?\n(?:\s*\/\/.*\r?\n)?\s*require\('\.\/sticky-notice'\)\.removeSessionNotices\(document, sid\);/);
  assert.match(renderer, /sessions\.delete\(sessionId\);\r?\n(?:\s*_deferredSendQueue\?\.sessionChanged\(sessionId\);\r?\n)?\s*require\('\.\/sticky-notice'\)\.removeSessionNotices\(document, sessionId\);\r?\n\s*scheduleSessionListRender\(\);/);
  // 删除休眠的群聊成员也收掉
  assert.match(read('renderer/context-menus.js'), /remove-meeting-sub[\s\S]{0,900}sessions\.delete\(sid\);\r?\n\s*require\('\.\/sticky-notice'\)\.removeSessionNotices\(document, sid\);/);
});

test('群聊成员（没有独立输入框）：所在群聊面板在屏上就显示，不在屏上就藏', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 4_000_000 });
  const document = documentFixture();
  document.querySelectorAll = () => [];
  let panelOnScreen = true;
  const panel = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 900, height: 700 }), contains: () => true };
  document.elementFromPoint = () => (panelOnScreen ? panel : { other: true });
  const item = sticky.showStickyNotice(document, '群聊成员：请到终端确认信任目录', 'warning', { sessionId: 'm1', needsAction: true, anchor: () => (panelOnScreen ? panel : null) });
  assert.equal(item.style.display, 'flex');
  panelOnScreen = false;
  t.mock.timers.tick(11000);
  sticky.syncSessionScopedNotices(document);
  assert.equal(item.style.display, 'none', '群聊不在屏上：藏（不因带按钮就常显）');
  panelOnScreen = true;
  sticky.syncSessionScopedNotices(document);
  assert.equal(item.style.display, 'flex');
});

test('从没打开过的会话（没有输入框）：要动手的提示常显，纯说明 10 秒后藏', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 5_000_000 });
  const document = documentFixture();
  document.querySelectorAll = () => [];
  document.elementFromPoint = () => null;
  const action = sticky.showStickyNotice(document, '后台会话：请确认信任目录', 'warning', { sessionId: 'bg2', needsAction: true });
  const info = sticky.showStickyNotice(document, '后台会话：一条说明', 'warning', { sessionId: 'bg2', autoCloseMs: 60000 });
  t.mock.timers.tick(11000);
  sticky.syncSessionScopedNotices(document);
  assert.equal(action.style.display, 'flex', '要动手的照旧常显');
  assert.equal(info.style.display, 'none', '纯说明 10 秒后藏');
});

test('悬停后移开时提示已藏起：不重新开表；同一条提示升级为必须看到时改为常显', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 6_000_000 });
  const document = documentFixture();
  let onScreen = true;
  const bar = { getBoundingClientRect: () => (onScreen ? { left: 0, top: 700, width: 800, height: 120 } : { left: 0, top: 0, width: 0, height: 0 }), contains: () => false };
  document.querySelectorAll = () => [bar];
  document.elementFromPoint = () => bar;
  const item = sticky.showStickyNotice(document, '会话 F：说明', 'warning', { sessionId: 'f', key: 'f:说明' });
  item.listeners.mouseenter();
  onScreen = false; sticky.syncSessionScopedNotices(document);
  item.listeners.mouseleave();
  t.mock.timers.tick(30000);
  assert.equal(document.getElementById(sticky.STACK_ID).children.includes(item), true, '藏着时不计时');
  const same = sticky.showStickyNotice(document, '会话 F：说明', 'error', { key: 'f:说明', keepVisible: true });
  assert.equal(same, item);
  assert.equal(item.dataset.sessionId, undefined, '升级后不再按会话显隐');
  assert.equal(item.style.display, 'flex');
});
