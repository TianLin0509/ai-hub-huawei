'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { memberFrames, updateAvatar } = require('../renderer/groupchat-member-refresh');
const { registerCliStatusIpc } = require('../main/ipc/cli-status-handlers');

test('one frame for multiple members, preserve timer tick, drop superseded room', () => {
  const frames = [], changes = [];
  const queue = memberFrames(fn => frames.push(fn), (id, batch) => changes.push([id, ...batch]));
  queue('a','1');
  queue('a','2',true);
  queue('a','1');
  queue('a','2');
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.deepEqual(changes, [['a', ['1',false], ['2',true]]]);
  queue('a','3');
  queue('b','4');
  for (const run of frames) run();
  assert.deepEqual(changes[1], ['b', ['4',false]]);
  assert.equal(changes.length, 2);
});

test('member wake updates the existing accessible checkbox without changing selection', () => {
  const flags = new Set(['checked','dormant','disabled']);
  const input = { checked:true, disabled:true };
  const avatar = {
    classList: { contains: k => flags.has(k), toggle: (k,on) => on ? flags.add(k) : flags.delete(k) },
    querySelector: selector => selector === 'input' ? input : null,
    setAttribute(k,v) { this[k] = v; },
  };
  const next = { dormant:false, running:true, label:'成员' };
  assert.ok(updateAvatar(avatar,next));
  assert.deepEqual([...flags], ['checked']);
  assert.deepEqual(input,{ checked:true, disabled:false });
  assert.equal(avatar['aria-disabled'],'false');
  assert.equal(avatar.tabIndex,0);
  assert.match(avatar.title,/正在执行/);
  assert.equal(updateAvatar(avatar,next),false);
  assert.ok(updateAvatar(avatar,{ ...next, dormant:true }));
  assert.equal(input.disabled,true);
  assert.equal(avatar.tabIndex,-1);
  assert.match(avatar.title,/休眠/);
});

test('one ready IPC returns ordered statuses and retains the single-member protocol', () => {
  const handlers = {};
  registerCliStatusIpc({ handle: (k, f) => { handlers[k] = f; } }, {
    sessionManager: {
      getSession: id => id !== 'closed' && { kind:'codeagent' },
      getGroupChatReady: id => id === 'ok', getSessionBuffer: id => id,
    },
    cliReadyDetector: { markReady() {}, isReady: (id, kind, buffer) => buffer === 'ready' },
  });
  const check = ids => handlers['cli-ready-status']({},ids);
  assert.deepEqual(check(['closed','ok','waiting','ready']), [false,true,false,true]);
  assert.equal(check('ok'), true);
  assert.equal(check('closed'), false);
});

test('ready poll discards retired sessions and previous openings, retries only unresolved IDs', async () => {
  const src = require('node:fs').readFileSync(require.resolve('../renderer/meeting-room'), 'utf8');
  const poll = src.slice(src.indexOf('  function invalidateCliReady('), src.indexOf('  // IF-C3（2026-05-01）：软提醒 banner'));
  const calls = [];
  let tick, hints = 0;
  const ctx = {
    meetingData: { room:{ id:'room', groupChat:true, subSessions:['a','b'] } }, activeMeetingId:'room',
    _cliReadyCache:{}, _cliReadyPollTimer:null, _cliReadyPollInFlight:null, _gcOpenReady:new Map(),
    _refreshSoftAlert: () => hints++, clearInterval() {}, setInterval(fn) { tick = fn; return 1; },
    ipcRenderer: { invoke: (channel, ids) => new Promise(resolve => calls.push({ channel, ids, resolve })) },
  };
  require('node:vm').runInNewContext(poll, ctx);
  const first = ctx.startCliReadyPoll();
  const old = calls.shift();
  assert.equal(old.channel, 'cli-ready-status');
  const reopened = ctx.startCliReadyPoll();
  const current = calls.shift();
  old.resolve([true, true]);
  await first;
  assert.deepEqual(Object.keys(ctx._cliReadyCache), []);
  ctx.invalidateCliReady('b');
  current.resolve([true,true]);
  await reopened;
  assert.deepEqual(Object.keys(ctx._cliReadyCache), ['a']);
  const next = tick();
  assert.deepEqual(calls[0].ids, ['b']);
  calls.shift().resolve([true]);
  await next;
  assert.equal(hints, 2);
  await tick();
  assert.equal(calls.length, 0);
});

