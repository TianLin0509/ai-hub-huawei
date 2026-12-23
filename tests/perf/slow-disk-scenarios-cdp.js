'use strict';
// 慢盘场景实测（隔离 Hub + 假 CodeAgent 服务，不放账号、不调模型）：启动 → 单会话长输出 → 多会话同时输出（打字、切会话）→ 退出。
// 主进程由 main-blocking-tracer.js 记录同步操作并按需加落盘延迟；每段给出主线程停顿、写盘次数与字节、最花时间的调用位置。
// 用法：node tests/perf/slow-disk-scenarios-cdp.js --fsync 30 --read 10 --sessions 6 --seconds 15 --out <结果.json> [--entry <被测仓根>] [--old-flush]
//   --old-flush：流式历史退回逐段立即落盘、日志整理退回主线程（两个环境变量开关），同一份代码做前后对照。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const REPO = path.resolve(__dirname, '..', '..');
const { launchIsolatedHub, gracefulQuit } = require(path.join(REPO, 'tests/helpers/hub-launcher'));
const { connectFirstPage } = require(path.join(REPO, 'tests/helpers/cdp-client'));
const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const ENTRY = path.resolve(arg('entry', REPO)), SESSIONS = Number(arg('sessions', 6)), SECONDS = Number(arg('seconds', 15));
const FSYNC = Number(arg('fsync', 0)), READ = Number(arg('read', 0)), HISTORY = Number(arg('history', 400));
// --old-part group|history：旧写法一侧只退回群聊整份存盘，或只退回流式历史，用来分清各自的贡献。
const OLD_PART = arg('old-part', 'all');
const OLD = process.argv.includes('--old-flush'), OUT = path.resolve(arg('out', 'slow-disk-scenarios.json'));
const ROOT = fs.mkdtempSync(path.join(arg('dir', os.tmpdir()), 'hub-slow-disk-'));
const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), HOME = path.join(ROOT, 'home'), QA = path.join(ROOT, 'qa'), TRACE = path.join(ROOT, 'trace.json');
const MEETING = '5b1c0f2e-6a3d-4c57-9d21-0a7f3e8b9c10', GROUP_TURNS = Number(arg('group-turns', 40)), GROUP_LIVE = Number(arg('group-live', 0)), GROUP_ONLY = process.argv.includes('--group-only');
const MODEL = 'GLM-5.2-WX-Auto', j = JSON.stringify, sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const at = (list, q) => list.length ? Math.round(list[Math.min(list.length - 1, Math.floor(list.length * q))] * 10) / 10 : 0;
const summary = list => { const a = [...list].sort((x, y) => x - y); return { n: a.length, p50: at(a, 0.5), p95: at(a, 0.95), p99: at(a, 0.99), max: at(a, 1) }; };

