'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createNativeDraftController } = require('../renderer/native-draft-controller.js');

function makeMain() {
  const m = { alive: true, store: { revision: 0, text: null } };
  m.invoke = async (channel, req) => {
    if (!m.alive) return { ok: false, error: '当前会话不支持草稿持久化', code: 'session-offline' };
    if (channel === 'native-draft:read') return { ok: true, record: { ...m.store } };
    if (req.revision !== m.store.revision) return { ok: false, error: 'conflict', code: 'NATIVE_DRAFT_CONFLICT' };
    m.store = { revision: m.store.revision + 1, text: req.text };
    return { ok: true, record: { ...m.store } };
  };
  return m;
}
const tick = () => new Promise(r => setTimeout(r, 5));

test('A2-01 断开期间写的草稿，重新 attach 后保留并落盘', async () => {
  const main = makeMain();
  let restored = null;
  const c = createNativeDraftController({ sessionId: 's', invoke: main.invoke, onRestore: t => { restored = t; } });
  await c.ready;
  c.change('第一条'); await tick();
  c.change(''); await tick();
  main.alive = false;
  c.change('断开期间写的一大段需求'); await tick();
  assert.equal(c.state.failure, null);
  main.alive = true;
  c.attach({ onRestore: t => { restored = t; }, onStatus() {} });
  await tick(); await tick();
  assert.equal(restored, '断开期间写的一大段需求');
  assert.equal(main.store.text, '断开期间写的一大段需求');
});

test('A2-02 断开时按发送不使控制器永久失败，flush 不抛错也不挂起', async () => {
  const main = makeMain();
  const c = createNativeDraftController({ sessionId: 's', invoke: main.invoke });
  await c.ready;
  c.change('没发出去的草稿'); await tick();
  main.alive = false;
  c.change(''); await tick();
  assert.equal(c.state.failure, null);
  await c.flush();
  main.alive = true;
  c.change('重连后继续改'); await tick(); await tick();
  assert.equal(c.state.failure, null);
  assert.equal(main.store.text, '重连后继续改');
});

