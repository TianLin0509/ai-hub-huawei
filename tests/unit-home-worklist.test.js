'use strict';
// 主页工作台（2026-11-27）：工作清单分组、默认页签、新用户态、问候与状态行、「还没连上 AI」提示行的判断。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const home = require('../renderer/home-workbench.js');
const connect = require('../renderer/home-connect-hint.js');
const { computeSteps } = require('../core/first-steps.js');

const NOW = Date.UTC(2026, 10, 27, 12, 0, 0); // 北京时间 20:00
const MIN = 60_000;
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

// 状态用会话的 runtimeTruth（和 hook 上报一致的那套），夹具与真实会话同一个判断入口。
const waitingTruth = at => ({ state: 'waiting', confidence: 'authoritative', source: 'hook', observedAt: at });
const runningTruth = (startedAt, at) => ({ state: 'running', confidence: 'authoritative', source: 'hook', startedAt, observedAt: at });

function sessionsFixture() {
  const list = [
    // 2 个等你拍板
    { id: 'w1', title: 'SR 信道对齐方案评审', kind: 'claude', cwd: 'D:\\AIWork\\chan-sim', status: 'running', runtimeTruth: waitingTruth(NOW - 3 * MIN), lastMessageTime: NOW - 3 * MIN },
    { id: 'w2', title: 'PDCCH 盲检优化', kind: 'codex', cwd: 'D:/AIWork/l2-sched', status: 'running', runtimeTruth: waitingTruth(NOW - 12 * MIN), lastMessageTime: NOW - 12 * MIN },
    // 3 个运行中
    { id: 'r1', title: '跑回归', kind: 'claude', cwd: 'D:\\x\\hub', status: 'running', runtimeTruth: runningTruth(NOW - 42 * MIN, NOW - MIN), lastMessageTime: NOW - MIN },
    { id: 'r2', title: '写周报', kind: 'claude', cwd: 'D:\\x\\notes', status: 'running', runtimeTruth: runningTruth(NOW - 5 * MIN, NOW - MIN), lastMessageTime: NOW - MIN },
    { id: 'r3', title: '整理日志', kind: 'codex', cwd: 'D:\\x\\logs', status: 'running', runtimeTruth: runningTruth(NOW - 90 * MIN, NOW - 2 * MIN), lastMessageTime: NOW - 2 * MIN },
    // 2 个刚完成未读
    { id: 'd1', title: '速率回退定界', kind: 'claude', cwd: 'D:\\x\\trace', status: 'idle', unreadCount: 1, lastMessageTime: NOW - 20 * MIN },
    { id: 'd2', title: '生成对比图', kind: 'claude', cwd: 'D:\\x\\plot', status: 'idle', unreadCount: 2, lastMessageTime: NOW - 30 * MIN },
  ];
  return new Map(list.map(s => [s.id, s]));
}

function worklistFor(sessions, tab = null) {
  const snapshot = home.buildHomeSnapshot({ sessions, meetings: {}, now: NOW, lanesOnly: true });
  return home.buildWorklist(snapshot, { tab, now: NOW });
}

test('工作清单按三条泳道分组：2 等你、3 运行、2 刚完成', () => {
  const list = worklistFor(sessionsFixture());
  assert.equal(list.isNewUser, false);
  assert.deepEqual(list.counts, { waiting: 2, running: 3, delivered: 2 });
  assert.deepEqual(list.tabs.map(t => `${t.label} ${t.count}`), ['需要你处理 2', '运行中 3', '刚完成 2']);
  assert.equal(home.statusLineText(list), '2 件事等你，3 件在跑');
});

test('默认页签：有等你的选「需要你处理」，否则「运行中」；用户点过的页签保留', () => {
  const sessions = sessionsFixture();
  assert.equal(worklistFor(sessions).tab, 'waiting');
  sessions.delete('w1'); sessions.delete('w2');
  const noWaiting = worklistFor(sessions);
  assert.equal(noWaiting.tab, 'running');
  assert.equal(home.defaultWorklistTab({ waiting: 0, running: 0 }), 'running');
  assert.equal(worklistFor(sessions, 'delivered').tab, 'delivered');
  assert.equal(worklistFor(sessions, 'bogus').tab, 'running', '不认识的页签退回默认');
});

