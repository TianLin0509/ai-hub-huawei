'use strict';
// 启动中心「记住上次选择」端到端（2026-12-02）：全新数据目录、隔离 Hub、无头 CDP、替身 Claude CLI。
// 改模型那一组与权限模式 → 建会话 → 重开启动中心、再整个重启 Hub，都应沿用上次的选择。不连任何 AI 服务。
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/launch-remember-gui');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub launch remember '));
  const home = path.join(root, 'home dir');
  const data = path.join(root, 'data');
  const fakeBin = path.join(home, 'fake-bin');
  for (const dir of [home, data, out, fakeBin, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.resolve('tests/fixtures/fake-claude.ps1'), path.join(fakeBin, 'fake-claude.ps1'));
  fs.writeFileSync(path.join(fakeBin, 'claude.cmd'), '@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0fake-claude.ps1" %*\r\n');
  // 替身 Codex（tests/fixtures/fake-codex.ps1）：只记下 Hub 传的启动参数，看权限模式有没有到 CLI。
  fs.copyFileSync(path.resolve('tests/fixtures/fake-codex.ps1'), path.join(fakeBin, 'fake-codex.ps1'));
  fs.writeFileSync(path.join(fakeBin, 'codex.cmd'), '@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0fake-codex.ps1" %*\r\n');
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    [pathKey]: [fakeBin, system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const trace = path.join(home, 'fake-claude-trace.log');
  const traceText = () => { try { return fs.readFileSync(trace, 'utf8'); } catch { return ''; } };
  const modeLines = () => traceText().split(/\r?\n/).filter(line => line.startsWith('permission-mode:'));
  const report = { checks: [], root, providerNetworkTested: false };
  let hub;
  let cdp;
  const until = async (expression, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { try { if (await cdp.eval(expression)) return; } catch {} await sleep(200); }
    throw new Error('Timeout: ' + label);
  };
  const waitFor = async (predicate, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { if (predicate()) return; await sleep(200); }
    throw new Error('Timeout: ' + label);
  };
  async function click(selector) {
    const point = await cdp.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing '+${JSON.stringify(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('Hidden '+${JSON.stringify(selector)});return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  async function shot(name) {
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(image.data, 'base64'));
  }
  async function launch(label) {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label, extraEnv: env });
    cdp = await connectFirstPage(hub);
    await cdp.send('Runtime.evaluate', { expression: "localStorage.setItem('hub.launch.f1.advOpen','1')" }); // 本用例要点高级区控件：先展开「高级设置」（12-16 精简后默认收起）
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  }
  async function quit() {
    if (cdp) await cdp.close().catch(() => {});
    cdp = null;
    if (hub) { report.teardown = await gracefulQuit(hub); fs.writeFileSync(path.join(out, 'hub.log'), hub.log().join('\n')); }
    hub = null;
  }
  const permSeg = value => `.lcc-seg[data-for="new-session-permission"] [data-lcc-value="${value}"]`;
  const selected = 'document.getElementById("new-session-permission").value';
  async function pickPermission(value) {
    await expandMore();
    await until('document.getElementById("new-session-permission")?.getBoundingClientRect().width > 0', 'permission select visible', 15000);
    if (await cdp.eval(`!!document.querySelector(${JSON.stringify(permSeg(value))})?.getBoundingClientRect().width`)) { await click(permSeg(value)); return 'segment'; }
    await click('#new-session-permission');
    await until(`!!document.querySelector('.launch-select-option[data-value="${value}"]')`, 'permission dropdown open');
    await click(`.launch-select-option[data-value="${value}"]`);
    return 'dropdown';
  }
  // 2026-11-21 起账号、MCP、权限模式等次要项默认收在「更多选项」里（renderer/launch-more-options.js），先用鼠标点开。
  async function expandMore() {
    if (await cdp.eval('(()=>{const b=document.getElementById("new-session-more-toggle");return !!b&&!b.hidden&&b.getBoundingClientRect().width>0&&b.getAttribute("aria-expanded")!=="true"})()')) await click('#new-session-more-toggle');
  }
  async function openLauncher() {
    if (!(await cdp.eval('document.getElementById("home-create-session")?.getBoundingClientRect().width > 0'))) await click('#btn-home');
    await until('document.getElementById("home-create-session")?.getBoundingClientRect().width > 0', 'home visible');
    await click('#home-create-session');
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'launch center open');
    await click('.new-session-option[data-kind="claude"]');
    await until('!document.getElementById("new-session-permission-field").hidden', 'permission field shown for Claude');
    await expandMore();
  }

  async function pickSelect(id, value) {
    await expandMore();
    const seg = `.lcc-seg[data-for="${id}"] [data-lcc-value="${value}"]`;
    if (await cdp.eval(`!!document.querySelector(${JSON.stringify(seg)})?.getBoundingClientRect().width`)) { await click(seg); return 'segment'; }
    if (await cdp.eval(`document.getElementById(${JSON.stringify(id)})?.getBoundingClientRect().width > 0`)) {
      await click('#' + id);
      await sleep(300);
      if (await cdp.eval(`!!document.querySelector('.launch-select-option[data-value="${value}"]')`)) { await click(`.launch-select-option[data-value="${value}"]`); return 'dropdown'; }
    }
    await cdp.eval(`(()=>{const s=document.getElementById(${JSON.stringify(id)});s.value=${JSON.stringify(value)};s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    return 'native';
  }
  const fieldVisible = id => cdp.eval(`(()=>{const s=document.getElementById(${JSON.stringify(id)});const f=s&&s.closest('[id$="-field"]');return !!s&&!(f&&f.hidden)&&[...s.options].filter(o=>!o.disabled).length>1;})()`);
  const valueOf = id => cdp.eval(`document.getElementById(${JSON.stringify(id)}).value`);
  try {
    await launch('launch-remember');
    await until('[...document.querySelectorAll(".community-provider")].some(e => e.dataset.provider === "claude" && e.dataset.installed === "1") ', 'Claude detected');
    await openLauncher();
    if (await cdp.eval(`!!document.querySelector('[data-model-card="own"]')?.getBoundingClientRect().width`)) await click('[data-model-card="own"]');
    // 挑出这台环境里能改的模型那一组字段，每个改成「不是当前值」的另一档。
    const picks = {};
    for (const id of ['new-session-effort', 'new-session-mcp', 'new-session-model']) {
      if (!(await fieldVisible(id))) continue;
      const before = await valueOf(id);
      const target = await cdp.eval(`[...document.getElementById(${JSON.stringify(id)}).options].filter(o=>!o.disabled).map(o=>o.value).find(v=>v!==${JSON.stringify(before)})`);
      if (!target) continue;
      report[`picked_${id}`] = { before, target, via: await pickSelect(id, target) };
      await until(`document.getElementById(${JSON.stringify(id)}).value === ${JSON.stringify(target)}`, id + ' picked', 10000);
      picks[id] = target;
    }
    assert.ok(Object.keys(picks).length >= 1, '至少有一个模型那一组的字段可改');
    await pickSelect('new-session-permission', 'plan');
    await until(`document.getElementById("new-session-permission").value === "plan"`, 'permission plan picked', 10000);
    picks['new-session-permission'] = 'plan';
    await shot('01-picked');
    await click('#new-session-submit');
    await until('[...sessions.values()].some(s => s.kind === "claude")', 'Claude session created', 60000);
    report.checks.push('改了 ' + Object.entries(picks).map(([k, v]) => k.replace('new-session-', '') + '=' + v).join('、') + ' 后建会话');

    const verify = async label => {
      await openLauncher();
      await sleep(1500); // 等模型清单异步回来，确认不会被回落冲掉
      const seen = {};
      for (const id of Object.keys(picks)) seen[id] = await valueOf(id);
      report[`seen_${label}`] = seen;
      for (const [id, value] of Object.entries(picks)) assert.equal(seen[id], value, `${label}：${id} 应沿用上次的 ${value}`);
      await shot('02-' + label);
      await click('#new-session-cancel');
    };
    await verify('reopen');
    report.checks.push('关掉再打开启动中心：上次的选择全部沿用');
    await quit();
    await launch('launch-remember-2');
    await until('[...document.querySelectorAll(".community-provider")].some(e => e.dataset.provider === "claude" && e.dataset.installed === "1") ', 'Claude detected again', 60000);
    await verify('after-restart');
    report.checks.push('整个 Hub 重启后再打开启动中心：上次的选择仍沿用');
    report.ok = true;
  } catch (error) {
    report.error = String(error && error.stack || error);
    process.exitCode = 1;
  } finally {
    await quit().catch(() => {});
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  }
}

main();
