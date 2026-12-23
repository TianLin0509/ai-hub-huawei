'use strict';
// CodeAgent 卡片（Lite / serve）会话「模型 + 线路」成对写回、成对取用的真实界面验收（用户反馈 #2997 / #2998，2026-12-23）。
// 隔离数据目录、空 HOME、隐藏窗口的真实 AI Hub，经 CDP 驱动；CodeAgent 一律用仓库里的假 serve
// （tests/fixtures/codeagent-serve-fake，SERVE_FAKE_SESSION=1 脚本会话），不带任何真实账号或令牌、不联网、不调模型。
// 假 serve 的模型清单：线路 rams 只有 kimi-k3；线路 w3 有 glm-5.3 和 kimi-k3（同 tests/unit-20261222-codeagent-model-provider-pair.test.js）。
// SERVE_FAKE_REQUEST_LOG 记下建会话 / 接回会话 / 发消息三类请求带的模型与线路；SERVE_FAKE_STRICT_MODEL=1 让对不上清单的「模型 + 线路」
// 发消息时回 400「Model not found」（照真机报模型不存在）。
//   用例 A（#2997）：在 kimi-k3 / rams 上建卡片会话 → 卡片里打「/model glm-5.3」→ 会话档案成对写成 glm-5.3 / w3（用户选择）→
//     下一条消息带 w3 / glm-5.3 → 右键「重新启动」同款原地重启后仍是 glm-5.3 / w3 → 关掉 Hub 重开、接回同一会话后仍是 glm-5.3 / w3。
//   用例 B（#2998）：建会话时带着不配套的旧组合 glm-5.3 + rams → 假 serve 收到的建会话是 w3 / glm-5.3、消息正常答出（没有模型不存在）→
//     档案里的线路改成 w3，且「模型来源」没有被记成用户选择（自动改正不算用户选的）。
// 用法：node tests/e2e-20261223-codeagent-card-model-pair-cdp.js [--out <产物目录>] [--pkg-dir <解压后的安装包目录> | --exe <exe>] [--keep]
//   不传 --pkg-dir / --exe 时从本仓源码树启动。报告：<产物目录>/20261223-codeagent-card-model-pair-report.json（checks[{name,ok,detail}]、passed）。
//   退出码 0 且 passed=true 为通过。只在测试机上跑（本机策略不跑 e2e）。
const fs = require('fs'), os = require('os'), net = require('net'), path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const argv = process.argv.slice(2);
const arg = (name, fallback = '') => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback; };
const OUT = path.resolve(arg('--out', process.env.HUB_E2E_ARTIFACT_DIR || path.join(__dirname, '..', 'artifacts', '20261223-codeagent-card-model-pair')));
const KEEP = argv.includes('--keep');
const STAMP = '20261223-codeagent-card-model-pair';
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

// 同 tests/unit-20261222-codeagent-model-provider-pair.test.js 的 PROVIDERS（公司真机清单形状）。
const PROVIDERS = { providers: [
  { id: 'rams', name: 'RAMS', status: 'available', models: { 'kimi-k3': { id: 'kimi-k3', display_name: 'Kimi K3', max_context_tokens: 202752 } } },
  { id: 'w3', name: 'Built-in', status: 'available', models: {
    'glm-5.3': { id: 'glm-5.3', display_name: 'GLM-5.3', max_context_tokens: 202752 },
    'kimi-k3': { id: 'kimi-k3', display_name: 'Kimi K3', max_context_tokens: 202752 },
  } },
] };

function resolvePackage({ pkg, exe }) {
  if (exe) return path.resolve(exe);
  if (!pkg) return '';
  const hit = fs.readdirSync(pkg).find(n => /\.exe$/i.test(n) && !/uninstall|update/i.test(n));
  if (!hit) throw Error('安装包目录里没有 exe：' + pkg);
  return path.join(pkg, hit);
}

