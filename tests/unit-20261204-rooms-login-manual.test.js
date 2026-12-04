'use strict';
// 2026-12-04 会议室「登录」网页弹出后马上闪退：组件 2.1.9 起打开出错不关窗、可在窗口里手动登录；
// Hub 这边：组件开窗提示语「登录成功后会自动关闭」以前被当成登录成功，关窗、超时都不报原因也不给「重试登录」；
// 登录窗口开着时报已等多久。真实浏览器的回归见 tests/room-login-window-test.py。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { loginFailure, ROOM_LOGIN_WATCH_MS } = require('../core/company-assistant/rooms');
const { e2eRoomOverrides } = require('../core/company-assistant/room-e2e-command');

const OPEN_OLD = '12:00 打开浏览器供你登录…\n12:00 已打开浏览器：请在弹出的窗口里完成工号/密码登录，登录成功后会自动关闭\n';
const OPEN_NEW = '12:00 打开浏览器供你登录…\n12:00 已打开浏览器：请在弹出的窗口里登录（工号密码或扫码都可以），登录成功后会自动关闭\n';

test('开窗提示语里的「登录成功后会自动关闭」不算登录成功：关窗、超时照样给原因', () => {
  for (const open of [OPEN_OLD, OPEN_NEW]) {
    assert.match(loginFailure(open + '12:01 登录窗口被关闭').reason, /被关掉/);
    assert.match(loginFailure(open + '12:10 等待登录超时（10 分钟）').reason, /10 分钟内没完成登录/);
    assert.equal(loginFailure(open + '12:01 登录成功，已看到预定表单'), null);
  }
  assert.equal(loginFailure('打开浏览器供你登录…\n登录成功'), null, '旧格式的成功仍认');
});

test('会议室网址没打开、用户最后关了窗：说清是网页没打开，提示连内网后重试、可在窗口里手动登录', () => {
  const nav = '12:00 会议室页面没能直接打开：Page.goto: net::ERR_NAME_NOT_RESOLVED at https://x/meetingroom/。登录窗口保持打开，可在窗口里刷新或手动登录\n';
  const issue = loginFailure('12:00 打开浏览器供你登录…\n' + nav + OPEN_NEW.split('\n')[1] + '\n12:02 登录窗口被关闭');
  assert.match(issue.reason, /^会议室网页没能打开（net::ERR_NAME_NOT_RESOLVED），窗口里也没完成登录$/);
  assert.match(issue.hint, /重试登录/);
  assert.match(issue.raw, /ERR_NAME_NOT_RESOLVED/);
  // 网址一开始没打开，但用户在窗口里登好了：不报
  assert.equal(loginFailure('打开浏览器供你登录…\n' + nav + '登录成功，已看到预定表单'), null);
  // 打开浏览器本身失败仍按原来的分类
  assert.match(loginFailure('打开浏览器供你登录…\n打开登录浏览器失败：找不到可用的浏览器（Edge、Chrome 都没启动成功）：x').reason, /Edge 和 Chrome 都没能启动/);
});

test('登录窗口开着时状态里带开始时刻，结束后清掉；窗口被关给「重试登录」的原因', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-room-login-manual-'));
  const now = Date.now();
  const a = new CompanyAssistant({ dataDir: root, noTimer: true, noTools: true, powerSaveBlocker: {}, roomHome: root, now: () => now,
    roomPollMs: 5, roomStopWaitMs: 500, roomLoginPollMs: 5, roomLoginSettleMs: 50, roomLoginWatchMs: 2000 });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, 'hub-control'));
  let cur = { protocol: 1, at: now, running: false, capabilities: ['full-ui'], loginNeeded: true, loginState: false };
  const write = patch => { cur = { ...cur, ...patch, at: now }; fs.writeFileSync(path.join(root, 'hub-control', 'status.json'), JSON.stringify(cur)); };
  write({});
  a.rooms.ensure = async () => a.rooms.status();
  const real = a.rooms.command.bind(a.rooms);
  let finish;
  a.rooms.command = async (op, args, opts = {}) => {
    if (op === 'login' && !opts.internal) return real(op, args, opts);
    if (op === 'login') { write({ loginBusy: true, logs: OPEN_NEW }); finish = () => write({ loginBusy: false, logs: OPEN_NEW + '12:01 登录窗口被关闭\n' }); }
    return a.rooms.status();
  };
  await a.rooms.command('login', {}, { user: true });
  assert.equal(a.rooms.status().loginSince, now);
  finish();
  const end = Date.now() + 2000;
  while (!a.rooms.status().loginIssue && Date.now() < end) await new Promise(r => setTimeout(r, 10));
  const s = a.rooms.status();
  assert.equal(s.loginSince, null);
  assert.match(s.loginIssue.reason, /被关掉/);
});

