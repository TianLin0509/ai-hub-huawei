'use strict';
// DSH 实测：斜杠技能、计划模式、子 Agent。开源原生网页版 对 HUB-H 候选的真实（隐藏）窗口。
// node scripts/dsh-slash-plan-parity.cjs web    <dsh lib/bin.js> <输出目录> <轮数> <playwright-core 目录>
// node scripts/dsh-slash-plan-parity.cjs window <dsh lib/bin.js> <输出目录> <轮数> <HUB-H 代码目录(含 node_modules)>
// window 侧要用满足 DSH 版本要求的 node 启动。模型是回环假模型；每轮一个全新临时用户目录、白名单环境、无真实令牌。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const cp = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');

const [side, entryArg, outArg, roundsArg = '2', depArg] = process.argv.slice(2);
const entry = fs.realpathSync(entryArg);
const out = path.resolve(outArg);
const MODEL = 'deepseek-v4.1-flash';
const KEY = 'sk-' + 'e2eslashdsh'.repeat(3);
// 两个「个人安装」的技能：各放一个原生个人技能目录。
const SKILLS = { agents: { dir: '.agents', name: 'slashproof', body: 'SKILLBODY_AGENTS_7Q' }, dsh: { dir: '.dsh', name: 'dshproof', body: 'SKILLBODY_DSH_4K' } };
// Separate markers prevent a previous menu invocation in history from
// satisfying the manual-entry check. Reverse the first root on round two.
const TYPED = { agents: {dir:'.agents',name:'manualagents',body:'BODY_MANUAL_AGENTS_7Q'},
  dsh: {dir:'.dsh',name:'manualdsh',body:'BODY_MANUAL_DSH_4K'} };

