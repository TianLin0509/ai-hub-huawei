'use strict';
// 唤醒即可读、可打字（2026-12-02）：唤醒状态行与「等唤醒完成再发」。
const test = require('node:test');
const assert = require('node:assert/strict');

// 最小假 DOM：只实现 wake-surface 用到的几样（按类名查找、建元素、挂载 / 移除、点击）。
function fakeDocument() {
  const all = new Set();
  const make = (tag) => {
    const el = { tag, children: [], parentNode: null, dataset: {}, attrs: {}, listeners: {}, disabled: false, _text: '', className: '',
      classList: { toggle(c, on) { const set = new Set(el.className.split(/\s+/).filter(Boolean)); if (on) set.add(c); else set.delete(c); el.className = [...set].join(' '); } },
      setAttribute(k, v) { el.attrs[k] = v; },
      get textContent() { return el._text + el.children.map(c => c.textContent).join(''); },
      set textContent(v) { el._text = String(v); el.children = []; },
      append(...cs) { for (const c of cs) { c.parentNode = el; el.children.push(c); all.add(c); } },
      appendChild(c) { el.append(c); return c; },
      prepend(c) { c.parentNode = el; el.children.unshift(c); all.add(c); },
      remove() { if (el.parentNode) el.parentNode.children = el.parentNode.children.filter(x => x !== el); el.parentNode = null; all.delete(el); },
      addEventListener(type, fn) { (el.listeners[type] ||= []).push(fn); },
      click() { for (const fn of el.listeners.click || []) fn({}); },
      querySelector(sel) { const cls = sel.replace(':scope > ', '').replace('.', ''); const walk = n => { for (const c of n.children) { if (c.className.split(' ').includes(cls)) return c; const r = walk(c); if (r) return r; } return null; }; return walk(el); },
    };
    return el;
  };
  const doc = { createElement: make, querySelectorAll(sel) { const cls = sel.replace('.', ''); return [...all].filter(e => e.parentNode && e.className.split(' ').includes(cls)); } };
  const bar = make('div'); bar.className = 'floating-input-bar visible'; bar.dataset.sessionId = 's'; bar.parentNode = {}; all.add(bar);
  return doc;
}
const { createWakeSurface, stepText, formatElapsed } = require('../renderer/wake-surface');

function env({ session = { kind: 'claude', status: 'dormant' } } = {}) {
  const document = fakeDocument();
  let t = 1000; const timers = [];
  const sessions = new Map([['s', session]]);
  const ws = createWakeSurface({
    document, getSession: id => sessions.get(id), getActiveSessionId: () => 's',
    onRetry: id => { ws.retried = id; },
    now: () => t, setTimer: (fn, ms) => { const h = { fn, ms }; timers.push(h); return h; }, clearTimer: h => { h.cleared = true; },
    setTick: () => 1, clearTick: () => {}, fallbackMs: 5000,
  });
  return { ws, document, sessions, timers, advance: ms => { t += ms; } };
}
// 2026-12-07：唤醒进度只写进输入框状态行（wakeSurface.lineFor），不再另画浮条；没有唤醒中的会话时返回 null。
const line = ws => ws.lineFor('s');

test('状态行写当前步骤，过 1 秒后带已用秒数', () => {
  const { ws, advance } = env();
  ws.begin('s', 'starting');
  assert.match(line(ws).text, /正在唤醒 · 启动 Claude 进程 · 现在发的话会排队/);
  advance(3200); ws.paint();
  assert.match(line(ws).text, /已用 3 秒/);
});

test('等唤醒：session-created 到了就放行，状态行收起', async () => {
  const { ws, document, sessions } = env();
  ws.begin('s', 'starting');
  const p = ws.waitAwake('s');
  sessions.set('s', { kind: 'claude', status: 'idle' });
  ws.settle('s', 'ok');
  assert.equal(await p, 'ok');
  assert.equal(line(ws), null);
});

test('结构化 Claude：进程起来后显示「连接」，连上才收起；连接中不再挡发送', async () => {
  const { ws, document, sessions } = env();
  ws.begin('s', 'starting');
  sessions.set('s', { kind: 'claude', status: 'idle', runtimeBackend: 'claude-stream-json', nativeRuntime: { connection: 'connecting' } });
  ws.settle('s', 'ok');
  assert.match(line(ws).text, /连接 Claude/);
  assert.equal(await ws.waitAwake('s'), 'ok', '连接中的话交给主进程待发箱排队');
  sessions.get('s').nativeRuntime.connection = 'connected';
  ws.paint();
  assert.equal(line(ws), null);
});

