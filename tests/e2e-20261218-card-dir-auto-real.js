'use strict';
// CodeAgent 用绿区电脑上原本登录着的账号目录（--codeagent-config <用户目录>\.cac 加 --on-test-machine 显式给出，不复制；tests/helpers/codeagent-login-dir.js）。
// --standin 自检模式不用真实账号，不过这道检查。
const codeAgentLogin = process.argv.includes('--standin') ? null : require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
// 绿区真机验收（2026-12-18，ROI ⑤ 卡片会话独立目录默认自动）：真实 CodeAgent CLI + 绿区已登录测试账号，隔离 Hub、隐藏窗口。
// 用法：node tests/e2e-20261218-card-dir-auto-real.js --codeagent-config <用户目录>\.cac --on-test-machine [--pkg-dir <解压后的安装包目录> | --exe <exe>] [--out <产物目录>]
//   不传 --pkg-dir / --exe 时从本仓源码树启动。账号目录就是共用入口核过的原目录（隔离 Hub 不传目录变量，启动不往里写东西；
//   收尾只删本次会话编号的记录并核对设置文件没被改动）。
// 「登录文件原地续期」怎么造：不碰真实登录文件。自动模式只看隔离数据目录里的观察记录（runtime/codeagent-card-config/renewal-<账号>.json），
//   预先写一条「同一个登录文件、到期时间早 1 秒」的上次观察，Hub 启动卡片后台时就判为原地续期（判定逻辑本身由单测覆盖）。
// 第 1 轮（不设开关 = 默认自动）：启动中心建 CodeAgent 卡片会话，发一句（真实模型，一问一答）→ 记录应只写在隔离数据目录的独立目录里，账号目录没有；
// 第 2 轮（AI_HUB_CODEAGENT_CARD_HISTORY=0 关回）：不点开会话（点开会续接，会把记录复制回测试账号目录），经真实 Hub 的 IPC 核对：
//   休眠卡片读历史（parse-session-transcript）、恢复历史列表（list-past-sessions）、全文搜索（search-past-sessions）三处都找得到这段对话。
// --standin：自检模式（作者本机没有真实 CodeAgent 时用）：替身 serve + 隔离假账号目录，回答换成替身的「收到：」，
//   第 1 轮后按 CodeAgent 真实格式补写一份记录（替身不写记录）；用来核对脚本本身的每一步，不能代替真机验收。
//   假账号目录建在本次测试根里（启动器只认测试根内的账号目录），里面只有现编的短假值。
// 收尾只删本脚本建的隔离目录（独立目录里的联接先单独摘掉，不穿透到账号目录）；不写剪贴板，不弹窗。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const cardHome = require('../core/codeagent-card-home');

const arg = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : '';
const j = JSON.stringify;
const pause = ms => new Promise(r => setTimeout(r, ms));
const OUT = path.resolve(arg('--out') || path.join(__dirname, '..', 'artifacts', '20261218-card-dir-auto-real'));
const MARK = 'CARDDIR-' + Date.now().toString(36).toUpperCase();
const PROMPT = `验收消息，不用调用任何工具，只回复这一串字符：${MARK}`;
const STANDIN = process.argv.includes('--standin');
function writeStandIn(root) {
  const dir = path.join(root, 'standin'); fs.mkdirSync(dir, { recursive: true });
  const providers = path.join(dir, 'providers.json');
  fs.writeFileSync(providers, j({ providers: [{ id: 'w3', status: 'available', models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 202752 } } }] }));
  const js = path.join(dir, 'codeagent-standin-real-selfcheck.js');
  fs.writeFileSync(js, `'use strict';
if (process.argv[2] === 'serve') { process.env.SERVE_FAKE_SESSION = '1'; process.env.SERVE_FAKE_PROVIDERS = ${j(providers)};
  require(${j(path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js'))}); }
else require(${j(path.join(__dirname, 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js'))});
`);
  const cmd = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  return cmd;
}