test('每行：会话名、目录名、状态文字、动作；等得最久的排前面', () => {
  const sessions = sessionsFixture();
  const waiting = worklistFor(sessions).rows;
  assert.deepEqual(waiting.map(r => r.id), ['w2', 'w1']);
  assert.deepEqual(waiting.map(r => r.folder), ['l2-sched', 'chan-sim']);
  assert.equal(waiting[0].statusText, '等你拍板 · 12 分钟');
  assert.equal(waiting[1].action, '去回复');
  const running = worklistFor(sessions, 'running').rows;
  const r1 = running.find(r => r.id === 'r1');
  assert.equal(r1.statusText, '已跑 42 分钟');
  assert.equal(r1.action, '查看');
  const delivered = worklistFor(sessions, 'delivered').rows;
  assert.ok(delivered.every(r => r.statusText === '刚完成 · 未读' && r.unread));
});

test('最多 5 行，多出的写明还有几个', () => {
  const sessions = new Map();
  for (let i = 0; i < 8; i++) sessions.set('r' + i, { id: 'r' + i, title: 'T' + i, kind: 'claude', cwd: 'D:\\p' + i, status: 'running', runtimeTruth: runningTruth(NOW - (i + 1) * MIN, NOW), lastMessageTime: NOW - i * MIN });
  const list = worklistFor(sessions);
  assert.equal(list.rows.length, home.WORKLIST_LIMIT);
  assert.equal(list.more, 3);
  assert.match(home.worklistHtml(list), /还有 3 个/);
});

test('新用户（一个会话都没有）：不显示清单，状态行给一句开始指引，示例 2–4 个', () => {
  const list = worklistFor(new Map());
  assert.equal(list.isNewUser, true);
  assert.equal(home.statusLineText(list), '点新建会话开始，AI 在后台干活，你随时回来看');
  assert.ok(home.STARTER_EXAMPLES.length >= 2 && home.STARTER_EXAMPLES.length <= 4);
  assert.ok(home.STARTER_EXAMPLES.every(e => e.intent === 'session' || e.intent === 'group'));
});

test('只有休眠会话的老用户：不算新用户，三个页签都是 0', () => {
  const sessions = new Map([['z', { id: 'z', title: '旧活', kind: 'claude', status: 'dormant', lastMessageTime: NOW - 5 * 86400_000 }]]);
  const list = worklistFor(sessions);
  assert.equal(list.isNewUser, false);
  assert.deepEqual(list.counts, { waiting: 0, running: 0, delivered: 0 });
  assert.equal(home.statusLineText(list), '现在没有等你的事，也没有在跑的任务');
  assert.match(home.worklistHtml(list), /现在没有在跑的任务/);
});

test('清单 HTML：页签可选、行带会话编号、转义标题', () => {
  const sessions = sessionsFixture();
  sessions.get('w1').title = '<b>危险</b>';
  const html = home.worklistHtml(worklistFor(sessions));
  assert.match(html, /data-home-tab="waiting" aria-selected="true"/);
  assert.match(html, /data-home-open="w2"/);
  assert.match(html, /全部会话 ›/);
  assert.doesNotMatch(html, /<b>危险<\/b>/);
  assert.match(html, /&lt;b&gt;危险/);
});

test('问候按时间：早上好 / 下午好 / 晚上好', () => {
  assert.equal(home.greetingText(8), '早上好');
  assert.equal(home.greetingText(14), '下午好');
  assert.equal(home.greetingText(21), '晚上好');
  assert.equal(home.greetingText(2), '晚上好');
});

test('目录名取最后一段，盘符根目录不显示', () => {
  assert.equal(home.folderNameOf('D:\\AIWork\\chan-sim'), 'chan-sim');
  assert.equal(home.folderNameOf('/home/u/proj/'), 'proj');
  assert.equal(home.folderNameOf('D:\\'), '');
});