test('审查 r2：打开途中用户关窗报的英文「has been closed」按关窗说，给中文原因', () => {
  const nav = '会议室页面没能直接打开：Page.goto: Target page, context or browser has been closed。登录窗口保持打开\n';
  const issue = loginFailure('打开浏览器供你登录…\n' + nav + '登录窗口被关闭');
  assert.equal(issue.reason, '登录窗口被关掉了，还没登录成功');
  assert.doesNotMatch(issue.reason + issue.hint, /Target|closed|Page\.goto/);
});

test('审查 r2：Hub 盯登录的上限大于组件最长登录时长（资料夹锁 2 分钟 + 等登录 10 分钟），不会提前恢复守护', () => {
  assert.ok(ROOM_LOGIN_WATCH_MS > (2 + 10) * 60000 + 30000, String(ROOM_LOGIN_WATCH_MS));
  const src = fs.readFileSync(path.join(__dirname, '../core/company-assistant/room-component/engine.py'), 'utf8');
  assert.match(src, /def interactive_login\(cfg, log, stop_event, timeout=600\)/);
  assert.match(src, /end = time\.time\(\) \+ timeout\s+try:\s+b\.page\.goto/, '10 分钟从打开网址前算起');
});

test('审查 r2（P0）：会议室组件替换入口只在非打包的隔离隐藏测试里生效，畸形值忽略并记日志', () => {
  const env = { CLAUDE_HUB_E2E_ROOM_COMMAND: JSON.stringify(['py', 'fixture.py']), CLAUDE_HUB_E2E_ROOM_HOME: 'X' };
  const ok = { packaged: false, hiddenE2E: true, isolatedDataDir: true };
  assert.deepEqual(e2eRoomOverrides(env, ok), { roomCommand: ['py', 'fixture.py'], roomHome: 'X' });
  assert.deepEqual(e2eRoomOverrides(env, { ...ok, packaged: true }), {}, '打包版一律不生效');
  assert.deepEqual(e2eRoomOverrides(env, { ...ok, hiddenE2E: false }), {});
  assert.deepEqual(e2eRoomOverrides(env, { ...ok, isolatedDataDir: false }), {});
  assert.deepEqual(e2eRoomOverrides(env), {}, '默认按打包版处理');
  const logs = [];
  for (const bad of ['{', '"py"', '[]', '[1]', '[""]', '{"a":1}']) assert.deepEqual(e2eRoomOverrides({ CLAUDE_HUB_E2E_ROOM_COMMAND: bad }, { ...ok, log: m => logs.push(m) }), {}, bad);
  assert.equal(logs.length, 6);
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  assert.match(main, /e2eRoomOverrides\(process\.env, \{\s+packaged: HUB_IS_PACKAGED, hiddenE2E: HIDDEN_E2E_WINDOW_REQUESTED, isolatedDataDir: HIDDEN_E2E_DATA_DIR_SAFE/);
  assert.doesNotMatch(main, /JSON\.parse\(process\.env\.CLAUDE_HUB_E2E_ROOM_COMMAND\)/);
});
