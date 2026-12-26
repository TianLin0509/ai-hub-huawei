'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const rendererFile = path.join(__dirname, '..', 'renderer', 'renderer.js');
const source = fs.readFileSync(rendererFile, 'utf8');
const rendererRequire = createRequire(rendererFile);
const aiKinds = require('../core/ai-kinds');
const runtime = require('../core/session-runtime-truth');

function aiKindsImport(code) {
  const match = code.match(/const\s*\{([^}]+)\}\s*=\s*require\(['"]\.\.\/core\/ai-kinds(?:\.js)?['"]\);/);
  assert.ok(match, 'renderer must explicitly import its ai-kinds bindings');
  return { statement: match[0], bindings: match[1].split(',').map(part => part.trim()).filter(Boolean) };
}

// V8 parses the complete renderer; the export-name check deliberately has no parser dependency.
// It covers bare ai-kinds export references, including constants; property accesses and literal text are excluded.
function checkAiKindsImports(code) {
  new vm.Script(code, { filename: 'renderer.js' });
  const { statement, bindings } = aiKindsImport(code);
  const imported = new Set();
  for (const binding of bindings) {
    const [exported, local = exported] = binding.split(':').map(part => part.trim());
    assert.ok(Object.hasOwn(aiKinds, exported), `ai-kinds does not export ${exported}`);
    imported.add(local);
  }
  const executable = code.replace(statement, '').replace(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, ' ');
  for (const exported of Object.keys(aiKinds)) {
    const reference = new RegExp(`(?<![\\w$.])${exported}\\b(?!\\s*:)`);
    if (reference.test(executable)) assert.ok(imported.has(exported), `ai-kinds export ${exported} is used without an import`);
  }
}

function functionSource(code, name, indent = '') {
  const match = code.match(new RegExp(`^${indent}function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^${indent}\\}`, 'm'));
  assert.ok(match, `missing renderer function ${name}`);
  new vm.Script(`(${match[0]})`);
  return match[0];
}

function sendFixture({ code = source, kind = 'codeagent', text = '普通消息', paneOptimistic = true, purpose, skill = null, splitPane = false, result = { ok: true }, account = '', recovery = false, commands = [], wake = 'ok', live = null } = {}) {
  const sessionId = 'test-session';
  const session = { id: sessionId, kind, agentRuntime: 'pty', status: 'idle', createdAt: 1000, codeagentPoolAccount: account, ...(purpose ? { purpose } : {}) };
  const saved = new Map(), storage = { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key) };
  const calls = { ipc: [], cards: [], waiting: [], bursts: [], working: [], observations: [], toasts: [], warnings: [], views: [], recoveries: [] };
  const inputBox = { text, skill, focus() {}, querySelector: () => inputBox.skill ? { dataset: { codeagentSkill: inputBox.skill.name, installedAt: String(inputBox.skill.installedAt || 0) } } : null };
  const bar = { dataset: { sessionId } };
  bar._codeagentSkills = { open: () => calls.views.push('hub-skills'), isCommand: text => require('../renderer/composer-codeagent-skills').commandName(text, commands) };
  bar.querySelector = () => ({ model: true });
  if (recovery) bar._codeagentInputRecovery = { show: (value, retry) => calls.recoveries.push({ value, retry }), submitted() {} };
  const mount = (cardText, cardKind, receipt, route) => {
    const card = { dataset: { optimistic: 'true', sessionId }, remove() { this.removed = true; } };
    calls.cards.push({ text: cardText, kind: cardKind, receipt, route, card });
    return card;
  };
  const context = vm.createContext({ focusAfterSend() {},
    require: name => recovery && name === './composer-codeagent-input' ? { ...rendererRequire(name), restoreRecoveredPrompt: (box, value, options) => { box.text = box.text + (box.text ? '\n\n' : '') + value.text; box.skill ||= value.skill; options.onChange(); } } : rendererRequire(name),
    localStorage: storage,
    turnCardRenderer: { markUserStopped: (_sid, card) => { if (card) card.dataset.stopped = 'true'; }, latestUserCard: () => null },
    document: { querySelectorAll: () => [bar] }, window: {}, updateFloatingPromptReceipt() {}, reportFloatingSendFailure() {},
    modelUi: { showModelPicker: () => calls.views.push('hub-model') },
    sessionId, sessions: new Map([[sessionId, session]]), inputBox, inputHistory: null,
    terminal: { scrollToBottom() {}, focus() {} }, bar, currentView: 'card',
    pane: { isCard: () => true, ...(splitPane ? { openTerminal: () => calls.views.push('split-pty') } : {}), ...(paneOptimistic ? { optimistic: (text, kind, receipt) => mount(text, kind, receipt, 'pane') } : {}) },
    activeSessionId: sessionId, selectSession: async id => calls.views.push(id), applyViewMode: mode => calls.views.push(mode), openMainBackstage: async () => { calls.views.push('pty'); return { ok: true }; },
    mountOptimisticUserCard: (_sessionId, text, kind, receipt) => mount(text, kind, receipt, 'fallback'),
    readContenteditablePlainText: box => box.text,
    replaceContenteditableText: (box, value) => { box.text = value; box.skill = null; },
    clearFloatingInputDraft() {}, saveFloatingInputDraft() {}, clearFloatingInputStuck() {},
    awaitDormantWakeForSend: async () => (typeof wake === 'function' ? wake() : wake),
    liveComposerFor: (_sid, box, b, sess) => live || { inputBox: box, bar: b, session: sess },
    commandFeedbackSequence: 0, commandFeedback: { clear() {}, show() {} },
    getSessionRuntimeTruth: runtime.getSessionRuntimeTruth,
    RUNTIME_RUNNING: runtime.RUNTIME_RUNNING, RUNTIME_STARTING: runtime.RUNTIME_STARTING, CONFIDENCE_SEMANTIC: runtime.CONFIDENCE_SEMANTIC,
    clearSessionWaitingState: id => calls.waiting.push(id),
    armPtyBurstFallback: id => calls.bursts.push(id),
    markCodexCardWorking: id => calls.working.push(id), notePtyTurnBoundary() {}, scheduleSessionListRender() {},
    observeSessionRuntime: (target, observation) => { calls.observations.push(observation); return runtime.applySessionRuntimeObservation(target, observation); },
    floatingInputDrafts: new Map(), floatingPromptDeliveries: new Map(),
    beginPromptDelivery: id => ({ clientSubmissionId: id, status: 'pending' }),
    ipcRenderer: { invoke: async (channel, payload) => { calls.ipc.push({ channel, payload }); return typeof result === 'function' ? result(channel, payload) : result; } },
    showToast: (text, level) => calls.toasts.push({ text, level }),
    console: { warn: (...args) => calls.warnings.push(args) },
  });
  // Execute the actual imports and sendInput source, not a duplicate of its classification/receipt expressions.
  const helpers = ['isTranscriptCliKind', 'isDshCliSession', 'isLegacyDeepSeekSession', 'isClaudeRuntimeSession', 'unmarkCardResent']
    .map(name => functionSource(code, name)).join('\n');
  const nativeImport = code.match(/^const \{ isNativeAgent \} = require\('\.\.\/core\/native-agent-runtime\.js'\);/m);
  assert.ok(nativeImport);
  const sendInput = vm.runInContext(`${aiKindsImport(code).statement}\n${nativeImport[0]}\n${helpers}\n${functionSource(code, 'openCodeAgentSkillsMenu')}\n${functionSource(code, 'sendInput', '  ')}\nsendInput`, context);
  return { sendInput, calls, session, inputBox, bar, storage, context };
}

function waitFixture(t, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100 });
  const stripModule = require('../renderer/composer-resend-strip');
  const doc = { createElement: () => ({
    children: [], listeners: {}, dataset: {}, hidden: false, attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; },
    append(...nodes) { this.children.push(...nodes); },
    insertBefore(child, next) {
      this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, child);
      child.remove = () => this.children.splice(this.children.indexOf(child), 1);
    },
    get childElementCount() { return this.children.length; },
    get lastElementChild() { return this.children.at(-1); },
    addEventListener(k, fn) { this.listeners[k] = fn; },
  }) };
  const submitted = [];
  const f = sendFixture({ ...options, result: () => new Promise(resolve => submitted.push(resolve)) });
  f.context.Date = Date;
  const key = f.session.id;
  const bars = f.context.document.querySelectorAll();
  const store = new Map();
  const waits = stripModule.createSendWaits?.(id => {
    for (const b of bars) if (b.dataset.sessionId === id) b._resendStrip.refresh();
  });
  function mount(bar, extra = {}) {
    bar.append = () => {};
    bar._resendStrip = stripModule.createResendStrip(doc, bar, {
      key: bar.dataset.sessionId, store, waits, resend: () => assert.fail('cannot resend while waiting'), ...extra,
    });
    return bar._resendStrip.element;
  }
  const strip = mount(f.bar);
  return { ...f, key, strip, mount, bars, waits, submitted, store, doc };
}

