'use strict';
// 团队 tab v2：输入框「@队友」标签块与侧栏右键「设为团队分身」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const picker = require('../renderer/composer-mate-picker');
const { contenteditableText } = require('../renderer/contenteditable-text');

// 极简 DOM：够 contenteditable-text 序列化、expandMateChips 和右键菜单用。
function node(type, props = {}) {
  const n = { nodeType: type, childNodes: [], parentNode: null, dataset: {}, style: {}, listeners: {}, ...props };
  Object.defineProperty(n, 'firstChild', { get: () => n.childNodes[0] || null });
  Object.defineProperty(n, 'nextSibling', { get: () => { const s = n.parentNode?.childNodes; return s ? s[s.indexOf(n) + 1] || null : null; } });
  n.appendChild = child => { child.parentNode = n; n.childNodes.push(child); return child; };
  n.addEventListener = (name, fn) => { n.listeners[name] = fn; };
  n.emit = name => n.listeners[name]?.({ target: n });
  return n;
}
const text = value => node(3, { nodeValue: value });
function element(tag, cls = '') {
  const n = node(1, { tagName: tag, className: cls });
  Object.defineProperty(n, 'textContent', {
    get: () => n.childNodes.map(c => c.nodeType === 3 ? c.nodeValue : c.textContent).join(''),
    set: v => { n.childNodes = []; n.appendChild(text(v)); },
  });
  n.querySelectorAll = selector => {
    const want = selector.replace(/^\./, ''), out = [];
    const walk = x => { for (const c of x.childNodes) { if (c.nodeType === 1) { if (String(c.className).split(/\s+/).includes(want)) out.push(c); walk(c); } } };
    walk(n); return out;
  };
  return n;
}
const fakeDocument = { createElement: tag => element(tag.toUpperCase()) };

test('mateTagText 按约定格式写出标记（有无分身两种）', () => {
  assert.equal(picker.mateTagText({ mateId: 'm-7f3a', mateName: '小林' }), '【@队友 编号 m-7f3a（小林）】');
  assert.equal(picker.mateTagText({ mateId: 'm-7f3a', mateName: '小林', avatarId: 'av-2', avatarName: '调度专家' }),
    '【@队友 编号 m-7f3a 分身 av-2（小林 / 调度专家）】');
  // 没有分身编号时忽略分身名
  assert.equal(picker.mateTagText({ mateId: 'm-1', mateName: '甲', avatarName: '孤立名' }), '【@队友 编号 m-1（甲）】');
  assert.equal(picker.mateChipLabel({ mateName: '小林', avatarId: 'av-2', avatarName: '调度专家' }), '@小林 / 调度专家');
  assert.equal(picker.mateChipLabel({ mateName: '小林' }), '@小林');
});

test('@ 查询只在开头或空白之后触发，光标前不能有空白', () => {
  assert.deepEqual(picker.mateQuery('@'), { query: '', start: 0, length: 1 });
  assert.deepEqual(picker.mateQuery('请问 @小'), { query: '小', start: 3, length: 2 });
  assert.deepEqual(picker.mateQuery('第一行\n@ab'), { query: 'ab', start: 4, length: 3 });
  assert.deepEqual(picker.mateQuery('全角 ＠甲'), { query: '甲', start: 3, length: 2 });
  assert.equal(picker.mateQuery('mail@host'), null, '紧跟在字后面的 @ 是普通字符');
  assert.equal(picker.mateQuery('@小林 '), null, '打了空格就结束');
  assert.equal(picker.mateQuery('abc'), null);
  assert.equal(picker.mateQuery('@x', { composing: true }), null, '输入法组字期间不弹');
  // 已插入的标签块后面紧跟着打 @（标签以】结尾）不触发；标签自身里的 @ 也不会被当成查询
  assert.equal(picker.mateQuery('【@队友 编号 m-1（甲）】@'), null);
  assert.equal(picker.mateQuery('【@队友'), null);
});

