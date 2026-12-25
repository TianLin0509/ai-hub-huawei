'use strict';
// Token 页（2026-12-09，T2 向导控制台）：怠速零开销、一键配齐每步必有终态、子页外壳与必保入口。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function fakeIpc(handlers = {}) {
  const calls = [], listeners = new Map();
  return {
    calls, listeners,
    invoke: async (name, ...args) => { calls.push(name); const h = handlers[name]; return h ? h(...args) : { ok: false, code: 'unsupported' }; },
    on: (name, fn) => { (listeners.get(name) || listeners.set(name, new Set()).get(name)).add(fn); },
    removeListener: (name, fn) => { listeners.get(name)?.delete(fn); },
    emit: (name, payload) => { for (const fn of listeners.get(name) || []) fn({}, payload); },
  };
}
// 记录定时器：只数不跑，证明没打开页面时一个都不建。
function timerSpy() {
  const made = { timeout: 0, interval: 0 };
  const saved = { setTimeout: global.setTimeout, setInterval: global.setInterval };
  global.setTimeout = (...a) => { made.timeout++; return saved.setTimeout(...a); };
  global.setInterval = (...a) => { made.interval++; return saved.setInterval(...a); };
  return { made, restore: () => Object.assign(global, saved) };
}
function fakeDocument() {
  const el = () => ({ append() {}, prepend() {}, appendChild() {}, remove() {}, setAttribute() {}, classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], style: {}, dataset: {} });
  const listeners = [];
  return { listeners, defaultView: null, body: el(), head: el(), getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    createElement: () => el(), addEventListener: (name, fn) => listeners.push(name), removeEventListener() {} };
}

test('怠速零开销：建好 Token 页但没点开时，不加载新模块、不建定时器、不起子进程、不订阅通道事件、不发 token-channels 请求', () => {
  const tokenMods = ['token-page-view.js', 'token-wizard.js'].map(f => path.join(ROOT, 'renderer', f));
  for (const m of tokenMods) delete require.cache[m];
  const cp = require('node:child_process');
  const spawned = [];
  const saved = { spawn: cp.spawn, exec: cp.exec, execFile: cp.execFile, fork: cp.fork };
  for (const k of Object.keys(saved)) cp[k] = (...a) => { spawned.push(k); return saved[k](...a); };
  const spy = timerSpy();
  const doc = fakeDocument();
  const win = { addEventListener() {}, removeEventListener() {} };
  doc.defaultView = win;
  const ipc = fakeIpc();
  try {
    const { createCodeagentAccountsPage } = require('../renderer/codeagent-accounts-page');
    const page = createCodeagentAccountsPage({ document: doc, window: win, ipcRenderer: ipc });
    assert.equal(typeof win.__hubTokenOpen, 'function', 'Token 页入口已挂好');
    assert.equal(page.tokenWizard(), null, '一键配齐的执行器没点开不创建');
    assert.equal(spy.made.interval, 0, '没有周期定时器');
    assert.equal(spy.made.timeout, 0, '没有延时器');
    assert.deepEqual(spawned, [], '没有子进程');
    assert.ok(!ipc.listeners.has('token-channels:changed'), '没有订阅通道事件');
    assert.ok(!ipc.calls.some(c => c.startsWith('token-channels:')), '没有触网请求');
    for (const m of tokenMods) assert.ok(!require.cache[m], path.basename(m) + ' 没点开不加载');
    page.destroy();
  } finally { spy.restore(); Object.assign(cp, saved); }
});