for (const reason of ['请求超时', require('../core/session-warning').NO_REPLY, 'CodeAgent 没有确认开始处理。为防止重复执行，请核对后台记录再继续。']) {
  test(`#171 卡片待核对只留一个换工具入口，原文只作草稿，不重发：${reason}`, async t => {
    const text = '帮我写个脚本\n保留输入格式。';
    const f = waitFixture(t, { text });
    f.inputBox.closest = () => f.bar;
    const modals = [];
    Object.assign(f.session, { codeagentRunMode: 'serve', runtimeBackend: 'acp', agentRuntime: 'native', cwd: 'D:\\work\\demo' });
    Object.assign(f.context, { reviewToggle: f.doc.createElement('button'),
      createCodexNativeControls: opts => require('../renderer/codex-native-controls').createCodexNativeControls({ ...opts, document: f.doc }) });
    f.context.window.WorkspaceController = { openNewSessionModal: opts => modals.push(opts) };
    // 走实际输入栏接线，包含已被待核对条接管时的失败回执处理。
    const start = source.indexOf('  const codexControls = createCodexNativeControls(');
    const controls = vm.runInContext(source.slice(source.indexOf('function reportFloatingSendFailure('), source.indexOf('window.__hubPrefillDraft = ')) +
      source.slice(start, source.indexOf('  bar.append(codexControls.element)', start)) + '\ncodexControls', f.context);
    t.after(() => controls.dispose());
    f.sendInput();
    await new Promise(setImmediate);
    const id = f.calls.ipc[0].payload.clientSubmissionId;
    f.inputBox.text = '正在写的下一句';
    const submission = { id, status: 'unknown', error: reason };
    f.session.nativeRuntime = { epoch: 1, turnId: 't', state: 'unknown', submission,
      connection: reason === '请求超时' ? 'disconnected' : 'connected',
      liteWatch: { phase: 'stuck', since: 1 }, ...(reason.includes('没有确认开始处理') ? { receiptTurn: { id: 't', epoch: 1 } } : {}) };
    controls.update(f.session);
    f.submitted[0]({ ok: false, message: reason, unconfirmed: reason === require('../core/session-warning').NO_REPLY });
    await new Promise(setImmediate);
    controls.update({ ...f.session, nativeActionError: reason });
    const warnings = () => controls.element.children.filter(row => /is-warn|is-error/.test(row.className)).length + Number(!f.strip.hidden);
    const buttons = () => controls.element.children.flatMap(row => row.children.find(c => c.className === 'native-strip-actions')?.children || []);
    assert.equal(warnings(), 1);
    assert.equal(f.calls.toasts.length, 0);
    const alt = buttons().filter(b => b.textContent === '改用 Claude Code 继续');
    assert.equal(alt.length, 1);
    assert.equal(modals.length, 0);
    alt[0].listeners.click();
    assert.equal(modals.length, 1);
    assert.equal(modals[0].handoffDraft, text);
    assert.equal(modals[0].kind, 'claude');
    assert.equal(modals[0].workspace.path, f.session.cwd);
    assert.equal(warnings(), 1);
    buttons().find(b => b.textContent === '×').listeners.click();
    controls.update(f.session);
    assert.equal(warnings(), 0);
    assert.equal(f.inputBox.text, '正在写的下一句');
    assert.equal(submission.status, 'unknown');
    assert.deepEqual(f.calls.ipc.map(c => c.channel), ['session:send-prompt']);
    // 重建输入栏时旧回执已被后一次发送替换，只能按本会话的提交编号找用户原文。
    f.context.sessionSplit = null;
    f.context.window._sessionTurns = new Map([
      ['u', { role: 'user', clientSubmissionId: 'old', text: '之前的原文' }],
      ['a', { role: 'assistant', clientSubmissionId: 'old', text: '不是原文' }],
      ['g', { role: 'user', clientSubmissionId: 'guarded', text: '只读会话原文' }],
    ]);
    const repaint = (id, readOnly = false) => {
      controls.update({ ...f.session, readOnly, nativeRuntime: { ...f.session.nativeRuntime, submission: { ...submission, id } } });
      return buttons().find(b => b.textContent === '改用 Claude Code 继续');
    };
    assert.equal(repaint('other'), undefined);
    assert.equal(repaint('guarded', true), undefined);
    t.mock.timers.tick(1500);
    repaint('old').listeners.click();
    assert.equal(modals[1].handoffDraft, '之前的原文');
    assert.deepEqual(f.calls.ipc.map(c => c.channel), ['session:send-prompt']);
  });
}

test('普通终端延迟提交，1 秒才提示，等待期间不提供重发，终端提交只有一次', async t => {
  const f = waitFixture(t);
  f.sendInput();
  await new Promise(setImmediate);
  assert.equal(f.submitted.length, 1);
  f.inputBox.text = '我正在写第二条';
  t.mock.timers.tick(999);
  assert.equal(f.strip.hidden, true);
  t.mock.timers.tick(1);
  assert.equal(f.strip.hidden, false, '满一秒仍没有发送提示');
  assert.match(f.strip.children[0].textContent, /^正在发送/);
  assert.equal(f.strip.children[1].hidden, true);
  assert.equal(f.strip.attrs.role, 'status');
  assert.equal(f.store.size, 0);
  t.mock.timers.tick(9000);
  assert.equal(f.strip.hidden, false);
  t.mock.timers.tick(2876);
  f.submitted[0]({ ok: true });
  await new Promise(setImmediate);
  assert.equal(f.strip.hidden, true);
  assert.equal(f.inputBox.text, '我正在写第二条');
  assert.equal(f.calls.ipc.length, 1);
});

test('终端 15 秒未确认到 18 秒收到回执，提示不断档，只能查看后台', async t => {
  const f = waitFixture(t);
  let views = 0;
  const strip = f.mount(f.bar, { openBackstage: () => views++ });
  Object.assign(f.context, { composerWaits: f.waits, composerResendPending: f.store,
    applyPromptReceipt: require('../renderer/prompt-delivery-state').applyPromptReceipt, paintNativePromptReceipts() {} });
  const receive = vm.runInContext('(' + functionSource(source, 'updateFloatingPromptReceipt') + ')', f.context);
  f.sendInput();
  await new Promise(setImmediate);
  const clientSubmissionId = f.calls.ipc[0].payload.clientSubmissionId;
  const receipt = { sessionId: f.key, clientSubmissionId };
  f.inputBox.text = '保留草稿';
  t.mock.timers.tick(15000);
  assert.match(strip.children[0].textContent, /^正在发送/);
  receive({ ...receipt, status: 'unconfirmed' });
  f.submitted[0]({ ok: true, sendStatus: 'stuck', enterAttempts: 2 });
  await new Promise(setImmediate);
  assert.equal(strip.hidden, false);
  assert.equal(strip.children[0].textContent, '还没收到确认，可能仍在处理，可先查看后台');
  assert.equal(strip.children[1].hidden, true);
  assert.equal(strip.children[3].hidden, false);
  strip.children[3].listeners.click();
  assert.equal(views, 1);
  t.mock.timers.tick(2999);
  receive({ ...receipt, clientSubmissionId: 'older', status: 'confirmed' });
  assert.equal(strip.hidden, false);
  t.mock.timers.tick(1);
  receive({ ...receipt, status: 'confirmed' });
  assert.equal(strip.hidden, true);
  assert.equal(f.inputBox.text, '保留草稿');
  assert.equal(f.calls.ipc.length, 1);
  assert.equal(f.store.size, 0);
});

