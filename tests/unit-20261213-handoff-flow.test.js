'use strict';
// 「交给 CodeAgent」「改用 Claude Code 继续」经新建会话窗口交接材料的行为测试（2026-12-13，按异构审查修复）。
// 不匹配源码字符串：把整个 renderer/workspace-controller.js 装进 vm（假 DOM、假 ipc），按用户的真实顺序操作——
// 打开窗口 → 点创建 → 关窗 → 从另一场圆桌再交接 → 两次创建交错完成，看材料落进哪个会话、窗口和按钮归谁。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const CONTROLLER = path.join(ROOT, 'renderer', 'workspace-controller.js');

function fakeElement(id = '') {
  const listeners = {};
  return {
    id, style: {}, dataset: {}, hidden: false, disabled: false, textContent: '', innerHTML: '', value: '', checked: false, children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    // 记下挂的处理函数；fire() 模拟用户操作时按顺序调用（click() 仍是空操作，免得控制器内部的 .click() 改变旧用例的行为）。
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    fire(type) { return Promise.all((listeners[type] || []).map(fn => fn({ type, target: this }))); },
    removeEventListener() {}, setAttribute() {}, removeAttribute() {}, getAttribute: () => null,
    appendChild(child) { this.children.push(child); return child; }, append() {}, prepend() {}, before() {}, after() {}, remove() {},
    replaceChildren() {}, insertAdjacentElement() {}, insertAdjacentHTML() {}, querySelector: () => null, querySelectorAll: () => [],
    closest: () => null, focus() {}, blur() {}, click() {}, contains: () => false, isConnected: true,
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0, right: 0, bottom: 0 }), getClientRects: () => [],
  };
}

// 能点的假按钮：记下控制器挂的点击处理，click() 时照真实顺序调用。
function clickable(id, dataset) {
  const el = fakeElement(id);
  Object.assign(el.dataset, dataset);
  const handlers = [];
  el.addEventListener = (type, fn) => { if (type === 'click') handlers.push(fn); };
  el.click = () => { for (const fn of handlers) fn({ type: 'click', target: el }); };
  return el;
}

// 新建会话窗口用到的几个节点给假元素，其余 getElementById 返回 null（控制器对缺的节点都有兜底）。
const PRESENT = new Set(['new-session-menu', 'new-session-submit', 'new-session-error', 'new-session-progress', 'new-session-tuning', 'new-session-model',
  'new-session-tuning-warning', 'new-session-run-mode-field', 'new-session-run-mode', 'new-session-run-mode-note']);

