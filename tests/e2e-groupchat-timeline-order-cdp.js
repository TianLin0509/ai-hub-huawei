'use strict';

// Issue #124 群聊提示沉底：隔离 Hub + 假 CLI（成员不真回答）。
// 发送走真实界面（groupchat:turn 被拦住不派发、也不返回，模拟「本轮还在跑、认领不上」）；
// 本轮服务端快照（成员回复、系统提示、出错成员、正在说的成员）用 e2e 注入口渲染——属于模拟数据。
// 切会话再切回、重开 Hub 走真实路径（服务端状态文件）。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');

const ROOT = path.resolve(__dirname, '..');
const RUN_ID = `${Date.now()}-${process.pid}`;
const TEMP_ROOT = path.join(os.tmpdir(), `hub-gc-order-${RUN_ID}`);
const DATA_DIR = path.join(TEMP_ROOT, 'hub-data');
const WORK_DIR = path.join(TEMP_ROOT, 'workspace');
const FAKE_BIN_DIR = path.join(TEMP_ROOT, 'fake-bin');
const CODEX_HOME = path.join(TEMP_ROOT, 'codex-home');
const ARTIFACT_DIR = process.env.HUB_GC_ORDER_E2E_OUT || path.join(ROOT, 'output', 'playwright', 'group-order');
const MEETING_ID = 'meeting-gc-order-e2e';
const MEMBER_ID = 'member-gc-order-m1';
const M2 = 'member-gc-order-m2';
const M3 = 'member-gc-order-m3';
const OTHER_SESSION_ID = 'hub-claude-order-other';

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(error => error ? reject(error) : resolve(port)); });
  });
}

