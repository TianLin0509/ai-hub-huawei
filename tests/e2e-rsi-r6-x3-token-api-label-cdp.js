'use strict';
// RSI r6 X3（#525 后续）真实界面：隔离 Hub + 全新数据目录，放一个 API 账号的 Codex 会话记录（连接版本里存着用户起的名字），
// 打开账号页 → Token 开销，账号表应显示「DeepSeek 自用」而不是「API·<编号>」。
// 用法：node tests/e2e-rsi-r6-x3-token-api-label-cdp.js   截图目录用 TOKEN_E2E_OUT 指定
const fs = require('fs'), path = require('path'), os = require('os'), net = require('net'), assert = require('assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const port = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aihubh-token-label-e2e-')), data = path.join(root, 'data'), home = path.join(root, 'home');
  const out = process.env.TOKEN_E2E_OUT || path.join(root, 'shots'); fs.mkdirSync(out, { recursive: true });
  const T = new Date(Date.now() - 60000), stamp = T.toISOString();
  const ymd = [String(T.getFullYear()), String(T.getMonth() + 1).padStart(2, '0'), String(T.getDate()).padStart(2, '0')];
  const ID = '3f1c2a7e-9b1d-4e55-8a0f-0123456789ab', REV = 'b'.repeat(64);
  const home1 = path.join(data, 'cli-api-profiles', 'codex', ID, REV);
  put(path.join(home1, 'connection.json'), JSON.stringify({ id: ID, kind: 'codex', label: 'DeepSeek 自用', baseURL: 'http://127.0.0.1:9/v1', encryptedApiKey: 'x', model: 'deepseek-chat' }));
  const lines = [{ type: 'turn_context', timestamp: stamp, payload: { model: 'deepseek-chat' } },
    { type: 'event_msg', timestamp: stamp, payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 3200000 }, last_token_usage: { total_tokens: 3200000, input_tokens: 3000000, cached_input_tokens: 0, output_tokens: 200000 } } } }];
  put(path.join(home1, 'sessions', ...ymd, 'rollout-x3.jsonl'), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  let hub, cdp;
  const until = async (expr, label, ms = 60000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { if (await cdp.eval('Boolean(' + expr + ')')) return; } throw Error('超时：' + label + ' ' + await cdp.eval('JSON.stringify({rail:!!document.getElementById("btn-rail-accounts"),railVis:document.getElementById("btn-rail-accounts")?.offsetParent!==null,page:document.getElementById("codeagent-accounts-page")?.hidden,overlays:[...document.querySelectorAll(".modal-overlay,[role=dialog]")].filter(e=>e.offsetParent).map(e=>e.id||e.className).slice(0,5),body:document.body.className.slice(0,200)})')); };
  const click = async selector => {
    await until('!!document.querySelector(' + JSON.stringify(selector) + ')', selector);
    const box = await cdp.eval(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
    await sleep(120);
  };
  const snap = async name => { const v = await cdp.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, name + '.png'); fs.writeFileSync(f, Buffer.from(v.data, 'base64')); return f; };
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await port(), entryPath: path.resolve(__dirname, '..'), cwd: path.resolve(__dirname, '..'), windowMode: 'hidden', label: 'x3-token-label', extraEnv: { CLAUDE_HUB_HOME_DIR: home, AI_HUB_WORKSPACE_ROOT: root, AI_HUB_CODEAGENT_COMMAND: path.resolve(__dirname, 'fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(home, '.cac'), CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude') } });
    cdp = await connectFirstPage(hub, t => /renderer[\/]index\.html/.test(t.url));
    await until('!!window.__codeagentAccountsOpen && !!window.WorkspaceController', '渲染进程就绪');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('document.getElementById("btn-rail-accounts")', '界面初始化');
    await cdp.eval('document.getElementById("btn-rail-accounts").click()');
    await until('document.querySelector("#codeagent-accounts-page:not([hidden]) .caa-view-tabs, #codeagent-accounts-page:not([hidden]) .tkp-nav")', '账号页 tab');
    await click('[data-ca="view"][data-view="token"], [data-tk="nav"][data-v="usage"]');
    await until('document.querySelector(".atk-accounts")', '首次打开自动统计完成');
    const table = await cdp.eval('document.querySelector(".atk-accounts").innerText');
    const shot = await snap('20261208-rsi-r6-x3-525-token-api-label');
    console.log(JSON.stringify({ table, shot }));
    assert.match(table, /DeepSeek 自用/, '显示用户起的账号名');
    assert.doesNotMatch(table, /API·/, '不显示内部编号');
    console.log('PASS');
  } finally {
    if (cdp) await cdp.close?.();
    if (hub) await gracefulQuit(hub);
  }
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
