'use strict';
// ROI ⑤（2026-12-17 产品负责人拍板）：卡片会话独立配置目录改成默认自动——真实界面回归。
// 隔离数据目录 + 空 HOME + 隐藏窗口的真实 AI Hub；CodeAgent 用替身 serve（tests/fixtures/codeagent-serve-fake，SERVE_FAKE_LOG 记下每代后台的 --config-dir）。
// 用户路径（不设 AI_HUB_CODEAGENT_CARD_HISTORY，即全新、什么都没配的用户）：
//   第 1 次启动 Hub → 启动中心建 CodeAgent 卡片会话、发一句 → 自动模式第一次只记下登录文件状态，后台仍用账号目录；
//   退出 Hub；CodeAgent 原地续期登录文件（同一个文件改写、到期时间往后推，真机 CodeAgent 的续期写法）；
//   第 2 次启动 Hub → 再建卡片会话、发一句 → 后台的 --config-dir 与 CODEAGENT3_CONFIG_DIR 应换成 Hub 数据目录里的独立目录，收发正常，不弹任何提示；
//   第 3 次启动 Hub，用户自己设过 AI_HUB_CODEAGENT_CARD_HISTORY=0 → 先点开第 2 次建的卡片会话（休眠，记录只在独立目录里：
//     替身 serve 不写记录，这里按 CodeAgent 真实格式写一份到独立目录），历史里应看到那段对话（审查 P1-1）；
//     再新建卡片会话 → 后台照旧用账号目录（一键关回 / 老用户设过的值不变）。
// 旧代码（不设 = 关闭）在第 2 步失败：后台仍用账号目录。
// 用法：node tests/e2e-20261217-card-dir-default-auto-cdp.js（报告写到 HUB_E2E_ARTIFACT_DIR 或 artifacts/card-dir-default-auto）
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const cardHome = require('../core/codeagent-card-home');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/card-dir-default-auto');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}
function writeStandIn(root) {
  const dir = path.join(root, 'standin');
  fs.mkdirSync(dir, { recursive: true });
  const providers = path.join(dir, 'providers.json');
  fs.writeFileSync(providers, JSON.stringify({ providers: [{ id: 'w3', status: 'available',
    models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 202752 } } }] }));
  const js = path.join(dir, 'codeagent-standin-cardauto.js');
  fs.writeFileSync(js, `'use strict';
if (process.argv[2] === 'serve') {
  process.env.SERVE_FAKE_SESSION = '1';
  process.env.SERVE_FAKE_PROVIDERS = ${JSON.stringify(providers)};
  require(${JSON.stringify(path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js'))});
} else {
  require(${JSON.stringify(path.join(__dirname, 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js'))});
}
`);
  const cmd = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  return cmd;
}
const writeCreds = (file, exp) => fs.writeFileSync(file, JSON.stringify({ idaasOAuth: { xAuthToken: 't' + exp, xAuthExpires: exp, mtoken: 'm' } }));
const serveLog = file => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
const same = (a, b) => !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-card-auto-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), work = path.join(root, 'work'), account = path.join(root, 'codeagent');
  for (const dir of [home, data, work, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(account, 'projects')]) fs.mkdirSync(dir, { recursive: true });
  const credFile = path.join(account, '.credentials.json');
  writeCreds(credFile, Date.now() + 3600_000);
  const logFile = path.join(root, 'serve-log.jsonl');
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const baseEnv = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    AI_HUB_CODEAGENT_COMMAND: writeStandIn(root), AI_HUB_CODEAGENT_CONFIG_DIR: account,
    [pathKey]: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    SERVE_FAKE_LOG: logFile,
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) baseEnv[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  // 测试机自己可能设了这个开关：不设 = 从子进程环境里删掉（hub-launcher 合并 process.env）。
  const savedFlag = process.env.AI_HUB_CODEAGENT_CARD_HISTORY;
  delete process.env.AI_HUB_CODEAGENT_CARD_HISTORY;
  const cardDir = cardHome.cardDirFor(account, data);
  const report = { startedAt: new Date().toISOString(), root, cardDir, checks: {}, rounds: [] };

  async function round(label, extraEnv, word, beforeNew = null) {
    const r = { label };
    report.rounds.push(r);
    const before = serveLog(logFile).length;
    let hub, cdp;
    const until = async (expression, what, timeout = 40000) => {
      const deadline = Date.now() + timeout;
      let last;
      while (Date.now() < deadline) { try { last = await cdp.eval(expression); if (last) return last; } catch (e) { last = e.message; } await sleep(250); }
      throw new Error('Timed out: ' + label + ' ' + what + ' (' + String(last).slice(0, 200) + ')');
    };
    async function click(selector) {
      const point = await cdp.eval(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})].filter(x=>x.getBoundingClientRect().width>0).pop();if(!e)throw Error('Missing '+${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
    }
    const visibleInput = `[...document.querySelectorAll('.floating-input-box')].find(x=>x.getBoundingClientRect().width>0)`;
    try {
      hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'card-dir-auto-' + label, extraEnv: { ...baseEnv, ...extraEnv }, windowMode: 'hidden' });
      cdp = await connectFirstPage(hub);
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await until('!!window.WorkspaceController?.openNewSessionModal', 'renderer ready', 60000);
      await sleep(1500);
      if (beforeNew) await beforeNew({ cdp, until, click, r });
      const beforeIds = new Set(await cdp.eval('[...sessions.keys()]'));
      await cdp.eval('window.WorkspaceController?.openNewSessionModal?.({})');
      await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'launcher', 20000);
      await sleep(800);
      await until('!!document.querySelector(".new-session-option[data-kind=\\"codeagent\\"]")', 'codeagent tile');
      // 点到选中为止（启动中心刚画出时第一下偶尔没落到磁贴上，会建成默认的 PowerShell）。
      for (let i = 0; i < 5; i++) {
        await click('.new-session-option[data-kind="codeagent"]');
        await sleep(400);
        if (await cdp.eval(`!!document.querySelector('.new-session-option.selected[data-kind="codeagent"]')`)) break;
      }
      await sleep(600);
      await cdp.eval(`(()=>{const s=document.querySelector('#new-session-run-mode');if(s&&s.value!=='serve'){s.value='serve';s.dispatchEvent(new Event('change',{bubbles:true}));}return s?s.value:null;})()`);
      await sleep(400);
      await cdp.eval(`(()=>{const i=document.querySelector('#new-session-cwd, #new-session-menu input[name="cwd"], #new-session-menu .new-session-cwd input');if(i){i.value=${JSON.stringify(work)};i.dispatchEvent(new Event('input',{bubbles:true}));i.dispatchEvent(new Event('change',{bubbles:true}));}return !!i;})()`);
      await click('#new-session-submit');
      await until(`!!(${visibleInput})`, 'input box', 60000);
      const sid = (await cdp.eval('[...sessions.keys()]')).find(id => !beforeIds.has(id));
      r.sid = sid;
      r.runMode = await cdp.eval(`(sessions.get(${JSON.stringify(sid)})||{}).codeagentRunMode||null`);
      await sleep(1000);
      await click('.floating-input-box'); await sleep(150);
      await cdp.send('Input.insertText', { text: word }); await sleep(200);
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      // 替身回「收到：」+ 发出内容前 40 字（Hub 会在前面附上规则引用），等到这一轮「已完成」就算收发正常。
      r.replied = !!(await until(`(()=>{const t=document.body.innerText;return t.includes('收到：')&&t.includes('已完成');})()`, 'reply', 40000));
      // 第一次自动建目录不打扰：没有任何弹窗、提示条提到独立目录 / 配置目录。
      r.noticeText = await cdp.eval(`[...document.querySelectorAll('.toast, .notification, .modal, [role="dialog"], [role="alert"], .hub-toast')].filter(e=>e.getBoundingClientRect().width>0).map(e=>e.innerText).join(' | ').slice(0, 400)`);
      r.quiet = !/独立目录|配置目录|会话记录目录/.test(r.noticeText || '');
      await cdp.send('Page.captureScreenshot', { format: 'png' }).then(s => fs.writeFileSync(path.join(out, `20261217-card-dir-auto-${label}.png`), Buffer.from(s.data, 'base64'))).catch(() => {});
    } catch (error) {
      r.error = error.stack || error.message;
      try { r.bodyTail = String(await cdp.eval('document.body.innerText')).replace(/\s+/g, ' ').slice(-1500); } catch { /* 页面拿不到就算了 */ }
    } finally {
      r.hubLogCardDir = (hub && hub.log ? hub.log() : []).filter(l => /serve-card-dir/.test(l)).slice(-5).map(l => String(l).slice(0, 600));
      try { if (hub) await gracefulQuit(hub); } catch (e) { r.quitError = e.message; }
    }
    r.serves = serveLog(logFile).slice(before).map(s => ({ configDir: s.opts && (s.opts['config-dir'] || s.opts.configDir), env: s.env && s.env.CODEAGENT3_CONFIG_DIR }));
    return r;
  }

  try {
    const r1 = await round('1-first-seen', {}, '第一次');
    report.checks.r1_ok = !r1.error && r1.replied && r1.runMode === 'serve';
    report.checks.r1_account_dir = r1.serves.length > 0 && r1.serves.every(s => same(s.configDir, account));
    // CodeAgent 原地续期：同一个文件改写、到期时间往后推。
    const id0 = cardHome.fileId(credFile);
    writeCreds(credFile, Date.now() + 7200_000);
    report.checks.renewed_in_place = !!id0 && id0 === cardHome.fileId(credFile);
    const r2 = await round('2-default-auto', {}, '续期后');
    report.checks.r2_ok = !r2.error && r2.replied;
    report.checks.r2_card_dir = r2.serves.length > 0 && r2.serves.every(s => same(s.configDir, cardDir) && same(s.env, cardDir));
    report.checks.r2_quiet = !!r2.quiet;
    report.checks.r2_login_shared = cardHome.fileId(path.join(cardDir, '.credentials.json')) === cardHome.fileId(credFile);
    // 第 2 次建的卡片会话：按 CodeAgent 真实格式在独立目录里写一份记录（真机上是 CodeAgent 自己写的；替身 serve 不写）。
    const r2rec = JSON.parse(fs.readFileSync(path.join(data, 'sessions', r2.sid + '.json'), 'utf8'));
    const r2s = r2rec.session || r2rec;
    const UNIQUE = '卡片独有历史-甲乙丙';
    const slug = path.resolve(r2s.cwd).replace(/[^A-Za-z0-9]/g, '-');
    const recDir = path.join(cardDir, 'projects', slug);
    fs.mkdirSync(recDir, { recursive: true });
    const at = Date.now() - 60_000;
    const u1 = 'u-' + r2s.ccSessionId, a1 = 'a-' + r2s.ccSessionId;
    fs.writeFileSync(path.join(recDir, r2s.ccSessionId + '.jsonl'), [
      { type: 'user', uuid: u1, parentUuid: null, sessionId: r2s.ccSessionId, cwd: r2s.cwd, timestamp: new Date(at).toISOString(), message: { role: 'user', content: '续期后' } },
      { type: 'assistant', uuid: a1, parentUuid: u1, sessionId: r2s.ccSessionId, cwd: r2s.cwd, timestamp: new Date(at + 2000).toISOString(),
        message: { id: 'msg_e2e_1', role: 'assistant', model: 'GLM-5.2-WX-Auto', content: [{ type: 'text', text: UNIQUE }], usage: { input_tokens: 10, output_tokens: 5 } } },
    ].map(x => JSON.stringify(x) + '\n').join(''));
    report.checks.r2_record_only_in_card_dir = !fs.existsSync(path.join(account, 'projects', slug, r2s.ccSessionId + '.jsonl'));
    const r3 = await round('3-user-off', { AI_HUB_CODEAGENT_CARD_HISTORY: '0' }, '关回', async ({ cdp, until, r }) => {
      // 侧栏按目录自动归组后（2026-12-18）休眠会话默认收起：像用户一样点开收起的「已休眠的 N 组」或组内「休眠 N」再找。
      await until(`(() => {
        if (document.querySelector('.session-item[data-session-id="${r2.sid}"]')) return true;
        const folded = document.querySelector('[data-sidebar-render-key="dormant-groups"][aria-expanded="false"], [data-sidebar-render-key^="dormant-fold:"][aria-expanded="false"]');
        if (folded) folded.click();
        return false;
      })()`, 'r2 session in sidebar', 20000);
      // 休眠卡片读历史走的那条 IPC（renderer.js 卡片历史分页同一调用）；不点开会话：点开会自动续接，替身 serve 不认识
      // 上一个进程里的会话会报 404 改走终端（替身的局限，真机 CodeAgent 会从记录恢复）。
      const res = await cdp.eval(`ipcRenderer.invoke('parse-session-transcript', { hubSessionId: ${JSON.stringify(r2.sid)}, ccSessionId: ${JSON.stringify(r2s.ccSessionId)},
        transcriptPath: null, kind: 'codeagent', opts: { limit: 51, fromTail: true, includeBranchHistory: true } }).then(x => JSON.stringify({ path: x.transcriptPath, error: x.error, n: (x.turns || []).length, text: JSON.stringify(x.turns || []).slice(0, 4000) }))`);
      const parsed = JSON.parse(res || '{}');
      r.historyResult = { path: parsed.path, error: parsed.error, n: parsed.n };
      r.history = String(parsed.text || '').includes(UNIQUE);
    });
    report.checks.r3_dormant_history = !!r3.history;
    report.checks.r3_ok = !r3.error && r3.replied;
    report.checks.r3_account_dir = r3.serves.length > 0 && r3.serves.every(s => same(s.configDir, account));
    report.ok = Object.values(report.checks).every(Boolean);
  } catch (error) {
    report.ok = false; report.error = error.stack || error.message;
  } finally {
    if (savedFlag === undefined) delete process.env.AI_HUB_CODEAGENT_CARD_HISTORY; else process.env.AI_HUB_CODEAGENT_CARD_HISTORY = savedFlag;
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(out, '20261217-card-dir-default-auto-report.json'), JSON.stringify(report, null, 2));
  }
  console.log(JSON.stringify({ ok: report.ok, checks: report.checks, rounds: report.rounds.map(r => ({ label: r.label, serves: r.serves, error: r.error ? String(r.error).split('\n')[0] : undefined })) }, null, 1));
  if (!report.ok) process.exitCode = 1;
}
main();
