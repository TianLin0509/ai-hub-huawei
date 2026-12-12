'use strict';
// 提示盘点 S09/S11/S22/S23/S28/S41：发送遇上「暂时」状态不再拦下弹提示，改成排队，就绪后自动发（renderer/composer-deferred-send.js）。
// 全部为合成数据。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createDeferredSendQueue, reasonFromResult, takeStoredDeferred, showLostTextNotice, STUCK_MS, RETRY_GAP_MS, BLIND_RETRY_GAP_MS, STORE_PREFIX, SENDING_GIVE_UP_MS, UNCERTAIN_NOTE } = require('../renderer/composer-deferred-send');

function fakeElement(tag = 'div') {
  const el = {
    tagName: tag.toUpperCase(), children: [], parentElement: null, dataset: {}, hidden: false, title: '', listeners: {}, attrs: {},
    _classes: new Set(), _text: '',
    get className() { return [...this._classes].join(' '); },
    set className(value) { this._classes = new Set(String(value).split(/\s+/).filter(Boolean)); },
    classList: null,
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); },
    set textContent(value) { this._text = String(value); this.children = []; },
    append(...nodes) { for (const node of nodes) { node.parentElement = this; this.children.push(node); } },
    replaceChildren() { this.children = []; this._text = ''; },
    setAttribute(name, value) { this.attrs[name] = value; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    click() { for (const fn of this.listeners.click || []) fn({ preventDefault() {}, stopPropagation() {} }); },
    querySelector(selector) {
      const cls = selector.replace(/^\./, '');
      for (const child of this.children) {
        if (child._classes.has(cls)) return child;
        const deep = child.querySelector(selector);
        if (deep) return deep;
      }
      return null;
    },
  };
  el.classList = {
    add: (...names) => names.forEach(name => el._classes.add(name)),
    remove: (...names) => names.forEach(name => el._classes.delete(name)),
    contains: name => el._classes.has(name),
    toggle: (name, on) => { if (on ?? !el._classes.has(name)) el._classes.add(name); else el._classes.delete(name); },
  };
  return el;
}

function fakeStorage() {
  const map = new Map();
  return { map, getItem: k => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k) };
}

function harness({ sessions, storage, mounted = () => true } = {}) {
  const document = { createElement: fakeElement };
  const host = fakeElement();
  const inputBox = fakeElement();
  host.append(inputBox);
  const state = { now: 10000, restored: [], notes: [], backstage: [], fired: [], sessions: sessions || new Map([['s1', { id: 's1', status: 'running' }]]), intervals: 0 };
  const queue = createDeferredSendQueue({
    document, now: () => state.now,
    setInterval: () => { state.intervals++; return 1; }, clearInterval: () => { state.intervals--; },
    getSession: id => state.sessions.get(id),
    findInputBox: () => mounted() ? inputBox : null,
    restoreText: (id, text, why, skill) => state.restored.push(skill ? { id, text, why, skill } : { id, text, why }),
    storage: storage || null,
    notify: (message, type) => state.notes.push({ message, type }),
    openBackstage: id => state.backstage.push(id),
  });
  const note = () => host.querySelector('.composer-queued-note');
  const buttons = () => (note()?.children || []).filter(child => child._classes.has('composer-queued-action'));
  const label = () => note()?.querySelector('.composer-queued-text')?.textContent || '';
  return { queue, state, note, buttons, label, inputBox };
}

