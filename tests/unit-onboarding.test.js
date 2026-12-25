'use strict';
// 新人一道题（2026-12-09）：答案只存一次、首页样式、精简准备的路线、题目卡上的检测结论、心跳四个字段。
// 收件端「首次出现日」的用例在 tests/unit-community-pulse-hub.test.js（收件端只在成员版，公开版连同那份测试一起裁掉）。
// 主进程接口用真实的 registerFirstRunIpc + 临时数据目录；判断「有没有能用的模型」用真实的 core/first-steps computeSteps。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const onboarding = require('../core/onboarding');
const ui = require('../renderer/onboarding');
const layoutUi = require('../renderer/hub-layout');
const { computeSteps } = require('../core/first-steps');

// 用到的临时目录测完就删，不在系统临时目录里越积越多。
const made = [];
const tmp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onboarding-')); made.push(dir); return dir; };
test.after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

test('只问一次：答过就不再出题，升级（换版本号）也一样', () => {
  const dir = tmp();
  assert.equal(onboarding.decide({ state: onboarding.readState(dir) }).show, true);
  const answered = onboarding.answer(null, { choice: 'office', version: '5.6.282', now: new Date(2026, 11, 9, 10).getTime(), installDay: '2026-12-08' });
  assert.ok(onboarding.writeState(dir, answered));
  const again = onboarding.readState(dir);
  assert.equal(onboarding.decide({ state: again }).show, false);
  assert.equal(onboarding.layoutOf(again), 'office');
  assert.equal(again.answeredInVersion, '5.6.282');
  assert.equal(again.installDay, '2026-12-08');
  // 再答一次（换个选择）保留最早的安装日
  assert.equal(onboarding.answer(again, { choice: 'agent', installDay: '2026-12-09' }).installDay, '2026-12-08');
});

test('公司版才出题；测试用隔离实例默认不出，开关打开才出', () => {
  assert.equal(onboarding.decide({ isCompany: false }).show, false);
  assert.equal(onboarding.decide({ isolated: true }).show, false);
  assert.equal(onboarding.decide({ isolated: true, forced: true }).show, true);
});

test('首页样式：没答过题时切换也算答过；坏记录一律按完整界面', () => {
  const s = onboarding.setLayout(null, 'full', { version: '5.6.282' });
  assert.equal(s.answered, true);
  assert.equal(s.choice, 'full');
  assert.equal(onboarding.layoutOf(s), 'full');
  const back = onboarding.setLayout({ ...s, choice: 'office', layout: 'office' }, 'full');
  assert.equal(back.choice, 'office', '切换不改当初的选择');
  assert.equal(back.layout, 'full');
  assert.equal(onboarding.layoutOf({ answered: true, layout: 'weird' }), 'full');
  assert.equal(onboarding.layoutOf(null), 'full');
  assert.throws(() => onboarding.setLayout(s, 'weird'));
  assert.throws(() => onboarding.answer(null, { choice: 'nope' }));
});

test('心跳字段：选项、安装日、第一个成功动作分档、三大类按位', () => {
  const state = { answered: true, choice: 'office', installDay: '2026-12-09' };
  assert.deepEqual(onboarding.pulseFields({ state, features: {} }), { in: 'office', iday: '2026-12-09', fs: 'no', fam: 0 });
  assert.equal(onboarding.pulseFields({ state, features: { ppt: { first: '2026-12-09', count: 1 } } }).fs, 'd0');
  assert.equal(onboarding.pulseFields({ state, features: { chat: { first: '2026-12-12', count: 3 } } }).fs, 'w1');
  assert.equal(onboarding.pulseFields({ state, features: { meeting: { first: '2026-12-30', count: 1 } } }).fs, 'late');
  const fam = onboarding.pulseFields({ state: { ...state, betaUsedAt: 1 }, features: { chat: { first: '2026-12-09', count: 1 }, attendance: { first: '2026-12-10', count: 2 } } }).fam;
  assert.equal(fam, 7);
  assert.deepEqual(onboarding.pulseFields({ state: null }), {});
  assert.deepEqual(onboarding.pulseFields({ state: { answered: false } }), {});
  assert.equal(onboarding.markBeta(state, 5).betaUsedAt, 5);
  assert.equal(onboarding.markBeta({ ...state, betaUsedAt: 1 }, 5).betaUsedAt, 1, '只记第一次');
});

test('心跳白名单：四个字段只收固定词和小整数，乱填的丢掉；组包时原样带上', () => {
  const schema = require('../core/community/schema');
  const iid = 'a'.repeat(32);
  const ok = schema.sanitizePulse({ iid, ver: '5.6.282', in: 'agent', iday: '2026-12-09', fs: 'w1', fam: 5 });
  assert.equal(ok.in, 'agent'); assert.equal(ok.iday, '2026-12-09'); assert.equal(ok.fs, 'w1'); assert.equal(ok.fam, 5);
  const bad = schema.sanitizePulse({ iid, in: '<script>', iday: '2026-13-40', fs: 'later', fam: 8 });
  for (const k of ['in', 'iday', 'fs', 'fam']) assert.equal(k in bad, false, k);
  // 审查 P2-6：空串、布尔、数字字符串不当成 0 / 1 收；日历上没有的日子不收。
  for (const fam of ['', false, true, '3', null, 2.5]) assert.equal('fam' in schema.sanitizePulse({ iid, fam }), false, JSON.stringify(fam));
  assert.equal(schema.sanitizePulse({ iid, fam: 0 }).fam, 0);
  assert.equal('iday' in schema.sanitizePulse({ iid, iday: '2026-02-31' }), false);
  assert.equal(schema.sanitizePulse({ iid, iday: '2028-02-29' }).iday, '2028-02-29');
  const none = schema.sanitizePulse({ iid });
  for (const k of ['in', 'iday', 'fs', 'fam']) assert.equal(k in none, false, '没答过题就不带 ' + k);
  const { buildPayload } = require('../core/community/payload');
  const p = buildPayload({ iid, edition: 'member', version: '5.6.282', state: { xp: 0, days: {}, unlocked: {} }, petRole: '', dayTokens: {},
    onboarding: onboarding.pulseFields({ state: { answered: true, choice: 'full', installDay: '2026-12-01' }, features: {} }) });
  assert.equal(p.in, 'full'); assert.equal(p.iday, '2026-12-01'); assert.equal(p.fs, 'no'); assert.equal(p.fam, 0);
});

