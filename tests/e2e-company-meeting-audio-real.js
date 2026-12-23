'use strict';
// CodeAgent 用绿区电脑上原本登录着的账号目录（--codeagent-config <用户目录>\.cac 加 --on-test-machine 显式给出，不复制；tests/helpers/codeagent-login-dir.js）。
require('./helpers/no-real-credentials').skipNeedsCompanyAssistant(module, "会中转写走助理的会议接口（company-assistant:meeting-start / meeting-capture）");
const codeAgentLogin = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
// 真机压测 F08 会中能力（2026-11-29）：隔离 Hub（隐藏窗口、全新数据目录）+ 公司内源一键装的本地转写组件 + 真实公司 CodeAgent。
// 不进真实会议、不录屏录音：会议用 meeting-start 建好后，把本机 Windows 语音合成的两段中文评审口播（wav）和两张合成的 PPT 页（jpeg）
// 按会议时间轴经 meeting-capture 送进去——和录制器送来的数据同一个入口，替换的只是「录屏录音」这一环。
// 核对：要点随会议长出（两段音频各出一版要点）、关键页截图进会议记录、会中提问卡出答案（2 题）。
//   <Hub 程序> 以 ELECTRON_RUN_AS_NODE=1 运行：node tests/e2e-company-meeting-audio-real.js --exe <AI Hub Community.exe> --codeagent-config <用户目录>\.cac --on-test-machine [--released] [--out <证据目录>]
//   只在公司绿区跑，用那台电脑上已登录的 CodeAgent 账号原目录（不复制、不改设置文件，收尾只删本次新建的会话记录）。
const fs = require('fs'), path = require('path'), os = require('os'), net = require('net');
const { execFileSync } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const exe = arg('--exe');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-rooms-real-'));
const out = arg('--out') || path.join(root, 'out'), dataDir = path.join(root, 'data');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const report = { startedAt: new Date().toISOString(), root, checks: [], metrics: {}, screenshots: [], timeline: [], released: argv.includes('--released') };
const t0 = Date.now();
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch {} };
const log = (msg, extra) => { const line = { s: Math.round((Date.now() - t0) / 1000), msg, ...(extra ? { extra } : {}) }; report.timeline.push(line); console.log(j(line)); save(); };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); log((ok ? '通过 ' : '失败 ') + name, detail); return !!ok; };
let hub, c;
const until = async (expr, label, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c.eval(expr).catch(() => false)) return true; await sleep(500); } throw Error('超时：' + label); };
const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 }); const file = path.join(out, name + '.jpg'); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); report.screenshots.push(file); };
const click = async selector => {
  const point = await c.eval(`(() => {const e=document.querySelector(${j(selector)});if(!e)throw Error('找不到 '+${j(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
};
const ipc = (action, data) => c.eval(`require('electron').ipcRenderer.invoke(${j('company-assistant:' + action)}, ${j(data || {})})`);
const visibleText = () => c.eval(`(() => { const p = [...document.querySelectorAll('main, section, .page, [class*="page"]')].find(e => e.offsetParent && e.innerText.length > 40); return (p || document.body).innerText.slice(0, 1500); })()`).catch(() => '');

const SAID = [
  '今天评审三件事。第一，上行测量增益已经验证，小区吞吐提升百分之十八。第二，边缘用户体验提升百分之三十二。第三，下周三前完成外场测试报告。',
  '接下来讨论风险。外场测试用的天线还没到货，可能推迟一周。张工负责跟进供应商，周五前给结论。如果周五还没到，就先用旧天线做对比测试。',
];
const QUESTIONS = [['外场测试报告要在什么时候前完成？', /周三/], ['小区吞吐提升了多少？', /18|十八/], ['天线没到货的应对办法是什么？', /旧天线/]];
function tts(text, wav) {
  const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ` +
    `$v = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -like 'zh-*' } | Select-Object -First 1; if ($v) { $s.SelectVoice($v.VoiceInfo.Name) }; ` +
    `$s.SetOutputToWaveFile('${wav.replace(/'/g, "''")}', (New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo 16000, ([System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen), ([System.Speech.AudioFormat.AudioChannel]::Mono))); ` +
    `$s.Speak('${text}'); $s.Dispose()`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true, timeout: 60000 });
  const b = fs.readFileSync(wav); return { b64: b.toString('base64'), ms: Math.round((b.length - 44) / 32) };
}
const status = async id => { const s = await ipc('meeting-status', { id }).catch(e => ({ error: String(e) })); return s.meeting || s; };
const pick = m => ({ state: m.state, revision: m.revision, cursor: m.cursor, transcripts: (m.events || []).filter(e => e.kind === 'transcript').length, slides: (m.events || []).filter(e => e.kind === 'slide').length,
  summary: typeof m.summary === 'string' ? m.summary.slice(0, 600) : j(m.summary || null).slice(0, 600), stage: m.stage || m.understanding || null, error: m.error || '',
  answers: (m.answers || []).map(a => ({ q: a.q, state: a.state, answer: String(a.answer || '').slice(0, 300), error: a.error || '' })) });

