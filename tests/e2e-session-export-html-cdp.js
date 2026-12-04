'use strict';
// 会话导出为网页（2026-12-05）真实 Hub 回归：隔离 Hub、模拟 CodeAgent、合成一段带思考/工具/代码/恶意 HTML 的历史，无头。
// 1) 右上「⋯」菜单点「导出为网页」→ 右下角立刻显示进度，完成给「打开所在文件夹」（不点，免得弹资源管理器）；
// 2) 产物单文件离线、思考与工具默认折叠、<script> 原样显示不执行、隐私字段不出现；无头浏览器 1440 宽和手机宽各截一张；
// 3) 再点「导出这段对话 .md」，Markdown 导出照旧。截图写到 HUB_E2E_ARTIFACT_DIR。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'export-html-e2e-'));
const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PERSONAL = path.join(ROOT, 'personal'), LOG = path.join(ROOT, 'fake.jsonl');
const OUT = process.env.HUB_E2E_ARTIFACT_DIR || path.join(ROOT, 'artifacts');
const PREFIX = process.env.HUB_E2E_SHOT_PREFIX || '20261205-m16-导出网页';
const EXPORT_MD = path.join(ROOT, 'exported.md'), EXPORT_HTML = path.join(ROOT, 'exported.html');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
async function wait(fn, label, timeout = 60000) {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await sleep(100); }
  throw Error('Timeout ' + label + (last ? ': ' + last.message : ''));
}
function ok(label, condition = true, detail = '') { assert(condition, label + (detail ? ' ' + detail : '')); console.log('PASS ' + label + (detail ? ' ' + detail : '')); }
const BROWSER = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p => fs.existsSync(p));

function writeHistory(file, sessionId) {
  const rows = []; let parent = null; let t = Date.now() - 120000;
  const push = (type, content, extra = {}) => {
    const id = crypto.randomUUID();
    rows.push(JSON.stringify({ type, sessionId, cwd: WORK, uuid: id, parentUuid: parent, timestamp: new Date(t += 1000).toISOString(),
      message: { role: type, content, ...extra } }));
    parent = id;
  };
  push('user', [{ type: 'text', text: '帮我看下登录页为什么报错，页面里有 <script>document.title="PWNED"</script> 这段' }]);
  push('assistant', [{ type: 'thinking', thinking: '先看登录页源码，再跑一下测试。', signature: 'x' },
    { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'npm test -- login', description: '跑登录页测试' } }], { model: 'GLM-5.2-WX-Auto', stop_reason: 'tool_use' });
  push('user', [{ type: 'tool_result', tool_use_id: 'tool-1', content: `FAIL login.test.js\n  期望 200，实际 500\n  at ${WORK}\\src\\login.js:42` }]);
  push('assistant', [{ type: 'tool_use', id: 'tool-2', name: 'Read', input: { file_path: path.join(WORK, 'src', 'login.js') } }], { model: 'GLM-5.2-WX-Auto', stop_reason: 'tool_use' });
  push('user', [{ type: 'tool_result', tool_use_id: 'tool-2', content: 'function login(user) {\n    return db.find(user.name);\n}' }]);
  push('assistant', [{ type: 'text', text: '**原因：**`user` 为空时直接取 `user.name`。改法：\n\n```js\nfunction login(user) {\n    if (!user) return null;\n    return db.find(user.name);\n}\n```\n\n| 场景 | 改前 | 改后 |\n|---|---|---|\n| 未登录 | 500 | 401 |\n\n<img src=x onerror="document.title=\'PWNED\'">' }],
    { model: 'GLM-5.2-WX-Auto', stop_reason: 'end_turn' });
  push('user', [{ type: 'text', text: '再画个流程图' }]);
  push('assistant', [{ type: 'text', text: '```mermaid\ngraph TD; 请求-->校验; 校验-->查库\n```' }], { model: 'GLM-5.2-WX-Auto', stop_reason: 'end_turn' });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.join('\n') + '\n');
}