test('题目卡上的检测结论：用真实的「有没有能用的模型」判断', () => {
  const ready = ui.contextOf({ setup: { providers: [{ id: 'codeagent', installed: true }] }, pool: { personal: { state: 'ready', models: ['m1'] } }, gw: { gateway: { keySet: false } }, computeSteps });
  assert.equal(ready.ready, true);
  assert.deepEqual(ui.tileState('agent', ready), ['ok', '检测到 CodeAgent，可直接开始']);
  assert.deepEqual(ui.tileState('office', ready), ['ok', '用你的 CodeAgent 账号，可直接开始']);

  const notLogged = ui.contextOf({ setup: { providers: [{ id: 'codeagent', installed: true }] }, pool: { personal: { state: 'missing' } }, gw: { gateway: {} }, computeSteps, claim: true });
  assert.equal(ui.tileState('agent', notLogged)[0], 'warn');
  assert.deepEqual(ui.routePlan('agent', notLogged), ['codeagent', 'login']);
  assert.deepEqual(ui.routePlan('office', { ...notLogged, useFree: true }), ['key', 'tool', 'office', 'ppt']);

  const keyOnly = ui.contextOf({ setup: { providers: [{ id: 'claude', installed: true }] }, pool: null, gw: { gateway: { keySet: true, models: ['m'], model: 'm' } }, computeSteps });
  assert.equal(keyOnly.ready, true);
  assert.deepEqual(ui.tileState('agent', keyOnly), ['ok', '检测到你的 API key，可直接开始']);

  const nothing = ui.contextOf({ setup: { providers: [] }, pool: null, gw: { gateway: {} }, computeSteps, claim: true });
  assert.equal(ui.tileState('office', nothing)[0], 'go');
  assert.deepEqual(ui.routePlan('agent', nothing), ['key', 'tool']);
  assert.equal(ui.tileState('agent', { ...nothing, claim: false })[0], 'warn');

  // 审查 P1-1：装了没登录的 CodeAgent、又有默认 key 和 Claude Code——卡上说「可直接开始」，精简准备也走 key 线，不卡在登录。
  const cliAndKey = ui.contextOf({ setup: { providers: [{ id: 'codeagent', installed: true }, { id: 'claude', installed: true }] }, pool: { personal: { state: 'missing' } },
    gw: { gateway: { keySet: true, models: ['m'], model: 'm' } }, computeSteps, claim: true });
  assert.deepEqual(ui.tileState('agent', cliAndKey), ['ok', '检测到你的 API key，可直接开始']);
  assert.deepEqual(ui.routePlan('agent', cliAndKey), ['key', 'tool']);

  // 只有命名 API 源（默认源没 key）：不是三无用户，不领免费 key。
  const named = ui.contextOf({ setup: { providers: [{ id: 'claude', installed: true }] }, pool: null,
    gw: { gateway: { keySet: false }, sources: [{ id: 'src_12345678', enabled: true, keySet: true, models: ['m1'] }] }, computeSteps, claim: true });
  assert.equal(named.own, true);
  assert.deepEqual(ui.tileState('office', named), ['ok', '检测到你自己的 API 源，可直接开始']);
  assert.deepEqual(ui.routePlan('office', named), ['key', 'tool', 'office', 'ppt']);
  // 工具自有 API（Claude Code 配了自己的地址和 key）同样算。
  const toolApi = ui.contextOf({ setup: { providers: [{ id: 'claude', installed: true }] }, gw: { gateway: { keySet: false }, providers: { claude: { backend: 'api', apiKeySet: true } } }, computeSteps, claim: true });
  assert.equal(toolApi.own, true);
  assert.notEqual(ui.tileState('agent', toolApi)[0], 'go');
  // 只选了个模型（backend 显示成 api 但没有地址和 key）不算。
  assert.equal(ui.contextOf({ setup: { providers: [] }, gw: { gateway: {}, providers: { claude: { backend: 'api', model: 'x' } } }, computeSteps }).own, false);
  // 号池里有可用的非个人号：个人号没登录也能直接开始，走账号线且登录一项直接通过。
  const pooled = ui.contextOf({ setup: { providers: [{ id: 'codeagent', installed: true }] }, pool: { personal: { state: 'missing' }, usable: 2 }, gw: { gateway: {} }, computeSteps, claim: true });
  assert.equal(pooled.pool, 2);
  assert.deepEqual(ui.tileState('agent', pooled), ['ok', '检测到 CodeAgent，可直接开始']);
  assert.deepEqual(ui.routePlan('agent', pooled), ['codeagent', 'login']);
  // 只装 Codex 时，不能把启动中心将要使用的 Claude Code / DSH 也标成已就绪。
  const codexOnly = { known: true, key: true, codex: true };
  assert.equal(ui.toolReady('office', codexOnly), false);
  assert.equal(ui.toolReady('agent', codexOnly), false);
  assert.deepEqual(ui.tileState('office', codexOnly), ['ok', '检测到你的 API key，进去前自动装好运行组件']);

  // 每一种本机情况：题目卡说「可直接开始 / 登录一次」的，精简准备走的线要对得上。
  const cases = [cliAndKey, named, toolApi, pooled, notLogged, keyOnly, nothing, ready];
  for (const c of cases) {
    const [, text] = ui.tileState('agent', c);
    const line = ui.routePlan('agent', c)[0];
    if (/CodeAgent/.test(text)) assert.equal(line, 'codeagent', text);
    if (/API/.test(text) || /免费/.test(text)) assert.equal(line, 'key', text);
  }

  assert.deepEqual(ui.tileState('full', { sessions: 37 }), ['ok', '检测到你用过：本机有 37 个会话']);
  assert.equal(ui.tileState('full', { sessions: 0 })[0], 'off');
  assert.equal(ui.tileState('agent', ui.contextOf({}))[0], 'run', '还没读到本机情况时先写「正在看」');
});