test('回执没来但这一轮已回答，提示收起，不因提交返回或重复事件再出现', t => {
  const f = waitFixture(t);
  const finish = f.bar._resendStrip.waitFor('one');
  const started = Date.now();
  t.mock.timers.tick(15000);
  finish({ ok: true, sendStatus: 'stuck' });
  assert.equal(f.strip.hidden, false);
  f.waits.progress('other', Date.now());
  f.waits.progress(f.key, started - 1);
  assert.equal(f.strip.hidden, false, '旧轮次和别的会话不能清当前消息');
  f.waits.progress(f.key, Date.now());
  assert.equal(f.strip.hidden, true);
  const early = f.bar._resendStrip.waitFor('two');
  t.mock.timers.tick(1001);
  f.waits.progress(f.key, Date.now());
  assert.equal(f.strip.hidden, true);
  early({ ok: true, sendStatus: 'stuck' });
  t.mock.timers.tick(2000);
  assert.equal(f.strip.hidden, true);
  assert.equal(f.calls.ipc.length, 0);
});

test('连续两次处理但没回执才抑制同会话的未确认提示，迟到的确认打断连续计数', t => {
  const f = waitFixture(t);
  const miss = id => {
    const done = f.bar._resendStrip.waitFor(id);
    t.mock.timers.tick(15000);
    done({ ok: true, sendStatus: 'stuck' });
  };
  miss('a');
  f.waits.progress(f.key, Date.now());
  f.waits.progress(f.key, Date.now());
  miss('b');
  assert.equal(f.strip.hidden, false, '一轮处理只计一次');
  f.waits.progress(f.key, Date.now());
  f.waits.finish(f.key, 'b', 'confirmed');
  miss('c');
  assert.equal(f.strip.hidden, false);
  f.waits.progress(f.key, Date.now());
  miss('d');
  assert.equal(f.strip.hidden, false);
  f.waits.progress(f.key, Date.now());
  miss('e');
  assert.equal(f.strip.hidden, true);
  f.waits.finish(f.key, 'e', 'confirmed');
  miss('after-late');
  assert.equal(f.strip.hidden, false);
  const other = { dataset: { sessionId: 'other' } };
  f.bars.push(other);
  const strip = f.mount(other);
  const done = other._resendStrip.waitFor('e');
  t.mock.timers.tick(15000);
  done({ ok: true, sendStatus: 'stuck' });
  assert.equal(strip.hidden, false);
  f.waits.drop(f.key);
  miss('fresh');
  assert.equal(f.strip.hidden, false);
});

test('忙时追发不能用上一轮的答完累计本轮漏回执次数', t => {
  const f = waitFixture(t);
  for (const id of ['busy1', 'busy2', 'next']) {
    const end = f.bar._resendStrip.waitFor(id, Date.now(), id !== 'next');
    t.mock.timers.tick(15000);
    end({ ok: true, sendStatus: 'stuck' });
    assert.equal(f.strip.hidden, false);
    f.waits.progress(f.key, Date.now());
    assert.equal(f.strip.hidden, true);
  }
});

test('CodeAgent 没有回执，新回答已在卡片显示就收起，旧历史及用户发言不算', t => {
  const f = waitFixture(t);
  Object.assign(f.context, { composerWaits: f.waits, turnSpeedDisplay: { observe() {} } });
  const present = vm.runInContext('(' + functionSource(source, 'syncTurnPresentationToSession') + ')', f.context);
  const end = f.bar._resendStrip.waitFor('asking');
  t.mock.timers.tick(15000);
  end({ ok: true, sendStatus: 'stuck' });
  present(f.key, null, { role: 'assistant', ts: 20 });
  present(f.key, null, { role: 'user', ts: Date.now() });
  assert.equal(f.strip.hidden, false);
  present(f.key, null, { role: 'assistant', ts: new Date().toISOString() });
  assert.equal(f.strip.hidden, true);
  assert.equal(f.calls.ipc.length, 0);
});

test('未确认后只有操作反馈，不实际发信；会话在跑或答完即收起', t => {
  const f = waitFixture(t);
  Object.assign(f.context, { composerWaits: f.waits, RUNTIME_RUNNING: 'running', RUNTIME_COMPLETED: 'completed',
    applySessionRuntimeObservation: (s, o) => ({ applied: !o.old, truth: { state: o.state } }),
    clearRuntimeTruthExpiryTimer() {} });
  const observe = vm.runInContext('(' + functionSource(source, 'observeSessionRuntime') + ')', f.context);
  for (const state of ['running', 'completed']) {
    const end = f.bar._resendStrip.waitFor(state);
    t.mock.timers.tick(15000);
    end({ ok: true, sendStatus: 'stuck' });
    observe(f.session, { state: 'starting', observedAt: Date.now() });
    observe(f.session, { state, observedAt: Date.now(), old: true });
    for (const [kind, source] of [['completed', 'pty-codeagent-input-ready'], ['running', 'pty-byte-burst'], ['running', 'codeagent-pty-output-after-submit']]) {
      observe(f.session, { state: kind, source, observedAt: Date.now() });
    }
    assert.equal(f.strip.hidden, false);
    observe(f.session, { state, observedAt: Date.now() });
    assert.equal(f.strip.hidden, true);
  }
  assert.equal(f.calls.ipc.length, 0);
});

test('终端一直没确认，不报失败、不重发，重建输入框后可见，两分钟自动收起', async t => {
  const f = waitFixture(t);
  f.sendInput();
  await new Promise(setImmediate);
  t.mock.timers.tick(1000);
  t.mock.timers.tick(14000);
  f.submitted[0]({ ok: true, sendStatus: 'stuck' });
  await new Promise(setImmediate);
  t.mock.timers.tick(105999);
  const strip = f.mount(f.bar);
  assert.equal(strip.hidden, false);
  assert.match(strip.children[0].textContent, /^还没收到确认/);
  assert.equal(strip.children[1].hidden, true);
  assert.equal(strip.attrs.role, 'status');
  assert.equal(f.store.size, 0);
  assert.equal(f.calls.ipc.length, 1);
  t.mock.timers.tick(1);
  assert.equal(strip.hidden, true);
});

test('同一终端旧消息未确认时保留条数，确认后继续显示下一条提交', t => {
  const f = waitFixture(t);
  const old = f.bar._resendStrip.waitFor('old');
  f.bar._resendStrip.waitFor('next');
  t.mock.timers.tick(15000);
  old({ ok: true, sendStatus: 'stuck' });
  assert.match(f.strip.children[0].textContent, /2 条消息未确认/);
  f.waits.finish(f.key, 'old');
  assert.match(f.strip.children[0].textContent, /^正在发送/);
  f.waits.drop(f.key);
});

test('回执先到或用户已收起，迟到的未确认结果不会重新挂提示', async t => {
  const f = waitFixture(t);
  for (const dismissed of [true, false]) {
    f.inputBox.text = '测试提交';
    f.sendInput();
    await new Promise(setImmediate);
    t.mock.timers.tick(15000);
    assert.equal(f.strip.hidden, false);
    if (dismissed) f.strip.children[2].listeners.click();
    else f.waits.finish(f.key, f.calls.ipc.at(-1).payload.clientSubmissionId);
    f.submitted.at(-1)({ ok: true, sendStatus: 'stuck' });
    await new Promise(setImmediate);
    assert.equal(f.strip.hidden, true);
  }
  assert.equal(f.calls.ipc.length, 2);
});

test('秒回不闪，关闭等待提示只收起文字，不影响发送和失败条', async t => {
  const f = waitFixture(t);
  f.sendInput();
  await new Promise(setImmediate);
  f.submitted[0]({ ok: true });
  await new Promise(setImmediate);
  t.mock.timers.tick(2000);
  assert.equal(f.strip.hidden, true);
  assert.equal(f.strip.dataset.kind, undefined);
  f.inputBox.text = '再问一次';
  f.sendInput();
  await new Promise(setImmediate);
  t.mock.timers.tick(1000);
  assert.equal(f.strip.hidden, false);
  f.strip.children[2].listeners.click();
  assert.equal(f.strip.hidden, true);
  f.bar._resendStrip.show({ text: '未发出的问题', reason: '启动失败' });
  assert.equal(f.strip.children[1].hidden, false);
  assert.equal(f.strip.attrs.role, 'alert');
  f.submitted[1]({ ok: true });
  await new Promise(setImmediate);
  assert.equal(f.strip.dataset.kind, 'not-sent');
  assert.equal(f.calls.ipc.length, 2);
});

