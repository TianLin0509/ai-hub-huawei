'use strict';
// 会话栏快捷启动（2026-12-22）：排序、固定、路径省略，以及「点图标 = 用这个 Agent 上次的配置」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path');
const rank = require('../renderer/quick-launch-rank');
const { pathCandidates } = require('../renderer/toolbar-overflow');
const DAY = 86400000, T0 = new Date(2026, 11, 22, 9).getTime();
const mem = () => { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) }; };
const use = (s, kind, n, at = T0) => { for (let i = 0; i < n; i += 1) rank.record(s, kind, at + i); };

test('没用过：默认 CodeAgent、DSH、Claude Code；存的内容坏了也一样', () => {
  assert.deepEqual(rank.slotsAtStartup(mem(), { now: T0 }), ['codeagent', 'deepseek', 'claude']);
  const s = mem(); s.setItem(rank.STORAGE_KEY, '{坏的');
  assert.deepEqual(rank.slotsAtStartup(s, { now: T0 }), ['codeagent', 'deepseek', 'claude']);
});

test('当天不换位；第二天按次数换，留下的 Agent 位置不动', () => {
  const s = mem(); rank.slotsAtStartup(s, { now: T0 });
  use(s, 'codex', 6); use(s, 'claude', 3); use(s, 'codeagent', 1);
  assert.deepEqual(rank.slotsAtStartup(s, { now: T0 + 3600000 }), ['codeagent', 'deepseek', 'claude']);
  assert.deepEqual(rank.slotsAtStartup(s, { now: T0 + DAY }), ['codeagent', 'codex', 'claude']);
});

test('只算最近 14 天；deepseek-acp、-resume 归到同一家；PowerShell 不计', () => {
  const s = mem(); rank.slotsAtStartup(s, { now: T0 });
  use(s, 'codex', 9, T0 - 20 * DAY); use(s, 'powershell', 9); use(s, 'deepseek-acp', 2); use(s, 'claude-resume', 1);
  assert.deepEqual(rank.read(s).log.map(x => x[0]), ['deepseek', 'deepseek', 'claude']);
  assert.deepEqual(rank.slotsAtStartup(s, { now: T0 + DAY }), ['codeagent', 'deepseek', 'claude']);
});

test('固定的位置不参与自动调整；换成已在别处的就对调；可以恢复自动', () => {
  const s = mem(); rank.slotsAtStartup(s, { now: T0 });
  assert.deepEqual(rank.pin(s, 1, 'kimi'), ['codeagent', 'kimi', 'claude']);
  use(s, 'codex', 9); use(s, 'claude', 8);
  assert.deepEqual(rank.slotsAtStartup(s, { now: T0 + DAY }), ['codex', 'kimi', 'claude']);
  assert.deepEqual(rank.pin(s, 0, 'claude'), ['claude', 'kimi', 'codex']);
  assert.equal(new Set(rank.read(s).order).size, 3, '同一个 Agent 不占两个位置');
  assert.deepEqual(rank.resetAuto(s, { now: T0 + DAY }).slice().sort(), ['claude', 'codeagent', 'codex']);
  assert.deepEqual(rank.pins(s), [null, null, null]);
});

test('这一版不能用的 Agent 不占位，固定过的也让出来', () => {
  const s = mem(); rank.slotsAtStartup(s, { now: T0 }); rank.pin(s, 0, 'gemini');
  const got = rank.slotsAtStartup(s, { now: T0, allowed: k => k !== 'gemini' });
  assert.ok(!got.includes('gemini')); assert.equal(got.filter(Boolean).length, 3);
});

test('长路径省中段：先给全的，盘符和最后一级留到最后', () => {
  const list = pathCandidates('D:\\work\\radio\\2026Q4\\eval\\pairing');
  assert.equal(list[0], 'D:\\work\\radio\\2026Q4\\eval\\pairing');
  assert.ok(list.slice(1, -1).every(x => x.startsWith('D:\\') && x.includes('…') && x.endsWith('\\pairing')));
  assert.equal(list.at(-1), '…\\pairing');
  assert.ok(list.every((x, i) => !i || x.length <= list[i - 1].length), '越往后越短');
  assert.deepEqual(pathCandidates('/home/me/x').at(-1), '…/x');
});

