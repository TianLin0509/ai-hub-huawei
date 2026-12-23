'use strict';
const assert = require('node:assert/strict');

// Separate from timings. Use the real sidebar, wheel, renderer event handlers
// and a fresh DOM on return. The fixture's last question has several screens of answers.
function inspectReading() {
  const box = document.querySelector('.mr-gc-messages'), rect = box.getBoundingClientRect();
  const cards = [...box.querySelectorAll('article[data-gc-msg-id]')];
  const first = cards.find(card => card.getBoundingClientRect().bottom > rect.top);
  const question = cards.find(card => card.dataset.gcMsgId === 'q20');
  return {
    ids: cards.map(card => card.dataset.gcMsgId),
    anchor: first.dataset.gcMsgId, offset: first.getBoundingClientRect().top - rect.top,
    questionTop: question.getBoundingClientRect().top - rect.top,
    x: rect.x + rect.width / 2, y: rect.y + rect.height / 2,
    top: box.scrollTop, height: rect.height, clientHeight: box.clientHeight,
    reading: box._cardFollowController.isReading?.(), following: box._cardFollowController.isFollowing(),
  };
}

async function checkReading(c, pair, { click, until, sleep }) {
  const read = () => c.eval('(' + inspectReading.toString() + ')()');
  const checks = pair.checks = {};
  for (const open of [pair.first, pair.back]) {
    assert.equal(open.trace.length, 1, 'single body render per open');
    assert.equal(open.ipc.filter(x => x.channel === 'groupchat:get-state').length, 1);
    assert.equal(open.ipc.filter(x => x.channel === 'squad:view').length, 1);
    assert.equal(open.ipc.find(x => x.channel === 'cli-ready-status').ready.length, pair.n);
  }
  // Wait for the latest-question landing (up to 5 s) before manual scrolling; the
  // assertion below still fails if the view never lands on the question.
  let start;
  for (const end = Date.now() + 5000; ;) {
    start = await read();
    if ((start.questionTop >= 0 && start.questionTop < start.height / 2) || Date.now() > end) break;
    await sleep(100);
  }
  await sleep(300);
  start = checks.start = await read();
  const expected = [];
  for (let t = 1; t <= 20; t++) {
    expected.push('q' + t);
    for (let i = 0; i < pair.n; i++) expected.push('a' + t + '-' + i);
  }
  assert.ok(start.ids.length >= 2 * (pair.n + 1));
  assert.deepEqual(start.ids, expected.slice(-start.ids.length), 'visible timeline in persisted order');
  assert.ok(start.questionTop >= 0 && start.questionTop < start.height / 2 && !start.following,
    'latest question visible at the top of the conversation');
  for (let i = 0; i < 2; i++) {
    await c.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: start.x, y: start.y, deltaX: 0, deltaY: -480 });
    await sleep(300);
  }
  await until(c, "document.querySelector('.mr-gc-messages').scrollTop < " + (start.top - 150));
  await sleep(500);
  const left = checks.left = await read();
  assert.notEqual(left.anchor, 'q20');
  assert.notEqual(left.anchor, start.anchor);
  assert.equal(left.reading, true, 'wheel pauses at a manual reading position');
  assert.equal(left.following, false);
  await click(c, '.session-item[data-session-id="gc-elsewhere"]');
  await until(c, "activeSessionId==='gc-elsewhere' && !activeMeetingId");
  const notice = `require('electron').ipcRenderer.emit('groupchat-partial-update', {}, {
    meetingId:'gc-perf', sid:'gc-agent-1', turnNum:20, status:'completed', attemptId:'read-test'
  })`;
  const unread = `document.querySelector('[data-meeting-id="gc-perf"]').classList.contains('need-unread')`;
  await c.eval(notice);
  checks.unread = await until(c, unread);
  await sleep(1300); // outside the sidebar double-click window
  assert.equal(await c.eval(unread), true, 'background updates must not clear unread');
  await click(c, '[data-meeting-id="gc-perf"]');
  await until(c, "activeMeetingId==='gc-perf' && window.__hubGcRenderTrace.length");
  await until(c, '!' + unread);
  await until(c, "!document.querySelector('.mr-gc-messages').__gcPinStop");
  checks.returned = await read();
  assert.equal(checks.returned.anchor, left.anchor, 'resume at the same message on return');
  assert.equal(checks.returned.reading, true, 'return must not arm a new latest-question jump');
  assert.ok(Math.abs(checks.returned.offset - left.offset) <= 3, 'resume at the same line on return');
  await c.eval(notice);
  await sleep(1200);
  await until(c, "!document.querySelector('.mr-gc-messages').__gcPinStop");
  checks.repeatedUnread = await c.eval(unread);
  assert.equal(checks.repeatedUnread, false, 'already read completion must stay read');
  const back = checks.back = await read();
  assert.deepEqual(back.ids, left.ids, 'message order after return');
  assert.equal(back.anchor, left.anchor, 'continue reading the same message');
  assert.ok(Math.abs(back.offset - left.offset) <= 3, 'same line at viewport top');
  assert.ok(Math.abs(back.top - left.top) <= 3, 'same scroll position for unchanged history');
  assert.equal(back.following, false, 'stay paused');
}