test('精简准备按启动中心实际会用的组件判断，办公和已配置的自有工具保留各自的限制', () => {
  const plan = ['key', 'tool'];
  const rows = new Map(plan.map(id => [id, { status: 'ok' }]));
  for (const claude of [false, true]) for (const dsh of [false, true]) for (const codex of [false, true]) {
    const ctx = { known: true, key: true, claude, dsh, codex };
    assert.equal(ui.toolReady('office', ctx), claude);
    assert.equal(ui.toolReady('agent', ctx), claude || dsh);
    const kind = ui.launchKindAfterPrep(plan, rows, ctx);
    assert.equal(ui.toolReady('agent', ctx), kind === 'claude' ? claude : dsh);
    if (claude) assert.equal(ui.launchKindAfterPrep([...plan, 'office', 'ppt'], rows, ctx), 'claude');
  }
  const own = ui.contextOf({ setup: { providers: [{ id: 'codex', installed: true }] },
    gw: { gateway: {}, providers: { codex: { backend: 'api', apiKeySet: true } } } });
  assert.equal(ui.toolReady('agent', own), true);
  assert.equal(ui.launchKindAfterPrep(plan, rows, own), 'codex');
  const routed = ui.contextOf({ setup: { providers: [{ id: 'codex', installed: true }] },
    gw: { gateway: { keySet: true }, providers: { codex: { backend: 'proxy', upstream: 'gateway' } } } });
  assert.equal(ui.launchKindAfterPrep(plan, rows, routed), 'codex');
  const codexCtx = provider => ui.contextOf({ setup: { providers: [{ id: 'codex', installed: true }] },
    gw: { gateway: { keySet: true }, providers: { codex: provider } } });
  assert.equal(ui.toolReady('agent', codexCtx({ backend: 'proxy', upstream: 'company' })), false);
  assert.equal(ui.toolReady('agent', codexCtx({ backend: 'api', apiKeySet: true })), true);
  assert.equal(ui.toolReady('agent', codexCtx({ backend: 'api', apiKeyNeedsInput: true })), false);
  assert.equal(ui.toolReady('office', own), false);
  assert.equal(ui.contextOf({ harness: { claude: { verdict: 'ok' } } }).claude, true);
  assert.equal(ui.tileState('agent', { checkFailed: true })[0], 'warn');
});

test('精简准备的结论：全部通过才自动进入', () => {
  const m = obj => new Map(Object.entries(obj).map(([k, v]) => [k, { status: v }]));
  assert.deepEqual(ui.prepSummary(m({ key: 'ok', tool: 'run' })), { done: false, all: false, pending: 0 });
  assert.deepEqual(ui.prepSummary(m({ key: 'ok', tool: 'ok', ppt: 'off' })), { done: true, all: true, pending: 0 });
  assert.deepEqual(ui.prepSummary(m({ key: 'bad', tool: 'ok' })), { done: true, all: false, pending: 1 });
  // 审查 P2-5：「PPT 组件」只是告诉一声，不算进「第几/几项」。
  assert.deepEqual(ui.countedOf(['key', 'tool', 'office', 'ppt']), ['key', 'tool', 'office']);
  // 审查 P2-4：安装的每个阶段都有一句话，含「确认能启动」。
  for (const phase of ['checking', 'downloading', 'verifying', 'installing', 'probing', 'npm-fallback']) assert.ok(ui.toolLine({ phase }), phase);
  assert.match(ui.toolLine({ phase: 'downloading', received: 30 * 1048576, total: 60 * 1048576, etaSec: 9 }), /已下 30\/60 MB · 剩约 9 秒/);
  assert.equal(ui.toolLine({ phase: 'done' }), '');
  // 审查 P2-1：失败提示里说到的按钮要有。
  assert.equal(ui.claimFixes('needs_login')[0].act, 'w3-claim');
  assert.equal(ui.claimFixes('needs_login')[0].label, '登录 w3 并继续领取');
  assert.equal(ui.claimFixes('key_failed')[0].act, 'site');
  assert.deepEqual(ui.claimFixes('unreachable'), []);
});

test('续跑：选了干活 / 办公、精简准备没跑完就关窗，下次不出题、直接接着做精简准备（审查 P2-2）', () => {
  const answered = { answered: true, choice: 'office', layout: 'office' };
  assert.equal(onboarding.resumeRoute({ state: answered, prepMode: 'full' }), 'office');
  assert.equal(onboarding.resumeRoute({ state: answered, prepMode: 'none' }), '', '已有准备结果就不续');
  assert.equal(onboarding.resumeRoute({ state: { ...answered, choice: 'full' }, prepMode: 'full' }), '', '选全部功能的走原来的准备');
  assert.equal(onboarding.resumeRoute({ state: null, prepMode: 'full' }), '');
});

test('精简侧栏独立保存：默认开启，明确关闭才关，允许全部取消，保留暂时未加载的入口', () => {
  const prefs = raw => layoutUi.readCompactRail({ getItem(key) { return key === 'hub.compactRail.v1' ? raw : null; } });
  assert.equal(prefs(null).enabled, true);
  assert.deepEqual([...prefs('invalid').pins], ['btn-company-assistant', 'btn-company-meeting', 'btn-company-ppt']);
  assert.equal(layoutUi.readCompactRail(null).enabled, true);
  assert.equal(prefs('{"enabled":false}').enabled, false);
  assert.equal(prefs('{"enabled":"false"}').enabled, true);
  assert.equal(prefs('{"enabled":true,"pins":[]}').pins.size, 0);
  const saved = prefs('{"enabled":true,"pins":["btn-community",null,"btn-community","btn-late"]}');
  assert.equal(saved.enabled, true);
  assert.deepEqual([...saved.pins], ['btn-community', 'btn-late']);
});

test('无首页缓存也直接应用精简侧栏，首页状态失败后仍保留，不代写首页选择', async () => {
  const attrs = new Set(), styles = [], writes = [];
  const doc = {
    documentElement: { dataset: {}, toggleAttribute(k, on) { if (on) attrs.add(k); else attrs.delete(k); } },
    head: { append: n => styles.push(n.id) }, createElement: () => ({}), getElementById: () => null,
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
    defaultView: { localStorage: { getItem: k => k === 'hub.compactRail.v1' ? '{"enabled":true}' : null, setItem: k => writes.push(k) } },
  };
  let reject;
  const state = new Promise((_, fail) => { reject = fail; });
  layoutUi.mount({ document: doc, distribution: { target: 'company' }, ipcRenderer: { on() {}, invoke: () => state } });
  assert.ok(attrs.has('data-hub-compact'));
  assert.deepEqual(styles, ['onboarding-style']);
  reject(new Error('首页未就绪'));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(attrs.has('data-hub-compact'));
  // 首次读旧键 hub.compactRail.v1 会一次性落盘新键 hub.railMode.v1，但绝不代写首页选择 hub.layout.v1。
  assert.deepEqual(writes.filter(k => k !== 'hub.railMode.v1' && k !== 'hub.compactRail.v1'), []);
});

