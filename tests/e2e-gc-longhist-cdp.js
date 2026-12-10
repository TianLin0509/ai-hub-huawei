'use strict';

// 群聊长历史探针（负责人 #1227；同事反馈 #713/#758/#759「群聊记录很长时前台卡顿、要重启」；m16 审查 #1240 返工）：
// 隔离 Hub，真实 meeting-room 渲染。群 A：200 轮、每轮 2 位成员、长 markdown；群 B：3 轮小群；群 L：负责人群（「只看负责人」视角）。
// 一、性能：打开群首屏、切群、流式每秒 DOM 变动、结束归位（新一轮回答真的写进历史）的重画耗时与 longtask。
// 二、审查用例（每条都从默认窗口开始，互不依赖）：
//   P1-1 被进度页盖住时：history-updated / detached-partial / 轮结束都不拉全量状态、不碰 DOM；
//   P1-2 切回来画最新：不经 openMeeting（ResizeObserver）、取状态失败后重试、整页浮层（position:fixed + body class）、窗口最小化（visibilitychange）；
//   P1-3 从别的群经全局搜索跳到 A 的第 5 轮；
//   P1-4 负责人群「只看负责人」：最近几轮全是队员时不画成空态；
//   P1-5 多选：点「加载更早」不被吞、勾满当前窗口后「全选」仍全选、自动加载进行中点「全选」；
//   P1-6 回归：问题目录、群内搜索（展开工具栏、计数先报更早轮次）、同群全局搜索、加载更早当拍有反馈且位置不跳、全量展开分批画。
// 用法：node tests/e2e-gc-longhist-cdp.js [--label before] [--turns 200] [--assert] [--profile]
// 结果 JSON 写到 output/playwright/gc-longhist/。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// 本机 CPU 占用（0–1）：耗时门槛按它放宽（m16 复审 P2-R2：别的会话把 CPU 占满时同一份代码会踩线）。取不到按 0。
function cpuLoad() {
  try {
    const out = require('node:child_process').execFileSync('powershell', ['-NoProfile', '-Command', '(Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average'], { windowsHide: true, timeout: 15000 }).toString();
    const n = Number(out.trim());
    return Number.isFinite(n) ? Math.min(1, Math.max(0, n / 100)) : 0;
  } catch { return 0; }
}
// 门槛放宽系数：空闲 1 倍，占用一半以上开始放宽，满载 2 倍。
const slackFor = load => Math.min(2, Math.max(1, 1 + (load - 0.5) * 2));
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');
const { reservePort, waitFor } = require('./e2e-gc-stream-stability-cdp.js');

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback; };
const LABEL = String(arg('label', 'run')).replace(/[^\w-]/g, '');
const TURNS = Number(arg('turns', 200)) || 200;
const ASSERT = process.argv.includes('--assert');
const PROFILE = process.argv.includes('--profile');
// --only <正则>：只跑名字匹配的审查用例（调试用；--assert 时没跑的用例照常记失败）。
const ONLY = arg('only', '') ? new RegExp(arg('only', '')) : null;
const ROOT = path.resolve(__dirname, '..');
const RUN_ID = `${Date.now()}-${process.pid}`;
const TEMP_ROOT = path.join(os.tmpdir(), `hub-gc-longhist-${RUN_ID}`);
const DATA_DIR = path.join(TEMP_ROOT, 'hub-data');
const WORK_DIR = path.join(TEMP_ROOT, 'workspace');
const FAKE_BIN_DIR = path.join(TEMP_ROOT, 'fake-bin');
const OUT_DIR = process.env.HUB_GC_LONGHIST_OUT || path.join(ROOT, 'output', 'playwright', 'gc-longhist');
const A = 'meeting-gc-longhist-a', B = 'meeting-gc-longhist-b', L = 'meeting-gc-longhist-lead';
const MEMBERS = {
  [A]: [
    { hubId: 'lh-a1', title: '链路自适应分析', cc: '66666666-6666-4666-8666-666666666661' },
    { hubId: 'lh-a2', title: '调度器复核', cc: '66666666-6666-4666-8666-666666666662' },
  ],
  [B]: [
    { hubId: 'lh-b1', title: '小群成员一', cc: '77777777-7777-4777-8777-777777777771' },
    { hubId: 'lh-b2', title: '小群成员二', cc: '77777777-7777-4777-8777-777777777772' },
  ],
  [L]: [
    { hubId: 'lh-l1', title: '负责人', cc: '88888888-8888-4888-8888-888888888881' },
    { hubId: 'lh-l2', title: '队员', cc: '88888888-8888-4888-8888-888888888882' },
  ],
};
// 第 3 轮里放一个独有关键词，测群内搜索 / 全局搜索能不能把旧轮加载出来。
const OLD_KEYWORD = '旧轮独有关键词紫藤萝';

function longMarkdown(n, title) {
  const para = `第 ${n} 轮 ${title}：边缘用户 MCS 偏保守的主因是 OLLA 上调步长与 BLER 目标不匹配；高负载时调度把 RB 优先给中心用户，边缘用户 CQI 上报抖动又让链路自适应反复回退。`;
  const rows = Array.from({ length: 4 }, (_, k) => `| 小区 ${k + 1} | ${(0.08 + k * 0.01).toFixed(2)} | ${12 + k} | ${(1.2 + k * 0.3).toFixed(1)} dB |`).join('\n');
  const code = Array.from({ length: 10 }, (_, k) => `cfg.cell[${k}].olla_step_up = ${(0.3 + k * 0.01).toFixed(2)}  # 第 ${n} 轮`).join('\n');
  return `## 第 ${n} 轮结论 · ${title}\n\n${para}\n\n${para}\n\n${para}\n\n- 要点一：BLER 目标 10%\n- 要点二：上调步长 0.3 dB，下调 1 dB\n- 要点三：CQI 滤波窗 8 个上报\n- 要点四：边缘用户 RB 占比下限 12%\n- 要点五：观察 MCS 分布与重传率\n\n| 小区 | BLER | MCS | 偏置 |\n|---|---|---|---|\n${rows}\n\n\`\`\`python\n${code}\n\`\`\`\n`;
}