test('主进程拒收按 code 识别「暂时」状态：只认明确没发出的，结果不明、/undo 确认、普通失败都不排队', () => {
  assert.equal(reasonFromResult({ ok: false, notSent: true, error: 'busy-transient', message: '原生配置正在确认，请稍后发送' }), 'transient');
  assert.equal(reasonFromResult({ ok: false, notSent: true, error: 'CLAUDE_CANCELLING' }), 'transient');
  // 不会自己解除、或排队自动发会踩在途回执的：不进排队，照旧拦（审查 r3 P1-1 / P1-2③）。
  assert.equal(reasonFromResult({ ok: false, notSent: true, code: 'CLAUDE_CONFIGURATION_UNKNOWN' }), null);
  assert.equal(reasonFromResult({ ok: false, notSent: true, error: 'assistant-submission-pending' }), null);
  assert.equal(reasonFromResult({ ok: false, notSent: true, error: 'lite-busy' }), 'answering');
  assert.equal(reasonFromResult({ ok: false, error: 'busy-transient' }), null, '没标 notSent 不当作没发出');
  assert.equal(reasonFromResult({ ok: false, notSent: true, unconfirmed: true, error: 'busy-transient' }), null);
  assert.equal(reasonFromResult({ ok: false, notSent: true, error: 'lite-undo-confirm' }), null);
  assert.equal(reasonFromResult({ ok: false, notSent: true, error: 'native-send-failed' }), null);
  assert.equal(reasonFromResult({ ok: true }), null);
  assert.equal(reasonFromResult(null), null);
});

test('S11/S22 回答中：底栏灰字「排队中 · 等当前回答结束后自动执行」+ 取消；回答结束后自动发出、灰字收起', () => {
  const { queue, state, note, buttons, label } = harness();
  let blocked = true;
  const fired = [];
  const result = queue.enqueue({ sessionId: 's1', text: '/compact', reason: 'answering', isBlocked: () => blocked, fire: entry => fired.push(entry.text) });
  assert.deepEqual(result, { ok: true });
  assert.equal(label(), '排队中 · 等当前回答结束后自动执行');
  assert.equal(note().hidden, false);
  assert.deepEqual(buttons().map(b => b.textContent), ['取消']);
  for (let i = 0; i < 5; i++) { state.now += 1000; queue.tick(); }
  assert.deepEqual(fired, [], '回答还在跑不发');
  blocked = false;
  state.now += 1000; queue.tick();
  assert.deepEqual(fired, ['/compact']);
  assert.equal(label(), '正在发送排队的这条…');
  assert.deepEqual(buttons().map(b => b.textContent), [], '发送中不给取消，免得发出去又放回');
  queue.settle('s1');
  assert.equal(note().hidden, true);
  assert.equal(queue.has('s1'), false);
  assert.deepEqual(state.restored, []);
});

test('取消：原文放回输入框，灰字收起，之后不会再发', () => {
  const { queue, state, note, buttons } = harness();
  const fired = [];
  queue.enqueue({ sessionId: 's1', text: '/config', reason: 'answering', isBlocked: () => true, fire: () => fired.push(1) });
  buttons()[0].click();
  assert.deepEqual(state.restored, [{ id: 's1', text: '/config', why: 'cancelled' }]);
  assert.equal(note().hidden, true);
  state.now += 5000; queue.tick();
  assert.deepEqual(fired, []);
});

test('同一会话最多排 1 条：再来一条不替换前一条，返回「已有一条在排队」由调用方留在输入框', () => {
  const { queue } = harness();
  queue.enqueue({ sessionId: 's1', text: '/compact', reason: 'answering', isBlocked: () => true, fire: () => {} });
  const second = queue.enqueue({ sessionId: 's1', text: '/mcp', reason: 'answering', isBlocked: () => true, fire: () => {} });
  assert.equal(second.ok, false);
  assert.equal(second.code, 'already-queued');
  assert.match(second.message, /已有一条在排队/);
  assert.equal(queue.get('s1').text, '/compact', '前一条原样保留');
  const other = queue.enqueue({ sessionId: 's2', text: '别的会话', reason: 'transient', isBlocked: () => true, fire: () => {} });
  assert.equal(other.ok, true, '不同会话各排各的');
});