// launchButtons：窗口里放上「工具」（CodeAgent、Claude Code）和「工作目录」（默认、临时、已有）按钮，用户点它们改选择，走控制器自己的处理函数。
// extraNodes：再放上几个窗口节点（权限下拉、工作区守卫勾选框、负责人下拉等），控制器 init 时给它们挂的处理函数用 change() / toggle() 触发。
// f1：窗口用 F1 布局（menu 带 lc-f1），启动中心才有「任务模式」（精简 / 标准 / 原生，renderer/launch-task-mode.js）。
function loadController(t, { launchButtons = false, replies = {}, extraNodes = [], f1 = false } = {}) {
  const realRequire = createRequire(CONTROLLER);
  const nodes = new Map();
  const node = id => nodes.get(id) || nodes.set(id, fakeElement(id)).get(id);
  if (f1) node('new-session-menu').classList = { add() {}, remove() {}, toggle() {}, contains: name => name === 'lc-f1' };
  const present = new Set([...PRESENT, ...extraNodes]);
  // 启动中心页脚：负责人下拉（renderer/launch-center-lead-picker.js）挂在这里；它建的节点按 #id 找回同一个假元素。
  const footer = Object.assign(fakeElement('session-create-footer'), { lastElementChild: fakeElement('footer-last'), insertBefore() {} });
  const kindButtons = launchButtons ? ['codeagent', 'claude'].map(kind => clickable('kind-' + kind, { kind })) : [];
  const workspaceButtons = launchButtons ? ['default', 'scratch', 'existing'].map(mode => clickable('workspace-' + mode, { workspaceMode: mode })) : [];
  if (launchButtons) {
    const menu = node('new-session-menu');
    menu.querySelectorAll = selector => (selector === '.new-session-option' ? kindButtons : selector === '.session-workspace-choice' ? workspaceButtons : []);
    menu.querySelector = selector => {
      const kind = /^\.new-session-option\[data-kind="([^"]+)"\]$/.exec(selector);
      return kind ? kindButtons.find(button => button.dataset.kind === kind[1]) || null : null;
    };
  }
  const document = {
    getElementById: id => (present.has(id) ? node(id) : null),
    querySelector: selector => (selector === '#launch-center-session-panel .session-create-footer' ? footer : null), querySelectorAll: () => [],
    createElement: tag => Object.assign(fakeElement(tag), { querySelector: selector => {
      const id = /^#([\w-]+)$/.exec(selector)?.[1];
      return id && present.has(id) ? node(id) : null;
    } }),
    createTextNode: text => ({ textContent: text }),
    addEventListener() {}, removeEventListener() {}, body: fakeElement('body'), documentElement: fakeElement('html'), activeElement: null,
  };
  const listeners = new Map();
  const window = {
    document,
    addEventListener(type, fn) { (listeners.get(type) || listeners.set(type, []).get(type)).push(fn); },
    removeEventListener() {},
    dispatchEvent(event) { for (const fn of listeners.get(event.type) || []) fn(event); return true; },
    crypto: require('node:crypto').webcrypto,
    requestAnimationFrame: fn => setTimeout(fn, 0),
    getComputedStyle: () => ({}),
  };
  class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } }
  const store = new Map();
  const localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); }, removeItem: k => { store.delete(k); } };
  const calls = { invoke: [], send: [] };
  const creates = [];
  const alerts = [];
  const rememberedKinds = [];
  const holds = new Map();
  const reply = (channel, payload) => {
    if (Object.hasOwn(replies, channel)) return Promise.resolve(replies[channel]);
    if (channel === 'create-session') return new Promise((resolve, reject) => creates.push({ payload, resolve, reject }));
    if (channel === 'community:setup') return Promise.resolve({ providers: [{ id: 'codeagent', installed: true }] });
    if (channel === 'workspace:create-scratch') return Promise.resolve({ path: 'D:/work/scratch-1', label: 'scratch-1' });
    if (/^workspace:(create-default|default)$/.test(channel)) return Promise.resolve({ path: 'D:/work/demo', label: 'demo' });
    return Promise.resolve({ ok: true });
  };
  const ipcRenderer = {
    invoke(channel, payload) {
      calls.invoke.push([channel, payload]);
      const held = holds.get(channel);
      return held ? held.then(() => reply(channel, payload)) : reply(channel, payload);
    },
    send(channel, payload) { calls.send.push([channel, payload]); },
    on() {}, once() {}, removeListener() {}, emit() {},
  };
  let remotePanel = null;
  const whereRow = { visible: null };
  const context = vm.createContext({
    require(name) {
      if (name === 'electron') return { ipcRenderer, clipboard: { writeText() {} } };
      // 截下远程（SSH）面板：它自己的表单要真 DOM，这里只记「运行在」这一行出不出（setAvailable），
      // 测试里按「用户在『运行在』里选了服务器」改它的选择（pickServer）。
      if (name === './codeagent-remote-panel') {
        const real = realRequire(name);
        return { ...real, createRemotePanel: options => {
          remotePanel = real.createRemotePanel(options);
          remotePanel.mount = () => fakeElement('new-session-where');
          remotePanel.setAvailable = visible => { whereRow.visible = !!visible; };
          return remotePanel;
        } };
      }
      if (name === './ui-feedback') return { ...realRequire(name), showHubAlert: message => { alerts.push(String(message)); return Promise.resolve(true); } };
      // 建成后「记住这次用的工具」：记下来看记的是哪一个。
      if (name === './codeagent-preference') return { ...realRequire(name), rememberKind: kind => { rememberedKinds.push(kind); } };
      return realRequire(name);
    },
    module: { exports: {} }, console, process, Buffer, URL, Promise,
    setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, queueMicrotask,
    document, window, localStorage, CustomEvent,
  });
  const prefills = [];
  window.__hubPrefillDraft = (sessionId, text) => prefills.push([sessionId, text]);
  vm.runInContext(fs.readFileSync(CONTROLLER, 'utf8'), context, { filename: CONTROLLER });
  const W = window.WorkspaceController;
  assert.ok(W && typeof W.submitNewSession === 'function', '新建会话控制器装好了');
  // 测试中途断言失败时，还在等的创建一律收尾，控制器停掉进度计时，测试进程能退出。
  t.after(() => { for (const c of creates) c.reject(new Error('测试结束')); });
  async function until(cond, label) {
    for (let i = 0; i < 400; i += 1) {
      if (cond()) return;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error('等不到：' + label);
  }
  return {
    W, window, document, ipcRenderer, node, calls, creates, alerts, prefills, until, whereRow, localStorage, rememberedKinds,
    kindButton: kind => kindButtons.find(button => button.dataset.kind === kind),
    workspaceButton: mode => workspaceButtons.find(button => button.dataset.workspaceMode === mode),
    hold(channel) {
      let release;
      holds.set(channel, new Promise(resolve => { release = resolve; }));
      return () => { holds.delete(channel); release(); };
    },
    // 等打开窗口时顺带发出的读取都回来。
    settle: () => new Promise(resolve => setTimeout(resolve, 30)),
    // 用户在下拉里选一项 / 勾选或取消勾选框。
    change: (id, value) => { const el = node(id); el.value = value; return el.fire('change'); },
    toggle: (id, checked) => { const el = node(id); el.checked = checked; return el.fire('change'); },
    get remotePanel() { return remotePanel; },
    // 用户在「运行在」里选了一台服务器、连接检查已通过。
    pickServer() {
      remotePanel.isRemote = () => true;
      remotePanel.value = () => ({ target: 'me@build-server', dir: '~/work', command: 'codeagent' });
      remotePanel.ensureChecked = async () => remotePanel.value();
    },
    menu: () => node('new-session-menu'),
    waitCreates: n => until(() => creates.length >= n, `第 ${n} 次 create-session`),
  };
}

// F1 布局「建成后发初始指令」的那段真实代码（renderer/launch-f1.js），挂到假窗口上；sendInitial 换成记录。
function attachF1Created(window, prompt, state = { createdCount: 0 }) {
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'launch-f1.js'), 'utf8');
  const head = "window.addEventListener('launch-center:created', event => {";
  const start = src.indexOf(head);
  const end = src.indexOf('\n  });', start) + '\n  });'.length;
  assert.ok(start > 0 && end > start, '找得到 F1 建成后的处理');
  const sent = [];
  const env = { window, state, PERMISSION_TEXT: {}, MCP_TEXT: {}, KIND_META: {}, history: { add() {} }, storage: {}, errors: [],
    prompt, sendInitial: (session, text) => sent.push([session.id, text]) };
  new Function(...Object.keys(env), src.slice(start, end))(...Object.values(env));
  return sent;
}

test('A 在途时关窗换成 B：B 不并行建第二个；A 的会话拿 A 的材料、不关 B 的窗口；A 收尾放开按钮，B 再建拿 B 的材料（审查第 1 项，按 342 只放一次在途改写）', async t => {
  const h = loadController(t);
  const prompt = { value: '' };
  const initial = attachF1Created(h.window, prompt);
  // 圆桌 A「交给 CodeAgent」→ 点「创建会话」，创建还在等
  h.W.openNewSessionModal({ kind: 'codeagent', handoffDraft: '圆桌A的材料' });
  assert.equal(h.menu().style.display, 'flex');
  const a = h.W.submitNewSession();
  await h.waitCreates(1);
  const progress = h.node('new-session-progress');
  assert.equal(progress.hidden, false, 'A 创建中显示进度行');
  // 用户关掉窗口，又从圆桌 B 交接，在初始指令框里写了一句，再点创建
  h.W.closeNewSessionModal();
  h.W.openNewSessionModal({ kind: 'codeagent', handoffDraft: '圆桌B的材料' });
  assert.equal(progress.hidden, true, 'B 的新窗口不带 A 的进度行');
  prompt.value = '先列出两位成员的分歧';
  // v5.6.342 起同一时刻只放一次创建（重开窗口不清「提交中」，审查 P1-1）：A 还在途时 B 点创建不建第二个
  assert.equal(await h.W.submitNewSession(), null, 'A 在途时 B 的点击不放行');
  assert.equal(h.creates.length, 1, '没有并行建出第二个会话');
  // A 建好
  h.creates[0].resolve({ id: 'sA', kind: 'codeagent' });
  assert.equal((await a).id, 'sA');
  assert.deepEqual(h.prefills, [['sA', '圆桌A的材料']], 'A 的会话只拿 A 的材料');
  assert.equal(h.menu().style.display, 'flex', 'A 建好不关 B 的窗口');
  assert.equal(h.W.isSubmitting(), false, 'A 收尾放开「提交中」，B 的窗口能点创建（旧代码这里卡死）');
  assert.deepEqual(initial, [], 'B 窗口里写的初始指令不发给 A');
  assert.equal(prompt.value, '先列出两位成员的分歧', '也不被 A 清掉');
  // B 再点创建，建好拿 B 的材料
  const b = h.W.submitNewSession();
  await h.waitCreates(2);
  assert.equal(progress.hidden, false, 'B 创建中显示进度行');
  h.creates[1].resolve({ id: 'sB', kind: 'codeagent' });
  assert.equal((await b).id, 'sB');
  assert.deepEqual(h.prefills, [['sA', '圆桌A的材料'], ['sB', '圆桌B的材料']]);
  assert.equal(h.menu().style.display, 'none', 'B 建好关自己的窗口');
  assert.equal(h.W.isSubmitting(), false);
  assert.equal(progress.hidden, true);
  assert.deepEqual(initial, [['sB', '先列出两位成员的分歧']]);
});