test('精简侧栏的「更多」也包含版别允许的工具入口，首页模式不影响结果', () => {
  const item = id => ({ id, classList: { contains: k => k === 'btn-shell-nav' }, style: {}, getAttribute: () => null });
  const organizer = item('btn-desktop-organizer');
  const list = { children: ['btn-home', 'btn-company-meeting', 'btn-hub-more'].map(item) };
  const doc = { querySelector: () => list, getElementById: id => id === organizer.id ? organizer : null };
  for (const layout of layoutUi.LAYOUTS) {
    const ids = () => layoutUi.hiddenEntries(doc, layout, { compact: true }).map(e => e.id);
    organizer.hidden = false;
    assert.deepEqual(ids(), ['btn-company-meeting', 'btn-desktop-organizer']);
    organizer.hidden = true;
    assert.deepEqual(ids(), ['btn-company-meeting']);
  }
  assert.deepEqual(layoutUi.hiddenEntries(doc, 'full'), []);
});

test('精简侧栏统一走设置单选切换，不向旧菜单塞开关，原个人按钮留在底部，首页切换与关闭精简不丢固定项', async () => {
  const saved = new Map([['hub.compactRail.v1', '{"enabled":true,"pins":["btn-community"]}']]);
  const attrs = new Set(), added = [], requests = [];
  const menu = { style: {}, querySelector: () => null, insertBefore: n => added.push(n) };
  const doc = {
    documentElement: { dataset: {}, toggleAttribute(k, on) { if (on) attrs.add(k); else attrs.delete(k); } },
    defaultView: { localStorage: { getItem: key => saved.get(key) ?? null, setItem: (key, v) => saved.set(key, v) } },
    getElementById: id => id === 'options-menu' ? menu : id === 'onboarding-style' ? {} : added.find(n => n.id === id),
    createElement: () => ({ setAttribute(k, v) { this[k] = v; }, addEventListener(k, fn) { this[k] = fn; } }),
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, dispatchEvent() {},
  };
  const ipcRenderer = { on() {}, async invoke(name, arg) { if (name === 'onboarding:state') return null; requests.push(arg.layout); return { ok: true, ...arg }; } };
  const api = layoutUi.mount({ document: doc, distribution: { target: 'company' }, ipcRenderer, notice() {} });
  assert.deepEqual(added, []);
  assert.equal(doc.defaultView.__hubRailMode.mode, 'compact');
  assert.equal(await doc.defaultView.__hubHomeLayout.switchTo('agent'), true);
  assert.equal(api.layout, 'agent');
  assert.deepEqual(requests, ['agent']);
  assert.ok(attrs.has('data-hub-compact'));
  doc.defaultView.__hubRailMode.setMode('full');
  assert.ok(!attrs.has('data-hub-compact'));
  assert.equal(doc.defaultView.__hubHomeLayout.layout, 'agent');
  assert.deepEqual(JSON.parse(saved.get('hub.compactRail.v1')), { enabled: false, pins: ['btn-community'] });
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'onboarding.css'), 'utf8');
  assert.doesNotMatch(css, /data-hub-compact[^{]*#btn-profile[^{]*\{[^}]*display:\s*none/);
});

test('精简「更多」中的定时任务复用菜单动作，不生成固定项，执行前再次确认可用', () => {
  const node = () => ({
    children: [], classList: { add() {}, contains: () => false }, dataset: {}, style: {},
    append(...kids) { this.children.push(...kids); }, remove() { this.children = []; },
    setAttribute(k, v) { this[k] = v; }, getAttribute(k) { return this[k]; },
    addEventListener(k, fn) { this[k] = fn; }, getBoundingClientRect: () => ({ top: 1, right: 1 }),
    querySelector(s) { return s === '.hub-more-n' ? { textContent: '' } : null; },
  });
  const list = node(), body = node(), scheduled = node();
  let opened = 0;
  Object.assign(scheduled, { textContent: '定时发送任务', click() { opened++; } });
  const doc = {
    body, documentElement: { dataset: {}, toggleAttribute() {} },
    defaultView: { Event: class {}, localStorage: { getItem: k => k === 'hub.compactRail.v1' ? '{"enabled":true}' : null } },
    getElementById: id => ({ 'onboarding-style': {}, 'options-scheduled-prompts': scheduled, 'btn-hub-more': list.children[0] })[id],
    createElement: node, querySelector: s => s === '#scene-rail .rail-navigation' ? list : null,
    querySelectorAll: () => [], addEventListener() {}, dispatchEvent() {},
  };
  layoutUi.mount({ document: doc, distribution: { target: 'company' }, ipcRenderer: { on() {}, invoke: async () => null } });
  const open = () => {
    list.children[0].click({ stopPropagation() {} });
    const grid = body.children.at(-1).children.find(n => n.className === 'hub-rail-grid');
    const row = grid.children[0];
    assert.equal(row.children.length, 1, '只有动作，不可固定');
    const button = row.children[0];
    assert.equal(button.children[0].textContent, scheduled.textContent);
    return button;
  };
  open().click();
  assert.equal(opened, 1);
  const entry = open();
  scheduled.disabled = true;
  entry.click();
  assert.equal(opened, 1, '弹层打开后入口被禁用就不能执行');
});

test('更多只解除布局折叠，不绕过可选功能、版本裁剪和入口自己的禁用状态', () => {
  const attrs = new Set();
  const doc = {
    documentElement: { hasAttribute: k => attrs.has(k), setAttribute: k => attrs.add(k), removeAttribute: k => attrs.delete(k) },
    defaultView: { getComputedStyle: el => ({ display: attrs.has('data-hub-probe') && !el.off ? 'flex' : 'none' }) },
  };
  const item = { style: {}, getAttribute: () => null };
  const entries = [null, item, { ...item, off: true }, { ...item, hidden: true }, { ...item, disabled: true },
    { ...item, isConnected: false }, { ...item, getAttribute: k => k === 'aria-hidden' ? 'true' : null }, { ...item, style: { display: 'none' } }];
  assert.deepEqual(layoutUi.availableEntries(doc, entries), [item]);
  assert.equal(attrs.size, 0);
  attrs.add('data-hub-probe');
  assert.deepEqual(layoutUi.availableEntries(doc, entries), [item]);
  assert.ok(attrs.has('data-hub-probe'), '外部测量的标记要原样保留');
});