test('S28 发出去又被同类状态挡回：接着排，60 秒从第一次排队算起；60 秒仍没就绪改成原因 + 重试/去后台看/取消', () => {
  const { queue, state, buttons, label } = harness();
  let attempts = 0;
  const fire = entry => { attempts++; queue.enqueue({ sessionId: 's1', text: entry.text, reason: 'transient', attempt: entry.attempt }); };
  queue.enqueue({ sessionId: 's1', text: '帮我看下日志', reason: 'transient', fire });
  assert.equal(label(), '排队中 · 会话就绪后自动发送');
  for (let i = 0; i < 59; i++) { state.now += 1000; queue.tick(); }
  assert.ok(attempts >= 8 && attempts <= 12, `看不到就绪信号的只能重试：间隔 ${BLIND_RETRY_GAP_MS}ms，60 秒内不超过 12 次：${attempts}`);
  assert.equal(queue.get('s1').state, 'waiting');
  state.now += 2000; queue.tick();
  assert.equal(queue.get('s1').state, 'stuck');
  assert.match(label(), /一直没有就绪/);
  assert.deepEqual(buttons().map(b => b.textContent), ['重试', '去后台看', '取消']);
  const before = attempts;
  for (let i = 0; i < 10; i++) { state.now += 1000; queue.tick(); }
  assert.equal(attempts, before, '卡住后不再自己重试，等用户决定');
  buttons()[1].click();
  assert.deepEqual(state.backstage, ['s1']);
  buttons()[0].click();
  assert.equal(attempts, before + 1, '点重试立即再试一次');
  assert.notEqual(queue.get('s1').state, 'stuck');
});

test('P0-1 正在发送：只等结果——不计超时、不能取消、不能重试、会话关闭也不交回；结果回来才收尾', () => {
  const sessions = new Map([['s1', { id: 's1', status: 'running' }]]);
  const { queue, state, label, buttons } = harness({ sessions });
  let sends = 0;
  queue.enqueue({ sessionId: 's1', text: '/compact', reason: 'answering', isBlocked: () => false, fire: () => { sends++; } });
  state.now += RETRY_GAP_MS; queue.tick();
  assert.equal(queue.get('s1').state, 'sending');
  for (let i = 0; i < 180; i++) { state.now += 1000; queue.tick(); }
  assert.equal(queue.get('s1').state, 'sending', '主进程提交可达 120 秒，期间一直等');
  assert.equal(sends, 1, '不重发');
  assert.match(label(), /正在发送/);
  assert.deepEqual(buttons().map(b => b.textContent), [], '没有取消、重试');
  queue.cancel('s1'); queue.retry('s1');
  assert.equal(queue.get('s1').state, 'sending');
  assert.equal(sends, 1);
  assert.deepEqual(state.restored, [], '取消不会把在途的原文交回');
  sessions.delete('s1');
  state.now += 1000; queue.tick();
  assert.deepEqual(state.restored, [], '会话关了也等结果，不先交回（避免交回后又发出去）');
  queue.settle('s1');
  assert.equal(queue.has('s1'), false, '迟到的结果照样收尾，横幅收起');
});

test('会话被关、被删、休眠：清掉排队，原文交给 restoreText（已删的由它弹常驻卡，不再声称存进草稿）', () => {
  const sessions = new Map([['s1', { id: 's1', status: 'running' }], ['s2', { id: 's2', status: 'running' }]]);
  const { queue, state } = harness({ sessions });
  const fired = [];
  queue.enqueue({ sessionId: 's1', text: '第一句', reason: 'answering', isBlocked: () => true, fire: () => fired.push(1) });
  queue.enqueue({ sessionId: 's2', text: '第二句', reason: 'transient', isBlocked: () => true, fire: () => fired.push(2) });
  sessions.delete('s1');
  sessions.get('s2').status = 'dormant';
  state.now += 1000; queue.tick();
  assert.deepEqual(state.restored, [{ id: 's1', text: '第一句', why: 'closed' }, { id: 's2', text: '第二句', why: 'dormant' }]);
  assert.equal(queue.size(), 0);
  assert.deepEqual(fired, []);
  assert.equal(state.notes.length, 1);
  assert.match(state.notes[0].message, /休眠.*放回输入框/);
  assert.equal(state.notes.some(n => /草稿/.test(n.message)), false);
});