test('重建输入框不重算等待；迟到回执只收起对应消息，保留新草稿', async t => {
  const f = waitFixture(t);
  f.sendInput();
  await new Promise(setImmediate);
  const id = f.calls.ipc[0].payload.clientSubmissionId;
  t.mock.timers.tick(700);
  const other = { dataset: { sessionId: 'other' } };
  f.bars.splice(0, 1, other);
  const foreign = f.mount(other);
  t.mock.timers.tick(400);
  assert.equal(foreign.hidden, true);
  const back = { dataset: { sessionId: f.key } };
  f.bars.push(back);
  const rebuilt = f.mount(back);
  assert.equal(rebuilt.hidden, false);
  f.inputBox.text = '新草稿';
  Object.assign(f.context, { composerWaits: f.waits, composerResendPending: f.store,
    applyPromptReceipt: require('../renderer/prompt-delivery-state').applyPromptReceipt, paintNativePromptReceipts() {} });
  const receipt = vm.runInContext('(' + functionSource(source, 'updateFloatingPromptReceipt') + ')', f.context);
  receipt({ sessionId: 'other', clientSubmissionId: id, status: 'confirmed' });
  receipt({ sessionId: f.key, clientSubmissionId: 'older', status: 'confirmed' });
  assert.equal(rebuilt.hidden, false);
  receipt({ sessionId: f.key, clientSubmissionId: id, status: 'confirmed' });
  assert.equal(rebuilt.hidden, true);
  f.submitted[0]({ ok: true });
  await new Promise(setImmediate);
  assert.equal(f.inputBox.text, '新草稿');
  assert.equal(f.calls.ipc.length, 1);
});

test('已有失败提示优先，多个提交按编号收起，关闭会话取消计时', async t => {
  const f = waitFixture(t);
  const api = f.bar._resendStrip;
  api.show({ text: '前一条', reason: '连接中断', uncertain: true });
  const end1 = api.waitFor('a'), end2 = api.waitFor('b');
  t.mock.timers.tick(1000);
  assert.equal(f.strip.dataset.kind, 'uncertain');
  f.strip.children[2].listeners.click();
  assert.equal(f.strip.dataset.kind, 'sending');
  end1();
  assert.equal(f.strip.hidden, false);
  end2();
  assert.equal(f.strip.hidden, true);
  api.waitFor('c');
  f.waits.drop(f.key);
  t.mock.timers.tick(1500);
  assert.equal(f.strip.hidden, true);
});

test('在卡片里查看后台只切换画面，已在后台则无重复按钮', t => {
  const f = waitFixture(t);
  let views = 0;
  const strip = f.mount(f.bar, { openBackstage: () => views++ });
  const end = f.bar._resendStrip.waitFor('one');
  t.mock.timers.tick(1000);
  const alt = strip.children[3];
  assert.equal(alt.hidden, false);
  assert.equal(alt.textContent, '查看后台');
  alt.listeners.click();
  assert.equal(views, 1);
  const css = fs.readFileSync(path.join(__dirname, '../renderer/styles/composer.css'), 'utf8');
  assert.ok(css.includes('.terminal-panel:not(.card-view-active) .composer-resend-strip[data-kind="sending"] .composer-resend-alt { display: none; }'));
  assert.equal(f.calls.ipc.length, 0);
  end();
});

test('慢唤醒不提前显示后台入口，唤醒完成后沿用回车时刻，不多等一秒', async t => {
  let wake;
  const f = waitFixture(t, { wake: () => new Promise(resolve => { wake = resolve; }) });
  f.sendInput();
  await new Promise(setImmediate);
  t.mock.timers.tick(1500);
  assert.equal(f.submitted.length, 0);
  assert.equal(f.strip.hidden, true, '唤醒未结束就提示正在发送');
  wake('ok');
  await new Promise(setImmediate);
  t.mock.timers.tick(1);
  assert.equal(f.submitted.length, 1);
  assert.equal(f.strip.hidden, false);
  f.submitted[0]({ ok: true });
  await new Promise(setImmediate);
  assert.equal(f.strip.hidden, true);
});

test('同一会话休眠重开，不残留旧等待，旧提交结束也不收起新的等待', async t => {
  const f = waitFixture(t);
  f.sendInput();
  await new Promise(setImmediate);
  t.mock.timers.tick(1500);
  assert.equal(f.strip.hidden, false);
  const at = source.indexOf("ipcRenderer.on('session-suspended',");
  const handler = source.slice(at, source.indexOf('\n});', at) + 4);
  const hooks = {};
  vm.runInNewContext(handler, {
    ipcRenderer: { on: (topic, fn) => { hooks[topic] = fn; } },
    composerWaits: f.waits, sessions: f.context.sessions, handbackView: { cancel() {} },
    codexAccountUi: { preserveCodexAccountRestart: () => true }, _deferredSendQueue: null,
    clearRuntimeTruthExpiryTimer() {}, clearTerminalActivitySession() {},
    scheduleFloatingBarState() {}, scheduleSessionListRender() {},
  });
  hooks['session-suspended'](null, { sessionId: f.key, session: f.session });
  const rebuilt = f.mount(f.bar);
  assert.equal(rebuilt.hidden, true, '重开后仍显示旧提交');
  f.bar._resendStrip.waitFor('new');
  t.mock.timers.tick(1000);
  f.submitted[0]({ ok: true });
  await new Promise(setImmediate);
  assert.equal(rebuilt.hidden, false);
  assert.equal(f.waits.visible(f.key), 'new');
});

test('同一提交重复登记只定时一次，多条等待显示条数并可逐条关闭', t => {
  const f = waitFixture(t);
  const api = f.bar._resendStrip;
  api.waitFor('a');
  t.mock.timers.tick(500);
  api.waitFor('a');
  api.waitFor('b');
  t.mock.timers.tick(500);
  assert.equal(f.strip.hidden, false);
  t.mock.timers.tick(500);
  assert.match(f.strip.children[0].textContent, /2 条/);
  f.strip.children[2].listeners.click();
  assert.equal(f.waits.visible(f.key), 'b');
  assert.doesNotMatch(f.strip.children[0].textContent, /2 条/);
  f.strip.children[2].listeners.click();
  assert.equal(f.strip.hidden, true);
});

test('非终端驱动不显示终端发送提示', async t => {
  const f = waitFixture(t);
  f.session.acpProfileId = 'codeagent-serve';
  f.sendInput();
  await new Promise(setImmediate);
  t.mock.timers.tick(2000);
  assert.equal(f.strip.hidden, true);
  f.submitted[0]({ ok: true });
  await new Promise(setImmediate);
});

test('提示组件故障不把已经提交的消息当失败，不补发原文', async t => {
  const f = waitFixture(t);
  f.bar._resendStrip.waitFor = () => { throw Error('test display error'); };
  f.sendInput();
  await new Promise(setImmediate);
  assert.equal(f.submitted.length, 1);
  assert.equal(f.calls.warnings.length, 1);
  f.inputBox.text = '保留草稿';
  f.submitted[0]({ ok: true });
  await new Promise(setImmediate);
  assert.equal(f.inputBox.text, '保留草稿');
  assert.equal(f.calls.ipc.length, 1);
  assert.equal(f.strip.hidden, true);
});

test('renderer ai-kinds exports used as bare identifiers have explicit valid imports', () => {
  checkAiKindsImports(source);
});

test('the import guard and real sendInput replay both reproduce the missing-import regression', async () => {
  const originalImport = aiKindsImport(source).statement;
  const broken = source.replace(originalImport, originalImport.replace(/,\s*isCodeAgentKind\b/, ''));
  assert.notEqual(broken, source);
  assert.throws(() => checkAiKindsImports(broken), /isCodeAgentKind is used without an import/);
  const fixture = sendFixture({ code: broken });
  fixture.sendInput();
  await new Promise(setImmediate);
  assert.equal(fixture.calls.ipc.length, 0);
  assert.match(fixture.calls.toasts[0].text, /消息未发送：isCodeAgentKind is not defined/);
  assert.equal(fixture.inputBox.text, '普通消息');
});