test('点图标用这个 Agent 自己的上次配置；Ctrl+Shift+N 仍是不分 Agent 的上一次；启动窗口里不再放快速条', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/launch-f1.js'), 'utf8').replace(/\r\n/g, '\n');
  const body = src.slice(src.indexOf('  function recordFor(kind)'), src.indexOf('\n  }\n', src.indexOf('  function recordFor(kind)')) + 4);
  const rows = [{ kind: 'codex', model: 'c1' }, { kind: 'deepseek-acp', model: 'd1' }, { kind: 'codex', model: 'c0' }];
  const recordFor = new Function('history', 'storage', 'sameKind', 'defaultRecord', `${body}\nreturn recordFor;`)(
    { last: () => rows[0], list: () => rows }, null, (a, b) => rank.normalizeKind(a) === rank.normalizeKind(b), kind => ({ kind, model: '默认' }));
  assert.equal(recordFor('').model, 'c1');
  assert.equal(recordFor('deepseek').model, 'd1');
  assert.deepEqual(recordFor('claude'), { kind: 'claude', model: '默认', neverUsed: true }, '没用过的要标出来，提示里不说「上次使用的」');
  rows.splice(1, 1); assert.equal(recordFor('deepseek').kind, 'deepseek-acp', '没用过 DSH 也要用建会话认的名字');
  assert.doesNotMatch(src, /lc-f1-quick/);
});

test('默认三个图标在公司版里都允许：图标用的名字和发行版清单里登记的名字对得上', () => {
  const { editionAllows, slotsAtStartup } = require('../renderer/quick-launch-rank'), { target, kindAllowed } = require('../core/distribution');
  assert.equal(target, 'company'); assert.equal(kindAllowed('deepseek'), false, '清单里登记的是 deepseek-acp');
  const m = new Map(), storage = { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) };
  assert.deepEqual(slotsAtStartup(storage, { allowed: editionAllows }), ['codeagent', 'deepseek', 'claude']);
  assert.equal(editionAllows('no-such-agent'), false);
  assert.match(require('node:fs').readFileSync(require('node:path').join(__dirname, '../renderer/renderer.js'), 'utf8'), /installSidebarQuickLaunch\([\s\S]{0,400}editionAllows\(kind\)/);
});

// —— 审查意见（2026-12-22）：直接跑 launch-f1.js 里的 quickStart / installKind，外围用替身 ——
function f1Rig({ apply = async () => ({ ok: true, notes: [] }), prepMs = 30000 } = {}) {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/launch-f1.js'), 'utf8').replace(/\r\n/g, '\n');
  const from = src.indexOf('  let installWait = null;'), to = src.indexOf('  // 建成后：记入最近配置', from);
  assert.ok(from > 0 && to > from);
  const code = src.slice(from, to).replace('PREP_LIMIT_MS = 30000', `PREP_LIMIT_MS = ${prepMs}`);
  const env = { created: [], toasts: [], notices: [], state: { createdCount: 0, panelGen: 0 }, menu: Object.assign(new EventTarget(), { style: { display: 'none' } }), layer: false, installed: false, kind: 'codeagent', applied: null };
  const center = { open() { env.menu.style.display = 'flex'; env.state.panelGen += 1; }, selectIntent() {} };
  const wc = () => ({ isSettling: () => false, launchSnapshot: () => ({ kind: env.kind }) });
  const names = { menu: env.menu, launchCenter: center, startInstall() { /* 真实界面：没装时点卡片只弹安装窗，选中项不变 */ }, state: env.state, api: { kindState: () => (env.installed ? 'ok' : 'missing') }, blockingLayerOpen: () => env.layer,
    busy: () => false, lockHeld: () => false, normalizeKind: rank.normalizeKind, history: { last: () => null, list: () => [] }, storage: null, defaultRecord: () => null, toast: m => env.toasts.push(m), wc, $: () => null, runField: null,
    applyRecord: async (r, o) => { env.applied = o; env.kind = r.kind; return apply(r, o); }, showView() {}, setNotice: m => env.notices.push(m), schedulePaint() {},
    launch: async () => { env.created.push(env.kind); env.state.createdCount += 1; env.menu.style.display = 'none'; } };
  names.document = { documentElement: { dataset: {} } };
  return Object.assign(env, new Function(...Object.keys(names), `${code}\nreturn { quickStart, installKind };`)(...Object.values(names)));
}