async function main() {
  if (!report.released && fs.existsSync(path.join(path.dirname(exe), 'resources', 'app.asar'))) throw new Error('隔离副本的 resources 下又出现了 app.asar，实际会跑原包；要测已发布原包请加 --released');
  fs.mkdirSync(out, { recursive: true }); fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: true, forum: false }));
  const welinkStub = path.join(root, 'welink-disabled.js');
  fs.writeFileSync(welinkStub, 'process.stdout.write(JSON.stringify({ authenticated: false, loggedIn: false }));');
  // CodeAgent 直接用已登录的原目录（不复制；同级 .cac.json 本来就在旁边）
  const cac = codeAgentLogin.dir;
  hub = await launchIsolatedHub({ dataDir, port: await freePort(), windowMode: 'hidden', label: 'meeting audio real', executablePath: exe,
    entryPath: path.resolve(__dirname, '..'), cwd: path.dirname(exe), extraEnv: {
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_WELINK_CLI: welinkStub, CLAUDE_HUB_HOME_DIR: path.join(root, 'home'),
      ...codeAgentLogin.hubEnv(dataDir),
      AI_HUB_QUIET_UPDATE: '0', AI_HUB_UPDATE_STARTUP_DELAY_MS: String(24 * 3600 * 1000), DEEPSEEK_API_KEY: '' } });
  await require('./helpers/isolation-guard').guardIsolatedHub(hub, root);
  for (let i = 0; !c; i++) { try { c = await connectFirstPage(hub, target => /index\.html/.test(target.url), { waitMainMs: 15000 }); } catch (error) { if (i >= 8) throw error; await sleep(3000); } }
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await until('!!document.getElementById("btn-company-meeting")', '会议入口', 120000);
  report.hubVersion = await c.eval(`require('../package.json').version`).catch(() => null);
  log('hubVersion', report.hubVersion);
  await click('#btn-company-meeting'); await sleep(4000);

  // 1) 全新用户一键装本地转写组件（内源）
  let t = Date.now(); await ipc('meeting-asr-install').catch(e => log('装组件出错', String(e)));
  let asr = {};
  for (const end = Date.now() + 15 * 60000; Date.now() < end;) { const s = await ipc('meeting-status', {}).catch(() => ({})); asr = s.asr || asr; if (asr.ready || asr.error) break; await sleep(3000); }
  report.metrics.asrInstall = { seconds: Math.round((Date.now() - t) / 1000), ready: !!asr.ready, error: asr.error || '' };
  if (!check('转写组件装好', asr.ready, report.metrics.asrInstall)) return;

  // --with-map（负责人 #491）：先在同一个 Hub 里让库地图在后台分类（真实用户可能一边开会一边让它跑），确认在「读页并分类」后再开会
  if (argv.includes('--with-map')) {
    const r = await ipc('ppt-map-start', {}).catch(e => ({ error: String(e) }));
    let ms = {};
    for (const end = Date.now() + 180000; Date.now() < end;) { ms = await ipc('ppt-map-state', {}).catch(() => ({})); if (/读页并分类/.test(ms.job?.phase || '') || ms.job?.state === 'done') break; await sleep(3000); }
    report.metrics.mapAtStart = { start: r.error || 'ok', state: ms.job?.state, phase: ms.job?.phase, ruleOnly: ms.job?.ruleOnly };
    log('库地图后台分类', report.metrics.mapAtStart);
  }
  // 2) 建会议（等同用户在会议页点开始，只是不选画面来源、不起录制器）
  const wavs = SAID.map((s, i) => tts(s, path.join(root, `said-${i + 1}.wav`)));
  report.metrics.wavMs = wavs.map(w => w.ms);
  const st = await ipc('meeting-start', { title: '上行测量评审（本机测试音频）', sourceName: '本机测试音频', audio: ['system'] });
  const id = st.meeting?.id; if (!id) throw Error('会议没建起来：' + j(st).slice(0, 200));
  log('会议已建', id);
  // 回到会议页看这场会（宣传片镜头是会议页上的要点与提问卡，界面文字逐条对照）
  await click('#btn-company-meeting').catch(e => log('点会议入口出错', String(e))); await sleep(4000);
  // 会议是驱动经 IPC 建的，页面不会自己切过去（真实用户在页面点开始，页面本来就在这场）：在「历史会议」下拉里选中它，等同用户点开这场
  let picked = false;
  for (let i = 0; i < 10 && !picked; i++) {
    picked = await c.eval(`(() => { const s = document.querySelector('[data-m="history"]'); if (!s || ![...s.options].some(o => o.value === ${j(id)})) return false; s.value = ${j(id)}; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`).catch(() => false);
    if (!picked) await sleep(1000);
  }
  log('会议页选中这场', picked); await sleep(2000); await shot('f08-live-0').catch(() => {});
  // 只取会议页自己的文字（整页 innerText 前 3000 字会被侧栏和首页占满，看不到会议内容）
  const ui = async label => { const text = await c.eval(`(document.querySelector('section.company-meeting') || document.body).innerText.slice(0, 6000)`).catch(() => ''); (report.metrics.ui ||= []).push({ label, text }); return text; };

  // 关键页：页面里用 canvas 画两张 PPT 页，转 jpeg 经 meeting-capture 送进去（截图只留在本机证据目录）
  const slide = (title, line) => c.eval(`(() => { const cv = document.createElement('canvas'); cv.width = 1280; cv.height = 720; const g = cv.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 1280, 720);
    g.fillStyle = '#c00'; g.fillRect(0, 0, 1280, 12); g.fillStyle = '#222'; g.font = 'bold 56px Microsoft YaHei'; g.fillText(${j(title)}, 80, 140); g.font = '36px Microsoft YaHei'; g.fillText(${j(line)}, 80, 260); return cv.toDataURL('image/jpeg', 0.8).split(',')[1]; })()`);
  let at = 1000; const versions = [];
  for (let i = 0; i < 2; i++) {
    const img = await slide(i ? '风险与计划' : '上行测量增益评审', i ? '天线未到货，可能推迟一周；周五前给结论' : '小区吞吐 +18%，边缘用户 +32%');
    const r1 = await ipc('meeting-capture', { id, kind: 'slide', at, data: img }).catch(e => ({ error: String(e) }));
    const r2 = await ipc('meeting-capture', { id, kind: 'audio', track: 'system', at, end: at + wavs[i].ms, data: wavs[i].b64 }).catch(e => ({ error: String(e) }));
    log(`第 ${i + 1} 段送入`, { slide: r1, audio: r2 }); at += wavs[i].ms + 1000;
    await ipc('meeting-capture', { id, kind: 'heartbeat', at }).catch(() => {});
    // 等转写，再请它更新要点（等同点「现在整理」）；第 1 段也可能被首版要点（最多 60 秒）自己带出来
    t = Date.now(); let m = {};
    for (const end = Date.now() + 120000; Date.now() < end;) { m = await status(id); if ((m.events || []).filter(e => e.kind === 'transcript').length && !(m.events || []).some(e => e.kind === 'audio' && e.asr === 'pending')) break; await sleep(2000); }
    log(`第 ${i + 1} 段转写`, { ms: Date.now() - t, text: (m.events || []).filter(e => e.kind === 'transcript').map(e => e.text).join('').slice(-200) });
    const before = m.revision || 0;
    await ipc('meeting-control', { id, op: 'understand' }).catch(e => log('understand 出错', String(e)));
    t = Date.now();
    let lastStage = '';
    for (const end = Date.now() + 12 * 60000; Date.now() < end;) {
      const full = await ipc('meeting-status', { id }).catch(() => ({})); m = full.meeting || m;
      const st = full.understandingStage || {}, key = `${st.stage}|${m.job?.state || ''}|${m.agent?.state || ''}|${full.recommendedEngine || ''}|${(full.engines || []).length}`;
      if (key !== lastStage) { lastStage = key; (report.metrics.stages ||= []).push({ seg: i + 1, s: Math.round((Date.now() - t) / 1000), stage: st.stage, text: String(st.text || '').slice(0, 160), job: m.job?.state || '', agent: m.agent?.state || '', engine: m.engineLabel || '', engines: (full.engines || []).map(e => e.id).slice(0, 6), recommended: full.recommendedEngine || '', current: full.engineCurrent || '', src: full.engineSource || '', note: full.engineNote || '', mapPhase: argv.includes('--with-map') ? ((await ipc('ppt-map-state', {}).catch(() => ({}))).job?.phase || '') : '' }); log('要点阶段', report.metrics.stages.at(-1)); }
      if ((m.revision || 0) > before && m.cursor >= (m.events || []).length - 1) break; if (m.error) break; await sleep(3000);
    }
    const p = pick(m); versions.push({ seg: i + 1, sec: Math.round((Date.now() - t) / 1000), ...p }); log(`第 ${i + 1} 版要点`, versions[versions.length - 1]);
    await sleep(3000); await shot(`f08-live-${i + 1}`).catch(() => {}); await ui('要点第 ' + (i + 1) + ' 版');
    report.metrics.versions = versions;
  }
  const grew = versions.filter((v, i) => v.revision > (i ? versions[i - 1].revision : 0) && v.summary && v.summary !== 'null').length;
  check(`F08 要点随会议长出（2 段音频里 ${grew} 段各出了一版新要点）`, grew === 2, versions.map(v => ({ seg: v.seg, sec: v.sec, revision: v.revision })));
  const all = versions.map(v => v.summary).join('\n');
  report.metrics.summaryHits = { 吞吐18: /18|十八/.test(all), 边缘32: /32|三十二/.test(all), 周三报告: /周三/.test(all), 天线风险: /天线/.test(all), 张工: /张工/.test(all) };
  check('F08 要点内容对得上口播（吞吐 18%、边缘 32%、下周三报告、天线风险）', Object.values(report.metrics.summaryHits).filter(Boolean).length >= 4, report.metrics.summaryHits);
  const last = await status(id);
  check('F08 关键页截图进了会议记录（2 张）', pick(last).slides === 2, { slides: pick(last).slides });

  // 3) 会中提问卡（2 题）
  for (const [q] of QUESTIONS) await ipc('meeting-control', { id, op: 'ask', value: { q } }).catch(e => log('提问出错', String(e)));
  await sleep(2500); await shot('f08-questions-queued').catch(() => {});
  const queued = await ui('三题刚提完'); report.metrics.queueText = (queued.match(/[^\n]*(排|前面|第\s*\d+\s*[个位题]|等待|排队)[^\n]*/g) || []).slice(0, 10); log('提问排队文字', report.metrics.queueText);
  t = Date.now(); let m = {};
  for (const end = Date.now() + 10 * 60000; Date.now() < end;) { m = await status(id); const a = m.answers || []; if (a.length >= QUESTIONS.length && a.every(x => ['done', 'error'].includes(x.state))) break; await sleep(4000); }
  const ans = pick(m).answers; report.metrics.answers = { sec: Math.round((Date.now() - t) / 1000), ans };
  await shot('f08-questions').catch(() => {});
  const okQ = QUESTIONS.filter(([q, re]) => ans.some(a => a.q === q && a.state === 'done' && re.test(a.answer))).length;
  check(`F08 会中提问卡出答案且答对（${QUESTIONS.length} 题里 ${okQ} 题）`, okQ === QUESTIONS.length, report.metrics.answers);
  await sleep(2000); report.metrics.pageText = await ui('答完'); check('F08 会议页上看得到要点和提问卡答案', /外场测试/.test(report.metrics.pageText) && /周三/.test(report.metrics.pageText), report.metrics.pageText.slice(0, 600));
  // 回执排查（#570）：会议里记下的缺回执证据、重发次数；整场会议目录（prompt input-*.txt、理解结果）复制到证据目录，临时目录清掉后还在
  const fin = await status(id);
  report.metrics.receipt = { missing: fin.receiptMissing || 0, resent: fin.receiptResent || 0, diag: fin.job?.receiptDiag || null, engine: fin.engineLabel || '' };
  log('回执', report.metrics.receipt);
  try { const src = path.join(dataDir, 'company-assistant', 'workspace', 'meetings', id); if (fs.existsSync(src)) fs.cpSync(src, path.join(out, 'meeting-dir'), { recursive: true, filter: f => !/\.(wav|jpg|mp4|webm)$/i.test(f) }); } catch (e) { log('复制会议目录出错', String(e)); }
  await ipc('meeting-control', { id, op: 'stop' }).catch(() => {});
  await sleep(3000);
}