for (const scenario of [
  { name: 'CodeAgent ordinary message', kind: 'codeagent', text: '普通消息', tracked: true, receipt: true },
  { name: 'CodeAgent skill command', kind: 'codeagent', text: '/git-ai whoami', tracked: true, receipt: true },
  { name: 'CodeAgent resumed skill command', kind: 'codeagent-resume', text: '/git-ai', tracked: true, receipt: true },
  { name: 'CodeAgent local command', kind: 'codeagent', text: '/model', tracked: false, receipt: true },
  { name: 'Claude ordinary message', kind: 'claude', text: '普通消息', tracked: true, receipt: false },
  { name: 'Claude slash command', kind: 'claude', text: '/compact', tracked: false, receipt: false },
  { name: 'Claude skills command remains unchanged', kind: 'claude', text: '/skills', tracked: false, receipt: false },
  { name: 'Codex slash command', kind: 'codex', text: '/model', tracked: false, receipt: false },
  { name: 'company assistant Claude message', kind: 'claude', text: '普通消息', purpose: 'hub-assistant', tracked: true, receipt: true },
]) {
  test(`real renderer sendInput submits ${scenario.name} with its original optimistic receipt policy`, async () => {
    const fixture = sendFixture(scenario);
    assert.doesNotThrow(() => fixture.sendInput());
    await new Promise(setImmediate);
    assert.deepEqual(fixture.calls.toasts, []);
    assert.deepEqual(fixture.calls.warnings, []);
    assert.equal(fixture.calls.ipc.length, 1, 'preparation must reach the actual dispatch branch');
    assert.equal(fixture.calls.ipc[0].channel, 'session:send-prompt');
    const payload = fixture.calls.ipc[0].payload;
    assert.equal(payload.text, scenario.text);
    assert.equal(payload.memoryIndex, true);
    assert.equal(fixture.inputBox.text, '');
    assert.equal(fixture.calls.cards.length, 1);
    const card = fixture.calls.cards[0];
    assert.equal(card.route, 'pane');
    assert.equal(card.text, scenario.text);
    assert.equal(card.kind, scenario.kind);
    assert.equal(card.receipt.clientSubmissionId, scenario.receipt ? payload.clientSubmissionId : undefined);
    assert.equal(Object.keys(card.receipt).length, scenario.receipt ? 1 : 0);
    assert.equal(fixture.calls.waiting.length, scenario.tracked ? 1 : 0);
    assert.equal(fixture.calls.bursts.length, scenario.tracked ? 1 : 0);
    assert.equal(fixture.calls.observations.length, scenario.tracked ? 1 : 0);
    if (scenario.tracked) assert.equal(fixture.session.runtimeTruth.state, runtime.RUNTIME_STARTING);
    else assert.equal(fixture.session.runtimeTruth, undefined);
  });
}

test('the primary fallback optimistic mount also creates exactly one receipt-bearing CodeAgent card', async () => {
  const fixture = sendFixture({ text: '/git-ai whoami', paneOptimistic: false });
  fixture.sendInput();
  await new Promise(setImmediate);
  assert.deepEqual(fixture.calls.toasts, []);
  assert.equal(fixture.calls.ipc.length, 1);
  assert.equal(fixture.calls.cards.length, 1);
  assert.equal(fixture.calls.cards[0].route, 'fallback');
  assert.equal(fixture.calls.cards[0].receipt.clientSubmissionId, fixture.calls.ipc[0].payload.clientSubmissionId);
});

for (const scenario of [
  { text: '/insight-hub 写一份总结', skill: { name: 'insight-hub', installedAt: 500 }, expected: '/insight-hub 写一份总结' },
  { text: '/insight-hub ', skill: { name: 'insight-hub' }, expected: '/insight-hub' },
  { text: '标签已删除后的正文', skill: null, expected: '标签已删除后的正文' },
]) test(`real sendInput submits selected/deleted skill tag: ${scenario.expected}`, async () => {
  const fixture = sendFixture(scenario);
  fixture.sendInput(); await new Promise(setImmediate);
  assert.equal(fixture.calls.ipc[0].channel, 'session:send-prompt');
  assert.equal(fixture.calls.ipc[0].payload.text, scenario.expected);
  assert.equal(fixture.calls.cards.length, 1);
  assert.equal(fixture.calls.cards[0].text, scenario.expected);
  assert.equal(fixture.calls.cards[0].receipt.clientSubmissionId, fixture.calls.ipc[0].payload.clientSubmissionId);
  assert.equal(fixture.calls.observations[0].state, runtime.RUNTIME_STARTING);
  assert.equal(fixture.inputBox.skill, null);
});

test('real sendInput submits a late-installed tag without a per-send toast (the tag itself carries the warning)', async () => {
  const fixture = sendFixture({ text: '/insight-hub test', skill: { name: 'insight-hub', installedAt: 2000 } });
  fixture.sendInput(); await new Promise(setImmediate);
  assert.equal(fixture.calls.ipc.length, 1);
  assert.equal(fixture.calls.toasts.filter(t => /本会话启动后才安装/.test(t.text)).length, 0);
});

for (const splitPane of [false, true]) test(`real /skills opens Hub skills in the ${splitPane ? 'split' : 'primary'} pane without submitting to CLI`, async () => {
  const fixture = sendFixture({ text: '/skills', splitPane });
  fixture.sendInput(); await new Promise(setImmediate);
  assert.deepEqual(fixture.calls.views, ['hub-skills']);
  assert.equal(fixture.calls.ipc.length, 0);
  assert.equal(fixture.calls.cards.length, 0);
  assert.equal(fixture.calls.observations.length, 0);
  assert.equal(fixture.inputBox.text, '');
  assert.equal(fixture.calls.toasts.length, 0);
});

test('real /skills can open Hub inventory during an answer without writing to PTY', async () => {
  const fixture = sendFixture({ text: '/skills' }); fixture.session.status = 'running';
  runtime.applySessionRuntimeObservation(fixture.session, { state: runtime.RUNTIME_RUNNING, source: 'hook', confidence: runtime.CONFIDENCE_AUTHORITATIVE });
  fixture.sendInput(); await new Promise(setImmediate);
  assert.equal(fixture.calls.ipc.length, 0); assert.deepEqual(fixture.calls.views, ['hub-skills']);
  assert.equal(fixture.inputBox.text, ''); assert.equal(fixture.calls.toasts.length, 0);
});

test('recent skill storage failure only warns and never logs the prompt or error body', async () => {
  const f = sendFixture({ text: '/test-skill private-prompt', skill: { name: 'test-skill' } });
  f.storage.setItem = () => { throw new Error('private-error-body'); };
  f.sendInput(); await new Promise(setImmediate);
  assert.equal(f.calls.ipc.length, 1);
  assert.deepEqual(f.calls.toasts, []);
  assert.deepEqual(f.calls.warnings, [['[codeagent-skills] recent-use save failed']]);
  assert.doesNotMatch(JSON.stringify(f.calls.warnings), /private-prompt|private-error-body/);
});

test('real tagged sends record recent skills only after success, isolated to the submitted account', async () => {
  const skillApi = require('../renderer/composer-codeagent-skills');
  const fixture = sendFixture({ text: '/insight-hub test', skill: { name: 'insight-hub' }, account: 'testpool' });
  assert.deepEqual(skillApi.readRecentSkills(fixture.storage, fixture.session), []);
  fixture.sendInput();
  assert.deepEqual(skillApi.readRecentSkills(fixture.storage, fixture.session), [], 'no usage record before IPC resolves');
  await new Promise(setImmediate);
  assert.equal(skillApi.readRecentSkills(fixture.storage, fixture.session)[0].name, 'insight-hub');
  assert.deepEqual(skillApi.readRecentSkills(fixture.storage, { kind: 'codeagent' }), []);
  assert.equal(fixture.calls.ipc[0].payload.codeagentInteractiveCommand, undefined, 'ordinary skill acknowledgements must remain unchanged');
  const manual = sendFixture({ text: '/insight-hub test' }); manual.sendInput(); await new Promise(setImmediate);
  assert.deepEqual(skillApi.readRecentSkills(manual.storage, manual.session), [], 'manual text is not a tag selection');
});