test('2 秒内连点同一个只算一次；马上点另一个 Agent 照样开', async () => {
  const f = f1Rig();
  await f.quickStart('claude'); await f.quickStart('claude'); await f.quickStart('codeagent');
  assert.deepEqual(f.created, ['claude', 'codeagent']);
});

test('模型清单一直没回音：到时限停下说明、可以再点，迟到的结果作废', async () => {
  const f = f1Rig({ apply: () => new Promise(() => {}), prepMs: 40 });
  assert.equal(await f.quickStart('claude'), null);
  assert.match(f.notices.at(-1), /没有回应/); assert.equal(f.state.quickBusy, false);
  assert.equal(f.applied.cancelled(), true); assert.deepEqual(f.created, []);
});

test('窗口露出来后用户自己动手选：不再套上次配置、不替他建', async () => {
  for (const options of [{ waitMs: 90000 }, {}]) { // 会话栏图标；装好后自动开、Ctrl+Shift+N
    const f = f1Rig({ apply: () => new Promise(() => {}) }), run = f.quickStart('claude', options);
    await new Promise(resolve => setTimeout(resolve, 5));
    f.menu.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Shift' })); assert.equal(f.applied.cancelled(), false, '光按 Shift 不算动手');
    f.menu.dispatchEvent(new Event('pointerdown'));
    assert.equal(await run, null); assert.equal(f.applied.cancelled(), true); assert.deepEqual(f.created, []); assert.match(f.notices.at(-1), /已停止自动启动/);
  }
});

test('正在开一个时点另一个图标：给提示、不重复开；点同一个不打扰', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/sidebar-quick-launch.js'), 'utf8');
  assert.doesNotMatch(src, /b\.disabled = /, '禁用的按钮不派发点击，提示就出不来');
  assert.match(src, /if \(busyKind\) \{ if \(kind !== busyKind\) toast\(/);
});

test('图标跟着安装检测结果变；后台启动时用户手动打开启动中心，窗口立刻看得见', async () => {
  // 只够这个文件用的极简界面替身（仓库没有 jsdom）
  const el = (tag = 'div') => { const cls = new Set(), attrs = {}; let kids = []; const e = Object.assign(new EventTarget(), { tag, dataset: {}, style: {}, hidden: false, children: kids, append(...x) { for (const k of x) { kids.push(k); k.parent = e; } },
    classList: { toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)), contains: c => cls.has(c) }, setAttribute: (k, v) => { attrs[k] = v; }, getAttribute: k => attrs[k] ?? null, hasAttribute: k => k in attrs, removeAttribute: k => { delete attrs[k]; }, closest: () => (e.dataset.quickKind ? e : null) });
    Object.defineProperty(e, 'innerHTML', { set() { e.append(el('span')); } }); Object.defineProperty(e, 'firstElementChild', { get: () => kids[0] }); return e; };
  const host = el(), menuEl = el(), options = ['codeagent', 'deepseek', 'claude'].map(k => { const b = el('button'); b.dataset.kind = k; return b; }), watched = [];
  menuEl.style.display = 'none';
  const document = Object.assign(new EventTarget(), { documentElement: el(), createElement: el, getElementById: id => ({ 'sidebar-quick-launch': host, 'new-session-menu': menuEl })[id] || null, querySelectorAll: () => options,
    querySelector: s => { const m = s.match(/data-(quick-)?kind="(\w+)"/); return m[1] ? host.children.find(b => b.dataset.quickKind === m[2]) : options.find(b => b.dataset.kind === m[2]); } });
  const window = Object.assign(new EventTarget(), { localStorage: mem(), CustomEvent, requestAnimationFrame: f => setTimeout(f, 1), MutationObserver: class { constructor(f) { this.f = f; } observe() { watched.push(this.f); } } });
  const tick = async () => { watched.forEach(f => f()); await new Promise(resolve => setTimeout(resolve, 20)); };
  const press = target => { const e = new Event('click'); Object.defineProperty(e, 'target', { value: target }); host.dispatchEvent(e); };
  let done; const opened = () => window.dispatchEvent(new window.CustomEvent('launch-center:session-opened'));
  window.LaunchF1 = { kindState: k => (document.querySelector(`[data-kind="${k}"]`).dataset.installed === '0' ? 'missing' : 'ok'), quickStart: () => { opened(); return new Promise(resolve => { done = resolve; }); } };
  const toasts = [], api = require('../renderer/sidebar-quick-launch').installSidebarQuickLaunch({ document, window, toast: m => toasts.push(m) });
  const icon = k => document.querySelector(`[data-quick-kind="${k}"]`), silent = () => document.documentElement.dataset.quickLaunching;
  for (const k of ['codeagent', 'deepseek', 'claude']) assert.match(icon(k).getAttribute('title') || '', /点一下按上次配置直接开/, '鼠标没移上来过也有提示文字，第一次悬停就能出');
  icon('claude').removeAttribute('title'); icon('claude').setAttribute('data-hub-tip', '旧'); api.paint(); assert.equal(icon('claude').getAttribute('title'), null, '提示卡开着时不再冒出系统提示'); assert.match(icon('claude').getAttribute('data-hub-tip'), /点一下/);
  document.querySelector('[data-kind="deepseek"]').dataset.installed = '0'; await tick();
  assert.ok(icon('deepseek').classList.contains('is-missing'));
  document.querySelector('[data-kind="deepseek"]').dataset.installed = '1'; await tick();
  assert.ok(!icon('deepseek').classList.contains('is-missing'), '装好了不用鼠标移上去也变亮');
  press(icon('claude')); assert.equal(silent(), '1'); press(icon('claude')); assert.equal(toasts.length, 0);
  press(icon('codeagent')); assert.equal(toasts.length, 1, '正忙时点另一个有提示');
  opened(); assert.equal(silent(), undefined, '用户手动打开就露出来');
  done({ created: true }); await tick(); assert.equal(api.busy(), '');
});

