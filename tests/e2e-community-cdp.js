'use strict';
// Community edition GUI end-to-end test on a simulated clean machine:
//   - fake HOME whose path contains a space, PATH limited to Windows itself
//     (no Python, Node, Git on PATH),
//   - first-run panel, private entry points absent, window title with version,
//   - hook deployment into the fake ~/.claude without touching global permissions,
//   - missing CLI reported before a session starts,
//   - a stand-in Claude CLI (tests/fixtures/fake-claude.ps1) runs in the Hub's
//     real PTY, fires the deployed PowerShell hooks, and the Hub turns them into
//     a completed card, driven by real mouse and keyboard input.
// It never contacts an AI provider.
// Usage: node tests/e2e-community-cdp.js [--packaged | --executable <installed exe>]
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { railClick, railHas } = require('./helpers/rail-nav');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const exeIndex = process.argv.indexOf('--executable');
const customExecutable = exeIndex >= 0 ? path.resolve(process.argv[exeIndex + 1]) : null;
const packaged = process.argv.includes('--packaged') || !!customExecutable;
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || (packaged ? 'artifacts/community-packaged-gui' : 'artifacts/community-gui'));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

function windowTitle(pid, diagnose = false) {
  try {
    return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(__dirname, 'helpers/window-title.ps1'), '-TargetPid', String(Number(pid)), ...(diagnose ? ['-Diagnose'] : [])], { encoding: 'utf8', windowsHide: true }).trim();
  } catch (error) { return diagnose ? `读取窗口失败：${error.message}` : ''; }
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub community gui '));
  const home = path.join(root, 'home dir');
  const data = path.join(root, 'data');
  const project = path.join(root, 'project');
  const fakeBin = path.join(home, 'fake-bin');
  for (const dir of [home, data, project, out, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    [pathKey]: [fakeBin, system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
    // 测试机的用户级环境变量可能指向真实的 CodeAgent 配置目录（其他任务会写入），干净机器不能继承它。
    CODEAGENT3_CONFIG_DIR: '', AI_HUB_CODEAGENT_CONFIG_DIR: '', AI_HUB_CODEAGENT_COMMAND: '',
    AI_HUB_CLI_TOOLS_DIR: path.join(root, 'tools'),
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const report = { checks: [], packaged, providerNetworkTested: false, root };
  let hub;
  let cdp;
  const until = async (expression, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { try { if (await cdp.eval(expression)) return; } catch {} await sleep(200); }
    throw new Error('Timeout: ' + label);
  };
  // Real mouse input on the visible element, not IPC calls.
  async function click(selector) {
    const point = await cdp.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing '+${JSON.stringify(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('Hidden '+${JSON.stringify(selector)});return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  // 左栏默认是 6 大类，旧按钮收起来了：走大类、页签或头像菜单，等看得见再点。
  const rail = id => railClick(cdp, async selector => {
    await until(`document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect().width > 0`, 'rail entry ' + selector, 10000);
    await click(selector);
  }, id);
  async function shot(name) {
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(image.data, 'base64'));
  }
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'community', extraEnv: env,
      ...(packaged ? { executablePath: customExecutable || path.resolve('dist/win-unpacked/AI Hub Community.exe') } : {}) });
    cdp = await connectFirstPage(hub);
    // 2026-11-27 主页工作台：「连接你的 AI」大卡挪到账号页「连接与安装」页签，先打开它再操作。
    const openSetup = async () => {
      await cdp.eval('window.__e2eSetupAsked = 0');
      await until('(()=>{const s=document.getElementById("community-setup");if(s&&s.getClientRects().length>0)return true;const t=Date.now();if(typeof window.__hubAccountsOpenSetup==="function"&&t-(window.__e2eSetupAsked||0)>2000){window.__e2eSetupAsked=t;window.__hubAccountsOpenSetup();}return false})()', 'accounts setup tab', 40000);
    };
    const marker = JSON.parse(fs.readFileSync(path.resolve('community-edition.json'), 'utf8'));
    // 只保留部分 AI 的发行版（公司纯净版只留 CodeAgent）：首页只检测这些，会话流程改走下面的裁剪检查。
    const kinds = Array.isArray(marker.kinds) && marker.kinds.length ? marker.kinds : null;
    const providerCount = kinds ? require(path.resolve('core/community-setup')).PROVIDERS.filter(p => kinds.includes(p.id)).length : 5;
    await until(`document.querySelectorAll(".community-provider").length === ${providerCount}`, 'first-run provider detection');

    let title = '';
    // 产品名和版本标注随发行目标（公司版有自己的名字）。
    const titlePrefix = `${marker.productName || 'AI Hub Community'}${marker.editionBadge ? ' ' + marker.editionBadge : ''}`;
    for (const end = Date.now() + 30000; Date.now() < end && !title.includes(titlePrefix);) { title = windowTitle(hub.pid || hub.child?.pid); await sleep(250); }
    assert.ok(title.startsWith(`${titlePrefix} v${marker.version}（上游 ${marker.upstreamVersion}）`), title || `读不到窗口标题：${windowTitle(hub.pid || hub.child?.pid, true)}`);
    report.checks.push(`Window title shows the edition and upstream version: ${title.replace(/：PID \d+/, '')}`);

    assert.equal(await cdp.eval('document.querySelectorAll("#btn-research,#btn-study,#study-panel,[data-action=sync-chatgpt],[data-action=sync-company],[data-kind=chatgpt]").length'), 0);
    assert.equal(await cdp.eval('document.querySelectorAll(".community-provider[data-installed=\\"1\\"]").length'), 0);
    report.checks.push(`Clean machine: ${providerCount} providers reported as not installed; no private entry points on the page`);
    await openSetup();
    await shot('01-first-run');
    await rail('btn-home');

    const settingsPath = path.join(home, '.claude', 'settings.json');
    assert.ok(!fs.existsSync(path.dirname(settingsPath)), 'no Claude settings before installation');
    // 模拟用户已有配置，让看护合并 hook。后装后立即建会话另见 e2e-home-footprint-cdp。
    fs.mkdirSync(path.dirname(settingsPath));
    await until(`(()=>{try{return /session-hub-hook\\.(ps1|cmd)/.test(require('fs').readFileSync(${JSON.stringify(settingsPath)},'utf8'));}catch{return false;}})()`, 'hooks deployed to the fake home');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    // 2026-12-11 起转发类事件的命令开头先判断会话号、没有就 exit 0；12-16 起结构化卡片会话（CLAUDE_HUB_NATIVE_PROTOCOL=1）也直接 exit 0（core/hook-runner.js）；下面核对与改写成 ask-gate 都看去掉这段后的调用本身。
    const stopCommand = settings.hooks.Stop[0].hooks[0].command
      .replace(/^\[ -n "\$CLAUDE_HUB_SESSION_ID" \](?: && \[ "\$\{CLAUDE_HUB_NATIVE_PROTOCOL:-\}" != 1 \])? \|\| exit 0; /, '')
      .replace(/^if \(-not \$env:CLAUDE_HUB_SESSION_ID(?: -or \$env:CLAUDE_HUB_NATIVE_PROTOCOL -eq '1')?\) \{ exit 0 \}; /, '');
    const scriptsDir = path.join(home, '.claude', 'scripts');
    // Hook runner: the Hub's own Electron via session-hub-hook.cmd (Git Bash present, safe path), otherwise PowerShell.
    // CLAUDE_HUB_HOOK_RUNNER=powershell runs this script as the PowerShell regression.
    const forcedPowerShell = String(process.env.CLAUDE_HUB_HOOK_RUNNER || '').trim().toLowerCase() === 'powershell';
    // .cmd 有两种写法：外壳是 bash（有 Git Bash）时 "<路径>" 事件；外壳是 PowerShell（没有 Git Bash）时 & '<路径>' 事件; exit $LASTEXITCODE。
    const viaPsNative = /^& '.*home dir.*session-hub-hook\.cmd' stop; exit \$LASTEXITCODE$/.test(stopCommand);
    const viaCmd = viaPsNative || /^".*home dir.*session-hub-hook\.cmd" stop$/.test(stopCommand);
    if (forcedPowerShell || !viaCmd) assert.match(stopCommand, /^powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ".*home dir.*session-hub-hook\.ps1" stop$/);
    assert.equal(!forcedPowerShell || !viaCmd, true, 'CLAUDE_HUB_HOOK_RUNNER=powershell must give PowerShell commands');
    for (const f of ['session-hub-hook.ps1', 'session-hub-hook.js'].concat(viaCmd ? ['session-hub-hook.cmd'] : [])) assert.ok(fs.existsSync(path.join(scriptsDir, f)), f + ' deployed');
    // Run the deployed hook for real: an auto-dispatched session refuses the question tool (exit 2, reason on stderr).
    const askEnv = { ...process.env, AI_HUB_NO_CHOICE: '1', AI_HUB_NO_CHOICE_REASON: 'e2e-refused' };
    for (const k of ['CLAUDE_HUB_SESSION_ID', 'CLAUDE_HUB_PORT', 'CLAUDE_HUB_TOKEN', 'AI_HUB_NO_CHOICE_TOOLS']) delete askEnv[k];
    const askInput = JSON.stringify({ tool_name: 'AskUserQuestion' });
    const runHook = (file, args, verbatim) => require('child_process').spawnSync(file, args, { input: askInput, env: askEnv, encoding: 'utf8', windowsHide: true, timeout: 30000, windowsVerbatimArguments: !!verbatim });
    const ps1Run = runHook('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(scriptsDir, 'session-hub-hook.ps1'), 'ask-gate']);
    assert.equal(ps1Run.status, 2, 'deployed .ps1 runs: ' + ps1Run.stderr);
    if (viaCmd) {
      const cmdRun = viaPsNative
        ? runHook('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', stopCommand.replace(/ stop; exit/, ' ask-gate; exit')])
        : runHook(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${stopCommand.replace(/ stop$/, ' ask-gate').replace(/\\\\/g, '\\')}"`], true);
      assert.equal(cmdRun.status, 2, 'deployed .cmd runs through the Hub Electron: ' + cmdRun.stderr);
      assert.match(cmdRun.stderr, /e2e-refused/);
    }
    assert.equal(settings.permissionMode, undefined);
    assert.equal(settings.statusLine, undefined, 'no Node on PATH, so no status line is registered');
    report.checks.push(`Hooks deployed as ${viaCmd ? `the Hub Electron launcher (.cmd via ${viaPsNative ? 'PowerShell' : 'bash'} form, with .js and .ps1 alongside)` : 'PowerShell commands'} (path with a space) and run for real; global permission mode untouched; no Node-dependent status line`);

    if (kinds) {
      // 首页按钮写在页面骨架里、一打开就显示，点击处理要等主界面脚本加载到后面才挂上（renderer.js createHomeWorkbench）；
      // 机器慢时这段窗口里点下去没反应（2026-12-04 公开库便携包 E2E 偶发「new session form」超时）。表单没出来就隔 3 秒再点，最多 40 秒。
      {
        const deadline = Date.now() + 40000;
        let opened = false;
        const launcherOpen = `(()=>{const m=document.querySelector('#new-session-menu');return !!m&&!m.hidden&&getComputedStyle(m).display!=='none'})()`;
        while (!opened && Date.now() < deadline) {
          // 启动中心已经在开（上一次点上了、只是表单还没画出来）就只等不点，免得第二下把它关掉。
          if (!(await cdp.eval(launcherOpen).catch(() => false))) await click('#home-create-session').catch(() => {});
          try { await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'new session form', 3000); opened = true; } catch { /* 再点一次 */ }
        }
        if (!opened) throw new Error('Timeout: new session form');
      }
      const offered = await cdp.eval('[...document.querySelectorAll(".new-session-option[data-kind]")].map(b => b.dataset.kind)');
      // The existing DeepSeek launch control keeps its DOM selector while the
      // controller routes it to DSH. Display order depends on CLI detection.
      // CodeAgent-Lite 是 CodeAgent 的轻量入口，跟随本体出现（core/distribution.js），按本体计。
      const normalized = [...new Set(offered.map(kind => kind === 'deepseek' && kinds.includes('deepseek-acp') && !kinds.includes('deepseek') ? 'deepseek-acp' : kind === 'codeagent-lite' ? 'codeagent' : kind))];
      assert.deepEqual(normalized.slice().sort(), kinds.slice().sort(), 'launch center offers only the allowed kinds');
      assert.equal(await cdp.eval(`!!document.querySelector('[data-launch-intent="resume"]')`), kinds.some(k => ['claude', 'codex', 'gemini', 'deepseek', 'kimi', 'codeagent'].includes(k)), 'resume entry follows kinds that can resume (CodeAgent: global resume since 1.6.457)');
      if (marker.features && marker.features.quotaBar === false) assert.equal(await cdp.eval('!!document.getElementById("rail-usage")'), false, 'no quota strip');
      if (marker.target === 'company') {
        assert.ok(await railHas(cdp, 'btn-rail-accounts'), 'company accounts entry is visible');
        await click('.new-session-option[data-kind="codeagent"]');
        await until('document.getElementById("new-session-submit").textContent === "查看安装说明" && document.getElementById("new-session-codeagent-account-note").textContent.includes("未安装")', 'missing installation is shown before creation');
        await click('#new-session-submit');
        await until('document.querySelector("#codeagent-install-guide")?.open', 'bundled install guide opens inside Hub');
        // 打开说明会再扫安装位置。等这次扫描给出结果，避免账号页只读到扫描前的旧状态。
        const scanStart = Date.now();
        await until(`document.querySelector('#codeagent-install-guide [role=status]')?.textContent.includes('没找到 CodeAgent')`,
          'installation scan confirms missing CodeAgent in the clean home', 60000);
        report.installScanWaitMs = Date.now() - scanStart;
        assert.equal(await cdp.eval('sessions.size'), 0);
        await shot('02-company-missing-cli-guidance');
        await click('#codeagent-install-guide .company-api-close');
        // 关安装说明只关它自己，启动中心和已选配置保留（rsi-t #8）；再用启动中心自己的关闭按钮收起。
        await until('!document.querySelector("#codeagent-install-guide") && document.getElementById("new-session-submit").getBoundingClientRect().width > 0', 'guide closes, launch form stays');
        await click('#new-session-close');
        await until('!document.getElementById("new-session-submit").getBoundingClientRect().width', 'launch form is closed');
        const accountsStart = Date.now();
        await rail('btn-rail-accounts');
        // 提示和安装入口由同一轮渲染生成，必须在可见账号页的同一帧同时成立。
        await until(`(() => {
          const page = document.getElementById('codeagent-accounts-page');
          return !!page && !page.hidden && !!page.querySelector('[data-ca=install-guide]') &&
            page.textContent.includes('未检测到 CodeAgent');
        })()`, 'clean company accounts page shows missing CodeAgent and installation guidance', 60000);
        report.accountsWaitMs = Date.now() - accountsStart;
        assert.ok(await cdp.eval('document.getElementById("account-page").hidden'), 'the home account center stays hidden');
        assert.equal(await cdp.eval('document.querySelectorAll("#codeagent-accounts-page [data-ca=login]:not(:disabled),#codeagent-accounts-page [data-ca=session]:not(:disabled)").length'), 0, 'missing CLI cannot launch login or create sessions');
        await shot('03-company-accounts-empty');
        await rail('btn-home');
        await until('document.getElementById("codeagent-accounts-page").hidden', 'returning home closes the company account page');
        assert.equal(await cdp.eval('sessions.size'), 0);
        report.checks.push('Missing CLI routes launch and account actions to the bundled guide, offers no login/session action, and creates no session; navigation closes the page');
        assert.ok(hub.log().some(line => line.includes('hook server listening')), 'hook listener must start');
        report.passed = true;
        return;
      }
      if (marker.features && marker.features.accounts === false) assert.equal(await railHas(cdp, 'btn-rail-accounts'), false, 'accounts entry hidden for other editions');
      await click(`.new-session-option[data-kind="${kinds[0]}"]`);
      await click('#new-session-submit');
      await until('document.querySelector("#new-session-error")?.innerText.includes("未找到")', 'missing CLI message');
      assert.equal(await cdp.eval('sessions.size'), 0);
      await shot('02-trimmed-launch-center');
      report.checks.push(`Launch center offers only ${kinds.join(', ')}; creating one without its CLI shows "未找到" and starts nothing; quota strip and accounts entry follow the edition switches`);
      assert.ok(hub.log().some(line => line.includes('hook server listening')), 'hook listener must start');
      report.passed = true;
      return;
    }
    // A missing CLI stays in the form with guidance and creates nothing.
    await click('#home-create-session');
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'new session form');
    await click('.new-session-option[data-kind="claude"]');
    await click('#new-session-submit');
    await until('document.querySelector("#new-session-error")?.innerText.includes("未找到")', 'missing CLI message');
    assert.equal(await cdp.eval('sessions.size'), 0);
    await shot('02-missing-cli');
    report.checks.push('Creating a Claude session without the CLI shows "未找到 Claude Code CLI" and starts nothing');
    await click('#new-session-cancel');

    // Install the stand-in CLI into the fake HOME, then let the page re-detect it.
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.copyFileSync(path.resolve('tests/fixtures/fake-claude.ps1'), path.join(fakeBin, 'fake-claude.ps1'));
    fs.writeFileSync(path.join(fakeBin, 'claude.cmd'), '@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0fake-claude.ps1" %*\r\n');
    await openSetup();
    await click('#community-refresh');
    await until('document.querySelector(\'.community-provider[data-provider="claude"]\')?.dataset.installed === "1"', 'Claude detected');
    await rail('btn-home');

    await click('#home-create-session');
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'new session form again');
    await click('.new-session-option[data-kind="claude"]');
    await click('#new-session-submit');
    await until('[...sessions.values()].some(s => s.kind === "claude")', 'Claude session created');
    const id = await cdp.eval('[...sessions.values()].find(s => s.kind === "claude").id');
    const trace = path.join(home, 'fake-claude-trace.log');
    const traceText = () => { try { return fs.readFileSync(trace, 'utf8'); } catch { return ''; } };
    for (let i = 0; i < 150 && !traceText().includes('SessionStart exit=0'); i++) await sleep(200);
    assert.match(traceText(), /SessionStart exit=0/, 'the CLI ran the deployed SessionStart hook');

    const composer = `.floating-input-bar[data-session-id="${id}"]`;
    await until(`document.querySelector(${JSON.stringify(composer + ' .floating-input-box')})`, 'composer ready');
    await click(composer + ' .floating-input-box');
    await cdp.send('Input.insertText', { text: '社区版端到端 hello' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    for (let i = 0; i < 200 && !traceText().includes('Stop exit=0'); i++) await sleep(200);
    assert.match(traceText(), /prompt: 社区版端到端 hello/, 'the prompt reached the CLI through the PTY');
    assert.match(traceText(), /UserPromptSubmit exit=0[\s\S]*Stop exit=0/, 'prompt and stop hooks ran');
    await until(`(async()=>String(await ipcRenderer.invoke("get-ring-buffer",${JSON.stringify(id)})).includes("FAKE-REPLY: 社区版端到端 hello"))()`, 'reply on the terminal');
    await until(`document.querySelector(${JSON.stringify(composer)})?.innerText.includes("完成")`, 'composer shows the turn completed');
    await shot('03-reply');
    report.checks.push('Prompt typed and sent with the keyboard reaches the CLI in the PTY; UserPromptSubmit and Stop hooks relay through PowerShell; the composer shows the turn completed');
    report.hookTrace = traceText().split(/\r?\n/).filter(Boolean);

    // Suspend, then open it again from the sidebar with the mouse: the Hub must resume the same
    // native session. v0.3.0/v0.4.0 failed here ("isAgentLeague is not defined") for every session.
    const q = JSON.stringify(id);
    const native = await cdp.eval(`sessions.get(${q}).ccSessionId`);
    const suspended = await cdp.eval(`ipcRenderer.invoke('suspend-session', { sessionId: ${q} })`);
    assert.equal(suspended && suspended.ok, true, 'suspend: ' + JSON.stringify(suspended));
    await until(`sessions.get(${q})?.status === 'dormant'`, 'session dormant');
    const startsBefore = (traceText().match(/SessionStart exit=0/g) || []).length;
    await click(`.session-item[data-session-id="${id}"]`);
    await until(`sessions.get(${q})?.status !== 'dormant' || document.body.innerText.includes('会话恢复失败')`, 'wake attempt');
    assert.equal(await cdp.eval(`document.body.innerText.includes('会话恢复失败')`), false, 'resume must not fail');
    for (let i = 0; i < 150 && (traceText().match(/SessionStart exit=0/g) || []).length <= startsBefore; i++) await sleep(200);
    assert.ok((traceText().match(/SessionStart exit=0/g) || []).length > startsBefore, 'the CLI started again on wake');
    assert.equal(await cdp.eval(`sessions.get(${q}).ccSessionId`), native, 'resumed the same native session');
    await shot('04-resumed');
    report.checks.push('Suspended and reopened from the sidebar: the CLI restarts with the same native session and no resume error');

    assert.ok(hub.log().some(line => line.includes('hook server listening')), 'hook listener must start');
    report.passed = true;
  } catch (error) {
    report.error = error.stack;
    if (cdp) {
      await shot('failure').catch(() => {});
      fs.writeFileSync(path.join(out, 'failure-dom.txt'), String(await cdp.eval('document.body.innerText').catch(() => '')));
    }
    throw error;
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    let teardownError;
    if (hub) {
      try { report.teardown = await gracefulQuit(hub); }
      catch (error) { teardownError = error; report.teardownError = error.stack; report.passed = false; }
      fs.writeFileSync(path.join(out, 'hub.log'), hub.log().join('\n'));
      if (report.error || teardownError) console.error(hub.log().slice(-40).join('\n'));
    }
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    // Functional success cannot waive a native access violation at shutdown.
    // Keep packaged smoke as strict as the team-skill and launcher contracts.
    if (teardownError) throw teardownError;
  }
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
