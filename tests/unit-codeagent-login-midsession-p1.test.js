'use strict';
// Issue #17（2026-12-01，v5.6.177）：CodeAgent 认证信息中途过期，终端停在登录提示、没有输入框；Hub 只在首轮检查登录提示，
// 已完成过回答的会话照样把消息写进登录提示（被当成 W3 用户名输进去），前台像卡死、输入框没了。
// 期望：已完成过回答的会话，底部是登录提示且屏幕上没有输入框时，也按「没发出 + 登录提示（带登录按钮）」处理；
// 屏幕上有输入框时（回答正文里出现登录词）照常发送（见 tests/unit-codeagent-first-use.test.js 同名用例）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const picker = require('../core/codeagent-model-picker');

function managerFor(buffer, session) {
  const manager = new EventEmitter(), events = [];
  manager.getSessionBuffer = () => buffer;
  manager.getSession = () => session;
  manager.on('session-notice', payload => events.push(payload));
  return { manager, events };
}

for (const login of ['W3 用户名：', 'Please run /login', 'No valid auth token', '请先登录']) {
  test(`已完成过回答的会话：底部停在登录提示、没有输入框时不发送，给登录按钮（${login}）`, async () => {
    const buffer = ['● 上一轮的回答……', '', '认证信息已过期', login].join('\n');
    const { manager, events } = managerFor(buffer, { lastCompletedAt: Date.now() - 60_000 });
    await assert.rejects(picker.beforePrompt(manager, 'mid-' + login), error => error.notSent && error.code === 'codeagent-login-required');
    assert.equal(events[0]?.action, 'codeagent-login');
    assert.equal(picker.inputUsableAfterPick(buffer, manager.getSession()), false);
  });
}

test('已完成过回答的会话：有输入框时正文里的登录词不拦', async () => {
  const buffer = '回答：请先登录 WeLink，not logged in 时接口报 No valid auth token。\n> Anything I can assist you with?\nBypass (Cycle shift+tab)';
  const { manager, events } = managerFor(buffer, { lastCompletedAt: Date.now() - 1000 });
  await picker.beforePrompt(manager, 'mid-ok');
  assert.equal(events.length, 0);
});

// 后半段：登录完要能一键把会话拉回来（重启会话），按钮有进行中与失败的终态。
test('登录提示条上的「登录好了，重启会话」：点下写进行中，成功收起提示，失败写原因可重试', async () => {
  const notices = require('../renderer/sticky-notice');
  const make = () => ({ children: [], style: {}, listeners: {}, appendChild(c) { this.children.push(c); return c; },
    addEventListener(n, h) { this.listeners[n] = h; } });
  const document = { createElement: () => make() };
  const host = make();
  const calls = [];
  let result = { ok: true }, done = 0, seenDuring = '';
  const ipc = { invoke: async (ch, id) => { calls.push([ch, id]); seenDuring = button.textContent; return result; } };
  const button = notices.appendCodeAgentRestartButton(document, host, ipc, 'sid-17', () => { done += 1; });
  assert.equal(button.textContent, '登录好了，重启会话');
  await button.listeners.click();
  assert.deepEqual(calls[0], ['restart-session', 'sid-17']);
  assert.equal(seenDuring, '正在重启会话…');
  assert.equal(done, 1);
  result = { ok: false, message: '旧进程迟迟未退出' };
  await button.listeners.click();
  assert.equal(button.textContent, '会话重启失败，点击重试');
  assert.match(button.title, /旧进程迟迟未退出/);
  assert.equal(done, 1);
});

test('审查 c35e1ff9 P1-2：给了原地重启回调就走它（画面留在会话里），不裸调 restart-session', async () => {
  const notices = require('../renderer/sticky-notice');
  const make = () => ({ children: [], style: {}, listeners: {}, appendChild(c) { this.children.push(c); return c; }, addEventListener(n, h) { this.listeners[n] = h; } });
  const ipcCalls = [], restarts = [];
  const button = notices.appendCodeAgentRestartButton({ createElement: () => make() }, make(), { invoke: async ch => { ipcCalls.push(ch); return { ok: true }; } },
    'sid-17b', null, async id => { restarts.push(id); return { ok: true }; });
  await button.listeners.click();
  assert.deepEqual(restarts, ['sid-17b']);
  assert.deepEqual(ipcCalls, []);
  assert.equal(button.style.flex, 'none');
});
