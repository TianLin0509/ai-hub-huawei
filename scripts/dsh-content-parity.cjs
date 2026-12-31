// 内容显示对照：公式、表格、长输出、文件写入/差异、附件。同一个回环假模型分别喂给 DSH 网页版和隔离 HUB-H 窗口。
//   node dsh-content-parity.cjs web <DSH入口> <新证据目录> <轮数> <playwright包目录>
//   node dsh-content-parity.cjs hub <DSH入口> <新证据目录> <轮数> <带 node_modules 的 HUB-H 代码目录>
// 只记录页面与磁盘上的实际结果；report.ok 只表示场景跑完，不表示显示正确。
'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http'),
  net = require('node:net'), cp = require('node:child_process'), zlib = require('node:zlib');
const { setTimeout: sleep } = require('node:timers/promises');

for (const key of Object.keys(process.env)) {
  if (!/^(PATH|PATHEXT|SystemRoot|windir|SystemDrive|ComSpec|TEMP|TMP|USERPROFILE|HOME|LOCALAPPDATA|APPDATA|NUMBER_OF_PROCESSORS|PROGRAMFILES)$/i.test(key)) delete process.env[key];
}

const KEY = 'sk-' + 'e2econtent'.repeat(3);
const MODEL = 'deepseek-v4.1-flash';
const SCENARIOS = ['render', 'long', 'file', 'edit', 'attach'];
const pad = n => String(n).padStart(4, '0');
const REPLY = {
  render: [
    'MATH-DOLLAR $a_{1}^{2}+1$ ;', '', '$$\\sum_{k=1}^{n} k$$', '', 'MATH-PAREN \\(b_{2}^{3}-4\\) ;', '', '\\[\\int_0^1 x\\,dx\\]', '',
    'PRICE $5 和 $10 结束', '', '| TBL-NAME | TBL-CENTER | TBL-RIGHT |', '|:---|:---:|---:|', '| row-one | 甲 | 1 |', '| row-two | 乙 $c_3$ | 22 |', '| row-three | `code` | 333 |',
    '', 'DONE-render-END'].join('\n'),
  long: ['```text', ...Array.from({ length: 600 }, (_, i) => `LINE-${pad(i + 1)} ${'x'.repeat(i === 299 ? 400 : 20)}`), '```', '', 'DONE-long-END'].join('\n'),
  file: 'DONE-file-END', edit: 'DONE-edit-END', attach: 'DONE-attach-END',
};
// 新建与修改分两轮：同一轮内的改动，页面可能只显示净结果，看不到旧行
const FILE_PLAN = { file: [
  ['write', { file_path: 'content-note.txt', content: 'alpha\nOLD-LINE\nomega\n' }],
], edit: [
  ['read', { file_path: 'content-note.txt' }],
  ['edit', { file_path: 'content-note.txt', old_string: 'OLD-LINE', new_string: 'NEW-LINE' }],
] };
const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => p?.text || '').join('\n') : '';

