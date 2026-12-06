'use strict';
// 压测·卡死与开销巡检（2026-12-06）：隔离 Hub（后台窗口、独立数据目录）里开 N 个忙碌的 CodeAgent 替身会话，
// 然后像同事一样把常用入口挨个点一遍（左侧导航每个按钮、社区各页签、设置、会话来回切、卡片视图），
// 每一下量「点下到下一帧」的耗时、之后 3 秒里界面最长停顿、主进程 IPC 往返最长值；
// 挂机阶段每 --sample 秒采一次进程树：进程数、内存、句柄、CPU，用来看后台进程堆积与泄漏。
//
//   node tests/stress-perf-tour-cdp.js [--sessions 12] [--rounds 2] [--soak-min 0] [--sample 15] [--out <dir>] [--label run]
// 输出 --out 目录：tour-<label>.json（逐动作数字）+ samples-<label>.json（进程采样）；末行打印摘要 JSON。
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { execFile } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const N = Math.max(0, Math.min(24, Number(arg('--sessions', 12))));
const rounds = Math.max(1, Number(arg('--rounds', 2)));
const soakMin = Number(arg('--soak-min', 0));
const sampleSec = Math.max(5, Number(arg('--sample', 15)));
const label = arg('--label', 'run');
const only = arg('--only', '');
const mainProfileSec = Math.min(600, Number(arg('--main-profile', 0)));
const outDir = path.resolve(arg('--out', path.join(os.tmpdir(), `hub-stress-perf-${label}-${Date.now()}`)));
fs.mkdirSync(outDir, { recursive: true });
for (const key of Object.keys(process.env)) {
  if (/^CODEAGENT_HUB_/.test(key) || ['CODEAGENT3_LAUNCHER_PID', 'CODEAGENT3_X_AUTH_TOKEN', 'CODEAGENT3_CONFIG_DIR'].includes(key)) delete process.env[key];
}
process.env.HUB_TEST_PRIORITY = process.env.HUB_TEST_PRIORITY || 'normal';
const FAKE = path.join(__dirname, 'fixtures', 'codeagent-busy-fake', 'codeagent.cmd');
const j = JSON.stringify;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const pct = (arr, p) => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))]; };

// 进程树采样：Win32_Process 一次取全表，按父子关系找 Hub 主进程的全部后代。
function processTable() {
  return new Promise(resolve => {
    const ps = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,HandleCount,KernelModeTime,UserModeTime,ThreadCount | ConvertTo-Json -Compress';
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true, maxBuffer: 64 << 20, timeout: 60000 }, (err, stdout) => {
      if (err) return resolve(null);
      try { resolve(JSON.parse(stdout)); } catch { resolve(null); }
    });
  });
}
function descendants(table, rootPid) {
  const kids = new Map();
  for (const p of table) { const a = kids.get(p.ParentProcessId) || []; a.push(p); kids.set(p.ParentProcessId, a); }
  const out = []; const root = table.find(p => p.ProcessId === rootPid); if (root) out.push(root);
  const stack = [rootPid]; const seen = new Set([rootPid]);
  while (stack.length) { const pid = stack.pop(); for (const c of kids.get(pid) || []) { if (seen.has(c.ProcessId)) continue; seen.add(c.ProcessId); out.push(c); stack.push(c.ProcessId); } }
  return out;
}

