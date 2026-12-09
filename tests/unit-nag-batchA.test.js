'use strict';
// 牛皮癣提示第一批（2026-12-04）：删掉的提示不再出现，删后的可见反馈仍在；群聊发送没送到补一行提示。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
// Windows 默认 CRLF 检出：先把换行统一成 LF，用例里按换行切片才稳。
const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8').replace(/\r\n/g, '\n');

test('T39：终端忙时连发不再弹长文 toast，改在这句气泡上标灰色「排队中」', () => {
  const src = read('renderer/renderer.js');
  assert.doesNotMatch(src, /showToast\('上一条还没跑完/);
  assert.match(src, /chip\.textContent = '排队中 · 上一条结束后执行';/);
});

test('T42：Claude 回答中插话只在气泡上标排队，不再另弹 toast', () => {
  const src = read('renderer/renderer.js');
  assert.doesNotMatch(src, /showToast\('Claude 还在回答上一句/);
  assert.match(src, /channelUi\.markSteered\(sessionId, optimisticCard/);
});

test('S10：技能晚装提示不再每次发送都弹，选技能时与标签上的提示保留', () => {
  const src = read('renderer/renderer.js');
  assert.doesNotMatch(src, /if \(skillWarning\) showToast\(skillWarning/);
  const skills = read('renderer/composer-codeagent-skills.js');
  assert.match(skills, /chip\.dataset\.late = 'true'/);
  assert.match(skills, /if \(warning\) notify\(warning, 'warning'\)/);
});

test('B07：侧栏不再挂 Hook 离线英文红框，只记日志', () => {
  const src = read('renderer/renderer.js');
  assert.doesNotMatch(src, /Hook server offline — unread notifications/);
  assert.doesNotMatch(src, /hook-status-banner/);
  assert.match(src, /console\.warn\('\[hook-status\]'/);
});

test('D42：批量休眠成功不弹全屏模态，改轻提示', () => {
  const src = read('renderer/renderer.js');
  const i = src.indexOf("ipcRenderer.invoke('suspend-idle-sessions'");
  const body = src.slice(i, i + 1200);
  assert.doesNotMatch(body, /showHubAlert\(\(result\.count > 0/);
  assert.match(body, /showToast\(result\.count > 0/);
});

test('D49：群聊改名成功不弹模态，失败仍提示', () => {
  const src = read('renderer/meeting-room.js');
  const i = src.indexOf("bindInlineNameEditor({\n      element: titleSpan");
  const body = src.slice(i, i + 700);
  assert.match(body, /notify: \(\) => \{\}/);
  // 批 D（D48）：失败改报错条（没有时退回轻提示），文案带「改名失败：」，不再弹模态。
  assert.match(body, /onError: message => \(window\.__hubErrorToast \|\| \(typeof window\.__hubToast === 'function' \? window\.__hubToast :[^\n]*'改名失败：' \+ message\)/);
});

test('T87：社区团队页纯成功确认删掉，失败提示与带下一步的说明保留', () => {
  const src = read('renderer/community-crew.js');
  for (const gone of ["toast('已寄出')", "toast('状态已更新')", "toast('团队签名已更新')", "toast('已刷新团队连接与来信')", "'已取消授权该目录'"]) assert.ok(!src.includes(gone), gone);
  for (const kept of ["toast('已复制')", '对方审批后才会执行', '已放行，对方下一轮', '已存入常用口径', "(r && r.error) || '撤回失败'"]) assert.ok(src.includes(kept), kept);
});

test('S51：本轮目标全部在休眠才给「唤醒并重发」；有在线目标照旧显示真实失败原因', () => {
  const src = read('renderer/meeting-room.js');
  assert.match(src, /restoreFailedSend\(\(result && result\.reason\) \|\| `AI 群聊发送失败（\$\{\(result && result\.status\) \|\| 'unknown'\}）`, result && result\.status\)/);
  assert.match(src, /const targets = _turnTargetSids\(meeting, opts\.recipientSids\);/);
  assert.match(src, /\(status === 'no_subs' \|\| status === 'no_sent'\) && targets\.length && asleep\.length === targets\.length/);
  // 横幅记住原文与收件人；草稿合并过要说清
  assert.match(src, /_showGcWakeResendNotice\(mid, \{ sids: asleep, text: opts\.userInput, recipientSids: opts\.recipientSids,/);
  assert.match(src, /这条和原来的草稿都在输入框里/);
  assert.doesNotMatch(src, /_showMeetingSendNote/);
});

test('S51：唤醒并重发——状态写回横幅 store、防重入、只按原文和原收件人重发', () => {
  const src = read('renderer/meeting-room.js');
  const i = src.indexOf('async function _wakeAndResend()');
  const body = src.slice(i, src.indexOf('function _bindSlotCardEvents', i));
  assert.match(body, /entry\.phase === 'waking' \|\| entry\.phase === 'done'\) return;/);
  assert.match(body, /_paintWakeBanner\(meetingId, entry, \{ phase: 'waking' \}\)/);
  assert.match(body, /if \(_gcSoftBanner\.get\(meetingId\) !== entry\) return;/);
  assert.match(body, /phase: 'failed', message: '成员没能唤醒/);
  assert.match(body, /boxText !== String\(entry\.text \|\| ''\)\.trim\(\)/);
  assert.match(body, /\(sendBtn && sendBtn\.disabled\) \|\| _gcViewingTurnN\[meetingId\]/);
  assert.match(body, /await handleMeetingSend\(entry\.text, meeting, \{ recipientSids: entry\.recipientSids \}\);/);
  assert.doesNotMatch(body, /sendBtn\.click\(\)/);
});

test('S51：已排队消息唤醒时显示进度，重投开始即收起横幅，失败后恢复提示', async () => {
  const src = read('renderer/meeting-room.js');
  const i = src.indexOf('async function _wakeAndResend()');
  const body = src.slice(i, src.indexOf('function _bindSlotCardEvents', i));
  const { createSoftBannerStore } = require('../renderer/groupchat-soft-banner');
  const { runInNewContext } = require('node:vm');
  for (const result of [{ ok: true }, { ok: false, reason: '成员仍不可用' }]) {
    const store = createSoftBannerStore();
    const wake = Promise.withResolvers();
    const sent = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const entry = { wakeSids: ['a'], roomQueueMessageId: 'queued-1', phase: 'idle' };
    store.set('m', entry);
    const resend = runInNewContext(body + '; _wakeAndResend;', {
      activeMeetingId: 'm',
      meetingData: { m: { id: 'm' } },
      document: { getElementById: () => null },
      sessions: new Map([['a', { status: 'dormant' }]]),
      window: { resumeDormantSession: () => wake.promise },
      _gcSoftBanner: store,
      _setGcSoftBanner: store.set,
      _paintWakeBanner: (mid, previous, patch) => store.set(mid, Object.assign(previous, patch)),
      ipcRenderer: { invoke(channel, { meetingId, messageId }) {
        sent.resolve([channel, meetingId, messageId, store.get('m')]);
        return reply.promise;
      } },
    });
    const pending = resend();
    assert.equal(store.get('m')?.phase, 'waking');
    wake.resolve(true);
    assert.deepEqual(await sent.promise, ['groupchat:retry-room-message', 'm', 'queued-1', null]);
    assert.equal(store.get('m'), null);
    reply.resolve(result);
    await pending;
    if (result.ok) assert.equal(store.get('m'), null);
    else {
      assert.equal(store.get('m')?.phase, 'failed');
      assert.equal(store.get('m')?.message, result.reason);
    }
  }
});

test('S51：_turnTargetSids 不过滤休眠：点名收件人优先，否则按勾选成员', () => {
  const src = read('renderer/meeting-room.js');
  const i = src.indexOf('function _turnTargetSids(');
  const fnSrc = src.slice(i, src.indexOf('\n  }\n', i) + 4);
  const fn = new Function(fnSrc + '; return _turnTargetSids;')();
  const m = { subSessions: ['a', 'b', 'c'], participants: [0, 2] };
  assert.deepEqual(fn(m, ['b', 'x']), ['b']);
  assert.deepEqual(fn(m, []), ['a', 'c']);
  assert.deepEqual(fn({ subSessions: ['a', 'b'] }), ['a', 'b']);
});

test('T39 兜底：没有气泡时输入框底栏挂灰字「排队中」，几秒后收起，重复发送只留一条', () => {
  const { showQueuedNote, HIDE_MS } = require('../renderer/composer-queued-note');
  const made = [];
  const el = () => { const e = { hidden: false, textContent: '', title: '', className: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } }; made.push(e); return e; };
  let placed = null;
  const spacer = { after: n => { placed = n; } };
  const rail = { querySelector: sel => sel === '.composer-rail-spacer' ? spacer : sel === '.composer-queued-note' ? placed : null };
  const parent = { classList: { contains: c => c === 'fi-composer-row' }, parentElement: { querySelector: sel => sel === '.composer-rail' ? rail : null } };
  const timers = [];
  const opts = { document: { createElement: el }, inputBox: { parentElement: parent }, setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {} };
  const note = showQueuedNote(opts);
  assert.equal(note.textContent, '排队中 · 上一条结束后执行');
  assert.equal(note.hidden, false);
  assert.equal(timers[0].ms, HIDE_MS);
  showQueuedNote(opts);
  assert.equal(made.length, 1, '重复发送复用同一条');
  timers.at(-1).fn();
  assert.equal(note.hidden, true);
});

test('S51：唤醒期间切到别的群——只读当前群的发送键；群被删就收起横幅；后台群不改写工具栏', () => {
  const src = read('renderer/meeting-room.js');
  const i = src.indexOf('async function _wakeAndResend()');
  const body = src.slice(i, src.indexOf('function _bindSlotCardEvents', i));
  assert.match(body, /const sendBtn = meetingId === activeMeetingId \? document\.getElementById\('mr-send-btn'\) : null;/);
  assert.match(body, /if \(!meeting\) \{ _setGcSoftBanner\(meetingId, null\); return; \}/);
  assert.ok(body.indexOf('if (!meeting) {') < body.indexOf('boxText !=='), '先判群还在，再比对输入框');
  const t = src.indexOf('function renderToolbar(meeting) {');
  assert.match(src.slice(t, t + 300), /if \(!meeting \|\| meeting\.id !== activeMeetingId\) return;/);
});
