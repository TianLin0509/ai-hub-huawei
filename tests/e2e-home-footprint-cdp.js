'use strict';
// Windows，假 home，不访问模型。保留空的 AppData 模拟 Windows 已有的用户目录。
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const port = () => new Promise(resolve => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
async function until(fn, label) {
  for (const end = Date.now() + 90000; Date.now() < end;) {
    if (await fn()) return;
    await _waitMs(200);
  }
  throw Error('Timeout: ' + label);
}
async function check(old) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-home-check-'));
  const data = path.join(home, '.hub-test-data'), legacy = path.join(home, 'Workspaces');
  const bin = path.join(home, 'AppData', 'Roaming', 'npm'), system = path.join(process.env.SystemRoot, 'System32');
  const dir = path.join(home, '.claude'), settings = path.join(dir, 'settings.json');
  const file = path.join(legacy, 'README.md');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(home, 'AppData', 'Local'), { recursive: true });
  if (old) {
    fs.mkdirSync(legacy); fs.writeFileSync(file, 'existing project');
    fs.mkdirSync(dir); fs.writeFileSync(settings, JSON.stringify({ theme: 'dark', language: 'Chinese' }));
  }
  const before = fs.readdirSync(home);
  const env = {
    USERPROFILE: home, HOME: home, CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    APPDATA: path.dirname(bin), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(home, '.cac'), AI_HUB_CLI_TOOLS_DIR: path.join(data, 'tools'),
    HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_AGENT_RUNTIME: 'pty',
    PATH: [bin, system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
  };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await port(), windowMode: 'hidden', extraEnv: env,
      label: 'home-footprint', entryPath: path.resolve(__dirname, 'fixtures/home-workspace-boot.js') });
    c = await connectFirstPage(hub);
    const invoke = (channel, arg = {}) => c.eval("require('electron').ipcRenderer.invoke(" + JSON.stringify(channel) + ',' + JSON.stringify(arg) + ')', { timeoutMs: 60000 });
    await until(() => c.eval('typeof sessions !== "undefined"').catch(() => false), 'renderer');
    const root = await invoke('workspace:work-root');
    const boot = fs.readdirSync(home);
    await _waitMs(11200);
    const watched = fs.readdirSync(home);
    const workspace = await invoke('workspace:default');
    console.log(JSON.stringify({ old, before, boot, watched, afterDefault: fs.readdirSync(home), flat: root.flat,
      workspace: path.relative(home, workspace.path), cac: fs.readdirSync(path.join(home, '.cac')) }));
    assert.equal(root.flat, true);
    assert.equal(root.root, old ? legacy : path.join(data, 'workspaces', 'user'));
    assert.equal(workspace.path, root.root);
    for (const listing of [boot, watched, fs.readdirSync(home)]) {
      for (const name of ['.claude', 'Workspaces']) assert.equal(listing.includes(name), old, name);
      for (const name of before) assert.ok(listing.includes(name), name);
    }
    if (old) {
      assert.equal(fs.readFileSync(file, 'utf8'), 'existing project');
      const config = JSON.parse(fs.readFileSync(settings, 'utf8'));
      assert.equal(config.theme, 'dark'); assert.equal(config.language, 'Chinese');
      assert.ok(config.hooks.Stop.length);
      return;
    }
    const missing = '未找到 Claude Code CLI。请到 Token 页「部门 API」安装 claude，装好后点「重新检测」，可以沿用本机 CLI 配置，也可在设置 → 自有 API 填写接口。';
    const added = [path.join(home, '附加 目录'), 'relative-tools'];
    for (const d of added) fs.mkdirSync(path.resolve(workspace.path, d));
    const request = { kind: 'claude', opts: { cwd: workspace.path, addDirs: added, title: '工作目录验收', mcpProfile: 'none' } };
    await assert.rejects(invoke('create-session', request), e => String(e.message).includes(missing));
    assert.equal(await c.eval('sessions.size'), 0);
    assert.ok(!fs.existsSync(dir));
    console.log('Missing CLI: original provider message, no session or .claude');
    fs.copyFileSync(path.join(__dirname, 'fixtures/fake-claude.ps1'), path.join(bin, 'fake-claude.ps1'));
    fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0fake-claude.ps1" %*\r\n');
    const created = await invoke('create-session', request);
    assert.ok(created.id, 'session id');
    assert.ok(JSON.parse(fs.readFileSync(settings, 'utf8')).hooks.Stop.length);
    const { projects } = JSON.parse(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8'));
    for (const d of [workspace.path, ...added, path.join(data, 'transcripts'), path.join(data, 'orchestration', 'project-briefs')]) {
      const key = path.resolve(workspace.path, d).replace(/\\/g, '/');
      assert.equal(projects[key]?.hasTrustDialogAccepted, true, 'first launch missing trust: ' + key);
    }
    console.log('First install: trusted cwd, explicit absolute and relative add-dir, transcripts and project briefs');
    console.log('Installation scan negative, session resolved claude.cmd and deployed Stop');
    const trace = () => { try { return fs.readFileSync(path.join(home, 'fake-claude-trace.log'), 'utf8'); } catch { return ''; } };
    try { await until(() => trace().includes('SessionStart exit=0'), 'SessionStart'); }
    catch (error) {
      console.error('Terminal:', String(await invoke('get-ring-buffer', created.id)).slice(-650), trace().slice(-200));
      throw error;
    }
    const composer = '.floating-input-bar[data-session-id="' + created.id + '"]';
    const selector = JSON.stringify(composer + ' .floating-input-box');
    await until(() => c.eval('!!document.querySelector(' + selector + ')'), 'composer');
    await c.eval('document.querySelector(' + selector + ').focus()');
    await c.send('Input.insertText', { text: '检查工作目录' });
    for (const type of ['keyDown','keyUp']) await c.send('Input.dispatchKeyEvent', { type, key:'Enter', code:'Enter', windowsVirtualKeyCode:13 });
    await until(() => trace().includes('Stop exit=0'), 'Stop');
    await until(() => c.eval('document.querySelector(' + JSON.stringify(composer) + ')?.innerText.includes("完成")'), 'completed in renderer');
    assert.match(trace(), /UserPromptSubmit exit=0[\s\S]*Stop exit=0/);
    console.log('SessionStart + UserPromptSubmit + Stop + UI completed');
  } catch (err) {
    console.error('home probe failed', old, err.message, hub?.log().filter(x => /error|failed|hook server|claude-hooks/i.test(x)).slice(-5).join('\n').slice(-650));
    throw err;
  } finally {
    await c?.close();
    if (hub) await gracefulQuit(hub, { timeoutMs: 60000 });
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}
(async () => {
  for (const key of Object.keys(process.env)) {
    if (!/^(SystemRoot|windir|ComSpec|PATHEXT|USERNAME|USERDOMAIN|PSModulePath|TEMP|TMP|OS|PROCESSOR_ARCHITECTURE|ProgramFiles(?:\(x86\))?|ProgramData|SystemDrive|NUMBER_OF_PROCESSORS)$/i.test(key)) delete process.env[key];
  }
  const system = path.join(process.env.SystemRoot, 'System32');
  process.env.PATH = [system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';');
  for (const old of [false, true]) await check(old);
})().catch(e => { console.error(e.stack); process.exitCode = 1; });
