'use strict';

// 群聊流式稳定性探针（负责人 #1151，用户 12-09 实测「流式时界面疯狂闪烁、横跳」）：
// 隔离 Hub + 2 位成员，用真实 meeting-room 渲染代码，在渲染进程里按真实节奏推流式事件 30 秒：
// 每 150 ms 一段正文（两位成员交替；中途出现未闭合的代码块），每 2 秒一次活动（工具调用），每 1 秒一次 attempt 状态推送。
// 同一套测量：每秒 DOM 变动（MutationObserver 记录数）、被替换的回答卡片数、整面重画次数（消息列表容器换掉或一次换掉 ≥2 张卡）、
// CLS（layout-shift）、滚动跳变（停在底部时 scrollTop 往回跳或一次跳 >120px）、在答卡片高度来回变化次数。
// 用法：node tests/e2e-gc-stream-stability-cdp.js [--seconds 30] [--label before]
// 结果 JSON 和 2 张关键帧写到 output/playwright/gc-stream-stability/。

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback; };
const SECONDS = Number(arg('seconds', 30)) || 30;
const LABEL = String(arg('label', 'run')).replace(/[^\w-]/g, '');
const ROOT = path.resolve(__dirname, '..');
const RUN_ID = `${Date.now()}-${process.pid}`;
const TEMP_ROOT = path.join(os.tmpdir(), `hub-gc-stream-${RUN_ID}`);
const DATA_DIR = path.join(TEMP_ROOT, 'hub-data');
const WORK_DIR = path.join(TEMP_ROOT, 'workspace');
const FAKE_BIN_DIR = path.join(TEMP_ROOT, 'fake-bin');
const OUT_DIR = process.env.HUB_GC_STREAM_OUT || path.join(ROOT, 'output', 'playwright', 'gc-stream-stability');
const MEETING_ID = 'meeting-gc-stream-e2e';
const MEMBERS = [
  { hubId: 'member-stream-a', title: '链路自适应分析', ccSessionId: '44444444-4444-4444-8444-444444444444' },
  { hubId: 'member-stream-b', title: '调度器复核', ccSessionId: '55555555-5555-4555-8555-555555555555' },
];
const QUESTION = '边缘用户 MCS 偏保守，OLLA 步长和调度各该怎么调？';

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer(); server.unref(); server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(error => error ? reject(error) : resolve(port)); });
  });
}
async function waitFor(label, fn, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs; let last = null;
  while (Date.now() < deadline) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await _waitMs(150); }
  throw new Error(`Timed out waiting for ${label}${last ? ': ' + last.message : ''}`);
}
function answerEntry(member) {
  const dir = path.join(DATA_DIR, 'task-docs', MEETING_ID, 'answers', 'turn-1', member.hubId);
  return { kind: 'plain', dir, ready: path.join(dir, '回答.md'), memberId: member.hubId, speaker: member.title, at: Date.now() };
}
function writeFixtures() {
  fs.mkdirSync(FAKE_BIN_DIR, { recursive: true });
  const fakeCliPath = path.join(FAKE_BIN_DIR, 'fake-cli.js');
  fs.writeFileSync(fakeCliPath, "'use strict';\nprocess.stdout.write('[fake-cli]\\r\\n');\nsetInterval(() => {}, 60000);\n", 'utf8');
  fs.writeFileSync(path.join(FAKE_BIN_DIR, 'claude.cmd'), `@echo off\r\n"${process.execPath}" "${fakeCliPath}" claude %*\r\n`, 'utf8');
  for (const dir of [WORK_DIR, DATA_DIR, path.join(DATA_DIR, 'meetings'), path.join(DATA_DIR, 'arena-prompts')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify({ providers: { claude: { backend: 'subscription' } } }, null, 2), 'utf8');
  const now = Date.now();
  const claudeDir = path.join(TEMP_ROOT, 'claude-projects', 'gc-stream');
  fs.mkdirSync(claudeDir, { recursive: true });
  const sessions = MEMBERS.map(member => {
    const transcript = path.join(claudeDir, `${member.ccSessionId}.jsonl`);
    fs.writeFileSync(transcript, JSON.stringify({ type: 'user', uuid: 'u0', timestamp: new Date(now - 90000).toISOString(), sessionId: member.ccSessionId, cwd: WORK_DIR, message: { role: 'user', content: '准备' } }) + '\n', 'utf8');
    return { schemaVersion: 1, hubId: member.hubId, kind: 'claude', title: member.title, cwd: WORK_DIR, meetingId: MEETING_ID, ccSessionId: member.ccSessionId, transcriptPath: transcript, lastMessageTime: now - 60000, updatedAt: now - 60000 };
  });
  // 历史上已有几轮问答，消息列表有一定长度（整面重画的代价才看得出来）。
  const history = [];
  let seq = 1;
  for (let n = 1; n <= 6; n++) {
    history.push({ id: `u${n}`, seq: seq++, turnNum: n, role: 'user', content: `第 ${n} 轮问题：${QUESTION}`, createdAt: now - 600000 + n * 1000 });
    for (const m of MEMBERS) history.push({ id: `a${n}-${m.hubId}`, seq: seq++, turnNum: n, role: 'assistant', sid: m.hubId, memberId: m.hubId, speaker: m.title,
      content: `第 ${n} 轮 ${m.title} 的回答：\n\n- 要点一：BLER 目标 10%\n- 要点二：步长 0.3 dB\n\n\`\`\`\nolla.step_up = 0.3\n\`\`\``, status: 'completed', answer: { state: 'delivered', outcome: 'ready', at: now }, createdAt: now - 600000 + n * 1000 });
  }
  history.push({ id: 'u7', seq: seq++, turnNum: 7, role: 'user', content: QUESTION, createdAt: now - 40000 });
  const meeting = {
    schemaVersion: 2, id: MEETING_ID, title: '流式稳定性', scene: 'general', mode: 'free', groupChat: true,
    groupMode: 'deliberation', workspace: WORK_DIR, workspaceLabel: 'OLLA', createdAt: now - 600000, updatedAt: now - 60000,
    lastMessageTime: now - 60000, subSessions: MEMBERS.map(m => m.hubId), slotSpecs: MEMBERS.map(() => ({ kind: 'claude' })),
    participants: [0, 1], _cursors: Object.fromEntries(MEMBERS.map(m => [m.hubId, 0])), _nextIdx: 0, _timeline: [],
  };
  fs.writeFileSync(path.join(DATA_DIR, 'meetings', `${MEETING_ID}.json`), JSON.stringify(meeting), 'utf8');
  fs.writeFileSync(path.join(DATA_DIR, 'arena-prompts', `${MEETING_ID}-groupchat.json`), JSON.stringify({
    meetingId: MEETING_ID, currentMode: 'idle', currentTurn: 7, nextMessageSeq: seq, turns: [], messages: history,
    answerFiles: { 7: Object.fromEntries(MEMBERS.map(m => [m.hubId, { ...answerEntry(m), dir: answerEntry(m).dir.replace('turn-1', 'turn-7'), ready: answerEntry(m).ready.replace('turn-1', 'turn-7') }])) },
  }), 'utf8');
  fs.writeFileSync(path.join(DATA_DIR, 'state.json'), JSON.stringify({ version: 1, cleanShutdown: true, immersiveByMeeting: {}, meetings: [meeting], sessions }, null, 2), 'utf8');
}

const INSTALL = `(() => {
  const { ipcRenderer } = require('electron');
  window.__gcOverlay = null; window.__gcRev = 1000;
  const original = ipcRenderer.invoke.bind(ipcRenderer);
  ipcRenderer.invoke = async (channel, ...rest) => {
    const r = await original(channel, ...rest);
    if (channel === 'groupchat:get-state' && r && window.__gcOverlay && rest[0]?.meetingId === ${JSON.stringify(MEETING_ID)}) return { ...r, ...JSON.parse(JSON.stringify(window.__gcOverlay)), revision: window.__gcRev };
    return r;
  };
  window.__gcPush = (channel, payload) => { window.__gcRev += 1; ipcRenderer.emit(channel, {}, { meetingId: ${JSON.stringify(MEETING_ID)}, revision: window.__gcRev, ...payload }); };
  return true;
})()`;

// 在渲染进程里按真实节奏推流式事件，同时测量。
const RUN = (seconds, sids) => `(async () => {
  const b0 = document.querySelector('.mr-gc-messages'); if (b0) b0.scrollTop = b0.scrollHeight;
  const sids = ${JSON.stringify(sids)};
  const box = document.querySelector('.mr-gc-messages');
  const panelRoot = box.parentElement;
  const m = { mutations: 0, records: 0, replacedCards: 0, fullRebuilds: 0, containerSwaps: 0, cls: 0, shifts: 0, scrollJumps: 0, heightFlips: 0, leftBottom: 0, pulledBack: 0, cardsSeen: 0, frames: 0, perSecond: [], byArea: {}, byClass: {} };
  let boxRef = box;
  const isCard = n => n.nodeType === 1 && n.classList && n.classList.contains('mr-gc-msg');
  const mo = new MutationObserver(list => {
    m.records += list.length;
    let removedCards = 0;
    for (const r of list) {
      m.mutations += 1;
      const el = r.target.nodeType === 1 ? r.target : r.target.parentElement;
      const key = (el && (el.closest('.gc-journal-text') ? 'card-body' : el.closest('.mr-gc-meta, .gc-journal-head, .mr-gc-answer-status') ? 'card-header/status' : el.closest('.gc-journal-actions, .gc-journal-menu') ? 'card-buttons' : el.closest('.conversation-header-activity, .mr-gc-activity') ? 'card-activity' : el.closest('.mr-gc-msg') ? 'card-other' : el.closest('.mr-gc-messages') ? 'list' : 'outside-list')) || 'unknown';
      m.byArea[key] = (m.byArea[key] || 0) + 1;
      if (el) { const cls = (r.type + ':' + el.tagName.toLowerCase() + '.' + String(el.className || '').split(/\s+/).slice(0, 2).join('.') + (r.attributeName ? '@' + r.attributeName : '')).slice(0, 80); m.byClass[cls] = (m.byClass[cls] || 0) + 1; }
      for (const n of r.removedNodes) { if (isCard(n)) removedCards++; else if (n.nodeType === 1 && n.querySelectorAll) removedCards += n.querySelectorAll('.mr-gc-msg').length; if (n === boxRef || (n.nodeType === 1 && n.contains && n.contains(boxRef))) m.containerSwaps++; }
    }
    m.replacedCards += removedCards;
    if (removedCards >= 2) m.fullRebuilds++;
  });
  mo.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
  const po = new PerformanceObserver(list => { for (const e of list.getEntries()) { if (!e.hadRecentInput) { m.cls += e.value; m.shifts++; } } });
  po.observe({ type: 'layout-shift', buffered: false });
  // 每帧：滚动跳变、在答卡片高度变化方向。
  const lastH = {}, lastDir = {};
  let lastTop = null, running = true, wasAtBottom = true, userScrolled = false;
  const t0 = performance.now();
  const frame = () => {
    if (!running) return;
    m.frames++;
    const b = document.querySelector('.mr-gc-messages');
    if (b) {
      if (b !== boxRef) { boxRef = b; }
      const atBottom = b.scrollHeight - b.scrollTop - b.clientHeight < 40;
      const t = (performance.now() - t0) / 1000;
      // 前 2/3：用户停在底部看最新——跟不住（上一帧在底、这一帧不在底）或往回跳都算跳变。
      // 后 1/3：用户往上翻了 400px——之后再被自动拉回底部算「强拉」。
      if (lastTop !== null && !userScrolled) {
        const d = b.scrollTop - lastTop;
        if (d < -2) m.scrollJumps++;
        if (wasAtBottom && !atBottom) m.leftBottom++;
      }
      if (userScrolled && lastTop !== null && b.scrollTop - lastTop > 50) m.pulledBack++;
      if (!userScrolled && t > ${seconds} * 2 / 3) { userScrolled = true; b.scrollTop = Math.max(0, b.scrollTop - 400); b.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true })); }
      wasAtBottom = atBottom;
      lastTop = b.scrollTop;
      for (const sid of sids) {
        const card = b.querySelector('.mr-gc-msg[data-gc-msg-id="pending-' + sid + '"]');
        if (!card) continue;
        m.cardsSeen++;
        const h = Math.round(card.getBoundingClientRect().height);
        if (lastH[sid] !== undefined && h !== lastH[sid]) {
          const dir = Math.sign(h - lastH[sid]);
          if (lastDir[sid] && dir !== lastDir[sid]) m.heightFlips++;
          lastDir[sid] = dir;
        }
        lastH[sid] = h;
      }
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  // 流式事件：两位成员交替，每 150 ms 一段；第 8 秒起 A 进入一个未闭合的代码块，第 16 秒闭合。
  const words = '链路自适应 BLER 目标 10% 时，上调过快会引发反复回退；建议把上调步长降到 0.3 dB，下调保持 1 dB，并观察 CQI 上报的抖动。'.split('');
  const text = { [sids[0]]: '', [sids[1]]: '' };
  let i = 0, tick = 0;
  const statusTimer = setInterval(() => { for (const sid of sids) window.__gcPush('groupchat-attempt-changed', { turnNum: 7, sid, attemptId: 'att-' + sid, status: 'running', signalSource: 'acp' }); }, 1000);
  let tools = 0;
  const activityTimer = setInterval(() => { tools++; }, 2000);
  let lastSecond = 0, lastCount = 0;
  await new Promise(resolve => {
    const streamTimer = setInterval(() => {
      const elapsed = (performance.now() - t0) / 1000;
      if (elapsed >= ${seconds}) { clearInterval(streamTimer); resolve(); return; }
      const sid = sids[tick++ % sids.length];
      let chunk = words.slice(i % words.length, (i % words.length) + 12).join(''); i += 12;
      if (sid === sids[0] && elapsed > 8 && !text[sid].includes('\`\`\`py')) chunk += '\\n\\n\`\`\`py\\nstep_up = 0.3\\n';
      if (sid === sids[0] && elapsed > 16 && text[sid].includes('\`\`\`py') && !text[sid].includes('\`\`\`\\n\\n后续')) chunk += '\\n\`\`\`\\n\\n后续';
      text[sid] += chunk;
      const displayMessages = tools ? [{ phase: 'activity', role: 'assistant', text: '', toolCalls: Array.from({ length: tools }, (_, k) => ({ name: 'Read', input: { file_path: 'cfg' + k + '.yaml' }, status: k === tools - 1 ? 'running' : 'completed' })) }] : undefined;
      window.__gcPush('groupchat-partial-update', { turnNum: 7, sid, attemptId: 'att-' + sid, status: 'streaming', text: text[sid], ...(sid === sids[0] && displayMessages ? { displayMessages } : {}) });
      const sec = Math.floor(elapsed);
      if (sec > lastSecond) { m.perSecond.push(m.mutations - lastCount); lastCount = m.mutations; lastSecond = sec; }
    }, 150);
  });
  clearInterval(statusTimer); clearInterval(activityTimer);
  await new Promise(r => setTimeout(r, 400));
  running = false; mo.disconnect(); po.disconnect();
  m.seconds = ${seconds};
  m.mutationsPerSec = +(m.mutations / ${seconds}).toFixed(1);
  m.replacedCardsPerSec = +(m.replacedCards / ${seconds}).toFixed(1);
  m.cls = +m.cls.toFixed(4);
  m.byClass = Object.fromEntries(Object.entries(m.byClass).sort((a, b) => b[1] - a[1]).slice(0, 15));
  return m;
})()`;

async function main() {
  writeFixtures();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'Path';
  const result = { runId: RUN_ID, label: LABEL, seconds: SECONDS };
  let hub = null, client = null;
  const sids = MEMBERS.map(m => m.hubId);
  try {
    hub = await launchIsolatedHub({
      dataDir: DATA_DIR, port: await reservePort(), label: 'gc-stream-stability', windowMode: 'background',
      extraEnv: { [pathKey]: `${FAKE_BIN_DIR}${path.delimiter}${process.env[pathKey] || ''}`, HUB_CLAUDE_BACKEND: 'subscription', HUB_SESSION_SEARCH_PREWARM: '0' },
    });
    await _waitMs(1000);
    client = await connectFirstPage(hub, target => target.type === 'page' && /index\.html/i.test(target.url || ''));
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await client.send('Runtime.enable');
    await waitFor('meeting in sidebar', () => client.eval(`!!document.querySelector('[data-meeting-id="${MEETING_ID}"]')`));
    await client.eval(INSTALL);
    await client.eval(`window.__gcOverlay = ${JSON.stringify({ currentMode: 'parallel', currentTurn: 7 })}`);
    await client.eval(`document.querySelector('[data-meeting-id="${MEETING_ID}"]').click()`);
    await waitFor('group panel', () => client.eval(`activeMeetingId === ${JSON.stringify(MEETING_ID)} && !!document.querySelector('.mr-gc-messages')`));
    await _waitMs(1500);
    for (const sid of sids) await client.eval(`window.__gcPush('groupchat-partial-update', ${JSON.stringify({ turnNum: 7, sid, attemptId: 'att-' + sid, status: 'thinking', text: '' })})`);
    await _waitMs(800);
    const runP = client.eval(RUN(SECONDS, sids), { timeoutMs: (SECONDS + 30) * 1000 });
    const shots = [];
    for (const at of [Math.round(SECONDS / 3), Math.round(SECONDS * 2 / 3)]) {
      await _waitMs((at - (shots.length ? Math.round(SECONDS / 3) : 0)) * 1000);
      const s = await client.send('Page.captureScreenshot', { format: 'png' });
      const file = path.join(OUT_DIR, `20261209-流式稳定性-${LABEL}-${at}s.png`);
      fs.writeFileSync(file, Buffer.from(s.data, 'base64'));
      shots.push(file);
    }
    result.metrics = await runP;
    result.shots = shots;
    // 结束：一位成员答完、卡片归位。归位按设计会整面重画一次（消息列表容器整个换掉），
    // 所以观察点挂在面板 #mr-group-chat-panel 上，容器被换掉也能如实记到（m14 审查 P1-3：以前挂在列表里面，看不到容器本身被换）。
    result.final = await client.eval(`(async () => {
      const panel = document.getElementById('mr-group-chat-panel'), box = panel.querySelector('.mr-gc-messages');
      let removed = 0, containerSwaps = 0;
      const mo = new MutationObserver(list => { for (const r of list) for (const n of r.removedNodes) { if (n.nodeType !== 1) continue; if (n === box || n.contains?.(box)) containerSwaps++; if (n.classList?.contains('mr-gc-msg')) removed++; else removed += n.querySelectorAll?.('.mr-gc-msg').length || 0; } });
      mo.observe(panel, { childList: true, subtree: true });
      window.__gcPush('groupchat-partial-update', ${JSON.stringify({ turnNum: 7, sid: sids[1], attemptId: 'att-' + sids[1], status: 'completed', text: '调度侧结论：高负载时边缘用户 RB 占比 12% 属正常。' })});
      await new Promise(r => setTimeout(r, 800)); mo.disconnect(); return { removedCards: removed, containerSwaps, settleRebuildsAtMostOnce: containerSwaps <= 1 };
    })()`);
    result.ok = true;
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    result.ok = false; result.error = error && error.stack || String(error);
    console.error(JSON.stringify(result, null, 2));
    process.exitCode = 1;
  } finally {
    fs.writeFileSync(path.join(OUT_DIR, `20261209-流式稳定性-${LABEL}.json`), JSON.stringify(result, null, 2), 'utf8');
    if (client) { try { client.close(); } catch {} }
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(TEMP_ROOT, { recursive: true, force: true }); } catch {}
  }
}

if (require.main === module) main();
module.exports = { MEETING_ID, MEMBERS, DATA_DIR, TEMP_ROOT, FAKE_BIN_DIR, INSTALL, writeFixtures, reservePort, waitFor };