test('排队中的原文落 localStorage：发出或取消后删掉；重新载入后能取回一次（含技能）', () => {
  const storage = fakeStorage();
  const { queue, state, buttons } = harness({ storage, sessions: new Map(['s1', 's2', 's3'].map(id => [id, { id, status: 'running' }])) });
  const skill = { name: 'review', installedAt: 1 };
  queue.enqueue({ sessionId: 's1', text: '/review 看下这段', skill, reason: 'answering', isBlocked: () => true, fire: () => {} });
  assert.deepEqual(JSON.parse(storage.getItem(STORE_PREFIX + 's1')), { text: '/review 看下这段', skill, at: 10000, state: 'queued' });
  // 模拟界面重新载入：队列没了，存储还在 → 挂输入栏时取回，取一次即删。
  const stored = takeStoredDeferred(storage, 's1');
  assert.equal(stored.text, '/review 看下这段');
  assert.deepEqual(stored.skill, skill);
  assert.equal(takeStoredDeferred(storage, 's1'), null);
  queue.enqueue({ sessionId: 's2', text: '第二个会话', reason: 'answering', isBlocked: () => true, fire: () => {} });
  assert.ok(storage.getItem(STORE_PREFIX + 's2'));
  buttons()[0].click();
  assert.equal(storage.getItem(STORE_PREFIX + 's2'), null, '取消后删掉');
  assert.deepEqual(state.restored.at(-1), { id: 's2', text: '第二个会话', why: 'cancelled' });
  queue.enqueue({ sessionId: 's3', text: '第三个', reason: 'transient', isBlocked: () => false, fire: () => {} });
  state.now += BLIND_RETRY_GAP_MS; queue.tick();
  assert.equal(JSON.parse(storage.getItem(STORE_PREFIX + 's3')).state, 'sending', '一进入发送就改记「结果不明」，重载时提示核对');
  queue.enqueue({ sessionId: 's3', text: '第三个', reason: 'transient', attempt: queue.get('s3').attempt });
  assert.equal(JSON.parse(storage.getItem(STORE_PREFIX + 's3')).state, 'queued', '被挡回接着排，又是确定没发出');
  state.now += BLIND_RETRY_GAP_MS; queue.tick();
  queue.settle('s3');
  assert.equal(storage.getItem(STORE_PREFIX + 's3'), null, '发出后删掉');
  assert.equal(takeStoredDeferred(fakeStorage(), 'none'), null);
  const broken = fakeStorage(); broken.setItem(STORE_PREFIX + 'x', '{bad');
  assert.equal(takeStoredDeferred(broken, 'x'), null, '坏数据不抛错');
});

test('取消时把技能一起交回（放回输入框时恢复技能标签）', () => {
  const { queue, state, buttons } = harness();
  const skill = { name: 'review', installedAt: 1 };
  queue.enqueue({ sessionId: 's1', text: '/review 看下', skill, reason: 'answering', isBlocked: () => true, fire: () => {} });
  buttons()[0].click();
  assert.deepEqual(state.restored, [{ id: 's1', text: '/review 看下', why: 'cancelled', skill }]);
});

test('会话已删：常驻小卡带「复制原文」「关闭」，不自动收起', () => {
  const body = fakeElement('body');
  const document = { createElement: fakeElement, body };
  const copied = [];
  const card = showLostTextNotice({ document, text: '这条很重要的原文', copy: t => copied.push(t) });
  assert.equal(body.children.length, 1);
  assert.match(card.textContent, /会话已关闭.*这条很重要的原文/);
  const [copyBtn, close] = card.querySelector('.deferred-lost-actions').children;
  assert.equal(copyBtn.textContent, '复制原文');
  copyBtn.click();
  assert.deepEqual(copied, ['这条很重要的原文']);
  assert.equal(copyBtn.textContent, '已复制');
  assert.equal(close.textContent, '关闭');
});

test('fire 返回 false（输入栏不在页面上的终端命令）：留在队里，回到会话后再试', () => {
  const { queue, state } = harness();
  let mounted = false, tries = 0;
  queue.enqueue({ sessionId: 's1', text: '/mcp', reason: 'answering', isBlocked: () => false, fire: () => { tries++; return mounted ? undefined : false; } });
  state.now += RETRY_GAP_MS; queue.tick();
  assert.equal(queue.get('s1').state, 'waiting');
  mounted = true;
  state.now += RETRY_GAP_MS; queue.tick();
  assert.equal(queue.get('s1').state, 'sending');
  assert.equal(tries, 2);
});