test('后台快捷启动时透明的启动窗口不挡 Ctrl+N；收起输入框的那行信息不被旧规则藏掉', () => {
  const { isBlockingModalOpen } = require('../renderer/modal-layer-guard');
  const menu = { id: 'new-session-menu', style: { display: 'flex' } }, documentRef = { documentElement: { dataset: {} }, getElementById: id => (id === menu.id ? menu : null), querySelectorAll: () => [menu] };
  assert.equal(isBlockingModalOpen(documentRef), true);
  documentRef.documentElement.dataset.quickLaunching = '1'; assert.equal(isBlockingModalOpen(documentRef), false);
  const hide = fs.readFileSync(path.join(__dirname, '../renderer/styles/session-immersive.css'), 'utf8').split('\n').find(l => l.startsWith(':root body .composer-is-collapsed > :not(.composer-expand)'));
  assert.match(hide, /:not\(\.composer-collapsed-info\)/);
});

test('装好后自动开会话；窗口都关了或换选别的 Agent 就不再自动开', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
  const run = async change => { const f = f1Rig(); f.installKind('deepseek'); f.layer = true; t.mock.timers.tick(1000); f.layer = false; change(f); t.mock.timers.tick(1000); f.installed = true; f.menu.style.display = 'flex'; t.mock.timers.tick(3000); await flush(); return f.created; };
  assert.deepEqual(await run(() => {}), ['deepseek-acp'], '装好后开的是 DSH，用建会话认的名字');
  assert.deepEqual(await run(f => { f.menu.style.display = 'none'; }), [], '都关了');
  assert.deepEqual(await run(f => { f.kind = 'claude'; }), [], '换选了别的 Agent');
});

test('上次配置记得住选的号和外接工具', () => {
  const history = require('../renderer/launch-f1-history');
  const got = history.clean({ kind: 'claude', companyAccount: 'personal', codeagentTools: 'all', token: 'x' });
  assert.equal(got.companyAccount, 'personal'); assert.equal(got.codeagentTools, 'all'); assert.equal(got.token, undefined);
});