test('怠速零开销：一键配齐执行器建好后不建定时器；执行中每秒刷新，结束即清掉', async () => {
  const { createTokenWizard } = require('../renderer/token-wizard');
  let intervals = 0, cleared = 0;
  const ipc = fakeIpc({
    'token-channels:status': () => ({ ok: true, channels: [{ id: 'ascend', state: 'ready', sources: [{ sourceId: 'a', group: 'free' }, { sourceId: 'b', group: 'default' }], hasDefaultGroup: true, checkin: { auto: true, today: true, awardedUsd: 1.5 }, models: [] }] }),
    'token-channels:set-auto-checkin': () => ({ ok: true, enabled: true }),
  });
  const w = createTokenWizard({ ipcRenderer: ipc, setInterval: () => { intervals++; return 1; }, clearInterval: () => { cleared++; } });
  assert.equal(intervals, 0);
  assert.equal(ipc.calls.length, 0, '建好执行器不触网');
  let finished = null;
  const done = new Promise(r => { const w2 = w; w2.__r = r; });
  const w3 = createTokenWizard({ minRunMs: 0, ipcRenderer: ipc, setInterval: () => { intervals++; return 1; }, clearInterval: () => { cleared++; }, onFinish: v => { finished = v; } });
  assert.equal(w3.start(), true);
  assert.equal(w3.isRunning(), true, '点下立即进入进行中');
  assert.equal(w3.view().running, true);
  while (w3.isRunning()) await new Promise(r => setImmediate(r));
  void done;
  assert.equal(intervals, 1, '执行期间只建 1 个秒表');
  assert.equal(cleared, 1, '结束即清掉');
  assert.equal(w3.hasTicker(), false);
  assert.ok(finished, '结束时通知宿主');
  // 每一步都有终态
  for (const s of finished.steps) assert.ok(['ok', 'fail', 'skip'].includes(s.st), s.id + ' 有终态：' + s.st);
  const by = Object.fromEntries(finished.steps.map(s => [s.id, s]));
  assert.equal(by.key.st, 'ok'); assert.match(by.key.msg, /沿用/, '已有令牌不重复领取');
  assert.deepEqual(finished.steps.map(s => s.id), ['w3', 'key', 'def', 'ck', 'auto'], '只列主进程真做得了的步骤');
  assert.ok(!ipc.calls.includes('token-channels:probe'), '没有后台的通道不再去探测');
});

test('一键配齐：W3 未登录时第 1 步失败给原因，第 2–4 步跳过并说明依赖；单步重试成功后后续自动补上', async () => {
  const { createTokenWizard } = require('../renderer/token-wizard');
  let claimOk = false, hasKey = false;
  const ascend = () => ({ id: 'ascend', state: hasKey ? 'ready' : 'none', sources: hasKey ? [{ sourceId: 'f', group: 'free' }] : [], checkin: { auto: true, today: hasKey }, models: [] });
  const ipc = fakeIpc({
    'token-channels:status': () => ({ ok: true, channels: [ascend()] }),
    'api-gateway:claim-free': () => { if (!claimOk) return { ok: false, code: 'needs_login', error: 'x' }; hasKey = true; return { ok: true, target: 'source' }; },
    'token-channels:claim-default': () => ({ ok: false, code: 'rate_limited', channels: [ascend()] }),
    'token-channels:checkin': () => ({ ok: true, awardedUsd: 2 }),
    'token-channels:set-auto-checkin': () => ({ ok: true, enabled: true }),
  });
  const w = createTokenWizard({ minRunMs: 0, ipcRenderer: ipc, setInterval: () => 1, clearInterval: () => {} });
  w.start();
  while (w.isRunning()) await new Promise(r => setImmediate(r));
  let v = w.view(), by = Object.fromEntries(v.steps.map(s => [s.id, s]));
  assert.equal(by.w3.st, 'fail'); assert.match(by.w3.msg, /Edge 未登录 W3/);
  assert.equal(by.key.st, 'skip'); assert.match(by.key.msg, /需先完成 W3/);
  assert.equal(by.def.st, 'skip'); assert.equal(by.ck.st, 'skip'); assert.equal(by.auto.st, 'skip');
  claimOk = true;
  assert.equal(w.retry('w3'), true);
  while (w.isRunning()) await new Promise(r => setImmediate(r));
  v = w.view(); by = Object.fromEntries(v.steps.map(s => [s.id, s]));
  assert.equal(by.w3.st, 'ok'); assert.equal(by.key.st, 'ok');
  assert.equal(by.def.st, 'fail', '依赖步骤随重试补跑'); assert.match(by.def.msg, /限流/);
  assert.equal(by.ck.st, 'ok'); assert.equal(by.auto.st, 'ok');
  assert.equal(v.fails.length, 1);
});