test('窗口没换（原有路径）：建好放草稿、关窗口；草稿用完即清，下次普通新建不再带', async t => {
  const h = loadController(t);
  h.W.openNewSessionModal({ kind: 'claude', handoffDraft: '帮我写个脚本' });
  const first = h.W.submitNewSession();
  await h.waitCreates(1);
  h.creates[0].resolve({ id: 'n1', kind: 'claude' });
  await first;
  assert.deepEqual(h.prefills, [['n1', '帮我写个脚本']]);
  assert.equal(h.menu().style.display, 'none');
  // 从账号页等处返回（preserveDraft）不算新的一次窗口；普通再开一次、再建，不带上次的草稿
  h.W.openNewSessionModal({ kind: 'claude' });
  const second = h.W.submitNewSession();
  await h.waitCreates(2);
  h.creates[1].resolve({ id: 'n2', kind: 'claude' });
  await second;
  assert.deepEqual(h.prefills, [['n1', '帮我写个脚本']]);
});

test('A 没建成时窗口已换：报错不写进 B 的窗口，改用提示说清是之前那次', async t => {
  const h = loadController(t);
  h.W.openNewSessionModal({ kind: 'codeagent', handoffDraft: '圆桌A的材料' });
  const a = h.W.submitNewSession();
  await h.waitCreates(1);
  h.W.closeNewSessionModal();
  h.W.openNewSessionModal({ kind: 'codeagent', handoffDraft: '圆桌B的材料' });
  h.creates[0].reject(new Error('CodeAgent 没有响应'));
  assert.equal(await a, null);
  assert.equal(h.node('new-session-error').textContent, '', 'B 的窗口里没有 A 的报错');
  assert.equal(h.alerts.length, 1);
  assert.match(h.alerts[0], /^之前那次新建会话没有建成。创建失败：CodeAgent 没有响应/);
  assert.equal(h.menu().style.display, 'flex', 'B 的窗口还开着');
  assert.deepEqual(h.prefills, []);
  // B 照常建好，拿 B 的材料
  const b = h.W.submitNewSession();
  await h.waitCreates(2);
  h.creates[1].resolve({ id: 'sB', kind: 'codeagent' });
  await b;
  assert.deepEqual(h.prefills, [['sB', '圆桌B的材料']]);
});

// ---------------------------------------------------------------- 审查第 2 项：长材料只交给本机会话
const handoffCore = require('../core/web-roundtable/codeagent-handoff');
function roundtable(answerLength) {
  return { id: 'wrt-flow', title: '调度增益', rounds: [{ id: 'r1', kind: 'ask', kindName: '同题提问', prompt: '如何评估 MIMO 调度的增益？', jobs: [
    { id: 'j1', member: 'a', status: 'done', text: '回答'.repeat(Math.ceil(answerLength / 2)) },
    { id: 'j2', member: 'b', status: 'done', text: '另一份回答' },
  ] }] };
}
function tmpDataDir(t) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'hubh-handoff-flow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('长材料（写成本机文件）只建本机会话：「运行在」不出服务器选项，面板处于服务器也按本机建，窗口里说明原因（审查第 2 项）', async t => {
  const table = roundtable(handoffCore.INLINE_LIMIT + 100);
  const prepared = await handoffCore.prepareHandoff({ table, round: table.rounds[0], memberName: id => id, dataDir: tmpDataDir(t) });
  assert.ok(prepared.file && fs.existsSync(prepared.file), '材料写成了本机文件');
  const h = loadController(t);
  h.W.openNewSessionModal(handoffCore.newSessionOptions(prepared));
  assert.equal(h.whereRow.visible, false, '「运行在」这一行不出');
  const warning = h.node('new-session-tuning-warning');
  assert.equal(warning.hidden, false);
  assert.ok(warning.textContent.includes(handoffCore.LOCAL_ONLY_NOTE), '窗口里说明为什么只能在本机运行');
  h.pickServer();
  assert.equal(h.W.codeagentRemoteSelected(), false, '面板处于服务器也不算远程');
  const created = h.W.submitNewSession();
  await h.waitCreates(1);
  assert.equal(h.creates[0].payload.kind, 'codeagent');
  assert.equal(h.creates[0].payload.opts.codeagentRemote, undefined, '按本机建，不带远程目标');
  assert.equal(h.calls.invoke.some(([channel]) => channel === 'codeagent-remote:precheck'), false, '不去检查远程连接');
  h.creates[0].resolve({ id: 's1', kind: 'codeagent' });
  await created;
  assert.deepEqual(h.prefills, [['s1', prepared.draft]]);
  assert.match(prepared.draft, /^请先阅读 /);
  // 用完即清：同一个窗口控制器再普通打开，「运行在」恢复
  h.W.openNewSessionModal({ kind: 'codeagent' });
  assert.equal(h.whereRow.visible, true);
  assert.ok(!h.node('new-session-tuning-warning').textContent.includes(handoffCore.LOCAL_ONLY_NOTE));
});

