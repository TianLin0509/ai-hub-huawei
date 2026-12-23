'use strict';
// 绿区最小空跑（2026-12-22）：恢复带登录的绿区真机前先跑这一单。起隔离 Hub、不建会话、不发消息、正常退出，然后只查两样：
//   ① 本单临时目录里没有 company-assistant\welink-home\.welink-cli\credentials.json（有就按字面路径删这一份、记路径和时间，不打开内容）；
//   ② 原登录目录 ~/.cac 的 settings.json、settings.local.json 内容哈希没变，scripts\、hooks\ 下的文件修改时间没变。
// 走共用入口 tests/helpers/codeagent-login-dir.js（--codeagent-config 必须是用户目录下已登录的 .cac，且要 --on-test-machine），
// WeLink 用替身、企业助理关、助理定时器关。只读核对，不往原目录写任何东西。没过退出码 1。
//   node tests/e2e-green-dryrun-real.js --exe <AI Hub Community.exe> --entry <app dir> --port 19700 --root-file <f> --codeagent-config=<用户目录>\.cac --on-test-machine
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const entry = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); if (i >= 0) return argv[i + 1]; const eq = argv.find(a => a.startsWith(name + '=')); return eq ? eq.slice(name.length + 1) : dflt; };
const exe = arg('--exe'), port = Number(arg('--port', '19700'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubsess-dryrun-'));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
const out = path.join(root, 'out'), dataDir = path.join(root, 'data'), work = path.join(root, 'work');
for (const d of [out, dataDir, work, path.join(root, 'empty-scan')]) fs.mkdirSync(d, { recursive: true });
const cac = entry ? entry.dir : '';
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const report = { case: 'green-dryrun', startedAt: new Date().toISOString(), checks: [], screenshots: [], pids: [], passed: false };
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch {} };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); save(); return !!ok; };
const sha = f => { try { return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); } catch { return null; } };
// scripts\、hooks\ 下每个文件的修改时间（不读内容）
function mtimes(dir) {
  const res = {};
  for (const sub of ['scripts', 'hooks']) {
    const walk = (d, rel) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const p = path.join(d, e.name), r = rel + '/' + e.name; if (e.isDirectory()) walk(p, r); else { try { res[r] = Math.round(fs.statSync(p).mtimeMs); } catch {} } } };
    walk(path.join(dir, sub), sub);
  }
  return res;
}

(async () => {
  let hub = null, c = null;
  const before = { settings: sha(path.join(cac, 'settings.json')), local: sha(path.join(cac, 'settings.local.json')), times: mtimes(cac) };
  try {
    fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: false, forum: false }));
    hub = await launchIsolatedHub({ dataDir, port, windowMode: 'background', label: 'green-dryrun', executablePath: exe || undefined,
      entryPath: arg('--entry') || path.resolve(__dirname, '..'), cwd: exe ? path.dirname(exe) : undefined, extraEnv: { ...entry.hubEnv(dataDir),
        AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'empty-scan'), AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        AI_HUB_UPDATE_SOURCES: j([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]),
        CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_COMPANY_ASSISTANT: '0',
        CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js') } });
    report.pids.push(hub.pid);
    c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 15000 });
    let ready = false;
    for (let i = 0; i < 120 && !ready; i++) { ready = await c.eval('typeof selectSession === "function"').catch(() => false); if (!ready) await sleep(500); }
    check('隔离 Hub 起来、界面就绪（不建会话、不发消息）', ready);
    await sleep(5000);  // 启动阶段的后台步骤做完再退
  } catch (e) {
    report.error = String(e && e.stack || e).slice(0, 1200);
    check('隔离 Hub 起来、界面就绪（不建会话、不发消息）', false, report.error.split('\n')[0]);
  } finally {
    try { c?.ws?.close(); } catch {}
    let quitOk = false;
    if (hub) { try { await gracefulQuit(hub); quitOk = true; } catch (e) { report.quitError = e.message; } }
    check('隔离 Hub 正常退出', quitOk, report.quitError);
    // ① 本单临时目录里的 WeLink 登录副本
    const welinkCopy = path.join(dataDir, 'company-assistant', 'welink-home', '.welink-cli', 'credentials.json');
    const had = fs.existsSync(welinkCopy);
    if (had) { report.welinkCopy = { path: welinkCopy, at: new Date().toISOString() }; try { fs.unlinkSync(welinkCopy); report.welinkCopy.removed = !fs.existsSync(welinkCopy); } catch (e) { report.welinkCopy.error = e.message; } }
    check('本单临时目录里没有 WeLink 登录副本', !had, report.welinkCopy);
    // ② 原登录目录：两个设置文件哈希、scripts\ hooks\ 修改时间
    const after = { settings: sha(path.join(cac, 'settings.json')), local: sha(path.join(cac, 'settings.local.json')), times: mtimes(cac) };
    check('原登录目录 settings.json、settings.local.json 内容哈希没变', after.settings === before.settings && after.local === before.local,
      { settings: after.settings === before.settings, local: after.local === before.local });
    const keys = new Set([...Object.keys(before.times), ...Object.keys(after.times)]);
    const moved = [...keys].filter(k => before.times[k] !== after.times[k]).map(k => [k, before.times[k] ?? null, after.times[k] ?? null]);
    check('原登录目录 scripts\\、hooks\\ 下的文件修改时间没变', !moved.length, { count: moved.length, files: moved.slice(0, 30) });
    // 共用入口的整份核对（只报告；空跑不建会话，没有可删的记录）
    try { const f = entry.finish({ dataDir, quitOk }); report.entryFinish = { settingsUnchanged: f.settingsUnchanged, fatal: f.fatal.slice(0, 30), noted: f.noted.slice(0, 30) }; } catch (e) { report.entryFinish = { error: e.message }; }
    report.passed = report.checks.every(x => x.ok);
    save();
    console.log(j({ passed: report.passed, checks: report.checks.map(x => (x.ok ? '✔ ' : '✖ ') + x.name + (x.ok ? '' : ' :: ' + j(x.detail ?? '').slice(0, 300))), welinkCopy: report.welinkCopy || null, entryFinish: report.entryFinish }));
    process.exitCode = report.passed ? 0 : 1;
  }
})();
