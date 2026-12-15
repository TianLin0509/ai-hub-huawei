'use strict';
// C30b（2026-12-13）：卡片方式没起来、已改用终端继续的 CodeAgent 会话，卡片视图顶部给一句人话和脱敏后的原因（renderer/codeagent-fallback-notice.js）。
// 假 DOM 只实现提示条用到的那几样；英文界面整句检查用真的 core/i18n。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const N = require('../renderer/codeagent-fallback-notice');
const { isCodeAgentKind } = require('../core/ai-kinds');

function fakeDom() {
  const byId = new Map();
  const make = tag => {
    const classes = new Set();
    const el = { tagName: tag.toUpperCase(), children: [], dataset: {}, attrs: {}, hidden: false, classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) }, textContent: '', title: '', className: '', id: '', listeners: {}, offsetHeight: 34, parent: null,
      style: { props: {}, setProperty(k, v) { this.props[k] = v; } },
      setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; },
      append(...xs) { for (const x of xs) { x.parent = el; el.children.push(x); if (x.id) byId.set(x.id, x); } },
      appendChild(x) { el.append(x); return x; },
      insertBefore(x, ref) { x.parent = el; const i = el.children.indexOf(ref); el.children.splice(i < 0 ? el.children.length : i, 0, x); if (x.id) byId.set(x.id, x); return x; },
      addEventListener(type, fn) { (el.listeners[type] ||= []).push(fn); },
      click() { for (const fn of el.listeners.click || []) fn({ target: el }); },
      querySelector(sel) { const cls = sel.replace(/^\./, ''); const walk = n => { for (const c of n.children) { if (String(c.className).split(' ').includes(cls)) return c; const r = walk(c); if (r) return r; } return null; }; return walk(el); },
    };
    return el;
  };
  const document = { head: make('head'), createElement: make, getElementById: id => byId.get(id) || null };
  const panel = make('div'); panel.id = 'terminal-panel'; byId.set(panel.id, panel);
  const overlay = make('div'); overlay.id = 'msg-overlay'; panel.append(overlay);
  return { document, panel, overlay };
}
function memStorage() { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), map: m }; }
const fell = (id = 's1', reason = '助理镜像没建成：spawn EACCES ~\\.codeagent\\serve.exe') => ({ id, kind: 'codeagent', codeagentRunMode: 'pty', codeagentServeFallbackReason: reason });
const strip = d => d.document.getElementById(N.NOTICE_ID);
const text = el => el.querySelector('cfn-lead').textContent + el.querySelector('cfn-label').textContent + el.querySelector('cfn-detail').textContent;

test('C30b：卡片改回终端的 CodeAgent 会话：卡片视图顶部一句人话 + 脱敏原因 +「知道了」，排在消息区上面', () => {
  const d = fakeDom(); const n = N.createFallbackNotice({ document: d.document, storage: memStorage(), isCodeAgentKind });
  assert.equal(n.sync({ session: fell() }), true);
  const el = strip(d);
  assert.equal(el.hidden, false);
  assert.equal(d.panel.children.indexOf(el), d.panel.children.indexOf(d.overlay) - 1, '插在消息区前面');
  assert.equal(text(el), '卡片方式这次没起来，已自动改用终端继续，对话不受影响，一般不用处理。原因：助理镜像没建成：spawn EACCES ~\\.codeagent\\serve.exe');
  assert.equal(el.getAttribute('data-i18n-skip'), '', '整条不送 DOM 翻译（原因原文照留）');
  assert.equal(el.querySelector('cfn-ack').textContent, '知道了');
  assert.equal(el.querySelector('cfn-text').title, text(el), '一行放不下截断时，悬停看全文');
  assert.equal(d.panel.style.props['--cfn-h'], '34px', '卡片层顶部按提示条高度让开');
});

test('C30b：卡片会话、普通终端会话、别家 AI、没有原因：都不显示', () => {
  for (const s of [{ id: 'a', kind: 'codeagent', codeagentRunMode: 'serve', codeagentServeFallbackReason: '旧原因' }, { id: 'b', kind: 'codeagent', codeagentRunMode: 'pty' },
    { id: 'c', kind: 'claude', codeagentServeFallbackReason: 'x' }, { id: 'd', kind: 'codeagent', codeagentServeFallbackReason: '   ' }, null]) {
    const d = fakeDom(); const n = N.createFallbackNotice({ document: d.document, storage: memStorage(), isCodeAgentKind });
    assert.equal(n.sync({ session: s }), false, JSON.stringify(s));
    assert.equal(strip(d), null, '没有就不建提示条');
  }
});

