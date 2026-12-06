'use strict';
// Issue #157（v5.6.203）：「codeagent lite 模式没有创建组队，可以在界面上说明一下两种模式的功能差异」。
// v5.6.245 起 Lite 叫「卡片模式」，并且能组队、能走远程；本机卡片模式默认能选思考强度。差异清单按这一版代码核对。
// 启动中心运行方式说明的 ⓘ 与侧栏会话右键菜单「改用终端模式新建」共用 core/codeagent-lite-limits.js。
// （2026-12-06 会话标题栏去掉了「⋯」，入口放在侧栏会话右键菜单里，与「导出」同处。）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const limits = require('../core/codeagent-lite-limits');
const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('#157: one-line positioning plus at most 5 unsupported items, matching the current code', () => {
  assert.match(limits.LITE_SUMMARY, /省内存/);
  assert.match(limits.LITE_SUMMARY, /点「后台」可打开终端/);
  assert.match(limits.LITE_SUMMARY, /组队与终端模式相同/, '卡片模式已能组队（b431d0acf），不再列为不支持');
  assert.ok(limits.LITE_LIMITS.length >= 3 && limits.LITE_LIMITS.length <= 5);
  const text = limits.liteDiffText();
  assert.match(text, /卡片模式不支持：/);
  for (const line of limits.LITE_LIMITS) assert.ok(text.includes(line));
  assert.doesNotMatch(text, /不能组队|远程（SSH）/, '组队、远程在卡片模式下可用');
  assert.match(text, /只用你自己全局配置的 MCP/);
  assert.match(text, /不能分支（fork/);
  // 本机卡片模式默认能选思考强度（只有远程不能），所以不列这一条；依据仍在代码里。
  assert.doesNotMatch(text, /思考强度/);
  assert.match(read('renderer/workspace-controller.js'), /codeagentEffortAvailable = \(\) => !codeagentCardMode\(\) \|\| \(!codeagentRemoteSelected\(\) && codeagentCardEffort\)/);
  assert.match(read('main/ipc/config-handlers.js'), /codeagentCardEffort: config\.liteParity\?\.effort !== false/);
  // 共享进程不挂工作目录守卫
  assert.match(read('core/workspace-guard.js'), /CodeAgent Lite：工具在共享 serve 进程里执行/);
});

test('#157: launch-center run-mode ⓘ shows one positioning sentence (no repeated lead-in) plus the list', () => {
  const wc = read('renderer/workspace-controller.js');
  assert.match(wc, /runMode === 'serve'\r?\n\s+\? require\('\.\.\/core\/codeagent-lite-limits'\)\.liteDiffText\(\)/);
  assert.equal(limits.liteDiffText().split('卡片模式：多个会话共用一个后台进程').length, 2, '定位句只出现一次');
});

test('#157: only local, hand-made, non-meeting card sessions qualify (remote, feature, meeting members and terminal sessions do not)', () => {
  const card = { kind: 'codeagent', codeagentRunMode: 'serve' };
  assert.equal(limits.isLocalCardSession(card), true);
  assert.equal(limits.isLocalCardSession({ ...card, kind: 'codeagent-resume' }), true);
  assert.equal(limits.isLocalCardSession({ ...card, codeagentRunMode: 'pty' }), false);
  assert.equal(limits.isLocalCardSession({ ...card, codeagentRemote: { host: 'h' } }), false);
  assert.equal(limits.isLocalCardSession({ ...card, codeagentLiteFeature: true }), false);
  assert.equal(limits.isLocalCardSession({ ...card, featureAgent: 'x' }), false);
  assert.equal(limits.isLocalCardSession({ ...card, meetingId: 'm1' }), false);
  assert.equal(limits.isLocalCardSession(null), false);
  // 远程会话的服务器设置随会话落盘、恢复：重启后不会只剩 serve 而被当成本机卡片会话。
  const renderer = read('renderer/renderer.js');
  assert.match(renderer, /\.\.\.\(s\.codeagentRemote \? \{ codeagentRemote: s\.codeagentRemote \} : \{\}\)/);
  assert.match(renderer, /\.\.\.\(meta\.codeagentRemote \? \{ codeagentRemote: meta\.codeagentRemote \} : \{\}\)/);
});

function fakeButton(action) {
  return { dataset: { action }, style: {}, disabled: false, textContent: '', title: '', listeners: {},
    classList: { toggle() {} }, addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); },
    async emit(t) { for (const fn of this.listeners[t] || []) await fn(); } };
}