test('左栏白名单：样式表与 RAIL_ALLOW 是同一份名单', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'onboarding.css'), 'utf8');
  for (const layout of ['agent', 'office']) {
    const m = css.match(new RegExp(`:root\\[data-hub-layout="${layout}"\\]:not\\(\\[data-hub-probe\\]\\) #scene-rail \\.rail-navigation > :not\\(([^)]*)\\)`));
    assert.ok(m, layout + ' 的白名单规则');
    const ids = m[1].split(',').map(s => s.trim().replace(/^#/, '')).filter(id => id !== 'btn-hub-more').sort();
    assert.deepEqual(ids, [...layoutUi.RAIL_ALLOW[layout]].sort(), layout);
  }
  for (const id of layoutUi.UTILITY_HIDE) assert.ok(css.includes(`:root[data-hub-layout="agent"]:not([data-hub-probe]) #${id}`), id);
});

test('主页「先连上 AI」：三无用户才多一个「w3 一键免费领取」，不传 claim 时与原来一样', () => {
  const hint = require('../renderer/home-connect-hint');
  const h = { mode: 'api-key', text: 'x', detail: 'd', found: [] };
  const plain = hint.hintHtml(h, { collapsed: true });
  assert.ok(!plain.includes('data-home-connect="claim"'));
  assert.ok(plain.includes('data-home-connect="expand"'));
  const withClaim = hint.hintHtml(h, { collapsed: true, claim: { available: true } });
  assert.ok(withClaim.includes('data-home-connect="claim"'));
  assert.ok(withClaim.includes('w3 一键免费领取'));
  const busy = hint.hintHtml(h, { collapsed: true, claim: { available: true, busy: true, line: '正在登录（已用 3 秒）' } });
  assert.ok(/data-home-connect="claim" disabled/.test(busy) && busy.includes('已用 3 秒'));
  assert.ok(hint.hintHtml(h, { collapsed: true, claim: { available: true, error: '没领到' } }).includes('重试'));
  // 不是三无（mode=fix）时不出领取按钮
  assert.ok(!hint.hintHtml({ ...h, mode: 'fix' }, { collapsed: true, claim: { available: true } }).includes('claim'));
  // 审查 P1-2：领到 key 后 mode 变成 fix，正在装组件、装失败都还画这一张，进度和「重试」不丢；只差组件时第二个按钮去账号页。
  const installing = hint.hintHtml({ ...h, mode: 'fix' }, { collapsed: true, claim: { available: true, busy: true, stage: 'tool', keyDone: true, line: '正在下载 Claude Code：已下 30/60 MB（已用 12 秒）' } });
  assert.ok(installing.includes('30/60 MB') && installing.includes('安装中…') && installing.includes('data-home-connect="setup" disabled'));
  const toolFailed = hint.hintHtml({ ...h, mode: 'fix' }, { collapsed: true, claim: { available: true, error: '运行组件没装上', code: 'tool_failed', keyDone: true } });
  assert.ok(toolFailed.includes('重试') && toolFailed.includes('运行组件没装上') && toolFailed.includes('data-home-connect="setup"'));
  // 审查 P2-1：按原因给「打开 w3 登录窗口」「打开网站」。
  assert.ok(hint.hintHtml(h, { collapsed: true, claim: { available: true, error: 'x', code: 'needs_login' } }).includes('data-home-connect="w3-login"'));
  assert.ok(hint.hintHtml(h, { collapsed: true, claim: { available: true, error: 'x', code: 'key_failed' } }).includes('data-home-connect="site"'));
  // 审查 P1-1：只配了命名 API 源、装了 Claude Code，主页不再说「还没连上 AI」。
  const view = hint.connectView({ providers: [{ id: 'claude', installed: true }], gateway: { keySet: false }, isCompany: true, computeSteps,
    own: onboarding.ownSources({ gw: { sources: [{ id: 'src_12345678', enabled: true, keySet: true }] } }) });
  assert.equal(view.ready, true);
  const noTool = hint.connectView({ providers: [], gateway: { keySet: false }, isCompany: true, computeSteps, own: onboarding.ownSources({ gw: { sources: [{ id: 'src_1', enabled: true, keySet: true }] } }) });
  assert.equal(noTool.hint.mode, 'fix', '有自己的 API 但没工具：提示装 Claude Code，不出粘贴 key / 免费领取');
  assert.equal(onboarding.ownSources({ gw: { sources: [{ id: 'default', enabled: true, keySet: true }, { id: 'src_2', enabled: false, keySet: true }] } }).any, false, '默认源和停用的源不算');
});

