'use strict';
// 2026-12-17：CodeAgent 终端会话在 Hub 模型下拉里点 qwen 模型的隔离 Hub 验收（底子是 e2e-codeagent-terminal-model-switch-cdp.js）。
// 旧码：下拉列着 qwen，点了报「模型名不能用：qwen…」；新码：切成、标签变 qwen，下一轮回答确是 qwen，Hub 不报「没切成」。
// 用法：node tests/e2e-20261217-codeagent-terminal-qwen-switch-cdp.js（HUB_E2E_ARTIFACT_DIR 指定产物目录）。退出码 0 且 report.json passed=true 为通过。
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const OUT = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(REPO, 'artifacts', '20261217-codeagent-terminal-qwen-switch'));
const DS = 'DeepSeek-V4.1-Flash-1017', GLM = 'GLM-5.3-WX-Auto', QWEN = 'qwen3.8-27b';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

async function main() {
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-terminal-model-'));
  const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PROJECT = path.join(WORK, 'terminal-model'), PERSONAL = path.join(ROOT, 'personal'), ANSWER = path.join(ROOT, 'answer-model.txt');
  for (const dir of [DATA, WORK, PROJECT, PERSONAL, OUT]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(PERSONAL, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'a00000001', expiresAt: Date.now() + 72 * 3600e3 } }));
  fs.writeFileSync(path.join(PERSONAL, 'settings.json'), JSON.stringify({ model: GLM }));
  fs.writeFileSync(ANSWER, GLM); // 没走 --settings 时假 CLI 按这个文件答，等于账号默认模型 GLM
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
  const chip = id => c.eval(`document.querySelector('.floating-input-bar[data-session-id="${id}"] .composer-model')?.textContent.trim() || ''`);
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), label: 'terminal-qwen-switch', windowMode: 'hidden', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: WORK, AI_HUB_CODEAGENT_COMMAND: command, AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, AI_HUB_CODEAGENT_SERVE: '1',
      CODEAGENT_POOL_FAKE_MODELS: [GLM, DS, QWEN].join(','), CODEAGENT_POOL_FAKE_HELP_SETTINGS: '1', CODEAGENT_POOL_FAKE_ANSWER_MODEL_FILE: ANSWER,
      CODEAGENT_POOL_FAKE_LOG: path.join(OUT, 'fake-starts.log'),
      CODEAGENT_POOL_FAKE_MENU_SELECT: '1', CODEAGENT_POOL_FAKE_KEYLOG: path.join(OUT, 'fake-keys.log'),
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'scan'), CLAUDE_HUB_CODEAGENT_STARTUP_PROBE: '0',
      CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`typeof sessions !== 'undefined' && typeof selectSession === 'function'`, 'renderer ready', 60000);
    await invoke('codeagent-pool:probe', { id: 'personal' });
    const personalFile = path.join(DATA, 'codeagent-pool', 'personal-models.json');
    for (let i = 0; i < 200; i++) { try { if ((JSON.parse(fs.readFileSync(personalFile, 'utf8')).models || []).length === 3) break; } catch {} await sleep(150); }
    check('serve 清单含 GLM / DS / qwen', JSON.parse(fs.readFileSync(personalFile, 'utf8')).models.includes(QWEN));

    const created = await invoke('create-session', { kind: 'codeagent', opts: { cwd: PROJECT, title: '终端切 qwen 验收', codeagentAccount: 'personal', model: GLM, codeagentModelPick: true, codeagentRunMode: 'pty' } });
    assert(created?.id, JSON.stringify(created));
    const id = created.id;
    await c.eval(`selectSession(${JSON.stringify(id)})`);
    await until(`!!document.querySelector('.floating-input-bar[data-session-id="${id}"] .floating-input-box')`, 'input box');
    const mode = await c.eval(`(()=>{const s=sessions.get(${JSON.stringify(id)});return {agentRuntime:s.agentRuntime||null,runtimeBackend:s.runtimeBackend||null,runMode:s.codeagentRunMode||null}})()`);
    report.mode = mode;
    check(`终端（PTY）方式的 CodeAgent 会话（${JSON.stringify(mode)}）`, mode.runMode !== 'serve' && !mode.runtimeBackend);
    await sleep(1500);
    await send(id, '第一问');
    check('第一轮实际使用 GLM', (await waitAnswer(1, 'first answer')) === GLM);

    // 新建会话默认是 CodeAgent-Lite（serve，原本就认 qwen）；这里按用户在设置里选了「终端」方式建会话。
    // 用户操作：点输入框下方模型标签 → 下拉里点 qwen
    await until(`!!document.querySelector('.floating-input-bar[data-session-id="${id}"] .composer-model:not([hidden])')`, 'model chip');
    await click(`.floating-input-bar[data-session-id="${id}"] .composer-model`);
    const itemSel = `.model-picker-menu .model-picker-item[data-model-id="${QWEN}"]`;
    await until(`!!document.querySelector(${JSON.stringify(itemSel)})`, 'qwen listed in dropdown');
    check('下拉里列着 qwen', true);
    await shot('01-dropdown');
    await click(itemSel);
    let outcome = '';
    const BAD = /模型名不能用|切换失败/;
    for (let i = 0; i < 150; i++) {
      outcome = await c.eval(`(()=>{const m=document.querySelector('.model-picker-menu');const t=document.body.innerText;const hit=t.split('\\n').find(l=>/模型名不能用|切换失败/.test(l))||'';return ((m&&m.textContent)||'').slice(0,200)+' | '+hit})()`);
      if (BAD.test(outcome)) break;
      const pending = await c.eval(`!!sessions.get(${JSON.stringify(id)})._modelSwitchPending`);
      if (!pending && String(await chip(id)).includes(QWEN)) break;
      await sleep(200);
    }
    report.switchOutcome = outcome;
    await shot('02-after-pick');
    check(`点 qwen 不报「模型名不能用」/「切换失败」（${outcome.slice(0, 160)}）`, !BAD.test(outcome));
    await until(`document.querySelector('.floating-input-bar[data-session-id="${id}"] .composer-model')?.textContent.includes(${JSON.stringify(QWEN)})`, 'chip shows qwen', 20000);
    check('模型标签变成 qwen', true);
    await sleep(800);
    await send(id, '请只回复你当前的模型名');
    const answered = await waitAnswer(2, 'second answer');
    check(`下一轮实际回答模型是 qwen（${answered}）`, answered === QWEN);
    await sleep(2500);
    const after = await c.eval(`(()=>{const s=sessions.get(${JSON.stringify(id)});const bar=document.querySelector('.floating-input-bar[data-session-id="${id}"]');return {fixedModel:s.fixedModel,requested:s.codeagentRequestedModel||null,actual:s.codeagentActualModel||null,chip:bar?.querySelector('.composer-model')?.textContent.trim(),notice:bar?.querySelector('.composer-actual-model')?.textContent.trim()||''}})()`);
    report.after = after;
    check(`回答后不报「没切成」：没有待核对的请求模型、固定模型仍是 qwen（${JSON.stringify(after)}）`, !after.requested && after.fixedModel === QWEN);
    check('回答后模型标签仍是 qwen', String(after.chip || '').includes(QWEN));
    await shot('03-after-answer');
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
    console.log(JSON.stringify({ passed: !!report.passed, checks: report.checks.length, answers: report.answers, switchOutcome: report.switchOutcome, error: report.error && report.error.split('\n')[0] }, null, 2));
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
  }
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
