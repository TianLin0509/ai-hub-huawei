'use strict';
// 包5#3（按需降开销 2026-12-10）：群聊页（meeting-room.js）、公式（katex）、分身页脚本第一次用到时才加载。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createScriptLoader, createLoadNotice, installLazyMath } = require('../renderer/lazy-scripts.js');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

function fakeEl(tag) {
  const listeners = {}, children = {};
  return {
    tagName: String(tag).toUpperCase(), dataset: {}, attrs: {}, isConnected: true, innerHTML: '', textContent: '',
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    click() { for (const fn of listeners.click || []) fn(); },
    querySelector(sel) { return (children[sel] ||= fakeEl('span')); },
    remove() { this.isConnected = false; this.removed = true; },
  };
}
function fakeDoc() {
  const appended = [];
  const host = { appendChild: el => { appended.push(el); return el; } };
  return { appended, body: host, head: host, createElement: tag => fakeEl(tag) };
}
function manualTimers() {
  const live = new Map(); let seq = 0;
  return { live, setTimer: (fn, ms) => { const id = ++seq; live.set(id, { fn, ms }); return id; }, clearTimer: id => live.delete(id), fire() { for (const [id, t] of [...live]) { live.delete(id); t.fn(); } } };
}

test('首屏不再解析群聊页与公式脚本：index.html 里没有它们的 <script>', () => {
  const html = read('renderer/index.html');
  assert.doesNotMatch(html, /<script src="meeting-room\.js"><\/script>/);
  assert.doesNotMatch(html, /<script src="vendor\/katex\/katex\.min\.js"><\/script>/);
  assert.doesNotMatch(html, /<script src="vendor\/katex\/contrib\/auto-render\.min\.js"><\/script>/);
  assert.match(html, /vendor\/katex\/katex\.min\.css/, '公式样式表照留（字体只在用到时才下载）');
  const r = read('renderer/renderer.js');
  assert.match(r, /createScriptLoader\(\{ doc: document, src: 'meeting-room\.js'/);
  assert.match(r, /installLazyMath\(\{ doc: document, win: window \}\)/);
  assert.ok(r.indexOf('installLazyMath(') < r.indexOf('renderMathInElement: window.renderMathInElement'), '占位函数要在卡片渲染器拿引用之前装好');
  // 分身页：点开才 require
  assert.match(r, /avatarPage \|\|= createAvatarPage\(\)/);
});

test('脚本加载器：只插一次标签，并发共用；加载成功按 ready() 取值', async () => {
  const doc = fakeDoc(), t = manualTimers();
  let value = null;
  const loader = createScriptLoader({ doc, src: 'meeting-room.js', ready: () => value, setTimer: t.setTimer, clearTimer: t.clearTimer });
  assert.equal(loader.loaded(), false);
  const a = loader.load(), b = loader.load();
  assert.equal(doc.appended.length, 1);
  assert.equal(doc.appended[0].src, 'meeting-room.js');
  assert.equal(loader.loading(), true);
  value = { api: 1 };
  doc.appended[0].onload();
  assert.deepEqual(await a, { api: 1 });
  assert.equal(await b, await a);
  assert.equal(t.live.size, 0, '超时定时器已撤');
  await loader.load();
  assert.equal(doc.appended.length, 1, '加载过的不再插');
});

test('脚本加载器：读不到文件、超时、加载了没初始化都报错，撤掉标签，下次重新加载', async () => {
  const doc = fakeDoc(), t = manualTimers();
  let value = null;
  const loader = createScriptLoader({ doc, src: 'x.js', ready: () => value, setTimer: t.setTimer, clearTimer: t.clearTimer, timeoutMs: 5 });
  const p1 = loader.load();
  doc.appended[0].onerror();
  await assert.rejects(p1, /读取脚本文件失败/);
  assert.equal(doc.appended[0].removed, true);
  const p2 = loader.load();
  assert.equal(doc.appended.length, 2);
  t.fire();
  await assert.rejects(p2, /加载超时/);
  const p3 = loader.load();
  doc.appended[2].onload();
  await assert.rejects(p3, /没有初始化/);
  const p4 = loader.load();
  value = 'ok'; doc.appended[3].onload();
  assert.equal(await p4, 'ok');
  assert.equal(loader.attempts(), 4);
});

test('公式：没有公式的内容不加载 katex；有公式时先 katex 再 auto-render，加载完交给真正的渲染函数', async () => {
  const doc = fakeDoc();
  const win = {};
  const lazy = installLazyMath({ doc, win });
  assert.equal(typeof win.renderMathInElement, 'function');
  assert.equal(win.renderMathInElement.__hubLazyMath, true);
  const plain = { textContent: '普通回答，价格 5 元', isConnected: true };
  win.renderMathInElement(plain, {});
  assert.equal(doc.appended.length, 0, '没有公式就不加载');
  const calls = [];
  const el = { textContent: '能量 \\(E=mc^2\\)', isConnected: true };
  win.renderMathInElement(el, { k: 1 });
  assert.equal(doc.appended.length, 1);
  assert.match(doc.appended[0].src, /katex\.min\.js$/);
  win.katex = {};
  doc.appended[0].onload();
  await new Promise(r => setImmediate(r));
  assert.equal(doc.appended.length, 2);
  assert.match(doc.appended[1].src, /auto-render\.min\.js$/);
  const realFn = (node, opts) => calls.push([node, opts]);
  win.renderMathInElement = realFn; // auto-render 加载后会把全局换成真的
  doc.appended[1].onload();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(calls, [[el, { k: 1 }]], '加载完补渲染这块');
  lazy.stub(el, { k: 2 });
  assert.equal(calls.length, 2, '已拿着占位函数引用的调用方之后同步走真函数');
  assert.equal(lazy.loaded(), true);
});

test('公式：页面里已经有 katex 时不装占位', () => {
  const real = () => {};
  const win = { renderMathInElement: real };
  const lazy = installLazyMath({ doc: fakeDoc(), win });
  assert.equal(win.renderMathInElement, real);
  assert.equal(lazy.loaded(), true);
});

test('加载提示：立刻出现「正在…」；失败换成原因 + 重试 + 关闭；成功消失；不留定时器', () => {
  const doc = fakeDoc(), t = manualTimers();
  const notice = createLoadNotice({ doc, text: '正在打开群聊…', setTimer: t.setTimer, clearTimer: t.clearTimer });
  notice.show();
  const box = notice.element();
  assert.equal(box.dataset.state, 'loading');
  assert.equal(box.querySelector('.lazy-load-text').textContent, '正在打开群聊…');
  assert.equal(t.live.size, 1, '每秒刷新「已用 N 秒」');
  let retried = 0;
  notice.fail('群聊页面没加载出来（加载超时），点「重试」再试一次', () => { retried++; });
  assert.equal(box.dataset.state, 'error');
  assert.equal(t.live.size, 0);
  assert.match(box.innerHTML, /重试/);
  box.querySelector('.lazy-load-retry').click();
  assert.equal(retried, 1);
  assert.equal(box.removed, true);
  notice.show(); notice.done();
  assert.equal(t.live.size, 0);
});

test('群聊打开路径：没加载时先加载（带提示与重试）再打开；新建群发话题、工作现场恢复也先加载', () => {
  const r = read('renderer/renderer.js');
  const fn = r.slice(r.indexOf('async function selectMeeting('), r.indexOf('// --- Terminal management ---'));
  assert.match(fn, /if \(!window\.MeetingRoom \|\| !meetingRoomReady\(\)\) \{\s*try \{ await ensureMeetingRoom\(\{ notice: true, onRetry:/);
  assert.ok(fn.indexOf('ensureMeetingRoom({ notice: true') < fn.indexOf('MeetingRoom.openMeeting(meetingId'));
  assert.match(r, /await room\.openMeeting\(view\.meetingId/);
  assert.match(r, /meetingId:window\.MeetingRoom\?\.getActiveMeetingId\?\.\(\)/);
  assert.match(read('renderer/meeting-create-modal.js'), /window\.__hubEnsureMeetingRoom\(\)/);
  // 有在跑的群（或新建了群）时提前在后台加载，群聊后台推送照常有人接
  assert.match(r, /function maybePreloadMeetingRoom\(\)[\s\S]{0,200}m\.status !== 'dormant'/);
});

// —— 返工（异构复审）——
const { createLazyModule, mathPending } = require('../renderer/lazy-scripts.js');
function noticeSpy() {
  const made = [];
  return { made, make: () => { const n = { shown: 0, doneCalls: 0, failed: null, show() { this.shown++; }, done() { this.doneCalls++; }, fail(text, retry) { this.failed = { text, retry }; } }; made.push(n); return n; } };
}
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }

test('群聊页模块：并发打开只出一张提示、共用一次加载；先 seed 再算就绪', async () => {
  const spy = noticeSpy(); const d = deferred(); let loads = 0; const seeded = [];
  const gate = createLazyModule({ load: () => { loads++; return d.promise; }, seed: v => seeded.push(v), makeNotice: spy.make });
  const a = gate.ensure({ notice: true }), b = gate.ensure({ notice: true }), c = gate.ensure();
  assert.equal(loads, 1);
  assert.equal(spy.made.length, 1, '只有一张提示条');
  assert.equal(gate.loading(), true);
  assert.equal(gate.ready(), false);
  d.resolve('room');
  assert.deepEqual(await Promise.all([a, b, c]), ['room', 'room', 'room']);
  assert.deepEqual(seeded, ['room']);
  assert.equal(gate.ready(), true);
  assert.equal(spy.made[0].doneCalls, 1);
  assert.equal(await gate.ensure({ notice: true }), 'room');
  assert.equal(spy.made.length, 1, '已就绪不再出提示');
});

test('群聊页模块：失败只出一张报错，重试走最后一次登记的 onRetry（恢复现场的重试会重新打开群）；再调用重新加载', async () => {
  const spy = noticeSpy(); let attempt = 0;
  const gate = createLazyModule({ load: () => (++attempt === 1 ? Promise.reject(new Error('加载超时')) : Promise.resolve('room')), makeNotice: spy.make, failText: e => `没加载出来（${e.message}）` });
  const calls = [];
  const a = gate.ensure({ notice: true, onRetry: () => calls.push('first') });
  const b = gate.ensure({ notice: true, onRetry: () => calls.push('reopen') });
  await assert.rejects(a, /加载超时/); await assert.rejects(b, /加载超时/);
  assert.equal(spy.made.length, 1);
  assert.equal(spy.made[0].failed.text, '没加载出来（加载超时）');
  spy.made[0].failed.retry();
  assert.deepEqual(calls, ['reopen']);
  assert.equal(gate.loading(), false);
  assert.equal(await gate.ensure(), 'room');
  assert.equal(attempt, 2);
});

test('后台预载失败不弹提示；没 onRetry 时「重试」再加载一次并带提示', async () => {
  const spy = noticeSpy(); let attempt = 0;
  const gate = createLazyModule({ load: () => (++attempt < 3 ? Promise.reject(new Error('x')) : Promise.resolve('room')), makeNotice: spy.make });
  await assert.rejects(gate.ensure(), /x/);
  assert.equal(spy.made.length, 0, '后台预载失败不打扰');
  await assert.rejects(gate.ensure({ notice: true }), /x/);
  assert.equal(spy.made.length, 1);
  spy.made[0].failed.retry();
  await new Promise(r => setImmediate(r));
  assert.equal(gate.ready(), true);
});

test('公式占位：没就绪时 mathPending 为真、request 只开始加载；就绪后派发 hub-lazy-math-ready', async () => {
  const doc = fakeDoc(); const events = [];
  const win = { dispatchEvent: e => events.push(e.type), CustomEvent: class { constructor(type) { this.type = type; } } };
  const lazy = installLazyMath({ doc, win });
  assert.equal(mathPending(win.renderMathInElement), true);
  assert.equal(win.renderMathInElement.hasMath('普通文字'), false);
  assert.equal(win.renderMathInElement.hasMath('先说文字，再 \\(x^2\\)'), true);
  win.renderMathInElement.request(); win.renderMathInElement.request();
  assert.equal(doc.appended.length, 1, '重复 request 共用一次加载');
  win.katex = {}; doc.appended[0].onload();
  await new Promise(r => setImmediate(r));
  win.renderMathInElement = () => {}; doc.appended[1].onload();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(events, ['hub-lazy-math-ready']);
  assert.equal(mathPending(lazy.stub), false);
});

test('卡片与群聊：公式没就绪不记已渲染、不进缓存；就绪后补渲染页面上的卡和当前群', () => {
  const card = read('renderer/turn-card-renderer.js');
  const fn = card.slice(card.indexOf('function postProcessCardMath('), card.indexOf('function postProcessCardCodeBlocks('));
  assert.ok(fn.indexOf('mathPending(renderMathInElement)') < fn.indexOf("body.dataset.mathRendered = 'true'"));
  assert.match(fn, /mathPending\(renderMathInElement\)\) \{[\s\S]{0,160}return false;/);
  assert.match(card, /onMathReady = \(\) => \{[\s\S]{0,200}\.turn-body:not\(\[data-math-rendered="true"\]\)/);
  const mr = read('renderer/meeting-room.js');
  assert.match(mr, /mathFn\.__hubLazyMath && !mathFn\.isReady\(\) && mathFn\.hasMath\(text\)\) \{ mathFn\.request\(\); return out; \}\s*_mdCache\.set/);
  assert.match(mr, /addEventListener\('hub-lazy-math-ready'/);
  const r = read('renderer/renderer.js');
  const gate = r.slice(r.indexOf('const meetingRoomGate'), r.indexOf('async function selectMeeting('));
  assert.doesNotMatch(gate, /lazyMath/, '群聊页加载不等公式组件');
  assert.match(r, /if \(!window\.MeetingRoom \|\| !meetingRoomReady\(\)\) \{/);
  assert.match(r, /const reopen = async \(\) => \{ const room = await ensureMeetingRoom\(\{ notice: true, onRetry: \(\) => \{ void reopen\(\)/);
});

test('卡片渲染器的「公式就绪」监听：只在公式组件没加载好时挂、只触发一次、销毁时摘掉', () => {
  const card = read('renderer/turn-card-renderer.js');
  assert.match(card, /typeof win\.addEventListener === 'function' && require\('\.\/lazy-scripts\.js'\)\.mathPending\(renderMathInElement\)\)/);
  assert.match(card, /win\.addEventListener\(MATH_READY_EVENT, onMathReady, \{ once: true \}\)/);
  assert.match(card, /dispose\(\) \{ disposed = true; if \(onMathReady\) \{ try \{ win\.removeEventListener\(MATH_READY_EVENT, onMathReady\)/);
});

test('二审小修3：加载失败后改点别的群、这次成功了，旧的失败提示条自动收起', async () => {
  const spy = noticeSpy(); let attempt = 0;
  const gate = createLazyModule({ load: () => (++attempt === 1 ? Promise.reject(new Error('加载超时')) : Promise.resolve('room')), makeNotice: spy.make });
  await assert.rejects(gate.ensure({ notice: true, onRetry: () => {} }), /加载超时/);
  const failed = spy.made[0];
  assert.ok(failed.failed, '先出报错条');
  assert.equal(failed.doneCalls, 0);
  const p = gate.ensure({ notice: true, onRetry: () => {} });   // 改点另一个群
  assert.equal(failed.doneCalls, 1, '开始新的打开时旧报错条就收起');
  assert.equal(spy.made.length, 2, '新的「正在打开」条');
  assert.equal(await p, 'room');
  assert.equal(spy.made[1].doneCalls, 1);
  assert.equal(failed.doneCalls, 1, '不重复收');
});

test('二审小修3：后台预载成功也收起之前的报错条', async () => {
  const spy = noticeSpy(); let attempt = 0;
  const gate = createLazyModule({ load: () => (++attempt === 1 ? Promise.reject(new Error('x')) : Promise.resolve('room')), makeNotice: spy.make });
  await assert.rejects(gate.ensure({ notice: true }), /x/);
  await gate.ensure();
  assert.equal(spy.made[0].doneCalls, 1);
});