async function waitFor(label, fn, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try { const value = await fn(); if (value) return value; } catch (error) { lastError = error; }
    await _waitMs(150);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? ': ' + lastError.message : ''}`);
}

function writeFixtures() {
  fs.mkdirSync(FAKE_BIN_DIR, { recursive: true });
  const fakeCliPath = path.join(FAKE_BIN_DIR, 'fake-cli.js');
  // 假 CLI 保持运行：一退出会话就变「异常」，群聊项点了也不再切回（时序相关的假失败）。
  fs.writeFileSync(fakeCliPath, "'use strict';\nprocess.stdout.write('[fake-cli]\\r\\n');\nsetInterval(() => {}, 60000);\n", 'utf8');
  for (const provider of ['claude', 'codex']) {
    fs.writeFileSync(path.join(FAKE_BIN_DIR, `${provider}.cmd`), `@echo off\r\n"${process.execPath}" "${fakeCliPath}" ${provider} %*\r\n`, 'utf8');
  }
  for (const dir of [WORK_DIR, CODEX_HOME, DATA_DIR, path.join(DATA_DIR, 'meetings')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify({
    providers: {
      claude: { backend: 'subscription' },
      codex: { backend: 'subscription', subscription_profile: 'e2e', subscription_profiles: [{ id: 'e2e', label: 'E2E', home: CODEX_HOME }] },
    },
  }, null, 2), 'utf8');
  const now = Date.now();
  // 成员要有原生会话 ID 才能被唤醒（由 PATH 里的假 CLI 接住），否则会弹「唤醒失败」挡住输入框。
  const memberSid = '66666666-6666-4666-8666-666666666666';
  const otherSid = '77777777-7777-4777-8777-777777777777';
  const claudeDir = path.join(TEMP_ROOT, 'claude-projects', 'gc-paste');
  fs.mkdirSync(claudeDir, { recursive: true });
  const transcriptFor = sid => {
    const file = path.join(claudeDir, `${sid}.jsonl`);
    fs.writeFileSync(file, [
      { type: 'user', uuid: 'u1', timestamp: '2026-09-25T10:00:00Z', message: { role: 'user', content: '你好' } },
      { type: 'assistant', uuid: 'a1', timestamp: '2026-09-25T10:00:01Z', message: { role: 'assistant', model: 'claude-haiku', stop_reason: 'end_turn', content: [{ type: 'text', text: '你好' }] } },
    ].map(row => JSON.stringify({ ...row, sessionId: sid, cwd: WORK_DIR })).join('\n') + '\n', 'utf8');
    return file;
  };
  const memberTranscript = transcriptFor(memberSid);
  const m2Transcript = transcriptFor('88888888-8888-4888-8888-888888888888');
  const m3Transcript = transcriptFor('99999999-9999-4999-8999-999999999999');
  const otherTranscript = transcriptFor(otherSid);
  const meeting = {
    schemaVersion: 2, id: MEETING_ID, title: '排序验收群聊', scene: 'general', mode: 'free', groupChat: true,
    groupMode: 'deliberation', workspace: WORK_DIR, workspaceLabel: '粘贴块', createdAt: now - 60000, updatedAt: now - 60000,
    lastMessageTime: now - 60000, subSessions: [MEMBER_ID, M2, M3], slotSpecs: [{ kind: 'claude' }, { kind: 'claude' }, { kind: 'claude' }], participants: [0, 1, 2],
    _cursors: { [MEMBER_ID]: 0, [M2]: 0, [M3]: 0 }, _nextIdx: 0, _timeline: [],
  };
  fs.writeFileSync(path.join(DATA_DIR, 'meetings', `${MEETING_ID}.json`), JSON.stringify(meeting), 'utf8');
  fs.writeFileSync(path.join(DATA_DIR, 'state.json'), JSON.stringify({
    version: 1, cleanShutdown: true, immersiveByMeeting: {}, meetings: [meeting],
    sessions: [
      { schemaVersion: 1, hubId: MEMBER_ID, kind: 'claude', title: '成员一', cwd: WORK_DIR, meetingId: MEETING_ID, ccSessionId: memberSid, transcriptPath: memberTranscript, lastMessageTime: now - 60000, updatedAt: now - 60000 },
      { schemaVersion: 1, hubId: M2, kind: 'claude', title: '成员二', cwd: WORK_DIR, meetingId: MEETING_ID, ccSessionId: '88888888-8888-4888-8888-888888888888', transcriptPath: m2Transcript, lastMessageTime: now - 60000, updatedAt: now - 60000 },
      { schemaVersion: 1, hubId: M3, kind: 'claude', title: '成员三', cwd: WORK_DIR, meetingId: MEETING_ID, ccSessionId: '99999999-9999-4999-8999-999999999999', transcriptPath: m3Transcript, lastMessageTime: now - 60000, updatedAt: now - 60000 },
      { schemaVersion: 1, hubId: OTHER_SESSION_ID, kind: 'claude', title: '别的会话', cwd: WORK_DIR, ccSessionId: otherSid, transcriptPath: otherTranscript, lastMessageTime: now - 30000, updatedAt: now - 30000 },
    ],
  }, null, 2), 'utf8');
}

async function clickSelector(client, selector) {
  // 等到元素可见且没被遮挡再点（群聊面板打开后有一段布局/成员唤醒的过渡）。
  const box = await waitFor(`${selector} visible and clickable`, () => client.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width <= 0 || r.height <= 0) return null; const x = r.left + r.width / 2, y = r.top + r.height / 2; const hit = document.elementFromPoint(x, y); return (hit === el || el.contains(hit)) ? { x, y } : null; })()`), 15000);
  await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
  await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
}


// 服务端已落盘的第 1 轮：提问、两条回复，中间夹一条系统提示（重开 Hub 后要原样按此顺序）。
function writeGroupChatState(t0) {
  const dir = path.join(DATA_DIR, 'arena-prompts');
  fs.mkdirSync(dir, { recursive: true });
  const messages = [
    { id: 'u1', seq: 1, turnNum: 1, role: 'user', content: '第一轮提问', createdAt: t0 },
    { id: 'a1-m1', seq: 2, turnNum: 1, role: 'assistant', sid: MEMBER_ID, content: '成员一第一轮回答', status: 'completed', createdAt: t0 + 1000 },
    { id: 'sys1-1', seq: 3, turnNum: 1, role: 'user', speaker: '系统', content: '成员二本轮超时，已跳过', systemNote: true, noteKind: 'info', createdAt: t0 + 2000 },
    { id: 'a1-m3', seq: 4, turnNum: 1, role: 'assistant', sid: M3, content: '成员三第一轮回答', status: 'completed', createdAt: t0 + 3000 },
  ];
  fs.writeFileSync(path.join(dir, `${MEETING_ID}-groupchat.json`), JSON.stringify({
    meetingId: MEETING_ID, currentMode: 'idle', currentTurn: 1, nextMessageSeq: 5, messages,
    turns: [{ n: 1, userInput: '第一轮提问', by: { [MEMBER_ID]: '成员一第一轮回答', [M3]: '成员三第一轮回答' }, byStatus: { [MEMBER_ID]: 'completed', [M3]: 'completed' }, createdAt: t0 }], aiStats: {},
    lastDeliveredIdx: {}, lastDeliveredSeq: {}, memberIdsBySid: {}, attempts: {}, attemptEvents: [], pendingPrompts: {},
  }), 'utf8');
  return messages;
}