// 长历史会话：按替身的记录格式预先写 N 轮（每轮：提问、5 次工具调用、一段带代码块的回答、回合结束），用 --resume 打开。
function writeHistory(cac, cwd, turns) {
  const crypto = require('crypto');
  const id = crypto.randomUUID();
  const dir = path.join(cac, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const rows = []; let t = Date.now() - turns * 60000;
  const row = r => rows.push(JSON.stringify({ sessionId: id, cwd, timestamp: new Date(t += 1000).toISOString(), ...r }));
  const body = '调度器按信道质量分配资源块，HARQ 负责重传合并。'.repeat(60);
  for (let k = 1; k <= turns; k++) {
    let parent = crypto.randomUUID();
    row({ type: 'user', uuid: parent, message: { role: 'user', content: `第 ${k} 个问题：把调度模块第 ${k} 部分重构一下，顺便解释一下为什么这样改。` } });
    for (let r = 0; r < 5; r++) {
      const tid = 'toolu_' + crypto.randomBytes(12).toString('hex'), aid = crypto.randomUUID();
      row({ type: 'assistant', uuid: aid, parentUuid: parent, message: { id: 'msg_' + crypto.randomBytes(8).toString('hex'), role: 'assistant', model: 'GLM-5.2-WX-Auto',
        content: [{ type: 'text', text: `先看第 ${r + 1} 个文件。` }, { type: 'tool_use', id: tid, name: ['Read', 'Grep', 'Edit', 'Bash', 'Read'][r], input: { file_path: path.join(cwd, `src/m${k}-${r}.js`) } }] } });
      parent = crypto.randomUUID();
      row({ type: 'user', uuid: parent, parentUuid: aid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: body }] } });
    }
    row({ type: 'assistant', uuid: crypto.randomUUID(), parentUuid: parent, message: { id: 'msg_' + crypto.randomBytes(8).toString('hex'), role: 'assistant', model: 'GLM-5.2-WX-Auto', stop_reason: 'end_turn',
      content: [{ type: 'text', text: `## 第 ${k} 部分改好了

- 把队列拆成两级
- **HARQ** 重传优先

\`\`\`js
function pick(q) {
  return q.sort((a, b) => b.cqi - a.cqi)[0];
}
\`\`\`

原因：${body.slice(0, 300)}` }] } });
    row({ type: 'system', subtype: 'turn_duration', durationMs: 30000 });
  }
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), rows.join('\n') + '\n');
  return id;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-stress-'));
  const dataDir = path.join(root, 'data'), cac = path.join(root, '.cac'), home = path.join(root, 'home');
  for (const d of [dataDir, cac, home]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(cac, '.claude.json'), j({ hasCompletedOnboarding: true, projects: {} }));
  fs.writeFileSync(path.join(cac, '.cac.json'), j({ hasCompletedOnboarding: true, projects: {} }));
  fs.writeFileSync(path.join(cac, 'settings.json'), j({ permissions: { defaultMode: 'bypassPermissions' }, skipDangerousModePermissionPrompt: true }));
  let hub, c;
  const result = { label, sessions: N, rounds, soakMin, startedAt: new Date().toISOString(), actions: [], errors: [] };
  const samples = [];
  let lastCpu = null, lastTree = [];
  const takeSample = async tag => {
    const table = await processTable(); if (!table || !hub) return;
    const tree = descendants(table, hub.pid);
    lastTree = tree.map(p => ({ pid: p.ProcessId, name: p.Name }));
    const cpuMs = tree.reduce((a, p) => a + (Number(p.KernelModeTime) + Number(p.UserModeTime)) / 1e4, 0);
    const now = Date.now();
    const byName = {};
    for (const p of tree) { const k = p.Name.toLowerCase(); const r = byName[k] || (byName[k] = { n: 0, mb: 0, handles: 0 }); r.n++; r.mb += p.WorkingSetSize / 1048576; r.handles += p.HandleCount; }
    for (const r of Object.values(byName)) r.mb = Math.round(r.mb);
    const hubProc = tree.find(p => p.ProcessId === hub.pid);
    const electrons = tree.filter(p => /electron/i.test(p.Name) && p.ProcessId !== hub.pid).sort((a, b) => b.WorkingSetSize - a.WorkingSetSize);
    const s = { t: Math.round((now - t0) / 1000), tag, procs: tree.length, mb: Math.round(tree.reduce((a, p) => a + p.WorkingSetSize, 0) / 1048576),
      handles: tree.reduce((a, p) => a + p.HandleCount, 0), threads: tree.reduce((a, p) => a + p.ThreadCount, 0),
      mainMb: hubProc ? Math.round(hubProc.WorkingSetSize / 1048576) : null, mainHandles: hubProc ? hubProc.HandleCount : null,
      rendererMb: electrons[0] ? Math.round(electrons[0].WorkingSetSize / 1048576) : null,
      cpuPctOfOneCore: lastCpu ? Math.round((cpuMs - lastCpu.cpuMs) / (now - lastCpu.at) * 100) : null, byName };
    lastCpu = { cpuMs, at: now };
    try { s.rendererHeapMb = Math.round((await c.send('Runtime.getHeapUsage')).usedSize / 1048576); s.domNodes = await c.eval('document.getElementsByTagName("*").length'); } catch {}
    samples.push(s);
  };
  const t0 = Date.now();
  const trigger = path.join(root, 'start-main-profile');
  try {
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), windowMode: 'background', label: 'stress-perf', extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: FAKE, AI_HUB_CODEAGENT_CONFIG_DIR: cac, CLAUDE_HUB_HOME_DIR: home, DEEPSEEK_API_KEY: '',
      HUB_SESSION_SEARCH_CLAUDE_ROOTS: path.join(root, 'none'),
      // 替身 codeagent.cmd 调 node：绿区等机器上 node 不一定在 PATH，把跑本脚本的 node 放前面。
      [Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH']: path.dirname(process.execPath) + path.delimiter + (process.env.PATH || ''),
      ...(arg('--tool-ms') ? { BUSY_FAKE_TOOL_MS: String(arg('--tool-ms')) } : {}),
      ...(mainProfileSec ? { HUB_MAIN_CPU_PROFILE: String(mainProfileSec), HUB_MAIN_CPU_PROFILE_TRIGGER: trigger } : {}) } });
    c = await connectFirstPage(hub, null, { commandTimeoutMs: 60000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, what, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c.eval(expr).catch(() => false)) return; await sleep(300); } throw Error('timeout: ' + what); };
    await until('typeof sessions !== "undefined" && typeof ipcRenderer !== "undefined"', 'renderer ready');
    await sleep(3000);
    await takeSample('boot');
    const ids = [];
    for (let i = 0; i < N; i++) {
      const cwd = path.join(root, `ws-${String(i + 1).padStart(2, '0')}`); fs.mkdirSync(cwd, { recursive: true });
      const historyTurns = Number(arg('--history-turns', 0));
      const extraOpts = historyTurns && i < Number(arg('--history-sessions', 1)) ? { resumeCCSessionId: writeHistory(cac, cwd, historyTurns) } : {};
      const createStarted = Date.now();
      const created = await c.eval(`ipcRenderer.invoke('create-session', ${j({ kind: 'codeagent', opts: { cwd, effort: 'low', mcpProfile: 'none', ...extraOpts } })})`);
      if (!created || !created.id) throw Error('create-session failed: ' + j(created));
      ids.push(created.id); (result.createMs = result.createMs || []).push(Date.now() - createStarted);
    }
    if (N) await until(`document.querySelectorAll('.session-item').length >= ${N}`, 'sidebar rows', 30000);
    if (N) await c.eval(`selectSession(${j(ids[0])})`);
    await sleep(20000);
    await takeSample('sessions-warm');
    if (arg('--probe-js')) result.probeInstall = await c.eval(fs.readFileSync(path.resolve(arg('--probe-js')), 'utf8')).catch(e => String(e.message || e));
    // 长会话：先让替身跑一阵把记录写长（每 --sample 秒采一次），再开始巡检
    const prefillMin = Number(arg('--prefill-min', 0));
    const prefillProfile = argv.includes('--prefill-profile') && prefillMin > 0;
    if (prefillProfile && mainProfileSec) { fs.writeFileSync(trigger, 'go'); result.mainProfileStartEpoch = Date.now(); }
    if (prefillProfile) { await c.send('Profiler.enable'); await c.send('Profiler.setSamplingInterval', { interval: 2000 }); await c.send('Profiler.start'); }
    for (const end = Date.now() + prefillMin * 60000; Date.now() < end;) {
      await sleep(sampleSec * 1000); await takeSample('prefill');
      try { samples[samples.length - 1].card = await c.eval(`(() => { const cards = document.querySelectorAll('.turn-card'); const last = cards[cards.length - 1]; return { cards: cards.length, lastNodes: last ? last.getElementsByTagName('*').length : 0, lastHtmlKb: last ? Math.round(last.innerHTML.length / 1024) : 0, progressRows: last ? last.querySelectorAll('.conversation-progress-row').length : 0, metrics: window.__cardRenderMetrics ? { inPlace: window.__cardRenderMetrics.inPlacePatches } : null }; })()`); } catch {}
    }
    if (arg('--probe-js')) result.probe = await c.eval('window.__probeResult ? window.__probeResult() : null').catch(e => String(e.message || e));
    if (arg('--shot')) { try { const { data } = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.resolve(arg('--shot')), Buffer.from(data, 'base64')); } catch (e) { result.errors.push({ shot: String(e.message || e) }); } }
    if (prefillProfile) { const { profile } = await c.send('Profiler.stop', {}, { timeoutMs: 120000 }); fs.writeFileSync(path.join(outDir, `renderer-prefill-${label}.cpuprofile`), JSON.stringify(profile)); }
    if (prefillMin && arg('--stop-busy') !== null) { /* 预留 */ }

    // 界面心跳 + longtask + IPC 往返（常驻，按动作切片）
    await c.eval(`(() => {
      const w = window.__sp = { stalls: [], longtasks: [], ipc: [], last: performance.now() };
      w.hb = setInterval(() => { const t = performance.now(); const late = t - w.last - 50; if (late >= 50) w.stalls.push([t - late, Math.round(late)]); w.last = t; }, 50);
      try { w.po = new PerformanceObserver(l => { for (const e of l.getEntries()) w.longtasks.push([e.startTime, Math.round(e.duration), e.name]); }); w.po.observe({ entryTypes: ['longtask'] }); } catch {}
      w.ipcT = setInterval(async () => { const a = performance.now(); try { await ipcRenderer.invoke('hub:feedback-ping'); } catch {} w.ipc.push([a, Math.round(performance.now() - a)]); }, 250);
      // 点一下：同步处理耗时 + 到下一帧的耗时
      w.clickMeasure = (sel, how) => new Promise(resolve => {
        const el = typeof sel === 'string' ? document.querySelector(sel) : sel;
        if (!el) return resolve({ missing: true });
        const a = performance.now(); let err = null;
        try { if (how === 'dispatch') { el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); } el.click(); } catch (e) { err = String(e && e.message || e); }
        const sync = performance.now() - a;
        requestAnimationFrame(() => setTimeout(() => resolve({ syncMs: Math.round(sync), toFrameMs: Math.round(performance.now() - a), err, at: a }), 0));
      });
      w.window = (from, to) => ({
        stallMax: Math.max(0, ...w.stalls.filter(s => s[0] >= from && s[0] <= to).map(s => s[1])),
        longtaskMax: Math.max(0, ...w.longtasks.filter(s => s[0] >= from && s[0] <= to).map(s => s[1])),
        longtaskSum: w.longtasks.filter(s => s[0] >= from && s[0] <= to).reduce((x, s) => x + s[1], 0),
        ipcMax: Math.max(0, ...w.ipc.filter(s => s[0] >= from - 500 && s[0] <= to).map(s => s[1])),
      });
      return true; })()`);

    const measure = async (name, sel, settleMs = 2500) => {
      if (only && !name.includes(only)) return;
      let r; const epoch = Date.now();
      try { r = await c.eval(`window.__sp.clickMeasure(${/^(document\.|\[\.\.\.)/.test(sel) ? sel : j(sel)})`, { timeoutMs: 120000 }); }
      catch (e) { result.errors.push({ name, error: String(e.message || e) }); return; }
      if (r.missing) { result.actions.push({ name, missing: true }); return; }
      await sleep(settleMs);
      const w = await c.eval(`window.__sp.window(${r.at}, performance.now())`);
      const visibleText = await c.eval(`(() => { const t = document.body.innerText; return /没有响应|未响应|加载失败|出错了/.test(t) ? (t.match(/.{0,20}(没有响应|未响应|加载失败|出错了).{0,20}/) || [''])[0] : ''; })()`).catch(() => '');
      result.actions.push({ name, epoch, ...r, ...w, warnText: visibleText || undefined });
    };

    if (mainProfileSec && !result.mainProfileStartEpoch) { fs.writeFileSync(trigger, 'go'); result.mainProfileStartEpoch = Date.now(); await sleep(1500); }
    if (argv.includes('--renderer-profile')) { await c.send('Profiler.enable'); await c.send('Profiler.setSamplingInterval', { interval: 1000 }); result.rendererProfileEpoch = await c.eval('Date.now()'); result.rendererPerfNow = await c.eval('performance.now()'); await c.send('Profiler.start'); }
    const railIds = await c.eval(`[...document.querySelectorAll('#scene-rail button.btn-shell-nav')].filter(b => !b.hidden && b.style.display !== 'none' && !b.classList.contains('rail-group-trigger')).map(b => b.id).filter(Boolean)`);
    result.railIds = railIds;
    for (let round = 1; round <= rounds; round++) {
      for (const id of railIds) {
        await measure(`r${round}:rail:${id}`, `#${id}`);
        if (id === 'btn-community') {
          const tabs = await c.eval(`[...document.querySelectorAll('#community-page [role=tab], #community-page .community-tab, #community-page button[data-tab]')].filter(b => b.offsetParent).map((b, i) => (b.textContent || '').trim().slice(0, 12) + '#' + i)`).catch(() => []);
          for (let i = 0; i < tabs.length; i++) {
            await measure(`r${round}:community-tab:${tabs[i]}`, `[...document.querySelectorAll('#community-page [role=tab], #community-page .community-tab, #community-page button[data-tab]')].filter(b => b.offsetParent)[${i}]`, 4000);
          }
        }
        await measure(`r${round}:back-home`, '#btn-home', 1500);
      }
      await measure(`r${round}:options`, '#btn-options', 800);
      await measure(`r${round}:settings`, '#options-settings', 3000);
      await c.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`).catch(() => {});
      await measure(`r${round}:back-home2`, '#btn-home', 1500);
      // 会话来回切：点侧栏行
      for (let i = 0; i < Math.min(N, 12); i++) {
        await measure(`r${round}:switch-session:${i}`, `document.querySelectorAll('#session-list .session-item')[${i}]`, 600);
      }
      await takeSample(`tour-r${round}`);
    }

    if (argv.includes('--renderer-profile')) { const { profile } = await c.send('Profiler.stop', {}, { timeoutMs: 120000 }); fs.writeFileSync(path.join(outDir, `renderer-${label}.cpuprofile`), JSON.stringify(profile)); result.rendererProfileStartTime = profile.startTime;
      result.longtasks = await c.eval('window.__sp.longtasks.filter(l => l[1] >= 200)'); }
    if (mainProfileSec) {
      const diag = path.join(dataDir, 'diagnostics'); const end = result.mainProfileStartEpoch + (mainProfileSec + 60) * 1000;
      while (Date.now() < end && !(fs.existsSync(diag) && fs.readdirSync(diag).some(n => /^main-cpu-profile-.*\.json$/.test(n)))) await sleep(2000);
      await sleep(1500);
    }
    if (soakMin > 0) {
      const end = Date.now() + soakMin * 60000; let k = 0;
      while (Date.now() < end) {
        await sleep(sampleSec * 1000);
        // 挂机期间每采样一次轻切一次会话，模拟人偶尔看一眼
        if (N) await measure(`soak:switch:${k}`, `document.querySelectorAll('#session-list .session-item')[${k % N}]`, 300);
        k++;
        await takeSample('soak');
      }
    }
    const sp = await c.eval(`(() => { const w = window.__sp; return { stalls: w.stalls.length, stallsOver250: w.stalls.filter(s => s[1] >= 250).length, stallMax: Math.max(0, ...w.stalls.map(s => s[1])), ipcP95: 0, ipcMax: Math.max(0, ...w.ipc.map(s => s[1])), ipcOver500: w.ipc.filter(s => s[1] >= 500).length, ipcN: w.ipc.length }; })()`);
    result.overall = sp;
  } catch (e) {
    result.errors.push({ fatal: String(e && e.stack || e) });
  } finally {
    try { await takeSample('end'); } catch {}
    try { await c?.close(); } catch {}
    try { result.hubLogAlerts = hub.log().filter(l => /render-process-gone|crash|oom|out of memory|gone|unresponsive|hang/i.test(l)).slice(-40); } catch {}
    if (hub) { try { await gracefulQuit(hub); } catch (e) { result.quitError = e.message; } }
    // 退出后看后代有没有残留（孤儿进程）
    try {
      await sleep(3000);
      const table = await processTable();
      const alive = new Map((table || []).map(p => [p.ProcessId, p.Name]));
      const left = lastTree.filter(p => alive.get(p.pid) === p.name);
      result.leftoverAfterQuit = { n: left.length, names: left.map(p => p.name) };
    } catch {}
    fs.writeFileSync(path.join(outDir, `tour-${label}.json`), JSON.stringify(result, null, 1));
    fs.writeFileSync(path.join(outDir, `samples-${label}.json`), JSON.stringify(samples, null, 1));
    try {
      const diag = path.join(dataDir, 'diagnostics');
      for (const f of fs.existsSync(diag) ? fs.readdirSync(diag) : []) if (/^main-cpu-profile-|^process-lifecycle-.*\.jsonl$/.test(f)) fs.copyFileSync(path.join(diag, f), path.join(outDir, `${label}-${f}`));
    } catch {}
    // 主进程卡顿栈（--main-profile 时）：每次 ≥300 ms 的停顿取 Hub 自己代码的调用链，合并计数，只回前几条（绿区回传小）。
    try {
      const jf = fs.readdirSync(outDir).find(n => n.startsWith(`${label}-main-cpu-profile-`) && n.endsWith('.json'));
      if (jf) {
        const m = JSON.parse(fs.readFileSync(path.join(outDir, jf), 'utf8'));
        const p = JSON.parse(fs.readFileSync(path.join(outDir, jf.replace(/\.json$/, '.cpuprofile')), 'utf8'));
        const byId = new Map(p.nodes.map(n => [n.id, n])); const parent = new Map();
        for (const n of p.nodes) for (const ch of n.children || []) parent.set(ch, n.id);
        const fr = n => `${n.callFrame.functionName || '(anon)'}@${(n.callFrame.url || '').split(/[\\/]/).slice(-1)[0]}:${n.callFrame.lineNumber + 1}`;
        const stalls = m.stallsOver50ms.filter(x => x.lagMs >= 300);
        const agg = new Map();
        for (const st of stalls) {
          const a = p.startTime + (st.at - st.lagMs - 20 - m.startedAt) * 1000, b = p.startTime + (st.at - m.startedAt) * 1000;
          let t = p.startTime; const chains = new Map();
          for (let i = 0; i < p.samples.length; i++) {
            t += p.timeDeltas[i] || 0; if (t < a || t > b) continue;
            let id = p.samples[i]; const leaf = byId.get(id); const c = [fr(leaf)];
            while (id != null && c.length < 7) { const n = byId.get(id); if (!n) break; if (/[\\/](core|main|renderer)[\\/]|main\.js/.test(n.callFrame.url || '') && !/node_modules/.test(n.callFrame.url)) c.push(fr(n)); id = parent.get(id); }
            const k = c.join(' <- '); chains.set(k, (chains.get(k) || 0) + 1);
          }
          const top = [...chains].sort((x, y) => y[1] - x[1])[0];
          const k = top ? top[0] : '(无样本)'; const r = agg.get(k) || { n: 0, ms: 0, max: 0 }; r.n++; r.ms += st.lagMs; r.max = Math.max(r.max, st.lagMs); agg.set(k, r);
        }
        result.mainStallReport = { stallsOver300: stalls.length, loopDelay: m.loopDelay, top: [...agg].sort((x, y) => y[1].ms - x[1].ms).slice(0, 5).map(([k, r]) => `${r.n}x max${r.max} ${k.slice(0, 420)}`) };
      }
    } catch (e) { result.mainStallReport = { error: String(e.message || e) }; }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  }
  const slow = result.actions.filter(a => !a.missing).sort((a, b) => Math.max(b.toFrameMs, b.stallMax) - Math.max(a.toFrameMs, a.stallMax)).slice(0, argv.includes('--brief') ? 6 : 12)
    .map(a => `${a.name} frame=${a.toFrameMs} sync=${a.syncMs} stall=${a.stallMax} lt=${a.longtaskMax} ipc=${a.ipcMax}${a.err ? ' ERR=' + a.err : ''}${a.warnText ? ' WARN=' + a.warnText : ''}`);
  console.log(JSON.stringify({ label, out: outDir, overall: result.overall, errors: result.errors.slice(0, 5), slow,
    mainStallReport: result.mainStallReport, probe: result.probe, probeInstall: result.probeInstall, leftoverAfterQuit: result.leftoverAfterQuit, createMs: result.createMs,
    cards: samples.filter(s => s.card).map(s => `${s.t}s ${JSON.stringify(s.card)}`),
    samples: samples.filter((s, i) => samples.length <= 16 || i % Math.ceil(samples.length / 14) === 0 || i === samples.length - 1).map(s => `${s.t}s ${s.tag} procs=${s.procs} mb=${s.mb} main=${s.mainMb} h=${s.handles} cpu=${s.cpuPctOfOneCore} heap=${s.rendererHeapMb} dom=${s.domNodes} rendererMb=${(s.byName['electron.exe'] ? 0 : 0) + (s.rendererMb || '')}`) }, null, 1));
}

main().catch(e => { console.error(e && e.stack || e); process.exitCode = 1; });