// 任一次没确认退出（抛错或进程还在）都记下：收尾时原登录目录只核对不删（quitOk:false），并判失败（12-22 复审）。
let quitFailed = false;
async function closeHub(why) {
  if (!hub) return true;
  try { await gracefulQuit(hub); if (hub.isAlive && hub.isAlive()) throw Error('退出后进程还在'); hub = null; return true; }
  catch (e) {
    quitFailed = true;
    (report.quitErrors ||= []).push({ why, error: String(e && e.message || e).slice(0, 300) });
    try { if (hub.child && hub.child.pid === hub.pid && hub.child.exitCode == null) hub.child.kill(); } catch (k) { report.quitErrors.push({ why: why + ' kill', error: String(k) }); }
    await sleep(3000);
    if (hub.isAlive && !hub.isAlive()) { hub = null; return false; }
    report.hubLeft = { pid: hub.pid };
    return false;
  }
}

main().catch(e => { report.error = String(e && e.stack || e); log('出错', report.error); })
  .finally(async () => {
    const closed = await closeHub('收尾');
    // Hub 退出后：只删本次会话在原登录目录里的记录，核对设置文件没被改
    try {
      const done = codeAgentLogin.finish({ dataDir, quitOk: closed && !quitFailed });
      report.codeAgentRecordsRemoved = done.removed.length; report.codeAgentSettingsUnchanged = done.settingsUnchanged;
      if (!done.settingsUnchanged) check('原登录目录的设置文件未被改动', false, done.changed);
    } catch (e) { check('原登录目录收尾', false, String(e && e.message || e).slice(0, 200)); }
    report.finishedAt = new Date().toISOString();
    report.passed = require('./helpers/e2e-verdict').e2ePassed(report, closed && !quitFailed);
    save();
    console.log('REPORT ' + path.join(out, 'report.json'));
    process.exit(report.passed ? 0 : 1);
  });
