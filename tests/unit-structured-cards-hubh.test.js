'use strict';
// HUB-H 结构化会话的卡片界面（只对 channelPrimary==='structured'）：三家的实况条、Claude 卡内批准、回执小标、
// 「来自真实终端」只读标记，Claude MCP 填表 / 登录面板，以及结构化 CodeAgent 的一行小字授权。
// 非结构化会话逐字节不变由 unit-turn-card-structured-snapshot 钉住，这里只测结构化这一侧。
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeRenderer, TURNS, T0, runtime } = require('./helpers/turn-card-snapshot-cases');

function render(session, turn, extra = {}) {
  const realNow = Date.now;
  Date.now = () => T0 + 30000;
  try {
    const r = makeRenderer([session]);
    const prepared = r.prepareTurnForRender(session.id, JSON.parse(JSON.stringify(turn)), { session });
    const html = r.renderTurnCard({ ...prepared, ...extra }, {});
    r.dispose();
    return { prepared, html };
  } finally { Date.now = realNow; }
}
const running = TURNS.find(t => t.id === 'a-1');
const done = TURNS.find(t => t.id === 'a-0');
const user = TURNS.find(t => t.id === 'u-1');

test('结构化 Claude：进行中的回答有实况条与卡内批准框（允许 / 拒绝，带要跑的命令），用完的回合有完成标', () => {
  const s = { id: 'st-claude', kind: 'claude', channelPrimary: 'structured', runtimeBackend: 'claude-stream-json', cwd: 'D:/w', nativeRuntime: runtime('u-1') };
  const { prepared, html } = render(s, running);
  assert.ok(prepared.liveCard, '结构化会话才有 liveCard');
  assert.match(html, /class="turn-live"/);
  assert.match(html, /等你批准/);
  assert.match(html, /class="turn-perm"[^>]*data-request-id="req-1"/);
  assert.match(html, /data-action="perm-allow"/);
  assert.match(html, /data-action="perm-deny"/);
  assert.match(html, /npm test/);
  assert.doesNotMatch(html, /chat-message-bubble is-streaming/, '等批准时不算在输出');
  const streaming = render({ ...s, nativeRuntime: { ...runtime('u-1'), requests: [] } }, { ...running, liveStream: 'text' }).html;
  assert.match(streaming, /chat-message-bubble is-streaming/);
  const finished = render({ ...s, nativeRuntime: { ...runtime('u-1'), state: 'idle', requests: [] } }, done).html;
  assert.doesNotMatch(finished, /class="turn-live"/, '结束的回合不再有实况条');
  assert.match(finished, /turn-done-chip completed/);
});

test('结构化会话的用户消息：回执是时间旁的小标，不再整行挂在气泡下', () => {
  const s = { id: 'st-claude', kind: 'claude', channelPrimary: 'structured', runtimeBackend: 'claude-stream-json', cwd: 'D:/w', nativeRuntime: runtime('u-1') };
  const { prepared, html } = render(s, user, { promptReceipt: '已送达' });
  assert.equal(prepared.receiptCompact, true);
  assert.match(html, /class="turn-prompt-receipt is-compact"[^>]*title="已送达"/);
  assert.doesNotMatch(html, /<div class="turn-prompt-receipt"/);
  const plain = render({ ...s, channelPrimary: undefined }, user, { promptReceipt: '已送达' });
  assert.equal(plain.prepared.receiptCompact, undefined, '非结构化会话不加小标');
});

test('结构化 CodeAgent：真实终端里发起的那一轮标「来自真实终端」，卡片只读', () => {
  const s = { id: 'st-ca', kind: 'codeagent', channelPrimary: 'structured', codeagentRunMode: 'serve', runtimeBackend: 'acp', cwd: 'D:/w',
    nativeRuntime: { ...runtime('u-1'), requests: [] } };
  const { prepared, html } = render(s, { ...running, origin: 'terminal' });
  assert.equal(prepared.liveCard.fromTerminal, true);
  assert.match(html, /class="turn-live-origin"[^>]*>来自真实终端</);
  const local = render(s, running);
  assert.doesNotMatch(local.html, /来自真实终端/, '卡片里发起的回合不标');
});

test('结构化 DSH：实况条照样出；ACP 的授权请求不在卡片里重复画（由原有面板处理）', () => {
  const s = { id: 'st-dsh', kind: 'deepseek-acp', channelPrimary: 'structured', runtimeBackend: 'acp', cwd: 'D:/w',
    nativeRuntime: runtime('u-1', { requests: [{ id: 'p-1', epoch: 3, method: 'session/request_permission',
      params: { toolCall: { title: 'Bash · npm test' }, options: [{ optionId: 'a', kind: 'allow_once', name: '允许' }] } }] }) };
  const { html } = render(s, running);
  assert.match(html, /class="turn-live"/);
  assert.doesNotMatch(html, /class="turn-perm"/);
});