test('主进程草稿库：休眠 / 不在主进程的会话照常读写，只拒纯终端（不再返回「当前会话不支持草稿持久化」）', async t => {
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-offline-quiet-'));
  const prevDir = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  const handlers = new Map();
  const live = { 'pty-codex': { id: 'pty-codex', kind: 'codex', agentRuntime: 'pty' }, 'gemini-1': { id: 'gemini-1', kind: 'gemini' }, ps: { id: 'ps', kind: 'powershell' } };
  const { registerPromptSubmitIpc } = require('../main/ipc/prompt-submit-handlers');
  const reg = registerPromptSubmitIpc({ handle: (n, fn) => handlers.set(n, fn) }, {
    sessionManager: { getSession: id => live[id], on() {}, off() {}, removeListener() {} },
    sendToRenderer() {}, logger: { warn() {}, log() {} }, busyQueuedOptions: { autoStart: false },
  });
  t.after(() => {
    try { reg?.dispose?.(); } catch {}
    if (prevDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prevDir;
  });
  const read = sessionId => handlers.get('native-draft:read')(null, { sessionId });
  const save = (sessionId, text, revision) => handlers.get('native-draft:save')(null, { sessionId, text, revision });
  // 休眠会话（主进程里没有）：读到空草稿、能存、存完读得回来。
  const dormant = await read('dormant-1');
  assert.equal(dormant.ok, true, dormant.error);
  assert.equal(dormant.record.text, null);
  const saved = await save('dormant-1', '休眠时写的一段话', 0);
  assert.equal(saved.ok, true, saved.error);
  assert.equal(saved.record.text, '休眠时写的一段话');
  const slim = await handlers.get('native-draft:save')(null, { sessionId:'slim', revision:0, text:'只回版本', revisionOnly:true });
  assert.deepEqual(slim.record, { revision: 1 });
  assert.equal((await read('slim')).record.text, '只回版本');
  assert.equal((await read('dormant-1')).record.text, '休眠时写的一段话');
  // 后端判断与渲染端错位的会话（如没有结构化后端的 Gemini）也照收，不再挂红字。
  assert.equal((await save('gemini-1', 'x', 0)).ok, true);
  assert.equal((await save('pty-codex', 'y', 0)).ok, true);
  // 纯终端没有输入框，照旧不收。
  const ps = await read('ps');
  assert.equal(ps.ok, false);
  assert.doesNotMatch(String(ps.error), /不支持草稿持久化/);
});

test('主进程放行范围是渲染端 draftPersistable 的超集：渲染端交来的草稿主进程不会拒收', () => {
  const { draftPersistable, draftStoreAccepts } = require('../core/agent-runtime-mode');
  const samples = [
    null, undefined,
    { kind: 'claude', runtimeBackend: 'claude-stream-json' }, { kind: 'codex', runtimeBackend: 'codex-app-server' },
    { kind: 'codex', agentRuntime: 'pty' }, { kind: 'claude', agentRuntime: 'pty' },
    { kind: 'codex', nativeRuntime: {} }, { kind: 'qwen-acp', runtimeBackend: 'acp' }, { kind: 'gemini', runtimeBackend: 'agy-acp' },
    { kind: 'codeagent', channelPrimary: 'structured', runtimeBackend: null }, { kind: 'gemini' }, { kind: 'powershell' },
  ];
  for (const s of samples) if (draftPersistable(s)) assert.equal(draftStoreAccepts(s), true, JSON.stringify(s));
  assert.equal(draftStoreAccepts(undefined), true, '休眠会话主进程里查不到也照收');
  assert.equal(draftStoreAccepts({ kind: 'powershell' }), false);
});

test('草稿提示：灰色人话 + 复制按钮，放进底栏空白处（不加高、不挤输入框），不再出现「草稿未保存，请先复制保留」', () => {
  const { draftProblemText, paintDraftNote } = require('../renderer/draft-status-note.js');
  assert.match(draftProblemText(new Error('disk full')), /框里的字还在，照常能发送/);
  assert.match(draftProblemText(Object.assign(new Error('x'), { code: 'NATIVE_DRAFT_CONFLICT' })), /另一个窗口也改过/);
  // 极简 DOM 桩：只覆盖 paintDraftNote 用到的接口。
  const make = (tag, className = '') => { const el = { tagName: tag, className, children: [], attrs: {}, listeners: {}, hidden: false, textContent: '', title: '', parentElement: null,
    classList: { contains: c => el.className.split(' ').includes(c) },
    get nextElementSibling() { const sib = el.parentElement?.children; return sib ? sib[sib.indexOf(el) + 1] || null : null; },
    setAttribute(k, v) { el.attrs[k] = v; }, append(...c) { el.children.push(...c); c.forEach(x => { x.parentElement = el; }); },
    remove() { if (el.parentElement) { const sib = el.parentElement.children; sib.splice(sib.indexOf(el), 1); el.parentElement = null; } },
    after(n) { const sib = el.parentElement.children; sib.splice(sib.indexOf(el) + 1, 0, n); n.parentElement = el.parentElement; },
    addEventListener(k, fn) { el.listeners[k] = fn; },
    querySelector(sel) { const cls = sel.slice(1); const walk = n => { for (const c of n.children) { if (c.className === cls) return c; const r = walk(c); if (r) return r; } return null; }; return walk(el); } };
    return el; };
  const document = { createElement: tag => make(tag) };
  const composer = make('div', 'composer'); const row = make('div', 'fi-composer-row'); const inputBox = make('div', 'floating-input-box');
  const rail = make('div', 'composer-rail'); const chip = make('span', 'composer-chip'); const spacer = make('span', 'composer-rail-spacer'); const send = make('button', 'floating-input-send');
  rail.append(chip, spacer, send);
  composer.append(row, rail); row.append(inputBox);
  let copied = null, text = '框里的字';
  const timers = []; const cleared = [];
  const opts = error => ({ document, inputBox, error, getText: () => text, copy: t => { copied = t; },
    setTimer: (fn) => { timers.push(fn); return timers.length; }, clearTimer: id => cleared.push(id) });
  const note = paintDraftNote(opts(new Error('当前会话不支持草稿持久化')));
  assert.equal(note.parentElement, rail, '挂在底栏里，不另起一行（输入栏高度锁死，另起一行会把底栏挤出可见区）');
  assert.equal(spacer.nextElementSibling, note, '占 spacer 的空白位置');
  assert.equal(row.children.length, 1, '不挤进横向输入行');
  assert.equal(composer.children.length, 2, 'composer 不多出一行');
  assert.equal(note.attrs.role, 'status', '不用 alert，读屏不打断');
  const [label, button] = note.children;
  assert.doesNotMatch(label.textContent, /草稿未保存|不支持草稿持久化/);
  assert.equal(button.textContent, '复制');
  button.listeners.click();
  assert.equal(copied, '框里的字');
  assert.equal(button.textContent, '已复制');
  button.listeners.click();
  assert.deepEqual(cleared, [1], '连点时先清掉上一个计时器');
  text = ''; copied = null;
  button.listeners.click();
  assert.equal(copied, null, '空框不碰剪贴板');
  assert.equal(button.textContent, '框里没有字');
  assert.equal(paintDraftNote(opts(new Error('again'))), note, '重画复用同一条提示');
  assert.equal(rail.children.length, 4);
  paintDraftNote(opts(null));
  assert.equal(note.hidden, true, '恢复正常后提示自动收起');
  note.remove();
  let retries = 0;
  const redraw = (error, state) => paintDraftNote({ ...opts(error), retry: () => { retries++; }, ...state });
  const conflict = new Error('其他窗口修改');
  const active = redraw(conflict, {empty:true});
  const action = () => active.querySelector('.native-draft-retry');
  const labelNow = () => active.querySelector('.native-draft-error-text').textContent;
  assert.equal(action().textContent, '取回草稿');
  assert.equal(active.querySelector('.native-draft-copy'), null);
  text = '正在组字';
  action().onclick();
  assert.equal(retries, 0);
  assert.match(labelNow(), /清空/);
  text = '';
  action().onclick();
  assert.equal(retries, 1);
  redraw(null, {recovering:'restore',empty:true});
  assert.equal(action().disabled,true);
  action().onclick();
  assert.equal(retries, 1);
  redraw(new Error('busy'), {reading:true, empty:true, retryFailed:true});
  assert.match(labelNow(), /重试失败/);
  assert.equal(action().textContent, '重试读取');
  assert.equal(action().disabled, false);
  redraw({code:'NATIVE_DRAFT_QUOTA'}, {empty:false});
  assert.match(labelNow(), /草稿库已满/);
  assert.ok(active.querySelector('.native-draft-copy'));
  redraw(conflict, {empty:false});
  assert.equal(action(),null);
  assert.ok(active.querySelector('.native-draft-copy'));
});

test('冲突后发送或清空只影响本框，主动取回另一稿后继续编辑', async () => {
  const main = makeMain();
  const shown = [];
  const c = createNativeDraftController({ sessionId: 's', invoke: main.invoke, onStatus: e => shown.push(e) });
  await c.ready;
  main.store = { revision: 7, text: '别的窗口' };
  c.change('本窗口'); await tick();
  assert.equal(c.state.failure?.code, 'NATIVE_DRAFT_CONFLICT');
  c.change(''); await c.flush();
  assert.deepEqual(main.store, { revision: 7, text: '别的窗口' });
  c.retry(); await c.ready;
  assert.equal(c.state.failure, null);
  assert.equal(main.store.text, '别的窗口');
  assert.equal(shown.at(-1), null, '提示收起');
  c.change('新的一条'); await tick(); await tick();
  assert.equal(main.store.text, '新的一条');
  await c.flush();
});

test('会话已永久删除：主进程拒收时安静停手，不报错、flush 不挂起', async () => {
  const shown = [];
  let calls = 0;
  const invoke = async ch => { calls++; return ch === 'native-draft:read' ? { ok: true, record: { revision: 0, text: null } } : { ok: false, error: '会话已删除', code: 'session-deleted' }; };
  const c = createNativeDraftController({ sessionId: 's', invoke, onStatus: e => shown.push(e) });
  await c.ready;
  c.change('删掉后又打的字'); await tick();
  assert.equal(c.state.failure, null);
  assert.equal(shown.filter(Boolean).length, 0);
  const before = calls;
  c.change('再打'); await tick();
  assert.equal(calls, before, '不再往主进程发');
  await c.flush();
});

test('重启前 flush：单个会话草稿失败不拖垮其他会话', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  const i = src.indexOf('createHubRestartController');
  assert.match(src.slice(i, i + 800), /Promise\.allSettled\(\[\.\.\.nativeDraftControllers\.values\(\)\]/);
});

test('渲染端不再拼红字前缀，休眠会话打字也交给草稿库', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  assert.doesNotMatch(src, /草稿未保存，请先复制保留/);
  assert.doesNotMatch(src, /status === 'dormant' && !nativeDraftControllers\.has/);
});