async function gateway(report) {
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url.startsWith('/api/usage/token')) return json(200, { data: { total_used: 1, unlimited_quota: true } });
    if (req.url === '/v1/models') return json(200, { data: [{ id: MODEL }] });
    if (req.url !== '/v1/chat/completions') return json(404, {});
    if (req.headers.authorization !== 'Bearer ' + KEY) return json(401, { error: { message: 'Invalid token' } });
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const messages = body.messages || [];
    let last = -1, tag = null;
    messages.forEach((m, i) => { const hit = m.role === 'user' && textOf(m.content).match(/CONTENT-(render|long|file|edit|attach)\b/); if (hit) { last = i; tag = hit[1]; } });
    const tools = (body.tools || []).map(t => t.function?.name);
    const results = last < 0 ? [] : messages.slice(last + 1).filter(m => m.role === 'tool').map(m => textOf(m.content));
    if (tag) {
      report.modelRequests.push({ tag, step: results.length, tools, results: results.map(r => r.slice(0, 600)) });
      if (tag === 'attach') {
        const users = messages.filter(m => m.role === 'user');
        const all = users.map(m => textOf(m.content)).join('\n');
        report.attachSeenByModel = {
          textBodyInline: all.includes('ATTACH-SECRET-TEXT'), mentionsTxt: all.includes('attach-doc'), mentionsPng: all.includes('attach-pic'),
          imageParts: users.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(p => p.type === 'image_url').length,
          lastUser: textOf(users.at(-1)?.content).slice(0, 1500),
        };
      }
    }
    const step = FILE_PLAN[tag]?.[results.length];
    const call = step && tools.includes(step[0]) ? step : null;
    const id = 'chat-' + Date.now() + Math.random().toString(36).slice(2, 8);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({ id, model: body.model, choices: [{ index: 0, delta, finish_reason }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }) + '\n\n');
    if (call) {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + id.slice(-8), type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] });
      send({}, 'tool_calls');
    } else {
      const content = tag ? REPLY[tag] : 'ok';
      for (let i = 0; i < content.length; i += 2000) send({ role: 'assistant', content: content.slice(i, i + 2000) });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

// 两侧共用的页面观测（序列化到浏览器里执行，只读渲染结果）
function observe(rootSelector) {
  const root = document.querySelector(rootSelector) || document.body;
  const text = root.innerText;
  const visible = e => !!(e.getClientRects().length);
  const all = s => [...root.querySelectorAll(s)];
  const table = all('table').find(t => t.innerText.includes('TBL-NAME'));
  const scrollers = all('*').filter(e => visible(e) && e.textContent.includes('LINE-0') && /(auto|scroll)/.test(getComputedStyle(e).overflowY + getComputedStyle(e).overflowX))
    .slice(-4).map(e => ({ tag: e.tagName, cls: String(e.className).slice(0, 80), clientH: e.clientHeight, scrollH: e.scrollHeight, clientW: e.clientWidth, scrollW: e.scrollWidth }));
  return {
    math: {
      nodes: all('.katex, mjx-container, math').length, display: all('.katex-display, mjx-container[display="true"]').length,
      tex: [...new Set(all('annotation').map(a => a.textContent))], errors: all('.katex-error').map(e => e.textContent),
      rawLeft: ['$a_{1}', '$$', '\\(b_', 'b_{2}^{3}', '\\[', '\\int_0^1', '\\sum_{k', '$c_3$'].filter(s => text.includes(s)),
      priceIntact: text.includes('$5 和 $10'),
    },
    table: table ? { rows: table.rows.length, cols: table.rows[0].cells.length, align: [...table.rows[1].cells].map(c => getComputedStyle(c).textAlign), text: table.innerText, visible: visible(table) } : null,
    long: { first: text.includes('LINE-0001'), middle: text.includes('LINE-0300'), last: text.includes('LINE-0600'), linesInText: (text.match(/LINE-\d{4}/g) || []).length, scrollers,
      expanders: all('button, [role=button]').filter(b => visible(b) && /展开|更多|expand|show (all|more)|more lines/i.test(b.innerText || b.getAttribute('aria-label') || '')).map(b => (b.innerText || b.getAttribute('aria-label')).slice(0, 60)) },
    file: { name: text.includes('content-note.txt'), oldLine: text.includes('OLD-LINE'), newLine: text.includes('NEW-LINE'),
      diffNodes: all('[class*=diff i]').filter(visible).map(e => String(e.className).slice(0, 80)).slice(0, 20) },
    attach: { txt: text.includes('attach-doc'), png: text.includes('attach-pic'), images: all('img').filter(visible).map(i => ({ alt: i.alt, w: i.naturalWidth, h: i.naturalHeight })).filter(i => i.w === 48) },
  };
}

function fixtures(dir) {
  const crc = buf => { let c = ~0; for (const b of buf) { c ^= b; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return (~c) >>> 0; };
  const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]), head = Buffer.alloc(4), tail = Buffer.alloc(4); head.writeUInt32BE(data.length); tail.writeUInt32BE(crc(body)); return Buffer.concat([head, body, tail]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(48, 0); ihdr.writeUInt32BE(48, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = Buffer.concat(Array.from({ length: 48 }, () => Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: 48 }, () => [200, 40, 40]).flat())])));
  const txt = path.join(dir, 'attach-doc.txt'), png = path.join(dir, 'attach-pic.png');
  fs.writeFileSync(txt, 'ATTACH-SECRET-TEXT 本地测试文件\n');
  fs.writeFileSync(png, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]));
  return [txt, png];
}