test('材料不长（整段放进输入框）不受影响：「运行在」照常可选服务器，建的是远程会话', async t => {
  const table = roundtable(200);
  const prepared = await handoffCore.prepareHandoff({ table, round: table.rounds[0], memberName: id => id, dataDir: tmpDataDir(t) });
  assert.equal(prepared.file, '');
  const h = loadController(t);
  h.W.openNewSessionModal(handoffCore.newSessionOptions(prepared));
  assert.equal(h.whereRow.visible, true);
  assert.ok(!h.node('new-session-tuning-warning').textContent.includes(handoffCore.LOCAL_ONLY_NOTE));
  h.pickServer();
  assert.equal(h.W.codeagentRemoteSelected(), true);
  const created = h.W.submitNewSession();
  await h.waitCreates(1);
  assert.deepEqual(h.creates[0].payload.opts.codeagentRemote, { target: 'me@build-server', dir: '~/work', command: 'codeagent' });
  h.creates[0].resolve({ id: 's2', kind: 'codeagent' });
  await created;
  assert.deepEqual(h.prefills, [['s2', prepared.draft]]);
});

// ---------------------------------------------------------------- 审查第 6 项：预填全过程发送次数为 0
// 网页圆桌里建「交给 CodeAgent」那段真实代码（renderer/web-roundtable-ui.js 的 createHandoffRunner 调用），点按钮就是 handoff.run。
function roundtableHandoff({ window, openNewSession, dataDir }) {
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'web-roundtable-ui.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = src.indexOf('const handoff = codeagentHandoff.createHandoffRunner({');
  const end = src.indexOf('\n    });', start) + '\n    });'.length;
  assert.ok(start > 0 && end > start, '找得到网页圆桌的交接代码');
  const env = { window, openNewSession, codeagentHandoff: handoffCore, memberOf: (table, id) => ({ name: id }), paint() {}, afterPaint: async () => {},
    require: name => (name === '../core/data-dir' ? { getHubDataDir: () => dataDir } : require(name)) };
  return new Function(...Object.keys(env), src.slice(start, end) + '\nreturn handoff;')(...Object.values(env));
}
// renderer/renderer.js 里「打开新建会话窗口」（交给网页圆桌的 openNewSession）和「建好后放草稿」（window.__hubPrefillDraft）两段真实代码。
function rendererPieces({ window, document, launchCenter, liveBoxes }) {
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'renderer.js'), 'utf8').replace(/\r\n/g, '\n');
  const openAt = src.indexOf('openNewSession: options => {');
  const openEnd = src.indexOf('\n      },', openAt) + '\n      }'.length;
  assert.ok(openAt > 0 && openEnd > openAt, '找得到 openNewSession');
  const openNewSession = new Function('window', 'document', 'launchCenter', 'return ' + src.slice(openAt + 'openNewSession: '.length, openEnd))(window, document, launchCenter);
  const fillAt = src.indexOf('window.__hubPrefillDraft = ');
  const fillEnd = src.indexOf('\n};', fillAt) + 3;
  assert.ok(fillAt > 0 && fillEnd > fillAt, '找得到 __hubPrefillDraft');
  const drafts = new Map();
  const env = { window, floatingInputDrafts: drafts,
    liveFloatingBar: id => (liveBoxes.has(id) ? { querySelector: () => liveBoxes.get(id) } : null),
    readContenteditablePlainText: box => box.text, replaceContenteditableText: (box, text) => { box.text = text; },
    saveFloatingInputDraft: (id, box) => drafts.set(id, box.text) };
  new Function(...Object.keys(env), src.slice(fillAt, fillEnd))(...Object.values(env));
  return { openNewSession, drafts };
}

test('「交给 CodeAgent」全过程（点按钮 → 打开新建会话窗口 → 点创建 → 预填）发送次数为 0，材料只进输入框（审查第 6 项）', async t => {
  const cases = [
    { label: '材料不长、输入框还没建好（先存草稿）', answerLength: 200, liveBox: false },
    { label: '材料较长写成本机文件、输入框已建好', answerLength: handoffCore.INLINE_LIMIT + 100, liveBox: true },
  ];
  for (const c of cases) {
    const h = loadController(t);
    const prompt = { value: '' };
    const initial = attachF1Created(h.window, prompt);
    const launchCenter = require('../renderer/launch-center-controller').createLaunchCenterController({ document: h.document, ipcRenderer: h.ipcRenderer,
      openSessionModal: options => h.W.openNewSessionModal(options), closeSessionModal: () => h.W.closeNewSessionModal() });
    const liveBoxes = new Map(c.liveBox ? [['n1', { text: '' }]] : []);
    const { openNewSession, drafts } = rendererPieces({ window: h.window, document: h.document, launchCenter, liveBoxes });
    const handoff = roundtableHandoff({ window: h.window, openNewSession, dataDir: tmpDataDir(t) });
    const table = roundtable(c.answerLength);
    // 点「交给 CodeAgent」：只打开窗口，不建会话、不发送
    const opened = await handoff.run('r1', { table, round: table.rounds[0] });
    assert.equal(opened.ok, true, c.label);
    assert.equal(h.menu().style.display, 'flex', `${c.label}：新建会话窗口已打开`);
    assert.equal(h.creates.length, 0, `${c.label}：点按钮本身不建会话`);
    // 用户在窗口里点「创建会话」
    const created = h.W.submitNewSession();
    await h.waitCreates(1);
    h.creates[0].resolve({ id: 'n1', kind: 'codeagent' });
    await created;
    // 材料进了新会话的输入框
    const filled = c.liveBox ? liveBoxes.get('n1').text : drafts.get('n1');
    assert.equal(filled, opened.draft, c.label);
    // 发送次数为 0：不走会话发送、不往终端写、不碰网页圆桌与 AI 网页，F1 也没有发初始指令
    const sends = [...h.calls.invoke, ...h.calls.send].map(([channel]) => channel)
      .filter(channel => /^(session:send-prompt|terminal-input)$|^web-roundtable:|^web-sessions:/.test(channel));
    assert.deepEqual(sends, [], c.label);
    assert.deepEqual(initial, [], c.label);
  }
});