test('审查返工：W3 核对登录中途不提前标绿；领取时顺手签到的结果第 4 步直接沿用；全程只读缓存状态不触发刷新', async () => {
  const { createTokenWizard } = require('../renderer/token-wizard');
  let hasKey = false, claimMode = 'needs_login';
  const statusArgs = [];
  const ascend = () => ({ id: 'ascend', state: hasKey ? 'ready' : 'none', sources: hasKey ? [{ sourceId: 'f', group: 'free' }] : [], checkin: { auto: true, today: false }, models: [] });
  let ipc;
  ipc = fakeIpc({
    'token-channels:status': arg => { statusArgs.push(arg || {}); return { ok: true, channels: [ascend()] }; },
    'api-gateway:claim-free': async () => {
      ipc.emit('api-gateway:claim-progress', { stage: 'checking-login', text: '正在用 W3 登录并领取免费 key…' });
      await new Promise(r => setImmediate(r));
      if (claimMode === 'needs_login') return { ok: false, code: 'needs_login' };
      hasKey = true; return { ok: true, target: 'default', checkin: { done: true, quota: 3210000 } };
    },
    'token-channels:claim-default': () => ({ ok: true, already: true, channels: [ascend()] }),
    'token-channels:checkin': () => { throw new Error('不该再起一趟签到'); },
    'token-channels:set-auto-checkin': () => ({ ok: true, enabled: true }),
  });
  const w = createTokenWizard({ minRunMs: 0, ipcRenderer: ipc, setInterval: () => 1, clearInterval: () => {} });
  w.start();
  while (w.isRunning()) await new Promise(r => setImmediate(r));
  let by = Object.fromEntries(w.view().steps.map(s => [s.id, s]));
  assert.equal(by.w3.st, 'fail', '没登上 W3 时第 1 步不能是绿色'); assert.equal(by.key.st, 'skip'); assert.equal(by.key.code, 'dep');
  claimMode = 'ok';
  w.retry('w3');
  while (w.isRunning()) await new Promise(r => setImmediate(r));
  by = Object.fromEntries(w.view().steps.map(s => [s.id, s]));
  assert.equal(by.w3.st, 'ok'); assert.equal(by.key.st, 'ok');
  assert.equal(by.ck.st, 'ok'); assert.match(by.ck.msg, /领取时已签到 \+\$6\.42/);
  assert.ok(!ipc.calls.includes('token-channels:checkin'), '第 4 步没有再起一趟签到');
  assert.ok(statusArgs.length > 0 && statusArgs.every(a => !a.refresh), '一键配齐只读缓存状态，不触发余额刷新（不拉起无头 Edge）');
});

