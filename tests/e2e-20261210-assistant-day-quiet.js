'use strict';
// 公司助理「一天下来」后台不冒会话（2026-12-10）：隔离 Hub + welink-cli 替身 + 假 CodeAgent，助理时钟加速跑一个工作日 07:00–21:00。
// 接口没配（隔离环境本来就没有公司模型），所以定时简报（08:20）和待回复复核（9/13/19 点）都会走到「退回会话」那一步：
// （2026-12-12：复核并进「AI 复核等你回复」一个开关、默认开、只走接口，这里应记一笔「跳过」；settings 里的 replyReview 旧键不再起作用。）
// 旧代码这里会起助理会话并一直留着；新代码应跳过、不起任何进程。
// 每 10 秒数一次 Hub 底下新增的进程（按命令行里的本次测试目录和假 CodeAgent 认），结束时报新增常驻进程数、起过的会话数、简报和复核留下的提示。
// 用法：node tests/e2e-20261210-assistant-day-quiet.js <结果 json 路径> [--opened] [--entry 程序目录]
//   --opened：事先写入「刚打开过助理页」并打开每日简报、定时复核两个开关，验证在用的用户也不冒会话；不加则验证「从没打开过」的用户后台不跑。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { spawnSync } = require('node:child_process');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');

const argv = process.argv.slice(2);
// --suite <目录>：依次跑「没打开过」「打开过」两组（不并发：多个 Hub 同时冷启动会超过启动等待），每组一行结果。
if (argv[0] === '--suite') {
  const dir = path.resolve(argv[1] || '.'), rest = argv.slice(2);
  fs.mkdirSync(dir, { recursive: true });
  let ok = true;
  for (const [name, extra] of [['unopened', []], ['opened', ['--opened']]]) {
    const r = require('node:child_process').spawnSync(process.execPath, [__filename, path.join(dir, `20261210-day-quiet-${name}.json`), ...extra, ...rest], { encoding: 'utf8', windowsHide: true });
    process.stdout.write(`${name} ${String(r.stdout || '').trim().split(/\r?\n/).pop()}\n`);
    ok = ok && r.status === 0;
  }
  process.exit(ok ? 0 : 1);
}
const outFile = path.resolve(argv[0] || 'artifacts/20261210-assistant-day-quiet.json');
const opened = argv.includes('--opened');
const entryIdx = argv.indexOf('--entry');
const repo = entryIdx >= 0 ? path.resolve(argv[entryIdx + 1]) : path.resolve(__dirname, '..');
const SPEED = 120, TICK_MS = 3000; // 1 秒 = 2 分钟；定时每 3 秒一次（= 6 分钟）
const dayStart = new Date(); dayStart.setHours(7, 0, 0, 0);
const SIM_HOURS = Number(process.env.DAY_QUIET_SIM_HOURS) || 14; // 07:00–21:00
const realMs = SIM_HOURS * 3600000 / SPEED;