function freePort() {
  return new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
}
function resolvePackage({ pkg, exe }) {
  if (exe) return path.resolve(exe);
  if (!pkg) return '';
  const hit = fs.readdirSync(pkg).find(n => /\.exe$/i.test(n) && !/uninstall|update/i.test(n));
  if (!hit) throw Error('安装包目录里没有 exe：' + pkg);
  return path.join(pkg, hit);
}
// 只摘联接 / 硬链接名字，再删真实目录：不穿透到账号目录。
function removeTree(dir) {
  let st; try { st = fs.lstatSync(dir); } catch { return; }
  if (st.isSymbolicLink()) { try { fs.rmdirSync(dir); } catch { fs.unlinkSync(dir); } return; }
  if (!st.isDirectory()) { fs.unlinkSync(dir); return; }
  for (const n of fs.readdirSync(dir)) removeTree(path.join(dir, n));
  fs.rmdirSync(dir);
}
const findRecord = (base, sid) => {
  try { for (const d of fs.readdirSync(base)) { const f = path.join(base, d, sid + '.jsonl'); if (fs.existsSync(f)) return f; } } catch { /* 目录不在 */ }
  return '';
};

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const report = { startedAt: new Date().toISOString(), mark: MARK, checks: {}, rounds: [] };
  let root = '';
  const finishCtx = { dataDir: '', quitOk: true }; // 真机模式收尾核对原登录目录用
  const savedFlag = process.env.AI_HUB_CODEAGENT_CARD_HISTORY;
  try {
    let standinCmd = '', profile = STANDIN ? '' : codeAgentLogin.dir;
    if (!STANDIN && /(?:fixtures|fake|standin|stub)/i.test(process.env.AI_HUB_CODEAGENT_COMMAND || '')) throw Error('AI_HUB_CODEAGENT_COMMAND 指向替身，不是真实 CLI');
    // 独立目录用硬链接，隔离数据目录必须和账号目录同盘（自检模式的假账号目录就在测试根里）。
    const tmpBase = STANDIN || path.parse(os.tmpdir()).root.toLowerCase() === path.parse(profile).root.toLowerCase() ? os.tmpdir() : path.join(path.parse(profile).root, 'hub-e2e-tmp');
    fs.mkdirSync(tmpBase, { recursive: true });
    root = fs.mkdtempSync(path.join(tmpBase, 'hubh-carddir-real-'));
    const dataDir = path.join(root, 'data'), work = path.join(root, 'work'), home = path.join(root, 'home');
    for (const p of [dataDir, work, home]) fs.mkdirSync(p);
    if (STANDIN) {
      const s = path.join(root, 'standin-account');
      profile = path.join(s, 'codeagent'); fs.mkdirSync(path.join(profile, 'projects'), { recursive: true });
      fs.writeFileSync(path.join(profile, '.credentials.json'), j({ idaasOAuth: { xAuthToken: 't', xAuthExpires: Date.now() + 3600_000, mtoken: 'm' } }));
      standinCmd = writeStandIn(s);
      report.standin = s;
    }
    if (!fs.existsSync(path.join(profile, '.credentials.json'))) throw Error('测试账号没登录：' + profile + ' 下没有 .credentials.json');
    finishCtx.dataDir = STANDIN ? '' : dataDir;
    report.root = root; report.profile = profile;
    // 造「上次观察」：同一个登录文件、到期时间早 1 秒 → 这次判为原地续期。
    const cred = cardHome.credMeta(path.join(profile, '.credentials.json'));
    if (!cred || !cred.id || !cred.exp) throw Error('读不出登录文件的到期时间（格式不认识），无法造原地续期');
    const watch = cardHome.watchFileFor(profile, dataDir);
    fs.mkdirSync(path.dirname(watch), { recursive: true });
    fs.writeFileSync(watch, j({ id: cred.id, exp: cred.exp - 1, verdict: '', at: Date.now() - 60_000 }));
    const cardDir = cardHome.cardDirFor(profile, dataDir);
    report.cardDir = cardDir;
    const executablePath = resolvePackage({ pkg: arg('--pkg-dir'), exe: arg('--exe') });
    report.source = executablePath ? 'package:' + executablePath : 'source-tree';
    delete process.env.AI_HUB_CODEAGENT_CARD_HISTORY;

    async function round(label, extra, body) {
      const r = { label }; report.rounds.push(r);
      let hub, c;
      const wait = async (fn, what, ms = 60000) => {
        const end = Date.now() + ms; let last;
        while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e.message; } await pause(500); }
        throw Error('等不到：' + label + ' ' + what + '（' + String(last).slice(0, 160) + '）');
      };
      try {
        hub = await launchIsolatedHub({
          ...(executablePath ? { executablePath, cwd: path.dirname(executablePath) } : {}),
          dataDir, port: await freePort(), label: 'card-dir-auto-real-' + label, windowMode: 'hidden',
          extraEnv: { ...(STANDIN ? { AI_HUB_CODEAGENT_CONFIG_DIR: profile } : { ...codeAgentLogin.hubEnv(dataDir), CLAUDE_HUB_COMPANY_ASSISTANT: '0' }), CLAUDE_HUB_HOME_DIR: home, AI_HUB_WORKSPACE_ROOT: work, DEEPSEEK_API_KEY: '',
            AI_HUB_ONBOARDING: '0', AI_HUB_FIRST_RUN_PREP: '0', ...extra,
            ...(standinCmd ? { AI_HUB_CODEAGENT_COMMAND: standinCmd } : process.env.AI_HUB_CODEAGENT_COMMAND ? { AI_HUB_CODEAGENT_COMMAND: process.env.AI_HUB_CODEAGENT_COMMAND } : {}) },
        });
        c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 90000 });
        await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        r.version = await c.eval("require('../package.json').version").catch(() => '');
        await wait(() => c.eval('typeof sessions!=="undefined" && !!window.WorkspaceController?.openNewSessionModal'), '界面就绪', 90000);
        await body({ c, wait, r });
        await c.send('Page.captureScreenshot', { format: 'png' }).then(s => fs.writeFileSync(path.join(OUT, `20261218-card-dir-auto-real-${label}.png`), Buffer.from(s.data, 'base64'))).catch(() => {});
      } catch (e) {
        r.error = e.stack || e.message;
        try { r.bodyTail = String(await c.eval('document.body.innerText')).replace(/\s+/g, ' ').slice(-1500); } catch { /* 拿不到就算了 */ }
      } finally {
        r.cardDirLog = (hub && hub.log ? hub.log() : []).filter(l => /serve-card-dir/.test(l)).slice(-5).map(l => String(l).slice(0, 400));
        try { if (hub) { await gracefulQuit(hub); if (hub.isAlive && hub.isAlive()) throw Error('退出后进程还在'); } } catch (e) { r.quitError = e.message; finishCtx.quitOk = false; }
      }
      return r;
    }
    async function click(c, selector) {
      const p = await c.eval(`(()=>{const e=[...document.querySelectorAll(${j(selector)})].filter(x=>x.getBoundingClientRect().width>0).pop();if(!e)throw Error('没有 '+${j(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...p });
    }

    let sid = '';
    const r1 = await round('1-default-auto', {}, async ({ c, wait, r }) => {
      const prior = new Set(await c.eval('[...sessions.keys()]'));
      await c.eval('void window.WorkspaceController.openNewSessionModal({})');
      const opt = '.new-session-option[data-kind="codeagent"]';
      await wait(() => c.eval('!!document.querySelector(' + j(opt) + ')?.offsetWidth'), '启动中心 CodeAgent 选项');
      for (let i = 0; i < 5 && !(await c.eval('!!document.querySelector(' + j(opt + '.selected') + ')')); i++) { await click(c, opt); await pause(500); }
      await c.eval(`(()=>{const s=document.querySelector('#new-session-run-mode');if(s&&s.value!=='serve'){s.value='serve';s.dispatchEvent(new Event('change',{bubbles:true}));}return s?s.value:null;})()`);
      await click(c, '#new-session-submit');
      sid = await wait(async () => (await c.eval('[...sessions.keys()]')).find(id => !prior.has(id)), '新会话', 90000);
      r.sid = sid;
      r.runMode = await c.eval('sessions.get(' + j(sid) + ')?.codeagentRunMode || ""');
      await wait(() => c.eval(`!![...document.querySelectorAll('.floating-input-box')].find(x=>x.getBoundingClientRect().width>0)`), '输入框', 90000);
      await pause(1500);
      await click(c, '.floating-input-box'); await pause(200);
      await c.send('Input.insertText', { text: PROMPT }); await pause(300);
      for (const type of ['rawKeyDown', 'char', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'char' ? { text: '\r' } : {}) });
      // 回答里出现标记串（提问里也有它，所以数到两处以上才算回答到了）。
      r.replied = !!(await wait(() => c.eval(STANDIN ? `document.body.innerText.includes('收到：')&&document.body.innerText.includes('已完成')`
        : `(document.body.innerText.split(${j(MARK)}).length-1)>=2`), '真实模型回答', 240000));
      await pause(3000);
      r.ccSessionId = await c.eval('sessions.get(' + j(sid) + ')?.ccSessionId || ""');
    });
    if (!r1.ccSessionId && sid) { try { const rec = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions', sid + '.json'), 'utf8')); r1.ccSessionId = (rec.session || rec).ccSessionId || ''; } catch { /* 读不到 */ } }
    const cc = r1.ccSessionId;
    if (STANDIN && cc && sid) {
      // 替身不写记录：按 CodeAgent 真实格式补写到独立目录（真机上是 CodeAgent 自己写的）。
      const rec = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions', sid + '.json'), 'utf8')); const s = rec.session || rec;
      const d = path.join(cardDir, 'projects', path.resolve(s.cwd).replace(/[^A-Za-z0-9]/g, '-')); fs.mkdirSync(d, { recursive: true });
      const at = Date.now() - 30_000;
      fs.writeFileSync(path.join(d, cc + '.jsonl'), [
        { type: 'user', uuid: 'u1', parentUuid: null, sessionId: cc, cwd: s.cwd, timestamp: new Date(at).toISOString(), message: { role: 'user', content: PROMPT } },
        { type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: cc, cwd: s.cwd, timestamp: new Date(at + 2000).toISOString(),
          message: { id: 'msg_selfcheck', role: 'assistant', model: 'GLM-5.2-WX-Auto', content: [{ type: 'text', text: MARK }], usage: { input_tokens: 10, output_tokens: 5 } } },
      ].map(x => j(x) + '\n').join(''));
    }
    report.checks.r1_card_session_replied = !r1.error && !!r1.replied && r1.runMode === 'serve';
    report.checks.r1_record_in_card_dir = !!cc && !!findRecord(path.join(cardDir, 'projects'), cc);
    report.checks.r1_not_in_account_dir = !!cc && !findRecord(path.join(profile, 'projects'), cc);

    const r2 = await round('2-user-off', { AI_HUB_CODEAGENT_CARD_HISTORY: '0' }, async ({ c, wait, r }) => {
      const hist = await c.eval(`ipcRenderer.invoke('parse-session-transcript', { hubSessionId: ${j(sid)}, ccSessionId: ${j(cc)}, transcriptPath: null, kind: 'codeagent',
        opts: { limit: 51, fromTail: true, includeBranchHistory: true } }).then(x => JSON.stringify({ path: x.transcriptPath, error: x.error, n: (x.turns || []).length, text: JSON.stringify(x.turns || []) }))`);
      const h = JSON.parse(hist || '{}');
      r.history = { path: h.path, error: h.error, n: h.n, hasMark: String(h.text || '').includes(MARK) };
      const list = await c.eval(`ipcRenderer.invoke('list-past-sessions', { limit: 100, provider: 'codeagent', force: true }).then(x => JSON.stringify(x || []))`);
      r.restoreList = JSON.parse(list || '[]').some(x => x && x.sessionId === cc);
      await c.eval(`ipcRenderer.invoke('refresh-session-search', { force: true, immediate: true })`).catch(() => null);
      r.search = !!(await wait(async () => {
        const res = await c.eval(`ipcRenderer.invoke('search-past-sessions', { query: ${j(MARK)}, limit: 20 }).then(x => JSON.stringify(x || {}))`);
        return res.includes(cc) || res.includes(sid) ? true : null;
      }, '全文搜索命中', 120000).catch(e => { r.searchError = e.message; return false; }));
    });
    report.checks.r2_dormant_history = !r2.error && !!r2.history?.hasMark;
    report.checks.r2_restore_list = !!r2.restoreList;
    report.checks.r2_search = !!r2.search;
    report.checks.r2_account_dir_untouched = !!cc && !findRecord(path.join(profile, 'projects'), cc);
    report.ok = Object.values(report.checks).every(Boolean);
  } catch (e) {
    report.ok = false; report.error = e.stack || e.message;
  } finally {
    // 真机模式：两轮都退出后只删本次会话编号的记录，再核对原登录目录（隔离 Hub 没确认退出时只核对不删，判失败）。
    if (codeAgentLogin && finishCtx.dataDir) {
      const done = codeAgentLogin.finish({ dataDir: finishCtx.dataDir, quitOk: finishCtx.quitOk });
      report.codeAgentRecordsRemoved = done.removed.length;
      report.checks.hub_quit_ok = finishCtx.quitOk;
      report.checks.account_settings_unchanged = done.settingsUnchanged;
      if (done.fatal.length) report.codeAgentFatal = done.fatal.map(f => path.basename(f));
      if (!finishCtx.quitOk || !done.settingsUnchanged) report.ok = false;
    }
    if (savedFlag === undefined) delete process.env.AI_HUB_CODEAGENT_CARD_HISTORY; else process.env.AI_HUB_CODEAGENT_CARD_HISTORY = savedFlag;
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(OUT, '20261218-card-dir-auto-real-report.json'), j(report, null, 2));
    if (root && !process.argv.includes('--keep')) { try { removeTree(root); } catch (e) { report.cleanupError = e.message; } }
  }
  console.log(j({ ok: report.ok, checks: report.checks, error: report.error ? String(report.error).split('\n')[0] : undefined,
    rounds: report.rounds.map(r => ({ label: r.label, error: r.error ? String(r.error).split('\n')[0] : undefined, history: r.history, searchError: r.searchError })) }, null, 1));
  if (!report.ok) process.exitCode = 1;
}
main();
