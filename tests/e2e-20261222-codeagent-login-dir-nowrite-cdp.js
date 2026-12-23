'use strict';
// 绿区「直接指向已登录原目录」的前提核对（隔离 Hub、隐藏窗口、不起任何 CLI、不联网、不借号）：
//   用两个临时空目录扮演「用户目录」，其下 .cac 扮演已登录的原目录（只有假凭据和一份 settings.json）。
//   A 组：绿区做法——不传 AI_HUB_CODEAGENT_CONFIG_DIR，隔离 Hub 按用户目录默认解析到 <用户目录>\.cac
//         → 启动后目录清单与 settings.json 哈希都不变，且 Hub 认到的 CodeAgent 配置目录就是它。
//   C 组：真机脚本实际走的路——用户目录在测试根以外，经共用入口 codeagent-login-dir.js 登记，启动器保留它 → 要求同 A 组，且别家目录都在测试根里。
//   B 组（对照）：老写法，用环境变量 AI_HUB_CODEAGENT_CONFIG_DIR 交给隔离 Hub → 启动时会往目录里写钩子脚本、改 settings.json。
// USERPROFILE、HOME、CODEX_HOME 都指到测试目录里的空目录（公告 isolated-home-gap-hubh）；不建任何会话。
// 用法：node tests/e2e-20261222-codeagent-login-dir-nowrite-cdp.js [输出目录]
const fs = require('node:fs'), os = require('node:os'), net = require('node:net'), path = require('node:path'), crypto = require('node:crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { manifest, diffManifest } = require('./helpers/codeagent-real-login');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const hash = file => { try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return null; } };
const outDir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'output', 'codeagent-login-dir-nowrite-' + Date.now()));

async function runGroup(root, label, useEnv, { viaEntry = false } = {}) {
  const home = path.join(root, label + '-home'), data = viaEntry ? path.join(root, label + '-run', 'data') : path.join(root, label + '-data');
  const dir = path.join(home, '.cac');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), j({ fake: true }));
  fs.writeFileSync(path.join(dir, 'settings.json'), j({ model: 'fake-model' }));
  fs.writeFileSync(path.join(path.dirname(dir), '.cac.json'), '{}');
  for (const d of [home, data, path.join(home, '.codex'), path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  const before = manifest(dir), settingsBefore = hash(path.join(dir, 'settings.json'));
  const dirEnv = { AI_HUB_CODEAGENT_CONFIG_DIR: useEnv ? dir : '', CODEAGENT3_CONFIG_DIR: '' };
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const login = viaEntry ? require('./helpers/codeagent-login-dir').codeAgentLoginDir(null, { argv: ['node', 'x', '--codeagent-config', dir, '--on-test-machine'], env: { USERPROFILE: home } }) : null;
  const homeEnv = login ? login.hubEnv(data) : { ...dirEnv, USERPROFILE: home, HOME: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
  let hub = null, c = null;
  const result = { label, useEnv };
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'login-dir-' + label, extraEnv: {
      ...homeEnv, CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js'), APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      CLAUDE_HUB_E2E_FAKE_HOME: '1', [pathKey]: [path.dirname(process.execPath), system].join(';'),
      AI_HUB_CODEAGENT_COMMAND: path.join(root, 'no-codeagent.cmd'), ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '',
      CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0' } });
    c = await connectFirstPage(hub);
    for (const end = Date.now() + 60000; Date.now() < end;) { try { if (await c.eval('typeof sessions !== "undefined"')) break; } catch { /* loading */ } await sleep(300); }
    await sleep(12000); // 启动段的钩子部署、技能同步放在下一轮事件循环，留足时间
    result.resolvedConfigDir = await c.eval(`require('../core/codeagent-config').resolveCodeAgentConfigDir(process.env).configDir`).catch(e => 'ERR ' + e.message);
    result.accountDirs = await c.eval(`['CLAUDE_CONFIG_DIR','CODEX_HOME','GEMINI_CLI_HOME','KIMI_CODE_HOME','CLAUDE_HUB_HOME_DIR'].map(k=>process.env[k]||'')`).catch(e => ['ERR ' + e.message]);
  } finally {
    if (c) try { c.close(); } catch { /* 已断 */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
  const d = diffManifest(before, manifest(dir), []);
  result.listDiff = [...d.added.map(x => '新增 ' + x), ...d.changed.map(x => '改动 ' + x), ...d.removed.map(x => '缺少 ' + x)];
  result.settingsChanged = hash(path.join(dir, 'settings.json')) !== settingsBefore;
  result.dir = dir; result.runRoot = path.dirname(data);
  result.homeExtra = fs.readdirSync(home).filter(n => !['.cac', '.cac.json', '.codex', 'AppData'].includes(n)); // 用户目录里多出来的东西
  return result;
}

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-login-dir-nowrite-'));
  const report = { checks: [] };
  const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + ' ' + j(detail).slice(0, 500)); };
  try {
    const a = await runGroup(root, 'a', false);
    check('A 组（不传目录变量，按用户目录默认解析）：原目录清单与 settings.json 都没变', a.listDiff.length === 0 && !a.settingsChanged, { listDiff: a.listDiff.slice(0, 20), settingsChanged: a.settingsChanged });
    check('A 组：Hub 认到的 CodeAgent 配置目录就是指定的原目录', path.resolve(String(a.resolvedConfigDir)).toLowerCase() === a.dir.toLowerCase(), { resolved: a.resolvedConfigDir, want: a.dir });
    const e = await runGroup(root, 'c', false, { viaEntry: true });
    check('C 组（经共用入口）：原目录清单与 settings.json 都没变', e.listDiff.length === 0 && !e.settingsChanged, { listDiff: e.listDiff.slice(0, 20), settingsChanged: e.settingsChanged });
    check('C 组：Hub 认到的就是原目录', path.resolve(String(e.resolvedConfigDir)).toLowerCase() === e.dir.toLowerCase(), { resolved: e.resolvedConfigDir, want: e.dir });
    check('C 组：Claude、Codex、Gemini、Kimi 的目录都在测试根里', e.accountDirs.length === 5 && e.accountDirs.every(d => d.toLowerCase().startsWith(e.runRoot.toLowerCase() + path.sep)), e.accountDirs);
    console.log('C 组用户目录里多出来的：' + j(e.homeExtra));
    const b = await runGroup(root, 'b', true);
    check('B 组对照（老写法，环境变量）：启动时确实往目录里写了东西', b.listDiff.length > 0 || b.settingsChanged, { listDiff: b.listDiff.slice(0, 20), settingsChanged: b.settingsChanged });
  } catch (error) { check('跑完全程', false, { error: String(error.stack || error).slice(0, 600) }); }
  finally {
    fs.writeFileSync(path.join(outDir, 'report.json'), j(report, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 占用时留给系统清理 */ }
    const failed = report.checks.filter(x => !x.ok).length;
    console.log(failed ? 'FAILURES ' + failed : 'ALL PASS');
    process.exit(failed ? 1 : 0);
  }
})();