test('「还没连上 AI」：没有能用的模型时出提示行，公司版就地粘 key；配好后消失并显示绿点状态', () => {
  const none = connect.connectView({ providers: [{ id: 'codeagent', installed: false }, { id: 'claude', installed: false }], gateway: { keySet: false }, isCompany: true, computeSteps });
  assert.equal(none.ready, false);
  assert.equal(none.hint.mode, 'api-key');
  assert.match(connect.hintHtml(none.hint), /保存并继续/);
  // 验证失败（如连不上网关，报错让人「点重试」）后按钮就叫「重试」；粘空 key 的提示不算失败。
  assert.match(connect.hintHtml(none.hint, { failed: true, error: '连不上网关：…连上内网后点「重试」。' }), /data-home-connect="save"[^>]*>重试</);
  assert.match(connect.hintHtml(none.hint, { error: '先粘贴部门发的 API key。' }), /data-home-connect="save"[^>]*>保存并继续</);
  assert.match(connect.hintHtml(none.hint, { busy: true, failed: true }), />正在验证…</);
  // 失败标记只由「保存」失败置上；用检测到的 key 失败、连上后都清掉
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'renderer', 'home-connect-hint.js'), 'utf8');
  assert.match(src, /state\.failed = action === 'save'; return; \}/);
  assert.match(src, /if \(state\.view\.ready\) \{ state\.error = ''; state\.draft = ''; state\.failed = false; \}/);
  const inline = require('fs').readFileSync(require('path').join(__dirname, '..', 'renderer', 'api-gateway-inline.js'), 'utf8');
  assert.match(inline, /state\.failed = what === 'save'; return; \}/);
  assert.match(inline, /state\.open = true; state\.error = ''; state\.failed = false;/);
  const found = connect.connectView({ providers: [{ id: 'claude', installed: true }], gateway: { keySet: false }, found: [{ id: 'k1', source: 'Cherry Studio', masked: 'sk-…ab' }], isCompany: true, computeSteps });
  assert.match(connect.hintHtml(found.hint), /data-home-connect="connect"[^>]*>添加 API Key/); // 12-20：就地弹窗，按钮名与功能一致
  assert.doesNotMatch(connect.hintHtml(found.hint), /sk-…|用检测到的 key/);
  const ready = connect.connectView({ providers: [{ id: 'claude', installed: true }, { id: 'codex', installed: true }], gateway: { keySet: true, models: ['m1'], choices: [{ id: 'm1' }], model: 'm1' }, isCompany: true, computeSteps });
  assert.equal(ready.ready, true);
  assert.equal(ready.hint, null);
  assert.match(ready.line, /Claude Code、Codex 已安装/);
  const checking = connect.connectView({ providers: null, computeSteps });
  assert.equal(checking.ready, null, '还没读到安装情况时不出提示，免得一闪而过');
});

test('「还没连上 AI」：已有 key 但缺工具时不再要 key，改给「去处理」', () => {
  const view = connect.connectView({ providers: [{ id: 'claude', installed: false }], gateway: { keySet: true, models: ['m1'] }, isCompany: true, computeSteps });
  assert.equal(view.ready, false);
  assert.equal(view.hint.mode, 'fix');
  assert.match(connect.hintHtml(view.hint), /去处理/);
});

test('页面结构（主页 v3）：背景层 + 问候 + 两张大入口卡；不再有清单、状态行、示例；大卡停放区在', () => {
  const html = read('renderer/index.html');
  const homeHtml = html.slice(html.indexOf('id="empty-state"'), html.indexOf('<!-- Spec 1 v0.9.0'));
  assert.match(homeHtml, /class="home-bg-layer"/);
  assert.match(homeHtml, /class="home-greet" id="home-welcome-title"/);
  assert.match(homeHtml, /class="home-entry primary" id="home-create-session"[^>]*data-home-create="session"/);
  assert.match(homeHtml, /<strong>新建会话<\/strong><span>交给 AI 一件事，它在后台干<\/span>/);
  assert.match(homeHtml, /id="home-create-group"[^>]*data-home-create="group"/);
  assert.match(homeHtml, /<strong>新建 AI 群聊<\/strong><span>几个 AI 一起讨论、互相审<\/span>/);
  assert.match(homeHtml, /id="home-connect"/);
  assert.match(homeHtml, /id="home-notices" hidden/, '体检、新版本提示不上主页');
  assert.match(homeHtml, /id="home-setup-park" hidden/);
  assert.match(homeHtml, /class="home-welcome-body"/, '导出版仍要这个锚点');
  assert.doesNotMatch(homeHtml, /home-worklist|home-status-line|home-starter/);
  assert.match(html, /id="options-home-bg">主页背景 →</, '主题菜单里有「主页背景」');
});