// ---- Claude MCP 填表 / 登录面板（renderer/claude-native-controls.js）----
class El {
  constructor(tag) { this.tagName = String(tag).toUpperCase(); this.children = []; this.style = {}; this.dataset = {}; this.textContent = ''; this.hidden = false; this.listeners = {}; this.value = ''; this.className = ''; }
  append(...nodes) { for (const n of nodes) { if (typeof n === 'string') continue; n.remove?.(); n.parentNode = this; this.children.push(n); } }
  prepend(...nodes) { this.append(...nodes); }
  replaceChildren(...nodes) { this.children.forEach(n => { n.parentNode = null; }); this.children = []; this.append(...nodes); }
  insertBefore(node, before) { node.remove?.(); node.parentNode = this; const i = before ? this.children.indexOf(before) : -1; this.children.splice(i < 0 ? this.children.length : i, 0, node); }
  remove() { if (this.parentNode) { this.parentNode.children = this.parentNode.children.filter(n => n !== this); this.parentNode = null; } }
  get lastElementChild() { return this.children.at(-1); }
  get childElementCount() { return this.children.length; }
  get isConnected() { return true; }
  contains(node) { return node === this || this.children.some(c => c.contains(node)); }
  closest(sel) { let n = this; const tag = sel.toUpperCase(); while (n) { if (n.tagName === tag) return n; n = n.parentNode; } return null; }
  all() { return this.children.flatMap(c => [c, ...c.all()]); }
  querySelectorAll(sel) { const tags = sel.split(',').map(s => s.trim().toUpperCase()); return this.all().filter(n => tags.includes(n.tagName)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  focus() {} setAttribute(k, v) { this[k] = v; } reportValidity() { return true; }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  click() { for (const fn of this.listeners.click || []) fn({ preventDefault() {}, stopPropagation() {} }); }
}
function withDocument(fn) {
  const prev = global.document;
  global.document = { createElement: tag => new El(tag) };
  return Promise.resolve().then(fn).finally(() => { if (prev === undefined) delete global.document; else global.document = prev; });
}
const texts = node => [node.textContent, ...node.children.flatMap(texts)].filter(Boolean);

test('Claude MCP 登录（url 模式）：面板说明哪个服务要登录，「我已完成」回 accept，「不登录」回 decline', () => withDocument(async () => {
  const { createClaudeNativeControls } = require('../renderer/claude-native-controls');
  const calls = [];
  const controls = createClaudeNativeControls({ sessionId: 'hub', ipcRenderer: { invoke: async (ch, payload) => { calls.push([ch, payload]); return { ok: true }; } } });
  controls.update({ id: 'hub', kind: 'claude', channelPrimary: 'structured', runtimeBackend: 'claude-stream-json',
    nativeRuntime: { epoch: 2, revision: 1, state: 'waiting', connection: 'connected', requests: [{ id: 'e1', epoch: 2, submissionId: 's1', method: 'claude/elicitation',
      params: { serverName: 'docs', mode: 'url', url: 'https://example.invalid/login', message: '请先登录' } }] } });
  assert.equal(controls.element.hidden, false);
  const box = controls.element.all().find(n => n.dataset.elicitation);
  assert.equal(box.dataset.elicitation, 'url');
  assert.ok(texts(box).some(t => /「docs」需要你登录验证/.test(t)));
  const button = label => box.all().find(n => n.tagName === 'BUTTON' && n.textContent === label);
  assert.ok(button('打开验证页面'));
  button('我已完成').click();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(calls[0], ['claude-native:respond', { sessionId: 'hub', requestId: 'e1', epoch: 2, submissionId: 's1', decision: { action: 'accept' } }]);
}));

test('Claude MCP 填表（form 模式）：按字段表生成输入框，提交前校验，缺必填项报中文错误', () => withDocument(() => {
  const { buildElicitationFields, readElicitationAnswer } = require('../renderer/elicitation-form');
  const node = (tag, text) => { const n = new El(tag); if (text != null) n.textContent = text; return n; };
  const form = new El('form');
  const schema = { type: 'object', required: ['name'], properties: { name: { type: 'string', title: '名字' }, count: { type: 'integer', title: '数量' } } };
  const fields = buildElicitationFields({ form, node, schema, order: ['count', 'name'] });
  assert.deepEqual(fields.map(f => f.name), ['count', 'name'], '按 Claude 给的字段顺序');
  assert.equal(fields[1].input.tagName, 'TEXTAREA');
  assert.equal(fields[0].input.type, 'number');
  assert.throws(() => readElicitationAnswer(fields, schema), /名字|name/);
  fields[1].input.value = '示例项目'; fields[0].input.value = '3';
  assert.deepEqual(readElicitationAnswer(fields, schema), { action: 'accept', content: { count: 3, name: '示例项目' } });
}));

test('结构化 CodeAgent 的授权用一行小字（quietPermission），非结构化 CodeAgent 照旧', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../renderer/codex-native-controls.js'), 'utf8');
  assert.match(src, /quietPermission/);
  assert.match(src, /channelPrimary === 'structured'/);
});

test('结构化会话的草稿照常持久化：主进程与渲染端同一条判断，交接中后端字段为空也算', () => {
  const { draftPersistable } = require('../core/agent-runtime-mode');
  assert.equal(draftPersistable({ kind: 'claude', runtimeBackend: 'claude-stream-json' }), true);
  assert.equal(draftPersistable({ kind: 'codeagent', channelPrimary: 'structured', runtimeBackend: null, agentRuntime: 'native' }), true);
  assert.equal(draftPersistable({ kind: 'deepseek-acp', channelPrimary: 'structured' }), true);
  assert.equal(draftPersistable({ kind: 'powershell' }), false, '普通终端会话照旧不持久化');
  assert.equal(draftPersistable(null), false);
  const main = require('fs').readFileSync(require('path').join(__dirname, '../main/ipc/prompt-submit-handlers.js'), 'utf8');
  assert.match(main, /draftStoreAccepts\(session\)/);
  const renderer = require('fs').readFileSync(require('path').join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.match(renderer, /const hasDurableDraft = session => isNativeAgent\(session\) \|\| isPtyAgentSession\(session\) \|\| session\?\.channelPrimary === 'structured';/);
});

test('结构化会话的送达回执只认主进程结算（channel-submission-settled）：送达 ✓、没发出标「没发出」；渲染端不自画 ✓', () => {
  const s = { id: 'st-claude', kind: 'claude', channelPrimary: 'structured', runtimeBackend: 'claude-stream-json', cwd: 'D:/w',
    nativeRuntime: { ...runtime('u-1'), submission: { id: 'sub-1', status: 'submitting' } } };
  const pending = render(s, user).html;
  assert.match(pending, /class="turn-prompt-receipt is-compact"[^>]*title="Hub 已接收 · 正在提交"[^>]*>提交中</);
  const delivered = render({ ...s, channelDelivered: { 'sub-1': 'confirmed' } }, user).html;
  assert.match(delivered, /class="turn-prompt-receipt is-compact"[^>]*data-tone="ok"[^>]*title="引擎已收到"[^>]*>✓</);
  const notSent = render({ ...s, channelDelivered: { 'sub-1': 'not-sent' } }, user).html;
  assert.match(notSent, /class="turn-prompt-receipt is-compact"[^>]*data-tone="error"[^>]*>没发出</);
  // CodeAgent / DSH（ACP）没有原生回执：只有结算后才画
  const acp = { id: 'st-ca', kind: 'codeagent', channelPrimary: 'structured', runtimeBackend: 'acp', cwd: 'D:/w', nativeRuntime: runtime('u-1') };
  assert.doesNotMatch(render(acp, user).html, /turn-prompt-receipt/);
  assert.match(render({ ...acp, channelDelivered: { 'sub-1': 'confirmed' } }, user).html, /class="turn-prompt-receipt is-compact"[^>]*>✓</);
  const { settledReceipt } = require('../core/native-feedback');
  assert.equal(settledReceipt('not-sent'), '没发出 · 原文已放回输入框');
  const src = require('fs').readFileSync(require('path').join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.match(src, /ipcRenderer\.on\('channel-submission-settled'/);
  assert.doesNotMatch(src, /structuredDeliveryOf/, '不再按「后面已有回答」自画 ✓');
  assert.match(src, /if \(!\['codex-app-server', 'claude-stream-json'\]\.includes\(session\?\.runtimeBackend\) && session\?\.channelPrimary !== 'structured'\) return;/);
});

test('结构化会话失败的回合在卡片里直接给「重发」；非结构化会话的失败卡不变（真机 F06）', () => {
  const failed = { ...done, nativeOutcome: 'failed', text: 'API Error: Connection error.' };
  const html = (session) => {
    const realNow = Date.now; Date.now = () => T0 + 30000;
    try {
      const r = makeRenderer([session]);
      const prepared = r.prepareTurnForRender(session.id, JSON.parse(JSON.stringify(failed)), { session });
      const out = r.renderTurnCard(prepared, { sessionId: session.id });
      r.dispose();
      return out;
    } finally { Date.now = realNow; }
  };
  const structured = { id: 'st-f', kind: 'claude', channelPrimary: 'structured', runtimeBackend: 'claude-stream-json', cwd: 'D:/w', nativeRuntime: runtime('u-0') };
  assert.match(html(structured), /data-action="retry-failed"[^>]*>重发</);
  const plain = { id: 'pl-f', kind: 'claude', runtimeBackend: 'claude-stream-json', cwd: 'D:/w', nativeRuntime: runtime('u-0') };
  assert.doesNotMatch(html(plain), /retry-failed/);
});
