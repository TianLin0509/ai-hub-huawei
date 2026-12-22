'use strict';
// 绿区真机验收（2026-12-21，会议「全天伴侣」）：真实声卡、真实 Windows 麦克风占用记录，隔离 Hub、隐藏窗口；不调任何模型、不放账号凭据。
// 流程：会议页点开「全天伴侣」→ 量待命开销 → 起「假云会议」（tests/fixtures/20261221-fake-cloudmeeting.cs 编译成 WeLinkMeeting.exe：
//   占麦克风、15 秒后从扬声器放 90 秒会议录音、再占 10 秒后离会）→ 核对自动开录 → 量录音开销 → 同时点「开始会议」走原来的录制，
//   核对伴侣不中断、原录制照常 → 结束原录制 → 假会议离会后核对自动停录、文件能解码、时长对、有声音 → 关开关，核对录音窗口没了。
// 用法：同 e2e-20261221-formal-minutes-real.js（可当 tests/e2e-isolated-hub.js 的 --driver）。最后一行是 ≤4 KB 的 JSON 摘要。
// 录音只在测试机本地核对（能解码、时长、和放出去的参考录音的包络相关度），不留存、不回传；原录制用空的 CodeAgent 配置目录，不会调真实模型。
const fs = require('fs'), path = require('path'), os = require('os'), net = require('net'), cp = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = (name, d = '') => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : d; };
const exe = arg('--exe');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const realHome = (() => { try { return os.userInfo().homedir; } catch { return os.homedir(); } })();
fs.mkdirSync(path.join(realHome, '.hub-e2e-tmp'), { recursive: true });
const root = fs.mkdtempSync(path.join(realHome, '.hub-e2e-tmp', 'hubsess-companion-'));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
const out = arg('--out') || path.join(root, 'out');
fs.mkdirSync(out, { recursive: true });
const report = { startedAt: new Date().toISOString(), checks: [], metrics: {}, screenshots: [] };
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); if (arg('--root-file')) { fs.mkdirSync(path.join(root, 'out'), { recursive: true }); fs.writeFileSync(path.join(root, 'out', 'report.json'), j({ ...report, passed: report.passed })); } } catch { /* 尽力 */ } };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); console.error((ok ? '通过 ' : '失败 ') + name + (detail !== undefined ? ' ' + j(detail).slice(0, 300) : '')); save(); return !!ok; };

const PS = cmd => cp.execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd], { encoding: 'utf8', windowsHide: true, timeout: 60000 });

// Hub 整棵进程树的 CPU 时间（秒），用来算一段时间里平均占几个百分点的单核。
function treeCpu(pid) {
  const rows = JSON.parse(PS('Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,KernelModeTime,UserModeTime,Name,CommandLine | ConvertTo-Json -Compress'));
  const kids = new Map(); for (const r of rows) { if (!kids.has(r.ParentProcessId)) kids.set(r.ParentProcessId, []); kids.get(r.ParentProcessId).push(r); }
  const all = [], stack = [...rows.filter(r => r.ProcessId === pid)];
  while (stack.length) { const r = stack.pop(); all.push(r); stack.push(...(kids.get(r.ProcessId) || [])); }
  const sec = r => (Number(r.KernelModeTime) + Number(r.UserModeTime)) / 1e7;
  return { total: all.reduce((n, r) => n + sec(r), 0), byPid: Object.fromEntries(all.map(r => [r.ProcessId, { cpu: sec(r), name: r.Name, kind: (String(r.CommandLine || '').match(/--type=([\w-]+)/) || [])[1] || 'main', sub: (String(r.CommandLine || '').match(/--utility-sub-type=([\w.]+)/) || [])[1] || '' }])), pids: all.map(r => r.ProcessId) };
}
async function cpuPercent(pid, seconds, rendererPid = 0) {
  const a = treeCpu(pid); const t0 = Date.now(); await sleep(seconds * 1000); const b = treeCpu(pid); const dt = (Date.now() - t0) / 1000;
  const pct = x => +(x / dt * 100).toFixed(2);
  const per = id => (b.byPid[id]?.cpu || 0) - (a.byPid[id]?.cpu || 0);
  const audio = Object.entries(b.byPid).filter(([, v]) => /audio/i.test(v.sub)).map(([id]) => Number(id));
  // 只算两次采样之间还活着的进程：中途退出的进程会让 b.total - a.total 变负（12-21 黄区实测 idle -14.98%）
  return { treePct: pct(b.pids.reduce((n, id) => n + per(id), 0)), rendererPct: rendererPid ? pct(per(rendererPid)) : null, audioServicePct: audio.length ? pct(audio.reduce((n, id) => n + per(id), 0)) : null, seconds: Math.round(dt), processes: b.pids.length };
}