test('主进程接口（真实 registerFirstRunIpc）：出题 → 记答案 → 不再出题 → 切样式 → 精简准备写首启结果', async () => {
  const dir = tmp();
  const prevForce = process.env.AI_HUB_ONBOARDING;
  const prevPrep = process.env.AI_HUB_FIRST_RUN_PREP;
  // 隔离实例里出题和首启准备分别受控，续跑办公准备需要同时启用两项。
  process.env.AI_HUB_ONBOARDING = '1';
  process.env.AI_HUB_FIRST_RUN_PREP = '1';
  const handlers = new Map();
  const sent = [];
  const ipcMain = { handle: (channel, fn) => handlers.set(channel, fn), on() {} };
  try {
    require('../main/ipc/first-run-handlers').registerFirstRunIpc(ipcMain, {
      dataDir: () => dir, isCompany: () => true, send: (channel, payload) => sent.push([channel, payload]),
      envCheck: async () => ({ ok: true, items: [] }), toolDiscovery: () => null, proxyService: { isEnabled: () => false }, lanPool: () => null,
      systemProxy: async () => 'DIRECT', fetchImpl: null,
    });
    const call = (channel, request) => handlers.get(channel)({}, request);
    let state = await call('onboarding:state', { sessionsCount: 4 });
    assert.equal(state.show, true);
    assert.equal(state.layout, 'full');
    assert.equal(state.sessions, 4);
    const answered = await call('onboarding:answer', { choice: 'office' });
    assert.equal(answered.ok, true);
    assert.equal(answered.layout, 'office');
    assert.ok(fs.existsSync(path.join(dir, onboarding.FILE)));
    assert.deepEqual(sent.at(-1), ['onboarding:changed', { layout: 'office' }]);
    state = await call('onboarding:state', {});
    assert.equal(state.show, false);
    assert.equal(state.layout, 'office');
    assert.equal(state.answered, true);
    assert.equal((await call('onboarding:answer', { choice: 'bogus' })).ok, false);
    assert.equal((await call('onboarding:layout', { layout: 'full' })).layout, 'full');
    assert.equal(onboarding.readState(dir).choice, 'office');
    assert.equal((await call('onboarding:beta')).changed, true);
    assert.equal((await call('onboarding:beta')).changed, false);
    // 续跑：选了办公、还没有首启准备结果 → 不出题，但告诉界面接着做办公的精简准备（审查 P2-2）。
    assert.equal((await call('onboarding:state', {})).resume, 'office');
    const prepDone = await call('onboarding:prep-done', { route: 'office', rows: [{ id: 'key', status: 'ok', detail: '已领到' }, { id: 'BAD ID', status: 'ok' }, { id: 'tool', status: 'warn' }, { id: 'office', status: 'weird' }] });
    assert.equal(prepDone.ok, true);
    const prepFile = JSON.parse(fs.readFileSync(path.join(dir, 'first-run-prep.json'), 'utf8'));
    assert.equal(prepFile.route, 'office');
    // 审查 P1-4：精简准备的行另存，标准 rows / problems 留空——没准备好的一项不会变成「N 项准备未完成」，也没有空白的「查看准备结果」。
    assert.deepEqual(prepFile.rows, {});
    assert.deepEqual(prepFile.problems, []);
    assert.deepEqual(Object.keys(prepFile.onboarding.steps).sort(), ['key', 'office', 'tool']);
    assert.equal(prepFile.onboarding.steps.office.status, 'off');
    assert.equal(require('../core/first-run-prep').pendingCount(prepFile), 0);
    assert.equal((await call('onboarding:state', {})).resume, '', '有了准备结果就不再续跑');
    assert.equal((await call('onboarding:prep-done', { route: 'agent', rows: [] })).kept, true, '已有准备结果不覆盖');
  } finally {
    if (prevForce == null) delete process.env.AI_HUB_ONBOARDING; else process.env.AI_HUB_ONBOARDING = prevForce;
    if (prevPrep == null) delete process.env.AI_HUB_FIRST_RUN_PREP; else process.env.AI_HUB_FIRST_RUN_PREP = prevPrep;
  }
});

test('新手兜底链界面（v2 §5）：第几步文案、浏览器那步满 20 秒才给「改用小窗」、取消；失败后的按钮', () => {
  const ui = require('../renderer/onboarding');
  const run = (step, index, nextStep, startedAgo) => ({ state: 'logging-in', chain: { active: true, steps: ['browser', 'edge'], step, index, nextStep, stepStartedAt: 100000 - startedAgo } });
  assert.equal(ui.chainLine(run('browser', 0, 'edge', 0)), '第 1/2 步 · 请在日常浏览器里完成 w3 登录，登好会自动回来');
  assert.equal(ui.chainLine(run('edge', 1, null, 0)), '第 2/2 步 · 请在弹出的 w3 登录小窗里登录');
  assert.equal(ui.chainLine({ state: 'ok', chain: { active: false } }), '已登录 w3，正在领取免费模型…');
  assert.equal(ui.chainLine(null), '正在准备 w3 登录…');
  assert.equal(ui.chainLine({ chain: { active: true, steps: ['edge'], step: 'edge', index: 0 } }), '请在弹出的 w3 登录小窗里登录', '只有一步不写步号');
  assert.deepEqual(ui.chainFixes(run('browser', 0, 'edge', 19000), 100000).map(f => f.act), ['w3-cancel']);
  assert.deepEqual(ui.chainFixes(run('browser', 0, 'edge', 20000), 100000).map(f => f.act), ['w3-advance', 'w3-cancel']);
  assert.deepEqual(ui.chainFixes(run('edge', 1, null, 60000), 100000).map(f => f.act), ['w3-cancel'], '最后一步没有「改用小窗」');
  assert.deepEqual(ui.chainFixes({ chain: { active: false } }, 100000), []);
  // 失败后：取消过的给「换一种方式」（带下一步）；兼容层停驻给一键修复（整机级的不给）；都失败给一键反馈。
  const cancelled = ui.claimFixes('needs_login', { reason: 'browser-cancelled', chain: { active: false, nextStep: 'edge' } });
  assert.deepEqual(cancelled.map(f => [f.act, f.step || '', !!f.alt]), [['w3-claim-next', 'edge', false], ['w3-claim', '', true], ['w3-manual', '', true]]);
  assert.deepEqual(ui.claimFixes('needs_login', { reason: 'edge-compat', compatWhere: 'hkcu', chain: { active: false, nextStep: null } }).map(f => f.act), ['w3-fix-compat', 'w3-claim', 'w3-manual']);
  assert.deepEqual(ui.claimFixes('needs_login', { reason: 'edge-compat', compatWhere: 'hklm', chain: { active: false } }).map(f => f.act), ['w3-claim', 'w3-manual']);
  assert.deepEqual(ui.claimFixes('needs_login', { reason: 'chain-exhausted', chain: { active: false, nextStep: null } }).map(f => f.act), ['w3-claim', 'w3-manual', 'site', 'w3-feedback']);
  assert.deepEqual(ui.claimFixes('w3_paused').map(f => f.act), ['w3-claim', 'w3-manual']);
});

