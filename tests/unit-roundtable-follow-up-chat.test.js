'use strict';
// 圆桌追问只能进上一轮那个对话（2026-12-24）：网页停在别处时，先确认没有没发出的字、也不在回答，才跳回去；查不出来就不发。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createWebSessions } = require('../main/web-sessions');
const { createWebRoundtable } = require('../main/web-page-agent');

const CHAT = 'https://chat.deepseek.com/a/chat/s/first', OTHER = 'https://chat.deepseek.com/a/chat/s/other', HOME = 'https://chat.deepseek.com/';
const idle = { ready: true, unused: false, draft: false, busy: false };

async function followUp(t, { site = 'deepseek', at, past = CHAT, probe = idle, fresh = false, gate = false, then = null, joined = false }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-follow-'));
  fs.writeFileSync(path.join(dataDir, 'web-sessions.json'), JSON.stringify({ items: [{ id: 'm', site, url: at }] }));
  fs.writeFileSync(path.join(dataDir, 'web-roundtables.json'), JSON.stringify({ tables: [{ id: 't', members: ['m'], ownedMembers: ['m'], captain: 'm',
    rounds: [{ id: 'r1', kind: 'ask', fresh: true, jobs: [{ id: 'j1', member: joined ? 'gone' : 'm', prompt: '第一问', status: 'done', phase: 'attempted', text: '答', baseline: {}, url: past }] },
      ...(joined ? [{ id: 'r2', kind: 'ask', fresh: false, jobs: [{ id: 'j2', member: 'm', prompt: '换进来后第一问', status: 'done', phase: 'attempted', text: '答', baseline: {}, url: past }] }] : [])] }] }));
  const loads = [], calls = [];
  class View {
    constructor() {
      const wc = this.webContents = Object.assign(new EventEmitter(), {
        isDestroyed: () => !!wc.closed, focus() {}, close() { wc.closed = true; }, isLoading: () => false, getURL: () => wc.url, setWindowOpenHandler() {},
        loadURL: async url => {
          loads.push(url);
          const at = u => { wc.url = u; wc.emit('did-navigate', {}, u); wc.emit('did-stop-loading'); };
          if (gate && loads.length === 2) { at('http://114.114.114.114:9421/proxycontrolwarn/warning.html'); setTimeout(() => at(url), 200); } else at(url);
        },
        executeJavaScriptInIsolatedWorld: async (_, [{ code }]) => {
          if (code.includes('probeComposer(')) return typeof probe === 'function' ? probe() : probe;
          if (!code.startsWith('__hubLiteShim.call(')) return code.startsWith('typeof') ? true : [];
          const m = JSON.parse(code.slice('__hubLiteShim.call('.length, -1)); calls.push({ ...m, on: wc.url });
          return { ok: true, url: new URL(wc.url).origin + new URL(wc.url).pathname, baseline: {}, fresh: false };
        },
      });
    }
    setBackgroundColor() {} setVisible() {} setBounds() {}
  }
  const win = { isDestroyed: () => false, contentView: { children: [], addChildView() {}, removeChildView() {} } };
  const logger = { log() {}, warn() {} };
  const web = createWebSessions({ dataDir, logger, getWindow: () => win, WebContentsView: View, composerWaitMs: 1500,
    session: { fromPartition: () => ({ getUserAgent: () => '', setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }) } });
  const rt = createWebRoundtable({ dataDir, web, logger });
  t.after(() => { rt.dispose(); web.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  rt.ask({ tableId: 't', kind: 'ask', text: '追问', fresh });
  const job = () => rt.state().tables[0].rounds.at(-1).jobs[0];
  const settled = async () => { for (let i = 0; i < 400 && ['queued', 'preparing', 'sending'].includes(job().status); i++) await new Promise(r => setTimeout(r, 20)); };
  await settled();
  if (then) { then(job()); rt.resendJob({ tableId: 't', jobId: job().id }); await settled(); }
  return { job: job(), jumps: loads.slice(1), sentOn: calls.filter(c => c.type === 'YZ_SEND').map(c => c.on) };
}

test('a follow-up goes back to the chat of the previous round', async t => {
  const r = await followUp(t, { at: OTHER });
  assert.deepEqual([r.jumps, r.sentOn], [[CHAT], [CHAT]]);
});
test('the same chat with changing query parameters is not reloaded', async t => {
  const r = await followUp(t, { at: CHAT + '?from=share', past: CHAT + '?x=1' });
  assert.deepEqual([r.jumps, r.sentOn], [[], [CHAT + '?from=share']]);
});
for (const [name, probe, why] of [['an unsent draft', { ...idle, draft: true }, /没发出的字/], ['an answer in progress', { ...idle, busy: true }, /正在回答/], ['an unknown state', {}, /查不出/]])
  test('nothing is sent and the page stays when the other chat has ' + name, async t => {
    const r = await followUp(t, { at: OTHER, probe });
    assert.deepEqual([r.jumps, r.sentOn, r.job.status], [[], [], 'error']);
    assert.match(r.job.error, why);
  });
test('nothing is sent when the previous round never recorded its chat', async t => {
  const r = await followUp(t, { at: OTHER, past: HOME });
  assert.deepEqual([r.jumps, r.sentOn, r.job.status], [[], [], 'error']);
  assert.match(r.job.error, /没记到对话地址/);
});

test('resending goes through the same checks: back to the chat once the page is idle', async t => {
  let now = { ...idle, busy: true };
  const r = await followUp(t, { at: OTHER, probe: () => now, then: job => { assert.match(job.error, /等它答完/); now = idle; } });
  assert.deepEqual([r.jumps, r.sentOn], [[CHAT], [CHAT]]);
});
test('resending does not slip past an unrecorded chat into an empty one', async t => {
  const r = await followUp(t, { at: HOME, past: HOME, probe: { ...idle, unused: true }, then: job => assert.match(job.error, /没记到对话地址/) });
  assert.deepEqual([r.sentOn, r.job.status], [[], 'error']);
  assert.match(r.job.error, /没记到对话地址/);
});
test('an input box that shows up late is waited for', async t => {
  let n = 0;
  const r = await followUp(t, { at: OTHER, probe: () => (++n < 4 ? { ready: false, draft: false } : idle) });
  assert.deepEqual([r.jumps, r.sentOn], [[CHAT], [CHAT]]);
});
test('a company gateway page on the way back does not block the question afterwards', async t => {
  const r = await followUp(t, { at: OTHER, gate: true });
  assert.deepEqual([r.jumps, r.sentOn, r.job.error], [[CHAT], [CHAT], '']);
});
test('a member who joined later and never recorded a chat is not asked in whatever chat is open', async t => {
  const r = await followUp(t, { at: OTHER, past: HOME, joined: true });
  assert.deepEqual([r.sentOn, r.job.status], [[], 'error']);
});

test('chats of a second Google account count as chats', async t => {
  const chat = 'https://gemini.google.com/u/1/app/abc';
  const r = await followUp(t, { site: 'gemini', at: 'https://gemini.google.com/app/other', past: chat });
  assert.deepEqual([r.jumps, r.sentOn], [[chat], [chat]]);
});