test('唤醒失败：等待方拿到 failed，状态行写原因并给「重试」', async () => {
  const { ws, document } = env();
  ws.begin('s', 'starting');
  const p = ws.waitAwake('s');
  ws.fail('s', new Error('会话正由另一个 Hub 使用'));
  assert.equal(await p, 'failed');
  assert.match(line(ws).text, /唤醒没有成功：会话正由另一个 Hub 使用/);
  assert.equal(line(ws).failed, true);
  assert.equal(line(ws).canRetry, true, '状态行给「重试」');
  ws.retry('s');
  assert.equal(ws.retried, 's');
  assert.equal(line(ws).retrying, true, '点下去立刻变「重试中…」');
});

test('兜底超时有进展就续等，没进展才判 timeout', async () => {
  const { ws, timers } = env();
  ws.begin('s', 'checking');
  const p = ws.waitAwake('s');
  ws.setStep('s', 'starting');
  timers.at(-1).fn();              // 第一次到点：步骤变过，续等
  timers.at(-1).fn();              // 第二次到点：没进展
  assert.equal(await p, 'timeout');
});

test('文案工具', () => {
  assert.equal(stepText('starting', { kind: 'gemini' }), '启动 Antigravity 进程');
  assert.equal(formatElapsed(65000), '1 分 5 秒');
});

test('Antigravity 等原生连接也显示「连接」直到连上；懒启动（unstarted）不挂状态行', () => {
  const a = env();
  a.ws.begin('s', 'starting');
  a.sessions.set('s', { kind: 'gemini', status: 'idle', runtimeBackend: 'agy-acp', nativeRuntime: { connection: 'connecting' } });
  a.ws.settle('s', 'ok');
  assert.match(a.ws.lineFor('s').text, /连接 Antigravity/);
  const b = env();
  b.ws.begin('s', 'starting');
  b.sessions.set('s', { kind: 'gemini', status: 'idle', runtimeBackend: 'agy-acp', nativeRuntime: { connection: 'unstarted' } });
  b.ws.settle('s', 'ok');
  assert.equal(b.ws.lineFor('s'), null);
});

test('CodeAgent 会话的状态行写「启动 CodeAgent 进程」', () => {
  const { stepText } = require('../renderer/wake-surface.js');
  assert.equal(stepText('starting', { kind: 'codeagent' }), '启动 CodeAgent 进程');
});

test('接线：点开休眠会话先画卡片与输入框；唤醒期间发的话先等唤醒、再走 session:send-prompt 提交闭环；唤醒完成保留排队气泡', () => {
  const fs = require('node:fs'), path = require('node:path');
  // 按 LF 比对：Windows 检出可能是 CRLF。
  const r = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8').replace(/\r\n/g, '\n');
  // 发送：先 awaitDormantWakeForSend，结果为 ok 才 invoke('session:send-prompt')，不拼文本和回车。
  const wait = r.indexOf('awaitDormantWakeForSend(sessionId, optimisticCard)).then(wake =>');
  assert.ok(wait > 0, '发送前先等唤醒');
  assert.ok(r.indexOf("ipcRenderer.invoke('session:send-prompt', { sessionId, text, clientSubmissionId", wait) > wait, '唤醒后仍走提交闭环');
  assert.match(r, /if \(result\?\.wakeAborted\) \{/, '没唤醒成功：撤气泡、原文放回');
  // 点开：检查占用前就画卡片和输入框，画不了才整屏占位。
  const branch = r.slice(r.indexOf("if (session.status === 'dormant') {\n    if (opts.inspectOnly) return;"));
  assert.ok(branch.indexOf('const earlyCard = showDormantWakeCard(id') < branch.indexOf("ipcRenderer.invoke('session:open-status'"));
  assert.match(branch, /if \(!earlyCard\) showDormantResumePlaceholder\(session, null, \{ checking: true \}\)/);
  assert.match(branch, /void startDormantWake\(id, \{ \.\.\.opts, selectIntent: intent \}, \{ wakeCard \}\)/);
  // 唤醒完成：重载历史时保留排队气泡，状态行收起；正在打的字存成草稿。
  assert.match(r, /keepOptimistic: wasDormant,/);
  // 审查 r1 P1-5：唤醒完成的所有分支（群聊成员、助理类会话早返回、IPC 回包先于推送）都先保住草稿与排队气泡，再放行。
  const created = r.slice(r.indexOf("ipcRenderer.on('session-created'"));
  assert.ok(created.indexOf('if (wasDormant) { preserveWakeComposer(session.id); setTimeout(() => wakeSurface.settle(session.id, \'ok\'), 0); }')
    < created.indexOf("if (session.purpose === 'xresearch-research')"), '统一收口在所有早返回分支之前');
  const resume = r.slice(r.indexOf('async function resumeDormantSession('));
  assert.ok(resume.indexOf('preserveWakeComposer(hubId);') > 0 && resume.indexOf('preserveWakeComposer(hubId);') < resume.indexOf('void selectSession(hubId'));
  assert.match(r, /if \(_wakeKeepOptimistic\.delete\(sessionId\)\) opts = \{ \.\.\.opts, keepOptimistic: true \};/);
  assert.match(r, /const keptOptimistic = opts\.keepOptimistic === true/);
  // 状态行的转圈属于短时加载，不被无限动画预算提前掐掉。
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'animation-budget.js'), 'utf8'), /'wake-status-spin'/);
});