function compileFake() {
  const dir = path.join(root, 'fake'); fs.mkdirSync(dir, { recursive: true });
  const exePath = path.join(dir, 'WeLinkMeeting.exe');
  const src = path.join(__dirname, 'fixtures', '20261221-fake-cloudmeeting.cs').replace(/'/g, "''");
  PS(`Add-Type -TypeDefinition ([IO.File]::ReadAllText('${src}')) -Language CSharp -OutputAssembly '${exePath.replace(/'/g, "''")}' -OutputType ConsoleApplication -ReferencedAssemblies System.dll`);
  if (!fs.existsSync(exePath)) throw Error('假云会议没编译出来');
  return exePath;
}

(async () => {
  let hub, c, fake;
  const dataDir = path.join(root, 'data'); fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: true, forum: false }));
  const welinkStub = path.join(root, 'welink-disabled.js');
  fs.writeFileSync(welinkStub, 'process.stdout.write(JSON.stringify({ authenticated: false, loggedIn: false }));');
  const ipc = (action, data) => c.eval(`require('electron').ipcRenderer.invoke(${j('company-assistant:' + action)}, ${j(data || {})})`);
  const status = () => ipc('meeting-companion:status', {});
  const until = async (fn, label, ms = 60000, every = 1000) => { const end = Date.now() + ms; let last; while (Date.now() < end) { last = await fn().catch(e => ({ err: e.message })); if (last && last.ok !== false && last.__ok !== false && last.done) return last; await sleep(every); } throw Error('超时：' + label + ' ' + j(last).slice(0, 200)); };
  const shot = async name => { try { const s = await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 }); const f = path.join(out, `20261221-companion-${name}.jpg`); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); report.screenshots.push(f); } catch { /* 截不到不影响判据 */ } };
  const click = async selector => {
    const p = await c.eval(`(()=>{const e=document.querySelector(${j(selector)});if(!e)throw Error('找不到 '+${j(selector)});e.scrollIntoView({block:'center'});const b=e.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2};})()`);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...p });
  };
  let port;
  const targets = async () => { try { return await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); } catch { return []; } };
  const recorderPages = async () => (await targets()).filter(t => /meeting-companion[\\/]recorder\.html/.test(t.url)).length;
  try {
    port = Number(arg('--port')) || await freePort();
    hub = await launchIsolatedHub({ dataDir, port, windowMode: 'hidden', label: 'companion-real',
      ...(exe ? { executablePath: exe, entryPath: arg('--entry') || path.dirname(exe), cwd: path.dirname(exe) } : {}),
      extraEnv: { CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_WELINK_CLI: welinkStub, CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'no-codeagent'),
        AI_HUB_QUIET_UPDATE: '0', AI_HUB_UPDATE_STARTUP_DELAY_MS: String(24 * 3600 * 1000), DEEPSEEK_API_KEY: '', AI_HUB_ONBOARDING: '0', AI_HUB_FIRST_RUN_PREP: '0' } });
    for (let i = 0; !c; i++) { try { c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 15000 }); } catch (e) { if (i >= 8) throw e; await sleep(3000); } }
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(async () => ({ done: await c.eval('!!document.getElementById("btn-company-meeting")') }), '会议入口', 120000);
    report.hubVersion = await c.eval(`require('../package.json').version`).catch(() => null);
    await click('#btn-company-meeting'); await sleep(3000);

    // 1. 默认关：零录音窗口
    let s = await status();
    check('默认关着、没有录音窗口', s.enabled === false && s.phase === 'off' && await recorderPages() === 0, { phase: s.phase });
    check('开关在会议页标题行、看得见', await c.eval(`(()=>{const i=document.querySelector('[data-m="companion"]');const b=i&&i.closest('label').getBoundingClientRect();return !!b&&b.width>0&&b.top<120;})()`));
    await shot('off');

    // 2. 打开 → 待命，量待命开销。黄区这类正在开真会议的电脑：打开后应直接开录（real 模式，不起假会议，最后用关开关收尾）。
    report.metrics.idle = await cpuPercent(hub.pid, 20); // 开关打开前的基线
    const tToggle = Date.now();
    await click('[data-m="companion"]'); await sleep(12000);
    s = await status();
    const real = s.inMeeting;
    report.mode = real ? 'real-meeting' : 'fake-meeting';
    if (!real) {
      check('点开关后进入待命', s.enabled && s.phase === 'idle', { phase: s.phase, message: s.message });
      check('状态行显示「待命」', (await c.eval(`document.querySelector('[data-m="companion-state"]').textContent`)) === '待命');
      await shot('idle');
      report.metrics.idle = await cpuPercent(hub.pid, 30);
    }

    // 3. 入会 → 自动开录（real：真会议已在开，打开开关就该开录；fake：起假云会议）
    let tJoin = tToggle, fakeExit = Promise.resolve('none'), fakeLog = '', fakeExitAt = 0;
    if (!real) {
      const fakeExe = compileFake();
      const speech = path.join(__dirname, 'fixtures', '20261221-companion-speech.wav');
      tJoin = Date.now();
      fake = cp.spawn(fakeExe, [speech, '15', '10'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      fake.stdout.on('data', d => { fakeLog += d; }); fake.stderr.on('data', d => { fakeLog += d; });
      fakeExit = new Promise(r => fake.on('exit', code => { fakeExitAt = Date.now(); r(code); }));
    }
    // 假会议没起来（开不了麦、建不了缓冲）会提前退出：单独报测试环境错误，不当成产品没开录。
    s = await until(async () => {
      if (fakeExitAt && !real) return { done: true, fakeDied: true };
      const x = await status(); return { ...x, done: x.phase === 'recording' };
    }, '自动开录', 30000);
    if (s.fakeDied) {
      report.metrics.fake = { code: await fakeExit, early: true, log: fakeLog.trim().split(/\r?\n/).slice(-5) };
      check('假会议按剧本走完（退出码 0）', false, report.metrics.fake);
      throw Error('假会议提前退出，测试环境出错（不是产品没开录）');
    }
    const startLag = Math.round((Date.now() - tJoin) / 100) / 10;
    check(real ? '打开开关时云会议正在开：直接自动开录（≤15 秒）' : '入会后自动开录（≤15 秒）', startLag <= 15, { startLag, app: s.app });
    check('只起了一个隐藏录音窗口', await recorderPages() === 1);
    report.metrics.startLagSec = startLag;
    await sleep(2000); await shot('recording');
    check('状态行显示「伴侣录音中 · 已录 N 分钟」', /^伴侣录音中 · 已录 \d+ 分钟/.test(await c.eval(`document.querySelector('[data-m="companion-state"]').textContent`)));
    report.metrics.recording = await cpuPercent(hub.pid, 30, s.rendererPid);
    report.metrics.recording.cpuOverIdle = +(report.metrics.recording.treePct - report.metrics.idle.treePct).toFixed(2);

    // 4. 同时点原来的「开始会议」：伴侣不中断，原录制照常
    let original = { started: false };
    try {
      await click('[data-act="start"]'); await sleep(4000);
      if (await c.eval(`(()=>{const e=document.querySelector('[data-m="record-only-confirm"]');return !!e&&!e.hidden;})()`)) { await click('[data-act="start-without-asr"]'); await sleep(4000); }
      const st = await ipc('meeting-status', {});
      const live = (st.meetings || []).find(m => ['recording', 'paused'].includes(m.state));
      original = { started: !!live, id: live?.id || '' };
      await sleep(15000);
      const after = live ? (await ipc('meeting-status', { id: live.id })).meeting : null;
      original.audioEvents = (after?.events || []).filter(e => e.kind === 'audio').length;
      original.bytes = after?.recording?.bytes || 0;
      await shot('both');
      if (live) { await click('[data-act="stop"]'); await sleep(4000); }
    } catch (e) { original.error = String(e.message || e).slice(0, 200); }
    s = await status();
    check('点「开始会议」后伴侣录音不中断', s.phase === 'recording', { phase: s.phase, message: s.message });
    check('原来的录制照常进行（有录像或音频段）', original.started && (original.bytes > 0 || original.audioEvents > 0), original);

    // 5. 离会 → 自动停录、文件可用（real：真会议不能替用户结束，改为再录 30 秒后关开关收尾；自动停录在假会议模式里验）
    const tLeave = Date.now();
    let tExit = 0;
    if (real) {
      // 真会议可能正好没人说话（12-21 黄区实测：扬声器峰值 0、麦克风峰值 0.004），只录静音证明不了「能录到声音」。
      // 往系统默认输出设备放一段已知会议语音（耳机里放，不进会议），录完比能量包络，证明系统声音这一路真的录进来了。
      const speech = path.join(__dirname, 'fixtures', '20261221-companion-speech.wav');
      const tPlay = Date.now();
      const played = cp.spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', `(New-Object Media.SoundPlayer '${speech.replace(/'/g, "''")}').PlaySync()`],
        { windowsHide: true, timeout: 150000, encoding: 'utf8' });
      report.metrics.played = { code: played.status, sec: Math.round((Date.now() - tPlay) / 1000), err: String(played.stderr || '').trim().slice(0, 200) };
      await sleep(10000);
      tExit = Date.now(); // 真会议模式的「录音该结束的时刻」= 点关开关
      await click('[data-m="companion"]'); await sleep(1500);
      s = await until(async () => { const x = await status(); return { ...x, done: x.phase === 'off' }; }, '关开关停录', 40000);
      check('关开关后停录、录音窗口已销毁', await recorderPages() === 0);
    } else {
      const code = await Promise.race([fakeExit, sleep(180000).then(() => 'timeout')]);
      // 停录耗时从假会议真正离会（进程退出、释放麦克风，在 exit 回调里记）算起；12-22 前从结束原录制算起，把等假会议放完的几十秒也算进去了（388a 报 44 秒）。
      tExit = fakeExitAt || Date.now();
      report.metrics.fake = { code, log: fakeLog.trim().split(/\r?\n/).slice(-5) };
      // 假会议自己没按剧本走完（超时、续不上缓冲、放不出声）：是测试环境的问题，单独报，后面的录音判据不可信。
      check('假会议按剧本走完（退出码 0）', code === 0, report.metrics.fake);
      s = await until(async () => { const x = await status(); return { ...x, done: x.phase === 'idle' }; }, '离会自动停录', 40000);
      report.metrics.stopLagSec = Math.round((Date.now() - tExit) / 100) / 10;
      check('离会后自动停录（≤20 秒）', report.metrics.stopLagSec <= 20, { stopLag: report.metrics.stopLagSec });
      check('离会后录音窗口已销毁', await recorderPages() === 0);
    }
    const list = await ipc('meeting-companion:list', { limit: 5 });
    const item = list.items?.[0];
    const info = item ? JSON.parse(fs.readFileSync(path.join(item.dir, 'info.json'), 'utf8')) : null;
    // 应录时长：伴侣真正开录（产品记的 recordStartedAt）到离会（假会议退出 / 真会议点关开关）。
    const expectSec = info && tExit ? (tExit - (info.recordStartedAt || tJoin)) / 1000 : ((tExit || tLeave) - tJoin) / 1000 - startLag;
    report.metrics.file = { name: item?.name, bytes: item?.bytes, durationSec: info ? Math.round(info.durationMs / 1000) : null, state: info?.state, indexed: info?.indexed, indexError: info?.indexError || '', expectSec: Math.round(expectSec) };
    // 整场都录下来（中途没被当成离会切断）：12-22 388a 假会议只占麦 8 秒，伴侣录了 7 秒就停，应录约 110 秒。
    // 停录时刻不能早于假会议离会（同一台机器同一时钟，留 1 秒余量），停录原因为空（正常离会）、没有缺段。
    if (!real) {
      const stoppedEarlySec = info && fakeExitAt ? +((fakeExitAt - info.endedAt) / 1000).toFixed(1) : null;
      report.metrics.file.stoppedEarlySec = stoppedEarlySec;
      check('整场会议都录下来了（离会前没停录、原因为正常离会、无缺段）', !!info && stoppedEarlySec != null && stoppedEarlySec <= 1 && !info.reason && !info.incomplete && info.durationMs / 1000 >= expectSec - 2,
        { durationSec: report.metrics.file.durationSec, expectSec: report.metrics.file.expectSec, stoppedEarlySec, reason: info?.reason || '', incomplete: !!info?.incomplete });
    }
    check('按会议存成一个文件夹，info 记成已完成并补好时长索引', !!item && info.state === 'done' && info.indexed === true && /云会议$/.test(item.name), report.metrics.file);
    // 解码录音 + 参考录音，各取 10 毫秒能量包络，找最佳对齐的相关系数（只回数字，不回声音）。
    const decoded = item ? await c.eval(`(async()=>{const fs=require('fs');const dec=async f=>{const b=fs.readFileSync(f);const ctx=new AudioContext({sampleRate:16000});const a=await ctx.decodeAudioData(b.buffer.slice(b.byteOffset,b.byteOffset+b.length));ctx.close();return a;};
      const a=await dec(${j(item.file)}),r=await dec(${j(path.join(__dirname, 'fixtures', '20261221-companion-speech.wav'))});
      const env=x=>{const d=x.getChannelData(0),o=new Float32Array(Math.floor(d.length/160));for(let i=0;i<o.length;i++){let s=0;for(let k=0;k<160;k++){const v=d[i*160+k];s+=v*v;}o[i]=Math.log10(1e-8+s/160);}return o;};
      const ea=env(a),er=env(r);let best=-1,lag=0;const mean=x=>x.reduce((p,v)=>p+v,0)/x.length;
      for(let L=0;L+er.length<=ea.length;L+=5){const seg=ea.subarray(L,L+er.length),ma=mean(seg),mr=mean(er);let sab=0,saa=0,sbb=0;for(let i=0;i<er.length;i++){const x=seg[i]-ma,y=er[i]-mr;sab+=x*y;saa+=x*x;sbb+=y*y;}const c=sab/Math.sqrt(saa*sbb+1e-12);if(c>best){best=c;lag=L;}}
      const d=a.getChannelData(0);let s=0,n=0,loud=0;for(let i=0;i<d.length;i+=160){s+=d[i]*d[i];n++;if(Math.abs(d[i])>0.02)loud++;}
      return {seconds:a.duration,channels:a.numberOfChannels,rms:Math.sqrt(s/n),loudShare:loud/n,envCorr:+best.toFixed(3),lagSec:lag/100};})()`).catch(e => ({ error: e.message })) : null;
    report.metrics.decoded = decoded;
    check('录音文件能解码，时长与记录一致（差 ≤3 秒）', !!decoded && !decoded.error && Math.abs(decoded.seconds - info.durationMs / 1000) <= 3, decoded);
    check('录到了声音（不是静音）', !!decoded && decoded.rms > 0.005 && decoded.loudShare > 0.05, decoded);
    check(real ? '录到的就是往耳机里放的那段会议语音（能量包络相关 ≥0.6）' : '录到的就是放出去的会议声音（能量包络相关 ≥0.6）', !!decoded && decoded.envCorr >= 0.6, { envCorr: decoded?.envCorr, lagSec: decoded?.lagSec });
    const mbPerHour = item && info.durationMs ? +(item.bytes / (info.durationMs / 1000) * 3600 / 1024 / 1024).toFixed(2) : null;
    report.metrics.mbPerHour = mbPerHour;
    check('体积：每小时 ≤30 MB', mbPerHour != null && mbPerHour <= 30, { mbPerHour });
    await c.eval(`(()=>{const d=document.querySelector('[data-m="more"]');d.open=true;d.dispatchEvent(new Event('toggle'));return true;})()`); await sleep(1500);
    check('「更多」里列出这场伴侣录音和占用', /共 1 场 · 占用/.test(await c.eval(`document.querySelector('[data-m="companion-total"]').textContent`)) && await c.eval(`document.querySelectorAll('[data-companion-name]').length`) === 1);
    await shot('list');

    // 6. 关开关：零录音窗口、状态清空（real 模式上面已经关过）
    await c.eval(`(()=>{const d=document.querySelector('[data-m="more"]');d.open=false;return true;})()`);
    if (!real) { await click('[data-m="companion"]'); await sleep(1500); }
    s = await status();
    check('关掉开关后不检测、没有录音窗口', s.enabled === false && s.phase === 'off' && await recorderPages() === 0, { phase: s.phase });
    report.metrics.off = await cpuPercent(hub.pid, 20);
  } catch (e) {
    check('跑完全程', false, { error: String(e.stack || e.message || e).slice(0, 400) });
    try { report.bodyTail = String(await c.eval('document.body.innerText')).replace(/\s+/g, ' ').slice(-600); } catch { /* 拿不到就算了 */ }
  } finally {
    try { if (fake && fake.exitCode == null) fake.kill(); } catch { /* 已退出 */ }
    try { if (hub) await gracefulQuit(hub); } catch (e) { report.quitError = String(e.message || e).slice(0, 200); }
    // 录到的声音（伴侣录音和原录制都含测试机麦克风）不留在测试机上：删掉整个隔离数据目录，只留 out/ 里的报告和截图。
    for (const d of [dataDir, path.join(root, 'fake')]) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch (e) { report.cleanupError = String(e.message || e).slice(0, 200); } }
    report.recordingsRemoved = !fs.existsSync(dataDir);
    check('测试录音已从测试机删除', report.recordingsRemoved, report.cleanupError ? { error: report.cleanupError } : undefined);
  }
  report.passed = report.checks.length > 0 && report.checks.every(x => x.ok);
  report.endedAt = new Date().toISOString(); save();
  console.log(j({ passed: report.passed, version: report.hubVersion, failed: report.checks.filter(x => !x.ok).map(x => x.name), metrics: report.metrics }).slice(0, 4000));
  process.exitCode = report.passed ? 0 : 1;
})();