test('首页「先连上 AI」卡片：没登录给「登录 w3 并继续领取」；登录进行中给「改用小窗」「取消登录」', () => {
  const hint = require('../renderer/home-connect-hint');
  const h = { mode: 'api-key' };
  const failed = hint.hintHtml(h, { collapsed: true, claim: { available: true, error: 'x', code: 'needs_login' } });
  assert.ok(failed.includes('data-home-connect="w3-login">登录 w3 并继续领取<'));
  const busy = hint.hintHtml(h, { collapsed: true, claim: { available: true, busy: true, line: '第 1/2 步', chainAdvance: true, chainCancel: true } });
  assert.ok(busy.includes('data-home-connect="w3-advance"') && busy.includes('data-home-connect="w3-cancel"'));
  const plain = hint.hintHtml(h, { collapsed: true, claim: { available: true, busy: true, line: '正在领取' } });
  assert.ok(!plain.includes('w3-advance') && !plain.includes('w3-cancel'));
});

test('复审返工：写资料阶段文案与不给切步；⑤ 给打开网站；首页卡片按原因给按钮、取消与切步点下即禁用', () => {
  const ui = require('../renderer/onboarding');
  const imp = { state: 'logging-in', reason: 'browser-importing', chain: { active: true, steps: ['browser', 'edge'], step: 'browser', index: 0, nextStep: 'edge', stepStartedAt: 0 } };
  assert.equal(ui.chainLine(imp), '第 1/2 步 · 浏览器已登录，正在确认…');
  assert.deepEqual(ui.chainFixes(imp, 60000).map(f => f.act), ['w3-cancel'], '写资料时不给「改用小窗」');
  assert.deepEqual(ui.claimFixes('needs_login', { reason: 'chain-exhausted', chain: { active: false, nextStep: null } }).map(f => f.act), ['w3-claim', 'w3-manual', 'site', 'w3-feedback']);
  const hint = require('../renderer/home-connect-hint');
  const h = { mode: 'api-key' };
  const next = hint.hintHtml(h, { collapsed: true, claim: { available: true, error: 'x', code: 'needs_login', w3: { reason: 'browser-cancelled', chain: { active: false, nextStep: 'edge' } } } });
  assert.ok(next.includes('data-home-connect="w3-next" data-step="edge"') && next.includes('换一种方式登录'));
  const compat = hint.hintHtml(h, { collapsed: true, claim: { available: true, error: 'x', code: 'needs_login', w3: { reason: 'edge-compat', compatWhere: 'hkcu', chain: { active: false } } } });
  assert.ok(compat.includes('data-home-connect="w3-fix-compat"'));
  const ex = hint.hintHtml(h, { collapsed: true, claim: { available: true, error: 'x', code: 'needs_login', w3: { reason: 'chain-exhausted', chain: { active: false } } } });
  assert.ok(ex.includes('data-home-connect="w3-feedback"') && ex.includes('data-home-connect="site"'));
  const busy = hint.hintHtml(h, { collapsed: true, claim: { available: true, busy: true, line: 'x', chainAdvance: true, chainCancel: true, cancelling: true, advancing: true } });
  assert.ok(/data-home-connect="w3-cancel" disabled>正在取消…/.test(busy) && /data-home-connect="w3-advance" disabled>正在切换…/.test(busy));
});

test('复审 P1-4/P1-5：接上进行中的登录先读一次状态；首启反馈预填的页面被反馈弹窗采用', () => {
  const ui0 = require('../renderer/onboarding');
  const ob = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'onboarding.js'), 'utf8');
  const home = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'home-connect-hint.js'), 'utf8');
  for (const src of [ob, home]) assert.match(src, /ipcRenderer\.invoke\('w3-login:status'\)\)\.then\(s => \{ if \(!last && s && s\.chain\)/);
  const fb = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'hub-feedback.js'), 'utf8');
  assert.match(fb, /if \(prefill && typeof prefill\.view === 'string' && prefill\.view\.trim\(\)\) ctx = \{ \.\.\.ctx, view: prefill\.view\.trim\(\), kind: '' \};/);
  const run1 = { chain: { active: true, steps: ['browser'], step: 'browser', index: 0, nextStep: null, stepStartedAt: 0 } };
  assert.deepEqual(ui0.chainFixes(run1, 60000).map(f => f.act), ['w3-cancel'], '只有一步时不给「改用小窗」');
  assert.deepEqual(ui0.chainFixes({ chain: { ...run1.chain, nextStep: 'edge' } }, 60000).map(f => f.act), ['w3-cancel'], '即使带了 nextStep，也只在还有下一步可跑时给');
});

test('新手链 3 分钟上限界面：倒计时「最多再等 N 秒」、浏览器步软提示给「继续等」；到点后给换一种方式 / 打开网站 / 一键反馈', () => {
  const ui = require('../renderer/onboarding');
  const s = { state: 'logging-in', reason: 'browser-still-waiting', chain: { active: true, steps: ['browser', 'edge'], step: 'browser', index: 0, nextStep: 'edge', stepStartedAt: 1, deadlineAt: 100000 + 95400, extendsLeft: 1 } };
  assert.equal(ui.chainLine(s, 100000), '第 1/2 步 · 还在等你在浏览器里登录，登好会自动回来 · 最多再等 96 秒');
  assert.deepEqual(ui.chainFixes(s, 100000).map(f => f.act), ['w3-extend', 'w3-advance', 'w3-cancel']);
  assert.equal(ui.chainFixes(s, 100000)[0].label, '继续等');
  assert.equal(ui.chainLine({ ...s, chain: { ...s.chain, deadlineAt: 0 } }, 100000), '第 1/2 步 · 还在等你在浏览器里登录，登好会自动回来', '没期限不写倒计时');
  const timeout = ui.claimFixes('needs_login', { reason: 'newbie-timeout', chain: { active: false, nextStep: 'edge' } });
  assert.deepEqual(timeout.map(f => f.act), ['w3-claim-next', 'w3-claim', 'w3-manual', 'site', 'w3-feedback']);
  const hint = require('../renderer/home-connect-hint');
  const busy = hint.hintHtml({ mode: 'api-key' }, { collapsed: true, claim: { available: true, busy: true, line: 'x', chainExtend: true, chainCancel: true } });
  assert.ok(busy.includes('data-home-connect="w3-extend">继续等<'));
});