function historyFor(meetingId, turns, base) {
  const members = MEMBERS[meetingId];
  const history = [];
  let seq = 1;
  for (let n = 1; n <= turns; n++) {
    if (meetingId === L && n > turns / 2) {
      // 负责人群后半段：只有派发卡（role=user 的 dispatch）和队员长回答，「只看负责人」视角下都看不见。
      history.push({ id: `${L}-d${n}`, seq: seq++, turnNum: n, role: 'user', content: `派发第 ${n} 步给队员`, dispatch: { stepIndex: 0, kind: 'dispatch' }, createdAt: base + n * 60000 });
      history.push({ id: `${L}-a${n}-lh-l2`, seq: seq++, turnNum: n, role: 'assistant', sid: 'lh-l2', memberId: 'm2', speaker: '队员', content: longMarkdown(n, '队员'), status: 'completed', createdAt: base + n * 60000 + 30000 });
      continue;
    }
    const q = n === 3 ? `第 3 轮问题：${OLD_KEYWORD} 怎么影响 OLLA？` : `第 ${n} 轮问题：边缘用户 MCS 偏保守，OLLA 步长和调度各该怎么调？`;
    history.push({ id: `${meetingId}-u${n}`, seq: seq++, turnNum: n, role: 'user', content: q, createdAt: base + n * 60000 });
    const speakers = meetingId === L ? [members[0]] : members;
    for (const m of speakers) history.push({ id: `${meetingId}-a${n}-${m.hubId}`, seq: seq++, turnNum: n, role: 'assistant', sid: m.hubId, memberId: meetingId === L ? 'm1' : m.hubId, speaker: m.title,
      content: longMarkdown(n, m.title), status: 'completed', answer: { state: 'delivered', outcome: 'ready', at: base + n * 60000 + 30000 }, createdAt: base + n * 60000 + 30000 });
  }
  return { history, seq };
}

