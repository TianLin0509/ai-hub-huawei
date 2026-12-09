'use strict';
// 自有 API 用户真实路径（2026-12-09 稳定性攻坚 P2），隔离 Hub（隐藏窗口、全新数据目录、独立 CDP 端口），真模型：
//   全新用户 → 设置 →「自有 API」→ 选工具 → 填接口地址 / Key / 模型 →「测试连接」→ 保存
//   → 启动中心新建会话（默认就是自有接口卡）→ 发一句 → 界面上看到正确回答。记首答秒数。
// 可选 --errors：同一弹窗里逐个造错误形态（错 Key、地址不可达、模型名不对、地址多一级），每种截图并核对有人话原因。
//
// 用法（Key 只从环境变量或文件读进内存，不写进任何产物；日志里出现就替换成 <KEY>）：
//   OWN_API_KEY_FILE=<key 文件> 或 OWN_API_KEY=<key>（没给时用 DEEPSEEK_API_KEY）
//   node tests/e2e-own-api-real-cdp.js --kind codex|claude [--base <地址>] [--model <模型>] [--wire chat|responses] [--repeat N] [--errors] [--out <目录>]
//   默认：codex → https://api.deepseek.com/v1 + chat 协议；claude → https://api.deepseek.com/anthropic（Anthropic 格式）；模型 deepseek-chat。
// 需要本机装有对应 CLI（claude / codex）和 node。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const argv = process.argv.slice(2);
const opt = name => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : undefined; };
const flag = name => argv.includes('--' + name);
const KIND = opt('kind') || 'codex';
const BASE = opt('base') || (KIND === 'claude' ? 'https://api.deepseek.com/anthropic' : 'https://api.deepseek.com/v1');
const MODEL = opt('model') || 'deepseek-chat';
const WIRE = opt('wire') || 'chat';
const REPEAT = Math.max(1, Number(opt('repeat')) || 1);
const ERRORS = flag('errors');
const KEY = (process.env.OWN_API_KEY_FILE ? fs.readFileSync(process.env.OWN_API_KEY_FILE, 'utf8') : process.env.OWN_API_KEY || process.env.DEEPSEEK_API_KEY || '').trim();
assert.ok(KEY, '需要 OWN_API_KEY_FILE / OWN_API_KEY / DEEPSEEK_API_KEY');
const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
const out = path.resolve(opt('out') || process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/own-api-real');
const scrub = text => String(text ?? '').split(KEY).join('<KEY>');

function freePort() {
  return new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => {
    const port = server.address().port; server.close(() => resolve(port));
  }); });
}
function whichDir(name) {
  for (const dir of String(process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    for (const ext of ['.exe', '.cmd', '']) { if (dir && fs.existsSync(path.join(dir, name + ext))) return dir; }
  }
  return null;
}

// 错误形态：每种给一份表单值，和「人话原因」应包含的关键词（任一命中即可）。
const ERROR_CASES = [
  { id: 'bad-key', name: '错误 Key', form: { baseURL: BASE, apiKey: 'wrong-key-for-e2e-000000', model: MODEL }, expect: /key 无效/ },
  { id: 'unreachable', name: '网络不通（地址不可达）', form: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'e2e-fake', model: MODEL }, expect: /连不上/ },
  { id: 'bad-model', name: '模型名不对', form: { baseURL: BASE, apiKey: KEY, model: 'deepseek-no-such-model-e2e' }, expect: /模型|已改选/ },
  { id: 'bad-path', name: '地址多一级（/v1/v1）', form: { baseURL: KIND === 'claude' ? BASE + '/v1/v1' : BASE.replace(/\/v1$/, '') + '/v1/v1', apiKey: KEY, model: MODEL }, expect: /地址|\/v1/ },
  { id: 'wrong-path', name: '地址路径写错（/api）', form: { baseURL: new URL(BASE).origin + '/api', apiKey: KEY, model: MODEL }, expect: /地址不对.*例如/ },
];