test('fire 抛错：原文放回，提示一句', () => {
  const { queue, state } = harness();
  queue.enqueue({ sessionId: 's1', text: '你好', reason: 'answering', fire: () => { throw new Error('合成错误'); } });
  state.now += RETRY_GAP_MS; queue.tick();
  assert.deepEqual(state.restored.map(r => r.why), ['failed']);
  assert.match(state.notes[0].message, /合成错误/);
});

test('几秒就收起的「排队中」提示不盖掉常驻的排队说明', () => {
  const { showQueuedNote } = require('../renderer/composer-queued-note');
  const { queue, label, inputBox } = harness();
  queue.enqueue({ sessionId: 's1', text: '/compact', reason: 'answering', isBlocked: () => true, fire: () => {} });
  showQueuedNote({ document: { createElement: fakeElement }, inputBox, setTimer: () => 1, clearTimer: () => {} });
  assert.equal(label(), '排队中 · 等当前回答结束后自动执行');
});

// 主进程这几处拒收要带上 code + notSent，输入框才认得出是「暂时」状态（S28/S22/S23）。源码静态核对，防有人改文案时把标记丢了。
test('主进程拒收处带排队标记：ACP 正在停止、配置确认中；Claude 原生正在停止（结果不明的不标）；Lite 忙时的 /compact 与终端命令', () => {
  const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const acp = read('core/acp-session.js');
  assert.match(acp, /cancelling\)throw Object\.assign\(new Error\('正在停止，请等待原生会话确认'\),\{ notSent: true, code: 'busy-transient' \}\)/);
  assert.match(acp, /if\(this\.configuring\)throw Object\.assign\(new Error\('原生配置尚未确认'\),\{ notSent: true, code: 'busy-transient' \}\)/);
  assert.match(acp, /if\(this\.configuring\)throw Object\.assign\(new Error\('原生配置正在确认，请稍后发送'\),\{ notSent: true, code: 'busy-transient' \}\)/);
  assert.match(acp, /if\(this\.runtime\.configurationError\)throw new Error\('原生配置尚未确认'\);/, '配置真的出错不是暂时状态，不排队');
  // Codex 走 prepareForNewPrompt 先报 native-recovery-failed，checkSendable 那条到不了：不改它（审查 r3 P1-1①）。
  assert.doesNotMatch(read('core/codex-native-session.js'), /busy-transient/);
  const claude = read('core/claude-native-session.js');
  assert.match(claude, /'CLAUDE_CANCELLING'\), this\.cancellation\.unresolved \? \{\} : \{ notSent: true \}\)/, '停止超时结果不明的不进排队');
  assert.doesNotMatch(claude, /'CLAUDE_CONFIGURATION_UNKNOWN'\), \{ notSent: true \}/, '设置待核对不进排队');
  const handlers = read('main/ipc/prompt-submit-handlers.js');
  assert.match(handlers, /error: 'assistant-submission-pending'/);
  // ACP 抛错回来是 { error: 'send-threw', code: 'busy-transient' }：error 与 code 都要看，不能用 || 短路（审查 r4 P1-2）。
  assert.match(handlers, /\[result\.error, result\.code\]\.some\(code => \['busy-transient', 'CLAUDE_CANCELLING'\]\.includes\(code\)\)/, '暂时拒收的命令不留失败命令气泡');
});