test('C30b：点「知道了」收起并记住；同一会话同一原因不再出现，原因变了、别的会话照常出现', () => {
  const d = fakeDom(), storage = memStorage(); const n = N.createFallbackNotice({ document: d.document, storage, isCodeAgentKind });
  n.sync({ session: fell() });
  strip(d).querySelector('cfn-ack').click();
  assert.equal(strip(d).hidden, true);
  assert.equal(d.panel.style.props['--cfn-h'], '0px');
  assert.equal(n.sync({ session: fell() }), false, '同一原因不再出现');
  const n2 = N.createFallbackNotice({ document: fakeDom().document, storage, isCodeAgentKind });
  assert.equal(n2.sync({ session: fell() }), false, '重开 Hub 也记得');
  assert.equal(n.sync({ session: fell('s1', 'CodeAgent serve 起不来：端口被占用') }), true, '原因变了再出现');
  assert.equal(n.sync({ session: fell('s2') }), true, '别的会话照常出现');
});

test('C30b：切到别的会话换内容，切到没回落的会话、会话改回卡片时收起', () => {
  const d = fakeDom(); const n = N.createFallbackNotice({ document: d.document, storage: memStorage(), isCodeAgentKind });
  n.sync({ session: fell('s1', '原因一') });
  n.sync({ session: fell('s2', '原因二') });
  assert.match(text(strip(d)), /原因二$/);
  assert.equal(strip(d).dataset.sessionId, 's2');
  n.sync({ session: { id: 's3', kind: 'codeagent', codeagentRunMode: 'serve' } });
  assert.equal(strip(d).hidden, true);
  n.sync({ session: fell('s2', '原因二') });
  assert.equal(strip(d).hidden, false);
  n.sync({ session: { ...fell('s2', '原因二'), codeagentRunMode: 'serve' } });
  assert.equal(strip(d).hidden, true, '改回卡片就收起');
});

test('C30b：英文界面整句是英文，原因原文照留', () => {
  const i18n = require('../core/i18n');
  const before = i18n.getLanguage?.();
  i18n.setLanguage('en');
  try {
    const d = fakeDom(); const n = N.createFallbackNotice({ document: d.document, storage: memStorage(), isCodeAgentKind, t: i18n.t });
    n.sync({ session: fell('s1', 'spawn EACCES') });
    const el = strip(d);
    assert.doesNotMatch(text(el) + el.querySelector('cfn-ack').textContent, /[一-鿿]/);
    assert.match(text(el), /Reason: spawn EACCES$/);
  } finally { i18n.setLanguage(before || 'zh'); }
});

test('C30b：renderer.js 接线——主屏会话 + 主屏视图 + 是否在会话界面统一同步；会话更新、新建、休眠恢复三处都以主进程对象为准同步回落原因', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  assert.match(src, /require\('\.\/codeagent-fallback-notice'\)\.createFallbackNotice\(/);
  assert.match(src, /function syncFallbackNotice\(visible = !!activeSessionId && !currentAppToolbarView\(\)\) \{\r?\n  codeagentFallbackNotice\?\.sync\(\{ session: activeSessionId \? sessions\.get\(activeSessionId\) : null, view: currentView, visible \}\);/);
  assert.match(src, /syncFallbackNotice\(visible\); \/\/ 跟着这里的 visible 走/, 'syncBackstageButton(false) 时收起');
  assert.match(src, /require\('\.\.\/core\/i18n'\)\.onLanguageChange\(\(\) => syncFallbackNotice\(\)\)/, '切语言当场换');
  assert.equal((src.match(/isCodeAgentKind, \{ full: true \}\)/g) || []).length, 2, 'session-created 与休眠恢复按完整会话对象处理');
  assert.doesNotMatch(src, /applyRunModeFields\?\./, '不用可选调用掩盖接线错误');
  assert.equal((src.match(/require\('\.\.\/renderer\/codeagent-fallback-notice'\)\.applyRunModeFields\(/g) || []).length, 3, 'session-updated、session-created、resumeDormantSession 各一处');
  assert.doesNotMatch(src, /isSecondaryFocused\(\)\) codeagentFallbackNotice/, '分屏焦点不影响主屏这条');
});

