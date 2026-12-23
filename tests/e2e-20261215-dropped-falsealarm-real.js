'use strict';
// CodeAgent 用绿区电脑上原本登录着的账号目录（--codeagent-config <用户目录>\.cac 加 --on-test-machine 显式给出，不复制；tests/helpers/codeagent-login-dir.js）。
const codeAgentLogin = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
// 绿区真机端到端（2026-12-15）：CodeAgent 卡片会话在跑长命令时用户连发消息，不应误挂
// 「消息没发出去：dropped…」红条或「这句话可能没送到」卡；真断开时仍要给出用户看得懂的提示。
// 真实 CodeAgent CLI + 绿区专用已登录测试账号（与 20261212-hubh-package-codeagent-codex 同口径），隔离 Hub、隐藏窗口。
// 用法：node tests/e2e-20261215-dropped-falsealarm-real.js --codeagent-config <用户目录>\.cac --on-test-machine [--pkg-dir <解压后的安装包目录> | --exe <exe>] [--out <产物目录>]
//   不传 --pkg-dir / --exe 时从本仓源码树启动（hub-launcher 默认 Electron + 仓根入口）。
// 场景 A：长命令期间连发两条 → 全程零红条、零「可能没送到」卡、零 dropped，两条都送到且按序。退出码只看 A。
// 场景 B：长命令期间按 PID 结束本 Hub 进程树下的 CodeAgent CLI，再发一条 → 记录 60 秒内的界面提示，人工判读。
// 不写剪贴板，不弹窗；只结束本脚本启动的 Hub 进程树下（或本隔离数据目录登记的）CodeAgent 进程，不按名字杀。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { execFileSync } = require('node:child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { descendants } = require('./helpers/pid-tree');

const arg = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : '';
const j = JSON.stringify;
const pause = ms => new Promise(r => setTimeout(r, ms));
const OUT = path.resolve(arg('--out') || path.join(__dirname, '..', 'artifacts', '20261215-dropped-falsealarm'));
const TAG = '20261215-dropped-falsealarm';
const PROMPT_A = '请用终端执行这条 PowerShell 命令并等它结束后只回复 DONE-A：Start-Sleep -Seconds 90; Write-Output finished';
const PROMPT_2 = '第二条：等命令结束后回复 ORDER-2';
const PROMPT_3 = '第三条：回复 ORDER-3';
const PROMPT_B = '请用终端执行这条 PowerShell 命令并等它结束后只回复 DONE-B：Start-Sleep -Seconds 60; Write-Output finished';
const PROMPT_B2 = '断开后发的这条';
// 单个英文内部代码：dropped / session-closed / deliver-timeout 这类（小写、可带连字符或下划线）。
const ENGLISH_CODE = /\b(?:dropped|session[-_]closed|deliver[-_]timeout|not[-_]started|[a-z]+(?:[-_][a-z]+){1,3})\b/;

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

// 抄自 qa327/tests/20261212-hubh-firstuse-live-codex.js 的 resolvePackage（去掉 --zip 解压，只认已解压目录或 exe）。
function resolvePackage({ pkg, exe }) {
  if (!pkg && !exe) return null; // 源码树
  const file = exe ? path.resolve(exe) : path.resolve(pkg, 'AI Hub Community.exe');
  if (!fs.existsSync(file) || !fs.existsSync(path.join(path.dirname(file), 'resources', 'app.asar'))) throw Error('候选包缺少程序或 app.asar');
  return file;
}