for (const result of [{ ok: false, notSent: true }, { ok: true, sendStatus: 'stuck' }, { ok: false, unconfirmed: true }]) {
  test(`real tagged send does not record failed or unconfirmed result: ${JSON.stringify(result)}`, async () => {
    const fixture = sendFixture({ text: '/insight-hub test', skill: { name: 'insight-hub' }, result });
    fixture.sendInput(); await new Promise(setImmediate);
    assert.deepEqual(require('../renderer/composer-codeagent-skills').readRecentSkills(fixture.storage, fixture.session), []);
  });
}

test('real cached commands use the explicit interactive option and model maps to Hub', async () => {
  const fixture = sendFixture();
  await vm.runInContext("openCodeAgentSkillsMenu(sessionId, pane, '/unknown')", fixture.context);
  assert.equal(fixture.calls.ipc[0].payload.text, '/unknown');
  assert.equal(fixture.calls.ipc[0].payload.codeagentInteractiveCommand, true);
  fixture.calls.ipc.length = 0;
  await vm.runInContext("openCodeAgentSkillsMenu(sessionId, pane, '/model')", fixture.context);
  assert.equal(fixture.calls.ipc.length, 0); assert.equal(fixture.calls.views.at(-1), 'hub-model');
  assert.equal(fixture.calls.cards.length, 0);
  const cached = sendFixture({ text: '/assist argument', commands: [{ name: 'help', aliases: ['assist'] }] });
  cached.sendInput(); await new Promise(setImmediate);
  assert.equal(cached.calls.ipc[0].payload.text, '/assist argument'); assert.equal(cached.calls.ipc[0].payload.codeagentInteractiveCommand, true);
  assert.equal(cached.calls.cards.length, 0);
});

for (const skill of [null, { name: 'test-skill', installedAt: 1 }]) test(`failed auto-clear restores a draft without a retry route (${skill ? 'tagged' : 'ordinary'})`, async () => {
  const text = skill ? '/test-skill new requirement' : 'new requirement';
  const f = sendFixture({ text, skill, recovery: true, result: { ok: false, notSent: true, code: 'codeagent-input-residual' } });
  f.sendInput(); await new Promise(setImmediate);
  assert.equal(f.calls.ipc.length, 1); assert.equal(f.inputBox.text, text);
  assert.equal(f.inputBox.skill?.name, skill?.name);
  assert.equal(f.calls.cards[0].card.removed, true); assert.equal(f.calls.recoveries.length, 0);
  assert.notEqual(runtime.getSessionRuntimeTruth(f.session).state, runtime.RUNTIME_STARTING);
  assert.equal(f.calls.ipc[0].payload.codeagentDiscardToken, undefined);
});

test('failed auto-clear on an interactive command keeps the composer and submits only once', async () => {
  const f = sendFixture({ text: '/help', commands: [{ name: 'help' }], recovery: true, result: { ok: false, notSent: true, code: 'codeagent-input-residual' } });
  f.sendInput(); await new Promise(setImmediate);
  assert.equal(f.inputBox.text, '/help'); assert.equal(f.calls.cards.length, 0); assert.equal(f.calls.recoveries.length, 0);
  assert.equal(f.calls.ipc.length, 1); assert.equal(f.calls.ipc[0].payload.codeagentInteractiveCommand, true);
});

test('the real stop click rechecks running state and routes CodeAgent to the shared main action', async () => {
  const marker = "  stopBtn.addEventListener('click', async (e) => {";
  const at = source.indexOf(marker), end = source.indexOf('\n  });', at);
  assert.ok(at >= 0 && end > at);
  const body = source.slice(at + marker.length, end);
  const current = { kind: 'codeagent', agentRuntime: 'pty', status: 'idle' }, calls = [], toasts = [];
  const context = vm.createContext({ focusAfterSend() {}, sessionId: 'test', sessions: new Map([['test', current]]),
    turnCardRenderer: { latestUserCard: () => null, markUserStopped() {} },
    stopBtn: { dataset: {} }, bar: { _codeagentInputRecovery: { stop: async () => calls.push('shared-stop') } },
    getSessionRuntimeTruth: runtime.getSessionRuntimeTruth, RUNTIME_RUNNING: runtime.RUNTIME_RUNNING, isCodeAgentKind: aiKinds.isCodeAgentKind,
    showToast: text => toasts.push(text), ipcRenderer: { send: (...args) => calls.push(args) },
  });
  const click = vm.runInContext(`(async e => {${body}\n})`, context);
  await click({ stopPropagation() {} }); assert.deepEqual(calls, []); assert.deepEqual(toasts, ['回答已结束']);
  current.status = 'running';
  await click({ stopPropagation() {} }); assert.deepEqual(calls, ['shared-stop']);
  assert.equal(context.stopBtn.disabled, false); assert.equal(context.stopBtn.textContent, '停止');
  const oldBytes = [];
  require('../renderer/pty-interrupt').sendPtyAgentInterrupt({ kind: 'codeagent' }, { state: 'running', now: 1000, send: byte => oldBytes.push(byte) });
  assert.deepEqual(oldBytes, ['\x1b'], 'legacy PTY helper emitted one Esc; actual CodeAgent stopping effect needs a real CLI');
});

test('both phone and HubTools CodeAgent interruptions use the same guarded stop action', async () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const callbacks = [...main.matchAll(/interruptSession: (async id => \{[\s\S]*?^\s{4,6}\}),/gm)];
  assert.equal(callbacks.length, 2);
  for (const [, callback] of callbacks) {
    const current = { kind: 'codeagent' }, calls = [];
    const interrupt = vm.runInNewContext(`(${callback})`, {
      sessionManager: { getSession: () => current, writeToSession: (...args) => calls.push(args) },
      require: name => name === './core/ai-kinds' ? aiKinds : { codeAgentInputAction: async (...args) => { calls.push(args); return { ok: true }; } },
    });
    await interrupt('test'); assert.deepEqual(calls, [['test', 'stop']]);
    current.kind = 'claude'; calls.length = 0;
    await interrupt('test'); assert.deepEqual(calls, [['test', '\x1b']]);
  }
});

for (const unavailable of [false, true]) test(`late-arriving CodeAgent info lazily creates recovery or invokes stop directly (unavailable=${unavailable})`, async () => {
  const marker = "  stopBtn.addEventListener('click', async (e) => {";
  const at = source.indexOf(marker), end = source.indexOf('\n  });', at), body = source.slice(at + marker.length, end);
  const ensure = functionSource(source, 'ensureCodeAgentInputRecovery', '  ');
  const sessions = new Map(), calls = [], notices = [], bar = {};
  const context = vm.createContext({ focusAfterSend() {}, sessionId: 'test', sessions, bar, recoveryHost: {}, document: {}, window: {},
    turnCardRenderer: { latestUserCard: () => null, markUserStopped() {} },
    stopBtn: { dataset: {} }, RUNTIME_RUNNING: runtime.RUNTIME_RUNNING, isCodeAgentKind: aiKinds.isCodeAgentKind,
    getSessionRuntimeTruth: runtime.getSessionRuntimeTruth, showToast: text => notices.push(text),
    ipcRenderer: { invoke: async (...args) => { calls.push(args); return { ok: true }; } },
    require: () => ({ createCodeAgentInputRecovery: options => {
      if (unavailable) throw new Error('panel unavailable');
      return { stop: diagnostic => options.invoke('codeagent:input-stop', diagnostic) };
    } }),
  });
  vm.runInContext(ensure, context);
  assert.equal(vm.runInContext('ensureCodeAgentInputRecovery()', context), null);
  sessions.set('test', { kind: 'codeagent', agentRuntime: 'pty', status: 'running' });
  await vm.runInContext(`(async e => {${body}\n})`, context)({ stopPropagation() {} });
  assert.equal(calls.length, 1); assert.equal(calls[0][0], 'codeagent:input-stop');
  assert.equal(calls[0][1].branch, unavailable ? 'direct' : 'created'); assert.equal(calls[0][1].rendererState, 'running');
  assert.equal(context.stopBtn.disabled, false);
});