// 审查 r1 P1-4：唤醒失败后不再每 250 ms 空转；会话已关或已醒的失败项收掉；窗口看不见时这一拍不画。
test('唤醒失败：停掉走秒定时器；失败项在会话已醒或已关后收掉', () => {
  const document = fakeDocument();
  const sessions = new Map([['s', { kind: 'codeagent', status: 'dormant' }]]);
  let ticking = 0, cleared = 0, tickFn = null;
  let repaints = 0, clock = 1000;
  const ws = createWakeSurface({ document, getSession: id => sessions.get(id), getActiveSessionId: () => 's', now: () => clock, onChange: () => { repaints += 1; },
    setTimer: () => ({}), clearTimer: () => {}, setTick: fn => { ticking += 1; tickFn = fn; return ticking; }, clearTick: () => { cleared += 1; } });
  ws.begin('s', 'starting');
  assert.equal(ticking, 1, '进行中才走秒');
  ws.fail('s', new Error('启动失败'));
  assert.equal(cleared, 1, '全是失败项就停掉定时器');
  assert.ok(ws.stateOf('s'), '失败项留着，状态行给重试');
  sessions.get('s').status = 'idle';
  ws.paint();
  assert.equal(ws.stateOf('s'), null, '会话已经醒了：失败项收掉');
  ws.begin('s', 'starting'); ws.fail('s', 'x');
  sessions.delete('s'); ws.paint();
  assert.equal(ws.stateOf('s'), null, '会话已关：失败项收掉');
  ws.begin('t', 'starting');
  repaints = 0;
  document.hidden = true;
  tickFn();
  assert.equal(repaints, 0, '窗口看不见：这一拍不画');
  document.hidden = false;
  // 2026-12-07 复审：走秒只在整秒文字变了才通知重画，这里让时间走过一秒。
  clock += 2000;
  tickFn();
  assert.ok(repaints > 0, '回来后照常走秒');
});

test('重试时会话已不在休眠：收掉失败状态行（按钮不卡在「重试中…」）', () => {
  const r = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  assert.match(r, /onRetry: id => \{ if \(sessions\.get\(id\)\?\.status === 'dormant'\) void wakeDormantChecked\(id\); else wakeSurface\.clear\(id\); \}/);
});

// 197 冒烟：点开休眠会话立刻打字，唤醒完成时输入栏重建，光标丢在页面上，接下来的字和回车都丢了。
test('唤醒完成重建输入栏：正在打字的光标回到新输入框（同步，不留空档）', () => {
  const r = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8').replace(/\r\n/g, '\n');
  const pre = r.slice(r.indexOf('function preserveWakeComposer('), r.indexOf('function showTerminal('));
  assert.match(pre, /if \(box && document\.activeElement === box\) \{ _wakeRefocus\.add\(sessionId\); setTimeout\(\(\) => focusSessionComposer\(sessionId\), 0\); \}/);
  const show = r.slice(r.indexOf('function showTerminal('));
  const mount = show.indexOf('mountFloatingInput(sessionId, termContainer, cached.terminal);');
  const refocus = show.indexOf('if (_wakeRefocus.delete(sessionId)) {');
  assert.ok(mount > 0 && refocus > mount && refocus - mount < 200, '紧跟在输入栏重建之后');
});

// 休眠会话没有在途唤醒时直接在输入框回车：发送前自己发起唤醒（与点开同一入口），不会干等到超时。
test('休眠且无在途唤醒时回车：发送路径主动发起唤醒', () => {
  const r = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8').replace(/\r\n/g, '\n');
  const fn = r.slice(r.indexOf('async function awaitDormantWakeForSend('), r.indexOf('async function resumeDormantSession('));
  assert.match(fn, /if \(!wakeSurface\.isWaking\(sessionId\) && !_pendingDormantResumes\.has\(sessionId\)\) \{\n\s+wakeSurface\.begin\(sessionId, 'checking'\);\n\s+void wakeDormantChecked\(sessionId\);/);
});