// ---------------------------------------------------------------- 复审第 1 项补充：这次创建的配置在点「创建」时固定
// A 点了「创建会话」、停在「读取模型…」时，用户关掉窗口、打开 B，在 B 里换工具、工作目录、运行位置；A 接着建，只能按 A 点「创建」时的配置。
// 两种顺序各走一遍：B 换成 CodeAgent 再选服务器（工具和 A 相同、运行位置不同）；B 先选服务器再换成 Claude Code（工具不同）。
test('A 停在「读取模型」时关窗、打开 B 改工具 / 目录 / 运行位置：A 按 A 的配置建、拿 A 的材料，B 的窗口和选择不变，两边自动发送 0 次（复审第 1 项补充）', async t => {
  const sentChannels = h => [...h.calls.invoke, ...h.calls.send].map(([channel]) => channel)
    .filter(channel => /^(session:send-prompt|terminal-input)$|^web-roundtable:|^web-sessions:/.test(channel));
  const SERVER = { target: 'me@build-server', dir: '~/work', command: 'codeagent' };
  const cases = [
    { label: 'B 从 Claude Code 换成 CodeAgent，再选临时目录、服务器', open: { kind: 'claude', handoffDraft: '圆桌B的原文' },
      steps: ['kind:codeagent', 'workspace:scratch', 'server'], kind: 'codeagent', remote: true },
    { label: 'B 先选服务器，再换成 Claude Code、临时目录', open: 'short-handoff',
      steps: ['server', 'kind:claude', 'workspace:scratch'], kind: 'claude', remote: false },
  ];
  for (const c of cases) {
    const h = loadController(t, { launchButtons: true });
    const initial = attachF1Created(h.window, { value: '' });
    // 圆桌 A「交给 CodeAgent」：材料长、写成本机文件，只能建本机会话；工作目录是 A 的项目
    const longTable = roundtable(handoffCore.INLINE_LIMIT + 100);
    const a = await handoffCore.prepareHandoff({ table: longTable, round: longTable.rounds[0], memberName: id => id, dataDir: tmpDataDir(t) });
    assert.ok(a.file, '长材料写成了本机文件');
    h.W.openNewSessionModal({ ...handoffCore.newSessionOptions(a), workspace: { path: 'D:/proj/A', label: 'A' } });
    await h.settle();
    // 点「创建会话」，停在「读取模型…」（模型清单还没回来）
    const release = h.hold('codeagent:models');
    const mark = h.calls.invoke.length;
    const created = h.W.submitNewSession();
    await h.until(() => h.calls.invoke.slice(mark).some(([channel]) => channel === 'codeagent:models'), `${c.label}：A 停在读取模型`);
    assert.equal(h.node('new-session-submit').textContent, '读取模型…', c.label);
    // 用户关掉窗口，打开 B，改工具、工作目录、运行位置
    h.W.closeNewSessionModal();
    let bDraft;
    if (c.open === 'short-handoff') {
      const shortTable = roundtable(200);
      const b = await handoffCore.prepareHandoff({ table: shortTable, round: shortTable.rounds[0], memberName: id => id, dataDir: tmpDataDir(t) });
      h.W.openNewSessionModal(handoffCore.newSessionOptions(b));
      bDraft = b.draft;
    } else {
      h.W.openNewSessionModal(c.open);
      bDraft = c.open.handoffDraft;
    }
    for (const step of c.steps) {
      if (step === 'server') h.pickServer();
      else if (step.startsWith('kind:')) h.kindButton(step.slice('kind:'.length)).click();
      else h.workspaceButton(step.slice('workspace:'.length)).click();
    }
    const chosen = h.W.launchSnapshot();
    assert.deepEqual([chosen.kind, chosen.workspaceMode, h.W.codeagentRemoteSelected()], [c.kind, 'scratch', c.remote], `${c.label}：B 的选择已改好`);
    // A 的模型清单回来，A 接着建
    release();
    await h.waitCreates(1);
    const payload = h.creates[0].payload;
    assert.equal(payload.kind, 'codeagent', `${c.label}：A 按 A 的工具建`);
    assert.equal(payload.opts.cwd, 'D:/proj/A', `${c.label}：A 建在 A 的工作目录`);
    assert.equal(payload.opts.codeagentRemote, undefined, `${c.label}：A 的长材料只给本机会话，不跟着 B 去服务器`);
    assert.equal(payload.opts.codeagentRemoteRequired, undefined, c.label);
    h.creates[0].resolve({ id: 'sA', kind: 'codeagent' });
    assert.equal((await created).id, 'sA');
    assert.deepEqual(h.prefills, [['sA', a.draft]], `${c.label}：A 的会话只拿 A 的材料`);
    assert.deepEqual(h.rememberedKinds, ['codeagent'], `${c.label}：记住的是 A 用的工具`);
    assert.deepEqual(JSON.parse(h.localStorage.getItem('hub.launch.lastWorkspace.v1')), { mode: 'existing', workspace: { path: 'D:/proj/A', name: '' } },
      `${c.label}：记住的是 A 用的工作目录`);
    // B 的窗口和选择不变
    assert.equal(h.menu().style.display, 'flex', `${c.label}：B 的窗口还开着`);
    assert.equal(h.W.isSubmitting(), false, c.label);
    const after = h.W.launchSnapshot();
    assert.deepEqual([after.kind, after.workspaceMode, h.W.codeagentRemoteSelected()], [c.kind, 'scratch', c.remote], `${c.label}：B 的工具、目录、运行位置不变`);
    assert.equal(h.node('new-session-submit').textContent, '创建会话', `${c.label}：B 的按钮不带 A 的步骤文字`);
    assert.equal(h.node('new-session-error').textContent, '', c.label);
    assert.equal(h.node('new-session-progress').hidden, true, c.label);
    assert.deepEqual(sentChannels(h), [], `${c.label}：A 建好时两边都没有自动发送`);
    assert.deepEqual(initial, [], c.label);
    // B 照常建：用 B 的配置、拿 B 的材料
    const bCreated = h.W.submitNewSession();
    await h.waitCreates(2);
    const bPayload = h.creates[1].payload;
    assert.equal(bPayload.kind, c.kind, c.label);
    assert.equal(bPayload.opts.cwd, 'D:/work/scratch-1', c.label);
    assert.deepEqual(bPayload.opts.codeagentRemote, c.remote ? SERVER : undefined, c.label);
    h.creates[1].resolve({ id: 'sB', kind: c.kind });
    assert.equal((await bCreated).id, 'sB');
    assert.deepEqual(h.prefills, [['sA', a.draft], ['sB', bDraft]], `${c.label}：B 的会话拿 B 的材料`);
    assert.deepEqual(h.rememberedKinds, ['codeagent', c.kind], c.label);
    assert.equal(h.menu().style.display, 'none', c.label);
    assert.deepEqual(sentChannels(h), [], `${c.label}：两边都没有自动发送`);
    assert.deepEqual(initial, [], c.label);
  }
});

