'use strict';
// 「改用免费模型继续」审查返工（2026-12-09 审查 #1 的 P1-1 ~ P1-3）：行为级用例，不依赖 Electron。
//   P1-1 启动中心：等免费模型卡到了、选中它再点「创建会话」；没卡就给终态、不抢点。
//   P1-2 默认源停用不悄悄切；装 Claude Code 有下载进度且监听收掉；失败的下一步按钮与原因一致。
//   P1-3 助理重问按问题 id 在活页面上找；错误卡同一时间只跑一趟；线路缓存跟着线路版本失效。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const free = require('../renderer/use-free-model');
const root = path.join(__dirname, '..');

function fakeIpc({ keySet = false, enabled = true, claude = true, available = true, install = { ok: true }, progress = [] } = {}) {
  const calls = [], listeners = new Map();
  return {
    calls, listeners,
    on: (ch, fn) => listeners.set(ch, fn),
    removeListener: (ch, fn) => { if (listeners.get(ch) === fn) listeners.delete(ch); },
    invoke: async (channel, arg) => {
      calls.push([channel, arg]);
      if (channel === 'api-gateway:get') return { ok: true, gateway: { keySet, enabled, model: keySet ? 'dept-model' : '' } };
      if (channel === 'company-api:save') return { ok: true };
      if (channel === 'community:setup') return { providers: [{ id: 'claude', installed: claude }] };
      if (channel === 'cli-tools:state') return { available, installed: {} };
      if (channel === 'cli-tools:install') { for (const t of progress) listeners.get('cli-tools:state')?.({}, { tools: { claude: t } }); return install; }
      if (channel === 'feature-agents:set') return { features: [] };
      throw new Error('unexpected ' + channel);
    },
  };
}
const noClaim = { runClaim: async () => { throw new Error('不该领取'); }, busyLine: () => '' };
const noTimers = { setIntervalFn: () => 1, clearIntervalFn: () => {} };

test('P1-2：默认 API 源被停用时不悄悄切过去，给原因和「打开自有 API」', async () => {
  const ipc = fakeIpc({ keySet: true, enabled: false });
  const r = await free.useFreeModel({ ipcRenderer: ipc, claimAvailable: true, claimUi: noClaim });
  assert.equal(r.ok, false); assert.equal(r.code, 'gateway-disabled'); assert.match(r.error, /停用/);
  assert.ok(!ipc.calls.some(c => c[0] === 'company-api:save'));
  assert.ok(free.failureActions(r.code).some(a => a.act === 'known:open-company-api'));
});

test('P1-2：装 Claude Code 时有下载进度和已用秒数，结束后监听收掉；不能一键装时直接给手动安装的路', async () => {
  const ipc = fakeIpc({ keySet: true, claude: false, progress: [{ phase: 'downloading', received: 50 * 1048576, total: 153 * 1048576, etaSec: 12 }] });
  const steps = [];
  const r = await free.useFreeModel({ ipcRenderer: ipc, claimAvailable: true, claimUi: noClaim, onStep: x => steps.push(x), timers: noTimers });
  assert.equal(r.ok, true);
  assert.ok(steps.some(x => /正在下载 Claude Code：已下 50\/153 MB · 剩约 12 秒（已用 \d+ 秒）/.test(x)), steps.join(' | '));
  assert.equal(ipc.listeners.has('cli-tools:state'), false, '监听已移除');
  const off = fakeIpc({ keySet: true, claude: false, available: false });
  const r2 = await free.useFreeModel({ ipcRenderer: off, claimAvailable: true, claimUi: noClaim });
  assert.equal(r2.code, 'install-unavailable');
  assert.ok(!off.calls.some(c => c[0] === 'cli-tools:install'));
  assert.ok(free.failureActions(r2.code).some(a => a.act === 'known:open-accounts'));
});

test('P1-2：失败的下一步按钮与原因里说到的一致（没登录给 w3 登录窗口、领取失败给打开网站），原因做转义', () => {
  assert.ok(free.failureActions('needs_login').some(a => a.act === 'known:w3-login'));
  assert.deepEqual(free.failureActions('needs_login').slice(0, 2).map(a => a.act), ['known:w3-login', 'known:w3-manual'], '「手动登录」紧跟 w3 登录窗口');
  assert.ok(!free.failureActions('no_edge').some(a => a.act === 'known:w3-manual'), '不是没登录就不给手动登录');
  assert.ok(free.failureActions('no_edge').some(a => a.act === 'known:open-free-site'));
  const esc = v => String(v).replace(/</g, '&lt;');
  assert.match(free.failureHtml({ code: 'busy', error: '<b>占用</b>' }, esc), /&lt;b>占用/);
  const src = fs.readFileSync(path.join(root, 'renderer', 'hub-error-card.js'), 'utf8');
  for (const act of ['known:w3-login', 'known:w3-manual', 'known:open-free-site', 'known:open-accounts', 'known:open-company-api']) assert.ok(src.includes(`act === '${act}'`), act + ' 有实现');
  assert.match(src, /say\('重试'\); button\.disabled = false;/, '失败后按钮立刻变「重试」并可点（复审 P2）');
});

