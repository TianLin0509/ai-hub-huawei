'use strict';
// 新手三步「用部门 API key」真界面验收（2026-12-22）：点了之后必须看得见输入框，填好保存后回到三步并自动打勾。
// 起因：5.6.384 把接入统一到「连接管理」，Token 页把旧的「用 API key 开始」面板隐藏了，按钮还在展开那块隐藏面板，点了没反应。
//   N 全新：没装任何工具、没 Key → 点按钮 → 输入框可见 → 保存 → 第二步写「Key 已保存，还差工具」，三种工具都切到这个 Key
//   L 装了 CodeAgent 没登录、有 Claude Code → 保存后第二步打勾 →「开始第一个会话」选中的是这个 Key 的模型
//   I 从本机已有配置导入（存成单独来源）→ 第二步打勾 → 新会话选中这个来源
//   C 没有 Key，在同一个窗口一键领免费 Key（先登录假门户）→ 回到三步打勾
//   F 其余入口：启动中心「添加模型来源」、主页「添加 API Key」、Token 页「添加 API Key」，点了都看得见输入框
// 用法：node tests/e2e-20261222-newbie-dept-key-cdp.js [--out 目录] [--only N,L,I,C,F]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { startFakeAscend } = require('./helpers/fake-ascend-gateway');

const REPO = path.resolve(__dirname, '..');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const OUT = path.resolve(arg('--out', path.join(REPO, 'artifacts', '20261222-newbie-dept-key')));
const ONLY = arg('--only', 'N,L,I,C,F').split(',');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const KEY = ['sk', 'e2eNewbie20261222', 'AbCdEfGhIjKlMnOp'].join('-');
const FREE_KEY = 'sk-' + 'e2e0fake0free0key'; // 与 main.js 的隔离领取钩子一致
const report = { started: new Date().toISOString(), repo: REPO, scenarios: {}, failures: [] };
const check = (id, name, ok, detail = '') => { (report.scenarios[id] ||= []).push({ name, ok: !!ok, ...(ok ? {} : { detail: String(detail).slice(0, 300) }) }); if (!ok) report.failures.push(`${id} ${name}：${String(detail).slice(0, 200)}`); return !!ok; };

const LIB = `(()=>{const vis=e=>{if(!e)return false;const r=e.getBoundingClientRect();if(!r.width||!r.height||r.bottom<=0||r.top>=innerHeight)return false;
  const s=getComputedStyle(e);if(s.visibility==='hidden'||s.display==='none'||+s.opacity===0)return false;const h=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return !!h&&(h===e||e.contains(h)||h.contains(e))};
  const find=(sel,text)=>[...document.querySelectorAll(sel)].filter(e=>!text||e.textContent.includes(text));
  window.__n={vis,
    pt(sel,text){for(const e of find(sel,text)){e.scrollIntoView({block:'nearest'});if(vis(e)&&!e.disabled){const r=e.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}}}return null},
    seen(sel){return [...document.querySelectorAll(sel)].some(vis)},
    keyInput(){return [...document.querySelectorAll('input[type=password]')].some(vis)},
    canFill(){const at=s=>[...document.querySelectorAll('[data-cn-root] '+s)].some(vis);return at('[data-cn-key]')?'填 Key':at('textarea')?'整段粘贴':at('[data-cn="manual-entry"]')?'本机配置或手动填写':window.__n.keyInput()?'填 Key':''},
    connText(){return [...document.querySelectorAll('[data-cn-root]')].filter(vis).map(e=>e.innerText.replace(/\\s+/g,' ').slice(0,240)).join(' || ')},
    step(id){const e=document.querySelector('[data-fs-step="'+id+'"]');return e?{status:e.dataset.status,text:e.innerText.replace(/\\s+/g,' ').slice(0,260)}:null}};return true})()`;

