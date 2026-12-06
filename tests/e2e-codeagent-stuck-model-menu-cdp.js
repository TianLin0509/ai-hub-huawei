'use strict';
// Issue #176 隔离 Hub 实测：切模型回车后 CodeAgent 15 秒不回输入框（Hub 等回显 8 秒 + 等输入框 3 秒后才按第一下 Esc）、期间 Esc 被吞（假 CLI CODEAGENT_POOL_FAKE_STUCK_PICK_MS）。
// 判据：Hub 自己退出菜单、切换结果如实返回；随后发消息不被退回，实际回答用的是终端里当前的模型。
// 不连模型。用法：node tests/e2e-codeagent-stuck-model-menu-cdp.js（截图目录 HUB_E2E_ARTIFACT_DIR）
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const OUT = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(REPO, 'artifacts', 'codeagent-stuck-model-menu'));
const DS = 'DeepSeek-V4.1-Flash-1017', GLM = 'GLM-5.3-WX-Auto';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

async function main() {
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-stuck-menu-'));
  const EXTRA = path.join(ROOT, 'screen-extra.txt');
  const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PROJECT = path.join(WORK, 'terminal-model'), PERSONAL = path.join(ROOT, 'personal'), ANSWER = path.join(ROOT, 'answer-model.txt');
  for (const dir of [DATA, WORK, PROJECT, PERSONAL, OUT]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(PERSONAL, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'a00000001', expiresAt: Date.now() + 72 * 3600e3 } }));
  fs.writeFileSync(path.join(PERSONAL, 'settings.json'), JSON.stringify({ model: GLM }));
  fs.writeFileSync(ANSWER, 'fixture-fallback');
  const command = path.join(ROOT, 'codeagent.cmd'), router = path.join(ROOT, 'codeagent-router.cjs');
  fs.writeFileSync(router, `require(${JSON.stringify(path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent-fake.js'))});`);
  fs.writeFileSync(command, `@echo off\r\n"${process.execPath}" "${router}" %*\r\n`);
  const report = { checks: [], shots: [], answers: [] };
  const check = (label, condition = true) => { assert(condition, label); report.checks.push(label); console.log('PASS ' + label); };
  let hub, c;
  const until = async (expression, label, timeout = 45000) => {
    const end = Date.now() + timeout; let last;
    while (Date.now() < end) { try { last = await c.eval(expression); if (last) return last; } catch (e) { last = e.message; } await sleep(150); }
    throw new Error(`Timeout ${label}: ${JSON.stringify(last)}`);
  };
  const invoke = (name, payload) => c.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(name)},${JSON.stringify(payload)})`);
  const type = (id, data) => c.eval(`require('electron').ipcRenderer.send('terminal-input',${JSON.stringify({ sessionId: id, data })})`);
  async function click(selector) {
    const xy = await until(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;const r=e.getBoundingClientRect();if(!r.width||!r.height)return null;const x=r.left+r.width/2,y=r.top+r.height/2,h=document.elementFromPoint(x,y);return h&&(h===e||e.contains(h))?{x,y}:null})()`, 'clickable ' + selector);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...xy });
    for (const t of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type: t, ...xy, button: 'left', clickCount: 1 });
  }
  async function shot(name) {
    await sleep(250);
    const image = await c.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(OUT, `${name}.png`);
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    report.shots.push(file);
  }
  async function send(id, text) {
    await click(`.floating-input-bar[data-session-id="${id}"] .floating-input-box`);
    await c.send('Input.insertText', { text });
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  }
  // 原生记录里最后一条回答的模型（假 CLI 按上面的优先级写入）
  const lastAnswerModel = () => {
    const dir = path.join(PERSONAL, 'projects'); let found = '';
    for (const sub of fs.existsSync(dir) ? fs.readdirSync(dir) : []) for (const f of fs.readdirSync(path.join(dir, sub))) {
      for (const line of fs.readFileSync(path.join(dir, sub, f), 'utf8').split('\n').filter(Boolean)) {
        try { const row = JSON.parse(line); if (row.type === 'assistant' && row.message?.model) found = row.message.model; } catch {}
      }
    }
    return found;
  };
  const waitAnswer = async (n, label) => {
    const end = Date.now() + 30000;
    while (Date.now() < end) { if (countAnswers() >= n) { const m = lastAnswerModel(); report.answers.push(m); return m; } await sleep(200); }
    throw new Error('Timeout ' + label);
  };
  const countAnswers = () => {
    const dir = path.join(PERSONAL, 'projects'); let n = 0;
    for (const sub of fs.existsSync(dir) ? fs.readdirSync(dir) : []) for (const f of fs.readdirSync(path.join(dir, sub))) n += fs.readFileSync(path.join(dir, sub, f), 'utf8').split('\n').filter(l => l.includes('"type":"assistant"')).length;
    return n;
  };
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), label: 'stuck-menu-176', windowMode: 'hidden', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: WORK, AI_HUB_CODEAGENT_COMMAND: command, AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, AI_HUB_CODEAGENT_SERVE: '1',
      CODEAGENT_POOL_FAKE_MODELS: [GLM, DS].join(','), CODEAGENT_POOL_FAKE_HELP_SETTINGS: '1', CODEAGENT_POOL_FAKE_ANSWER_MODEL_FILE: ANSWER,
      CODEAGENT_POOL_FAKE_LOG: path.join(OUT, 'fake-starts.log'),
      CODEAGENT_POOL_FAKE_MENU_SELECT: '1', CODEAGENT_POOL_FAKE_STUCK_PICK_MS: '15000', CODEAGENT_POOL_FAKE_STATUS_LINE: '1', CODEAGENT_POOL_FAKE_SCREEN_EXTRA_FILE: EXTRA, CODEAGENT_POOL_FAKE_KEYLOG: path.join(OUT, 'fake-keys.log'),
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'scan'), CLAUDE_HUB_CODEAGENT_STARTUP_PROBE: '0',
      CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`typeof sessions !== 'undefined' && typeof selectSession === 'function'`, 'renderer ready', 60000);
    await invoke('codeagent-pool:probe', { id: 'personal' });
    const personalFile = path.join(DATA, 'codeagent-pool', 'personal-models.json');
    for (let i = 0; i < 200; i++) { try { if ((JSON.parse(fs.readFileSync(personalFile, 'utf8')).models || []).length === 2) break; } catch {} await sleep(150); }
    check('serve catalog read (DeepSeek + GLM)', JSON.parse(fs.readFileSync(personalFile, 'utf8')).models.length === 2);
    const created = await invoke('create-session', { kind: 'codeagent', opts: { cwd: PROJECT, title: '卡菜单验收', codeagentAccount: 'personal', model: GLM } });
    assert(created?.id, JSON.stringify(created));
    const id = created.id;
    await c.eval(`selectSession(${JSON.stringify(id)})`);
    await until(`!!document.querySelector('.floating-input-bar[data-session-id="${id}"] .floating-input-box')`, 'input box');
    await sleep(6000);
    await send(id, '第一问');
    check('第一轮正常作答', !!(await waitAnswer(1, 'first answer')));
    const t0 = Date.now();
    // 切换本身要等 CLI 卡住 15 秒再补救，单次求值给足 120 秒（默认的 CDP 超时会先到）。
    const switched = await c.eval(`require('electron').ipcRenderer.invoke('codeagent:switch-model',${JSON.stringify({ sessionId: id, modelId: DS })})`, { timeoutMs: 120000 });
    report.switchResult = switched; report.switchMs = Date.now() - t0;
    const keys = fs.readFileSync(path.join(OUT, 'fake-keys.log'), 'utf8');
    check('复现条件成立：回车后有 Esc 被假 CLI 吞掉', /swallowedEsc/.test(keys));
    check(`切换在 ${Math.round(report.switchMs / 1000)} 秒内有终态（不挂起）`, report.switchMs < 60000);
    // 状态栏已显示新模型：切换按状态栏确认为成功，返回的模型就是 DS（审查：断言 ok 与模型）。
    check(`切换结果 ok 且模型为 DS（${JSON.stringify(switched && { ok: switched.ok, model: switched.model })}）`, switched?.ok === true && (switched.model?.id || switched.model) === DS);
    await shot('20261206-r1c-m3-01-after-stuck-switch');
    // 第三轮审查：回答正文里有完整的「伪菜单块」（标题、编号模型行、底栏），下面是空闲输入框。第二问答完、假 CLI 重画时带上它。
    fs.writeFileSync(EXTRA, ['● 上一轮回答：打开 /model 后你会看到这样的菜单：', 'Select model', '❯ 1. GLM-5.3-WX-Auto   0x', '  2. DeepSeek-V4.1-Flash-1017   0x', 'Navigate ↑ ↓ | Select enter | Back esc', '用方向键选好回车即可，要切换模型就这么做。'].join('\n') + '\n');
    await send(id, '第二问');
    const second = await waitAnswer(2, 'second answer');
    report.secondAnswer = second;
    check(`菜单已退出，第二问照常发出并作答（实际模型 ${second}）`, !!second);
    await sleep(800);
    await shot('20261206-r1c-m3-02-second-answer');
    // 回答正文里恰好带「切换模型」「Select model」「↑ ↓」字样：发下一问时 Hub 不按 Esc（审查 P1）。
    const before = fs.readFileSync(path.join(OUT, 'fake-keys.log'), 'utf8').split('\n').filter(Boolean).length;
    await send(id, '第三问');
    const third = await waitAnswer(3, 'third answer');
    const after = fs.readFileSync(path.join(OUT, 'fake-keys.log'), 'utf8').split('\n').filter(Boolean).slice(before).map(line => JSON.parse(line));
    check(`正文带完整伪菜单块时第三问照常发出（${third}），Hub 没有按 Esc`, !!third && !after.some(row => row.chunk === '\u001b' || row.swallowedEsc));
    report.passed = true;
  } catch (error) {
    report.error = error.stack;
    if (c) await shot('failure').catch(() => {});
    throw error;
  } finally {
    if (c) await c.close().catch(() => {});
    if (hub) {
      try { report.teardown = await gracefulQuit(hub); } catch (error) { report.teardownError = error.stack; }
      fs.writeFileSync(path.join(OUT, 'hub.log'), hub.log().join('\n'));
    }
    try { report.modelLog = fs.readFileSync(path.join(DATA, 'logs', 'codeagent-model.log'), 'utf8').split('\n').filter(Boolean).slice(-15); } catch {}
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ passed: !!report.passed, checks: report.checks.length, answers: report.answers, error: report.error && report.error.split('\n')[0] }, null, 2));
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
  }
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