function findFiles(dir, name, depth = 7, out = []) {
  let entries = []; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && depth && e.name !== 'node_modules') findFiles(p, name, depth - 1, out);
    else if (e.name === name) out.push({ path: p, content: fs.readFileSync(p, 'utf8') });
  }
  return out;
}
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

// ---------- 场景流程（两侧相同） ----------
async function scenarios(side, report, searchRoots, files) {
  for (const tag of SCENARIOS) {
    const row = report.scenarios[tag] = { approvals: [] };
    try {
      if (tag === 'attach') {
        await side.attach(files);
        await sleep(1500);
        row.composer = await side.composerText();
        await side.shot(tag + '-composer');
      }
      await side.send(`请处理 CONTENT-${tag} `);
      const end = Date.now() + 120000;
      for (;;) {
        const approved = await side.approve();
        if (approved) { row.approvals.push(approved); await side.shot(`${tag}-approval-${row.approvals.length}`); await side.clickApproval(); await sleep(800); continue; }
        if (await side.done(`DONE-${tag}-END`)) break;
        if (Date.now() > end) throw Error('等不到 DONE-' + tag);
        await sleep(300);
      }
      await sleep(2000);
      row.dom = await side.observe();
      await side.shot(tag);
      if (tag === 'render') { await side.reveal('TBL-NAME'); await side.shot(tag + '-table'); await side.reveal('MATH-DOLLAR'); await side.shot(tag + '-math'); }
      if (tag === 'long') { await side.reveal('DONE-long-END'); await side.shot(tag + '-end'); }
      if (tag === 'file' || tag === 'edit') {
        row.disk = searchRoots.flatMap(d => findFiles(d, 'content-note.txt'));
        row.diskMatches = row.disk.some(f => f.content.replace(/\r\n/g, '\n') === `alpha\n${tag === 'file' ? 'OLD' : 'NEW'}-LINE\nomega\n`);
        row.expanded = await side.expand('content-note.txt');
        await sleep(1000);
        row.domExpanded = await side.observe();
        await side.shot(tag + '-expanded');
      }
      fs.writeFileSync(path.join(side.out, `r${report.round}-${tag}-dom.txt`), await side.bodyText());
    } catch (error) {
      row.error = error.stack;
      await side.shot(tag + '-failure').catch(() => {});
      fs.writeFileSync(path.join(side.out, `r${report.round}-${tag}-failure-dom.txt`), String(await side.bodyText().catch(e => e.message)));
    }
  }
}