async function open(id, { tools = [], loggedOutCodeagent = false, files = {}, env = {} } = {}) {
  const root = fs.mkdtempSync(path.join(process.env.TEMP || os.tmpdir(), 'newbie-key-')), data = path.join(root, 'data'), home = path.join(data, 'home'), bin = path.join(root, 'bin');
  for (const d of [data, home, bin]) fs.mkdirSync(d, { recursive: true });
  for (const [rel, text] of Object.entries(files)) { const f = path.join(home, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); }
  for (const t of tools) fs.writeFileSync(path.join(bin, t + '.cmd'), '@echo off\r\necho 2.9.0 (Claude Code)\r\n');
  const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  const hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'newbie-key-' + id, extraEnv: {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'), CLAUDE_HUB_HOME_DIR: home,
    PATH: [bin, system, path.dirname(process.execPath)].join(';'), AI_HUB_FIRST_STEPS: '1',
    AI_HUB_CODEAGENT_COMMAND: loggedOutCodeagent ? path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd') : path.join(root, 'no-such', 'codeagent.exe'),
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent-home'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
    CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', ...env } });
  const cdp = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 30000 });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const s = { id, root, data, hub, cdp, ev: e => cdp.eval(e) };
  s.until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { try { const v = await cdp.eval(expr); if (v) return v; } catch { /* 页面还没好 */ } await sleep(150); } return false; };
  s.shot = async name => { await sleep(350); const r = await cdp.send('Page.captureScreenshot', { format: 'png' }); fs.mkdirSync(OUT, { recursive: true }); fs.writeFileSync(path.join(OUT, `${id}-${name}.png`), Buffer.from((r.result || r).data, 'base64')); };
  s.click = async (sel, text = '', ms = 15000) => {
    const p = await s.until(`window.__n&&window.__n.pt(${JSON.stringify(sel)},${JSON.stringify(text)})`, ms);
    if (!p) throw new Error(`找不到可点的 ${sel} ${text}`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p });
    for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 });
  };
  s.type = async (sel, text) => { await s.click(sel); await s.ev(`document.activeElement.select&&document.activeElement.select()`); await cdp.send('Input.insertText', { text }); };
  if (!await s.until('document.readyState==="complete"&&!!window.__hubTokenOpen&&!!window.WorkspaceController', 60000)) throw new Error('界面没起来');
  await sleep(1500); await s.ev(LIB);
  return s;
}
const quit = async s => { try { s.cdp.close?.(); } catch { /* 已断 */ } await gracefulQuit(s.hub).catch(() => {}); };
async function toSteps(s) {
  await s.click('#btn-rail-accounts'); await sleep(600);
  await s.click('[data-tk="nav"][data-v="dept"]');
  if (!await s.until(`!!window.__n.step('model')&&window.__n.step('tool').status!=='run'`)) throw new Error('没出现新手三步');
}
async function pressDeptKey(s) {
  await s.shot('1-点击前');
  await s.click('[data-fs-act="api-key"]'); await sleep(1500);
  await s.shot('2-点击后');
  return check(s.id, '点「用部门 API key」后看得见 Key 输入框', await s.ev('window.__n.keyInput()'), '点击前后界面没有任何可见的 Key 输入框');
}
async function fillAndSave(s, origin) {
  await s.type('#hub-conn-dialog [data-cn-url]', origin + '/v1');
  await s.type('#hub-conn-dialog [data-cn-key]', KEY);
  await s.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await s.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  check(s.id, '填好按回车即验证保存，窗口自动关闭', await s.until(`!document.getElementById('hub-conn-dialog')?.open`, 40000), await s.ev(`document.getElementById('hub-conn-dialog')?.innerText||''`));
}
const providers = s => s.ev(`require('electron').ipcRenderer.invoke('company-api:get').then(r=>Object.fromEntries(Object.entries(r.providers||{}).map(([k,p])=>[k,[p.backend,p.upstream||'',p.model||''].join('/')])))`);
async function startAndReadPick(s, want) {
  await s.click('[data-fs-act="start"]');
  const got = await s.until(`(()=>{const m=document.getElementById('new-session-menu');if(!m||m.style.display==='none')return '';const c=document.querySelector('#new-session-model-cards [data-model-card][aria-checked="true"],#new-session-model-cards [data-model-card].selected');return c?c.dataset.modelCard:''})()`, 20000);
  await sleep(1200); await s.shot('4-开始第一个会话');
  const final = await s.ev(`document.querySelector('#new-session-model-cards [data-model-card][aria-checked="true"]')?.dataset.modelCard||''`);
  check(s.id, '「开始第一个会话」默认选中刚接入的来源', want.test(final || got || ''), `选中的是 ${final || got || '（无）'}`);
}