// ---- r3（复审 215c2bff：P1-1 视图与高度、P1-2 当场同步、P1-3 旧原因残留、P2-1..4）----
test('C30b r3 P1-1：后台终端视图、整页面板不显示；切回卡片重新显示并重量高度（不留 0px）', () => {
  const d = fakeDom(); const n = N.createFallbackNotice({ document: d.document, storage: memStorage(), isCodeAgentKind });
  assert.equal(n.sync({ session: fell(), view: 'pty' }), false, '后台终端视图不显示');
  assert.equal(n.sync({ session: fell(), visible: false }), false, '主页等整页面板不显示');
  n.sync({ session: fell() });
  strip(d).offsetHeight = 0; // 模拟在不可见时量到 0
  n.sync({ session: fell(), view: 'pty' });
  assert.equal(strip(d).hidden, true);
  strip(d).offsetHeight = 34;
  n.sync({ session: fell() });
  assert.equal(d.panel.style.props['--cfn-h'], '34px', '切回卡片后按真实高度让位');
  strip(d).offsetHeight = 50; // 上面那条提示条收起、进度条出现等让高度变了
  n.sync({ session: fell() });
  assert.equal(d.panel.style.props['--cfn-h'], '50px', '同一会话同一原因再同步也重量');
});

test('C30b r3 P1-1：挂了 ResizeObserver，尺寸一变就重量', () => {
  const d = fakeDom(); let cb = null, observed = null;
  class RO { constructor(fn) { cb = fn; } observe(el) { observed = el; } }
  const n = N.createFallbackNotice({ document: d.document, storage: memStorage(), isCodeAgentKind, ResizeObserver: RO });
  n.sync({ session: fell() });
  assert.equal(observed, strip(d));
  strip(d).offsetHeight = 72; cb();
  assert.equal(d.panel.style.props['--cfn-h'], '72px');
});

test('C30b r3 P1-2 / P1-3：以主进程会话对象为准同步运行方式与原因——回落带原因、改回卡片删、不带原因删、局部更新不动', () => {
  const local = { id: 's1', kind: 'codeagent', codeagentRunMode: 'serve' };
  assert.equal(N.applyRunModeFields(local, { id: 's1', codeagentRunMode: 'pty', codeagentServeFallbackReason: '原因一' }, isCodeAgentKind), true, '回落：变了');
  assert.equal(local.codeagentServeFallbackReason, '原因一');
  assert.equal(N.applyRunModeFields(local, { id: 's1', codeagentRunMode: 'pty', codeagentServeFallbackReason: '原因一' }, isCodeAgentKind), false, '同样内容：没变');
  assert.equal(N.applyRunModeFields(local, { id: 's1', status: 'running' }, isCodeAgentKind), false, '不带运行方式的局部更新不动');
  assert.equal(local.codeagentServeFallbackReason, '原因一');
  assert.equal(N.applyRunModeFields(local, { id: 's1', codeagentRunMode: 'serve' }, isCodeAgentKind), true, '回落失败改回卡片：删旧原因');
  assert.equal('codeagentServeFallbackReason' in local, false);
  const merged = { ...{ id: 's2', kind: 'codeagent', codeagentRunMode: 'pty', codeagentServeFallbackReason: '旧原因' }, ...{ id: 's2', kind: 'codeagent', codeagentRunMode: 'pty' } };
  assert.equal(N.applyRunModeFields(merged, { id: 's2', kind: 'codeagent', codeagentRunMode: 'pty' }, isCodeAgentKind), true, '干净重建为终端：{...旧,...新} 粘留的旧原因删掉');
  assert.equal('codeagentServeFallbackReason' in merged, false);
  const other = { id: 'c', kind: 'claude', codeagentServeFallbackReason: 'x' };
  assert.equal(N.applyRunModeFields(other, { id: 'c', codeagentRunMode: 'pty' }, isCodeAgentKind), false, '别家 AI 不动');
});

test('C30b r3 P2-2：存不进本机（setItem 抛错）时，本次运行里点了「知道了」也不再冒出来；坏 JSON 当没记过', () => {
  const d = fakeDom();
  const storage = { getItem: () => '{坏的', setItem: () => { throw new Error('QuotaExceededError'); } };
  const n = N.createFallbackNotice({ document: d.document, storage, isCodeAgentKind });
  assert.equal(n.sync({ session: fell() }), true, '坏 JSON 当没记过，照常显示');
  strip(d).querySelector('cfn-ack').click();
  assert.equal(n.sync({ session: fell() }), false, '内存表兜底');
});

test('C30b r3 P2-4：「知道了」记忆最多 50 条，超出淘汰最早的', () => {
  const storage = memStorage();
  for (let i = 0; i < 55; i += 1) N.rememberDismissed('s' + i, 'r', storage);
  const store = JSON.parse(storage.getItem(N.STORE_KEY));
  assert.equal(Object.keys(store).length, N.KEEP);
  assert.equal(store.s0, undefined); assert.deepEqual(store.s54, ['r']);
});

