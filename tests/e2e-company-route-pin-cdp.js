'use strict';
// 反馈雷达 #2（2026-12-09）「升到 280 选不到 CodeAgent 模型 / key 无效」的真实复现：
//   1. Claude Code 会话按「公司模型」（经本机反代 → CodeAgent 账号）建好；
//   2. 用户第一次保存网关 key（粘贴或一键领免费 key 走的同一个 api-gateway:save / saveGateway，useFor 含 claude）→ 全局接入方式切到网关；
//   3. 会话重启（侧栏「重启」）；再整个 Hub 退出重开（等同升级重启）后恢复这个会话。
// 期望（修复后）：会话始终是公司模型线路（companyRoute=proxy、没有网关上游），会话内模型菜单是公司模型；
// 修复前：重启 / 恢复后变成网关会话（companyUpstream=gateway），菜单只剩网关模型、请求改发网关。
// 隔离 Hub（隐藏窗口、独立数据目录与 home）；模拟网关在本进程；真实 Claude Code CLI（只起进程，不发消息）。
//   node tests/e2e-company-route-pin-cdp.js   产物：HUB_E2E_ARTIFACT_DIR 或 artifacts/company-route-pin
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/company-route-pin');
const tag = process.env.E2E_TAG || 'run';
const KEY = 'sk-' + 'e2eroutepin'.repeat(4);
const MODELS = ['glm-5.3-flash', 'deepseek-v4.1-flash'];
const report = { tag, steps: [], gatewayChats: 0 };