test('停在一个快捷图标上：提示框朝下弹，不盖住旁边的图标', () => {
  const { placement } = require('../renderer/hub-tooltip');
  const icon = { left: 190, right: 222, top: 60, bottom: 92, width: 32, height: 32 }, next = { left: 227, right: 259, top: 60, bottom: 92 }, card = { width: 240, height: 80 }, view = { width: 1440, height: 900 };
  const covers = side => { const p = placement(icon, card, view, side); return p.x < next.right && p.x + card.width > next.left && p.y < next.bottom && p.y + card.height > next.top; };
  assert.equal(covers(''), true, '默认朝右会盖住（12-23 真机：点 Claude 图标点到了提示框上）');
  assert.equal(covers('bottom'), false);
  assert.match(fs.readFileSync(path.join(__dirname, '../renderer/sidebar-quick-launch.js'), 'utf8'), /quick-launch-btn'; b\.dataset\.tipSide = 'bottom'/);
  assert.match(fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8'), /id="btn-new" data-tip-side="bottom"/, '「新建会话」的提示也朝下，不盖住第一个图标');
});

test('DSH 装完没认出来：真有「重新检测」；关窗再开还在；一直没回音会停下、能再点；查到就换成「完成」', async () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/company-api-settings.js'), 'utf8').replace(/\r\n/g, '\n');
  const from = src.indexOf('  let installing = '), to = src.indexOf('  function showInstall(kind)', from);
  assert.ok(from > 0 && to > from);
  // 只用到 querySelector / append / innerHTML 的小替身，不依赖 jsdom。
  const el = () => ({ dataset: {}, disabled: false, textContent: '', setAttribute() {} }), dsh = { dataset: { installed: '0' } };
  const makeWindow = () => {
    const status = el(), buttons = [], bySel = s => buttons.find(b => s.includes(`"${b.dataset.apiAction}"`)) || null;
    const footer = { append: b => buttons.push(b), querySelector: bySel, set innerHTML(html) { buttons.length = 0; for (const [, a] of html.matchAll(/data-api-action="(\w+)"/g)) buttons.push(Object.assign(el(), { dataset: { apiAction: a } })); } };
    return { status, buttons, bySel, querySelector: s => s === 'footer' ? footer : s === '.company-api-message' ? status : s.startsWith('footer ') ? bySel(s) : s.startsWith('[data-cli-install=') ? {} : null };
  };
  const win = makeWindow(), swap = {}; let refresh = async () => {}, installed; const install = new Promise(resolve => { installed = resolve; });
  const rig = new Function('document', 'LABELS', 'located', 'dialog', 'open', 'close', 'refreshInstall', 'setup', 'cliState', 'ipcRenderer', 'cliView', 'renderCliBlock', 'swap',
    src.slice(from, to).replace('DETECT_LIMIT_MS = 60000', 'DETECT_LIMIT_MS = 30') + '\nswap.to = w => { dialog = w; };\nreturn { showInstalled, resumeInstalled, runInstall };')(
    { createElement: el, querySelector: () => dsh }, { 'deepseek-acp': 'DSH' }, { dsh: { reason: '这台电脑上没找到 Node.js' } }, win, () => {}, () => {}, o => refresh(o), null, { tools: { dsh: { phase: 'done' } } }, { invoke: () => install }, { TOOL_FOR_KIND: { 'deepseek-acp': 'dsh' } }, () => {}, swap);
  rig.resumeInstalled(win, 'deepseek-acp'); // 关窗再打开：安装状态已是「完成」
  assert.match(win.status.textContent, /没找到 Node\.js。处理后点「重新检测」/); assert.equal(win.buttons.length, 1); assert.equal(win.buttons[0].textContent, '重新检测');
  rig.resumeInstalled(win, 'deepseek-acp'); await win.buttons[0].onclick(); assert.equal(win.buttons.length, 1, '还没好：按钮不重复加'); assert.equal(win.buttons[0].disabled, false);
  refresh = () => new Promise(() => {}); await win.buttons[0].onclick();
  assert.match(win.status.textContent, /检测超过 1 分钟/); assert.equal(win.buttons[0].disabled, false, '没回音也要能再点'); assert.equal(win.buttons[0].textContent, '重新检测');
  refresh = async () => { dsh.dataset.installed = '1'; }; await win.buttons[0].onclick();
  assert.match(win.status.textContent, /已装好/); assert.ok(win.bySel('"finish"')); assert.equal(win.bySel('"refresh"'), null);
  // 装的过程中关窗再打开：没检测完不写「没认出来」，检测成功后新窗口显示「完成」。
  let detected; refresh = () => new Promise(resolve => { detected = resolve; });
  const first = makeWindow(), second = makeWindow(); swap.to(first); const run = rig.runInstall(first, 'deepseek-acp');
  installed({ ok: true, state: { tools: { dsh: { phase: 'done' } } } }); await new Promise(resolve => setImmediate(resolve));
  swap.to(second); rig.resumeInstalled(second, 'deepseek-acp'); assert.equal(second.buttons.length, 0, '还在检测，不抢先说没认出来');
  detected(); await run; assert.match(second.status.textContent, /已装好/); assert.ok(second.bySel('"finish"')); assert.equal(first.buttons.length, 0);
});