function headless(args) {
  return execFileSync(BROWSER, ['--headless=new', '--disable-gpu', '--hide-scrollbars', `--user-data-dir=${path.join(ROOT, 'browser')}`, ...args],
    { windowsHide: true, encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'] });
}

async function run() {
  for (const dir of [DATA, WORK, PERSONAL, OUT]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(WORK, '.aiwork-root'), '');
  fs.writeFileSync(path.join(PERSONAL, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'fixture', expiresAt: Date.now() + 72 * 3600e3 } }));
  fs.writeFileSync(path.join(PERSONAL, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  const hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), label: 'export-html', windowMode: 'background', extraEnv: {
    AI_HUB_WORKSPACE_ROOT: WORK, AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, CODEAGENT_POOL_FAKE_LOG: LOG,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'scan'), CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    AI_HUB_SESSION_EXPORT_PATH: EXPORT_MD,
  } });
  const c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
  const shot = async name => { const image = await c.send('Page.captureScreenshot', { format: 'png' }); const file = path.join(OUT, `${PREFIX}-${name}.png`); fs.writeFileSync(file, Buffer.from(image.data, 'base64')); console.log('SHOT ' + file); };
  try {
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await c.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await wait(() => c.eval('document.readyState==="complete"&&typeof selectSession==="function"&&!!window.__codeagentAccountsOpen'), 'app ready');
    const invoke = (channel, payload) => c.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(channel)},${JSON.stringify(payload)})`);
    const created = await invoke('create-session', { kind: 'codeagent', opts: { cwd: WORK, title: '登录页报错 <b>排查</b>', codeagentAccount: 'personal' } });
    const session = await wait(async () => (await invoke('get-sessions')).find(s => s.id === created.id && s.ccSessionId), 'native identity');
    const native = await wait(() => fs.existsSync(LOG) && fs.readFileSync(LOG, 'utf8').trim().split('\n').map(JSON.parse).find(r => r.hubSession === session.id && r.configDir), 'native log');
    writeHistory(path.join(native.configDir, 'projects', WORK.replace(/[^A-Za-z0-9]/g, '-'), session.ccSessionId + '.jsonl'), session.ccSessionId);
    await c.eval(`selectSession(${JSON.stringify(session.id)},{forceScrollBottom:true})`);
    await wait(() => c.eval(`[...document.querySelectorAll('#msg-overlay>.turn-card')].some(x=>x.textContent.includes('流程图'))`), 'cards');
    await sleep(500);

    // 1) 真实点击：⋯ → 导出为网页
    await c.eval(`document.getElementById('btn-toolbar-more').click()`);
    const items = await c.eval(`[...document.querySelectorAll('#toolbar-more-actions button')].filter(b=>b.style.display!=='none').map(b=>b.textContent)`);
    ok('菜单里 Markdown 与网页两项并列', items.some(t => t.includes('导出这段对话')) && items.some(t => t.includes('导出为网页')), JSON.stringify(items));
    await shot('1-菜单两项并列');
    const firstFrame = await c.eval(`(()=>{[...document.querySelectorAll('#toolbar-more-actions button')].find(b=>b.textContent.includes('导出为网页')).click();
      const el=document.getElementById('session-export-status');return el&&el.style.display==='flex'?el.textContent:null;})()`);
    ok('点下当场显示进度', /正在/.test(firstFrame || ''), firstFrame);
    const doneText = await wait(() => c.eval(`(()=>{const el=document.getElementById('session-export-status');return el&&/已导出/.test(el.textContent)?el.textContent:null;})()`), 'export done', 30000);
    ok('完成后给「打开所在文件夹」', doneText.includes('打开所在文件夹'), doneText);
    await shot('2-导出完成提示');
    ok('产物写到 .html', fs.existsSync(EXPORT_HTML));

    // 2) 产物检查
    const html = fs.readFileSync(EXPORT_HTML, 'utf8');
    fs.copyFileSync(EXPORT_HTML, path.join(OUT, `${PREFIX}-产物.html`));
    const sessionNow = (await invoke('get-sessions')).find(s => s.id === session.id) || {};
    console.log('INFO 会话模型字段 ' + JSON.stringify({ currentModel: sessionNow.currentModel, model: sessionNow.model }));
    const head = (html.match(/<header[\s\S]*?<\/header>/) || [''])[0];
    ok('单文件离线：无外链脚本与样式', !/<script\b|<link\b|src="https?:/i.test(html));
    ok('页头：标题、后端/模型、导出时间、轮数', /登录页报错 &lt;b&gt;排查&lt;\/b&gt;/.test(html) && /后端\/模型：CodeAgent · GLM-5.2-WX-Auto</.test(html) && /导出时间：/.test(html) && /共 2 轮问答/.test(html), head);
    const folds = (html.match(/<details class="conversation-activity/g) || []).length;
    ok('思考与 2 个工具默认折叠', folds === 3 && !/<details[^>]*\bopen\b/.test(html), String(folds));
    ok('恶意 HTML 原样显示', html.includes('&lt;script&gt;document.title=') && html.includes('&lt;img src=x onerror='));
    ok('会话内部信息（记录目录、会话编号、本机用户名）不出现', !html.includes(native.configDir) && !html.includes(session.ccSessionId) && !html.includes(os.userInfo().username));
    ok('mermaid 保留源码', html.includes('mermaid 图（离线保留源码）'));
    ok('工具结果也导出（真实读取链路）', html.includes('期望 200，实际 500') && html.includes('return db.find(user.name);'));
    ok('CSP 禁 base 与表单提交', /base-uri 'none'; form-action 'none'/.test(html));
    if (BROWSER) {
      const url = 'file:///' + EXPORT_HTML.replace(/\\/g, '/');
      const dom = headless(['--dump-dom', url]);
      ok('浏览器打开后脚本没执行（标题没被改）', /<title>登录页报错/.test(dom) && !/PWNED<\/title>/.test(dom));
      headless([`--screenshot=${path.join(OUT, `${PREFIX}-3-产物1440宽.png`)}`, '--window-size=1440,1700', url]);
      headless([`--screenshot=${path.join(OUT, `${PREFIX}-4-产物手机宽.png`)}`, '--window-size=390,2400', url]);
      const opened = path.join(ROOT, 'opened.html');
      fs.writeFileSync(opened, html.replace(/<details class="conversation-activity/g, '<details open class="conversation-activity'));
      headless([`--screenshot=${path.join(OUT, `${PREFIX}-5-产物展开工具1440宽.png`)}`, '--window-size=1440,1900', 'file:///' + opened.replace(/\\/g, '/')]);
      console.log('SHOT 产物截图 3 张');
    }

    // 3) Markdown 导出照旧
    await c.eval(`document.getElementById('session-export-status').querySelector('button:last-child').click()`);
    await c.eval(`document.getElementById('btn-toolbar-more').click()`);
    await c.eval(`[...document.querySelectorAll('#toolbar-more-actions button')].find(b=>b.textContent.includes('导出这段对话')).click()`);
    await wait(() => fs.existsSync(EXPORT_MD), 'md export', 30000);
    const md = fs.readFileSync(EXPORT_MD, 'utf8');
    ok('Markdown 导出照旧：标题、轮数、只含问答', /^# 登录页报错/.test(md) && /共 2 轮问答 · 只含问答文字，不含工具调用过程/.test(md) && !md.includes('npm test'));
  } finally {
    try { await gracefulQuit(hub, { timeoutMs: 30000 }); } catch (error) { console.error('quit: ' + error.message); }
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* 临时目录 */ }
  }
}
run().then(() => process.exit(0), error => { console.error(error.stack); process.exit(1); });