// 极简假 DOM：模型卡（含是否免费模型、是否选中）、提交按钮、助理的「重问」按钮。
function fakeDoc() {
  const state = { cards: [], submitDisabled: false, submitClicks: 0, retry: new Map() };
  const card = (gw, checked) => { const c = { gw, checked, click() { state.cards.forEach(x => { x.checked = false; }); c.checked = true; } }; return c; };
  const doc = {
    state, card,
    querySelector(sel) {
      if (sel.startsWith('#new-session-model-cards')) {
        const gw = state.cards.filter(c => c.gw);
        return /aria-checked="true"/.test(sel) ? gw.find(c => c.checked) || null : gw[0] || null;
      }
      const m = /^\[data-ca="retry:([^"]+)"\]$/.exec(sel);
      return m ? state.retry.get(m[1]) || null : null;
    },
    getElementById(id) { return id === 'new-session-submit' ? { disabled: state.submitDisabled, click() { state.submitClicks += 1; } } : null; },
  };
  return doc;
}
// wait：每轮先发生一件「异步到达」的事（模拟模型目录稍后才到），再看条件。
const steppedWait = arrivals => async fn => { for (let i = 0; i < 20; i++) { (arrivals.shift() || (() => {}))(); const v = fn(); if (v) return v; } return null; };

test('P1-1：启动中心里等免费模型卡到了、选中它（公司默认模型不再选中），再点「创建会话」', async () => {
  const doc = fakeDoc(); let opened = null;
  const company = doc.card(false, true), gateway = doc.card(true, false);
  const arrivals = [() => {}, () => {}, () => { doc.state.cards.push(company, gateway); }];
  const r = await free.continueInLaunch({ doc, controller: { openNewSessionModal: o => { opened = o; } }, wait: steppedWait(arrivals) });
  assert.deepEqual(opened, { kind: 'claude' });
  assert.equal(r.ok, true);
  assert.equal(gateway.checked, true, '免费模型卡被选中');
  assert.equal(company.checked, false);
  assert.equal(doc.state.submitClicks, 1);
});

test('P1-1：一直没有免费模型卡时不点「创建会话」，给一句终态；submitToo=false 只选好不提交；没有启动中心也有终态', async () => {
  const doc = fakeDoc();
  const r = await free.continueInLaunch({ doc, controller: { openNewSessionModal() {} }, wait: steppedWait([]) });
  assert.equal(r.ok, false); assert.match(r.reason, /创建会话/); assert.equal(doc.state.submitClicks, 0);
  doc.state.cards.push(doc.card(true, true));
  const r2 = await free.continueInLaunch({ doc, controller: { openNewSessionModal() {} }, wait: steppedWait([]), submitToo: false });
  assert.equal(r2.ok, true); assert.equal(doc.state.submitClicks, 0);
  const r3 = await free.continueInLaunch({ doc, controller: null });
  assert.equal(r3.ok, false); assert.ok(r3.reason);
});

test('P1-3：助理重问按问题 id 在当前页面上找，页面重画过也能点到；找不到或 id 不合法就不点', () => {
  const doc = fakeDoc(); let clicks = 0;
  const id = '3f2c9a10-1b2c-4d5e-8f90-123456789abc';
  doc.state.retry.set(id, { disabled: false, click() { clicks += 1; } });
  assert.equal(free.retryAssistant({ doc, chatId: id }), true); assert.equal(clicks, 1);
  assert.equal(free.retryAssistant({ doc, chatId: 'other' }), false);
  assert.equal(free.retryAssistant({ doc, chatId: 'a"]b' }), false);
  assert.equal(free.chatIdOf({ querySelector: () => ({ dataset: { ca: 'retry:' + id } }) }), id);
  assert.equal(free.chatIdOf(null), '');
});

test('P1-3：错误卡同一时间只跑一趟、记问题 id 不记节点；助理页在线路变化时重读；线路缓存跟着线路版本失效', () => {
  const src = fs.readFileSync(path.join(root, 'renderer', 'hub-error-card.js'), 'utf8');
  assert.match(src, /if \(freeModelRun\)/);
  assert.match(src, /free\.chatIdOf\(turn\)/);
  const page = fs.readFileSync(path.join(root, 'renderer', 'company-assistant-page.js'), 'utf8');
  assert.match(page, /\['feature-agents:changed', 'company-api:changed'\]/);
  const svc = fs.readFileSync(path.join(root, 'core', 'company-assistant', 'service.js'), 'utf8');
  assert.match(svc, /this\.answerRouteCache\.ver === ver/);
  assert.match(svc, /this\.interfaceRouteCache\.ver === ver/);
});
