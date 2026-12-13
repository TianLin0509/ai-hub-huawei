'use strict';
// 助理卡片 / 会议伴侣卡片回落诊断（2026-12-13，会议线 m25）。对每个安装包各起一个隔离 Hub（隐藏窗口、全新数据目录、真 CodeAgent），把主进程控制台全程落盘：
//   A. 电脑助理问一句「只回复 OK」→ 看建出来的助理会话是不是卡片（codeagentRunMode=serve），控制台里有没有回落原因；
//   B. （包里有会议第 1 期时）建一场会、记一条重点、点整理 → 看会议伴侣会话是不是卡片、为什么回落。
// 用法：node tests/diag-assistant-card-pkg.js --pkgs "<包目录1>,<包目录2>" [--out <证据目录>]
// 最后一行 DIAG {...}：每个包的会话运行方式、回落原因行（≤ 3 KB，路径已脱敏）。整份控制台在 <out>/<包名>/hub-console.log。
const fs = require('fs'), path = require('path'), os = require('os'), net = require('net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = (name, d = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : d; };
const pkgs = String(arg('--pkgs', '')).split(',').map(s => s.trim()).filter(Boolean);
const outRoot = arg('--out') || fs.mkdtempSync(path.join(os.tmpdir(), 'diag-card-out-'));
const realHome = (() => { try { return os.userInfo().homedir; } catch { return os.homedir(); } })();
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const scrub = s => String(s).replace(/[A-Za-z]:[\\/][^\s"',;)]*/g, '<p>').replace(/l\d{8}/gi, '<u>').slice(0, 220);
const KEY = /assistant|助理|镜像|mirror|home-|fallback|回落|终端|serve|guard|守卫|deny|selfcheck|card|卡片|acquire|pty|meeting|会议伴侣|error|失败|warn/i;

function exeIn(dir) {
  const pick = fs.readdirSync(dir).filter(n => /\.exe$/i.test(n) && !/uninstall|elevate|crashpad/i.test(n)).find(n => /hub/i.test(n));
  if (!pick) throw Error('包目录里没有 Hub 程序：' + path.basename(dir));
  return path.join(dir, pick);
}

async function one(pkgDir) {
  const name = path.basename(pkgDir), out = path.join(outRoot, name);
  fs.mkdirSync(out, { recursive: true });
  // 数据目录放在用户目录下（同正式版 ~/.ai-hub-community 的布局），不放 %TEMP%：在 AppData 里时助理镜像按设计拒建、会话改走终端（member-card-serve.js），那是测试布局造成的假回落。
  const e2eRoot = path.join(realHome, '.hub-e2e-tmp'); fs.mkdirSync(e2eRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(e2eRoot, 'diag-card-' + name + '-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: true, forum: false }));
  const welinkStub = path.join(root, 'welink-disabled.js');
  fs.writeFileSync(welinkStub, 'process.stdout.write(JSON.stringify({ authenticated: false, loggedIn: false }));');
  const cac = path.join(root, 'cac-home', '.cac'); fs.mkdirSync(cac, { recursive: true });
  try { fs.copyFileSync(path.join(realHome, '.cac.json'), path.join(path.dirname(cac), '.cac.json')); } catch {}
  const real = path.join(realHome, '.cac');
  if (fs.existsSync(real)) for (const n of fs.readdirSync(real)) {
    const src = path.join(real, n);
    try { if (!fs.statSync(src).isFile() || /^history\.jsonl$|\.log$|\.bak|hub-backup|\.(cjs|html)$|^build-asar/i.test(n) || fs.statSync(src).size > 2 * 1024 * 1024) continue; fs.copyFileSync(src, path.join(cac, n)); } catch {}
  }
  const res = { pkg: name, hub: null, assistant: null, meeting: null, hits: [], error: '' };
  const consoleFile = path.join(out, 'hub-console.log'), lines = [];
  let hub, c;
  const ipc = (action, data) => c.eval(`require('electron').ipcRenderer.invoke(${j('company-assistant:' + action)}, ${j(data || {})})`);
  const sessions = async () => {
    const raw = await c.eval(`require('electron').ipcRenderer.invoke('get-sessions')`).catch(() => []);
    return (Array.isArray(raw) ? raw : []).filter(x => /codeagent/.test(String(x.kind || ''))).map(x => ({ id: String(x.id || '').slice(0, 8), purpose: String(x.purpose || ''), fa: String(x.featureAgent || ''),
      mode: String(x.codeagentRunMode || 'pty'), lite: x.codeagentLiteFeature === true, lane: String(x.meetingLane || ''), cwdMeeting: /meetings/i.test(String(x.cwd || '')), status: String(x.status || ''),
      fb: scrub(x.codeagentServeFallbackReason || x.serveFallbackReason || ''), keys: Object.keys(x).filter(k => /serve|fallback|guard|card|lite|host/i.test(k)).slice(0, 10) }));
  };
  try {
    const exe = exeIn(pkgDir);
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), windowMode: 'hidden', label: 'diag card ' + name, executablePath: exe,
      entryPath: path.dirname(exe), cwd: path.dirname(exe), extraEnv: {
        CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_WELINK_CLI: welinkStub, CLAUDE_HUB_HOME_DIR: path.join(root, 'home'),
        AI_HUB_CODEAGENT_CONFIG_DIR: cac, AI_HUB_QUIET_UPDATE: '0', AI_HUB_UPDATE_STARTUP_DELAY_MS: String(24 * 3600 * 1000), DEEPSEEK_API_KEY: '' } });
    const onData = d => { for (const l of d.toString().split(/\r?\n/)) if (l.trim()) { lines.push(l); fs.appendFileSync(consoleFile, l + '\n'); } };
    hub.child?.stdout?.on('data', onData); hub.child?.stderr?.on('data', onData);
    for (let i = 0; !c; i++) { try { c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 15000 }); } catch (e) { if (i >= 8) throw e; await sleep(3000); } }
    for (let i = 0; i < 120; i++) { if (await c.eval('!!document.getElementById("btn-company-meeting")').catch(() => false)) break; await sleep(1000); }
    res.hub = await c.eval(`require('../package.json').version`).catch(() => null);
    const hasP1 = await c.eval(`(document.getElementById('btn-company-meeting')?.click(), new Promise(r => setTimeout(() => r(!!document.querySelector('[data-m="health-dot"]')), 3000)))`).catch(() => false);

    // A. 电脑助理问一句（--meeting-only 时跳过：已发 328 的助理卡片由稳定性线另查）
    if (!argv.includes('--meeting-only')) {
    const before = await sessions();
    const mark = lines.length;
    const asked = await ipc('ask', { text: '只回复 OK 两个字母，不要调用任何工具。' }).catch(e => ({ error: String(e) }));
    let a = null, chat = null;
    const itemId = asked?.item?.id || '';
    for (let t = Date.now(); Date.now() - t < 300000;) {
      const now = await sessions();
      a = now.find(s => !before.some(b => b.id === s.id) && s.purpose === 'company-assistant' && !s.cwdMeeting) || a;
      const st = await ipc('status').catch(() => ({}));
      const list = st.chat || st.chats || st.items || [];
      chat = (Array.isArray(list) ? list : []).find(x => x.id === itemId) || chat;
      if (chat && /done|error|failed|answered/.test(String(chat.state || chat.status || '')) && (a || Date.now() - t > 60000)) break;
      await sleep(5000);
    }
    res.assistant = { asked: asked?.ok === true || !!asked?.item, error: scrub(asked?.error || ''), session: a,
      chat: chat && { state: String(chat.state || chat.status || ''), err: scrub(chat.error || ''), sid: String(chat.sessionId || '').slice(0, 8), a: scrub(String(chat.a || chat.answer || '').slice(0, 60)), via: String(chat.runtime || chat.engine || '') },
      console: lines.slice(mark).filter(l => KEY.test(l)).slice(-12).map(scrub) };

    }
    // B. 会议伴侣（只在包里有会议第 1 期时）
    if (hasP1) {
      const mb = await sessions(), mk = lines.length;
      const st = await ipc('meeting-start', { title: '卡片回落诊断', sourceName: '诊断', audio: [] }).catch(e => ({ error: String(e) }));
      const id = st?.meeting?.id;
      if (id) {
        await ipc('meeting-capture', { id, kind: 'mark', at: 2000, text: '评审上行测量增益，小区吞吐提升 18%' }).catch(() => {});
        await ipc('meeting-control', { id, op: 'understand' }).catch(() => {});
        let m = null;
        for (let t = Date.now(); Date.now() - t < 240000;) {
          const now = await sessions();
          m = now.find(s => !mb.some(b => b.id === s.id) && s.cwdMeeting) || m;
          const ms = (await ipc('meeting-status', { id }).catch(() => ({}))).meeting || {};
          if (m && (ms.revision || 0) > 0) break;
          await sleep(4000);
        }
        res.meeting = { started: true, session: m, console: lines.slice(mk).filter(l => KEY.test(l)).slice(-14).map(scrub) };
        await ipc('meeting-control', { id, op: 'stop' }).catch(() => {});
      } else res.meeting = { started: false, error: scrub(st?.error || j(st).slice(0, 160)) };
    }
    // 数据目录里助理卡片留下的东西：叠加设置、镜像家目录
    const mcs = path.join(dataDir, 'member-card-settings');
    res.files = { cardSettings: fs.existsSync(mcs) ? fs.readdirSync(mcs) : [], mirrorHomes: (() => { try { return fs.readdirSync(path.join(dataDir, 'member-card-homes')).length; } catch { return null; } })(), selfcheck: fs.existsSync(path.join(dataDir, 'selfcheck.json')) };
    res.hits = lines.filter(l => /助理|assistant|镜像|mirror|回落|fallback|改用终端|改走终端|守卫|guard|deny|selfcheck/i.test(l)).slice(-20).map(scrub);
  } catch (e) { res.error = scrub(e && e.stack || e); }
  finally {
    try { if (hub) await gracefulQuit(hub); } catch (e) { res.quitError = scrub(e.message || e); try { hub.child?.kill(); } catch {} }
    try { fs.writeFileSync(path.join(out, 'diag.json'), j(res, null, 1)); } catch {}
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  return res;
}

(async () => {
  const all = [];
  for (const p of pkgs) { all.push(await one(p)); }
  const pickS = s => s && { mode: s.mode, lite: s.lite, lane: s.lane, fa: s.fa, status: s.status, fb: s.fb, keys: s.keys };
  for (const r of all) console.log('DIAG ' + j({ pkg: r.pkg, hub: r.hub, err: r.error ? r.error.slice(0, 160) : '', a: r.assistant && { asked: r.assistant.asked, s: pickS(r.assistant.session), chat: r.assistant.chat, c: (r.assistant.console || []).slice(-5).map(x => x.slice(0, 150)) },
    m: r.meeting && { started: r.meeting.started, s: pickS(r.meeting.session), c: (r.meeting.console || []).slice(-5).map(x => x.slice(0, 150)), e: r.meeting.error || '' }, files: r.files, hits: (r.hits || []).slice(-8).map(x => x.slice(0, 150)) }).slice(0, 2400));
  process.exit(0);
})();