test('只列已支持且没有拒绝我的队友，按名字过滤，在线的排前', () => {
  const snapshot = { ok: true, mates: [
    { id: 'a', name: '阿甲', online: false, supported: true, avatars: [] },
    { id: 'b', name: '阿乙', online: true, supported: true, avatars: [{ id: 'x', name: '写作' }] },
    { id: 'c', name: '阿丙', online: true, supported: false },
    { id: 'd', name: '阿丁', online: true, supported: true, rejectedMe: true },
  ] };
  const mates = picker.usableMates(snapshot);
  assert.deepEqual(mates.map(m => m.id), ['a', 'b']);
  assert.deepEqual(picker.filterMates(mates, '').map(m => m.id), ['b', 'a']);
  assert.deepEqual(picker.filterMates(mates, '甲').map(m => m.id), ['a']);
  assert.deepEqual(picker.filterMates(mates, '没有').map(m => m.id), []);
  assert.deepEqual(picker.usableMates({ ok: false }), []);
  assert.deepEqual(picker.usableMates(undefined), []);
  const rows = picker.avatarRows(mates[1]);
  assert.equal(rows[0].avatar, null, '第一行是「不指定，由对方挑」');
  assert.deepEqual(rows.slice(1).map(r => r.avatar.id), ['x']);
});

test('标签块发送时原位展开成完整标记，其余文字不变', () => {
  const root = element('DIV', 'floating-input-box');
  root.appendChild(text('请 '));
  const chip = picker.buildMateChip(fakeDocument, { mateId: 'm-7f3a', mateName: '小林', avatarId: 'av-2', avatarName: '调度专家' });
  root.appendChild(chip);
  root.appendChild(text(' 看下这个参数'));
  assert.equal(chip.className, picker.CHIP_CLASS);
  assert.equal(chip.contentEditable, 'false');
  assert.equal(chip.dataset.mateId, 'm-7f3a');
  assert.equal(chip.dataset.avatarId, 'av-2');
  assert.equal(chip.dataset.label, '@小林 / 调度专家');
  const expected = '请 【@队友 编号 m-7f3a 分身 av-2（小林 / 调度专家）】 看下这个参数';
  assert.equal(contenteditableText(root), expected);
  // DOM 文字被意外改动时，按 data 属性写回
  chip.textContent = '@小林';
  assert.equal(picker.expandMateChips(root), 1);
  assert.equal(contenteditableText(root), expected);
  // 不指定分身
  const plain = picker.buildMateChip(fakeDocument, { mateId: 'm-1', mateName: '甲' });
  assert.equal(plain.dataset.avatarId, undefined);
  assert.equal(plain.textContent, '【@队友 编号 m-1（甲）】');
  assert.equal(picker.expandMateChips(null), 0);
});

test('队友清单 10 秒内复用，取不到时按不可用处理', async () => {
  picker.resetMateCache();
  let calls = 0, clock = 1000;
  const ipc = { invoke: async () => { calls++; return { ok: true, mates: [] }; } };
  await picker.loadSnapshot(ipc, { now: () => clock });
  await picker.loadSnapshot(ipc, { now: () => clock + 5000 });
  assert.equal(calls, 1);
  await picker.loadSnapshot(ipc, { now: () => clock + picker.CACHE_MS + 1 });
  assert.equal(calls, 2);
  picker.resetMateCache();
  const broken = await picker.loadSnapshot({ invoke: async () => { throw new Error('No handler registered'); } }, { now: () => clock });
  assert.equal(broken.ok, false);
  assert.deepEqual(picker.usableMates(broken), []);
  picker.resetMateCache();
});

test('终端会话不挂 @ 选择框', () => {
  const r = picker.mountMatePicker({ document: fakeDocument, window: {}, input: element('DIV'), ipcRenderer: { invoke: async () => ({}) }, getSession: () => ({ kind: 'powershell' }) });
  assert.equal(r, null);
});

