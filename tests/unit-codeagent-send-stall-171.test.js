'use strict';
// #171：CodeAgent 卡片模式收第一句时 30 秒没回应（prompt_async 请求超时，绿区全新用户 5/5）。
// 以前提示「可能没送到…请先到终端看一眼」（卡片模式没有终端可看），只有「确认没收到，重发」，重发还会撞上同一个卡住的 CodeAgent。
// 现在说清原因，给「重新发送」；能安全换工具时再给「改用 Claude Code 继续」——打开现成的新建会话窗口（预选 Claude Code、沿用目录），
// 建好后原文放进新会话输入框，由用户自己发（负责人 #183：不在后台自动建会话、自动发送）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createResendStrip } = require('../renderer/composer-resend-strip');
const stall = require('../core/codeagent-send-stall');
const { guardReason } = require('../core/session-permission-switch');

const serve = extra => ({ id: 's1', kind: 'codeagent', codeagentRunMode: 'serve', cwd: 'D:\\work\\demo', workspaceLabel: 'demo', ...extra });
const deps = extra => ({ guardReason, kindAllowed: () => true, isMember: () => false, ...extra });

function fakeDoc() {
  const make = tag => ({
    tagName: tag, children: [], dataset: {}, hidden: false, textContent: '', attrs: {}, listeners: {},
    append(...kids) { this.children.push(...kids); },
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    click() { for (const fn of this.listeners.click || []) fn({}); },
  });
  return { createElement: make };
}

test('说明：只认卡片模式 CodeAgent 会话的发送超时', () => {
  const help = stall.stallHelp(serve(), '发送失败：请求超时', deps());
  assert.match(help.text, /CodeAgent 30 秒没接下这条消息/);
  assert.match(help.text, /还没登录|公司网络/);
  assert.equal(help.primary, '重新发送');
  assert.equal(help.alt, '改用 Claude Code 继续');
  assert.ok(stall.stallHelp(serve({ kind: 'codeagent-resume', codeagentRunMode: undefined, acpProfileId: 'codeagent-serve' }), '请求超时', deps()));
  assert.equal(stall.stallHelp(serve({ codeagentRunMode: 'pty' }), '发送失败：请求超时', deps()), null, '终端模式不套这段话');
  assert.equal(stall.stallHelp(serve({ kind: 'claude' }), '发送失败：请求超时', deps()), null);
  assert.equal(stall.stallHelp(serve(), 'CodeAgent 拒绝了这条消息：400 bad', deps()), null);
  assert.equal(stall.stallHelp(null, '请求超时', deps()), null);
});

test('「改用 Claude Code」只在能安全换工具时给：受守卫、组队、群聊、远程、纯净版都不给（复审 P0-1）', () => {
  const noAlt = (session, extra) => { const h = stall.stallHelp(session, '发送失败：请求超时', deps(extra)); assert.ok(h); assert.equal(h.alt, undefined, JSON.stringify(session)); };
  noAlt(serve({ meetingId: 'm1' }));
  noAlt(serve({ teamId: 't1' }));
  noAlt(serve(), { isMember: s => s.id === 's1' });
  noAlt(serve({ purpose: 'teammate-visitor' }));
  noAlt(serve({ readOnly: true }));
  noAlt(serve({ autonomous: true }));
  noAlt(serve({ codeagentRemote: { host: 'x' } }));
  noAlt(serve({ codeagentMemberCard: true }));
  noAlt(serve({ codeagentLiteFeature: 'ppt' }));
  noAlt(serve(), { kindAllowed: kind => kind !== 'claude' });
  noAlt(serve(), { guardReason: () => { throw new Error('boom'); } });
});

test('新建会话窗口参数：预选 Claude Code、沿用工作目录、带上原文；不带任何权限或线路字段（全走窗口原流程）', () => {
  const opts = stall.handoffModalOptions(serve(), '帮我写个脚本');
  assert.deepEqual(opts, { kind: 'claude', handoffDraft: '帮我写个脚本', workspace: { path: 'D:\\work\\demo', label: 'demo' } });
  assert.deepEqual(stall.handoffModalOptions({ kind: 'codeagent' }, 'x'), { kind: 'claude', handoffDraft: 'x' });
});

test('防连点：1.5 秒内只放行第一次', () => {
  let t = 1000;
  const gate = stall.clickGate(1500, () => t);
  assert.equal(gate(), true);
  t += 200; assert.equal(gate(), false);
  t += 1400; assert.equal(gate(), true);
});

test('重发条：带说明时显示原因和两个按钮；点第二个按钮交出原文，条照旧挂着（原文还能重发）', () => {
  const doc = fakeDoc(), host = doc.createElement('div');
  const switched = [];
  const strip = createResendStrip(doc, host, { inputHas: () => true, resend: () => {}, alt: (t, e) => switched.push([t, e.help.alt]) });
  const [msg, retry, , alt] = strip.element.children;
  strip.show({ text: '帮我写个脚本', reason: '发送失败：请求超时', uncertain: true, help: stall.stallHelp(serve(), '发送失败：请求超时', deps()) });
  assert.match(msg.textContent, /CodeAgent 30 秒没接下这条消息/);
  assert.match(msg.textContent, /原文已放回输入框/);
  assert.doesNotMatch(msg.textContent, /终端/);
  assert.equal(retry.textContent, '重新发送');
  assert.equal(alt.hidden, false);
  assert.equal(alt.textContent, '改用 Claude Code 继续');
  alt.click();
  assert.deepEqual(switched, [['帮我写个脚本', '改用 Claude Code 继续']]);
  assert.equal(strip.isShown(), true);
  assert.equal(strip.count(), 1);
});