// ---------- DSH 网页版 ----------
async function webRound(report, out, dshEntry, playwrightDir) {
  const { chromium } = require(playwrightDir);
  const home = fs.mkdtempSync(path.join(os.homedir(), 'dsh-content-web-')); // DSH 沙箱要求工作目录在用户目录下
  const env = { ...process.env };
  for (const k of ['HOME', 'USERPROFILE']) env[k] = home;
  for (const k of ['APPDATA', 'LOCALAPPDATA', 'DSH_HOME', 'TEMP', 'TMP']) { env[k] = path.join(home, k === 'TMP' ? 'TEMP' : k); fs.mkdirSync(env[k], { recursive: true }); }
  env.PARITY_TEST_KEY = KEY;
  const project = path.join(home, 'project'); fs.mkdirSync(project);
  const files = fixtures(project);
  const gw = await gateway(report);
  fs.writeFileSync(path.join(env.DSH_HOME, 'cordis.patch.yml'), JSON.stringify([
    ...['desktop-product-telemetry', 'product-analytics', 'session-title-llm'].map(id => ({ id, disabled: true })),
    { id: 'llm-pi-ai', config: { providers: { 'parity-test': { api: 'openai-completions', baseURL: gw.origin + '/v1', apiKeyEnv: 'PARITY_TEST_KEY', models: [{ id: MODEL, contextWindow: 128000, maxTokens: 32768, input: ['text', 'image'] }] } } } },
    { id: 'agent-default-model', config: { provider: 'parity-test', model: MODEL } }]));
  let proc, browser, raw = '';
  try {
    const port = await freePort();
    proc = cp.spawn(process.execPath, [dshEntry, '--profile', 'web', '--no-open', '--port', String(port)], { cwd: project, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const s of [proc.stdout, proc.stderr]) s.on('data', b => raw += b);
    const re = new RegExp('http://(?:127[.]0[.]0[.]1|localhost):' + port + '[^\\s]*');
    for (let i = 0; i < 400 && !re.test(raw) && proc.exitCode === null; i++) await sleep(150);
    const url = raw.match(re)?.[0];
    if (!url) throw Error('网页版没有启动');
    browser = await chromium.launch({ executablePath: ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(f => fs.existsSync(f)), headless: true, env, args: ['--disable-background-networking', '--disable-sync', '--no-first-run'] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
    await page.route('**/*', r => new URL(r.request().url()).origin === new URL(url).origin ? r.continue() : r.abort());
    await page.goto(url); await sleep(2700);
    page.setDefaultTimeout(6000);
    for (const label of ['Continue', 'Default workspace']) {
      try { await page.getByText(label, { exact: true }).last().click({ timeout: 90000 }); } catch (error) {
        await page.screenshot({ path: path.join(out, `r${report.round}-boot-failure.png`) });
        fs.writeFileSync(path.join(out, `r${report.round}-boot-failure-dom.txt`), await page.locator('body').innerText());
        throw error;
      }
      await sleep(700);
    }
    await page.keyboard.press('Escape');
    const approval = () => page.getByRole('button', { name: /^(Allow|Allow once|Approve|允许|允许一次)$/i }).first();
    await scenarios({
      out,
      attach: async list => {
        const input = page.locator('input[type=file]');
        if (await input.count()) return input.first().setInputFiles(list);
        const chooser = page.waitForEvent('filechooser');
        await page.getByRole('button', { name: /attach|add file|upload|附件/i }).first().click();
        const menu = page.getByRole('menuitem', { name: /file|image|upload|文件/i }).first();
        if (await menu.isVisible().catch(() => false)) await menu.click();
        await (await chooser).setFiles(list);
      },
      composerText: () => page.locator('[contenteditable=true]').last().evaluate(e => (e.closest('form') || e.parentElement.parentElement.parentElement).innerText),
      send: async text => { await page.locator('[contenteditable=true]').last().fill(text); await page.getByRole('button', { name: 'Send message', exact: true }).click(); },
      approve: async () => await approval().isVisible().catch(() => false) ? (await page.locator('body').innerText()).slice(-1500) : null,
      clickApproval: () => approval().click(),
      done: async marker => (await page.locator('body').innerText()).includes(marker),
      observe: () => page.evaluate(observe, 'main'),
      reveal: text => page.getByText(text).last().scrollIntoViewIfNeeded().catch(() => {}),
      expand: async name => { const hit = page.getByText(name); const n = await hit.count(); let clicked = 0; for (let i = 0; i < n; i++) await hit.nth(i).click({ timeout: 1500 }).then(() => clicked++).catch(() => {}); return { matches: n, clicked }; },
      bodyText: () => page.locator('body').innerText(),
      shot: name => page.screenshot({ path: path.join(out, `r${report.round}-${name}.png`) }),
    }, report, [home], files);
  } finally {
    await browser?.close().catch(() => {});
    if (proc && proc.exitCode === null) cp.spawnSync('taskkill.exe', ['/pid', String(proc.pid), '/t', '/f'], { windowsHide: true });
    fs.writeFileSync(path.join(out, `r${report.round}-dsh.log`), raw.replace(/token=[^\s&]+/g, 'token=***'));
    gw.server.closeAllConnections(); gw.server.close();
    await sleep(700);
    try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch (e) { report.cleanupError = e.message; }
  }
}

// ---------- 隔离 HUB-H 窗口 ----------
async function hubRound(report, out, dshEntry, app) {
  const { launchIsolatedHub, gracefulQuit } = require(path.join(app, 'tests/helpers/hub-launcher'));
  const { connectFirstPage } = require(path.join(app, 'tests/helpers/cdp-client'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-content-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data');
  const real = fs.mkdtempSync(path.join(os.homedir(), 'hub-content-e2e-'));
  for (const d of [path.join(real, 'tmp'), data, path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local'), path.join(home, '.continue'), path.join(data, 'api-gateway')]) fs.mkdirSync(d, { recursive: true });
  const files = fixtures(real);
  const gw = await gateway(report);
  fs.writeFileSync(path.join(data, 'api-gateway/gateway.json'), JSON.stringify({ baseURL: gw.origin + '/v1' }));
  fs.writeFileSync(path.join(home, '.continue/config.json'), JSON.stringify({ models: [{ title: '部门网关', provider: 'openai', apiBase: gw.origin + '/v1', apiKey: KEY, model: MODEL }] }));
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ acp: { nodePath: process.execPath, providers: { 'deepseek-acp': { entryPath: dshEntry, model: MODEL } }, companyApi: { baseURL: gw.origin + '/v1', apiKey: KEY, model: MODEL } } }));
  const sys = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    TEMP: path.join(real, 'tmp'), TMP: path.join(real, 'tmp'), AI_HUB_WORKSPACE_ROOT: path.join(real, 'workspaces'),
    CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'),
    AI_HUB_CODEAGENT_SERVE: '0', AI_HUB_DSH_START_TIMEOUT_MS: '300000',
    PATH: [path.resolve(path.dirname(dshEntry), '..', '..', '..', '.bin'), path.dirname(process.execPath), sys, path.join(sys, 'WindowsPowerShell/v1.0')].join(';'),
    ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', OPENAI_API_KEY: '', OPENAI_BASE_URL: '',
    HUB_CODEX_API_KEY: '', HUB_CLAUDE_API_KEY: '', AI_HUB_TOKEN_PLAN_KEY: '', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' };
  let hub, cdp;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'content', extraEnv: env, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    const ev = x => cdp.eval(x), q = JSON.stringify, sel = s => `document.querySelector(${q(s)})`;
    const until = async (expr, label, timeout = 60000) => { const end = Date.now() + timeout; while (Date.now() < end) { if (await ev(expr).catch(() => false)) return; await sleep(200); } throw Error('Timeout: ' + label); };
    const click = async find => {
      const p = await ev(`(()=>{const e=${find};if(!e)throw Error('missing');e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('hidden');return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
    };
    await ev("localStorage.setItem('hub.launch.f1.advOpen','1')");
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('typeof sessions !== "undefined"', 'renderer ready');
    await ev(`window.WorkspaceController?.openNewSessionModal?.({kind:'deepseek-acp'})`);
    await until(`${sel('#new-session-submit')}?.getBoundingClientRect().width > 0`, 'launcher');
    const kind = '.new-session-option[data-kind="deepseek"]';
    for (let i = 0; i < 5; i++) { await click(sel(kind)).catch(() => {}); if (await ev(`${sel(kind)}?.getAttribute('aria-pressed')==='true'`)) break; await sleep(400); }
    await sleep(600);
    report.permission = await ev(`${sel('#new-session-permission')}.value`);
    const known = await ev('JSON.stringify([...sessions.keys()])');
    await click(sel('#new-session-submit'));
    await until(`[...sessions.values()].some(x=>!${known}.includes(x.id))`, 'session created');
    const id = await ev(`[...sessions.values()].find(x=>!${known}.includes(x.id)).id`);
    const idleExpr = `(()=>{const s=sessions.get(${q(id)}),r=s?.nativeRuntime;return !!s&&!!s.acpSid&&r?.connection==='connected'&&['idle','completed'].includes(r?.state||'idle')})()`;
    await until(idleExpr, 'idle', 330000);
    await ev(`selectSession(${q(id)})`).catch(() => {});
    const box = '#terminal-panel .floating-input-box';
    await until(`${sel(box)}?.offsetParent!=null`, 'composer');
    const approvalButton = `[...document.querySelectorAll('form button[data-kind="allow_once"]')].find(b=>b.offsetParent!==null)`;
    await scenarios({
      out,
      attach: async list => {
        const { root: doc } = await cdp.send('DOM.getDocument', {});
        const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: doc.nodeId, selector: '#terminal-panel .composer-attachment-picker' });
        if (!nodeId) throw Error('输入框没有附件选择器');
        await cdp.send('DOM.setFileInputFiles', { nodeId, files: list });
      },
      composerText: () => ev(`(${sel(box)}).parentElement.innerText`),
      send: async text => {
        await until(idleExpr, 'idle before send');
        await click(sel(box));
        await ev(`(()=>{const e=${sel(box)},r=document.createRange();r.selectNodeContents(e);r.collapse(false);const s=getSelection();s.removeAllRanges();s.addRange(r)})()`);
        await cdp.send('Input.insertText', { text });
        await sleep(300);
        await click(sel('#terminal-panel .floating-input-send'));
      },
      approve: () => ev(`(()=>{const b=${approvalButton};return b?b.closest('form').innerText:null})()`),
      clickApproval: () => click(approvalButton),
      // 用户消息里不含结束标记，出现即为回复已渲染
      done: async marker => await ev(`(${sel('#terminal-panel')}?.innerText||'').includes(${q(marker)})`) && await ev(idleExpr),
      observe: () => ev(`(${observe})('#terminal-panel')`),
      reveal: text => ev(`(()=>{const w=document.createTreeWalker(${sel('#terminal-panel')},NodeFilter.SHOW_TEXT);let n,hit;while(n=w.nextNode())if(n.data.includes(${q(text)})&&n.parentElement.offsetParent)hit=n.parentElement;hit?.scrollIntoView({block:'center'})})()`),
      expand: async name => {
        const find = `[...document.querySelectorAll('#terminal-panel summary, #terminal-panel button, #terminal-panel [role=button], #terminal-panel [aria-expanded]')].filter(e=>e.offsetParent!==null&&(e.innerText||'').includes(${q(name)})||e.offsetParent!==null&&e.getAttribute('aria-expanded')==='false'&&e.closest('#terminal-panel'))`;
        const labels = await ev(`(${find}).map(e=>(e.innerText||e.className).toString().slice(0,60))`);
        for (let i = 0; i < Math.min(labels.length, 12); i++) { await click(`(${find})[${i}]`).catch(() => {}); await sleep(300); }
        return { labels };
      },
      bodyText: () => ev('document.body.innerText'),
      shot: async name => { await sleep(300); const img = await cdp.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, `r${report.round}-${name}.png`), Buffer.from(img.data, 'base64')); },
    }, report, [real], files);
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    if (hub) { report.teardown = await gracefulQuit(hub).catch(e => e.message); fs.writeFileSync(path.join(out, `r${report.round}-hub.log`), hub.log().join('\n')); }
    gw.server.closeAllConnections(); gw.server.close();
    for (const d of [root, real]) try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch (e) { report.cleanupError = e.message; }
  }
}

(async () => {
  const [, , mode, dshEntry, out, rounds, dependency] = process.argv;
  if (!['web', 'hub'].includes(mode) || !dshEntry || !fs.existsSync(dshEntry) || !out || !/^[1-9]$/.test(rounds || '') || !dependency || !fs.existsSync(dependency)) {
    throw Error('用法：web|hub <DSH入口> <新证据目录> <轮数> <playwright包目录|HUB-H代码目录>');
  }
  fs.mkdirSync(out); // 已存在即报错，不覆盖旧证据
  let finished = 0;
  for (let round = 1; round <= Number(rounds); round++) {
    const report = { side: mode, round, ok: false, scenarios: {}, modelRequests: [] };
    try {
      await (mode === 'web' ? webRound : hubRound)(report, path.resolve(out), path.resolve(dshEntry), path.resolve(dependency));
      report.ok = SCENARIOS.every(s => report.scenarios[s] && !report.scenarios[s].error);
    } catch (error) { report.error = error.stack; }
    fs.writeFileSync(path.join(out, `r${round}-report.json`), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ side: mode, round, ok: report.ok, error: report.error?.split('\n')[0],
      scenarios: Object.fromEntries(Object.entries(report.scenarios).map(([k, v]) => [k, v.error?.split('\n')[0] || 'ran'])) }));
    if (report.ok) finished++;
  }
  process.exitCode = finished === Number(rounds) ? 0 : 1;
})().catch(error => { console.error(error.message); process.exitCode = 2; });