test('输入框接线：结果拒收先排队再走原有失败路径；排队自动发不抢焦点、不重复进历史', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  const stop = src.indexOf('// 暂时状态拒收');
  const structured = src.indexOf("if (session?.channelPrimary === 'structured' && channelUi.handleSubmitResult");
  const nativeCmd = src.search(/ {6}if \(nativeCommand\) \{\r?\n {8}stopCommandTicker\(\);/);
  assert.ok(stop > 0 && stop < structured && stop < nativeCmd, '排队判断在结构化通道和命令结果之前');
  assert.match(src, /if \(!fromQueue\) focusAfterSend\(\);/);
  assert.match(src, /if \(inputHistory && !fromQueue\)/);
  assert.match(src, /if \(_deferredSendQueue\?\.has\(sessionId\)\) _deferredSendQueue\.attach\(sessionId\);/, '切回会话时重画灰字');
  assert.match(src, /if \(result\?\.deferred\) \{ deferSend\(userText, result\.deferred, answeringBusy, \{ mode: 'terminal-command'/, 'S11 终端命令排队');
  assert.match(src, /!acpQueueing && !opts\?\.quiet && typeof mountOptimisticUserCard/, '只能盲重试的排队重发不出临时气泡');
  assert.match(src, /const submittedSkill = override \? \(opts\?\.skill \|\| null\) : skillComposer\.selectedSkill\(inputBox\);/, '排队重发带上技能');
  assert.match(src, /\{ inputCleared: !override, skill: submittedSkill, attempt: queueAttempt \}/, '主进程拒收后排队也记下技能和在途代号');
  assert.match(src, /reclaimDeferredText\(sessionId, inputBox\)/, '挂输入栏时取回上次排队的原文');
  assert.match(src, /isBackgroundPurpose\(current\?\.purpose\) && isSessionCardWorking\(current\)\) \{[\s\S]{0,400}?showToast\(require\('\.\/session-background-tasks'\)\.BUSY_NOTICE, 'info'\); return;/);
  assert.match(src, /restoreDeferredText\(sessionId, userText, 'failed', submittedSkill\);/);
  assert.match(src, /\}\)\.catch\(\(err\) => \{[\s\S]{0,300}?if \(fromQueue && !deferredSendQueue\(\)\.settle\(sessionId, queueAttempt\)\) return;/);
  const restoreFn = src.slice(src.indexOf('function restoreDeferredText('), src.indexOf('function reclaimDeferredText('));
  assert.doesNotMatch(restoreFn, /floatingInputDrafts\.set\(/, '不写内存草稿，免得原生草稿冲突');
  assert.match(src, /viewOrigin: 'card'/, '切走直发带来源视图');
  const reclaim = src.slice(src.indexOf('function reclaimDeferredText('), src.indexOf('function fireDeferredSend('));
  assert.doesNotMatch(reclaim, /\.focus\(\)|replaceContenteditableText\(/, '挂载时放回原文不抢焦点');
  assert.match(reclaim, /可能已经发出.*请核对后再发/, '重载时结果不明的那条提示核对');
  assert.match(src, /showLostTextNotice\(\{ document, text, copy: value => clipboard\.writeText\(value\) \}\)/, '会话已删弹常驻卡');
});

test('在途兜底：正在发送满 5 分钟仍无结果——不重发，灰字改说结果不明，原文放回，排队和存储都清掉；迟到的结果不再放回或重排', () => {
  const storage = fakeStorage();
  const { queue, state, note } = harness({ storage });
  let sends = 0;
  queue.enqueue({ sessionId: 's1', text: '/compact', reason: 'answering', isBlocked: () => false, fire: () => { sends++; } });
  state.now += RETRY_GAP_MS; queue.tick();
  assert.equal(queue.get('s1').state, 'sending');
  state.now += SENDING_GIVE_UP_MS - 1000; queue.tick();
  assert.equal(queue.get('s1').state, 'sending', '5 分钟内一直等');
  state.now += 1000; queue.tick();
  assert.equal(queue.has('s1'), false, '从排队里清掉');
  assert.equal(storage.getItem(STORE_PREFIX + 's1'), null, '从存储里清掉');
  assert.deepEqual(state.restored, [{ id: 's1', text: '/compact', why: 'uncertain' }], '原文放回输入框');
  assert.equal(note().textContent, UNCERTAIN_NOTE);
  assert.equal(note().hidden, false);
  assert.equal(note().classList.contains('is-deferred'), false, '不再是排队灰字，没有按钮');
  assert.equal(sends, 1, '不自动重发');
  assert.equal(queue.settle('s1'), false, '迟到的结果认不出在途条目，调用方据此不再放回或重排');
  const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.match(src, /if \(owned && result && result\.ok === false/);
  assert.ok(src.includes('if (fromQueue && !deferredSendQueue().inFlight(sessionId, queueAttempt)) {'));
});

test('审查 r4 P1-1：在途代号——兜底后旧结果迟到不误结新条目、不把新在途翻回排队；不带代号的同文不当重排', () => {
  const sessions = new Map([['s1', { id: 's1', status: 'running' }]]);
  const { queue, state } = harness({ sessions });
  let sends = 0;
  const fire = () => { sends++; };
  queue.enqueue({ sessionId: 's1', text: '/compact', reason: 'answering', isBlocked: () => false, fire });
  state.now += RETRY_GAP_MS; queue.tick();
  const oldAttempt = queue.get('s1').attempt;
  state.now += SENDING_GIVE_UP_MS; queue.tick();
  assert.equal(queue.has('s1'), false, '兜底清掉');
  // 迟到的挡回带旧代号：不重排
  assert.equal(queue.enqueue({ sessionId: 's1', text: '/compact', reason: 'answering', attempt: oldAttempt }).code, 'stale-attempt');
  assert.equal(queue.has('s1'), false);
  // 用户把原文重新发、又排上并进入在途
  queue.enqueue({ sessionId: 's1', text: '/compact', reason: 'answering', isBlocked: () => false, fire });
  state.now += RETRY_GAP_MS; queue.tick();
  const newAttempt = queue.get('s1').attempt;
  assert.notEqual(newAttempt, oldAttempt);
  assert.equal(queue.inFlight('s1', oldAttempt), false, '旧结果认不出新在途（sendInput 据此直接 return）');
  assert.equal(queue.settle('s1', oldAttempt), false, '旧结果迟到不误结新条目');
  assert.equal(queue.enqueue({ sessionId: 's1', text: '/compact', reason: 'answering', attempt: oldAttempt }).ok, false, '旧挡回不把新在途翻回排队');
  assert.equal(queue.enqueue({ sessionId: 's1', text: '/compact', reason: 'answering' }).code, 'already-queued', '不带代号的同文不当重排');
  assert.equal(queue.get('s1').state, 'sending');
  assert.equal(queue.inFlight('s1', newAttempt), true);
  assert.equal(queue.settle('s1', newAttempt), true);
  assert.equal(sends, 2);
});

test('审查 r4：迟到结果整段不处理、.catch 迟到直接返回、挂载等草稿库读完再合并、S09 边缘当场收尾', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  // P1-1①：.then 里兜底后的迟到结果在一切分支之前 return；.catch 也一样
  const lateThen = src.indexOf("if (fromQueue && !deferredSendQueue().inFlight(sessionId, queueAttempt)) {");
  const firstBranch = src.indexOf('if (deferReason && !result?.wakeAborted) {');
  assert.ok(lateThen > 0 && lateThen < firstBranch);
  assert.match(src.slice(lateThen, firstBranch), /return;\r?\n\s+\}/);
  assert.match(src, /if \(fromQueue && !deferredSendQueue\(\)\.settle\(sessionId, queueAttempt\)\) return;/);
  // P1-3：先 attachNativeDraft，ready 之后再 reclaim，且判 isConnected
  assert.match(src, /draftCtl = attachNativeDraft\(sessionId, inputBox\)/);
  assert.match(src, /Promise\.resolve\(draftCtl\.ready\)\.catch\(\(\) => \{\}\)\.finally\(reclaim\)/);
  assert.match(src, /if \(inputBox\.isConnected === false\) return;/);
  // P2：S09 边缘
  assert.match(src, /if \(fromQueue && deferredSendQueue\(\)\.settle\(sessionId, queueAttempt\)\) restoreDeferredText\(sessionId, override, 'failed'/);
  // 所有 settle 都带代号
  assert.doesNotMatch(src, /deferredSendQueue\(\)\.settle\(sessionId\)/);
});

test('终端命令切走十分钟，后台每两秒调度也只落一次队列，回来需手动重试', () => {
  let visible = false, writes = 0, sent = 0;
  const { queue, state, buttons } = harness({ mounted: () => visible,
    storage: { setItem() { writes++; }, removeItem() {} } });
  queue.enqueue({ sessionId: 's1', text: '/mcp', reason: 'answering', needsComposer: true,
    fire: () => { if (!visible) return false; sent++; } });
  for (let i = 0; i < 300; i++) { state.now += 2000; if (state.intervals) queue.tick(); }
  assert.equal(writes, 1);
  assert.equal(state.intervals, 0);
  visible = true;
  queue.attach('s1'); queue.tick();
  assert.equal(queue.get('s1').state, 'stuck');
  assert.equal(sent, 0);
  buttons()[0].click();
  assert.equal(sent, 1);
  assert.equal(state.intervals, 1);
  queue.settle('s1');
  assert.equal(state.intervals, 0);
});

test('休眠跨过时限后恢复，立即就绪也不能补发过期消息；停表后仍处理删除与休眠', () => {
  for (const why of ['closed', 'dormant']) {
    const { queue, state } = harness();
    let sends = 0;
    queue.enqueue({ sessionId: 's1', text: '原文', reason: 'transient', fire: () => sends++ });
    state.now += STUCK_MS * 3;
    queue.tick();
    assert.equal(sends, 0);
    assert.equal(state.intervals, 0);
    if (why === 'closed') state.sessions.delete('s1');
    else state.sessions.get('s1').status = 'dormant';
    queue.sessionChanged('s1'); queue.sessionChanged('s1');
    assert.deepEqual(state.restored, [{ id: 's1', text: '原文', why }]);
    assert.equal(queue.size(), 0);
  }
});

test('就绪检测抛错不放行；同队另一条仍可发送，在途不随删除或排队时限提前退回', () => {
  const { queue, state } = harness();
  state.sessions.set('s2', { id: 's2', status: 'running' });
  const sent = [];
  queue.enqueue({ sessionId: 's1', text: '一', reason: 'answering',
    isBlocked: () => { throw new Error('状态不可用'); }, fire: () => sent.push(1) });
  queue.enqueue({ sessionId: 's2', text: '二', reason: 'answering', fire: () => sent.push(2) });
  state.now += 2000; queue.tick();
  state.sessions.delete('s2'); queue.sessionChanged('s2');
  state.now += STUCK_MS; queue.tick();
  assert.deepEqual(sent, [2]);
  assert.equal(queue.get('s2').state, 'sending');
  assert.equal(state.intervals, 1);
  assert.deepEqual(state.restored, []);
  queue.settle('s2');
  assert.equal(state.intervals, 0);
});

test('在途时休眠或删除，超时后才明确拒收，原文恰好退回一次', () => {
  for (const why of ['dormant', 'closed']) {
    const { queue, state } = harness();
    const msg = { sessionId: 's1', text: '原文', reason: 'answering', fire: () => true };
    queue.enqueue(msg);
    state.now += STUCK_MS - 1;
    queue.tick();
    const { attempt, state: phase } = queue.get('s1');
    assert.equal(phase, 'sending');
    if (why === 'closed') state.sessions.delete('s1');
    else state.sessions.get('s1').status = 'dormant';
    queue.sessionChanged('s1');
    assert.deepEqual(state.restored, []);
    state.now += 500;
    assert.equal(queue.enqueue({ ...msg, attempt }).returned, true);
    assert.equal(queue.enqueue({ ...msg, attempt }).code, 'stale-attempt');
    assert.deepEqual(state.restored, [{ id: 's1', text: '原文', why }]);
    assert.equal(state.intervals, 0);
  }
});

test('换号保留输入框的休眠分支提前返回前也检查队列', () => {
  const src = require('node:fs').readFileSync(require.resolve('../renderer/renderer.js'), 'utf8');
  const branch = src.slice(src.indexOf("ipcRenderer.on('session-suspended'")).split('return;')[0];
  assert.match(branch, /preserveCodexAccountRestart[\s\S]+_deferredSendQueue\?\.sessionChanged\(sessionId\)/);
});

test('唤醒先重建输入栏再到定时器，直接提示确认且不自动执行', () => {
  const {queue, state} = harness();
  let calls = 0;
  queue.enqueue({sessionId:'s1', text:'原文', reason:'answering', fire:()=>{calls++;}});
  state.now += STUCK_MS;
  queue.attach('s1');
  assert.equal(queue.get('s1').state,'stuck');
  assert.equal(state.intervals,0);
  queue.tick();
  assert.equal(calls,0);
  queue.retry('s1');
  assert.equal(calls,1);
  queue.attach('s1');
  assert.equal(queue.get('s1').state,'sending');
});