// 窗口没换的平常路径：按点「创建」时固定的那组建（模型清单晚到时在那组上核对），结果要和窗口自己核对后的选择一模一样。
// 两条核对是分开写的（settleCreatePlan / applyTuningMemory + paintTuning），这里防它们以后走岔。
test('窗口没换、模型清单晚到：按固定的那组核对后建的参数，与窗口核对后的 tuningOpts() 一致，记下的也是核对后的（复审第 1 项补充）', async t => {
  const plain = value => JSON.parse(JSON.stringify(value));
  // 本仓库是公司版（community-edition.json target=company）：Claude Code 走模型卡，卡要等「自有 API」设置读到才有。
  const companyClaude = { ok: true, proxy: { state: 'running' }, providers: { claude: { backend: 'proxy', model: 'card-a',
    companyModels: [{ id: 'card-a', label: '卡片 A' }, { id: 'card-b', label: '卡片 B' }] } } };
  const cases = [
    { label: 'Claude Code：卡片要等设置读到才有；上次选的模型套回后仍以选中的卡为准，MCP 沿用上次',
      kind: 'claude', catalog: 'company-api:get', replies: { 'company-api:get': companyClaude },
      tuning: { claude: { model: 'card-b', modelTouchedByUser: true, mcpProfile: 'browser' } },
      expect: { model: 'card-a', mcpProfile: 'browser' }, modelLabel: '卡片 A', saved: ['card-a', true, 'browser'] },
    // Hub 默认模型存成带 w3/ 前缀、大小写不同的写法：只有按 Hub 默认模型认（codeagentHubDefaultOption）才对得上清单里那一项。
    { label: 'CodeAgent：Hub 默认模型要等这个号的清单到了才能选上',
      kind: 'codeagent', catalog: 'codeagent:models', tuning: {},
      replies: { 'get-hub-config': { defaultModels: { codeagent: 'W3/GLM-Test' } },
        'codeagent:models': { options: [{ id: 'ds-test', label: 'DS 测试' }, { id: 'glm-test', label: 'GLM 测试' }], defaultModel: 'ds-test' } },
      expect: { model: 'glm-test', codeagentModelPick: false }, modelLabel: 'GLM 测试', saved: null },
  ];
  for (const c of cases) {
    const h = loadController(t, { launchButtons: true, replies: c.replies });
    h.localStorage.setItem('hub.launch.lastTuning.v1', JSON.stringify(c.tuning));
    const records = [];
    h.window.addEventListener('launch-center:created', event => records.push(event.detail.record));
    // 清单还没回来就点「创建会话」
    const release = h.hold(c.catalog);
    h.W.openNewSessionModal({ kind: c.kind });
    const created = h.W.submitNewSession();
    await h.until(() => h.node('new-session-submit').textContent === '读取模型…', `${c.label}：停在读取模型`);
    release();
    await h.waitCreates(1);
    const { cwd, workspaceLabel, workspaceDraft, createRequestId, ...sent } = h.creates[0].payload.opts;
    assert.ok(cwd && createRequestId, c.label);
    for (const [key, value] of Object.entries(c.expect)) assert.equal(sent[key], value, `${c.label}：${key}`);
    assert.deepEqual(plain(sent), plain(h.W.tuningOpts()), `${c.label}：与窗口核对后的选择一致`);
    h.creates[0].resolve({ id: 's1', kind: c.kind });
    assert.equal((await created).id, 's1');
    assert.equal(records.length, 1, c.label);
    assert.equal(records[0].model, c.expect.model, `${c.label}：F1 记下实际用的模型`);
    assert.equal(records[0].modelLabel, c.modelLabel, c.label);
    if (c.saved) {
      const saved = JSON.parse(h.localStorage.getItem('hub.launch.lastTuning.v1'))[c.kind];
      assert.deepEqual([saved.model, saved.modelTouchedByUser, saved.mcpProfile], c.saved, `${c.label}：记下的是核对后的`);
    }
  }
});

// ---------------------------------------------------------------- 复审第 1 项补充（二）：A 建成时写回的默认值、清的预选，不改已经开着的 B
// A 建成会把这次的权限档、工作区守卫勾选写回「默认」（下次打开沿用）。B 在 A 建成前就打开了、显示的是打开时的默认：
// A 建成后 B 什么都没改，点创建时显示的和建出来的都得是 B 自己那一档（复审 P1：以前 B 每次读默认值，会按 A 写回的档建）。
const PERMISSION_UI = ['new-session-permission-field', 'new-session-permission', 'new-session-permission-desc',
  'new-session-workspace-guard', 'new-session-workspace-guard-field', 'new-session-workspace-guard-input', 'new-session-workspace-guard-note'];