function writeFixtures() {
  fs.mkdirSync(FAKE_BIN_DIR, { recursive: true });
  const fakeCliPath = path.join(FAKE_BIN_DIR, 'fake-cli.js');
  fs.writeFileSync(fakeCliPath, "'use strict';\nprocess.stdout.write('[fake-cli]\\r\\n');\nsetInterval(() => {}, 60000);\n", 'utf8');
  fs.writeFileSync(path.join(FAKE_BIN_DIR, 'claude.cmd'), `@echo off\r\n"${process.execPath}" "${fakeCliPath}" claude %*\r\n`, 'utf8');
  for (const dir of [WORK_DIR, DATA_DIR, path.join(DATA_DIR, 'meetings'), path.join(DATA_DIR, 'arena-prompts')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify({ providers: { claude: { backend: 'subscription' } } }, null, 2), 'utf8');
  const now = Date.now();
  const claudeDir = path.join(TEMP_ROOT, 'claude-projects', 'gc-longhist');
  fs.mkdirSync(claudeDir, { recursive: true });
  const sessions = [], meetings = [];
  for (const [meetingId, turns, title] of [[A, TURNS, '长历史群'], [B, 3, '小群'], [L, 12, '负责人群']]) {
    const members = MEMBERS[meetingId];
    for (const member of members) {
      const transcript = path.join(claudeDir, `${member.cc}.jsonl`);
      fs.writeFileSync(transcript, JSON.stringify({ type: 'user', uuid: 'u0', timestamp: new Date(now - 90000).toISOString(), sessionId: member.cc, cwd: WORK_DIR, message: { role: 'user', content: '准备' } }) + '\n', 'utf8');
      sessions.push({ schemaVersion: 1, hubId: member.hubId, kind: 'claude', title: member.title, cwd: WORK_DIR, meetingId, ccSessionId: member.cc, transcriptPath: transcript, lastMessageTime: now - 60000, updatedAt: now - 60000 });
    }
    const base = now - turns * 60000;
    const { history, seq } = historyFor(meetingId, turns, base);
    const meeting = {
      schemaVersion: 2, id: meetingId, title, scene: 'general', mode: 'free', groupChat: true,
      groupMode: 'deliberation', workspace: WORK_DIR, workspaceLabel: 'OLLA', createdAt: base, updatedAt: now - 60000,
      lastMessageTime: now - 60000 - (meetingId === B ? 1000 : meetingId === L ? 2000 : 0), subSessions: members.map(m => m.hubId),
      slotSpecs: members.map((_, i) => ({ kind: 'claude', memberId: `m${i + 1}` })),
      participants: [0, 1], _cursors: Object.fromEntries(members.map(m => [m.hubId, 0])), _nextIdx: 0, _timeline: [],
      ...(meetingId === L ? { orchestration: { enabled: true, memberId: 'm1', sessionId: 'lh-l1' } } : {}),
    };
    meetings.push(meeting);
    fs.writeFileSync(path.join(DATA_DIR, 'meetings', `${meetingId}.json`), JSON.stringify(meeting), 'utf8');
    fs.writeFileSync(path.join(DATA_DIR, 'arena-prompts', `${meetingId}-groupchat.json`), JSON.stringify({
      meetingId, currentMode: 'idle', currentTurn: turns, nextMessageSeq: seq, turns: [], messages: history,
    }), 'utf8');
  }
  fs.writeFileSync(path.join(DATA_DIR, 'state.json'), JSON.stringify({ version: 1, cleanShutdown: true, immersiveByMeeting: {}, meetings, sessions }, null, 2), 'utf8');
}

// 推送桩：overlay 盖在 groupchat:get-state 返回上（模拟后端轮次状态），__gcPush 模拟主进程推送；
// 记每个群 get-state 被调了几次；__gcFailNext[id]=n 让接下来 n 次 get-state 失败（模拟 IPC 短暂异常）。
const INSTALL = `(() => {
  const { ipcRenderer } = require('electron');
  window.__gcOverlay = {}; window.__gcRev = 1000; window.__gcBase = {}; window.__getState = {}; window.__gcFailNext = {};
  const original = ipcRenderer.invoke.bind(ipcRenderer);
  ipcRenderer.invoke = async (channel, ...rest) => {
    const id = rest[0]?.meetingId;
    if (channel === 'groupchat:get-state') {
      window.__getState[id] = (window.__getState[id] || 0) + 1;
      if (window.__gcFailNext[id] > 0) { window.__gcFailNext[id]--; return null; }
    }
    const r = await original(channel, ...rest);
    if (channel === 'groupchat:get-state' && r && !window.__gcBase[id]) window.__gcBase[id] = r.messages || [];
    const ov = channel === 'groupchat:get-state' && r && window.__gcOverlay[id];
    if (ov) return { ...r, ...JSON.parse(JSON.stringify(ov)), revision: window.__gcRev };
    return r;
  };
  window.__gcPush = (meetingId, channel, payload) => { window.__gcRev += 1; ipcRenderer.emit(channel, {}, { meetingId, revision: window.__gcRev, ...payload }); };
  window.__lt = [];
  new PerformanceObserver(list => { for (const e of list.getEntries()) window.__lt.push({ start: e.startTime, dur: e.duration }); }).observe({ type: 'longtask', buffered: false });
  window.__ltSince = t => { const xs = window.__lt.filter(e => e.start >= t); return { count: xs.length, totalMs: Math.round(xs.reduce((s, e) => s + e.dur, 0)), maxMs: Math.round(Math.max(0, ...xs.map(e => e.dur))) }; };
  window.__frames = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  window.__wait = ms => new Promise(r => setTimeout(r, ms));
  window.__cards = () => document.querySelectorAll('#mr-group-chat-panel .mr-gc-msg').length;
  window.__card = id => document.querySelector('#mr-group-chat-panel .mr-gc-msg[data-gc-msg-id="' + id + '"]');
  window.__inView = el => { const box = document.querySelector('#mr-group-chat-panel .mr-gc-messages'); if (!el || !box) return false; const r = el.getBoundingClientRect(), b = box.getBoundingClientRect(); return r.bottom > b.top + 4 && r.top < b.bottom - 4; };
  window.__panelText = () => document.getElementById('mr-group-chat-panel')?.textContent || '';
  window.__watch = sel => { const st = { n: 0, by: {} }; st.mo = new MutationObserver(l => { st.n += l.length; for (const r of l) { const t = r.target.nodeType === 1 ? r.target : r.target.parentElement; const k = r.type + ':' + (t ? (t.id ? '#' + t.id : t.tagName.toLowerCase() + '.' + String(t.className || '').split(' ')[0]) : '?') + (r.attributeName ? '@' + r.attributeName : ''); st.by[k] = (st.by[k] || 0) + 1; } }); st.mo.observe(document.querySelector(sel), { childList: true, subtree: true, characterData: true, attributes: true }); return st; };
  // 一轮结束：新回答写进「后端」历史（overlay.messages），再推成员 completed 与 turn-complete。
  window.__settle = async (id, turn, sids, { gap = 400 } = {}) => {
    const base = window.__gcBase[id] || [];
    const added = [{ id: id + '-u' + turn, turnNum: turn, role: 'user', content: '第 ' + turn + ' 轮问题：新一轮', createdAt: Date.now() }]
      .concat(sids.map(sid => ({ id: id + '-a' + turn + '-' + sid, turnNum: turn, role: 'assistant', sid, memberId: sid, status: 'completed', content: '新一轮回答-' + turn + '-' + sid + '：上调步长 0.3 dB。', createdAt: Date.now() })));
    window.__gcBase[id] = base.concat(added);
    for (const sid of sids) {
      window.__gcOverlay[id] = { ...(window.__gcOverlay[id] || {}), messages: window.__gcBase[id] };
      window.__gcPush(id, 'groupchat-partial-update', { turnNum: turn, sid, attemptId: 'att-' + turn + '-' + sid, status: 'completed', text: '新一轮回答-' + turn + '-' + sid + '：上调步长 0.3 dB。' });
      await window.__wait(gap);
    }
    window.__gcOverlay[id] = { currentMode: 'idle', currentTurn: turn, messages: window.__gcBase[id] };
    window.__gcPush(id, 'groupchat-turn-complete', { turnNum: turn });
  };
  window.__stream = async (id, turn, sids, seconds) => {
    const t0 = performance.now(), text = {}; let tick = 0;
    const words = '链路自适应 BLER 目标 10% 时，上调过快会引发反复回退；建议把上调步长降到 0.3 dB，下调保持 1 dB，并观察 CQI 上报的抖动。';
    await new Promise(resolve => {
      const timer = setInterval(() => {
        if (performance.now() - t0 >= seconds * 1000) { clearInterval(timer); resolve(); return; }
        const sid = sids[tick++ % 2];
        text[sid] = (text[sid] || '') + words.slice((tick * 7) % 40, (tick * 7) % 40 + 12);
        window.__gcPush(id, 'groupchat-partial-update', { turnNum: turn, sid, attemptId: 'att-' + turn + '-' + sid, status: 'streaming', text: text[sid] });
        if (tick % 7 === 0) window.__gcPush(id, 'groupchat-attempt-changed', { turnNum: turn, sid, attemptId: 'att-' + turn + '-' + sid, status: 'running', signalSource: 'acp' });
      }, 150);
    });
  };
  return { hidden: document.hidden, visibility: document.visibilityState };
})()`;

// 点侧栏打开某群：等这个群自己的卡画出来、过两帧。
const OPEN = id => `(async () => {
  const t0 = performance.now();
  document.querySelector('[data-meeting-id="${id}"]').click();
  const sel = '#mr-group-chat-panel .mr-gc-msg[data-gc-msg-id^="${id}-"]';
  while ((window.MeetingRoom?.getActiveMeetingId?.() !== ${JSON.stringify(id)} || !document.querySelector(sel)) && performance.now() - t0 < 20000) await new Promise(r => setTimeout(r, 5));
  await window.__frames();
  const ms = Math.round(performance.now() - t0);
  await new Promise(r => setTimeout(r, 600));
  return { ms, found: !!document.querySelector(sel), cards: window.__cards(), longtask: window.__ltSince(t0) };
})()`;

const SIDS_A = MEMBERS[A].map(m => m.hubId);

const STREAM = (id, turn, seconds, watchSelector) => `(async () => {
  const st = window.__watch(${JSON.stringify(watchSelector)});
  window.__hubGcRenderTrace = [];
  const t0 = performance.now();
  await window.__stream(${JSON.stringify(id)}, ${turn}, ${JSON.stringify(SIDS_A)}, ${seconds});
  await window.__wait(300);
  st.mo.disconnect();
  const trace = window.__hubGcRenderTrace || []; window.__hubGcRenderTrace = null;
  return { seconds: ${seconds}, mutationsPerSec: +(st.n / ${seconds}).toFixed(1), longtask: window.__ltSince(t0), fullRenders: trace.length };
})()`;

const SETTLE = (id, turn) => `(async () => {
  window.__hubGcRenderTrace = []; window.__hubGcMeasured = [];
  const t0 = performance.now();
  await window.__settle(${JSON.stringify(id)}, ${turn}, ${JSON.stringify(SIDS_A)});
  await window.__wait(1200);
  const trace = window.__hubGcRenderTrace || []; window.__hubGcRenderTrace = null;
  const renderMs = trace.map(t => Number((t.match(/ scroll ([0-9]+)/) || [])[1])).filter(Number.isFinite);
  return { longtask: window.__ltSince(t0), cards: window.__cards(), fullRenders: trace.length, renderMs, newAnswerShown: window.__panelText().includes('新一轮回答-${turn}-'),
    tasks: window.__lt.filter(e => e.start >= t0).map(e => Math.round(e.dur) + 'ms'), laps: trace, measured: (window.__hubGcMeasured || []).slice(0, 12) };
})()`;

async function startTurn(client, id, turn) {
  await client.eval(`window.__gcOverlay[${JSON.stringify(id)}] = { currentMode: 'parallel', currentTurn: ${turn}, messages: window.__gcBase[${JSON.stringify(id)}] }`);
  // 主进程开轮时会推 turn-targets（渲染层据此向后端同步一次轮次状态），之后才是各成员的流式片段。
  await client.eval(`window.__gcPush(${JSON.stringify(id)}, 'groupchat-turn-targets', ${JSON.stringify({ turnNum: turn, sids: SIDS_A, attemptIdsBySid: Object.fromEntries(SIDS_A.map(sid => [sid, `att-${turn}-${sid}`])) })})`);
  await _waitMs(400);
  for (const sid of SIDS_A) await client.eval(`window.__gcPush(${JSON.stringify(id)}, 'groupchat-partial-update', ${JSON.stringify({ turnNum: turn, sid, attemptId: `att-${turn}-${sid}`, status: 'thinking', text: '' })})`);
  await _waitMs(500);
}

// 被盖住期间：真实成员事件（history-updated、detached-partial）、流式、轮结束都到达；量群聊面板 DOM 变动与 get-state 次数。
const HIDDEN_PUSHES = (id, turn) => `(async () => {
  const st = window.__watch('#meeting-room-panel');
  const gs0 = window.__getState[${JSON.stringify(id)}] || 0;
  window.__hubGcRenderTrace = [];
  const t0 = performance.now();
  for (let k = 0; k < 10; k++) { window.__gcPush(${JSON.stringify(id)}, 'groupchat-history-updated', { sid: 'lh-a1', turnNum: ${turn} }); await window.__wait(60); }
  for (let k = 1; k <= 5; k++) { window.__gcPush(${JSON.stringify(id)}, 'groupchat:detached-partial', { attemptId: 'att-${turn}-lh-a2', status: 'streaming', revision: 5000 + k, text: 'x'.repeat(k * 10) }); await window.__wait(60); }
  await window.__stream(${JSON.stringify(id)}, ${turn}, ${JSON.stringify(SIDS_A)}, 2);
  await window.__settle(${JSON.stringify(id)}, ${turn}, ${JSON.stringify(SIDS_A)}, { gap: 200 });
  await window.__wait(1000);
  st.mo.disconnect();
  const trace = window.__hubGcRenderTrace || []; window.__hubGcRenderTrace = null;
  return { panelMutations: st.n, mutationSources: Object.entries(st.by).sort((x, y) => y[1] - x[1]).slice(0, 30), getStateCalls: (window.__getState[${JSON.stringify(id)}] || 0) - gs0, fullRenders: trace.length, longtask: window.__ltSince(t0) };
})()`;

// 切回来之后：最新一轮回答画出来了、没有残留进行中卡。
const SHOWS_LATEST = (turn, waitMs) => `(async () => {
  const t0 = performance.now();
  while (performance.now() - t0 < ${waitMs} && !window.__panelText().includes('新一轮回答-${turn}-')) await window.__wait(100);
  return { latestShown: window.__panelText().includes('新一轮回答-${turn}-'), noPending: !document.querySelector('#mr-group-chat-panel .mr-gc-msg[data-gc-msg-id^="pending-"]'), waitedMs: Math.round(performance.now() - t0) };
})()`;

const CASES = {
  // P1-3：从群 B 经全局搜索跳到 A 的第 5 轮（A 有缓存、窗口默认）。
  crossGroupGlobalSearch: `(async () => {
    const r = openGlobalSearchHit({ provider: 'meeting', meetingId: ${JSON.stringify(A)}, bestMatch: { text: '第 5 轮结论 · 调度器复核' } }, { focus: true });
    await r; const t0 = performance.now();
    const id = ${JSON.stringify(`${A}-a5-lh-a2`)};
    while (performance.now() - t0 < 6000 && !(window.__card(id) && window.__inView(window.__card(id)))) await window.__wait(100);
    await window.__wait(600);
    return { located: !!window.__card(id) && window.__inView(window.__card(id)), active: window.MeetingRoom?.getActiveMeetingId?.() ?? null };
  })()`,
  // P1-4：负责人群「只看负责人」，最近 6 轮全是派发卡与队员回答。
  leadGroupNotEmpty: `(async () => {
    // 切到「只看负责人」（按钮在群标题栏；本地偏好可能已被别处读过并缓存，所以走真实按钮）。
    const btn = document.getElementById('mr-btn-message-scope');
    const scopeButton = !!btn;
    if (btn && btn.getAttribute('aria-pressed') !== 'true') { btn.click(); await window.__wait(1200); }
    return {
    scopeButton, onlyLead: document.getElementById('mr-btn-message-scope')?.getAttribute('aria-pressed') === 'true',
    empty: !!document.querySelector('#mr-group-chat-panel .mr-gc-empty'),
    visibleCards: [...document.querySelectorAll('#mr-group-chat-panel .mr-gc-msg')].filter(c => c.getClientRects().length).length,
    loadOlder: document.querySelector('#mr-group-chat-panel .mr-gc-messages > [data-gc-history-more]')?.textContent || '',
  }; })()`,
  // P1-5a：多选模式下点「加载更早」。
  multiSelectLoadOlder: `(async () => {
    document.querySelector('#mr-group-chat-panel .mr-gc-msg.ai [data-gc-multi-select]').click(); await window.__wait(200);
    const before = window.__cards();
    document.querySelector('#mr-group-chat-panel .mr-gc-messages > [data-gc-history-more]')?.click();
    await window.__wait(1200);
    const after = window.__cards();
    document.querySelector('[data-multi-exit]')?.click(); await window.__wait(200);
    return { before, after, loaded: after > before };
  })()`,
  // P1-5b：先手动勾满当前窗口里的卡，再点「全选」，应选中全部历史；同时量全量展开期间最长的 longtask。
  multiSelectAllAfterManual: `(async () => {
    document.querySelector('#mr-group-chat-panel .mr-gc-msg.ai [data-gc-multi-select]').click(); await window.__wait(200);
    for (const card of document.querySelectorAll('#mr-group-chat-panel .mr-gc-msg[data-gc-msg-id]')) if (!card.classList.contains('multi-selected') && card.getClientRects().length) card.click();
    await window.__wait(200);
    const modeBefore = document.querySelector('[data-multi-all]')?.dataset.mode;
    const t0 = performance.now();
    window.__hubGcPrependTrace = [];
    document.querySelector('[data-multi-all]').click();
    const total = (window.__gcBase[${JSON.stringify(A)}] || []).length;
    while (performance.now() - t0 < 30000) { const n = Number((document.querySelector('.gc-multi-select-bar .cms-count')?.textContent.match(/[0-9]+/) || [0])[0]); if (n >= total) break; await window.__wait(200); }
    const count = document.querySelector('.gc-multi-select-bar .cms-count')?.textContent || '';
    const lt = window.__ltSince(t0);
    const tasks = window.__lt.filter(e => e.start >= t0).map(e => Math.round(e.dur));
    document.querySelector('[data-multi-exit]')?.click(); await window.__wait(200);
    const prependTrace = window.__hubGcPrependTrace || []; window.__hubGcPrependTrace = null;
    return { tasks: tasks.join(','), prependTrace: prependTrace.slice(0, 6).concat(prependTrace.slice(-3)), batches: prependTrace.length, modeBefore, count, total, allSelected: Number((count.match(/[0-9]+/) || [0])[0]) >= total, expandMs: Math.round(performance.now() - t0), expandLongtask: lt };
  })()`,
  // P1-5c：滚到顶触发自动加载的同时点「全选」。
  multiSelectAllDuringAutoLoad: `(async () => {
    document.querySelector('#mr-group-chat-panel .mr-gc-msg.ai [data-gc-multi-select]').click(); await window.__wait(200);
    const box = document.querySelector('#mr-group-chat-panel .mr-gc-messages');
    box.scrollTop = 0; await window.__wait(50);
    box.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
    document.querySelector('[data-multi-all]').click();
    const total = (window.__gcBase[${JSON.stringify(A)}] || []).length;
    const t0 = performance.now();
    while (performance.now() - t0 < 30000) { const n = Number((document.querySelector('.gc-multi-select-bar .cms-count')?.textContent.match(/[0-9]+/) || [0])[0]); if (n >= total) break; await window.__wait(200); }
    const count = document.querySelector('.gc-multi-select-bar .cms-count')?.textContent || '';
    document.querySelector('[data-multi-exit]')?.click(); await window.__wait(200);
    return { count, total, allSelected: Number((count.match(/[0-9]+/) || [0])[0]) >= total };
  })()`,
  // P1-6 R1：问题目录从默认窗口跳到第 3 问。
  directoryJump: `(async () => {
    const cardsBefore = window.__cards();
    const dir = document.getElementById('mr-group-chat-panel')._questionDirectory;
    dir.refresh();
    const count = dir.getState().count;
    dir.scrollToQuestion(2);
    const id = ${JSON.stringify(`${A}-u3`)}, t0 = performance.now();
    while (performance.now() - t0 < 8000 && !(window.__card(id) && window.__inView(window.__card(id)))) await window.__wait(100);
    await window.__wait(800);
    return { cardsBefore, count, located: !!window.__card(id) && window.__inView(window.__card(id)) };
  })()`,
  // P1-6 R2：展开群聊工具，群内搜旧轮关键词：计数先报「更早的轮次」，随后加载并定位、关键词保留。
  inPanelSearch: `(async () => {
    const cardsBefore = window.__cards();
    const tools = document.getElementById('mr-gc-tools');
    if (tools?.hidden) { document.getElementById('mr-btn-group-tools').click(); await window.__wait(300); }
    const input = document.querySelector('#mr-group-chat-panel .mr-gc-search');
    input.value = ${JSON.stringify(OLD_KEYWORD)}; input.dispatchEvent(new Event('input', { bubbles: true }));
    const countFirst = document.querySelector('#mr-group-chat-panel .mr-gc-search-count')?.textContent || '';
    const id = ${JSON.stringify(`${A}-u3`)}, t0 = performance.now();
    while (performance.now() - t0 < 8000 && !(window.__card(id) && window.__inView(window.__card(id)))) await window.__wait(100);
    await window.__wait(800);
    const hit = window.__card(id);
    const live = document.querySelector('#mr-group-chat-panel .mr-gc-search');
    const out = { cardsBefore, countFirst, countedOlder: /更早的轮次/.test(countFirst), located: !!hit && window.__inView(hit) && !hit.classList.contains('mr-gc-search-dim'), keptKeyword: live?.value === ${JSON.stringify(OLD_KEYWORD)} };
    live.value = ''; live.dispatchEvent(new Event('input', { bubbles: true }));
    if (!document.getElementById('mr-gc-tools')?.hidden) { document.getElementById('mr-btn-group-tools').click(); await window.__wait(300); }
    return out;
  })()`,
  // P1-6 R3：同群全局搜索命中旧轮。
  sameGroupGlobalSearch: `(async () => {
    const cardsBefore = window.__cards();
    window.__hubGcRenderTrace = [];
    const ret = await MeetingRoom.focusSearchHit({ text: '第 5 轮结论 · 调度器复核' });
    const cardsAfterHit = window.__cards();
    const id = ${JSON.stringify(`${A}-a5-lh-a2`)}, t0 = performance.now();
    while (performance.now() - t0 < 6000 && !(window.__card(id) && window.__inView(window.__card(id)))) await window.__wait(100);
    await window.__wait(600);
    const card = window.__card(id), box = document.querySelector('#mr-group-chat-panel .mr-gc-messages');
    const trace = window.__hubGcRenderTrace || []; window.__hubGcRenderTrace = null;
    return { cardsBefore, located: !!card && window.__inView(card), ret, cardsAfterHit, trace, cards: window.__cards(), cardTop: card && Math.round(card.getBoundingClientRect().top), boxTop: box && Math.round(box.getBoundingClientRect().top), boxH: box && box.clientHeight, scrollTop: box && Math.round(box.scrollTop) };
  })()`,
  // P1-6 R4：点「加载更早」当拍有反馈（按钮变忙），之后卡变多、看着的那张卡位置不跳。
  loadOlderFeedback: `(async () => {
    const box = document.querySelector('#mr-group-chat-panel .mr-gc-messages');
    // 真实用户是滚轮往上翻到顶的，那时已退出「跟随最新」；这里直接设 scrollTop 不会退出，先按用户翻阅的状态停掉跟随。
    box._cardFollowController?.pause();
    box.scrollTop = 0; await window.__wait(150);
    const first = box.querySelector('.mr-gc-msg[data-gc-msg-id]');
    const id0 = first.dataset.gcMsgId, top0 = first.getBoundingClientRect().top;
    const before = window.__cards();
    window.__hubGcRenderTrace = [];
    const btn = box.querySelector(':scope > [data-gc-history-more]');
    btn.click();
    const b2 = box.querySelector(':scope > [data-gc-history-more]');
    const immediate = { disabled: !!b2?.disabled, text: b2?.textContent || '' };
    const samples = []; const ts = performance.now();
    while (performance.now() - ts < 1000) { await new Promise(r => requestAnimationFrame(r)); const c = window.__card(id0); samples.push(Math.round(box.scrollTop) + '/' + (c ? Math.round(c.getBoundingClientRect().top) : 'x') + '/' + box.style.overflowAnchor[0]); }
    const same = window.__card(id0);
    const trace = window.__hubGcRenderTrace || []; window.__hubGcRenderTrace = null;
    return { id0, samples: samples.filter((v, i) => i === 0 || v !== samples[i - 1]).slice(0, 30), trace, top0: Math.round(top0), top1: same && Math.round(same.getBoundingClientRect().top), before, after: window.__cards(), immediateFeedback: immediate.disabled || /正在加载/.test(immediate.text), immediate, keepsPosition: !!same && Math.abs(same.getBoundingClientRect().top - top0) < 4 };
  })()`,
};

// --profile：对某一段抓 CPU profile，按自身耗时列前 25 个函数。
async function profiled(client, label, fn, sink) {
  if (!PROFILE) return fn();
  await client.send('Profiler.enable');
  await client.send('Profiler.start');
  const r = await fn();
  const { profile } = await client.send('Profiler.stop');
  const self = new Map(), byId = new Map(profile.nodes.map(n => [n.id, n]));
  const dt = profile.timeDeltas || [];
  (profile.samples || []).forEach((id, i) => { const n = byId.get(id); const f = n.callFrame; const key = `${f.functionName || '(anon)'} ${path.basename(f.url || '')}:${f.lineNumber + 1}`; self.set(key, (self.get(key) || 0) + (dt[i] || 0) / 1000); });
  sink[label] = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, v]) => `${v.toFixed(0)}ms ${k}`);
  return r;
}