const RUN = {
  async N() {
    const gw = await startFakeAscend({ key: KEY }), s = await open('N');
    try {
      await toSteps(s);
      if (!await pressDeptKey(s)) return;
      await fillAndSave(s, gw.origin);
      const step = await s.until(`(()=>{const m=window.__n.step('model');return /已保存/.test(m?.text||'')&&m})()`, 15000);
      check('N', '回到三步，第二步写明 Key 已保存、还差工具', step, JSON.stringify(await s.ev(`window.__n.step('model')`)));
      const p = await providers(s);
      check('N', 'Claude Code、Codex、DSH 都切到这个 Key', ['claude', 'codex', 'deepseek-acp'].every(k => /^proxy\/gateway\//.test(p[k] || '')), JSON.stringify(p));
      await s.shot('3-保存后');
    } finally { await quit(s); gw.close?.(); }
  },
  async L() {
    const gw = await startFakeAscend({ key: KEY }), s = await open('L', { tools: ['claude'], loggedOutCodeagent: true });
    try {
      await toSteps(s);
      if (!await pressDeptKey(s)) return;
      await fillAndSave(s, gw.origin);
      check('L', '第二步自动打勾', await s.until(`window.__n.step('model')?.status==='ok'`, 15000), JSON.stringify(await s.ev(`window.__n.step('model')`)));
      await s.shot('3-保存后');
      await startAndReadPick(s, /^gw:/);
    } finally { await quit(s); gw.close?.(); }
  },
  async I() {
    const gw = await startFakeAscend({ key: KEY });
    const s = await open('I', { tools: ['claude'], files: { '.continue/config.json': JSON.stringify({ models: [{ apiBase: gw.origin + '/v1', apiKey: KEY, model: 'deepseek-v4.1-flash' }] }) } });
    try {
      await toSteps(s);
      if (!await pressDeptKey(s)) return;
      await s.click('#hub-conn-dialog [data-cn="imports"]');
      await s.click('#hub-conn-dialog [data-cn="allow"]');
      await s.click('#hub-conn-dialog [data-cn="adopt"]');
      check('I', '导入后窗口自动关闭', await s.until(`!document.getElementById('hub-conn-dialog')?.open`, 40000), await s.ev(`document.getElementById('hub-conn-dialog')?.innerText||''`));
      check('I', '第二步自动打勾', await s.until(`window.__n.step('model')?.status==='ok'`, 15000), JSON.stringify(await s.ev(`window.__n.step('model')`)));
      await s.shot('3-导入后');
      await startAndReadPick(s, /^gw@/);
    } finally { await quit(s); gw.close?.(); }
  },
  async C() {
    const gw = await startFakeAscend({ key: FREE_KEY });
    const portal = http.createServer((req, res) => {
      if (req.url.startsWith('/next/service/rest/my/w3account/')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"uid":"e2e"}'); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(`<!doctype html><meta charset="utf-8"><title>门户</title><body>${'门户首页内容 '.repeat(30)}</body>`);
    });
    await new Promise(r => portal.listen(0, '127.0.0.1', r));
    const s = await open('C', { tools: ['claude'], env: { CLAUDE_HUB_W3_URL: `http://127.0.0.1:${portal.address().port}/`, AI_HUB_W3_TEST_LOGIN_HEADLESS: '1', AI_HUB_W3_TEST_BLOCK_XGATE: '1', AI_HUB_TEST_FREE_CLAIM_GATEWAY: gw.origin + '/v1' } });
    try {
      await toSteps(s);
      if (!await pressDeptKey(s)) return;
      await s.click('#hub-conn-dialog [data-cn="claim"]'); await sleep(1500); await s.shot('3-领取');
      if (await s.until(`window.__n.seen('#hub-conn-dialog [data-cn="w3"]')`, 8000)) await s.click('#hub-conn-dialog [data-cn="w3"]');
      check('C', '领到免费 Key 后窗口自动关闭', await s.until(`!document.getElementById('hub-conn-dialog')?.open`, 90000), await s.ev(`document.getElementById('hub-conn-dialog')?.innerText||''`));
      check('C', '第二步自动打勾', await s.until(`window.__n.step('model')?.status==='ok'`, 15000), JSON.stringify(await s.ev(`window.__n.step('model')`)));
      const p = await providers(s);
      check('C', '三种工具都切到免费 Key', ['claude', 'codex', 'deepseek-acp'].every(k => /^proxy\/gateway\//.test(p[k] || '')), JSON.stringify(p));
      await s.shot('4-领取后');
    } finally { await quit(s); gw.close?.(); portal.close(); }
  },
  async F() {
    const s = await open('F', { tools: ['claude'] });
    const closeDialog = () => s.ev(`document.getElementById('hub-conn-dialog')?.dispatchEvent(new Event('cancel'))`);
    try {
      const home = async (name, sel, text) => { try { await s.click(sel, text, 8000); await sleep(1200); await s.shot(name); const how = await s.ev('window.__n.canFill()'); check('F', name + ' 点了能直接填（' + how + '）', how, '可见内容：' + await s.ev('window.__n.connText()')); } catch (e) { check('F', name, false, e.message); } };
      await home('主页「去连接」', '[data-home-connect="expand"]');
      await home('主页「添加 API Key」', '[data-home-connect="connect"]'); await closeDialog(); await sleep(400);
      await s.click('#btn-rail-accounts'); await sleep(600); await s.click('[data-tk="nav"][data-v="dept"]');
      await home('Token 页「添加 API Key」', '[data-tk-conn-slot] [data-cn="add-open"]'); await closeDialog(); await sleep(400);
      check('F', 'Token 页没有点了没反应的隐藏面板入口', !await s.ev(`window.__n.seen('#api-gateway-start')`));
      await s.ev(`window.WorkspaceController.openNewSessionModal({kind:'claude'});1`); await sleep(2500);
      await s.ev(`document.querySelector('#new-session-model-cards [data-model-card="gw-setup"]')?.click();1`); await sleep(1500);
      await s.shot('启动中心-用部门Key卡');
      const how = await s.ev('window.__n.canFill()');
      check('F', '启动中心「用部门 API key」点了能直接填（' + how + '）', how, '可见内容：' + await s.ev('window.__n.connText()'));
    } finally { await quit(s); }
  },
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  for (const id of ONLY) { try { await RUN[id](); } catch (e) { report.failures.push(`${id} 中断：${e.message}`); } fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 1)); }
  console.log(JSON.stringify(report, null, 1));
  process.exit(report.failures.length ? 1 : 0);
})();