for (const notSent of [false, true]) test(`real sendInput treats stopped as stopped without resend/failure (notSent=${notSent})`, async () => {
  const f = sendFixture({ text: '/test-skill body', recovery: true, result: { ok: true, stopped: true, notSent, sendStatus: 'stopped' } });
  f.sendInput(); await new Promise(setImmediate);
  assert.equal(f.calls.ipc.length, 1); assert.equal(f.calls.warnings.length, 0);
  assert.equal(f.context.floatingPromptDeliveries.get('test-session').status, 'stopped');
  assert.equal(f.calls.cards[0].card.removed === true, notSent);
  assert.equal(f.inputBox.text, notSent ? '/test-skill body' : '');
  if (notSent) assert.ok(f.calls.toasts.some(toast => /已停止/.test(toast.text)));
  else assert.equal(f.calls.toasts.length, 0, 'the Stop controller owns the optional restore toast');
});

test('an unsent Stop restores after a newly typed draft instead of overwriting it', async () => {
  let finish;
  const f = sendFixture({ text: '/test-skill old body', skill: { name: 'test-skill' }, recovery: true,
    result: () => new Promise(resolve => { finish = resolve; }) });
  f.sendInput(); await new Promise(setImmediate);
  f.inputBox.text = 'new draft';
  finish({ ok: true, stopped: true, notSent: true, sendStatus: 'stopped' }); await new Promise(setImmediate);
  assert.equal(f.inputBox.text, 'new draft\n\n/test-skill old body');
  assert.equal(f.calls.cards[0].card.removed, true); assert.equal(f.calls.ipc.length, 1);
});

test('actual residual-cleared IPC saves readable text in the same ArrowUp history and invalidates mounted cursors', () => {
  const start = source.indexOf("ipcRenderer.on('codeagent-input-cleared',");
  const end = source.indexOf('\n});', start) + 4;
  const saved = new Map(), storage = { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) };
  let callback, invalidated = 0; const toasts = [];
  vm.runInNewContext(source.slice(start, end), {
    require: rendererRequire, window: { localStorage: storage }, showToast: text => toasts.push(text),
    ipcRenderer: { on: (_event, cb) => { callback = cb; } },
    document: { querySelectorAll: () => [{ dataset: { sessionId: 'test' }, _codeagentInputHistoryChanged: () => { invalidated += 1; } }] },
  });
  const history = require('../renderer/floating-input-history').createFloatingInputHistory({ storage });
  history.push('test', 'latest Hub send');
  callback(null, { sessionId: 'test', text: 'terminal draft' });
  assert.equal(history.createCursor('test').older('').text, 'terminal draft'); assert.equal(invalidated, 1);
  assert.equal(toasts[0], '已清掉终端里未发送的内容，按 ↑ 可找回');
  callback(null, { sessionId: 'test', text: '' });
  assert.deepEqual(history.list('test'), ['terminal draft', 'latest Hub send']);
  assert.equal(toasts[1], '已清掉终端里未发送的内容');
});

function editClickFixture({ draft = '', kind = 'claude', cardSid = 'test', activeSid = 'test', group = false } = {}) {
  const marker = "  if (action === 'edit-resend') {", start = source.indexOf(marker);
  const ending = /\r?\n    return;\r?\n  }\r?\n}\);/.exec(source.slice(start));
  const end = ending ? start + ending.index : -1;
  assert.ok(start >= 0 && end > start);
  const values = new Map(), notices = [], saved = [], events = [], storage = {
    getItem: key => values.get(key), setItem: (key, value) => values.set(key, value),
  };
  const history = require('../renderer/floating-input-history').createFloatingInputHistory({ storage }), cursor = history.createCursor(cardSid);
  const input = { text: draft, isConnected: true, querySelector: () => null, focus() { this.focused = true; },
    dispatchEvent: event => events.push(event.type), closest: () => ({ _codeagentInputHistoryChanged: () => cursor.invalidate() }) };
  const card = { closest: selector => selector === '[data-group-member]' && group ? { dataset: { groupMember: cardSid } }
    : selector === '.terminal-panel' && !group ? { querySelector: () => input } : null };
  let collapsed;
  const context = vm.createContext({ focusAfterSend() {}, require: rendererRequire, card, turn: { text: 'original' }, sessions: new Map([[cardSid, { kind }]]),
    getCardSessionId: () => cardSid, activeSessionId: activeSid, showToast: text => notices.push(text), localStorage: storage,
    document: { getElementById: () => input, createRange: () => ({ selectNodeContents() {}, collapse: value => { collapsed = value; } }) },
    window: { Event: class { constructor(type) { this.type = type; } }, getSelection: () => ({ removeAllRanges() {}, addRange() {} }) },
    MeetingRoom: { getActiveMeetingId: () => 'room', getMeetingData: () => ({ subSessions: [cardSid], slotSpecs: [{ memberId: 'reviewer' }] }) },
    readContenteditablePlainText: box => box.text, replaceContenteditableText: (box, text) => { box.text = text; },
    saveFloatingInputDraft: (sid, box) => saved.push({ sid, text: box.text }), ipcRenderer: { invoke: async () => ({ skills: [] }) },
  });
  const click = vm.runInContext(`(async () => {${source.slice(start + marker.length, end)}\n})`, context);
  return { click, input, saved, notices, cursor, history, events, caretAtEnd: () => collapsed === false };
}

test('the real edit-resend handler replaces drafts for every CLI and persists the replaced draft for ArrowUp', async () => {
  for (const kind of ['codeagent', 'claude', 'codex']) for (const draft of ['', 'new draft']) {
    const f = editClickFixture({ draft, kind }); await f.click();
    assert.equal(f.input.text, 'original'); assert.equal(f.input.focused, true); assert.equal(f.caretAtEnd(), true);
    assert.equal(f.saved.at(-1).sid, 'test'); assert.equal(f.saved.at(-1).text, 'original'); assert.deepEqual(f.events, ['input']);
    assert.deepEqual(f.history.list('test'), draft ? [draft] : []);
    if (draft) { assert.equal(f.cursor.older('original').text, draft); assert.equal(f.notices[0], '原草稿已存入历史，按 ↑ 找回'); }
  }
});

test('the real edit-resend handler refuses cross-session cards with a notice and replaces group drafts with the member prefix', async () => {
  const wrong = editClickFixture({ draft: 'keep', activeSid: 'other' }); await wrong.click();
  assert.equal(wrong.input.text, 'keep'); assert.deepEqual(wrong.saved, []);
  assert.deepEqual(wrong.notices, ['这条消息不属于当前会话']); assert.deepEqual(wrong.history.list('test'), []);
  const group = editClickFixture({ draft: 'group draft', group: true }); await group.click();
  assert.equal(group.input.text, '@reviewer original'); assert.equal(group.cursor.older('').text, 'group draft');
  assert.equal(group.caretAtEnd(), true); assert.equal(group.saved.at(-1).text, '@reviewer original');
});

test('after edit-resend the actual ArrowUp path recalls the replaced draft even with the caret at the end', () => {
  const historyApi = require('../renderer/floating-input-history'), values = new Map();
  const history = historyApi.createFloatingInputHistory({ storage: { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) } });
  const input = { text: 'original prompt' }, bar = {};
  history.push('test', 'saved draft');
  const context = vm.createContext({ focusAfterSend() {}, bar, inputBox: input, inputHistory: history, historyCursor: history.createCursor('test'), historyApi,
    editResendHistoryReady: false, contenteditableHasText: box => !!box.text, isCaretAtContenteditableStart: () => false,
    readContenteditablePlainText: box => box.text, applyHistoryText: text => { input.text = text; } });
  const ready = source.match(/bar\._editResendHistoryChanged = \(\) => \{[^\n]+\};/)[0];
  vm.runInContext(ready, context);
  const start = /    if \(inputHistory\) \{\r?\n      const hasModifier/.exec(source)?.index ?? -1;
  const end = source.indexOf("    if (e.key === 'Escape')", start);
  assert.ok(start >= 0 && end > start);
  const onKey = vm.runInContext(`(e => {${source.slice(start, end)}\n})`, context);
  let prevented = 0;
  const up = { key: 'ArrowUp', preventDefault: () => { prevented++; } };
  onKey(up); assert.equal(input.text, 'original prompt'); assert.equal(prevented, 0, 'ordinary caret-at-end navigation stays unchanged');
  bar._editResendHistoryChanged(); onKey(up);
  assert.equal(input.text, 'saved draft'); assert.equal(prevented, 1); assert.equal(context.editResendHistoryReady, false);
});