test('squad open shares the wake query, ignores unchanged results and late snapshots after a push', async t => {
  const { EventEmitter } = require('node:events');
  const ipc = new EventEmitter(), calls = [];
  ipc.invoke = () => new Promise(resolve => calls.push(resolve));
  const Module = require('node:module'), original = Module._load;
  const file = require.resolve('../renderer/squad-ui');
  delete require.cache[file];
  let ui;
  try {
    Module._load = (name,...args) => name === 'electron' ? {ipcRenderer:ipc} : original(name,...args);
    ui = require(file);
  } finally { Module._load = original; }
  t.after(() => { delete require.cache[file]; });
  const events = [], view = { meetingId:'one', config:{enabled:false}, members:[], run:null };
  ui.onChange(id => events.push(id));
  const wake = ui.load('one'), open = ui.load('one');
  assert.equal(calls.length,1);
  calls.shift()({ok:true,...view});
  await Promise.all([wake,open]);
  const same = ui.load('one');
  calls.shift()({ok:true,...view});
  await same;
  ipc.emit('squad:changed',{},view);
  assert.deepEqual(events,['one']);
  const stale = ui.load('one');
  ipc.emit('squad:changed',{}, { ...view, config:{enabled:true} });
  calls.shift()({ok:true,...view});
  assert.equal((await stale).config.enabled,true);
  assert.deepEqual(events,['one','one']);
});

test('open paints the latest state once, then accepts changes while older messages load', async () => {
  const src = require('node:fs').readFileSync(require.resolve('../renderer/meeting-room'), 'utf8');
  const refresh = src.slice(src.indexOf('  async function refreshGroupChatPanel('), src.indexOf('  function _gcSearchDimCard('));
  const room = { id: 'room', groupChat: true };
  const paints = [];
  let release, anchor, revealed = 0;
  const opening = { pending: new Promise(resolve => { release = resolve; }) };
  const ctx = {
    meetingData: { room }, activeMeetingId: 'room', _cliReadyCache: {}, _gcPanelState: {},
    _isPanelCapableMeeting: () => true, _gcHiddenSkip: () => false, _ensureGcPanel: () => ({ querySelector: () => null }),
    _syncGroupChatCacheFromServer: async () => ({ ok: true, state: { revision: 1 } }),
    _renderGcPanelInto: (_, meeting, state) => { paints.push([meeting, state.revision]); return true; },
    memberSplit: null, _gcCardById: () => null, _schedulePreflightSync() {},
    _gcRevealTurn: async () => { revealed++; },
    _gcRestoreAnchor: (_, reading) => { anchor = reading; },
  };
  require('node:vm').runInNewContext(refresh, ctx);
  const reading = { id: 'old', turn: 2 };
  const task = ctx.refreshGroupChatPanel(room, { openLatestQuestion: true, reading }, opening);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(paints.length, 0);
  ctx.meetingData.room = { ...room, title: 'updated' };
  ctx._gcPanelState.room = { revision: 2 };
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(paints, [[ctx.meetingData.room, 2]]);
  assert.equal(opening.pending, null);
  await task;
  // The saved card is not in the painted window: keep the latest-question landing,
  // never expand old rounds in the background.
  assert.equal(anchor, undefined);
  assert.equal(revealed, 0);
  // The saved card is on screen: restore it directly.
  ctx._gcCardById = (_, id) => (id === 'old' ? {} : null);
  await ctx.refreshGroupChatPanel(room, { openLatestQuestion: true, reading }, { pending: Promise.resolve() });
  assert.equal(anchor, reading);
  assert.equal(revealed, 0);
});