const readOrder = client => client.eval(`[...document.querySelectorAll('.mr-gc-messages [data-gc-msg-id]')].map(el => el.dataset.gcMsgId)`);

async function shot(client, name) {
  const s = await client.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(ARTIFACT_DIR, `20261205-m3b-${name}.png`);
  fs.writeFileSync(file, Buffer.from(s.data, 'base64'));
  return file;
}

async function openMeeting(client) {
  await waitFor('meeting in sidebar', () => client.eval(`!!document.querySelector('[data-meeting-id="${MEETING_ID}"]')`));
  // The row center can hit the expand button after switching sessions.
  await clickSelector(client, `[data-meeting-id="${MEETING_ID}"] .sl-title`);
  await waitFor('group composer', () => client.eval(`activeMeetingId === ${JSON.stringify(MEETING_ID)} && !!document.getElementById('mr-input-box')`));
}

const EXC = [];
async function launch(label) {
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'Path';
  const hub = await launchIsolatedHub({
    dataDir: DATA_DIR, port: await reservePort(), label, windowMode: 'hidden',
    extraEnv: {
      [pathKey]: `${FAKE_BIN_DIR}${path.delimiter}${process.env[pathKey] || ''}`,
      HUB_CLAUDE_BACKEND: 'subscription', HUB_CODEX_BACKEND: 'subscription', HUB_CODEX_PROFILE: 'e2e', HUB_SESSION_SEARCH_PREWARM: '0',
    },
  });
  await _waitMs(1000);
  const client = await connectFirstPage(hub, target => target.type === 'page' && /index\.html/i.test(target.url || ''));
  await client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  client.ws.on('message', data => {
    try {
      const m = JSON.parse(data.toString());
      if (m.method === 'Runtime.exceptionThrown') EXC.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') EXC.push(m.params.args.map(x => x.value || x.description || '').join(' ').slice(0, 600));
    } catch {}
  });
  await client.send('Runtime.enable');
  return { hub, client };
}