async function runOnce(index) {
  const run = { index, kind: KIND, ok: false, step: 'launch', checks: [], screenshots: [], errors: [] };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-own-api-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), claudeDir = path.join(root, 'claude');
  for (const dir of [home, data, claudeDir, path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local')]) fs.mkdirSync(dir, { recursive: true });
  // Claude Code 首次启动的选主题 / 信任目录引导和真实新用户无关（那是 Claude Code 自己的），预先跳过。
  fs.writeFileSync(path.join(claudeDir, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'light', bypassPermissionsModeAccepted: true, numStartups: 5 }));
  const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  const cliDirs = [KIND, 'node'].map(whichDir);
  assert.ok(cliDirs.every(Boolean), `${KIND} and node must be installed`);
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'PATH';
  const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'), CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: claudeDir,
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), AI_HUB_CODEAGENT_SERVE: '0',
    [pathKey]: [...new Set(cliDirs), system, path.join(system, 'WindowsPowerShell/v1.0')].join(';'),
    ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '',
    HUB_CODEX_API_KEY: '', HUB_CLAUDE_API_KEY: '', AI_HUB_TOKEN_PLAN_KEY: '', AI_HUB_DSH_CLI_ROOT: '' };
  let hub, cdp;
  const check = (name, value) => { run.checks.push({ name, ok: !!value }); assert.ok(value, name); };
  async function until(expression, label, timeout = 30000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await cdp.eval(expression).catch(() => false)) return; await sleep(150); }
    throw new Error('Timeout: ' + label);
  }
  async function click(selector) {
    const point = await cdp.eval(`(() => {const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing control '+${JSON.stringify(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('Hidden control '+${JSON.stringify(selector)});return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  async function fill(name, text) {
    const sel = `#company-api-dialog form [name="${name}"]`;
    await click(sel);
    await cdp.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});e.select();})()`);
    if (text) await cdp.send('Input.insertText', { text }); else await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
  }
  async function shot(name) {
    await sleep(300);
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, `${stamp}-ownapi-${KIND}-r${index}-${name}-p24.png`);
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    run.screenshots.push(file);
  }
  const statusText = () => cdp.eval('document.querySelector("#company-api-dialog form [role=status]")?.textContent || ""');
  // 测试连接：点下即有反馈（按钮禁用 + 状态行在做哪步），最终落到终态（通过 / 没通过）。返回 { ms, text, progressSeen }。
  async function testConnection(label) {
    const t0 = Date.now();
    await click('#company-api-dialog [data-api-action="own-test"]');
    let progressSeen = '';
    for (let i = 0; i < 20 && !progressSeen; i++) { const s = await statusText(); if (/正在测试/.test(s)) progressSeen = s; else await sleep(50); }
    await until('(()=>{const s=document.querySelector("#company-api-dialog form [role=status]")?.textContent||"";const b=document.querySelector("#company-api-dialog [data-api-action=own-test]");return /^(连接正常|测试没通过|模型列表能读到|这个接口不提供模型列表|对话测试)/.test(s)&&b&&!b.disabled})()', 'test terminal ' + label, 180000);
    return { ms: Date.now() - t0, text: scrub(await statusText()), progressSeen: !!progressSeen };
  }
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'own-api-' + KIND, windowMode: 'hidden', extraEnv: env,
      ...(process.env.HUB_E2E_EXE ? { executablePath: process.env.HUB_E2E_EXE } : {}) });
    for (const end = Date.now() + 90000; !cdp;) {
      try { cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url)); }
      catch (error) { if (Date.now() > end) throw error; await sleep(1000); }
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    run.step = 'open-settings';
    // 真实路径：左下「设置」→ 选项里「设置」→ 常规页「自有 API · 配置接口」。
    await until('!!document.getElementById("btn-options") && !!window.__companyApiOpen', 'hub ready', 60000);
    await sleep(1500);
    let viaClicks = true;
    try {
      await click('#btn-options');
      await until('!!document.getElementById("options-settings") && document.getElementById("options-settings").getClientRects().length>0', 'options menu', 5000);
      await click('#options-settings');
      await until('!!document.getElementById("company-api-settings-open") && document.getElementById("company-api-settings-open").getClientRects().length>0', 'settings entry', 10000);
      await click('#company-api-settings-open');
      await until('!!document.querySelector("#company-api-dialog")', 'dialog', 10000);
    } catch (error) {
      viaClicks = false; run.openFallback = String(error.message);
      await cdp.eval('window.__companyApiOpen && window.__companyApiOpen()');
      await until('!!document.querySelector("#company-api-dialog")', 'dialog', 10000);
    }
    run.openedViaClicks = viaClicks;
    run.step = 'pick-tool';
    await click(`#company-api-dialog [data-api-kind="${KIND}"]`);
    await until(`document.querySelector('#company-api-dialog [data-api-kind="${KIND}"]')?.getAttribute('aria-pressed')==='true'`, 'tool tab');
    if (!await cdp.eval('!!document.querySelector("#company-api-dialog form[data-api-form] [name=baseURL]")')) await click('#company-api-dialog [data-api-mode="own"]');
    await until('!!document.querySelector("#company-api-dialog form[data-api-form] [name=baseURL]")', 'own form');
    if (KIND === 'codex') await cdp.eval(`(()=>{const s=document.querySelector('#company-api-dialog [name=wireApi]');s.value=${JSON.stringify(WIRE)};s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await shot('01-dialog');

    if (ERRORS) {
      run.step = 'error-shapes';
      for (const c of ERROR_CASES) {
        for (const [k, v] of Object.entries(c.form)) await fill(k, v);
        const r = await testConnection(c.id);
        await shot('err-' + c.id);
        const passed = /^连接正常/.test(r.text);
        run.errors.push({ id: c.id, name: c.name, ms: r.ms, progressSeen: r.progressSeen, text: r.text, humanReason: c.expect.test(r.text), passedInstead: passed });
      }
    }

    run.step = 'test-connection';
    await fill('baseURL', BASE); await fill('apiKey', KEY); await fill('model', MODEL);
    const t = await testConnection('final');
    run.test = t;
    await shot('02-tested');
    check('测试连接通过：' + t.text.slice(0, 120), /^连接正常/.test(t.text));
    run.step = 'save';
    await click('#company-api-dialog [type="submit"]');
    await until('/已保存/.test(document.querySelector("#company-api-dialog form [role=status]")?.textContent||"")', 'saved', 20000);
    const saved = JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8'));
    run.savedBackend = saved.providers?.[KIND]?.backend;
    check('配置文件里没有明文 Key', !fs.readFileSync(path.join(data, 'config.json'), 'utf8').includes(KEY));
    await click('#company-api-dialog [data-api-action="close"]');
    await sleep(500);
    // 从设置里点进来的，关掉后回到设置页；再关设置回主页。
    if (await cdp.eval('!!document.getElementById("config-modal") && !document.getElementById("config-modal").classList.contains("hidden")')) await click('#config-close');
    await sleep(500);

    run.step = 'new-session';
    // 点「新建会话」；刚关完弹窗的第一下偶尔被吞，没打开就再点（最多 4 次）。
    for (let i = 0; i < 4; i++) {
      await click('#btn-new');
      try { await until('getComputedStyle(document.getElementById("new-session-menu")).display !== "none"', 'launch center', 5000); run.newClicks = i + 1; break; }
      catch (error) { if (i === 3) throw error; }
    }
    const optKind = KIND === 'deepseek-acp' ? 'deepseek' : KIND;
    await until(`document.querySelector('.new-session-option[data-kind="${optKind}"]')?.dataset.installed === '1'`, KIND + ' detected', 30000);
    await click(`.new-session-option[data-kind="${optKind}"]`);
    await until('!!document.querySelector("#new-session-model-cards .session-model-card[aria-checked=true]")', 'model card', 20000);
    run.card = await cdp.eval('(()=>{const c=document.querySelector("#new-session-model-cards .session-model-card[aria-checked=true]");return c?{id:c.dataset.modelCard,source:c.dataset.source,state:c.dataset.state,text:c.innerText.slice(0,80)}:null})()');
    await shot('03-launch');
    // 自有接口在启动中心显示为「自有接口」卡（source=own），或按接口源登记的网关卡（gw@源:模型，文字写明「自有接口」）。
    check('启动中心默认选中自有接口的模型卡', (run.card?.source === 'own' || (run.card?.source === 'gateway' && /自有接口/.test(run.card.text))) && run.card.text.includes(MODEL));
    await click('#new-session-submit');
    await until('getComputedStyle(document.getElementById("new-session-menu")).display === "none"', 'session created', 60000);
    await until(`(()=>{const b=document.querySelector('#terminal-panel .floating-input-box');return b&&b.offsetParent!==null})()`, 'composer visible', 60000);
    run.step = 'send';
    await sleep(3000);
    await click('#terminal-panel .floating-input-box');
    await cdp.send('Input.insertText', { text: '请计算 37+48，只回复一行：OWN_ANS_ 后面紧跟结果数字，不要调用任何工具。' });
    const sentAt = Date.now();
    await click('#terminal-panel .floating-input-send');
    run.step = 'answer';
    let answered = false;
    const aEnd = Date.now() + 240000;
    while (Date.now() < aEnd && !answered) { answered = await cdp.eval('/OWN_ANS_\\s*85/.test(document.body.innerText)').catch(() => false); if (!answered) await sleep(500); }
    run.firstAnswerSeconds = Math.round((Date.now() - sentAt) / 100) / 10;
    await shot('04-answer');
    if (!answered) run.screenText = scrub(await cdp.eval('document.querySelector("#terminal-panel")?.innerText.slice(-800) || ""').catch(() => ''));
    check('界面上看到真模型回答 OWN_ANS_85', answered);
    run.step = 'done';
    run.ok = true;
  } catch (error) {
    run.error = scrub(error.message).slice(0, 400);
    if (cdp) await shot('failure').catch(() => {});
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    if (hub) {
      fs.writeFileSync(path.join(out, `${stamp}-ownapi-${KIND}-r${index}-hub-p24.log`), scrub(hub.log().join('\n')));
      try { run.exit = (await gracefulQuit(hub))?.exitCode; } catch (error) { run.teardownError = String(error.message).slice(0, 200); }
      finally { hub.child.stdout?.destroy(); hub.child.stderr?.destroy(); }
    }
    run.plainKeyFiles = [];
    const scan = dir => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const f = path.join(dir, e.name);
      if (e.isDirectory()) scan(f); else { try { if (fs.statSync(f).size < 50e6 && fs.readFileSync(f).includes(KEY)) run.plainKeyFiles.push(path.relative(root, f)); } catch { /* 占用中 */ } } } };
    try { scan(root); } catch { /* ignore */ }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 留给系统清理 */ }
  }
  return run;
}

(async () => {
  delete process.env.ELECTRON_RUN_AS_NODE;
  fs.mkdirSync(out, { recursive: true });
  const runs = [];
  for (let i = 1; i <= REPEAT; i++) {
    const r = await runOnce(i);
    runs.push(r);
    console.log(JSON.stringify({ run: i, ok: r.ok, step: r.step, firstAnswerSeconds: r.firstAnswerSeconds, testMs: r.test?.ms, card: r.card?.source, error: r.error, errors: r.errors.map(e => ({ id: e.id, ok: e.humanReason, ms: e.ms, text: e.text.slice(0, 160) })) }));
  }
  const secs = runs.filter(r => r.ok).map(r => r.firstAnswerSeconds).sort((a, b) => a - b);
  const summary = { kind: KIND, base: BASE, model: MODEL, wire: KIND === 'codex' ? WIRE : undefined, total: runs.length, success: runs.filter(r => r.ok).length,
    firstAnswerMedian: secs.length ? secs[Math.floor(secs.length / 2)] : null, firstAnswerMax: secs.length ? secs[secs.length - 1] : null,
    failures: runs.filter(r => !r.ok).map(r => ({ index: r.index, step: r.step, error: r.error })), runs };
  const file = path.join(out, `${stamp}-ownapi-${KIND}-summary-p24.json`);
  fs.writeFileSync(file, JSON.stringify(summary, null, 2));
  console.log(`SUMMARY ${KIND}: ${summary.success}/${summary.total} ok, median ${summary.firstAnswerMedian}s, max ${summary.firstAnswerMax}s -> ${file}`);
  if (summary.success !== summary.total) process.exitCode = 1;
})().catch(error => { console.error(scrub(error.stack)); process.exitCode = 1; });