test('#157: the sidebar right-click menu shows "改用终端模式新建" for card sessions only, with the list on hover, and runs it', async () => {
  assert.match(read('renderer/index.html'), /data-action="lite-to-terminal"/);
  const btn = fakeButton('lite-to-terminal');
  const menu = { style: {}, querySelector: sel => (sel.includes('lite-to-terminal') ? btn : null), querySelectorAll: () => [btn],
    getBoundingClientRect: () => ({ right: 0, bottom: 0 }), contains: () => false };
  const sessions = new Map([['card', { id: 'card', kind: 'codeagent', codeagentRunMode: 'serve' }], ['pty', { id: 'pty', kind: 'codeagent', codeagentRunMode: 'pty' }]]);
  let busy = false; const ran = [];
  const window = { innerWidth: 1000, innerHeight: 800,
    __liteToTerminal: { eligible: id => limits.isLocalCardSession(sessions.get(id)), busy: () => busy, run: async id => { ran.push(id); } } };
  const controller = require('../renderer/context-menus').createSessionContextMenuController({ document: { addEventListener() {} }, window, contextMenuEl: menu, sessions, meetings: {},
    ipcRenderer: {}, getActiveSessionId: () => null, getActiveMeetingId: () => null, renderSessionList() {}, schedulePersist() {}, requestAnimationFrameFn: fn => fn() });
  controller.init();
  controller.open('card', 0, 0);
  assert.equal(btn.style.display, '');
  assert.equal(btn.textContent, limits.MENU_LABEL);
  assert.equal(btn.disabled, false);
  assert.match(btn.title, /新建一个终端模式会话/);
  assert.match(btn.title, /卡片模式不支持：/);
  await btn.emit('click');
  assert.deepEqual(ran, ['card']);
  busy = true; controller.open('card', 0, 0);
  assert.equal(btn.disabled, true, '进行中再右键是禁用的「正在…」');
  assert.equal(btn.textContent, limits.MENU_BUSY);
  busy = false; controller.open('pty', 0, 0);
  assert.equal(btn.style.display, 'none', '终端模式会话不显示');
});

function rendererRunner({ created, guard = null }) {
  const filename = path.join(__dirname, '../renderer/renderer.js');
  const source = fs.readFileSync(filename, 'utf8');
  const start = source.indexOf('let liteToTerminalBusy = false;');
  const end = source.indexOf('\n};', start) + 3;
  assert.ok(start > 0 && end > start);
  const calls = [], toasts = [], selected = [];
  let release = null;
  const ctx = { require: createRequire(filename), window: {}, toasts, selected, calls,
    sessions: new Map([['card', { id: 'card', kind: 'codeagent', codeagentRunMode: 'serve', cwd: 'D:/w', codeagentPoolAccount: 'acc-2', effort: 'high' }]]),
    localStorage: { getItem: key => (key === 'hub.launch.workspaceGuard.v1' ? guard : null) },
    showToast: (m, level) => toasts.push([m, level]), selectSession: id => selected.push(id),
    ipcRenderer: { invoke: (channel, payload) => { calls.push([channel, payload]); return new Promise(resolve => { release = () => resolve(created); }); } } };
  vm.runInNewContext(source.slice(start, end), ctx, { filename });
  return { api: ctx.window.__liteToTerminal, calls, toasts, selected, release: () => release() };
}

test('#157: running it creates one terminal session with the same folder, account and effort; guard only when remembered; double click creates one', async () => {
  const r = rendererRunner({ created: { id: 'new-1' }, guard: '1' });
  assert.equal(r.api.eligible('card'), true);
  const first = r.api.run('card');
  assert.equal(r.api.busy(), true);
  assert.equal(await r.api.run('card'), null, '进行中再点不会再建');
  r.release(); await first;
  assert.equal(r.calls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(r.calls[0])), ['create-session', { kind: 'codeagent', opts: { cwd: 'D:/w', codeagentAccount: 'pool', codeagentPoolAccount: 'acc-2', effort: 'high', workspaceGuard: true, codeagentRunMode: 'pty' } }]);
  assert.deepEqual(r.selected, ['new-1']);
  assert.equal(r.api.busy(), false);
  const noGuard = rendererRunner({ created: { ok: false, message: '额度用完' } });
  const p = noGuard.api.run('card'); noGuard.release(); await p;
  assert.equal('workspaceGuard' in noGuard.calls[0][1].opts, false, '没开守卫就不带');
  assert.equal(noGuard.toasts.at(-1)[1], 'error');
  assert.match(noGuard.toasts.at(-1)[0], /^没能用终端模式新建 CodeAgent 会话：额度用完。可以在启动中心/);
});

test('#157: terminalSessionOpts keeps cwd, account and thinking effort; personal account and default effort cases', () => {
  const personal = limits.terminalSessionOpts({ cwd: 'D:/w', effort: 'max' }, { guardOn: false });
  assert.deepEqual(personal, { cwd: 'D:/w', codeagentAccount: 'personal', effort: 'max', codeagentRunMode: 'pty' });
  assert.deepEqual(limits.terminalSessionOpts({ cwd: 'D:/w' }), { cwd: 'D:/w', codeagentAccount: 'personal', codeagentRunMode: 'pty' }, '原会话没选强度就沿用默认');
});

test('#157: every piece of the hover list and the menu entry has an English translation; the failure toast is one {0} template', () => {
  const en = JSON.parse(read('core/i18n/locales/en/frame.json'));
  for (const key of [limits.LITE_SUMMARY, limits.UNSUPPORTED_HEAD, limits.MENU_LABEL, limits.MENU_TIP, limits.MENU_BUSY, limits.MENU_FAIL, ...limits.LITE_LIMITS]) {
    assert.ok(en[key], '缺英文：' + key);
  }
  assert.match(en[limits.MENU_FAIL], /\{0\}/);
  const i18n = require('../core/i18n');
  const before = i18n.getLanguage();
  try {
    i18n.setLanguage('en');
    assert.match(i18n.t(limits.MENU_FAIL, 'x'), /^Could not create a terminal-mode CodeAgent session: x\./);
  } finally { i18n.setLanguage(before); }
});