const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
function procs(marker) {
  const ps = `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains('${marker.replace(/'/g, "''")}') } | ForEach-Object { '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.Name, [int]($_.WorkingSetSize/1MB), ($_.CommandLine -replace '\\s+',' ').Substring(0, [Math]::Min(160, $_.CommandLine.Length)) }`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  return String(r.stdout || '').split(/\r?\n/).filter(Boolean).map(l => { const [pid, name, mb, cmd] = l.split('|'); return { pid: Number(pid), name, mb: Number(mb), cmd }; });
}
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-day-quiet-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(dataDir, 'company-assistant'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  if (opened) fs.writeFileSync(path.join(dataDir, 'company-assistant', 'state.json'), JSON.stringify({ pageOpenedAt: dayStart.getTime() - 3600000 }));
  // 打开过的用户同时打开「每日 AI 简报」「定时复核」两个开关：后台照常整理和复核的最坏情况（旧代码不认这两个键，不影响对照）。
  if (opened) fs.writeFileSync(path.join(dataDir, 'company-assistant', 'settings.json'), JSON.stringify({ dailyBrief: true, replyReview: true }));
  const state = path.join(root, 'welink-state'); fs.writeFileSync(state, 'ok');
  const welinkLog = path.join(root, 'welink-calls.jsonl');
  const result = { passed: false, entry: repo, opened, testRoot: root, simulated: `${dayStart.toISOString()} 起 ${SIM_HOURS} 小时，${SPEED} 倍速`, samples: [] };
  let hub;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'day-quiet', extraEnv: {
      NODE_PATH: process.env.NODE_PATH || '',
      AI_HUB_CODEAGENT_COMMAND: path.join(__dirname, 'fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_E2E_FAKE_HOME: '1',
      CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures/welink-cli-standin.js'), WELINK_STANDIN_STATE: state, WELINK_STANDIN_PAD: '0', WELINK_STANDIN_LOG: welinkLog,
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
      CLAUDE_HUB_E2E_ASSISTANT_CLOCK: `${dayStart.toISOString()}|${SPEED}|${TICK_MS}`,
    } });
    result.hubPid = hub.pid;
    await _waitMs(5000);
    const base = new Set(procs(root).map(p => p.pid));
    result.baselineProcs = base.size;
    const fake = p => /codeagent-fake|codeagent\.cmd/i.test(p.cmd);
    const seenFake = new Map();
    const t0 = Date.now();
    while (Date.now() - t0 < realMs) {
      await _waitMs(10000);
      const list = procs(root), extra = list.filter(p => !base.has(p.pid));
      for (const p of list.filter(fake)) seenFake.set(p.pid, p);
      result.samples.push({ simAt: new Date(dayStart.getTime() + (Date.now() - t0) * SPEED).toTimeString().slice(0, 5), extra: extra.length, fake: list.filter(fake).length, extraMb: extra.reduce((s, p) => s + p.mb, 0) });
    }
    const end = procs(root), extraEnd = end.filter(p => !base.has(p.pid));
    const dir = path.join(dataDir, 'company-assistant');
    const day = `${dayStart.getFullYear()}-${String(dayStart.getMonth() + 1).padStart(2, '0')}-${String(dayStart.getDate()).padStart(2, '0')}`;
    const st = readJson(path.join(dir, 'state.json'), {}), brief = readJson(path.join(dir, `brief-${day}.json`), null);
    const sessionsDir = path.join(dataDir, 'sessions');
    const sessionFiles = fs.existsSync(sessionsDir) ? fs.readdirSync(sessionsDir).filter(f => f.endsWith('.json')) : [];
    const assistantSessions = sessionFiles.map(f => readJson(path.join(sessionsDir, f), {})).filter(s => /助理|assistant/i.test(String(s.title || '') + String(s.cwd || '')));
    const welinkCalls = fs.existsSync(welinkLog) ? fs.readFileSync(welinkLog, 'utf8').split(/\r?\n/).filter(Boolean).length : 0;
    Object.assign(result, {
      newResidentProcsAtEnd: extraEnd.length, newResidentMbAtEnd: extraEnd.reduce((s, p) => s + p.mb, 0), residentAtEnd: extraEnd,
      maxNewProcsDuringDay: Math.max(0, ...result.samples.map(s => s.extra)), fakeCodeAgentStarted: seenFake.size,
      assistantSessionFiles: assistantSessions.map(s => ({ title: s.title, status: s.status })), allSessionFiles: sessionFiles.length,
      welinkCalls, briefBy: brief?.by || null, briefNote: brief?.note || '', replyReviewSlot: st.replyReviewSlot || '', replyReviewError: st.replyReviewError || '',
      replyReviewSkip: st.replyReviewSkip || null, pageOpenedAt: st.pageOpenedAt || null,
    });
    // 「打开过」那组助理必须真的在干活（取过 WeLink），否则 0 个进程只说明助理没跑，不算通过。
    result.assistantRan = welinkCalls > 0;
    result.assistantFiles = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    result.settingsAtEnd = readJson(path.join(dir, 'settings.json'), null);
    result.hubLogTail = hub.log().filter(l => /company-assistant|assistant|welink|error/i.test(l)).slice(-40);
    result.passed = extraEnd.length === 0 && seenFake.size === 0 && (!opened || result.assistantRan);
  } catch (error) {
    result.error = String(error && error.stack || error); if (error && error.logTail) result.logTail = error.logTail;
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch (e) { result.quitError = String(e.message); }
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ passed: result.passed, newResidentProcsAtEnd: result.newResidentProcsAtEnd, fakeCodeAgentStarted: result.fakeCodeAgentStarted, welinkCalls: result.welinkCalls, briefBy: result.briefBy, error: result.error }, null, 0));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 进程刚退时可能还占着 */ }
    process.exit(result.passed ? 0 : 1);
  }
})();