test('重发条：说明里没有第二个出路时按钮藏着；没有说明时原来的文案不变', () => {
  const doc = fakeDoc(), host = doc.createElement('div');
  const strip = createResendStrip(doc, host, { alt: () => {} });
  const [msg, retry, , alt] = strip.element.children;
  strip.show({ text: 'y', reason: '请求超时', uncertain: true, help: stall.stallHelp(serve({ meetingId: 'm' }), '请求超时', deps()) });
  assert.equal(alt.hidden, true);
  assert.equal(retry.textContent, '重新发送');
  strip.clear();
  strip.show({ text: 'x', reason: 'CLI 暂时不能接收输入', uncertain: true });
  assert.equal(alt.hidden, true);
  assert.equal(retry.textContent, '确认没收到，重发');
  assert.match(msg.textContent, /请先到终端看一眼/);
});

// 从 renderer.js 截出「改用 Claude Code 继续」和放草稿两段，换上假依赖跑行为。
function loadRendererHandoff() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  const start = src.indexOf('const stallHandoffGate = ');
  const end = src.indexOf('};', src.indexOf('window.__hubPrefillDraft = ')) + 2;
  assert.ok(start > 0 && end > start, '找得到这两段');
  const calls = { modal: [], toast: [], invoke: [] };
  const drafts = new Map();
  const boxes = new Map();
  const window = { WorkspaceController: { openNewSessionModal: o => calls.modal.push(o) } };
  const sessions = new Map([['s1', serve()]]);
  const env = {
    window, sessions, floatingInputDrafts: drafts,
    showToast: (text, kind) => calls.toast.push([kind, text]),
    ipcRenderer: { invoke: (...a) => { calls.invoke.push(a); return Promise.resolve({}); } },
    liveFloatingBar: id => (boxes.has(id) ? { querySelector: () => boxes.get(id) } : null),
    readContenteditablePlainText: box => box.text,
    replaceContenteditableText: (box, text) => { box.text = text; },
    saveFloatingInputDraft: (id, box) => drafts.set(id, box.text),
    require: name => (name === '../core/codeagent-send-stall' ? stall : require(name)),
  };
  const body = src.slice(start, end) + '\nreturn { continueInClaudeCode };';
  const api = new Function(...Object.keys(env), body)(...Object.values(env));
  return { ...api, calls, drafts, boxes, window };
}

test('点「改用 Claude Code 继续」：只打开新建会话窗口，不在后台建会话、不发消息；连点只开一次（复审 P0-1 / P1-1）', () => {
  const r = loadRendererHandoff();
  assert.equal(r.continueInClaudeCode('s1', '帮我写个脚本'), true);
  assert.equal(r.continueInClaudeCode('s1', '帮我写个脚本'), false);
  assert.equal(r.calls.modal.length, 1);
  assert.deepEqual(r.calls.modal[0], { kind: 'claude', handoffDraft: '帮我写个脚本', workspace: { path: 'D:\\work\\demo', label: 'demo' } });
  assert.deepEqual(r.calls.invoke, [], '不调 create-session / send-prompt');
  assert.match(r.calls.toast[0][1], /由你点发送/);
});

test('新会话建好后放草稿：输入框没建好先存着，已有内容接在后面', () => {
  const r = loadRendererHandoff();
  r.window.__hubPrefillDraft('n1', '帮我写个脚本');
  assert.equal(r.drafts.get('n1'), '帮我写个脚本');
  r.boxes.set('n2', { text: '我先写了半句  ' });
  r.window.__hubPrefillDraft('n2', '帮我写个脚本');
  assert.equal(r.boxes.get('n2').text, '我先写了半句\n帮我写个脚本');
  r.window.__hubPrefillDraft('n3', '   ');
  assert.equal(r.drafts.has('n3'), false);
});

test('新建会话窗口：只在这次打开带了原文、且会话建成时放草稿，用完即清', () => {
  // 交错创建时草稿归属、窗口与按钮归谁，由 tests/unit-20261213-handoff-flow.test.js 实际跑控制器验证；这里只留接线。
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'workspace-controller.js'), 'utf8');
  assert.match(src, /if \(!options\.preserveDraft\) handoffDraft = typeof options\.handoffDraft === 'string' \? options\.handoffDraft : '';/);
  // 交接草稿与窗口代次一起记下（审查第 1 项）；原生档开头已拦下带草稿的创建，这里只给非原生会话放草稿。
  assert.match(src, /const ticket = \{ revision, draft: handoffDraft \};/);
  assert.match(src, /const ownWindow = \(\) => ticket\.revision === modalRevision;/);
  assert.match(src, /if \((?:!native && )?session\?\.id && ticket\.draft\) \{ try \{ window\.__hubPrefillDraft\?\.\(session\.id, ticket\.draft\); \}/);
  assert.match(src, /if \(sameWindow\) \{ handoffDraft = '';[^\n]*closeNewSessionModal\(\); \}/);
});