test('C30b r3 P2-4：原因里带 HTML 标签也只当文字显示', () => {
  const d = fakeDom(); const n = N.createFallbackNotice({ document: d.document, storage: memStorage(), isCodeAgentKind });
  const evil = '<img src=x onerror=alert(1)>';
  n.sync({ session: fell('s1', evil) });
  assert.equal(strip(d).querySelector('cfn-detail').textContent, evil);
  assert.equal(strip(d).querySelector('cfn-detail').innerHTML, undefined, '没写 innerHTML');
});

test('C30b r3 P2-3：整条标 data-i18n-skip（悬停全文里的中文原因不送 DOM 翻译）；切语言后再同步换成新语言', () => {
  const i18n = require('../core/i18n');
  const before = i18n.getLanguage?.();
  try {
    const d = fakeDom(); const n = N.createFallbackNotice({ document: d.document, storage: memStorage(), isCodeAgentKind, t: (...a) => i18n.t(...a) });
    i18n.setLanguage('zh');
    n.sync({ session: fell('s1', '助理镜像没建成') });
    assert.equal(strip(d).getAttribute('data-i18n-skip'), '');
    assert.match(strip(d).querySelector('cfn-lead').textContent, /^卡片方式/);
    i18n.setLanguage('en');
    n.sync({ session: fell('s1', '助理镜像没建成') });
    assert.match(strip(d).querySelector('cfn-lead').textContent, /^Card mode/);
    assert.match(strip(d).querySelector('cfn-text').title, /^Card mode.*Reason: 助理镜像没建成$/, '悬停全文：句式英文、原因原样');
  } finally { i18n.setLanguage(before || 'zh'); }
});

// ---- r4（复审 1bba40ec：P1 终端会话对象不带 codeagentRunMode；P2-2 卡片层藏着不画；P2-3 节点被清后的观察者与让位）----
test('C30b r4 P1：主进程真实的终端会话对象（不带 codeagentRunMode）——休眠卡片会话唤醒时回落：转成终端并显示提示', () => {
  const dormant = { id: 's1', kind: 'codeagent', codeagentRunMode: 'serve', status: 'dormant' };
  const resumed = { id: 's1', kind: 'codeagent', codeagentServeFallbackReason: '冷却中：卡片方式 10 分钟内失败 3 次' }; // 主进程 info 原样，没有 codeagentRunMode
  const merged = { ...dormant, ...resumed };
  assert.equal(N.applyRunModeFields(merged, resumed, isCodeAgentKind, { full: true }), true);
  assert.equal(merged.codeagentRunMode, 'pty');
  const d = fakeDom(); const n = N.createFallbackNotice({ document: d.document, storage: memStorage(), isCodeAgentKind });
  assert.equal(n.sync({ session: merged }), true, '提示条显示');
  assert.equal(N.applyRunModeFields({ ...dormant }, resumed, isCodeAgentKind), false, '不是完整对象（局部更新）时不猜');
});

test('C30b r4 P1：干净重建 / 恢复成终端会话（不带 codeagentRunMode 也不带原因）——清掉粘留的旧原因', () => {
  const existing = { id: 's2', kind: 'codeagent', codeagentServeFallbackReason: '上回的原因' };
  const fresh = { id: 's2', kind: 'codeagent', status: 'idle' };
  const merged = { ...existing, ...fresh };
  assert.equal(N.applyRunModeFields(merged, fresh, isCodeAgentKind, { full: true }), true);
  assert.equal('codeagentServeFallbackReason' in merged, false);
  const serve = { id: 's3', kind: 'codeagent', codeagentRunMode: 'serve' };
  const m2 = { ...{ id: 's3', kind: 'codeagent', codeagentServeFallbackReason: '旧' }, ...serve };
  assert.equal(N.applyRunModeFields(m2, serve, isCodeAgentKind, { full: true }), true, '完整的卡片会话对象：以 serve 为准删原因');
  assert.equal('codeagentServeFallbackReason' in m2, false);
});

test('C30b r4 P2-2：卡片层自己藏着（休眠唤醒占位等）时不画', () => {
  const d = fakeDom(); const n = N.createFallbackNotice({ document: d.document, storage: memStorage(), isCodeAgentKind });
  d.overlay.classList.add('hidden'); // 唤醒占位页真实的藏法（renderer.js 里 overlay.classList.add('hidden')）
  assert.equal(n.sync({ session: fell() }), false);
  d.overlay.classList.remove('hidden');
  assert.equal(n.sync({ session: fell() }), true);
  d.overlay.hidden = true;
  assert.equal(n.sync({ session: fell() }), false, 'hidden 属性也认');
});