async function main() {
  writeFixtures();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'Path';
  const result = { runId: RUN_ID, label: LABEL, turns: TURNS, cases: {}, profile: {} };
  let hub = null, client = null;
  const T = { timeoutMs: 90000 };
  const step = async (name, fn) => { if (ONLY && !ONLY.test(name)) return; try { result.cases[name] = await profiled(client, name, fn, result.profile); } catch (error) { result.cases[name] = { error: String(error && error.message || error).slice(0, 300) }; } };
  try {
    hub = await launchIsolatedHub({
      dataDir: DATA_DIR, port: await reservePort(), label: 'gc-longhist', windowMode: 'background',
      extraEnv: { [pathKey]: `${FAKE_BIN_DIR}${path.delimiter}${process.env[pathKey] || ''}`, HUB_CLAUDE_BACKEND: 'subscription', HUB_SESSION_SEARCH_PREWARM: '0' },
    });
    await _waitMs(1000);
    client = await connectFirstPage(hub, target => target.type === 'page' && /index\.html/i.test(target.url || ''));
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await client.send('Runtime.enable');
    await waitFor('meetings in sidebar', () => client.eval(`!!document.querySelector('[data-meeting-id="${A}"]') && !!document.querySelector('[data-meeting-id="${B}"]')`));
    result.page = await client.eval(INSTALL);
    await client.eval(`localStorage.setItem('hub:group-message-scope:${L}', 'orchestrator')`);
    await _waitMs(1500);
    const resetA = async () => { await client.eval(OPEN(B), T); await client.eval(OPEN(A), T); await _waitMs(300); };
    let turn = TURNS;

    // ── 一、性能 ──
    result.open = await client.eval(OPEN(A), T);
    await _waitMs(800);
    result.switchToB = await client.eval(OPEN(B), T);
    await _waitMs(500);
    result.switchBackToA = await client.eval(OPEN(A), T);
    await _waitMs(800);
    turn++; await startTurn(client, A, turn);
    result.stream = await profiled(client, 'stream', () => client.eval(STREAM(A, turn, 10, '#mr-group-chat-panel'), T), result.profile);
    result.cpuLoad = { settle: cpuLoad() };
    result.settle = await profiled(client, 'settle', () => client.eval(SETTLE(A, turn), T), result.profile);
    result.cpuLoad.settle = Math.max(result.cpuLoad.settle, cpuLoad());
    await _waitMs(500);

    // ── 二、审查用例 ──
    // P1-1 + P1-2a：进度页盖住 → 推送 → 不经 openMeeting 直接把面板显示回来（ResizeObserver 路径）。
    if (!ONLY || ONLY.test('P1-1')) {
      turn++; await startTurn(client, A, turn);
      await client.eval(`document.getElementById('btn-progress')?.click()`);
      await _waitMs(600);
      await step('P1-1 hiddenPushes', async () => ({
        panelHidden: await client.eval(`getComputedStyle(document.getElementById('meeting-room-panel')).display === 'none'`),
        ...(await client.eval(HIDDEN_PUSHES(A, turn), T)),
      }));
      await client.eval(`(() => { const p = document.getElementById('progress-panel'); if (p) p.style.display = 'none'; document.getElementById('meeting-room-panel').style.display = 'flex'; })()`);
      await step('P1-2a showWithoutOpenMeeting', () => client.eval(SHOWS_LATEST(turn, 3000), T));
    }

    // P1-2b：切回来那次取状态失败，之后要自己重试画出最新。
    if (!ONLY || ONLY.test('P1-2b')) {
      turn++; await startTurn(client, A, turn);
      await client.eval(`document.getElementById('btn-progress')?.click()`);
      await _waitMs(600);
      await client.eval(`window.__settle(${JSON.stringify(A)}, ${turn}, ${JSON.stringify(SIDS_A)}, { gap: 200 })`);
      await _waitMs(800);
      await client.eval(`window.__gcFailNext[${JSON.stringify(A)}] = 1; (() => { const p = document.getElementById('progress-panel'); if (p) p.style.display = 'none'; document.getElementById('meeting-room-panel').style.display = 'flex'; })()`);
      await step('P1-2b retryAfterFailure', () => client.eval(SHOWS_LATEST(turn, 5000), T));
    }

    // P1-2c：整页浮层（position:fixed 盖住整页 + body *-page-open）。
    if (!ONLY || ONLY.test('P1-2c')) {
      turn++; await startTurn(client, A, turn);
      await client.eval(`(() => { const d = document.createElement('div'); d.id = 'probe-cover-page'; d.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#fff'; document.body.appendChild(d); document.body.classList.add('team-page-open'); })()`);
      await _waitMs(300);
      await step('P1-2c coverPage', async () => {
        const hidden = await client.eval(HIDDEN_PUSHES(A, turn), T);
        await client.eval(`(() => { document.getElementById('probe-cover-page')?.remove(); document.body.classList.remove('team-page-open'); })()`);
        return { ...hidden, ...(await client.eval(SHOWS_LATEST(turn, 3000), T)) };
      });
    }

    // P1-2d：窗口最小化（document.hidden + visibilitychange）。
    if (!ONLY || ONLY.test('P1-2d')) {
      turn++; await startTurn(client, A, turn);
      await client.eval(`(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); })()`);
      await step('P1-2d minimized', async () => {
        const hidden = await client.eval(HIDDEN_PUSHES(A, turn), T);
        await client.eval(`(() => { delete document.hidden; delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); })()`);
        return { ...hidden, ...(await client.eval(SHOWS_LATEST(turn, 3000), T)) };
      });
    }

    // P1-3：从群 B 经全局搜索跳到 A 的第 5 轮。
    await client.eval(OPEN(B), T);
    await step('P1-3 crossGroupGlobalSearch', () => client.eval(CASES.crossGroupGlobalSearch, T));

    // P1-4：负责人群。
    await step('P1-4 leadGroupNotEmpty', async () => ({ open: await client.eval(OPEN(L), T).catch(e => ({ error: e.message })), ...(await client.eval(CASES.leadGroupNotEmpty, T)) }));

    // P1-5：多选。
    await resetA(); await step('P1-5a multiSelectLoadOlder', () => client.eval(CASES.multiSelectLoadOlder, T));
    result.cpuLoad.expand = cpuLoad();
    await resetA(); await step('P1-5b multiSelectAllAfterManual', () => client.eval(CASES.multiSelectAllAfterManual, T));
    result.cpuLoad.expand = Math.max(result.cpuLoad.expand, cpuLoad());
    await resetA(); await step('P1-5c multiSelectAllDuringAutoLoad', () => client.eval(CASES.multiSelectAllDuringAutoLoad, T));

    // P1-6：回归，每步从默认窗口开始。
    await resetA(); await step('P1-6 directoryJump', () => client.eval(CASES.directoryJump, T));
    await resetA(); await step('P1-6 inPanelSearch', () => client.eval(CASES.inPanelSearch, T));
    await resetA(); await step('P1-6 sameGroupGlobalSearch', () => client.eval(CASES.sameGroupGlobalSearch, T));
    await resetA(); await step('P1-6 loadOlderFeedback', () => client.eval(CASES.loadOlderFeedback, T));

    const shot = await client.send('Page.captureScreenshot', { format: 'png' });
    result.shot = path.join(OUT_DIR, `20261209-长历史-${LABEL}.png`);
    fs.writeFileSync(result.shot, Buffer.from(shot.data, 'base64'));

    // ── 判定 ──
    const c = result.cases, fails = [];
    const need = (cond, msg) => { if (!cond) fails.push(msg); };
    const maxRender = Math.max(0, ...(result.settle.renderMs || []));
    need(result.settle.renderMs?.length, '没取到归位重画计时');
    result.cpuLoad = result.cpuLoad || {};
    const renderLimit = Math.round(100 * slackFor(result.cpuLoad.settle ?? 0));
    need(maxRender < renderLimit, `归位整面重画最长 ${maxRender}ms ≥ ${renderLimit}ms（CPU ${Math.round((result.cpuLoad.settle ?? 0) * 100)}%）`);
    need(result.settle.newAnswerShown, '归位后新一轮回答没画出来');
    need(result.stream.longtask.totalMs === 0, `前台流式有 longtask ${result.stream.longtask.totalMs}ms`);
    const hiddenOk = (name, x) => { need(x && !x.error, `${name} 出错 ${x && x.error}`); if (!x || x.error) return; need(x.panelMutations === 0, `${name}：被盖住时群聊面板 DOM 变动 ${x.panelMutations} 次`); need(x.getStateCalls === 0, `${name}：被盖住时拉了 ${x.getStateCalls} 次全量状态`); };
    hiddenOk('P1-1 进度页', c['P1-1 hiddenPushes']);
    need(c['P1-2a showWithoutOpenMeeting']?.latestShown && c['P1-2a showWithoutOpenMeeting']?.noPending, 'P1-2a 不经 openMeeting 切回后没画最新');
    need(c['P1-2b retryAfterFailure']?.latestShown, 'P1-2b 切回时取状态失败后没有重试画出最新');
    hiddenOk('P1-2c 整页浮层', c['P1-2c coverPage']);
    need(c['P1-2c coverPage']?.latestShown, 'P1-2c 浮层关掉后没画最新');
    hiddenOk('P1-2d 最小化', c['P1-2d minimized']);
    need(c['P1-2d minimized']?.latestShown, 'P1-2d 窗口还原后没画最新');
    need(c['P1-3 crossGroupGlobalSearch']?.located, 'P1-3 跨群全局搜索没定位到第 5 轮');
    // 隔离 Hub 里没启用负责人编排界面（没有「只看负责人」按钮）时这项只记录；判定由单测 unit-groupchat-longhist-window-20261209「先过滤后切片」负责。
    if (c['P1-4 leadGroupNotEmpty']?.onlyLead) need(!c['P1-4 leadGroupNotEmpty'].empty && c['P1-4 leadGroupNotEmpty'].visibleCards > 0, 'P1-4 负责人群「只看负责人」画成空态');
    need(c['P1-5a multiSelectLoadOlder']?.loaded, 'P1-5a 多选时点「加载更早」没反应');
    need(c['P1-5b multiSelectAllAfterManual']?.allSelected, `P1-5b 勾满当前窗口后全选只选中 ${c['P1-5b multiSelectAllAfterManual']?.count}`);
    const expandLimit = Math.round(250 * slackFor(result.cpuLoad.expand ?? 0));
    need((c['P1-5b multiSelectAllAfterManual']?.expandLongtask?.maxMs ?? 1e9) < expandLimit, `P1-6 全量展开没分批，最长 longtask ${c['P1-5b multiSelectAllAfterManual']?.expandLongtask?.maxMs}ms ≥ ${expandLimit}ms（CPU ${Math.round((result.cpuLoad.expand ?? 0) * 100)}%）`);
    need(c['P1-5c multiSelectAllDuringAutoLoad']?.allSelected, `P1-5c 自动加载中点全选只选中 ${c['P1-5c multiSelectAllDuringAutoLoad']?.count}`);
    const dj = c['P1-6 directoryJump'];
    need(dj?.located && dj.cardsBefore <= 18 && dj.count >= TURNS, `P1-6 问题目录从默认窗口跳第 3 问失败 ${JSON.stringify(dj)}`);
    const ps = c['P1-6 inPanelSearch'];
    need(ps?.countedOlder && ps.located && ps.keptKeyword && ps.cardsBefore <= 18, `P1-6 群内搜索旧轮失败 ${JSON.stringify(ps)}`);
    const gs = c['P1-6 sameGroupGlobalSearch'];
    need(gs?.located && gs.cardsBefore <= 18, `P1-6 同群全局搜索旧轮失败 ${JSON.stringify(gs)}`);
    const lo = c['P1-6 loadOlderFeedback'];
    need(lo?.immediateFeedback && lo.after > lo.before && lo.keepsPosition, `P1-6 加载更早反馈或位置失败 ${JSON.stringify(lo)}`);
    result.assertFails = fails;
    result.ok = fails.length === 0;
    if (ASSERT && fails.length) process.exitCode = 1;
    console.log(JSON.stringify({ ok: result.ok, assertFails: fails }, null, 2));
  } catch (error) {
    result.ok = false; result.error = error && error.stack || String(error);
    console.error(JSON.stringify(result, null, 2));
    process.exitCode = 1;
  } finally {
    fs.writeFileSync(path.join(OUT_DIR, `20261209-长历史-${LABEL}.json`), JSON.stringify(result, null, 2), 'utf8');
    if (client) { try { client.close(); } catch {} }
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(TEMP_ROOT, { recursive: true, force: true }); } catch {}
  }
}

if (require.main === module) main();
// 崩溃复现探针（tests/e2e-gc-crash-repro-cdp.js）复用同一套长历史数据和页面桩。
module.exports = { A, B, TURNS, DATA_DIR, TEMP_ROOT, FAKE_BIN_DIR, SIDS_A, INSTALL, OPEN, STREAM, writeFixtures, startTurn };