// ---- 页面侧（toString 注入）----
function pageSample(sid) {
  const shown = el => !!el && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const sess = sessions.get(sid);
  const node = document.querySelector('#msg-overlay');
  const cards = who => (activeSessionId === sid && node) ? [...node.querySelectorAll('.turn-card.' + who)].filter(shown).map(c => c.innerText || '') : [];
  const strips = [...document.querySelectorAll('.composer-resend-strip')].filter(s => !s.hidden && shown(s));
  const decisions = [...document.querySelectorAll('.channel-decision')].filter(shown)
    .map(e => ({ kind: e.dataset.kind || '', done: e.classList.contains('done'), text: (e.innerText || '').trim().slice(0, 300) }));
  const notices = [...document.querySelectorAll('[role=alert], .toast, [class*="toast"], .channel-queued-chip, .composer-queued-note:not([hidden]), .codex-native-request, [class*="native-strip"]')]
    .filter(shown).map(n => (n.innerText || '').trim().slice(0, 300)).filter(Boolean);
  const bar = document.querySelector('.floating-input-bar[data-session-id="' + sid + '"]');
  const body = document.body.innerText || '';
  const replies = cards('assistant');
  return {
    t: Date.now(), current: activeSessionId === sid, kind: sess?.kind || '', state: sess ? getSessionRuntimeTruth(sess).state : '',
    strip: strips.map(s => ({ kind: s.dataset.kind || '', text: (s.innerText || '').trim() })),
    decisions, notices: [...new Set(notices)].slice(0, 12),
    users: cards('user'), replies, lastReply: (replies[replies.length - 1] || '').slice(-400),
    input: (bar?.querySelector('.floating-input-box')?.textContent || '').trim(),
    uncertainText: /可能没送到|可能未送达/.test(body), notSentText: /没发出去|没发出/.test(body), droppedText: /\bdropped\b/i.test(body),
  };
}
function pageApprove() {
  // CodeAgent 要求确认终端命令时，替测试用户点「允许 / 允许本次」（真实用户同样要点）。
  const shown = el => !!el && el.getBoundingClientRect().width > 0;
  const b = [...document.querySelectorAll('.codex-native-request button, [class*="native-strip"] button')]
    .find(x => shown(x) && !x.disabled && /^(允许|允许本次|允许一次)$/.test((x.textContent || '').trim()));
  if (!b) return '';
  b.click();
  return (b.textContent || '').trim();
}

