'use strict';
// 2026-12-21：会话栏「⋯」里的图标显示方式——按模型（默认，原样）/ 按 Agent（只看 CLI）。CodeAgent 自身图标换成彩色「A」。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { createSessionListRenderer } = require('../renderer/session-list-renderer');
const routeView = require('../renderer/company-route-view');

function makeEl() {
  return {
    children: [], _attrs: {}, style: { setProperty() {} }, dataset: {},
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute(name, value) { this._attrs[name] = String(value); },
    addEventListener() {}, appendChild(child) { this.children.push(child); },
    getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
    set innerHTML(v) { this._html = v; this.children = []; }, get innerHTML() { return this._html || ''; },
  };
}
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function render(sessions, store = {}) {
  const sessionListEl = makeEl();
  const r = createSessionListRenderer({
    document: { createElement: makeEl, getElementById: () => null, head: makeEl(), documentElement: makeEl() },
    localStorage: { getItem: k => (k in store ? store[k] : '[]'), setItem: (k, v) => { store[k] = v; } }, sessionListEl,
    getSessions: () => new Map(sessions.map(s => [s.id, s])), getMeetings: () => ({}),
    getActiveSessionId: () => null, getActiveMeetingId: () => null,
    isAiKind: k => ['claude', 'codex', 'codeagent', 'gemini'].includes(k), modelShort: m => (m && (m.displayName || m.id)) || '',
    modelClass: () => '', escapeHtml: esc, formatTime: () => '00:00', pctClass: () => 'ok', sessionBurnRate: () => null,
    selectSession() {}, selectMeeting() {}, openContextMenu() {}, accountBadge: () => null,
  });
  r.renderSessionList();
  const rows = [];
  (function walk(el) { if (el.dataset?.sessionId) rows.push(el); (el.children || []).forEach(walk); })(sessionListEl);
  return Object.fromEntries(rows.map(el => [el.dataset.sessionId, /class="sl-kind ai-logo logo-([\w-]+)"/.exec(el.innerHTML)?.[1] || '']));
}
const now = Date.now();
const SESSIONS = [
  { id: 'caglm', kind: 'codeagent', title: 'a', status: 'idle', lastMessageTime: now, currentModel: { id: 'GLM-5.2-WX' } },
  { id: 'cads', kind: 'codeagent', title: 'b', status: 'idle', lastMessageTime: now - 1, currentModel: { id: 'deepseek-v4.1-flash' } },
  { id: 'cl', kind: 'claude', title: 'c', status: 'idle', lastMessageTime: now - 2, companyRoute: 'proxy', currentModel: { id: 'GLM-5.2-WX' } },
  { id: 'cx', kind: 'codex', title: 'd', status: 'idle', lastMessageTime: now - 3 },
];

test('按模型（默认）：和改版前一样——GLM 的 CodeAgent 会话仍是原 GLM 图标，走公司线路的 Claude 显示模型那家', t => {
  t.after(() => routeView.updateStatus({}));
  const logo = render(SESSIONS);
  assert.deepEqual(logo, { caglm: 'codeagent-glm', cads: 'deepseek', cl: 'glm', cx: 'codex' });
});

test('按 Agent：每个会话只显示它用的 CLI 图标，CodeAgent 用新图标（旧代码没有这个模式）', () => {
  const logo = render(SESSIONS, { hubSidebarIconMode: 'agent' });
  assert.deepEqual(logo, { caglm: 'codeagent', cads: 'codeagent', cl: 'claude', cx: 'codex' });
});

test('CodeAgent 图标换成彩色「A」（矢量）；原 GLM 图标留给按模型显示的 GLM 会话', () => {
  const dir = path.join(__dirname, '..', 'renderer', 'assets', 'ai-logos');
  const now = fs.readFileSync(path.join(dir, 'codeagent.svg'), 'utf8'), old = fs.readFileSync(path.join(dir, 'codeagent-glm.svg'), 'utf8');
  assert.match(now, /<title>CodeAgent<\/title>/);
  assert.match(now, /linearGradient/);
  assert.match(old, /Z\.ai/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'card-view.css'), 'utf8'), /\.logo-codeagent-glm\s*\{[^}]*codeagent-glm\.svg/);
});

test('「AI 头像与图标」四种侧栏小图标样式对原 GLM 图标照样生效（改版前 GLM 会话用的就是这几种）', () => {
  const { iconSource } = require('../renderer/appearance-icons');
  for (const style of ['round', 'tile', 'mono', 'night']) assert.ok(iconSource('codeagent-glm', style).startsWith('data:image/svg+xml'), style);
  assert.equal(iconSource('codeagent-glm', 'brand'), 'assets/ai-logos/codeagent-glm.svg');
});

test('输入栏模型按钮表示模型：公司 GLM（-WX）仍用原 GLM 图标，不跟着换成 CodeAgent 的「A」', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'composer.css'), 'utf8');
  assert.match(css, /\.composer-model-logo\.codeagent\s*\{[^}]*codeagent-glm\.svg/);
});

test('聊天头像跟着「图标显示」走：按 Agent 时 CodeAgent 会话用新「A」，按模型维持人物画像；切换后已画好的头像就地换图', t => {
  const store = {};
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } } });
  t.after(() => { if (saved) Object.defineProperty(globalThis, 'localStorage', saved); else delete globalThis.localStorage; });
  const { chatAvatarSrc, refreshChatAvatars, CODEAGENT_LOGO_SRC } = require('../renderer/chat-avatar');
  assert.equal(CODEAGENT_LOGO_SRC, 'assets/ai-logos/codeagent.svg');
  const glm = chatAvatarSrc('codeagent', { model: 'GLM-5.2-WX' }), ds = chatAvatarSrc('codeagent', { model: 'deepseek-v4.1-flash' }), cl = chatAvatarSrc('claude');
  assert.match(glm, /cel-v2\/glm\.png$/, '按模型（默认）：原画像');
  assert.match(ds, /cel-v2\/deepseek\.png$/);
  store.hubSidebarIconMode = 'agent';
  assert.equal(chatAvatarSrc('codeagent', { model: 'GLM-5.2-WX' }), CODEAGENT_LOGO_SRC);
  assert.equal(chatAvatarSrc('codeagent-resume', { model: 'deepseek-v4.1-flash' }), CODEAGENT_LOGO_SRC);
  assert.equal(chatAvatarSrc('claude'), cl, '别的 Agent 的聊天头像不变');
  const img = (kind, model, src) => ({ dataset: { avKind: kind, avModel: model }, _src: src, getAttribute() { return this._src; }, setAttribute(_k, v) { this._src = v; } });
  const imgs = [img('codeagent', 'GLM-5.2-WX', glm), img('claude', '', cl)];
  refreshChatAvatars({ querySelectorAll: () => imgs });
  assert.deepEqual(imgs.map(x => x._src), [CODEAGENT_LOGO_SRC, cl]);
  store.hubSidebarIconMode = 'model';
  refreshChatAvatars({ querySelectorAll: () => imgs });
  assert.deepEqual(imgs.map(x => x._src), [glm, cl], '切回按模型恢复画像');
});

test('聊天卡片的 AI 头像带上 kind 与模型，供切换时就地换图', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'turn-card-renderer.js'), 'utf8');
  assert.match(src, /data-av-kind="\$\{escapeHtml\(turn\.kind \|\| ''\)\}" data-av-model=/);
});