test('精简准备结束：走免费模型（key 线）且模型就绪 → 启动中心默认 Claude Code；账号线或模型没好不干预（绿区 5.6.292 冒烟：默认成 CodeAgent，首问超时）', () => {
  const ob = require('../renderer/onboarding');
  const rows = o => new Map(Object.entries(o).map(([id, status]) => [id, { id, status }]));
  assert.equal(ob.launchKindAfterPrep(['key', 'tool'], rows({ key: 'ok', tool: 'ok' }), { claude: true }), 'claude');
  assert.equal(ob.launchKindAfterPrep(['key', 'tool', 'office', 'ppt'], rows({ key: 'ok', tool: 'ok' }), { claude: true }), 'claude');
  assert.equal(ob.launchKindAfterPrep(['key', 'tool'], rows({ key: 'bad', tool: 'ok' }), { claude: true }), '');
  // 2026-12-10：两个都没装好时默认免费线推荐外壳（启动中心就地一键安装），不再留空让启动中心落到 CodeAgent。
  const PREF = { dsh: 'deepseek-acp', claude: 'claude' }[require('../renderer/launch-free-shell-hint').preferredOrder()[0]];
  assert.equal(ob.launchKindAfterPrep(['key', 'tool'], rows({ key: 'ok', tool: 'bad' })), PREF);
  assert.equal(ob.launchKindAfterPrep(['codeagent', 'login'], rows({ codeagent: 'ok', login: 'ok' })), '');
  assert.equal(ob.LAST_KIND_KEY, require('../renderer/codeagent-preference').LAST_KIND_KEY);
});

test('审查 P1-1/P1-2：只在 Claude Code 真装好时默认它；记默认类型前先做权限迁移，全新用户仍是 fresh、不被补成完全放行', () => {
  const ob = require('../renderer/onboarding');
  const rows = o => new Map(Object.entries(o).map(([id, status]) => [id, { id, status }]));
  const plan = ['key', 'tool'];
  // 不默认一个没装好的 Claude Code：这三种都按「两个都没装好」落到免费线推荐外壳（启动中心就地一键安装），也不落到 CodeAgent。
  const PREF = { dsh: 'deepseek-acp', claude: 'claude' }[require('../renderer/launch-free-shell-hint').preferredOrder()[0]];
  assert.equal(ob.launchKindAfterPrep(plan, rows({ key: 'ok', tool: 'off' }), { claude: false }), PREF, '装失败后点了先跳过');
  assert.equal(ob.launchKindAfterPrep(plan, rows({ key: 'ok', tool: 'run' }), { claude: false }), PREF, '没下完就关窗');
  assert.equal(ob.launchKindAfterPrep(plan, rows({ key: 'ok', tool: 'ok' }), { claude: false, codex: true }), PREF, '只装了 Codex');
  assert.equal(ob.launchKindAfterPrep(plan, rows({ key: 'ok', tool: 'ok' }), { claude: true }), 'claude');
  // 审查 W1W3 P1-3：推荐 Claude Code 时，Claude 没真装好而 DSH 在，必须落 DSH（守住 st('tool') === 'ok' && ctx.claude）
  assert.equal(ob.launchKindAfterPrep(plan, rows({ key: 'ok', tool: 'off' }), { claude: true, dsh: true }), 'deepseek-acp', '组件没装好但检测到 claude');
  assert.equal(ob.launchKindAfterPrep(plan, rows({ key: 'ok', tool: 'ok' }), { claude: false, codex: true, dsh: true }), 'deepseek-acp', '只装了 Codex 和 DSH');
  const store = new Map();
  const ls = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  ob.rememberLaunchKind(ls, 'claude');
  assert.equal(ls.getItem(ob.LAST_KIND_KEY), 'claude');
  const perm = require('../renderer/launch-last-permission');
  assert.equal(perm.migrate(ls), 'fresh');
  assert.equal(ls.getItem('hub.launch.permissionBypassAck.v1'), null);
  // 已经选过类型的不覆盖
  ob.rememberLaunchKind(ls, 'codex');
  assert.equal(ls.getItem(ob.LAST_KIND_KEY), 'claude');
});

test('免费线默认外壳（2026-12-10 定 CodeAgent 不用于免费模型；2026-12-11 起按 FREE_LINE_PREFERRED，DSH 补齐前先推荐 Claude Code）：两个都装 → 推荐的；只装一个 → 那一个；都不默认 CodeAgent', () => {
  const ob = require('../renderer/onboarding');
  const rows = o => new Map(Object.entries(o).map(([id, status]) => [id, { id, status }]));
  const plan = ['key', 'tool'];
  const PREF = { dsh: 'deepseek-acp', claude: 'claude' }[require('../renderer/launch-free-shell-hint').preferredOrder()[0]];
  assert.equal(ob.launchKindAfterPrep(plan, rows({ key: 'ok', tool: 'ok' }), { claude: true, dsh: true }), PREF, '两个都装：推荐的优先');
  assert.equal(ob.launchKindAfterPrep(plan, rows({ key: 'ok', tool: 'off' }), { claude: false, dsh: true }), 'deepseek-acp', 'Claude 没装好但 DSH 在');
  assert.equal(ob.launchKindAfterPrep(plan, rows({ key: 'ok', tool: 'ok' }), { claude: true, dsh: false }), 'claude');
  assert.notEqual(ob.launchKindAfterPrep(plan, rows({ key: 'ok', tool: 'ok' }), { claude: true, dsh: true, cli: true }), 'codeagent');
  assert.equal(ob.contextOf({ setup: { providers: [] }, tools: { installed: { dsh: { version: '0.2.1' } } } }).dsh, true, 'DSH 按组件安装记录判断');
  assert.equal(ob.contextOf({ setup: { providers: [] } }).dsh, false);
});

test('审查 P1-1：本机全局装的 DSH（定位中心结论能用 / 暂时不可用）也算装了，精简准备默认 DSH', () => {
  const ob = require('../renderer/onboarding');
  assert.equal(ob.contextOf({ setup: { providers: [] }, harness: { dsh: { verdict: 'ok' } } }).dsh, true);
  assert.equal(ob.contextOf({ setup: { providers: [] }, harness: { dsh: { verdict: 'unavailable' } } }).dsh, true);
  assert.equal(ob.contextOf({ setup: { providers: [] }, harness: { dsh: { verdict: 'missing' } } }).dsh, false);
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'renderer', 'onboarding.js'), 'utf8');
  assert.match(src, /ipcRenderer\.invoke\('harness:peek-all'\)/, '精简准备检测时读定位中心缓存');
});