test('非冲突的保存失败：下次输入自动重试，成功后提示收起', async () => {
  const main = makeMain();
  let broken = false;
  const invoke = async (ch, req) => (broken && ch === 'native-draft:save') ? { ok: false, error: 'disk full' } : main.invoke(ch, req);
  const shown = [];
  const c = createNativeDraftController({ sessionId: 's', invoke, onStatus: e => shown.push(e) });
  await c.ready;
  broken = true;
  c.change('第一段'); await tick();
  assert.equal(c.state.failure?.message, 'disk full');
  assert.ok(shown.at(-1), '失败时显示提示');
  broken = false;
  c.change('第一段，接着写'); await tick(); await tick();
  assert.equal(c.state.failure, null);
  assert.equal(main.store.text, '第一段，接着写');
  assert.equal(shown.at(-1), null, '成功后提示收起');
  await c.flush();
});

test('读取失败（非冲突）：下次输入重新读取并存下', async () => {
  const main = makeMain();
  let readBroken = true;
  const invoke = async (ch, req) => (readBroken && ch === 'native-draft:read') ? { ok: false, error: 'db locked' } : main.invoke(ch, req);
  const c = createNativeDraftController({ sessionId: 's', invoke });
  await c.ready;
  assert.equal(c.state.failure?.message, 'db locked');
  readBroken = false;
  c.change('读失败后写的'); await c.ready; await tick(); await tick();
  assert.equal(c.state.failure, null);
  assert.equal(main.store.text, '读失败后写的');
});