function standIn() {
  const providers = path.join(QA, 'providers.json'), models = path.join(QA, 'model.txt'), js = path.join(QA, 'cli.js'), cmd = path.join(QA, 'codeagent.cmd'), reply = path.join(QA, 'reply.txt');
  fs.writeFileSync(providers, j({ providers: [{ id: 'w3', status: 'available', models: { [MODEL]: { id: MODEL, display_name: MODEL, max_context_tokens: 202752 } } }] }));
  fs.writeFileSync(models, MODEL);
  // 每 120 毫秒一段、每段 120 字（假服务的节奏），撑满 SECONDS 秒。
  fs.writeFileSync(reply, Array.from({ length: Math.ceil(SECONDS * 1000 / 120) }, (_, i) => `第 ${i + 1} 段：流式输出的示例正文，用来看写库会不会卡住界面。`.padEnd(119, '。') + '\n').join(''));
  fs.writeFileSync(js, 'delete process.env.NODE_OPTIONS;Object.assign(process.env,' + j({ SERVE_FAKE_SESSION: '1', SERVE_FAKE_PROVIDERS: providers, SERVE_FAKE_REPLY_FILE: reply,
    CODEAGENT_POOL_FAKE_ANSWER_DELAY_MS: '350', CODEAGENT_POOL_FAKE_HELP_SETTINGS: '1', CODEAGENT_POOL_FAKE_ANSWER_MODEL_FILE: models }) + ');\n'
    + 'require(process.argv[2] === "serve" ? ' + j(path.join(REPO, 'tests/fixtures/codeagent-serve-fake/codeagent-serve-fake.js')) + ' : ' + j(path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent-fake.js')) + ');');
  fs.writeFileSync(cmd, '@echo off\r\n"' + process.execPath + '" "' + js + '" %*\r\n');
  return cmd;
}
function hubEnv(cmd) {
  const system = path.join(process.env.SystemRoot, 'System32');
  const env = { USERPROFILE: HOME, HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: HOME, CLAUDE_HUB_E2E: '1', CLAUDE_HUB_E2E_FAKE_HOME: '1', CLAUDE_HUB_E2E_FAKE_CLIPBOARD: '1',
    CLAUDE_HUB_WELINK_CLI: path.join(REPO, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_STATE: path.join(HOME, 'welink-state'),
    CLAUDE_HUB_ASSISTANT_TIMER: '0', ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0',
    AI_HUB_WORKSPACE_ROOT: WORK, AI_HUB_CODEAGENT_COMMAND: cmd, AI_HUB_CODEAGENT_CONFIG_DIR: path.join(HOME, '.cac'),
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'empty'), CODEX_HOME: path.join(HOME, '.codex'), CLAUDE_CONFIG_DIR: path.join(HOME, '.claude'),
    CLAUDE_HUB_CODEAGENT_STARTUP_PROBE: '0',
    NODE_OPTIONS: '--require=' + path.join(REPO, 'tests/perf/main-blocking-tracer.js').replace(/\\/g, '/'),
    HUB_BLOCKTRACE_OUT: TRACE, HUB_BLOCKTRACE_FSYNC_MS: String(FSYNC), HUB_BLOCKTRACE_READ_MS: String(READ), HUB_BLOCKTRACE_DIR: DATA, HUB_BLOCKTRACE_PROFILE: process.argv.includes('--profile') ? '1' : '0',
    ...(OLD && OLD_PART !== 'group' ? { AI_HUB_ACP_STREAM_FLUSH_MS: '0', AI_HUB_SQLITE_IDLE_CHECKPOINT: '0' } : {}), ...(OLD && OLD_PART !== 'history' ? { AI_HUB_GROUP_STREAM_SAVE: '0' } : {}),
    [Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') || 'PATH']: [QA, path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';') };
  for (const name of Object.keys(process.env)) if (/API_KEY|AUTH_TOKEN|OAUTH_TOKEN|ACCESS_TOKEN|WELINK_TOKEN/i.test(name)) env[name] = '';
  return env;
}
function seedHistory() {
  const now = Date.now(), step = Math.floor(36 * 3600000 / Math.max(1, HISTORY));
  const id = i => '49794f65-885a-4634-83d6-' + String(i + 1).padStart(12, '0');
  const rows = Array.from({ length: HISTORY }, (_, i) => ({ hubId: id(i), ccSessionId: id(i + HISTORY), title: '示例会话 ' + i, kind: 'claude', cwd: path.join(WORK, 'CARD'),
    createdAt: now - i * step - 1000, updatedAt: now, savedAt: now, lastMessageTime: now - i * step, schemaVersion: 1 }));
  // 一个长群：8 个成员、GROUP_TURNS 轮，成员都是休眠会话，只看打开和切回时界面卡不卡。
  const members = rows.slice(0, 8), messages = [];
  for (const row of members) row.meetingId = MEETING;
  for (let t = 1, seq = 1; t <= GROUP_TURNS; t++) {
    messages.push({ id: 'u' + t, seq: seq++, turnNum: t, role: 'user', content: '第 ' + t + ' 个问题', createdAt: now - 1e6 + seq });
    for (const [m, row] of members.entries()) messages.push({ id: `a${t}-${m}`, seq: seq++, turnNum: t, role: 'assistant', sid: row.hubId, label: '成员 ' + (m + 1), status: 'completed',
      content: ('## 结论\n\n- 第一点说明\n- 第二点说明\n\n```js\nconst a = 1;\n```\n\n' + '这里是成员回答的正文，用来撑出长群的排版量。'.repeat(20) + '\n\n').repeat(3), createdAt: now - 1e6 + seq });
  }
  const meeting = { schemaVersion: 2, id: MEETING, title: '长群', scene: 'general', mode: 'free', groupChat: true, groupMode: 'deliberation', workspace: path.join(WORK, 'CARD'),
    createdAt: now, updatedAt: now, lastMessageTime: now, subSessions: members.map(row => row.hubId), slotSpecs: members.map(() => ({ kind: 'claude' })), participants: members.map((_, i) => i), _timeline: [] };
  const write = (name, value) => { const f = path.join(DATA, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, j(value)); };
  write('meetings/' + MEETING + '.json', meeting);
  write('arena-prompts/' + MEETING + '-groupchat.json', { meetingId: MEETING, currentMode: 'idle', currentTurn: GROUP_TURNS, nextMessageSeq: messages.length + 1, turns: [], messages });
  fs.writeFileSync(path.join(DATA, 'state.json'), j({ version: 1, cleanShutdown: true, meetings: [meeting], sessions: rows }));
}
function removeOwnTree(root) {
  assert.ok(path.basename(root).startsWith('hub-slow-disk-') && !fs.lstatSync(root).isSymbolicLink(), '不是这次建的目录');
  const walk = (dir, visit) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isSymbolicLink()) visit(p); else if (e.isDirectory()) walk(p, visit); } };
  walk(root, p => { try { fs.rmdirSync(p); } catch { fs.unlinkSync(p); } });
  let left = 0; walk(root, () => { left++; });
  assert.equal(left, 0, '还有没摘掉的链接');
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
async function until(fn, label, timeoutMs = 60000) {
  const end = Date.now() + timeoutMs; let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e.message; } await sleep(200); }
  throw new Error('等待超时：' + label + '，最后：' + j(last));
}
// 在这一段里随机点一下，要等主线程多久：卡 S 毫秒期间点下，平均等到它结束为止。返回满足「超过它的概率为 1-q」的等待毫秒数。
function clickWait(stalls, spanMs, q) {
  const beyond = w => stalls.reduce((n, s) => n + Math.max(0, s - w), 0) / Math.max(1, spanMs);
  let lo = 0, hi = Math.max(0, ...stalls);
  if (beyond(0) <= 1 - q) return 0;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (beyond(mid) > 1 - q) lo = mid; else hi = mid; }
  return Math.round(hi);
}
// 从记录里切出一段：停顿、写盘、最花时间的位置。
function slice(trace, [from, to]) {
  const inside = t => t >= from && t < to;
  const stalls = trace.stalls.filter(s => inside(s[0])).map(s => s[1]);
  const sites = new Map();
  for (const [t, ms, op, where] of trace.events) if (inside(t)) { const key = op + ' @ ' + where, row = sites.get(key) || { key, n: 0, ms: 0, max: 0 }; row.n++; row.ms += ms; row.max = Math.max(row.max, ms); sites.set(key, row); }
  const top = [...sites.values()].sort((a, b) => b.ms - a.ms).slice(0, 14).map(r => ({ ...r, ms: Math.round(r.ms) }));
  return { seconds: Math.round((to - from) / 100) / 10, stallMs: stalls.reduce((a, b) => a + b, 0), stall: summary(stalls), waitP95: clickWait(stalls, to - from, 0.95), waitP99: clickWait(stalls, to - from, 0.99), over1s: stalls.filter(s => s >= 1000).length, blocking: Math.round([...sites.values()].reduce((a, r) => a + r.ms, 0)), top };
}