test('复审 P1-A：自有 API 弹窗首次「管理」不被冲回默认源，非添加入口复位新增表单', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/company-api-settings.js'), 'utf8');
  assert.match(src, /if \(gwSrc\.sources && gwSrc\.id !== 'default' && !sources\.some/, '列表未读回前不判定源是否存在');
  assert.match(src, /Object\.assign\(gwSrc, \{ adding: options\?\.adding === true/, '只有「添加」入口进新增表单');
  assert.match(src, /needList \? ipcRenderer\.invoke\('api-sources:list'\)/, '指定源时先读列表再画');
});

test('审查返工：号池分页只在当前页排满时加行，末页不震荡', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/codeagent-accounts-page.js'), 'utf8');
  assert.match(src, /rows\.length >= state\.pageSize && free > rowH/);
  assert.match(src, /void loadChannels\(false\); void loadDept\(\)/, '打开页面先读缓存');
});

test('页面外壳：子导航顺序为 概览 → CodeAgent → 部门 API → 免费 API → 用量统计，旧页签名仍可用', () => {
  const V = require('../renderer/token-page-view');
  assert.deepEqual(V.VIEWS.map(v => v.name), ['概览', 'CodeAgent', '部门 API', '免费 API', '用量统计']);
  assert.equal(V.normalizeView('accounts'), 'codeagent');
  assert.equal(V.normalizeView('token'), 'usage');
  assert.equal(V.normalizeView('setup'), 'dept');
  assert.equal(V.normalizeView('nope'), 'overview');
  const { createTokenWizard } = require('../renderer/token-wizard');
  const wiz = createTokenWizard({ ipcRenderer: fakeIpc(), setInterval: () => 1, clearInterval: () => {} }).view();
  const m = { view: 'overview', wiz, channels: [{ id: 'ascend', state: 'none', sources: [], checkin: { auto: true } }], pool: { loaded: true, usable: 1, total: 2 }, deptSources: [] };
  const nav = V.navHtml(m);
  const order = [...nav.matchAll(/data-v="([a-z]+)"/g)].map(x => x[1]);
  assert.deepEqual(order, ['overview', 'codeagent', 'dept', 'free', 'usage']);
  const head = V.headHtml(m);
  assert.match(head, /尚未领取模型网关 API Key/);
  assert.match(head, /role="switch"[^>]*aria-checked="true"[^>]*data-tk="auto"/, '每日自动签到默认开');
  const over = V.overviewHtml(m);
  assert.match(over, /开始一键配齐/);
  assert.equal((over.match(/data-step-row=/g) || []).length, 5, '全新态列出 5 步');
  assert.match(over, />5 个步骤</, '步骤数跟着实际步数写');
  // 公开文案不出现平台名
  for (const f of ['renderer/token-page-view.js', 'renderer/token-wizard.js', 'renderer/styles/token-page.css']) assert.doesNotMatch(read(f), /昇/, f);
});

test('员工助手模型、CodeAgent 扩展模型、WeBotClaw 没有后台：Token 页各处不再出现，也不引导去绑账号；领取免费模型的两把令牌照旧显示可用', () => {
  const V = require('../renderer/token-page-view');
  const { createTokenWizard, STEPS } = require('../renderer/token-wizard');
  const wizard = createTokenWizard({ ipcRenderer: fakeIpc(), setInterval: () => 1, clearInterval: () => {} });
  const channels = [{ id: 'ascend', state: 'ready', balanceUsd: 100, hasDefaultGroup: true, sources: [{ sourceId: 'a', group: 'free' }, { sourceId: 'b', group: 'default' }],
    checkin: { auto: true, today: true, awardedUsd: 1 }, models: [{ id: 'GLM-5.3-Flash', group: 'free' }, { id: 'Qwen-Image-2.1', group: 'default' }] }];
  for (const list of [[{ id: 'ascend', state: 'none', sources: [], checkin: { auto: true }, models: [] }], channels]) {
    wizard.adopt({ channels: list });
    for (const view of ['overview', 'free']) for (const timeline of [false, true]) {
      const m = { view, timeline, wiz: wizard.view(), channels: list, pool: { loaded: true, usable: 1, total: 2 }, deptSources: [] };
      const html = V.navHtml(m) + V.headHtml(m) + V.overviewHtml(m) + V.freeHtml(m);
      assert.doesNotMatch(html, /员工助手|备用线路|扩展模型|CodeAgent 扩展|WeBotClaw|白名单|绑定账号|绑定 CodeAgent|暂未提供/, `${view} / timeline=${timeline}`);
    }
  }
  assert.ok(!STEPS.some(s => /员工助手|扩展模型|WeBotClaw/.test(s.name + s.desc)));
  assert.equal(V.extCardHtml, undefined); assert.doesNotMatch(read('renderer/codeagent-accounts-page.js'), /extCardHtml|扩展模型/, 'CodeAgent 子页不再插这一行');
  const m = { view: 'free', wiz: wizard.view(), channels, pool: { loaded: true, usable: 1, total: 2 }, deptSources: [] };
  assert.match(V.freeHtml(m), /GLM-5\.3-Flash/); assert.match(V.freeHtml(m), /Qwen-Image-2\.1/);
  assert.match(V.navHtml(m), /tkp-num">2\/2</, '免费 API 角标按两把令牌计');
});

test('后台自动签到没成：概览写明原因并可重试；签到未开放、还没签时不写「均已就绪」', () => {
  const V = require('../renderer/token-page-view');
  const { createTokenWizard } = require('../renderer/token-wizard');
  const show = (state, checkin, code = '') => {
    const channels = [{ id: 'ascend', state, code, message: code ? '主进程原文' : '', balanceUsd: 5, hasDefaultGroup: true, sources: [{ sourceId: 'a', group: 'free' }, { sourceId: 'b', group: 'default' }], checkin: { auto: true, ...checkin }, models: [] }];
    const wizard = createTokenWizard({ ipcRenderer: fakeIpc(), setInterval: () => 1, clearInterval: () => {} });
    wizard.adopt({ channels });
    const m = { view: 'overview', wiz: wizard.view(), channels, pool: { loaded: true, usable: 1, total: 1 }, deptSources: [] };
    return { over: V.overviewHtml(m), head: V.headHtml(m) };
  };
  const bad = show('bad', { today: false }, 'needs_login');
  assert.match(bad.over, /data-step-tile="ck"[^>]*>[\s\S]*?Edge 未登录 W3/); assert.match(bad.over, /data-tk="retry" data-step="ck"|data-step="ck"/);
  assert.match(bad.over, /1 项未成功，处理后可重试/); assert.match(bad.head, /上次签到未成功/);
  const closed = show('ready', { today: true, disabled: true }, 'checkin_disabled').over;
  assert.match(closed, /今日未开放签到/); assert.doesNotMatch(closed, /均已就绪/);
  assert.doesNotMatch(show('ready', { today: false }).over, /均已就绪/);
  assert.match(show('ready', { today: true }).over, /免费模型与签到均已就绪/);
});

test('签到状态行：今日已签到 +$X.XX · 余额 $XXX.XX；失败态与部门 API 删除需二次确认', () => {
  const V = require('../renderer/token-page-view');
  const { createTokenWizard } = require('../renderer/token-wizard');
  const wiz = createTokenWizard({ ipcRenderer: fakeIpc(), setInterval: () => 1, clearInterval: () => {} }).view();
  const ready = { view: 'free', wiz, channels: [{ id: 'ascend', state: 'ready', balanceUsd: 106.42, sources: [{ sourceId: 'a', group: 'free' }], checkin: { auto: false, today: true, awardedUsd: 6.42 }, models: [] }], deptSources: [] };
  const line = V.checkinLine(ready);
  assert.match(line, /今日已签到 \+\$6\.42 · 余额 \$106\.42/);
  assert.match(line, /aria-checked="false"/);
  const dept = V.deptHtml({ ...ready, view: 'dept', deptLoaded: true, deptSources: [{ id: 's1', label: '部门网关', baseURL: 'https://gw.example/v1', keySet: true, models: ['a', 'b'], enabledModels: ['a'] }], confirmRemove: 's1' });
  // 12-21 决策 1-B：来源列表（测试、管理、二次确认删除）由连接管理组件画进占位，见 tests/unit-20261221-conn-unify.test.js。
  assert.match(dept, /data-tk-conn-slot/);
  assert.doesNotMatch(dept, /原表单|data-tk="src-legacy"|data-tk="api-kind"/);
  assert.match(dept, /data-ca-setup-slot/, '连接与安装并入部门 API');
});

test('入口：左栏按钮改名 Token、放在个人下方主题上方；设置「自有 API」与主页引导跳 Token 页', () => {
  const trim = read('renderer/edition-trim.js');
  assert.match(trim, /theme\.before\(button\)/);
  assert.match(trim, /label\.textContent = 'Token'/);
  assert.match(read('renderer/profile-page.js'), /rail-utilities > #btn-rail-accounts/);
  assert.match(read('renderer/company-api-settings.js'), /__hubTokenOpen\('dept'\)/);
  assert.match(read('renderer/home-connect-hint.js'), /__hubTokenOpen\(view\)/);
  const page = read('renderer/codeagent-accounts-page.js');
  assert.match(page, /window\.__hubTokenOpen = /);
  assert.match(page, /window\.__hubAccountsOpenSetup = \(\) => \{ state\.view = 'dept'/);
});