test('冲突类失败不自动重试，免得覆盖别的窗口存下的稿', async () => {
  const main = makeMain();
  const c = createNativeDraftController({ sessionId: 's', invoke: main.invoke });
  await c.ready;
  main.store = { revision: 5, text: '别的窗口' };
  c.change('本窗口'); await tick();
  assert.ok(c.state.failure);
  c.change('本窗口再改'); await tick(); await tick();
  assert.ok(c.state.failure, '冲突保持');
  assert.equal(main.store.text, '别的窗口');
});

test('closeSessionAsSleep 在草稿 flush 失败时仍然关闭会话', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  const i = src.indexOf('async function closeSessionAsSleep');
  const body = src.slice(i, i + 900);
  assert.match(body, /try \{ await nativeDraftControllers\.get\(sessionId\)\?\.flush\(\); \}\s*catch/);
});

test('草稿库已满时追加文字不重复写盘，缩短或主动重试可恢复', async () => {
  let attempts = 0;
  const c = createNativeDraftController({sessionId: 's', invoke: async (ch, req) => {
    if (ch.endsWith(':read')) return {ok: true, record: {revision: 0, text: null}};
    if (++attempts < 3) return {ok: false, code: 'NATIVE_DRAFT_QUOTA'};
    return {ok: true, record: {revision: 1, text: req.text}};
  }});
  await c.ready;
  c.change('甲乙'); await assert.rejects(c.flush());
  c.change('甲乙丙'); c.change('甲乙丙丁'); await assert.rejects(c.flush());
  assert.equal(attempts, 1);
  c.change('甲'); await assert.rejects(c.flush());
  assert.equal(attempts, 2);
  c.change('甲乙'); c.retry(); await c.flush();
  assert.equal(c.state.current.text, '甲乙');
});

test('英文模式下整句翻译重试失败与原因', () => {
  const i18n = require('../core/i18n');
  const previous = i18n.getLanguage();
  try {
    i18n.setLanguage('en');
    const text = i18n.translate('重试失败。草稿读取失败，请重试。');
    assert.match(text, /^Retry failed[.]/);
    assert.equal(i18n.hasCjk(text),false);
  } finally { i18n.setLanguage(previous); }
});
