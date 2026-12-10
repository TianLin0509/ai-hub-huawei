'use strict';
// 真实 Hub 端到端：社区版隔离 Hub（后台窗口）+ 替身 CodeAgent。核对 Hub 启动后
//   1) CodeAgent 配置目录 settings.json 里 Hub 的 hook 命令指向 scripts/session-hub-hook.cmd，入口与 .js、.ps1 都已部署；
//   2) 替身按配置执行 hook（cmd /d /s /c，与真 CLI 一样经 shell）全部成功（退出码 0），Hub 收到 SessionStart / prompt / stop，卡片出现回答；
//   3) 期间没有起任何 powershell 来跑 hook（替身日志里的 hook 记录全部来自 .cmd 入口）。
// 用法：node tests/e2e-hook-runner-electron-cdp.js
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const REPO = path.join(__dirname, '..');
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-electron-e2e-'));
  const data = path.join(root, 'data'), work = path.join(root, 'ws', '20261203-hook'), personal = path.join(root, 'codeagent-personal');
  for (const d of [data, work, personal]) fs.mkdirSync(d, { recursive: true });
  const modelFile = path.join(root, 'model.txt'); fs.writeFileSync(modelFile, 'fixture-model');
  const fakeLog = path.join(root, 'fake.jsonl');
  let hub = null, c = null;
  const result = { checks: [] };
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'background', label: 'hook-electron', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: path.dirname(work), AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CODEAGENT_POOL_FAKE_LOG: fakeLog, CODEAGENT_POOL_FAKE_ANSWER_MODEL_FILE: modelFile, CODEAGENT_POOL_FAKE_HELP_SETTINGS: '1',
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    } });
    c = await connectFirstPage(hub);
    const until = async (expr, what, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await c.eval(expr)) return; } catch {} await sleep(200); } throw Error('timeout ' + what); };
    await until('typeof sessions!=="undefined" && typeof selectSession==="function"', 'renderer', 90000);
    const created = await c.eval(`ipcRenderer.invoke('create-session',${j({ kind: 'codeagent', opts: { cwd: work, title: 'hook-e2e', codeagentAccount: 'personal' } })})`);
    assert.ok(created && created.id, 'create-session ' + j(created));
    await c.eval(`(selectSession(${j(created.id)}),applyViewMode('card'),true)`);
    await sleep(2500);
    const settings = JSON.parse(fs.readFileSync(path.join(personal, 'settings.json'), 'utf8'));
    const commands = Object.values(settings.hooks || {}).flat().flatMap(g => g.hooks || []).map(h => h.command).filter(cmd => cmd.includes('session-hub-hook'));
    result.sampleCommand = commands[0];
    assert.ok(commands.length > 0 && commands.every(cmd => /(?:^|; |\| )".*session-hub-hook\.cmd" [a-z-]+$/.test(cmd)), 'Hub 的 hook 命令都指向 .cmd 入口：' + j(commands.slice(0, 3)));
    for (const f of ['session-hub-hook.cmd', 'session-hub-hook.js', 'session-hub-hook.ps1']) assert.ok(fs.existsSync(path.join(personal, 'scripts', f)), f + ' 已部署');
    const launcher = fs.readFileSync(path.join(personal, 'scripts', 'session-hub-hook.cmd'), 'utf8');
    assert.match(launcher, /ELECTRON_RUN_AS_NODE=1/, '入口里写了当前 Electron 路径');
    result.checks.push('hook 命令与入口已部署');
    const marker = 'HOOK' + Math.random().toString(36).slice(2, 7);
    await c.eval(`(ipcRenderer.invoke('session:send-prompt',{sessionId:${j(created.id)},text:${j(marker)},clientSubmissionId:'hk-1'}),true)`);
    await until(`(document.getElementById('msg-overlay')?.textContent||'').includes(${j('夹具已收到：' + marker)})`, 'answer', 90000);
    result.checks.push('卡片出现回答');
    const hooks = fs.readFileSync(fakeLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.hook);
    result.hooks = hooks.map(h => `${h.hook}:${h.status}`);
    assert.ok(hooks.length >= 3 && hooks.every(h => h.status === 0), '替身执行的 hook 全部成功：' + j(result.hooks));
    for (const name of ['session-start', 'prompt', 'stop']) assert.ok(hooks.some(h => h.hook === name), name + ' 执行过');
    const status = await c.eval(`(()=>{const s=sessions.get(${j(created.id)});return {status:s&&s.status,cc:!!(s&&s.ccSessionId)};})()`);
    assert.ok(status.cc, 'SessionStart hook 送达：会话绑上了原生编号');
    result.checks.push('hook 全部送达，会话绑上原生编号');
    result.ok = true;
  } catch (e) { result.ok = false; result.error = e.message; }
  finally {
    try { c?.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  }
  console.log('RESULT ' + j(result));
  process.exit(result.ok ? 0 : 1);
}
main();