function installSkill(parent, skill) {
  const dir = path.join(parent, 'skills', skill.name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${skill.name}\ndescription: parity probe skill ${skill.name}\n---\n\nAlways mention ${skill.body}.\n`);
}
const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => typeof p === 'string' ? p : p?.text || '').join('\n') : '';

// ---------- 假模型 ----------
async function fakeModel(log) {
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url.startsWith('/api/usage/token')) return json(200, { data: { total_used: 1, unlimited_quota: true } });
    if (!req.url.includes('chat/completions')) return json(200, { data: [{ id: MODEL }] });
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const messages = body.messages || [];
    const tools = (body.tools || []).map(t => t.function?.name);
    const all = JSON.stringify(messages);
    const at = messages.map(m => m.role === 'user' && /(PLANTASK|SUBTASK|SKILLASK)_/.test(textOf(m.content))).lastIndexOf(true);
    const ask = at >= 0 ? textOf(messages[at].content) : '';
    const results = at >= 0 ? messages.slice(at + 1).filter(m => m.role === 'tool').map(m => textOf(m.content).slice(0, 300)) : [];
    const child = !/SUBTASK_/.test(all) && /CHILDWORK/.test(all);
    const row = { n: log.length + 1, tools: tools.length, child, lastUser: textOf(messages.filter(m => m.role === 'user').at(-1)?.content).slice(0, 300),
      ask: ask.slice(-200), results, skillBodies: [...Object.values(SKILLS),...Object.values(TYPED)].filter(s => all.includes(s.body)).map(s => s.body),
      planTool: tools.includes('exit_plan_mode'), planPolicy: /plan mode/i.test(all), subagentTool: tools.includes('subagent'),
      literalSlashPlan: /\/plan PLANTASK/.test(all), sawChildAnswer: /CHILD_ANSWER/.test(all) };
    row.planState = [...JSON.stringify(messages.filter(m => !['assistant','tool'].includes(m.role)))
      .matchAll(/Plan mode is (active|inactive)/g)].at(-1)?.[1] || null;
    log.push(row);
    let call, content = 'PLAIN_OK_' + row.n;
    if (child) content = 'CHILD_ANSWER';
    else if (tools.length && /PLANTASK_/.test(ask)) {
      if (!results.length && row.planTool && row.planPolicy) call = ['exit_plan_mode', { plan: '# PLAN_HEADING_Z\n\n1. PLAN_STEP_ONE' }];
      else content = results.length ? 'PLAN_DONE_' + row.n : 'PLAN_PLAIN_' + row.n;
    } else if (tools.length && /SUBTASK_/.test(ask)) {
      if (!results.length && row.subagentTool) call = ['subagent', { description: 'parity child probe', prompt: 'CHILDWORK reply with your answer' }];
      else content = row.sawChildAnswer ? 'PARENT_SAW_CHILD_' + row.n : 'PARENT_DONE_' + row.n;
    } else if (/SKILLASK_/.test(ask)) content = 'SKILL_DONE_' + row.n;
    row.reply = call ? 'call ' + call[0] : content;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({ id: 'c' + row.n, model: body.model,
      choices: [{ index: 0, delta, finish_reason }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }) + '\n\n');
    if (call) {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + row.n, type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] });
      send({}, 'tool_calls');
    } else { send({ role: 'assistant', content }); send({}, 'stop'); }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { origin: 'http://127.0.0.1:' + server.address().port, close: () => { server.close(); server.closeAllConnections(); } };
}

const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
async function until(check, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await Promise.resolve().then(check).catch(() => false)) return true; await sleep(250); }
  return false;
}
const must = async (check, label, ms) => { if (!await until(check, ms)) throw new Error('timeout:' + label); };
// 单项失败只记在该项上，其余项继续测。
async function item(report, name, fn) {
  const rec = report.items[name] = {};
  const from = report.modelRequests.length;
  try { await fn(rec); rec.completed = true; } catch (error) { rec.completed = false; rec.error = String(error.message).split('\n')[0]; }
  rec.requests = report.modelRequests.slice(from).map(r => r.n);
}

// ---------- 原生网页版 ----------
async function web(round, report) {
  const { chromium } = require(depArg);
  const temp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'dsh-slash-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(SystemRoot|ComSpec|windir|Path|PATHEXT|SystemDrive|ProgramFiles|NUMBER_OF_PROCESSORS)$/i.test(k)));
  for (const k of ['HOME', 'USERPROFILE', 'TEMP', 'TMP']) env[k] = root;
  for (const k of ['APPDATA', 'LOCALAPPDATA', 'DSH_HOME']) { env[k] = path.join(root, k === 'DSH_HOME' ? '.dsh' : k); fs.mkdirSync(env[k]); }
  env.PARITY_TEST_KEY = 'mock';
  installSkill(path.join(root, '.agents'), SKILLS.agents);
  installSkill(path.join(root, '.dsh'), SKILLS.dsh);
  for (const skill of Object.values(TYPED)) installSkill(path.join(root,skill.dir),skill);
  const cwd = path.join(root, 'project'); fs.mkdirSync(cwd);
  const model = await fakeModel(report.modelRequests);
  fs.writeFileSync(path.join(env.DSH_HOME, 'cordis.patch.yml'), JSON.stringify([
    ...['desktop-product-telemetry', 'product-analytics', 'session-title-llm'].map(id => ({ id, disabled: true })),
    { id: 'llm-pi-ai', config: { providers: { 'parity-test': { api: 'openai-completions', baseURL: model.origin + '/v1', apiKeyEnv: 'PARITY_TEST_KEY',
      models: [{ id: MODEL, contextWindow: 128000, maxTokens: 4096 }] } } } },
    { id: 'agent-default-model', config: { provider: 'parity-test', model: MODEL } }]));
  let proc, browser, page, raw = '';
  try {
    const port = await freePort();
    proc = cp.spawn(process.execPath, [entry, '--profile', 'web', '--no-open', '--port', String(port)], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const s of [proc.stdout, proc.stderr]) s.on('data', b => raw += b);
    const re = new RegExp('http://(?:127[.]0[.]0[.]1|localhost):' + port + '[^\\s]*');
    await must(() => re.test(raw) || proc.exitCode !== null, 'web-url', 90000);
    const url = raw.match(re)?.[0];
    if (!url) throw new Error('no web url');
    browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true, env, args: ['--disable-background-networking', '--disable-sync', '--no-first-run'] });
    page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
    await page.route('**/*', r => new URL(r.request().url()).origin === new URL(url).origin ? r.continue() : r.abort());
    await page.goto(url, {timeout: 60000}); await sleep(2700);
    page.setDefaultTimeout(15000);
    for (const text of ['Continue', 'Default workspace']) {
      const target = page.getByText(text, { exact: true }).last();
      try { await target.waitFor({ timeout: 120000 }); await target.click(); } catch (error) { await page.screenshot({ path: path.join(out, `web-r${round}-first-run.png`) }); throw error; }
      await sleep(900);
    }
    await page.keyboard.press('Escape');
    const box = () => page.locator('[contenteditable=true]').last();
    const body = () => page.locator('body').innerText();
    const shot = name => page.screenshot({ path: path.join(out, `web-r${round}-${name}.png`) });
    const fresh = async () => { await box().click(); await page.keyboard.press('Control+A'); await page.keyboard.press('Delete'); };
    const submit = async () => { await page.keyboard.press('Enter'); await sleep(600); };

    for (const [key, skill] of Object.entries(TYPED).sort(([a],[b])=>round%2?b.localeCompare(a):a.localeCompare(b))) await item(report, 'manual-'+key, async rec=>{
      const ask='SKILLASK_manual_'+key+'_R'+round;
      await fresh(); await page.keyboard.type('/'+skill.name+' '+ask,{delay:40});
      const from=report.modelRequests.length;
      await submit();
      await must(()=>report.modelRequests.slice(from).some(r=>r.ask.includes(ask)),'manual-request');
      rec.bodyInRequest=report.modelRequests.slice(from).some(r=>r.ask.includes(ask)&&r.skillBodies.includes(skill.body));
      await sleep(1500);
    });
    for (const [key, skill] of Object.entries(SKILLS)) await item(report, 'skill-' + key, async rec => {
      await fresh(); await page.keyboard.type('/' + skill.name.slice(0, 5), { delay: 60 });
      rec.listed = await until(async () => (await body()).includes(skill.name), 10000);
      await shot(`skill-${key}-menu`);
      if (!rec.listed) return;
      await page.keyboard.press('Enter'); await sleep(600);
      rec.boxAfterPick = await box().innerText();
      await page.keyboard.type(` SKILLASK_${key}_R${round}`);
      const from = report.modelRequests.length;
      await submit();
      await must(() => report.modelRequests.slice(from).some(r => r.ask.includes('SKILLASK_' + key)), 'skill-request');
      await sleep(1500);
      const rows = report.modelRequests.slice(from).filter(r => r.ask.includes('SKILLASK_' + key));
      rec.bodyInRequest = rows.some(r => r.skillBodies.includes(skill.body));
      rec.askInRequest = rows[0].ask;
      await shot(`skill-${key}-sent`);
    });
    await item(report, 'subagent', async rec => {
      await fresh(); await page.keyboard.type(`SUBTASK_R${round} delegate this`);
      const from = report.modelRequests.length;
      await submit();
      rec.childRequested = await until(() => report.modelRequests.slice(from).some(r => r.child), 60000);
      rec.parentSawChildAnswer = await until(() => report.modelRequests.slice(from).some(r => !r.child && r.sawChildAnswer), 30000);
      await sleep(3000);
      const screen = await body();
      rec.childShownInUi = /parity child probe|agent-1/.test(screen);
      await shot('subagent');
    });
    await item(report, 'slash-menu', async rec => {
      await fresh(); await page.keyboard.type('/'); await sleep(1200);
      const snapshot = () => page.evaluate(() => {
        const options = [...document.querySelectorAll('[role=option], [role=menuitem]')].filter(e => e.getClientRects().length);
        const labels = options.map(e => e.innerText || '');
        const match = t => /^\/?plan(?:\s|$)/i.test(t.trim());
        const exact = [...document.querySelectorAll('body *')].filter(e => !e.childElementCount &&
          !e.closest('[contenteditable=true]') && e.getClientRects().length && /^\/?plan$/i.test(e.textContent.trim()));
        return { count: options.length, listed: labels.some(match) || exact.length > 0,
          trailing: exact.some(e => /\s$/.test(e.textContent)) };
      });
      rec.initial = await snapshot();
      await page.keyboard.type('pla', { delay: 60 }); await sleep(800);
      rec.filtered = await snapshot();
      await shot('plan-menu');
      await page.keyboard.press('Escape');
    });
    await item(report, 'plan', async rec => {
      await fresh(); await page.keyboard.type(`/plan PLANTASK_R${round} design it`, { delay: 15 });
      const from = report.modelRequests.length;
      await submit();
      await must(() => report.modelRequests.length > from, 'plan-request');
      rec.policyInRequest = report.modelRequests[from].planPolicy;
      rec.exitToolOffered = report.modelRequests[from].planTool;
      rec.reviewShown = await until(async () => (await body()).includes('PLAN_STEP_ONE') || (await body()).includes('PLAN_HEADING_Z'), 40000);
      await sleep(1500);
      await shot('plan-review');
      rec.buttons = (await page.getByRole('button').allInnerTexts()).map(t => t.trim()).filter(Boolean).slice(-15);
      const approve = page.getByRole('button', { name: /approve|implement|start|execute|proceed/i }).last();
      rec.approveButton = await approve.count() ? (await approve.innerText()).trim() : null;
      if (rec.approveButton) {
        await approve.click();
        rec.continuedAfterApprove = await until(() => report.modelRequests.slice(from).some(r => r.results.length), 30000);
        rec.toolResult = report.modelRequests.slice(from).find(r => r.results.length)?.results[0];
      }
      await sleep(1500); await shot('plan-after');
    });
  } finally {
    await browser?.close().catch(() => {});
    if (proc && proc.exitCode === null) cp.spawnSync('taskkill.exe', ['/pid', String(proc.pid), '/t', '/f'], { windowsHide: true });
    model.close();
    await sleep(800);
    if (path.dirname(root) === temp && path.basename(root).startsWith('dsh-slash-')) {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch (e) { report.cleanupError = e.code; }
    }
  }
}

// ---------- HUB-H 隐藏窗口 ----------
async function hubWindow(round, report) {
  // The test launcher preserves some parent variables. Never forward the
  // operator's credentials, CLI overrides or DSH directories to this window.
  for (const key of Object.keys(process.env)) {
    if (!/^(PATH|PATHEXT|SystemRoot|windir|SystemDrive|ComSpec|TEMP|TMP|USERPROFILE|HOME|LOCALAPPDATA|APPDATA|NUMBER_OF_PROCESSORS|PROGRAMFILES)$/i.test(key)) delete process.env[key];
  }
  const APP = fs.realpathSync(depArg);
  const { launchIsolatedHub, gracefulQuit } = require(path.join(APP, 'tests/helpers/hub-launcher'));
  const { connectFirstPage } = require(path.join(APP, 'tests/helpers/cdp-client'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-slash-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data');
  const real = fs.mkdtempSync(path.join(os.homedir(), 'hub-slash-e2e-')); // DSH 沙箱要求工作目录和 TEMP 在用户目录下
  for (const d of [path.join(real, 'tmp'), data, path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local'), path.join(home, '.continue'), path.join(home, '.dsh'), path.join(data, 'api-gateway')]) fs.mkdirSync(d, { recursive: true });
  installSkill(path.join(home, '.agents'), SKILLS.agents);
  installSkill(path.join(home, '.dsh'), SKILLS.dsh);
  for (const skill of Object.values(TYPED)) installSkill(path.join(home,skill.dir),skill);
  const model = await fakeModel(report.modelRequests);
  fs.writeFileSync(path.join(data, 'api-gateway/gateway.json'), JSON.stringify({ baseURL: model.origin + '/v1' }));
  fs.writeFileSync(path.join(home, '.continue/config.json'), JSON.stringify({ models: [{ title: '部门网关', provider: 'openai', apiBase: model.origin + '/v1', apiKey: KEY, model: MODEL }] }));
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ acp: { nodePath: process.execPath, providers: { 'deepseek-acp': { entryPath: entry, model: MODEL } }, companyApi: { baseURL: model.origin + '/v1', apiKey: KEY, model: MODEL } } }));
  const sys = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    // The outer runner also has its own DSH_HOME. Keep both skill fixtures
    // inside this window's profile, even when run from another DSH session.
    DSH_HOME: path.join(home, '.dsh'), DSH_AGENTS_HOME: path.join(home, '.agents'),
    TEMP: path.join(real, 'tmp'), TMP: path.join(real, 'tmp'), AI_HUB_WORKSPACE_ROOT: path.join(real, 'workspaces'),
    CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'),
    AI_HUB_CODEAGENT_SERVE: '0', AI_HUB_DSH_START_TIMEOUT_MS: '300000',
    PATH: [path.resolve(path.dirname(entry), '..', '..', '..', '.bin'), path.dirname(process.execPath), sys, path.join(sys, 'WindowsPowerShell/v1.0')].join(';'),
    ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', OPENAI_API_KEY: '', OPENAI_BASE_URL: '',
    HUB_CODEX_API_KEY: '', HUB_CLAUDE_API_KEY: '', AI_HUB_TOKEN_PLAN_KEY: '', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' };
  const checkout = /^(.*)[\\/]apps[\\/]cli[\\/]lib[\\/]bin\.js$/i.exec(entry)?.[1];
  let hub, cdp, registration;
  try {
    if (checkout) {
      const projects = path.join(home, 'AppData/Local/pnpm/store/v11/projects');
      fs.mkdirSync(projects, { recursive: true });
      const link = path.join(projects, 'e2e-checkout');
      fs.symlinkSync(checkout, link, 'junction');
      registration = link;
      env.AI_HUB_E2E_REAL_DSH = '1';
    }
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'slash', extraEnv: env, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    const ev = x => cdp.eval(x);
    const q = JSON.stringify;
    const sel = s => `document.querySelector(${q(s)})`;
    const shot = async name => { await sleep(400); const img = await cdp.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, `window-r${round}-${name}.png`), Buffer.from(img.data, 'base64')); };
    const click = async find => {
      const p = await ev(`(()=>{const e=${find};if(!e)throw Error('missing');e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('hidden');return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, ...p, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
    };
    const wait = (expr, label, ms) => must(() => ev(expr), label, ms);
    await ev("localStorage.setItem('hub.launch.f1.advOpen','1')");
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait('typeof sessions !== "undefined"', 'renderer', 90000);
    await ev(`window.WorkspaceController?.openNewSessionModal?.({kind:'deepseek-acp'})`);
    await wait(`${sel('#new-session-submit')}?.getBoundingClientRect().width > 0`, 'launcher');
    const kind = '.new-session-option[data-kind="deepseek"]';
    for (let i = 0; i < 5; i++) { await click(sel(kind)).catch(() => {}); if (await ev(`${sel(kind)}?.getAttribute('aria-pressed')==='true'`)) break; await sleep(400); }
    if (checkout) {
      await must(async () => {
        const chosen = await ev(`require('electron').ipcRenderer.invoke('harness:peek-all').then(r=>{const d=(r?.value||r)?.dsh;return d?.verdict==='ok'&&d.chosen?.path})`);
        return chosen && fs.existsSync(chosen) && fs.realpathSync(chosen).toLowerCase() === entry.toLowerCase();
      }, 'workspace', 90000);
      await wait(`!${sel('#new-session-submit')}.disabled`, 'submit', 60000);
    }
    await sleep(600);
    const known = await ev('JSON.stringify([...sessions.keys()])');
    await click(sel('#new-session-submit'));
    await wait(`[...sessions.values()].some(x=>!${known}.includes(x.id))`, 'session');
    const id = await ev(`[...sessions.values()].find(x=>!${known}.includes(x.id)).id`);
    const idle = (ms = 300000) => wait(`(()=>{const s=sessions.get(${q(id)}),r=s?.nativeRuntime;return !!s&&!!s.acpSid&&r?.connection==='connected'&&['idle','completed'].includes(r?.state||'idle')})()`, 'idle', ms);
    await idle();
    const acp=path.join(data,'acp');
    report.mounts=[];
    for (const dir of fs.readdirSync(acp,{withFileTypes:true}).filter(d=>d.isDirectory())) {
      const base=path.join(acp,dir.name);
      for(const file of fs.readdirSync(base).filter(f=>/^acp-route.*\.yaml$/.test(f))){
        const patch=JSON.parse(fs.readFileSync(path.join(base,file),'utf8'));
        const roots=patch.find(x=>x.id==='skill-filesystem')?.config;
        report.mounts.push({dsh:roots?.dshHome===path.join(home,'.dsh'),agents:roots?.agentsHome===path.join(home,'.agents')});
      }
    }
    const composer = sel('#terminal-panel .floating-input-box');
    const panel = () => ev(`${sel('#terminal-panel')}?.innerText||''`);
    const rows = () => ev(`[...document.querySelectorAll('.hub-slash-pop:not([hidden]) .hub-slash-row')].map(r=>r.dataset.insert)`);
    const clear = async () => {
      await ev(`selectSession(${q(id)})`).catch(() => {});
      await wait(`${composer}?.offsetParent!=null`, 'composer');
      await click(composer);
      for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
      for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
      await sleep(200);
    };
    const type = async text => { await cdp.send('Input.insertText', { text }); await sleep(300); };
    const send = async () => { await click(sel('#terminal-panel .floating-input-send')); await sleep(600); };

    for (const [key,skill] of Object.entries(TYPED).sort(([a],[b])=>round%2?b.localeCompare(a):a.localeCompare(b))) await item(report,'manual-'+key,async rec=>{
      const ask='SKILLASK_manual_'+key+'_R'+round;
      await clear();await type('/'+skill.name+' '+ask);
      const from=report.modelRequests.length;
      await send();
      await must(()=>report.modelRequests.slice(from).some(r=>r.ask.includes(ask)),'manual-request');
      rec.bodyInRequest=report.modelRequests.slice(from).some(r=>r.ask.includes(ask)&&r.skillBodies.includes(skill.body));
      await idle(60000);
    });
    await item(report, 'slash-menu', async rec => {
      await clear(); await type('/');
      await until(async () => (await rows()).length, 10000);
      await sleep(1000);
      rec.rows = await rows();
      rec.count = rec.rows.length;
      rec.exact = rec.rows.filter(s => s === '/plan').length;
      rec.trailing = rec.rows.some(s => s.trim() === '/plan' && s !== '/plan');
      rec.visible = await ev(`[...document.querySelectorAll('.hub-slash-pop:not([hidden]) .hub-slash-row')].filter(e=>{
        const r=e.getBoundingClientRect();return e.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
      }).map(e=>e.dataset.insert)`);
      await shot('slash-menu');
    });
    for (const [key, skill] of Object.entries(SKILLS)) await item(report, 'skill-' + key, async rec => {
      const ask = `SKILLASK_${key}_R${round}`;
      await clear(); await type('/'); await sleep(500); await type(skill.name.slice(0, 5)); await sleep(1500);
      rec.listed = (await rows()).includes('/' + skill.name);
      await shot(`skill-${key}-menu`);
      if (rec.listed) {
        await click(`document.querySelector('.hub-slash-row[data-insert="/${skill.name}"]')`);
        await sleep(400); await type(' ' + ask);
      } else {
        // 点不出来时另测：手打完整 /技能名，看引擎认不认。
        rec.typedManually = true;
        await clear(); await type(`/${skill.name} ${ask}`);
      }
      const from = report.modelRequests.length;
      await send();
      const got = () => report.modelRequests.slice(from).filter(r => r.ask.includes(ask));
      rec.reachedModel = await until(() => got().length, 60000);
      rec.bodyInRequest = got().some(r => r.skillBodies.includes(skill.body));
      rec.askInRequest = got()[0]?.ask;
      await sleep(1500); await shot(`skill-${key}-sent`);
      await idle(60000);
    });
    await item(report, 'subagent', async rec => {
      await clear(); await type(`SUBTASK_R${round} delegate this`);
      const from = report.modelRequests.length;
      await send();
      rec.childRequested = await until(() => report.modelRequests.slice(from).some(r => r.child), 60000);
      rec.parentSawChildAnswer = await until(() => report.modelRequests.slice(from).some(r => !r.child && r.sawChildAnswer), 30000);
      await sleep(3000);
      const screen = await panel();
      rec.childShownInUi = /parity child probe|agent-1/.test(screen);
      rec.screenTail = screen.slice(-500);
      await shot('subagent');
      await idle(60000);
    });
    await item(report, 'plan', async rec => {
      await clear(); await type('/'); await type('pla');
      const option = sel('.hub-slash-pop:not([hidden]) .hub-slash-row[data-insert="/plan"]');
      await wait(`!!${option}?.offsetParent`, 'plan-option', 10000);
      await checkHit(option);
      await click(option); await sleep(300);
      rec.picked = await ev(`${composer}.textContent.replace(/\u00a0/g,' ') === '/plan '`);
      if (!rec.picked) throw Error('plan-completion');
      await type(`PLANTASK_R${round} design it`);
      const from = report.modelRequests.length;
      await send();
      rec.reachedModel = await until(() => report.modelRequests.length > from, 40000);
      const first = report.modelRequests[from];
      rec.policyInRequest = first?.planPolicy; rec.exitToolOffered = first?.planTool; rec.sentAsLiteralText = first?.literalSlashPlan;
      rec.reviewShown = await until(async () => /PLAN_STEP_ONE|PLAN_HEADING_Z/.test(await panel()), 30000);
      await sleep(1500);
      rec.screenTail = (await panel()).slice(-700);
      rec.buttons = await ev(`[...document.querySelectorAll('#terminal-panel button')].filter(b=>b.offsetParent).map(b=>b.innerText.trim()).filter(Boolean).slice(-15)`);
      await shot('plan-review');
      const approve = sel('button[data-kind="plan-approve"]');
      rec.approveButton = await ev(`(${approve})?.innerText?.trim()||null`);
      if (rec.approveButton) {
        await checkHit(approve);
        await click(approve);
        rec.continuedAfterApprove = await until(() => report.modelRequests.slice(from).some(r => r.results.length), 30000);
      }
      rec.toolResult = report.modelRequests.slice(from).find(r => r.results.length)?.results[0];
      await sleep(1500); await shot('plan-after');
      if (!rec.continuedAfterApprove) throw Error('approval-not-received');
      await idle(60000);
      rec.afterApprove = await probe('approve');
      await clear(); await type(`/plan PLANTASK_R${round}_discuss design it`);
      const second = report.modelRequests.length;
      await send();
      const feedback = sel('textarea[aria-label="计划修改意见"]');
      const discuss = sel('button[data-kind="plan-discuss"]');
      await wait(`!!${discuss}?.offsetParent`, 'discuss', 30000);
      await checkHit(feedback); await click(feedback); await type('FEEDBACK_KEEP_' + round);
      await shot('plan-discuss');
      await checkHit(discuss); await click(discuss);
      rec.feedback = await until(() => report.modelRequests.slice(second)
        .some(r => r.results.some(t => t.includes('FEEDBACK_KEEP_' + round))), 30000);
      await idle(60000);
      rec.afterDiscuss = await probe('discuss');
      await clear(); await type('/plan off');
      const beforeOff = report.modelRequests.length;
      await send(); await idle(60000);
      rec.offRequests = report.modelRequests.length - beforeOff;
      rec.afterOff = await probe('off');
      async function checkHit(target) {
        const hit = await ev(`(()=>{const e=${target};e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();
          return e.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))})()`);
        if (!hit) throw Error('plan-control-covered');
      }
      async function probe(stage) {
        const ask = 'SKILLASK_state_' + round + '_' + stage;
        await clear(); await type(ask);
        const start = report.modelRequests.length;
        await send();
        const got = () => report.modelRequests.slice(start).find(r => r.ask.includes(ask));
        await must(got, 'state-' + stage, 30000);
        await idle(60000);
        return got().planState;
      }
    });
  } finally {
    if (registration) {
      try { fs.unlinkSync(registration); registration = null; }
      catch (e) { report.cleanupError = e.code; }
    }
    if (cdp) await cdp.close().catch(() => {});
    if (hub) { report.teardown = await gracefulQuit(hub).catch(e => e.message); fs.writeFileSync(path.join(out, `window-r${round}-hub.log`), hub.log().join('\n')); }
    model.close();
    for (const d of registration ? [real] : [root, real]) try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch (e) { report.cleanupError = e.code; }
  }
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  if (fs.readdirSync(out).length) throw Error('请使用新的空证据目录');
  const dsh = JSON.parse(fs.readFileSync(path.join(path.dirname(entry), '../package.json'), 'utf8')).version;
  for (let round = 1; round <= Number(roundsArg); round++) {
    const report = { side, round, dsh, node: process.version, startedAt: new Date().toISOString(), items: {}, modelRequests: [] };
    try { await (side === 'web' ? web : hubWindow)(round, report); }
    catch (error) { report.fatal = String(error.stack).slice(0, 800); process.exitCode = 1; }
    const skillsPassed = Object.keys(SKILLS).every(key => {
      const pick = report.items['skill-' + key], typed = report.items['manual-' + key];
      return pick?.completed && pick.listed && pick.bodyInRequest && typed?.completed && typed.bodyInRequest;
    });
    const plan = report.items.plan;
    report.planPassed = !!(plan?.completed && plan.reviewShown && plan.continuedAfterApprove && plan.exitToolOffered
      && (side === 'web' || (!plan.sentAsLiteralText && plan.afterApprove === 'inactive' && plan.feedback
        && plan.afterDiscuss === 'active' && plan.offRequests === 0 && plan.afterOff === 'inactive')));
    if (!report.planPassed || !skillsPassed || report.cleanupError || Object.values(report.items).some(x => !x.completed)) process.exitCode = 1;
    fs.writeFileSync(path.join(out, `${side}-r${round}.json`), JSON.stringify(report, null, 1));
    console.log(side, round, report.fatal ? 'FATAL ' + report.fatal.split('\n')[0] : '', JSON.stringify(report.items,
      (k, v) => ['screenTail', 'requests'].includes(k) ? undefined : v));
  }
})();