test('问候带上用户名，读不到名字就只问候', () => {
  assert.equal(home.greetingLine('晚上好', ' Alex '), '晚上好，Alex');
  assert.equal(home.greetingLine('早上好', ''), '早上好');
});

test('没连上 AI：平时只是一行「还没连上 AI · 去连接 ›」，展开后才有输入框', () => {
  const view = connect.connectView({ providers: [{ id: 'claude', installed: true }], gateway: { keySet: false, baseURL: 'http://gw/v1' }, isCompany: true, computeSteps });
  const collapsed = connect.hintHtml(view.hint, { collapsed: true });
  assert.match(collapsed, /尚未连接 AI 模型/);
  assert.match(collapsed, /data-home-connect="expand"[^>]*>去连接 ›/);
  assert.doesNotMatch(collapsed, /home-connect-key/);
  assert.match(connect.hintHtml(view.hint, { collapsed: false }), /home-connect-key[\s\S]*保存并继续/);
});

test('挪走的内容：主页大卡没有重复的「问问 Hub」，致谢进更新日志，账号页有「连接与安装」', () => {
  const welcome = read('renderer/community-welcome.js');
  assert.doesNotMatch(welcome, /有问题？问问 Hub/);
  assert.doesNotMatch(welcome, /感谢各位先锋测试官/);
  assert.match(welcome, /home-setup-park/);
  assert.match(read('renderer/whats-new.js'), /感谢各位先锋测试官/);
  const accounts = read('renderer/codeagent-accounts-page.js');
  // 2026-12-09：「连接与安装」并入 Token 页「部门 API」子页。
  assert.match(accounts, /state\.view === 'dept'\) dock\?\.attach/);
  assert.match(accounts, /__hubAccountsOpenSetup/);
});

test('PowerShell 策略提示：读不到策略值时不再出现空括号，INSTALL.md 收进详情', () => {
  const { inspectSetup } = require('../core/community-setup.js');
  const result = inspectSetup({ platform: 'win32', env: {}, packaged: true, knownPolicy: { ok: false, languageMode: '', machine: '', user: '' } });
  const text = result.advisories.join(' ');
  assert.doesNotMatch(text, /（）|\(\)/);
  assert.doesNotMatch(text, /INSTALL\.md/);
  assert.match(text, /PowerShell 策略/);
  assert.match(result.advisoryDetails.join(' '), /INSTALL\.md/);
});

test('号池读失败（装了 CodeAgent）：状态未知，不误报「还没连上 AI」', () => {
  const providers = [{ id: 'codeagent', installed: true }, { id: 'claude', installed: false }];
  const view = connect.connectView({ providers, personal: null, poolKnown: false, gateway: { keySet: false, baseURL: 'http://gw/v1' }, isCompany: true, computeSteps });
  assert.equal(view.ready, null);
  assert.equal(view.hint, null);
  // 没装 CodeAgent 时号池本来就用不上，读没读到不影响判断。
  const noCa = connect.connectView({ providers: [{ id: 'claude', installed: true }], poolKnown: false, gateway: { keySet: false, baseURL: 'http://gw/v1' }, isCompany: true, computeSteps });
  assert.equal(noCa.ready, false);
  assert.equal(noCa.hint.mode, 'api-key');
});

test('网关配置读失败：不显示粘 key 输入框；能用的模型照常判就绪', () => {
  const view = connect.connectView({ providers: [{ id: 'claude', installed: true }], gateway: null, gatewayKnown: false, isCompany: true, computeSteps });
  assert.equal(view.ready, null);
  assert.equal(view.hint, null);
  const personal = { state: 'ready', modelOptions: [{ id: 'GLM-5' }] };
  const ok = connect.connectView({ providers: [{ id: 'codeagent', installed: true }], personal, gateway: null, gatewayKnown: false, isCompany: true, computeSteps });
  assert.equal(ok.ready, true);
});