async function main() {
  writeFixtures();
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
  const t0 = Date.now() - 10 * 60_000;
  const persisted = writeGroupChatState(t0);
  const result = { runId: RUN_ID, note: '发送=真实界面路径(派发被拦住)；本轮服务端快照=模拟数据；切会话/重开 Hub=真实路径', shots: [] };
  let hub = null; let client = null;
  try {
    ({ hub, client } = await launch('gc-order-1'));
    await openMeeting(client);
    await waitFor('persisted history', async () => (await readOrder(client)).includes('a1-m3'), 60000);
    result.initialOrder = await readOrder(client);
    assert.deepEqual(result.initialOrder, ['u1', 'a1-m1', 'sys1-1', 'a1-m3']);

    // 拦住派发：本轮一直在跑、服务端始终没写回带认领编号的提问（串行/交付类发送就是这样）。
    await client.eval(`(() => {
      const { ipcRenderer } = require('electron');
      window.__groupTurns = [];
      const original = ipcRenderer.invoke.bind(ipcRenderer);
      ipcRenderer.invoke = (channel, payload, ...rest) => {
        if (channel === 'groupchat:turn') { window.__groupTurns.push(payload); return new Promise(() => {}); }
        return original(channel, payload, ...rest);
      };
    })()`);
    for (const text of ['第二轮问题 A', '补充 B', '补充 C']) {
      await clickSelector(client, '#mr-input-box');
      await client.send('Input.insertText', { text });
      await _waitMs(150);
      await clickSelector(client, '#mr-send-btn');
      await _waitMs(500);
    }
    result.dispatched = await client.eval('window.__groupTurns.length');
    const pendingUsers = await waitFor('local pending questions', async () => {
      const ids = (await readOrder(client)).filter(id => id.startsWith('pending-user-'));
      return ids.length ? ids : null;
    }, 8000);
    result.pendingUserCount = pendingUsers.length;
    result.sentShot = await shot(client, 'gc-order-sent');
    const sentAt = Date.now();

    // 注入本轮服务端快照：成员一回答（晚于提问）、成员二出错（结束时刻在中间）、一条系统提示、成员三仍在说。
    const live = {
      currentMode: 'group', currentTurn: 2, turns: [{ n: 1, userInput: '第一轮提问', by: {}, byStatus: {}, createdAt: t0 }], summarySegments: [], aiStats: {},
      messages: persisted.concat([
        { id: 'a2-m1', seq: 5, turnNum: 2, role: 'assistant', sid: MEMBER_ID, content: '成员一第二轮回答', status: 'completed', createdAt: sentAt + 1000 },
        { id: 'sys2-1', seq: 6, turnNum: 2, role: 'user', speaker: '系统', content: '成员二出错，已记录原因', systemNote: true, noteKind: 'info', createdAt: sentAt + 3000 },
      ]),
      attempts: { 'att-m2': { attemptId: 'att-m2', sid: M2, turnNum: 2, status: 'failed', completedAt: sentAt + 2000 } },
      _partialBy: {
        [M2]: { status: 'errored', attemptId: 'att-m2', reason: 'send_failed', text: '' },
        [M3]: { status: 'streaming', text: '成员三正在说……' },
      },
    };
    await client.eval(`window.MeetingRoom.debugRenderGroupChatState(${JSON.stringify(MEETING_ID)}, ${JSON.stringify(live)})`);
    await _waitMs(300);
    result.liveOrder = await readOrder(client);
    result.shots.push(await shot(client, 'gc-order-live'));
    const idx = id => result.liveOrder.indexOf(id);
    // 第一条是第 2 轮提问：落在第 1 轮之后、本轮回复之前；本轮进行中追加的两条被排成第 3、4 轮，在本轮回复之后、正在说的占位之前。
    const [first, ...queued] = pendingUsers;
    assert.ok(idx(first) > idx('a1-m3') && idx(first) < idx('a2-m1'), `本轮提问 ${first} 应在第 1 轮之后、本轮回复之前`);
    for (const id of queued) {
      assert.ok(idx(id) > idx('sys2-1') && idx(id) < idx('pending-' + M3), `排队提问 ${id} 应在本轮回复之后、正在说的占位之前`);
    }
    assert.ok(idx('pending-' + M2) > idx('a2-m1') && idx('pending-' + M2) < idx('sys2-1'), '出错成员说明按结束时刻落在中间');
    assert.equal(result.liveOrder.at(-1), 'pending-' + M3, '仍在说的成员占位在最下方');

    // 成员三说完：变成正式消息、本轮结束；占位不残留。
    // 成员二的出错说明在出错那一刻已落盘（服务端按发生顺序写在成员一回答之后、系统提示之前），轮末不再追加到最底。
    const doneMessages = live.messages.slice();
    doneMessages.splice(doneMessages.findIndex(m => m.id === 'sys2-1'), 0,
      { id: 'a2-m2', seq: 7, turnNum: 2, role: 'assistant', sid: M2, content: '', status: 'errored', statusReason: 'send_failed', attemptId: 'att-m2', createdAt: sentAt + 2000 });
    const done = { ...live, currentMode: 'idle', _partialBy: null,
      messages: doneMessages.concat([{ id: 'a2-m3', seq: 8, turnNum: 2, role: 'assistant', sid: M3, content: '成员三第二轮回答', status: 'completed', createdAt: sentAt + 4000 }]) };
    await client.eval(`window.MeetingRoom.debugRenderGroupChatState(${JSON.stringify(MEETING_ID)}, ${JSON.stringify(done)})`);
    await _waitMs(300);
    result.doneOrder = await readOrder(client);
    result.shots.push(await shot(client, 'gc-order-done'));
    assert.equal(result.doneOrder.filter(id => id.startsWith('pending-') && !id.startsWith('pending-user-')).length, 0, '占位不残留');
    // 本轮说完：成员三的正式回答接在本轮最后；还在排队的第 3、4 轮提问留在它下面。
    assert.equal(result.doneOrder.filter(id => !id.startsWith('pending-user-')).at(-1), 'a2-m3');
    // 轮中成员出错 → 轮末：出错说明与轮中位置一致（成员一回答之后、系统提示之前），不跳到最底。
    const di = id => result.doneOrder.indexOf(id);
    assert.ok(di('a2-m2') > di('a2-m1') && di('a2-m2') < di('sys2-1'), '出错说明轮末不跳位');
    for (const id of queued) assert.ok(result.doneOrder.indexOf(id) > result.doneOrder.indexOf('a2-m3'));

    // 切到别的会话再切回：重新从服务端取状态，顺序仍正确。
    await clickSelector(client, `.session-item[data-session-id="${OTHER_SESSION_ID}"]`);
    await waitFor('switched away', () => client.eval(`activeMeetingId !== ${JSON.stringify(MEETING_ID)}`), 10000);
    await _waitMs(500);
    await openMeeting(client);
    await waitFor('history after switch', async () => (await readOrder(client)).includes('a1-m3'));
    await _waitMs(800);
    result.afterSwitchOrder = await readOrder(client);
    result.shots.push(await shot(client, 'gc-order-after-switch'));
    const sw = result.afterSwitchOrder.filter(id => !id.startsWith('pending-user-'));
    assert.deepEqual(sw.slice(0, 4), ['u1', 'a1-m1', 'sys1-1', 'a1-m3']);
    for (const id of result.afterSwitchOrder.filter(id => id.startsWith('pending-user-'))) {
      assert.ok(result.afterSwitchOrder.indexOf(id) > result.afterSwitchOrder.indexOf('a1-m3'));
    }

    client.close(); client = null;
    await gracefulQuit(hub); hub = null;

    // 重开 Hub：只剩服务端落盘的历史，系统提示仍夹在原位置。
    ({ hub, client } = await launch('gc-order-2'));
    await openMeeting(client);
    await waitFor('history after reopen', async () => (await readOrder(client)).includes('a1-m3'));
    await _waitMs(800);
    result.reopenOrder = await readOrder(client);
    result.shots.push(await shot(client, 'gc-order-reopen'));
    assert.deepEqual(result.reopenOrder.slice(0, 4), ['u1', 'a1-m1', 'sys1-1', 'a1-m3']);
    assert.equal(result.reopenOrder.filter(id => id.startsWith('pending-')).length, 0, '重开后无残留占位');
    result.ok = true;
    result.exc = EXC.slice(-20);
    console.log(JSON.stringify(result, null, 2));
    console.log('E2E group-order: PASS');
  } catch (error) {
    result.ok = false;
    result.exc = EXC.slice(-20);
    result.error = error && error.stack || String(error);
    if (client) { try { result.failDom = await client.eval(`(() => { const t = document.querySelector('.mr-gc-thread'); return { thread: !!t, messages: (document.querySelector('.mr-gc-messages')?.innerHTML || '').slice(0, 1500), panel: (document.getElementById('mr-gc-panel')?.outerHTML || document.querySelector('[class*=gc-panel]')?.outerHTML || '').slice(0, 800) }; })()`); } catch {} try { result.failOrder = await readOrder(client); result.shots.push(await shot(client, 'gc-order-fail')); } catch {} }
    console.error(JSON.stringify(result, null, 2));
    process.exitCode = 1;
  } finally {
    fs.writeFileSync(path.join(ARTIFACT_DIR, `20261205-m3b-gc-order-${RUN_ID}.json`), JSON.stringify(result, null, 2), 'utf8');
    if (client) { try { client.close(); } catch {} }
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(TEMP_ROOT, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  }
}

main();