function writeStandIn(root, requestLog) {
  const dir = path.join(root, 'standin'); fs.mkdirSync(dir, { recursive: true });
  const providers = path.join(dir, 'providers.json'), js = path.join(dir, 'standin.js'), cmd = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(providers, j(PROVIDERS));
  // serve 走假 serve（会话登记落盘，Hub 重开后新起的假 serve 能接回同一会话）；其余命令（--version 等探测）走假 CLI。
  fs.writeFileSync(js, `'use strict';
if (process.argv[2] === 'serve') {
  Object.assign(process.env, { SERVE_FAKE_SESSION: '1', SERVE_FAKE_PROVIDERS: ${j(providers)}, SERVE_FAKE_STORE: ${j(path.join(dir, 'sessions.json'))},
    SERVE_FAKE_REQUEST_LOG: ${j(requestLog)}, SERVE_FAKE_STRICT_MODEL: '1' });
  require(${j(path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js'))});
} else require(${j(path.join(__dirname, 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js'))});
`);
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  return cmd;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ca-model-pair-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), work = path.join(root, 'work'), caDir = path.join(root, 'codeagent');
  const requestLog = path.join(root, 'serve-requests.jsonl');
  for (const d of [home, data, work, caDir, path.join(work, 'case-a'), path.join(work, 'case-b'), path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  // 账号默认模型写 kimi-k3（清单里有），不让没指定模型的回落路径干扰。
  fs.writeFileSync(path.join(caDir, 'settings.json'), j({ model: 'kimi-k3' }));
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'), CLAUDE_HUB_E2E_FAKE_CLIPBOARD: '1',
    AI_HUB_CODEAGENT_COMMAND: writeStandIn(root, requestLog), AI_HUB_CODEAGENT_CONFIG_DIR: caDir,
    CODEAGENT_POOL_FAKE_MODELS: 'kimi-k3,glm-5.3', CODEAGENT_POOL_FAKE_HELP_SETTINGS: '1',
    [pathKey]: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '',
    CLAUDE_PROXY: 'http://127.0.0.1:9', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    AI_HUB_ONBOARDING: '0', AI_HUB_FIRST_RUN_PREP: '0',
  };
  for (const p of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${p}_ROOTS`] = path.join(root, 'empty');

  const executablePath = resolvePackage({ pkg: arg('--pkg-dir'), exe: arg('--exe') });
  const report = { startedAt: new Date().toISOString(), source: executablePath ? 'package:' + executablePath : 'source-tree', root, checks: [], records: {}, passed: false };
  const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + ' ' + String(j(detail)).slice(0, 300)); return !!ok; };
  let hub = null, c = null;

  const until = async (expr, what, ms = 60000) => { const end = Date.now() + ms; let last; while (Date.now() < end) { try { last = await c.eval(expr); if (last) return last; } catch (e) { last = e.message; } await sleep(250); } throw Error('等待超时：' + what + ' ' + String(last).slice(0, 200)); };
  const waitFor = async (fn, ms = 30000) => { const end = Date.now() + ms; let last; while (Date.now() < end) { try { last = fn(); if (last) return last; } catch { /* 文件还没写好 */ } await sleep(250); } return null; };
  const invoke = (name, payload) => c.eval(`require('electron').ipcRenderer.invoke(${j(name)},${j(payload)})`);
  const shot = async name => { try { await sleep(300); fs.writeFileSync(path.join(OUT, `${STAMP}-${name}.png`), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); } catch { /* 截图失败不影响判定 */ } };
  // 会话档案：Hub 数据目录 sessions/<会话号>.json（core/session-store.js），即重建、重开时读回的那一份。
  const record = id => { try { return JSON.parse(fs.readFileSync(path.join(data, 'sessions', id + '.json'), 'utf8')); } catch { return null; } };
  const pair = r => r && { fixedModel: r.fixedModel || null, provider: r.codeagentModelProvider || null, modelPinSource: r.modelPinSource || null,
    currentModel: r.currentModel?.id || null, runMode: r.codeagentRunMode || null };
  const requests = () => { try { return fs.readFileSync(requestLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  const modelOf = e => e?.model ? { providerID: e.model.providerID || null, id: e.model.modelID || e.model.id || null } : null;
  const isPair = (e, provider, model) => { const m = modelOf(e); return !!m && String(m.providerID).toLowerCase() === provider && String(m.id).toLowerCase() === model; };

  const start = async () => {
    hub = await launchIsolatedHub({ ...(executablePath ? { executablePath, cwd: path.dirname(executablePath) } : {}),
      dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'ca-model-pair', extraEnv: env });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 90000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`typeof sessions !== 'undefined' && typeof selectSession === 'function' && !!window.WorkspaceController?.openNewSessionModal`, '界面就绪', 90000);
    if (!report.version) report.version = await c.eval(`require('../package.json').version`).catch(() => '');
    await sleep(1500);
  };
  const INPUT = id => `.floating-input-bar[data-session-id="${id}"] .floating-input-box`;
  const openCard = async id => {
    await c.eval(`selectSession(${j(id)})`);
    if (await c.eval(`sessions.get(${j(id)})?.status === 'dormant'`)) await c.eval(`window.resumeDormantSession(${j(id)}).then(()=>true)`);
    await until(`activeSessionId===${j(id)}`, '切到会话 ' + id);
    if (await c.eval(`typeof currentView!=='undefined' && currentView!=='card' && typeof applyViewMode==='function'`)) await c.eval(`applyViewMode('card')`);
    await until(`(()=>{const e=document.querySelector(${j(INPUT(id))});return !!e && e.getBoundingClientRect().width>0})()`, '卡片输入框 ' + id, 60000);
    await sleep(800);
  };
  const click = async sel => {
    const p = await until(`(()=>{const e=[...document.querySelectorAll(${j(sel)})].filter(x=>x.getClientRects().length).pop();if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+Math.min(30,r.width/2),y:r.y+Math.min(12,r.height/2)}})()`, '可点击 ' + sel, 20000);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p });
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 });
    await sleep(200);
  };
  const send = async (id, text) => {
    await click(INPUT(id)); await c.send('Input.insertText', { text }); await sleep(250);
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
    await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key }); await c.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', unmodifiedText: '\r', ...key }); await c.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  };
  // 假 serve 对普通消息答「收到：<原文前 40 字>」；等它出现在界面上即本轮答出。
  const ask = async (id, text, what) => {
    const mark = requests().length;
    await send(id, text);
    const answered = await until(`document.body.innerText.includes(${j('收到：' + text.slice(0, 40))})`, what, 60000).catch(e => { report.lastError = e.message; return false; });
    await sleep(500);
    const after = requests().slice(mark);
    return { answered: !!answered, after, prompt: after.filter(e => e.op === 'prompt').pop() || null };
  };
  const notFoundOnPage = () => c.eval(`/model not found|模型不存在|ProviderModelNotFound/i.test(document.body.innerText)`).catch(() => false);

  try {
    await start();

    // ───── 用例 A（#2997）：卡片里 /model 换模型，模型和线路成对写回，重建、重开都不丢 ─────
    const createdA = await invoke('create-session', { kind: 'codeagent', opts: { cwd: path.join(work, 'case-a'), title: '模型线路成对 A',
      codeagentRunMode: 'serve', model: 'kimi-k3', codeagentModelPick: true, codeagentModelProvider: 'rams' } });
    const idA = createdA?.id;
    if (!check('A0 建出 CodeAgent 卡片会话', !!idA, { id: idA || null, error: createdA?.error || createdA?.message || null })) throw Error('用例 A 建会话失败');
    report.records.A_created = pair(createdA);
    await openCard(idA);
    let r = pair(record(idA));
    report.records.A_start = r;
    check('A1 起点档案：卡片方式、kimi-k3 / rams', r?.runMode === 'serve' && String(r?.fixedModel).toLowerCase() === 'kimi-k3' && r?.provider === 'rams', r);
    let res = await ask(idA, '用例A第一问', '用例 A 第一问的回答');
    check('A2 换模型前：消息带 rams / kimi-k3 且答出', res.answered && isPair(res.prompt, 'rams', 'kimi-k3'), { answered: res.answered, prompt: modelOf(res.prompt) });

    await send(idA, '/model glm-5.3');
    const switched = await waitFor(() => { const x = pair(record(idA)); return x && String(x.fixedModel).toLowerCase() === 'glm-5.3' && x.provider === 'w3' ? x : null; }, 30000);
    r = switched || pair(record(idA));
    report.records.A_afterModel = r;
    await shot('A-after-model');
    check('A3 卡片里 /model glm-5.3 后档案成对写成 glm-5.3 / w3', !!switched, r);
    check('A4 卡片里换的模型记成用户选择（modelPinSource=user），当前模型同步', r?.modelPinSource === 'user' && String(r?.currentModel).toLowerCase() === 'glm-5.3', r);
    res = await ask(idA, '用例A换模型后一问', '换模型后的回答');
    check('A5 换模型后下一条消息带 w3 / glm-5.3 且答出', res.answered && isPair(res.prompt, 'w3', 'glm-5.3') && !res.prompt.rejected, { answered: res.answered, prompt: modelOf(res.prompt), rejected: res.prompt?.rejected });

    // 原地重启（右键「重新启动」、报错卡片「重启会话」同一个入口 window.__hubRestartSessionInPlace）。
    let mark = requests().length;
    const restarted = await c.eval(`window.__hubRestartSessionInPlace(${j(idA)}).then(r=>JSON.parse(JSON.stringify(r||null)))`).catch(e => ({ ok: false, message: e.message }));
    const idA2 = (restarted && (restarted.id || restarted.session?.id || restarted.newId)) || idA;
    check('A6 原地重启会话成功', restarted && restarted.ok !== false, { result: restarted, id: idA2 });
    await sleep(1500);
    await openCard(idA2);
    res = await ask(idA2, '用例A原地重启后一问', '原地重启后的回答');
    let creates = requests().slice(mark).filter(e => e.op === 'create');
    r = pair(record(idA2));
    report.records.A_afterRestart = r;
    check('A7 原地重启后档案仍是 glm-5.3 / w3', String(r?.fixedModel).toLowerCase() === 'glm-5.3' && r?.provider === 'w3', r);
    check('A8 原地重启后消息仍带 w3 / glm-5.3、若新建会话也按 w3 / glm-5.3 建', res.answered && isPair(res.prompt, 'w3', 'glm-5.3') && creates.every(e => isPair(e, 'w3', 'glm-5.3')),
      { answered: res.answered, prompt: modelOf(res.prompt), creates: creates.map(modelOf), loads: requests().slice(mark).filter(e => e.op === 'get').length });

    // 关掉 Hub 重开，接回同一会话（侧栏休眠会话 → 唤醒，renderer resumeDormantSession → resume-session）。
    await gracefulQuit(hub); hub = null; c = null; await sleep(1500);
    r = pair(record(idA2));
    check('A9 关掉 Hub 后档案仍是 glm-5.3 / w3', String(r?.fixedModel).toLowerCase() === 'glm-5.3' && r?.provider === 'w3', r);
    mark = requests().length;
    await start();
    await until(`sessions.has(${j(idA2)})`, '重开后侧栏里有用例 A 的会话', 30000);
    await openCard(idA2);
    res = await ask(idA2, '用例A重开Hub后一问', '重开 Hub 后的回答');
    const sinceRelaunch = requests().slice(mark);
    creates = sinceRelaunch.filter(e => e.op === 'create');
    const loads = sinceRelaunch.filter(e => e.op === 'get');
    r = pair(record(idA2));
    report.records.A_afterRelaunch = r;
    await shot('A-after-relaunch');
    check('A10 重开 Hub 接回后档案仍是 glm-5.3 / w3', String(r?.fixedModel).toLowerCase() === 'glm-5.3' && r?.provider === 'w3', r);
    check('A11 重开 Hub 接回后 serve 收到的建会话 / 发消息都是 w3 / glm-5.3（不回到 kimi-k3 / rams）',
      res.answered && isPair(res.prompt, 'w3', 'glm-5.3') && creates.every(e => isPair(e, 'w3', 'glm-5.3')) && (creates.length + loads.length) > 0,
      { answered: res.answered, prompt: modelOf(res.prompt), creates: creates.map(modelOf), loads: loads.map(e => ({ sessionID: e.sessionID, found: e.found })) });

    // ───── 用例 B（#2998）：建会话时带着旧组合 glm-5.3 + rams，按清单改用 w3，不记成用户选择 ─────
    mark = requests().length;
    const createdB = await invoke('create-session', { kind: 'codeagent', opts: { cwd: path.join(work, 'case-b'), title: '模型线路成对 B',
      codeagentRunMode: 'serve', model: 'glm-5.3', codeagentModelPick: true, codeagentModelProvider: 'rams' } });
    const idB = createdB?.id;
    if (!check('B0 建出带旧组合 glm-5.3 + rams 的卡片会话', !!idB, { id: idB || null, created: pair(createdB), error: createdB?.error || createdB?.message || null })) throw Error('用例 B 建会话失败');
    // 起点的模型来源：建会话的返回值是启动前的快照（线路改正发生在连接 serve 之后）。
    const pinBefore = createdB.modelPinSource || null;
    report.records.B_created = pair(createdB);
    await openCard(idB);
    res = await ask(idB, '用例B线路核对一问', '用例 B 的回答');
    const sinceB = requests().slice(mark);
    const createsB = sinceB.filter(e => e.op === 'create');
    const promptsB = sinceB.filter(e => e.op === 'prompt');
    await shot('B-after-send');
    check('B1 serve 收到的建会话是 w3 / glm-5.3（没有拿 rams 配 glm-5.3）', createsB.length > 0 && createsB.every(e => isPair(e, 'w3', 'glm-5.3')), { creates: createsB.map(modelOf) });
    check('B2 消息带 w3 / glm-5.3、正常答出、没有被报模型不存在',
      res.answered && isPair(res.prompt, 'w3', 'glm-5.3') && promptsB.every(e => !e.rejected) && !(await notFoundOnPage()),
      { answered: res.answered, prompts: promptsB.map(e => ({ model: modelOf(e), rejected: e.rejected })) });
    const fixedB = await waitFor(() => { const x = pair(record(idB)); return x && x.provider === 'w3' ? x : null; }, 15000);
    r = fixedB || pair(record(idB));
    report.records.B_after = r;
    check('B3 档案里的线路改成 w3，模型仍是 glm-5.3', !!fixedB && String(r?.fixedModel).toLowerCase() === 'glm-5.3', r);
    check('B4 自动改正线路不记成用户选择（modelPinSource 没变成 user）', !!r && !(r.modelPinSource === 'user' && pinBefore !== 'user'),
      { before: pinBefore, after: r?.modelPinSource || null });
  } catch (e) {
    check('脚本未中断', false, String(e.stack || e.message).slice(0, 1500));
    if (c) { await shot('error'); try { report.bodyTail = String(await c.eval('document.body.innerText')).replace(/\s+/g, ' ').slice(-2500); } catch { /* 页面拿不到就算了 */ } }
  } finally {
    report.serveRequests = requests().map(e => ({ op: e.op, sessionID: e.sessionID, model: modelOf(e), ...(e.rejected ? { rejected: true } : {}), ...(e.op === 'get' ? { found: e.found } : {}) }));
    report.hubLogTail = (hub && typeof hub.log === 'function' ? hub.log() : []).filter(l => /codeagent|serve|线路|model/i.test(l)).slice(-40).map(l => String(l).slice(0, 1500));
    if (hub) await gracefulQuit(hub).catch(e => { report.quitError = e.message; });
    report.passed = report.checks.length > 0 && report.checks.every(x => x.ok);
    report.finishedAt = new Date().toISOString();
    const file = path.join(OUT, `${STAMP}-report.json`);
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
    if (!KEEP) { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 占用时留给系统清理 */ } }
    const failed = report.checks.filter(x => !x.ok);
    console.log(`${report.passed ? 'ALL PASS' : 'FAILED'}：${report.checks.length - failed.length}/${report.checks.length} 项通过${failed.length ? '；未过：' + failed.map(x => x.name).join('；') : ''}`);
    console.log('报告：' + file);
    process.exit(report.passed ? 0 : 1);
  }
})();