test('A 改了权限（Claude Code 还勾了工作区守卫）后停在读取模型，关窗开 B 不改：A 建成写回默认，B 点创建时显示的和建出来的仍是 B 自己的（复审第 1 项补充 P1）', async t => {
  const cases = [
    { label: 'CodeAgent：A 选「完全放行」', kind: 'codeagent', catalog: 'codeagent:models', aPermission: 'bypassPermissions', aGuard: false },
    { label: 'Claude Code：A 选「编辑前确认」并勾上工作区守卫', kind: 'claude', catalog: 'company-api:get', aPermission: 'acceptEdits', aGuard: true },
  ];
  for (const c of cases) {
    const h = loadController(t, { extraNodes: PERMISSION_UI });
    // 「完全放行」的风险这台电脑上确认过，选它不再弹确认框。
    h.localStorage.setItem('hub.launch.permissionBypassAck.v1', '1');
    const permission = h.node('new-session-permission'), guard = h.node('new-session-workspace-guard-input');
    h.W.openNewSessionModal({ kind: c.kind });
    await h.settle();
    const productDefault = permission.value;
    assert.ok(productDefault && productDefault !== c.aPermission, `${c.label}：起点是另一档（${productDefault}）`);
    await h.change('new-session-permission', c.aPermission);
    if (c.aGuard) await h.toggle('new-session-workspace-guard-input', true);
    assert.deepEqual([permission.value, guard.checked], [c.aPermission, c.aGuard], `${c.label}：A 窗口里显示的是 A 选的`);
    // A 点「创建会话」，停在「读取模型…」
    const release = h.hold(c.catalog);
    const created = h.W.submitNewSession();
    await h.until(() => h.node('new-session-submit').textContent === '读取模型…', `${c.label}：A 停在读取模型`);
    // 关窗，打开 B，什么都不改
    h.W.closeNewSessionModal();
    h.W.openNewSessionModal({ kind: c.kind });
    const shownB = [permission.value, guard.checked];
    assert.deepEqual(shownB, [productDefault, false], `${c.label}：B 显示的是打开时的默认档、没勾守卫`);
    const desc = h.node('new-session-permission-desc'), shownDesc = desc.textContent;
    assert.match(shownDesc, /^默认：/, `${c.label}：B 的权限说明是「默认：…」`);
    // A 接着建：按 A 选的建，并照常写回默认
    release();
    await h.waitCreates(1);
    assert.equal(h.creates[0].payload.opts.permissionMode, c.aPermission, c.label);
    assert.equal(!!h.creates[0].payload.opts.workspaceGuard, c.aGuard, c.label);
    h.creates[0].resolve({ id: 'sA', kind: c.kind });
    assert.equal((await created).id, 'sA');
    assert.equal(JSON.parse(h.localStorage.getItem('hub.launch.lastPermissionMode.v1') || '{}')[c.kind], c.aPermission, `${c.label}：A 照常把权限写回默认`);
    if (c.aGuard) assert.equal(h.localStorage.getItem('hub.launch.workspaceGuard.v1'), '1', `${c.label}：A 照常把守卫勾选写回`);
    // B 点创建：点下去时显示的、建出来的，都和 B 打开时看到的一样
    const bCreated = h.W.submitNewSession();
    await h.waitCreates(2);
    assert.deepEqual([permission.value, guard.checked], shownB, `${c.label}：B 点创建时显示的还是自己的`);
    assert.equal(desc.textContent, shownDesc, `${c.label}：B 的权限说明也没变成「本次改为…」`);
    assert.equal(h.creates[1].payload.opts.permissionMode, shownB[0], `${c.label}：B 建出来的权限 = B 显示的`);
    assert.equal(!!h.creates[1].payload.opts.workspaceGuard, shownB[1], `${c.label}：B 建出来的守卫 = B 显示的`);
    h.creates[1].resolve({ id: 'sB', kind: c.kind });
    assert.equal((await bCreated).id, 'sB');
    // 之后新开的窗口才沿用最近一次建成写回的默认（B 建成写回的是 B 那一档）
    h.W.openNewSessionModal({ kind: c.kind });
    assert.equal(permission.value, shownB[0], c.label);
  }
});

// 负责人预选（renderer/launch-center-lead-picker.js）：A 作为负责人甲的成员建，「加入负责人团队…」这一步要等；
// 期间关窗、从负责人乙「创建子会话…」打开 B。A 挂完不能清掉 B 的预选——B 的负责人列表晚到、下拉重画后也还选着乙，B 建成挂到乙名下。
const LEAD_UI = ['new-session-lead', 'new-session-lead-task', 'new-session-lead-note', 'new-session-lead-section'];
test('A 挂到负责人甲时关窗、B 预选负责人乙：A 挂完再核对窗口，不清 B 的预选；B 的列表晚到也还选着乙，B 挂到乙名下（复审第 1 项补充）', async t => {
  const h = loadController(t, { extraNodes: LEAD_UI, replies: { 'team:lead-options': { ok: true,
    result: [{ sid: 'lead-a', title: '负责人甲', members: 2 }, { sid: 'lead-b', title: '负责人乙', members: 1 }] } } });
  const picker = require('../renderer/launch-center-lead-picker').createLaunchLeadPicker({ document: h.document, ipcRenderer: h.ipcRenderer });
  h.window.LaunchLeadPicker = picker;
  const leadSelect = h.node('new-session-lead');
  const attaches = () => h.calls.invoke.filter(([channel]) => channel === 'team:attach-member').map(([, payload]) => [payload.leadSid, payload.sessionId]);
  // 负责人列表回得慢：B 打开后、A 挂完之后才到
  const releaseLeads = h.hold('team:lead-options');
  // A：从负责人甲「创建子会话…」进来，点「创建会话」
  h.W.openNewSessionModal({ kind: 'codeagent', leadSid: 'lead-a' });
  assert.equal(leadSelect.value, 'lead-a');
  const releaseAttach = h.hold('team:attach-member');
  const created = h.W.submitNewSession();
  await h.waitCreates(1);
  assert.equal(h.creates[0].payload.opts.hubTeamMember, true, 'A 按成员建');
  h.creates[0].resolve({ id: 'sA', kind: 'codeagent' });
  // A 停在「加入负责人团队…」：挂接调用已发出、还没回（此刻窗口还是 A 的，只在调用前核对窗口不够）
  await h.until(() => attaches().length === 1, 'A 开始挂接');
  assert.equal(h.node('new-session-submit').textContent, '加入负责人团队…');
  // 用户关窗，从负责人乙「创建子会话…」打开 B
  h.W.closeNewSessionModal();
  h.W.openNewSessionModal({ kind: 'codeagent', leadSid: 'lead-b' });
  assert.equal(leadSelect.value, 'lead-b');
  // A 挂完
  releaseAttach();
  assert.equal((await created).id, 'sA');
  // B 的负责人列表这时才到，下拉按记下的预选重画
  releaseLeads();
  await h.settle();
  assert.equal(leadSelect.value, 'lead-b', 'A 挂完没清掉 B 预选的负责人');
  assert.deepEqual(picker.selection(), { leadSid: 'lead-b', task: '' });
  // B 建成，挂到负责人乙
  const bCreated = h.W.submitNewSession();
  await h.waitCreates(2);
  assert.equal(h.creates[1].payload.opts.hubTeamMember, true, 'B 按成员建');
  h.creates[1].resolve({ id: 'sB', kind: 'codeagent' });
  assert.equal((await bCreated).id, 'sB');
  assert.deepEqual(attaches(), [['lead-a', 'sA'], ['lead-b', 'sB']]);
  // 窗口没换的那一次（B 自己）挂完照旧清掉预选：再重画就回到「无（独立会话）」
  await picker.refresh();
  assert.equal(leadSelect.value, '', 'B 自己挂完清预选（原有行为）');
});