// Run an async step in the page without awaiting its promise over CDP: with
// awaitPromise the protocol may report "Promise was collected" although the page
// finished the step (seen on the test machine: the IPC inside had returned in
// 1 ms). The page stores the outcome in a window slot and we poll for it, so a
// real exception still fails the check with its own message.
let settleSeq = 0;
async function settle(c, until, source, ms = 15000) {
  const key = '__gcCheckStep' + (++settleSeq);
  await c.eval(`(window.${key} = undefined, Promise.resolve().then(() => (${source}))
    .then(v => { window.${key} = { v }; }, e => { window.${key} = { e: String(e && e.stack || e) }; }), true)`, { awaitPromise: false });
  const out = await until(c, `window.${key}`, ms);
  await c.eval(`delete window.${key}`);
  if (out.e) throw Error(out.e);
  return out.v;
}

// Exercise both a stored empty answer and a pending placeholder. The settled
// sibling and the message container must survive every member notification.
async function checkMembers(c, pair, { until }) {
  // Exercise real configure IPC without dispatching a turn. Repeating an
  // identical push must leave the message container in place.
  const configure = enabled => settle(c, until, `require('electron').ipcRenderer.invoke('squad:configure',
    {meetingId:'gc-perf',enabled:${enabled},leaderMemberId:'m1'})`);
  const initial = await c.eval('window.__hubGcRenderTrace.length');
  const enabled = await configure(true);
  assert.equal(enabled.ok, true);
  pair.checks.squadOn = await until(c, "!!document.querySelector('#mr-btn-squad.active') && !!document.querySelector('.mr-squad-strip')");
  await until(c, 'window.__hubGcRenderTrace.length > ' + initial);
  const same = await settle(c, until, `(async () => {
    const box = document.querySelector('.mr-gc-messages');
    // Evaluated inside the Hub page, where module paths resolve from renderer/ (not from this helper).
    await require(['.', 'squad-ui.js'].join('/')).load('gc-perf');
    await new Promise(resolve => setTimeout(resolve, 300));
    return box.isConnected;
  })()`);
  assert.equal(same, true, 'unchanged squad must not rebuild the panel');
  const updated = await c.eval('window.__hubGcRenderTrace.length');
  assert.equal((await configure(false)).ok, true);
  pair.checks.squadOff = await until(c, "!!document.querySelector('#mr-btn-squad:not(.active)') && !document.querySelector('.mr-squad-strip')");
  await until(c, 'window.__hubGcRenderTrace.length > ' + updated);
  const prepare = async () => {
    const id = 'gc-perf', ipc = require('electron').ipcRenderer;
    const state = await ipc.invoke('groupchat:get-state', { meetingId: id });
    state.currentMode = 'free';
    for (const sid of ['gc-agent-1','gc-agent-2']) state.turns.at(-1).byStatus[sid] = 'thinking';
    state.messages = state.messages.filter(m => m.id !== 'a20-1');
    Object.assign(state.messages.find(m => m.id === 'a20-0'), { content: '', status: 'thinking', answer: null });
    state._partialBy = { 'gc-agent-2': { status: 'thinking', text: '' } };
    window.MeetingRoom.debugRenderGroupChatState(id, state);
    const box = document.querySelector('.mr-gc-messages');
    const card = key => box.querySelector('[data-gc-msg-id="' + key + '"]');
    const sibling = card('a20-2');
    const avatar = document.querySelector('.mr-free-avatar-chk[data-slot-idx="0"]');
    window.__changeMembers = starting => {
      for (const sid of ['gc-agent-1', 'gc-agent-2', 'gc-agent-1']) {
        const session = sessions.get(sid);
        session.nativeActionError = starting ? '正在核对禁用规则' : null;
        session.status = starting ? 'dormant' : 'idle';
        window.MeetingRoom.refreshSessionMetrics(sid);
      }
    };
    window.__memberCheck = starting => box.isConnected && sibling === card('a20-2')
      && avatar.isConnected && avatar.querySelector('input').disabled === starting
      && avatar.getAttribute('aria-disabled') === String(starting)
      && ['a20-0', 'pending-gc-agent-2'].every(key => card(key)?.innerText.includes('安全自检') === starting);
    window.__changeMembers(true);
    return true;
  };
  await settle(c, until, '(' + prepare.toString() + ')()');
  pair.checks.started = await until(c, 'window.__memberCheck(true)', 4000);
  await c.eval('window.__changeMembers(false)');
  pair.checks.cleared = await until(c, 'window.__memberCheck(false)', 4000);
  // session-closed removes the entry from sessions before the next frame.
  // Keep the same checkbox disabled until its replacement appears.
  const closeAndResume = async () => {
    const sid = 'gc-agent-1', session = sessions.get(sid);
    const avatar = document.querySelector('.mr-free-avatar-chk[data-slot-idx="0"]');
    const input = avatar.querySelector('input'), checked = input.checked;
    const refresh = () => {
      window.MeetingRoom.refreshSessionMetrics(sid);
      return new Promise(resolve => requestAnimationFrame(() => resolve(input.disabled)));
    };
    sessions.delete(sid);
    let disabled;
    try { disabled = await refresh(); } finally { sessions.set(sid, session); }
    const restored = !(await refresh());
    return disabled && restored && input.isConnected && input.checked === checked;
  };
  pair.checks.restarted = await settle(c, until, '(' + closeAndResume.toString() + ')()');
  assert.equal(pair.checks.restarted, true, 'exit and restart preserve selection and availability');
}

module.exports = { checkReading, checkMembers };