(async () => {
  for (const d of [DATA, path.join(WORK, 'CARD'), HOME, QA, path.join(ROOT, 'empty'), path.join(HOME, '.cac')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(WORK, '.aiwork-root'), '');
  seedHistory();
  const result = { label: (OLD ? '旧写法' : '新写法'), fsync: FSYNC, read: READ, sessions: SESSIONS, seconds: SECONDS, history: HISTORY, phases: {} };
  const phases = {}, totals = {};
  // 记录文件每 2 秒重写一次，正好读到一半就稍等再读。
  const readTrace = () => { for (let i = 0; ; i++) { try { return JSON.parse(fs.readFileSync(TRACE, 'utf8')); } catch (error) { if (i >= 10) throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); } } };
  const totalsNow = () => { const t = readTrace(); return { fsyncs: t.fsyncs, checkpoints: t.checkpoints, bytes: ['writeFileSync', 'appendFileSync', 'writeSync'].reduce((n, k) => n + (t.counts[k]?.bytes || 0), 0),
    writes: ['writeFileSync', 'appendFileSync', 'writeSync', 'sqlite 提交', 'sqlite 单条写'].reduce((n, k) => n + (t.counts[k]?.n || 0), 0), cpuMs: Math.round((t.cpu.user + t.cpu.system) / 1000), rssMB: Math.round(t.rss / 1048576) }; };
  async function phase(name, fn) {
    await sleep(2300); const before = fs.existsSync(TRACE) ? totalsNow() : { fsyncs: 0, checkpoints: 0, bytes: 0, writes: 0, cpuMs: 0 };
    const from = Date.now(); let value, error;
    try { value = await fn(); } catch (e) { error = String(e.message).slice(0, 300); }
    phases[name] = [from, value?.endAt || Date.now()]; await sleep(2300);
    const after = totalsNow(); totals[name] = { fsyncs: after.fsyncs - before.fsyncs, checkpoints: after.checkpoints - before.checkpoints, fileKB: Math.round((after.bytes - before.bytes) / 1024), writes: after.writes - before.writes, cpuMs: after.cpuMs - before.cpuMs, rssMB: after.rssMB, ...(value || {}), ...(error ? { error } : {}) };
    console.error(name, j(totals[name]));
  }
  let hub, c, failure = null;
  const started = Date.now();
  try {
    hub = await launchIsolatedHub({ entryPath: ENTRY, cwd: ENTRY, dataDir: DATA, port: await freePort(), label: 'slow-disk', windowMode: arg('window', 'background'), extraEnv: hubEnv(standIn()) });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 120000 });
    await until(() => c.eval("typeof selectSession==='function' && typeof sessions!=='undefined' && sessions.size>=" + HISTORY), '界面就绪', 120000);
    result.readyMs = Date.now() - started;
    await sleep(8000); // 启动后的延后任务也算进启动段
    phases['启动'] = [started, Date.now()]; await sleep(2300); totals['启动'] = { ...totalsNow(), readyMs: result.readyMs };
    const ipc = (name, args) => c.eval("require('electron').ipcRenderer.invoke(" + j(name) + (args === undefined ? '' : ',' + j(args)) + ').then(v=>v,e=>({thrown:e.message}))');
    const ids = [];
    await phase('建会话', async () => {
      for (let i = 0; i < SESSIONS; i++) {
        const made = await ipc('create-session', { kind: 'codeagent', opts: { cwd: path.join(WORK, 'CARD'), title: '输出 ' + i, codeagentRunMode: 'serve', model: MODEL } });
        assert.ok(made?.id, '建会话失败 ' + j(made)); ids.push(made.id);
        await until(() => c.eval('sessions.has(' + j(made.id) + ')'), '会话登记');
      }
    });
    const select = async id => { await c.eval('selectSession(' + j(id) + ');true'); await until(() => c.eval('activeSessionId===' + j(id)), '选中会话'); };
    await select(ids[0]); await c.eval("applyViewMode('card');true");
    const send = async id => { const r = await ipc('session:send-prompt', { sessionId: id, text: '长回答验收 ' + randomUUID().slice(0, 6), clientSubmissionId: randomUUID(), waitForCliReady: true }); assert.notEqual(r?.ok, false, '发送失败 ' + j(r)); };
    const done = id => until(async () => { const s = (await ipc('get-sessions')).find(x => x.id === id); return s && !/run|work|busy|progress/i.test(String(s.nativeRuntime?.state || s.status || '')); }, '答完', 420000);
    const last = `第 ${Math.ceil(SECONDS * 1000 / 120)} 段`;
    const shown = id => until(() => c.eval('activeSessionId===' + j(id) + " && [...document.querySelectorAll('#msg-overlay .turn-card.assistant')].some(e=>e.innerText.includes(" + j(last) + '))'), '最后一段显示', 420000);
    // 答完后最后一段迟迟不显示时，记下界面停在哪、会话是什么状态、切走再切回能不能看到。只认最后一张回答卡，上一轮的不算。长回答答完会自动折叠，有「展开详情」就算已完整。
    const showOrDiagnose = async (id, other) => {
      try { await until(() => c.eval('activeSessionId===' + j(id) + " && (t=>t.includes(" + j(last) + ")||t.includes('展开详情'))([...document.querySelectorAll('#msg-overlay .turn-card.assistant')].at(-1)?.innerText||'')"), '最后一段显示', 60000); return null; }
      catch { /* 往下记现场 */ }
      const view = () => c.eval("(()=>{const l=[...document.querySelectorAll('#msg-overlay .turn-card.assistant')];const t=l.at(-1)?.innerText||'';return {active:activeSessionId===" + j(id) + ",cards:l.length,sizes:l.map(e=>e.innerText.length),lastSegment:(t.match(/第 \\d+ 段/g)||[]).at(-1)||null,tail:t.slice(-60)}})()");
      const s = (await ipc('get-sessions')).find(x => x.id === id), before = await view();
      if (other && other !== id) { await select(other); await sleep(1500); await select(id); await sleep(5000); }
      return { before, after: await view(), state: s?.nativeRuntime?.state || s?.status || null, error: s?.nativeRuntime?.error || null };
    };
    if (!GROUP_ONLY) await phase('单会话长输出', async () => { const t = Date.now(); await send(ids[0]); await shown(ids[0]); return { finishMs: Date.now() - t, idealMs: SECONDS * 1000 }; });
    if (!GROUP_ONLY) await phase('多会话同时输出', async () => {
      const t = Date.now(); await Promise.all(ids.map(send));
      // 打字：量按键到下一帧；切会话：量点下到对方卡片出来。都在输出进行中做。
      const box = "[...document.querySelectorAll('.floating-input-bar.visible .floating-input-box')].find(e=>e.getClientRects().length)";
      const typing = [], switching = [];
      await c.eval(box + '?.focus();true');
      for (let i = 0; i < 30; i++) { const s = Date.now(); await c.send('Input.insertText', { text: '字' }); await c.eval('new Promise(r=>requestAnimationFrame(()=>r(1)))'); typing.push(Date.now() - s); await sleep(100); }
      for (let i = 1; i <= Math.min(8, ids.length * 2); i++) { const id = ids[i % ids.length], s = Date.now(); await c.eval('selectSession(' + j(id) + ');true');
        await until(() => c.eval('activeSessionId===' + j(id) + " && [...document.querySelectorAll('#msg-overlay .turn-card')].some(e=>e.getClientRects().length)"), '切换显示'); switching.push(Date.now() - s); await sleep(300); }
      await select(ids[0]); await Promise.all(ids.map(done));
      // 先等都答完，再看最后一段有没有显示；卡顿只统计到答完为止，免得等待时间把占比冲淡。
      const finishMs = Date.now() - t, endAt = Date.now(), notShown = await showOrDiagnose(ids[0], ids[1]);
      return { finishMs, endAt, ...(notShown ? { notShown } : {}), idealMs: SECONDS * 1000, typing: summary(typing), switching: summary(switching) };
    });
    // 进长群聊：第一次打开和从别的会话切回。界面线程的长任务单独记，主进程不卡、界面卡也看得出来。
    await phase('进长群聊', async () => {
      await c.eval("(()=>{window.__long=[];new PerformanceObserver(l=>{for(const e of l.getEntries())window.__long.push([Math.round(e.startTime),Math.round(e.duration)])}).observe({type:'longtask'});return true})()");
      const open = [], needle = '第 ' + GROUP_TURNS + ' 个问题';
      const visible = "[...document.querySelectorAll('body *')].some(e=>!e.children.length&&e.textContent.includes(" + j(needle) + ')&&e.getClientRects().length)';
      for (let i = 0; i < 4; i++) {
        const s = Date.now(); await c.eval('selectMeeting(' + j(MEETING) + ');true');
        await until(() => c.eval(visible), '长群最后一轮显示', 60000); open.push(Date.now() - s); await sleep(1200);
        await select(ids[i % ids.length]); await sleep(600);
      }
      const long = (await c.eval('window.__long')).map(x => x[1]);
      return { openMs: open, rendererLong: summary(long), rendererLongTotal: long.reduce((a, b) => a + b, 0) };
    });
    // 长群聊里几位新成员同时边答边写：开着这个群，输出途中打字。
    if (GROUP_LIVE) await phase('群聊同时输出', async () => {
      const live = [];
      for (let i = 0; i < GROUP_LIVE; i++) {
        const known = new Set((await ipc('get-sessions')).map(x => x.id));
        const made = await ipc('add-meeting-sub', { meetingId: MEETING, kind: 'codeagent', model: MODEL, opts: { cwd: path.join(WORK, 'CARD'), codeagentRunMode: 'serve', codeagentAccount: 'personal' } });
        const added = (await ipc('get-sessions')).find(x => !known.has(x.id));
        assert.ok(added, '加成员失败 ' + j(made).slice(0, 200)); live.push(added.id);
        assert.equal(added.codeagentRunMode, 'serve', '成员没按卡片建成');
      }
      await c.eval('selectMeeting(' + j(MEETING) + ');true');
      await until(() => c.eval("!!document.querySelector('#mr-input-box')?.getClientRects().length"), '群输入框');
      await c.eval('window.__long.length=0;true');
      const t = Date.now(), typing = [], turnNow = () => c.eval('window.__gcTurn');
      // 一轮比单次 CDP 求值的时限长，先发出去再轮询结果。
      await c.eval("window.__gcTurn=null;require('electron').ipcRenderer.invoke('groupchat:turn'," + j({ meetingId: MEETING, userInput: '长回答验收 群聊', recipientSids: live }) + ").then(v=>{window.__gcTurn={status:v?.status,reason:v?.reason}},e=>{window.__gcTurn={thrown:e.message}});true");
      // 途中每 0.5 秒看一次：各成员这一轮的状态、有没有绑定到会话的这一轮、过程展示存了多少字。
      const progress = []; let watching = true;
      const watch = (async () => { while (watching && progress.length < 160) {
        const s = await ipc('groupchat:get-state', { meetingId: MEETING }).catch(() => null);
        const list = Object.values(s?.attempts || {}).filter(a => live.includes(a.sid));
        progress.push([Date.now() - t, s?.revision, list.map(a => (a.status || '-') + '/' + (a.providerTurnId ? 1 : 0) + '/' + (s.displayMessagesByAttempt?.[a.attemptId] || []).reduce((n, m) => n + m.text.length, 0)).join(' ')]);
        await sleep(500);
      } })();
      await sleep(2000);
      await c.eval("document.querySelector('#mr-input-box').focus();true");
      for (let i = 0; i < 40; i++) { const at0 = Date.now(); await c.send('Input.insertText', { text: '字' }); await c.eval('new Promise(r=>requestAnimationFrame(()=>r(1)))'); typing.push(Date.now() - at0); await sleep(120); }
      let turn;
      try { turn = await until(turnNow, '群聊这一轮结束', 240000); }
      catch (error) {
        const s = await ipc('groupchat:get-state', { meetingId: MEETING });
        const last = Object.values(s.attempts || {}).filter(a => live.includes(a.sid)).map(a => [a.status, a.sendStatus, a.failure?.code, (s.displayMessagesByAttempt?.[a.attemptId] || []).map(m => m.phase + ':' + m.text.length).join(',')]);
        throw new Error(error.message + ' ' + j(last));
      }
      const finishMs = Date.now() - t; watching = false; await watch;
      const modes = (await ipc('get-sessions')).filter(x => live.includes(x.id)).map(x => x.codeagentRunMode + (x.codeagentServeFallbackReason ? '：' + x.codeagentServeFallbackReason : ''));
      assert.ok(modes.every(m => m === 'serve'), '成员途中改回终端 ' + j(modes));
      const state = await ipc('groupchat:get-state', { meetingId: MEETING });
      const replies = state.messages.filter(m => m.role === 'assistant' && live.includes(m.sid) && m.status === 'completed');
      assert.equal(replies.length, live.length, '答完的成员数不对 ' + j(turn).slice(0, 200));
      const size = fs.statSync(path.join(DATA, 'arena-prompts', MEETING + '-groupchat.json')).size;
      const long = (await c.eval('window.__long')).map(x => x[1]);
      return { finishMs, idealMs: SECONDS * 1000, progress: progress.filter((x, i) => !i || x[2] !== progress[i - 1][2]).slice(0, 60), stateKB: Math.round(size / 1024), typing: summary(typing), rendererLong: summary(long), rendererLongTotal: long.reduce((a, b) => a + b, 0) };
    });
    await phase('空闲 15 秒', () => sleep(15000));
    const quitFrom = Date.now();
    await c.close().catch(() => {}); c = null;
    const quit = await gracefulQuit(hub, { timeoutMs: 120000 }); hub = null;
    totals['退出'] = { quitMs: Date.now() - quitFrom, forced: quit?.forced === true };
  } catch (error) { failure = error; }
  finally {
    if (c) await c.close().catch(() => {});
    if (hub) { try { await gracefulQuit(hub, { timeoutMs: 60000 }); } catch (error) { failure ||= error; } }
  }
  try {
    const trace = readTrace();
    for (const name of Object.keys(totals)) result.phases[name] = { ...totals[name], ...(phases[name] ? slice(trace, phases[name]) : {}) };
    result.counts = trace.counts; result.profiles = (trace.profiles || []).map(p => ({ ...p, phase: Object.keys(phases).find(k => p.at >= phases[k][0] && p.at <= phases[k][1] + 1500) || null })); result.sites = trace.sites.slice(0, 60);
  } catch (error) { failure ||= error; }
  if (failure) result.error = String(failure.stack || failure).slice(0, 1200);
  fs.writeFileSync(OUT, j(result));
  console.log('SLOW_DISK ' + j({ label: result.label, fsync: FSYNC, error: result.error?.slice(0, 200), phases: Object.fromEntries(Object.entries(result.phases).map(([k, v]) => [k, { ...v, top: v.top?.slice(0, 5) }])) }));
  return failure ? 1 : 0;
})().catch(error => { console.error(error); return 1; }).then(code => {
  // 不管成败都收尾：先摘掉里面的目录链接（只摘链接、不进目标），再删这次自己建的目录。
  try { removeOwnTree(ROOT); } catch (error) { console.error('临时目录没删干净：' + error.message); }
  process.exit(code);
});