test('renderer 把 @ 选择框挂在斜杠选择框旁，按键与发送都接上', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.match(src, /require\('\.\/composer-mate-picker'\)\.mountMatePicker\(/);
  assert.match(src, /if \(slashPicker\?\.onKeyDown\(e\)\) return;\r?\n\s*if \(inputBox\._matePicker\?\.onKeyDown\(e\)\) return;/);
  assert.match(src, /expandMateChips\(inputBox\);\r?\n\s*const userText = override \?\? skillComposer\.skillPrompt\(inputBox, readContenteditablePlainText\(inputBox\)/);
  assert.match(src, /matePicker\?\.dispose\(\);/);
});

// ---- 右键「设为团队分身」 ----
function menuSetup({ teammatesShown = true, session, invoke }) {
  const btn = element('BUTTON', 'context-menu-item'); btn.dataset.action = 'mate-avatar';
  const menu = element('DIV');
  menu.querySelector = selector => selector.includes('mate-avatar') ? btn : null;
  menu.querySelectorAll = () => [btn];
  menu.contains = () => false;
  menu.getBoundingClientRect = () => ({ right: 0, bottom: 0 });
  const nav = { hidden: !teammatesShown, style: { display: teammatesShown ? '' : 'none' } };
  const toasts = [], notices = [];
  const toastEl = { style: {} };
  const document = { getElementById: id => id === 'btn-teammates' ? nav : id === 'gc-fork-toast' ? toastEl : null, addEventListener() {}, createElement: tag => element(tag), body: element('BODY') };
  Object.defineProperty(toastEl, 'textContent', { set: v => toasts.push(v), get: () => toasts.at(-1) || '' });
  const calls = [];
  const controller = require('../renderer/context-menus').createSessionContextMenuController({
    document, window: { innerWidth: 1000, innerHeight: 800 }, contextMenuEl: menu, sessions: new Map([[session.id, session]]), meetings: {},
    ipcRenderer: { invoke: async (ch, arg) => { calls.push([ch, arg]); return invoke(ch, arg); } },
    getActiveSessionId: () => null, getActiveMeetingId: () => null, renderSessionList() {}, schedulePersist() {},
    notify: message => notices.push(message), requestAnimationFrameFn: fn => fn(),
  });
  controller.init();
  return { controller, btn, calls, toasts, notices, toastEl };
}

test('右键「设为团队分身」只对 AI 会话、且团队功能可用时显示', () => {
  const ai = { id: 's1', kind: 'claude', title: '调度分析' };
  let h = menuSetup({ session: ai, invoke: async () => ({ ok: true }) });
  h.controller.open('s1', 0, 0); assert.equal(h.btn.style.display, '');
  clearTimeout(h.toastEl._hideTimer);
  h = menuSetup({ session: { id: 's2', kind: 'powershell' }, invoke: async () => ({ ok: true }) });
  h.controller.open('s2', 0, 0); assert.equal(h.btn.style.display, 'none');
  h = menuSetup({ teammatesShown: false, session: ai, invoke: async () => ({ ok: true }) });
  h.controller.open('s1', 0, 0); assert.equal(h.btn.style.display, 'none');
});

test('点「设为团队分身」先给提示，成功报分身名，失败报原因', async () => {
  const ai = { id: 's1', kind: 'codex-resume', title: '调度分析' };
  let h = menuSetup({ session: ai, invoke: async () => ({ ok: true, avatar: { id: 'av-1', name: '调度助手' } }) });
  h.controller.open('s1', 0, 0); await h.btn.listeners.click();
  assert.deepEqual(h.calls, [['teammates:avatar-from-session', { sessionId: 's1' }]]);
  assert.equal(h.toasts[0], '正在设为团队分身…');
  assert.equal(h.toasts.at(-1), '已设为团队分身「调度助手」，可在「团队」页修改说明');
  clearTimeout(h.toastEl._hideTimer);
  h = menuSetup({ session: ai, invoke: async () => ({ ok: false, error: '分身数量已满' }) });
  h.controller.open('s1', 0, 0); await h.btn.listeners.click();
  assert.deepEqual(h.notices, ['设为团队分身失败：分身数量已满']);
  clearTimeout(h.toastEl._hideTimer);
});