test('C30b r4 P2-3：终端面板清空重建（节点被摘掉）后：旧观察者断开、新建节点；节点不在时收起把让位归零', () => {
  const d = fakeDom(); const observers = [];
  class RO { constructor(fn) { this.fn = fn; this.off = false; observers.push(this); } observe() {} disconnect() { this.off = true; } }
  const n = N.createFallbackNotice({ document: d.document, storage: memStorage(), isCodeAgentKind, ResizeObserver: RO });
  n.sync({ session: fell() });
  const first = strip(d);
  first.isConnected = false; // 模拟 preserveAndClearTerminalPanel 把它摘掉
  first.offsetHeight = 0; observers[0].fn();
  assert.equal(d.panel.style.props['--cfn-h'], '34px', '摘掉的旧节点回调不改让位');
  d.document.getElementById = (orig => id => (id === N.NOTICE_ID ? null : orig(id)))(d.document.getElementById);
  n.hide();
  assert.equal(d.panel.style.props['--cfn-h'], '0px', '节点不在：让位归零');
  n.sync({ session: fell() });
  assert.equal(observers[0].off, true, '旧观察者断开');
  assert.equal(observers.length, 2, '新节点新观察者');
});

// ---- r5（复审 5df1b5ed：P2-1 卡片层用 .hidden 类藏、P2-2 节点不在时断开观察者、P2-3 切语言回调真触发）----
test('C30b r5 P2-2：节点已被清掉时 hide() 断开旧观察者', () => {
  const d = fakeDom(); const observers = [];
  class RO { constructor(fn) { this.fn = fn; this.off = false; observers.push(this); } observe() {} disconnect() { this.off = true; } }
  const n = N.createFallbackNotice({ document: d.document, storage: memStorage(), isCodeAgentKind, ResizeObserver: RO });
  n.sync({ session: fell() });
  d.document.getElementById = (orig => id => (id === N.NOTICE_ID ? null : orig(id)))(d.document.getElementById);
  n.hide();
  assert.equal(observers[0].off, true);
  assert.equal(d.panel.style.props['--cfn-h'], '0px');
});

test('C30b r5 P2-3：i18n.onLanguageChange 回调真的触发提示条换语言（不靠再调一次 sync）', () => {
  const i18n = require('../core/i18n');
  const before = i18n.getLanguage?.();
  const d = fakeDom(); const n = N.createFallbackNotice({ document: d.document, storage: memStorage(), isCodeAgentKind, t: (...a) => i18n.t(...a) });
  const session = fell('s1', '助理镜像没建成');
  const off = i18n.onLanguageChange(() => n.sync({ session })); // 同 renderer.js：onLanguageChange(() => syncFallbackNotice())
  try {
    i18n.setLanguage('zh');
    n.sync({ session });
    assert.match(strip(d).querySelector('cfn-lead').textContent, /^卡片方式/);
    i18n.setLanguage('en');
    assert.match(strip(d).querySelector('cfn-lead').textContent, /^Card mode/, '切到英文当场换');
  } finally { off?.(); i18n.setLanguage(before || 'zh'); }
});

// ---- Codex 审查 1be6e499 P1：A → B → A 时 A 不再冒出来；旧版单条字符串照认 ----
test('C30b r6：同一会话原因 A → B → A，点过「知道了」的 A 不再出现（本机记忆与内存都认）', () => {
  for (const storage of [memStorage(), { getItem: () => null, setItem: () => { throw new Error('满了'); } }]) {
    const d = fakeDom(); const n = N.createFallbackNotice({ document: d.document, storage, isCodeAgentKind });
    n.sync({ session: fell('s1', '原因A') }); strip(d).querySelector('cfn-ack').click();
    assert.equal(n.sync({ session: fell('s1', '原因B') }), true, '新原因照常出现');
    strip(d).querySelector('cfn-ack').click();
    assert.equal(n.sync({ session: fell('s1', '原因A') }), false, '回到 A：已确认过，不再出现');
    assert.equal(n.sync({ session: fell('s1', '原因B') }), false);
  }
  const storage = memStorage();
  storage.setItem(N.STORE_KEY, JSON.stringify({ s9: '旧版存的单条' }));
  assert.equal(N.isDismissed('s9', '旧版存的单条', storage), true, '旧版格式照认');
  N.rememberDismissed('s9', '新原因', storage);
  assert.deepEqual(JSON.parse(storage.getItem(N.STORE_KEY)).s9, ['旧版存的单条', '新原因']);
});