function freePort() {
  return new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
}
function whichDir(name) {
  for (const dir of String(process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    for (const ext of ['.exe', '.cmd', '']) { if (dir && fs.existsSync(path.join(dir, name + ext))) return dir; }
  }
  return null;
}
async function startGateway() {
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (req.headers.authorization !== 'Bearer ' + KEY) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"Invalid token"}}'); }
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: MODELS.map(id => ({ id })) })); }
    if (req.url.startsWith('/api/')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":{}}'); }
    report.gatewayChats++; res.writeHead(404); res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-route-pin-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), claudeDir = path.join(root, 'claude'), work = path.join(root, 'work');
  for (const dir of [home, data, claudeDir, work, path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local'), path.join(data, 'api-gateway')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'light', bypassPermissionsModeAccepted: true, numStartups: 5 }));
  const gw = await startGateway();
  // 起点：Claude Code 用「公司模型」（经本机反代 → CodeAgent 账号），网关还没配 key。
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ providers: { claude: { backend: 'proxy', model: 'GLM-5.2-WX' } } }, null, 2));
  fs.writeFileSync(path.join(data, 'api-gateway', 'gateway.json'), JSON.stringify({ baseURL: gw.origin + '/v1' }));
  const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  const cliDirs = ['claude', 'node'].map(whichDir);
  if (!cliDirs.every(Boolean)) throw new Error('claude and node must be installed');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'), CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: claudeDir,
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), AI_HUB_CODEAGENT_SERVE: '0',
    // 假 CodeAgent（只为让「公司模型」线路能建会话；不连公司、不发消息）
    AI_HUB_CODEAGENT_COMMAND: path.join(__dirname, 'fixtures/codeagent-pool-fake/codeagent.cmd'), CODEAGENT_POOL_FAKE_LOG: path.join(root, 'fake-codeagent.jsonl'), AI_HUB_COMPANY_PROXY_MOCK: '1',
    [pathKey]: [...new Set(cliDirs), system, path.join(system, 'WindowsPowerShell/v1.0')].join(';'),
    ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', OPENAI_API_KEY: '', OPENAI_BASE_URL: '',
    HUB_CODEX_API_KEY: '', HUB_CLAUDE_API_KEY: '', AI_HUB_TOKEN_PLAN_KEY: '', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' };
  let hub, cdp;
  const j = v => JSON.stringify(v);
  async function boot(label) {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'route-pin-' + label, windowMode: 'hidden', extraEnv: env });
    cdp = null;
    for (const end = Date.now() + 90000; !cdp;) {
      try { cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url)); }
      catch (error) { if (Date.now() > end) throw error; await sleep(1000); }
    }
    for (const end = Date.now() + 40000; Date.now() < end;) { if (await cdp.eval('!!document.getElementById("btn-new")').catch(() => false)) break; await sleep(300); }
  }
  async function quit() {
    if (cdp) await cdp.close().catch(() => {});
    if (hub) { try { await gracefulQuit(hub); } finally { hub.child.stdout?.destroy(); hub.child.stderr?.destroy(); } }
    hub = null; cdp = null;
  }
  // 线路：主进程会话信息；菜单线路在本进程按同一个函数算（不在页面里写相对 require，公开版静态引用检查会按 tests/ 解析）。
  // 实际菜单：在页面里打开这个会话的模型下拉（和点模型标签同一个入口 modelUi.showModelPicker），读出列出的模型。
  const lmc = require('../renderer/launch-model-cards');
  const routeOf = async id => {
    const s = await cdp.eval(`(async()=>{const list=await require('electron').ipcRenderer.invoke('get-sessions');return (list||[]).find(x=>x.id===${j(id)})||null})()`);
    if (!s) return null;
    const menu = await cdp.eval(`(async()=>{try{if(typeof selectSession==='function')selectSession(${j(id)});await new Promise(r=>setTimeout(r,800));
      const anchor=document.querySelector('#terminal-panel')||document.body;await modelUi.showModelPicker(anchor,${j(id)});
      for(let i=0;i<40;i++){const items=document.querySelectorAll('.model-picker-menu [data-model-id]');if(items.length)break;await new Promise(r=>setTimeout(r,250));}
      const ids=[...document.querySelectorAll('.model-picker-menu [data-model-id]')].map(e=>e.dataset.modelId);modelUi.closeModelPicker();return ids}catch(e){return ['ERR:'+e.message]}})()`).catch(e => ['ERR:' + e.message]);
    return { companyRoute: s.companyRoute || '', companyUpstream: s.companyUpstream || '', companyGatewayId: s.companyGatewayId || '',
      model: s.currentModel && s.currentModel.id || '', menuRoute: lmc.sessionRoute(s), menu };
  };
  const step = (name, value) => { report.steps.push({ name, ...value }); console.error('[route-pin]', tag, name, JSON.stringify(value)); };
  let id = '';
  try {
    await boot('a');
    const created = await cdp.eval(`require('electron').ipcRenderer.invoke('create-session',${j({ kind: 'claude', opts: { cwd: work, title: '公司模型会话', mcpProfile: 'none', effort: 'low' } })})`);
    id = created?.id || created?.session?.id || '';
    if (!id) throw new Error('create failed: ' + j(created).slice(0, 300));
    await sleep(3000);
    step('1-created-company', await routeOf(id));
    const saved = await cdp.eval(`require('electron').ipcRenderer.invoke('api-gateway:save',${j({ baseURL: gw.origin + '/v1', apiKey: KEY, useFor: ['claude'] })}).then(r=>({ok:r.ok,switched:r.switched,error:r.error||''}))`);
    step('2-gateway-key-saved', { saved, config: JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8')).providers?.claude });
    await cdp.eval(`require('electron').ipcRenderer.invoke('restart-session',${j(id)}).then(()=>1,e=>String(e))`);
    await sleep(5000);
    step('3-after-restart', await routeOf(id));
    // 整个 Hub 退出重开（等同升级重启），再恢复这个会话。
    await quit();
    await boot('b');
    await sleep(3000);
    const resumed = await cdp.eval(`(async()=>{const list=await require('electron').ipcRenderer.invoke('get-sessions');if((list||[]).some(x=>x.id===${j(id)}))return 'live';
      return 'need-resume'})()`);
    step('4a-after-hub-restart', { resumed });
    if (resumed !== 'live') {
      // 渲染端点会话恢复：按落盘的会话记录调 resume-session（和点侧栏里休眠的会话同一入口）。
      const r = await cdp.eval(`(async()=>{const d=await require('electron').ipcRenderer.invoke('get-dormant-sessions');const arr=(d&&d.sessions)||[];
        const meta=arr.find(x=>x.hubId===${j(id)}||x.id===${j(id)});if(!meta)return 'no-meta:'+arr.length;
        const r=await require('electron').ipcRenderer.invoke('resume-session',meta);return 'route-in-meta='+(meta.companyRoute||'')+'/'+(meta.companyUpstream||'')+' -> '+JSON.stringify(r).slice(0,120)})()`).catch(e => 'err:' + e.message);
      step('4b-resume-call', { r: String(r).slice(0, 200) });
      await sleep(5000);
    }
    step('4c-after-hub-restart-route', await routeOf(id));
    // 断言（期望修复后的行为）：Hub 重开恢复后仍是公司模型线路，下拉里有公司模型、没有网关模型。
    const last = report.steps.find(x => x.name === '4c-after-hub-restart-route') || {};
    const menu = Array.isArray(last.menu) ? last.menu : [];
    report.checks = {
      routeKept: last.companyRoute === 'proxy' && last.companyUpstream === '',
      modelKept: last.model === 'GLM-5.2-WX',
      menuHasCompany: menu.includes('GLM-5.2-WX'),
      menuNoGateway: !menu.some(m => MODELS.includes(m)),
    };
    report.ok = Object.values(report.checks).every(Boolean);
  } catch (error) {
    report.error = error.stack;
  } finally {
    await quit().catch(e => { report.teardownError = e.message; });
    gw.server.close();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { report.cleanupError = e.message; }
    if (!report.ok) process.exitCode = 1;
    const file = path.join(out, `20261209-route-pin-${tag}.json`);
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ tag, ok: !!report.ok, checks: report.checks, file, error: (report.error || '').slice(0, 300), steps: report.steps.map(s => [s.name, s.companyUpstream, s.menuRoute, s.menu]) }));
  }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