// ---- 进程：只在本 Hub 进程树里按 PID 找 CodeAgent ----
function listProcesses() {
  const script = "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,CreationDate | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId; name=[string]$_.Name; created=$(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }); cmd=[string]$_.CommandLine } } | ConvertTo-Json -Compress";
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
  const rows = JSON.parse(out || '[]');
  return Array.isArray(rows) ? rows : [rows];
}
const maskCmd = s => String(s || '').replace(/(--token\s+)\S+/gi, '$1***').slice(0, 200);
function findCodeagentProcs(hubPid, dataDir) {
  const list = listProcesses();
  const root = list.find(p => p.pid === hubPid);
  const tree = root ? descendants(list, hubPid, root.created) : [];
  const isCa = p => /codeagent/i.test(p.cmd + ' ' + p.name) && !/electron|ai hub/i.test(p.name);
  let picked = tree.filter(isCa), via = 'hub-tree';
  if (!picked.length) {
    // 兜底：serve 可能脱离 Hub 进程树（见 helpers/pid-tree.js 说明）；按本隔离数据目录登记的随机 token 认领，只属于本 Hub。
    let tokens = [];
    try { tokens = JSON.parse(fs.readFileSync(path.join(dataDir, 'runtime', 'codeagent-serve-tokens.json'), 'utf8')).map(r => String(r && r.token || '')).filter(t => /^[a-f0-9]{64}$/i.test(t)); } catch {}
    picked = tokens.length ? list.filter(p => tokens.some(t => p.cmd.includes('--token ' + t)) && p.name !== 'powershell.exe') : [];
    via = 'serve-token';
  }
  const ids = new Set(picked.map(p => p.pid));
  const tops = picked.filter(p => !ids.has(p.ppid)); // 只结束最上层，/T 带走其子进程
  return { via, treeSize: tree.length, tree: tree.map(p => ({ pid: p.pid, ppid: p.ppid, name: p.name, cmd: maskCmd(p.cmd) })), targets: tops.map(p => ({ pid: p.pid, name: p.name, cmd: maskCmd(p.cmd) })) };
}
function killPidTree(pid) {
  try {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    return 'killed';
  } catch (e) { return 'failed: ' + String(e.message || e).split(/\r?\n/)[0].slice(0, 120); }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const report = { ok: false, stage: 'init', source: '', A: { pass: false, samples: [] }, B: { pass: null, samples: [] }, shots: [], approvals: [],
    note: ['「后台」按钮：卡片里没有找到现成的「命令转后台」选择器，A 中未做「点后台再收回」这一步'] };
  let hub = null, c = null, root = null, sid = '', dataDir = '';
  const shot = async name => {
    try {
      const img = await c.send('Page.captureScreenshot', { format: 'png' });
      const file = path.join(OUT, `${TAG}-${name}.png`);
      fs.writeFileSync(file, Buffer.from(img.data, 'base64'));
      report.shots.push(file);
    } catch (e) { report.shots.push(name + ': 截图失败 ' + String(e.message || e).slice(0, 80)); }
  };
  const wait = async (fn, what, ms = 60000, step = 500) => {
    const end = Date.now() + ms;
    do { const r = await fn(); if (r) return r; await pause(step); } while (Date.now() < end);
    throw Error('未等到' + what);
  };
  const sample = () => c.eval('(' + pageSample.toString() + ')(' + j(sid) + ')');
  const approve = async () => { const a = await c.eval('(' + pageApprove.toString() + ')()').catch(() => ''); if (a) report.approvals.push({ t: Date.now(), clicked: a }); return a; };
  // 抄自 20261212-hubh-package-codeagent-codex.js：真实鼠标点、insertText、回车。
  const clicks = async selector => {
    const point = await wait(() => c.eval('(() => {const e=document.querySelector(' + j(selector) + '); if (!e || e.disabled) return null; e.scrollIntoView({block:"center"}); const r=e.getBoundingClientRect(); const x=r.left+r.width/2,y=r.top+r.height/2; return r.width && r.height && e.contains(document.elementFromPoint(x,y)) ? {x,y} : null;})()'), '可点击 ' + selector, 30000);
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
  };
  const send = async text => {
    const bar = '.floating-input-bar[data-session-id="' + sid + '"]';
    const box = bar + ' .floating-input-box';
    await clicks(box);
    await c.send('Input.insertText', { text });
    await wait(() => c.eval('document.querySelector(' + j(box) + ')?.textContent.includes(' + j(text) + ')'), '输入框出现文字', 10000, 200);
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await pause(1500);
    // 回车没发走（文字仍在框里）时点发送按钮兜底，并记一笔。
    if (await c.eval('document.querySelector(' + j(box) + ')?.textContent.includes(' + j(text) + ')')) {
      report.note.push('回车后文字仍在输入框，改点发送按钮：' + text.slice(0, 12));
      await c.eval('document.querySelector(' + j(bar + ' .floating-input-send') + ')?.click(); true');
    }
    return Date.now();
  };
  const toolRunning = s => s.state === 'running' && /工作中|执行|Start-Sleep|终端|命令/.test(s.lastReply);
  const waitToolRunning = async (bucket, ms = 60000) => {
    const end = Date.now() + ms;
    let last = null;
    while (Date.now() < end) {
      await approve();
      last = await sample();
      if (toolRunning(last)) return { ok: true, waitedMs: ms - (end - Date.now()) };
      if (['failed', 'interrupted'].includes(last.state)) throw Error('回合失败：' + last.state);
      await pause(1000);
    }
    bucket.note = '60 秒内未看到「执行」状态，按 runtime state=' + (last && last.state) + ' 继续';
    return { ok: false, state: last && last.state };
  };
  // 后台每 3 秒采样一次，直到 stop()。
  const sampler = bucket => {
    let on = true;
    const loop = (async () => {
      while (on) {
        try {
          await approve();
          const s = await sample();
          bucket.samples.push({ t: s.t, state: s.state, strip: s.strip, decisions: s.decisions, notices: s.notices, input: s.input,
            uncertainText: s.uncertainText, notSentText: s.notSentText, droppedText: s.droppedText, lastReply: s.lastReply.slice(-160) });
        } catch (e) { bucket.samples.push({ t: Date.now(), error: String(e.message || e).slice(0, 120) }); }
        await pause(3000);
      }
    })();
    return async () => { on = false; await loop; };
  };

  try {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-dropfa-'));
    dataDir = path.join(root, 'data');
    const work = path.join(root, 'work'), home = path.join(root, 'home');
    for (const p of [dataDir, work, home]) fs.mkdirSync(p);
    report.stage = 'package';
    const executablePath = resolvePackage({ pkg: arg('--pkg-dir'), exe: arg('--exe') });
    report.source = executablePath ? 'package:' + executablePath : 'source-tree';
    report.stage = 'test-profile';
    // 绿区已登录的原目录（共用入口已核过）；不复制账号文件、不传目录变量。
    if (/(?:fixtures|fake|standin|stub)/i.test(process.env.AI_HUB_CODEAGENT_COMMAND || '')) throw Error('AI_HUB_CODEAGENT_COMMAND 指向替身，不是真实 CLI');
    report.stage = 'launch';
    hub = await launchIsolatedHub({
      ...(executablePath ? { executablePath, cwd: path.dirname(executablePath) } : {}),
      dataDir, port: await freePort(), label: 'dropped-falsealarm-real', windowMode: 'hidden',
      extraEnv: { ...codeAgentLogin.hubEnv(dataDir), CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_HOME_DIR: home, AI_HUB_WORKSPACE_ROOT: work, DEEPSEEK_API_KEY: '',
        AI_HUB_ONBOARDING: '0', AI_HUB_FIRST_RUN_PREP: '0',
        ...(process.env.AI_HUB_CODEAGENT_COMMAND ? { AI_HUB_CODEAGENT_COMMAND: process.env.AI_HUB_CODEAGENT_COMMAND } : {}) },
    });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 90000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    report.version = await c.eval("require('../package.json').version").catch(() => '');

    // ---- 用真实启动中心新建 CodeAgent 卡片会话（抄自 20261212-hubh-package-codeagent-codex.js drive()）----
    report.stage = 'launcher';
    await wait(() => c.eval('typeof sessions!=="undefined" && typeof getSessionRuntimeTruth==="function" && !!window.WorkspaceController?.openNewSessionModal'), '界面就绪', 90000);
    const prior = new Set(await c.eval('[...sessions.keys()]'));
    await c.eval('void window.WorkspaceController.openNewSessionModal({})');
    const opt = '.new-session-option[data-kind="codeagent"]';
    await wait(() => c.eval('!!document.querySelector(' + j(opt) + ')?.offsetWidth'), '启动中心 CodeAgent 选项');
    if (!await c.eval('document.querySelector(' + j(opt) + ').getAttribute("aria-pressed")==="true"')) await clicks(opt);
    await wait(() => c.eval('document.querySelector(' + j(opt) + ')?.getAttribute("aria-pressed")==="true"'), '选中 CodeAgent');
    await clicks('#new-session-submit');
    sid = await wait(async () => {
      const ids = (await c.eval('[...sessions.keys()]')).filter(id => !prior.has(id));
      if (ids.length > 1) throw Error('一次创建出多个会话');
      return ids[0];
    }, '新会话', 90000);
    const first = await wait(async () => { const s = await sample(); return s.current && s; }, '会话成为当前', 60000);
    if (first.kind !== 'codeagent') throw Error('会话类型不是 codeagent：' + first.kind);
    report.session = { id: sid.slice(0, 8), mode: await c.eval('sessions.get(' + j(sid) + ')?.codeagentRunMode || ""') };

    // ---- 场景 A：长命令期间连发两条 ----
    report.stage = 'A';
    const A = report.A;
    A.sentAt = [await send(PROMPT_A)];
    A.toolRunning = await waitToolRunning(A, 60000);
    await shot('A1-running');
    const stopA = sampler(A);
    await pause(5000);
    A.sentAt.push(await send(PROMPT_2));
    await pause(5000);
    A.sentAt.push(await send(PROMPT_3));
    await pause(3000);
    await shot('A2-after-two-sends');
    // 用户点「后台」看命令输出再收回（与界面按钮同一 IPC：channel:takeover → pty / structured）。这一步会触发待发箱对账，
    // 旧代码在这里把排在 CodeAgent 自己队列里的两条标成「可能没送到」。
    const ipc = (ch, payload) => c.eval('(async () => { try { return await ipcRenderer.invoke(' + j(ch) + ', ' + j(payload) + '); } catch (e) { return { ok: false, error: String(e && e.message || e) }; } })()');
    A.channelBefore = await ipc('channel:get-state', { sessionId: sid });
    A.backstage = { open: await ipc('channel:takeover', { sessionId: sid, to: 'pty' }) };
    await pause(8000);
    A.backstage.stateOpen = await ipc('channel:get-state', { sessionId: sid });
    A.backstage.close = await ipc('channel:takeover', { sessionId: sid, to: 'structured' });
    await pause(5000);
    A.backstage.stateAfter = await ipc('channel:get-state', { sessionId: sid });
    report.note = report.note.filter(n => !/「后台」按钮/.test(n));
    report.note.push('「后台」：经 channel:takeover IPC 打开再收回（open.ok=' + !!(A.backstage.open && A.backstage.open.ok !== false) + '，打开后 channel=' + (A.backstage.stateOpen && A.backstage.stateOpen.channel) + '）');
    await shot('A3-after-backstage');
    let fin = null;
    try {
      fin = await wait(async () => {
        const s = await sample();
        const text = s.replies.join('\n');
        if (/ORDER-3/.test(text) && s.state !== 'running' && s.state !== 'starting') return s;
        return null;
      }, 'DONE-A / ORDER-2 / ORDER-3', Math.max(60000, 6 * 60000 - (Date.now() - A.sentAt[0])), 2000);
    } catch (e) { A.error = e.message; fin = await sample().catch(() => null); }
    await stopA();
    await shot('A3-final');
    const replyText = (fin?.replies || []).join('\n');
    const pos = k => replyText.indexOf(k);
    const userIdx = k => (fin?.users || []).findIndex(u => u.includes(k));
    A.evidence = {
      replyPositions: { 'DONE-A': pos('DONE-A'), 'ORDER-2': pos('ORDER-2'), 'ORDER-3': pos('ORDER-3') },
      userCardIndex: { A: userIdx('DONE-A'), second: userIdx(PROMPT_2), third: userIdx(PROMPT_3) },
      redStripSamples: A.samples.filter(s => s.strip && s.strip.length).length,
      uncertainSamples: A.samples.filter(s => s.uncertainText || (s.decisions || []).some(d => d.kind === 'uncertain-send' && !d.done)).length,
      notSentSamples: A.samples.filter(s => s.notSentText).length,
      droppedSamples: A.samples.filter(s => s.droppedText).length,
      samplerErrors: A.samples.filter(s => s.error).length,
      finalStrip: fin?.strip || [], finalDecisions: fin?.decisions || [],
    };
    const ev = A.evidence, rp = ev.replyPositions, ui = ev.userCardIndex;
    const finalClean = !(fin?.strip || []).length && !fin?.uncertainText && !fin?.notSentText && !fin?.droppedText;
    A.checks = {
      zeroRedStrip: ev.redStripSamples === 0 && !(fin?.strip || []).length,
      zeroUncertain: ev.uncertainSamples === 0 && !fin?.uncertainText,
      zeroNotSent: ev.notSentSamples === 0 && !fin?.notSentText,
      zeroDropped: ev.droppedSamples === 0 && !fin?.droppedText,
      allReplied: rp['DONE-A'] >= 0 && rp['ORDER-2'] >= 0 && rp['ORDER-3'] >= 0,
      replyOrder: rp['DONE-A'] >= 0 && rp['DONE-A'] < rp['ORDER-2'] && rp['ORDER-2'] < rp['ORDER-3'],
      userOrder: ui.A >= 0 && ui.A < ui.second && ui.second < ui.third,
      enoughSamples: A.samples.length >= 3, finalClean,
    };
    A.pass = Object.values(A.checks).every(Boolean) && !A.error;

    // ---- 场景 B：真断开仍会提示 ----
    report.stage = 'B';
    const B = report.B;
    try {
      await wait(async () => { const s = await sample(); return !['running', 'starting'].includes(s.state) && s; }, '会话空闲', 120000, 2000);
      B.sentAt = [await send(PROMPT_B)];
      B.toolRunning = await waitToolRunning(B, 60000);
      await pause(3000);
      B.note = (B.note ? B.note + '；' : '') + '没有现成手段在主进程上下文里断开会话，改为按 PID 结束本 Hub 进程树下的 CodeAgent CLI';
      B.procs = findCodeagentProcs(hub.pid, dataDir);
      B.killed = B.procs.targets.map(p => ({ pid: p.pid, name: p.name, result: killPidTree(p.pid) }));
      B.killedAt = Date.now();
      if (!B.killed.length) B.note += '；未在进程树里找到 CodeAgent 进程，未能制造断开（结果不可判读）';
      await pause(1500);
      B.sentAt.push(await send(PROMPT_B2));
      const stopB = sampler(B);
      await pause(20000);
      await shot('B1-after-disconnect-send');
      await pause(40000);
      await stopB();
      await shot('B2-60s');
      const texts = new Set();
      for (const s of B.samples) {
        for (const x of s.strip || []) texts.add('[重发条] ' + x.text);
        for (const d of s.decisions || []) texts.add('[卡片 ' + d.kind + '] ' + d.text);
        for (const n of s.notices || []) texts.add('[提示] ' + n);
        if (s.notSentText) texts.add('[正文含「没发出」]');
        if (s.uncertainText) texts.add('[正文含「可能没送到/可能未送达」]');
      }
      B.seenTexts = [...texts];
      const hintTexts = B.seenTexts.filter(t => !/^\[提示\] 允许/.test(t));
      B.englishCodes = hintTexts.map(t => (t.match(ENGLISH_CODE) || [])[0]).filter(Boolean);
      B.statesSeen = [...new Set(B.samples.map(s => s.state).filter(Boolean))];
      B.lastInput = B.samples.length ? B.samples[B.samples.length - 1].input : '';
      B.visibleHint = hintTexts.length > 0 || B.statesSeen.some(s => ['failed', 'interrupted', 'unknown'].includes(s));
      B.pass = !!B.killed.length && B.visibleHint && !B.englishCodes.length;
      B.verdictNote = '自动判定仅供参考：有可见状态或提示、且无英文代码即算通过；请人工核对 seenTexts 与截图';
    } catch (e) { B.error = String(e.message || e).slice(0, 200); B.pass = false; }
    report.stage = 'done';
  } catch (e) {
    report.error = String(e && e.message || e).slice(0, 300);
    if (c) await shot('error');
  } finally {
    if (c) { try { c.close(); } catch {} }
    // 隔离 Hub 没确认退出：原登录目录只核对不删（quitOk:false），判失败。
    let quitOk = true;
    if (hub) { try { await gracefulQuit(hub, { captureDiagnostics: true }); if (hub.isAlive && hub.isAlive()) throw Error('退出后进程还在'); report.quit = 'ok'; } catch (e) { quitOk = false; report.quit = 'failed: ' + String(e.message || e).slice(0, 100); } }
    if (dataDir) {
      const done = codeAgentLogin.finish({ dataDir, quitOk });
      report.codeAgentRecordsRemoved = done.removed.length; report.codeAgentSettingsUnchanged = done.settingsUnchanged;
      if (done.fatal.length) report.codeAgentFatal = done.fatal.map(f => path.basename(f));
    }
    report.ok = !!report.A.pass && quitOk && report.codeAgentSettingsUnchanged !== false;
    const file = path.join(OUT, `${TAG}-result.json`);
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
    console.log(j({ ok: report.ok, stage: report.stage, error: report.error || null, A: { pass: report.A.pass, checks: report.A.checks, backstage: report.A.backstage && { open: report.A.backstage.open && { ok: report.A.backstage.open.ok, channel: report.A.backstage.open.channel, error: report.A.backstage.open.error }, chOpen: report.A.backstage.stateOpen && report.A.backstage.stateOpen.channel, uncertainOpen: (report.A.backstage.stateOpen && report.A.backstage.stateOpen.uncertainSends || []).length, inflightOpen: report.A.backstage.stateOpen && report.A.backstage.stateOpen.outboxInFlight, close: report.A.backstage.close && report.A.backstage.close.ok, uncertainAfter: (report.A.backstage.stateAfter && report.A.backstage.stateAfter.uncertainSends || []).length }, primary: report.A.channelBefore && report.A.channelBefore.channel },
      B: { pass: report.B.pass, killed: (report.B.killed || []).length, seen: (report.B.seenTexts || []).slice(0, 6), englishCodes: report.B.englishCodes }, result: file }));
    if (report.ok && root && (!hub || !hub.isAlive()) && path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('hubh-dropfa-')) {
      try { fs.rmSync(root, { recursive: true, maxRetries: 4, retryDelay: 500 }); } catch { /* 留给下次清理 */ }
    } else if (root) console.log('kept for diagnosis: ' + root);
  }
  return report;
}

module.exports = { pageSample, findCodeagentProcs, ENGLISH_CODE };
if (require.main === module) main().then(r => process.exit(r.ok ? 0 : 1), e => { console.error(String(e && e.stack || e)); process.exit(1); });
