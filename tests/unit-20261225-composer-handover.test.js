'use strict';
// 卡片改用终端方式时输入栏的交接（renderer/composer-handover.js）。真窗口行为见 tests/e2e-composer-new-session-typing-cdp.js。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { createComposerHandover } = require('../renderer/composer-handover');
function setup() {
  const on = {}, document = { activeElement: null, addEventListener: (n, f) => { on[n] = f; } };
  const window = { setTimeout: f => setImmediate(f), getSelection: () => ({ rangeCount: 0 }) };
  const box = { isConnected: true, textContent: '写到一半', contains: n => n === box, focus: () => { document.activeElement = box; } };
  const bar = { dataset: { sessionId: 's1' }, querySelector: () => box };
  return { on, document, box, bar, h: createComposerHandover({ document, window }) };
}
test('没在组字：不等；交接时先记焦点再拆旧输入栏，只交接一次', async () => {
  const { h, bar, box, document } = setup();
  assert.equal(h.hold('s2', bar), false, '别的会话的输入栏不留');
  assert.equal(h.hold('s1', bar), true);
  assert.equal(h.isComposing('s1'), false); await h.composed('s1');
  document.activeElement = box; let disposed = 0;
  assert.equal(h.take('s1', () => { disposed++; document.activeElement = null; }).text, '写到一半', '拆之前记下的');
  assert.equal(disposed, 1); assert.equal(h.isHeld('s1'), false);
  assert.equal(h.take('s1', () => { disposed++; }), null); assert.equal(disposed, 1);
});
test('正在组字：等这个词打完；紧接着打下一个词就继续等', async () => {
  const { h, on, bar, box } = setup(); h.hold('s1', bar);
  on.compositionstart({ target: box }); assert.equal(h.isComposing('s1'), true);
  let done = false; const wait = h.composed('s1').then(() => { done = true; });
  on.compositionend(); on.compositionstart({ target: box }); await new Promise(r => setTimeout(r, 10));
  assert.equal(done, false, '下一个词已经开始，不能换');
  on.compositionend(); await wait; assert.equal(done, true);
});
test('组字途中会话被关掉或用户走开：等待要放行，不挂死', async () => {
  const { h, on, bar, box } = setup(); h.hold('s1', bar); on.compositionstart({ target: box });
  const wait = h.composed('s1'); h.drop('s1'); await wait; assert.equal(h.isHeld('s1'), false);
});
test('接线：改用终端方式时先尝试留住输入栏，留住了就不拆、不换成整屏占位；失败时在状态行给重试', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.match(src, /const heldComposer = session\?\.suspendReason === 'serve-fallback' && holdComposerForFallback\(sessionId\);\s+if \(!heldComposer\) \{/);
  assert.match(src, /if \(heldComposer\) wakeSurface\.begin\(sessionId, 'fallback'\);/);
  assert.match(src, /reasonKey === 'codeagent-serve-fallback' \|\| payload\.fallbackFailed === true\)\) restartInPlaceFailed\(/);
  assert.match(src, /if \(heldComposer && !heldCaret\) _wakeRefocus\.delete\(sessionId\);/, '等组字时点了别处，换输入栏不把光标抢回来');
});
test('DeepSeek 卡片改终端没成：失败通知带标记，界面才会收起「正在唤醒」、给重试；成功不带', async () => {
  const { handleCardRunFallback } = require('../core/dsh-card-fallback');
  const run = async restart => {
    const sent = [], info = { id: 'S', kind: 'deepseek-acp', acpSid: 'a1' };
    const sessionManager = { sessions: new Map([['S', { info, pty: { pid: 42 } }]]), updateSessionMeta() {}, emit() {} };
    await handleCardRunFallback({ sessionId: 'S' }, { sessionManager, alive: { settleMs: 0 }, restart, sendToRenderer: (ch, p) => sent.push([ch, p]) });
    return sent;
  };
  const [[channel, failed]] = await run(() => ({ ok: false, message: '起不来' }));
  assert.deepEqual([channel, failed.sessionId, failed.level, failed.fallbackFailed], ['session-notice', 'S', 'error', true]);
  assert.equal((await run(() => ({ ok: true, id: 'S' })))[0][1].fallbackFailed, undefined);
});
test('空档里按了回车又切走、切换没成：原文退回草稿，再打开时还在（以前被发送后的空稿盖掉）', async () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  const from = src.indexOf("const kept = floatingInputDrafts.get(sessionId);", src.indexOf('输入框不在页面上（整屏超时页）'));
  const code = src.slice(from, src.indexOf('}\n        }\n        clearFloatingInputStuck(bar);'.replace(/\n/g, src.includes('\r\n') ? '\r\n' : '\n'), from));
  const { createNativeDraftController } = require('../renderer/native-draft-controller');
  const controller = createNativeDraftController({ sessionId: 's1', invoke: async (_ch, request) => ({ ok: true, draft: { text: request?.text || '', revision: 1 }, text: request?.text || '', revision: 1 }) });
  controller.change('问一句'); controller.change('');
  const floatingInputDrafts = new Map(), nativeDraftControllers = new Map([['s1', controller]]);
  new Function('floatingInputDrafts', 'nativeDraftControllers', 'sessionId', 'userText', code)(floatingInputDrafts, nativeDraftControllers, 's1', '问一句');
  let shown = null; controller.attach({ onRestore: text => { shown = text; }, onStatus() {} });
  assert.equal(shown, '问一句');
});
test('空档里再点一次侧栏只还光标，但留太久（15 秒）要能照常唤醒；走开的会话把旧终端拆掉', () => {
  const { h, bar } = setup(); h.hold('s1', bar);
  assert.equal(h.isHeld('s1', 15000), true); assert.equal(h.isHeld('s1', 0), false);
  const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.match(src, /if \(heldComposerOnScreen\(id\)\) \{ if \(!opts\.keepFocus\) focusSessionComposer\(id\); return; \}/);
  assert.match(src, /dropLeftComposer\(session\.id\);\s+if \(sessionSplit\?\.handlesCreated/);
});