// ---------------------------------------------------------------- 与 v5.6.338 任务模式合并后：任务档、外接工具、思考档、原生档也随点「创建」一起固定
test('A 选精简停在读取模型，关窗开 B：A 在途时 B 改不了任务档，A 按精简建（任务档、外接工具、思考档都是 A 的）；A 建完 B 改标准、再改原生建的是只带任务档的原生终端（合并 338、342）', async t => {
  const h = loadController(t, { f1: true, replies: { 'codeagent:models': { options: [{ id: 'ds-test', label: 'DS 测试' }], defaultModel: 'ds-test' } } });
  const release = h.hold('codeagent:models');
  h.W.openNewSessionModal({ kind: 'codeagent' });
  h.W.selectTaskMode('lean');
  const lean = h.W.tuningOpts();
  assert.equal(lean.taskMode, 'lean', '窗口里选了精简');
  assert.equal(lean.codeagentTools, 'none', '精简默认不加载外接工具');
  const createdA = h.W.submitNewSession();
  await h.until(() => h.node('new-session-submit').textContent === '读取模型…', 'A 停在读取模型');
  // A 还在等：关窗、重开成 B。v5.6.342 起 A 在途时窗口的选项锁住（审查 P1-1），B 这时改不了任务档
  h.W.openNewSessionModal({ kind: 'codeagent' });
  h.W.selectTaskMode('standard');
  assert.notEqual(h.W.tuningOpts().taskMode, 'standard', 'A 在途时任务档锁住');
  release();
  await h.waitCreates(1);
  const { cwd, workspaceLabel, workspaceDraft, createRequestId, ...sentA } = h.creates[0].payload.opts;
  assert.equal(sentA.taskMode, 'lean', 'A 按点创建时的精简建');
  assert.equal(sentA.codeagentTools, 'none', 'A 的外接工具按精简');
  assert.equal(sentA.effort, lean.effort, 'A 的思考档按点创建时的那档');
  h.creates[0].resolve({ id: 'sA', kind: 'codeagent' });
  assert.equal((await createdA).id, 'sA');
  // A 建完放开：B 改成标准，按标准的默认
  h.W.selectTaskMode('standard');
  const standard = h.W.tuningOpts();
  assert.equal(standard.taskMode, 'standard');
  assert.equal(standard.codeagentTools, 'all', '标准默认加载外接工具');
  // B 改选原生：只带任务档，不带模型、外接工具、负责人等配置
  h.W.selectTaskMode('native');
  assert.deepEqual(JSON.parse(JSON.stringify(h.W.tuningOpts())), { taskMode: 'native' });
  const createdB = h.W.submitNewSession();
  await h.waitCreates(2);
  const { cwd: cwdB, workspaceLabel: labelB, workspaceDraft: draftB, createRequestId: idB, ...sentB } = h.creates[1].payload.opts;
  assert.ok(cwdB && idB);
  assert.deepEqual(sentB, { taskMode: 'native' }, '原生终端只带任务档');
  h.creates[1].resolve({ id: 'sB', kind: 'codeagent' });
  assert.equal((await createdB).id, 'sB');
});

// 12-16 合 v5.6.342 时定因：342 重开窗口不再清「提交中」（防重复建，审查 P1-1），lite 的提交收尾又只在窗口没换过时清，
// 两者叠起来，创建途中关窗再开，这次建完后「提交中」永远不清，新窗口点「创建」一直没反应。
test('创建途中关窗再开（普通新建，不带交接）：上一次建完后新窗口点「创建」能建出会话（合 342 死锁回归）', async t => {
  const h = loadController(t);
  h.W.openNewSessionModal({ kind: 'claude' });
  const a = h.W.submitNewSession();
  await h.waitCreates(1);
  h.W.closeNewSessionModal();
  h.W.openNewSessionModal({ kind: 'claude' });
  assert.equal(h.W.isSubmitting(), true, '上一次还在途：新窗口照旧显示进行中');
  h.creates[0].resolve({ id: 's1', kind: 'claude' });
  assert.equal((await a).id, 's1');
  assert.equal(h.W.isSubmitting(), false, '上一次建完放开「提交中」');
  assert.equal(h.W.isBusy(), false, 'F1 启动锁看的忙状态也放开');
  assert.equal(h.node('new-session-submit').textContent, '创建会话', '按钮复原');
  const b = h.W.submitNewSession();
  await h.waitCreates(2);
  h.creates[1].resolve({ id: 's2', kind: 'claude' });
  assert.equal((await b).id, 's2');
});

// 12-16 合 344 审查 P1：344 的冻结指令按「文本相同」判断要不要清面板，B 窗口里写了和 A 一字不差的指令，A 建成时会被清掉。
test('A 冻结了初始指令后关窗，B 窗口写了一样的指令：A 建成只给 A 发，B 框里的不被清（合 344 审查 P1）', () => {
  const listeners = [];
  const window = { addEventListener: (type, fn) => { if (type === 'launch-center:created') listeners.push(fn); } };
  for (const [label, bText] of [['一字不差', '请总结这轮讨论'], ['前后带空格', ' 请总结这轮讨论 '], ['不一样', '下一条']]) {
    listeners.length = 0;
    const prompt = { value: bText };
    const state = { createdCount: 0, panelGen: 2, sentPrompt: { text: '请总结这轮讨论', gen: 1, kind: 'codeagent' } };
    const sent = attachF1Created(window, prompt, state);
    listeners[0]({ detail: { session: { id: 'sA', kind: 'codeagent' }, record: { kind: 'codeagent' }, staleWindow: true } });
    assert.deepEqual(sent, [['sA', '请总结这轮讨论']], `${label}：A 收到自己点创建时的指令`);
    assert.equal(prompt.value, bText, `${label}：B 框里的不被清`);
  }
  // 窗口没换（建成时面板已关、panelGen 已变）：照常清
  listeners.length = 0;
  const prompt = { value: '请总结这轮讨论' };
  const sent = attachF1Created(window, prompt, { createdCount: 0, panelGen: 2, sentPrompt: { text: '请总结这轮讨论', gen: 1, kind: 'codeagent' } });
  listeners[0]({ detail: { session: { id: 'sA', kind: 'codeagent' }, record: { kind: 'codeagent' }, staleWindow: false } });
  assert.deepEqual(sent, [['sA', '请总结这轮讨论']]);
  assert.equal(prompt.value, '', '窗口没换：清掉这次的指令');
});