test('an idle Stop click records the renderer decision without sending stop keys', async () => {
  const marker = "  stopBtn.addEventListener('click', async (e) => {";
  const at = source.indexOf(marker), end = source.indexOf('\n  });', at), calls = [];
  const click = vm.runInNewContext(`(async e => {${source.slice(at + marker.length, end)}\n})`, {
    sessionId: 'test', sessions: new Map([['test', { kind: 'codeagent', agentRuntime: 'pty', status: 'idle' }]]),
    bar: {}, stopBtn: { dataset: {} }, isCodeAgentKind: aiKinds.isCodeAgentKind,
    getSessionRuntimeTruth: runtime.getSessionRuntimeTruth, RUNTIME_RUNNING: runtime.RUNTIME_RUNNING, showToast() {},
    ipcRenderer: { invoke: async (...args) => { calls.push(args); return { ok: true }; } },
  });
  await click({ stopPropagation() {} });
  assert.equal(calls.length, 1); assert.equal(calls[0][0], 'codeagent:stop-diagnostic'); assert.equal(calls[0][1].rendererState, 'idle');
});

// ---------- 卡住消息的重发按钮（2026-11-12） ----------
{
// 2026-11-12：发送卡住时挂着的临时气泡卡（pending-user-*）不进轮次表，
// 「重发这条消息」「编辑重发」曾在 getTurnFromCard 处静默 return，用户只能手动复制重发。
const RENDERER = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
const CARD = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'turn-card-renderer.js'), 'utf8');

test('临时气泡卡查不到轮次时用卡上原文兜底，且不再静默 return', () => {
  const start = RENDERER.indexOf("const btn = e.target.closest('.ta-btn');");
  assert.ok(start > 0, '找不到卡片操作 click handler');
  const head = RENDERER.slice(start, start + 900);
  assert.ok(head.includes('card.dataset.optimisticText'));
  assert.ok(!/if \(!turn\) return;/.test(head));
  assert.ok(CARD.includes('cardEl.dataset.optimisticText = text'));
});
}

test('结构化主通道：send-prompt 带 viewOrigin（取实际窗格）；真实终端开着时临时卡也带回执号；其他会话不带', async () => {
  const run = async ({ structured = true, isCard = true } = {}) => {
    const f = sendFixture({ kind: 'claude', text: '普通消息' });
    if (structured) f.session.channelPrimary = 'structured';
    f.context.pane.isCard = () => isCard;
    const folded = [];
    f.context.channelUi = { foldDecisions: id => folded.push(id), handleSubmitResult: () => false, markQueued() {}, statusFor: () => ({ channel: 'structured' }) };
    f.sendInput();
    await new Promise(setImmediate);
    assert.deepEqual(folded, structured ? [f.session.id] : [], '只收起本会话之前的提示');
    return f;
  };
  const card = await run();
  assert.equal(card.calls.ipc.find(c => c.channel === 'session:send-prompt').payload.viewOrigin, 'card');
  assert.ok(card.calls.cards[0].receipt.clientSubmissionId, '真实终端开着（agentRuntime=pty）时临时卡也带回执号');
  const terminal = await run({ isCard: false });
  assert.equal(terminal.calls.ipc.find(c => c.channel === 'session:send-prompt').payload.viewOrigin, 'terminal');
  const plain = await run({ structured: false });
  assert.equal(Object.hasOwn(plain.calls.ipc.find(c => c.channel === 'session:send-prompt').payload, 'viewOrigin'), false);
  assert.equal(plain.calls.cards[0].receipt.clientSubmissionId, undefined, '非结构化 Claude 终端会话的回执策略不变');
});

test('结构化主通道的斜杠分流：只在写入方是结构化时分流；没有的命令再按 Enter 原文照发（带 literal，不夹零宽字符）；需要终端时放回原文', async () => {
  const run = async (text, { channel = 'structured', result = { ok: true }, bypass = null } = {}) => {
    const f = sendFixture({ kind: 'claude', text, result });
    f.session.channelPrimary = 'structured';
    f.session.nativeRuntime = { capabilities: { commands: ['compact', 'usage', 'model'] } };
    const marked = [];
    f.context.channelUi = { foldDecisions() {}, statusFor: () => ({ channel }), store: { markNeedsTerminal: (id, cmd) => marked.push(cmd) },
      handleSubmitResult: (id, r) => !!r?.needsTerminal, markQueued() {} };
    f.context.runStructuredSlash = route => f.calls.views.push('slash:' + route.action);
    if (bypass) f.inputBox._slashBypassText = bypass;
    f.sendInput();
    await new Promise(setImmediate);
    return { f, marked, sent: f.calls.ipc.find(c => c.channel === 'session:send-prompt')?.payload };
  };
  // 写入方是结构化：/status 要真实终端，插「需要终端」卡、不发、原文留着
  const term = await run('/status');
  assert.deepEqual(term.marked, ['/status']);
  assert.equal(term.sent, undefined);
  assert.equal(term.f.inputBox.text, '/status');
  // 真实终端开着：不分流，照常交给终端
  const pty = await run('/status', { channel: 'pty' });
  assert.equal(pty.marked.length, 0);
  assert.equal(pty.sent.text, '/status');
  // 没有的命令：第一次在卡片里说明；原文没动再按 Enter 原样发、带 literal
  const unknown = await run('/tmp 满了怎么办');
  assert.ok(unknown.f.calls.views.includes('slash:unknown'));
  assert.equal(unknown.sent, undefined);
  const again = await run('/tmp 满了怎么办', { bypass: '/tmp 满了怎么办' });
  assert.equal(again.sent.text, '/tmp 满了怎么办');
  assert.equal(again.sent.literal, true);
  assert.doesNotMatch(again.sent.text, /\u200B/);
  // 别名发给引擎（/cost → /usage），主进程说要终端时放回用户打的原文
  const alias = await run('/cost', { result: { ok: false, needsTerminal: true, command: '/usage' } });
  assert.equal(alias.sent.text, '/usage');
  assert.equal(alias.f.inputBox.text, '/cost');
});

// 审查 r1 P1-3：唤醒期间连发、或发后又在打字，唤醒失败时原文一条都不能丢；唤醒成功后发送失败，原文回到重建后的输入框。
test('唤醒失败：输入框里已有新打的字时不覆盖，原文进重发条；气泡撤回', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const f = sendFixture({ text: '第一条', wake: () => gate });
  const strip = [];
  f.bar._resendStrip = { show: v => strip.push(v), forgetText() {} };
  f.sendInput();
  await new Promise(setImmediate);
  f.inputBox.text = '第二条正在打';
  release('failed');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(f.inputBox.text, '第二条正在打', '不覆盖新打的字');
  assert.deepEqual(strip.map(x => x.text), ['第一条'], '原文进重发条');
  assert.equal(f.calls.cards[0].card.removed, true, '排队气泡撤回');
  assert.equal(f.calls.ipc.filter(c => c.channel === 'session:send-prompt').length, 0, '没唤醒成功不发');
  assert.match(f.calls.toasts.at(-1).text, /重发条/);
});

test('唤醒失败：输入框空着时原文放回输入框', async () => {
  const f = sendFixture({ text: '只有一条', wake: 'failed' });
  f.sendInput();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(f.inputBox.text, '只有一条');
  assert.match(f.calls.toasts.at(-1).text, /原文已放回输入框/);
});

test('唤醒成功后发送没发出：原文回到重建后的输入框，旧输入框不动', async () => {
  const liveBox = { text: '', focus() {}, querySelector: () => null, isConnected: true };
  const liveStrip = [];
  const liveBar = { dataset: { sessionId: 'test-session' }, _resendStrip: { show: v => liveStrip.push(v), forgetText() {} }, querySelector: () => liveBox };
  const f = sendFixture({ kind: 'claude', text: '唤醒后这条', result: { ok: false, notSent: true, message: 'CLI 暂时不能接收输入' }, live: null });
  f.context.liveComposerFor = (_sid, box, bar, sess) => ({ inputBox: liveBox, bar: liveBar, session: { ...sess, agentRuntime: 'pty' } });
  f.sendInput();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(liveBox.text, '唤醒后这条', '放回此刻页面上的输入框');
  assert.equal(f.inputBox.text, '', '旧（已脱离页面的）输入框不再写');
  assert.deepEqual(liveStrip.map(x => x.text), ['唤醒后这条']);
});
