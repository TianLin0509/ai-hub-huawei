'use strict';
// 部门 API 网关真钥匙不再读、不再存进隔离 Hub（12-22 复审：隔离测试不带任何真实钥匙）：显式给了 --gw-key-home 直接退出 2，什么都不建；
//   从外面继承来的 E2E_GATEWAY_KEY_FILE 一律忽略（本脚本不读它；删掉免得传给子进程），--api-gateway 与 --fake-serve 只走本进程内的模拟网关（假钥匙）。
if (require.main === module && process.argv.includes('--gw-key-home')) {
  console.error('[未运行] e2e-groupchat-native-real.js：--gw-key-home 会把真实部门网关钥匙存进隔离 Hub，已停用；--api-gateway 只用模拟网关（假钥匙）。');
  process.exit(2);
}
if (require.main === module && process.env.E2E_GATEWAY_KEY_FILE) { delete process.env.E2E_GATEWAY_KEY_FILE; console.log('[提示] 已忽略继承的 E2E_GATEWAY_KEY_FILE（只用模拟网关）'); }
// CodeAgent 用绿区电脑上原本登录着的账号目录（--codeagent-config <用户目录>\.cac 加 --on-test-machine 显式给出，不复制；tests/helpers/codeagent-login-dir.js）。
// --fake-serve（本机假 serve 自测管线）不用账号，不要求给目录。
const codeAgentLogin = process.argv.includes('--fake-serve') ? null : require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
// 群聊原生成员真机压测（2026-12-06，E 线）。在装有公司 CodeAgent 的电脑上跑隔离 Hub，真模型、真成员：
// 建群（成员默认 CodeAgent 卡片，即 serve/ACP），用唯一探针句发话，逐成员逐轮取三份内容判一致：
//   ① 群里看到的回答（groupchat:get-state 的消息正文 + 卡片 DOM 文字）
//   ② 回答.md（state.answerFiles[轮][成员].ready）
//   ③ 原生会话记录里该轮的回答（serve HTTP /api/v2/session/<id>/message，按探针句定位该轮）
// 并判：串轮（回答里没有自己的探针编号或出现别的探针编号）、丢话、重复、分叉（原生会话 id 变了）、发送失败、卡死。
//
// 只在公司绿区跑，CodeAgent 用那台电脑上已登录的账号原目录：必须加 --codeagent-config <用户目录>\.cac --on-test-machine（不复制、不改设置文件，收尾只删本次新建的会话记录）。
// 由 tests/e2e-isolated-hub.js 调起（它补 --exe --entry --port --root-file）：
//   node scripts/e2e-isolated-remote.js --ref <sha> --variant member --label gc-native-base \
//        --driver tests/e2e-groupchat-native-real.js --driver-args "--case S1,S2 --kinds codeagent" --repeat 1 --timeout-min 60
// 参数：--case S1,S2|all（S1–S29）   --kinds codeagent[,claude,deepseek-acp]（成员按顺序循环取种类）  --members 2（≤3）
//       --rounds 20（S1 轮数）  --reps 1（同一 Hub 里每个场景重复次数）  --turn-timeout-s 300  --model <成员模型>
//       --install-dsh（隔离副本自己一键装 DSH 组件，不碰生产 Hub；与外层 --with-dsh 二选一）
//       --gc-card dsh,claude|none（群聊卡片成员发版开关 runtime.groupChatCardMembers，默认按 --kinds 打开）
//       --models a,b | --diverse-models（成员用不同模型）  --s18 stop,kill,restart（S18 注入方式）  --s23 kill|restart  --fake-serve（本机假 serve 自测管线）
//       --claude-tools <dir>（组件目录副本，外层 --with-claude / --with-dsh 时由 e2e-isolated-hub 传入；含 claude 或 deepseek-acp 成员时必需）
//       S30＝回落后历史还在（结束本 Hub 的后端进程后问上一轮暗号）；S8/S18/S23/S30 的注入按家族结束 CodeAgent serve / DSH 共享宿主 / Claude 子进程
// 输出：<root>/out/report.json（checks 每个场景每次一条，detail ≤200 字）与 <root>/out/gc-summary.json（≤5 KB），
//       最后一行打印 GCSUM {...}。截图只留在远端运行目录，不回传。
// 注入只动本隔离 Hub 自己的进程：按 PID 结束（serve 按「本 Hub 进程树或命令行含本次测试根目录」核实后结束），不按名字或子串成批杀。
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto'), http = require('http');
const { execFileSync } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const flag = name => argv.includes(name);
const exe = arg('--exe');
const port = Number(arg('--port', '19700'));
const ALL_CASES = Array.from({ length: 30 }, (_, i) => 'S' + (i + 1));
const CASES = (arg('--case', 'S1') === 'all' ? ALL_CASES : String(arg('--case', 'S1')).toUpperCase().split(',').map(s => s.trim()).filter(Boolean));
const KINDS = String(arg('--kinds', 'codeagent')).split(',').map(s => s.trim()).filter(Boolean).map(k => (k === 'dsh' ? 'deepseek-acp' : k));
const MEMBERS = Math.min(3, Math.max(1, Number(arg('--members', '2'))));
const ROUNDS = Math.max(1, Number(arg('--rounds', '20')));
const REPS = Math.max(1, Number(arg('--reps', '1')));
const TURN_MS = Number(arg('--turn-timeout-s', '300')) * 1000;
const MODEL = arg('--model', null);
const HAS_CLAUDE = KINDS.includes('claude'), HAS_DSH = KINDS.includes('deepseek-acp');
// 组件目录副本（e2e-isolated-hub --with-claude / --with-dsh 复制进 stage，含 installed.json）；隔离 Hub 只认这一个工具根
// --copy-claude（绿区直接在检出上跑、没有 e2e-isolated-hub 帮忙时）：把本机已装 Hub 的 Claude Code 组件只读复制进本次运行根的 tools，
// 隔离 Hub 只认自己的工具根；生产 Hub 的组件目录不改动。
function copyClaudeTools(runRoot) {
  const src = path.join(os.homedir(), '.ai-hub-community', 'tools');
  const all = (JSON.parse(fs.readFileSync(path.join(src, 'installed.json'), 'utf8')) || {}).tools || {};
  const entry = all.claude;
  if (!entry || !entry.dir) throw Error('本机已装 Hub 里没有 Claude Code 组件');
  const dst = path.join(runRoot, 'tools');
  fs.cpSync(path.join(src, entry.dir), path.join(dst, entry.dir), { recursive: true });
  fs.writeFileSync(path.join(dst, 'installed.json'), JSON.stringify({ schema: 1, tools: { claude: entry } }));
  return dst;
}
let TOOLS_DIR = arg('--tools-dir') || arg('--claude-tools');
// 群聊卡片成员发版开关（m2 bfb4847d6）：config.json runtime.groupChatCardMembers = { dsh, claude }，默认两家都关、只认严格 true。
// --gc-card dsh,claude | none；不给时按 --kinds 里出现的家族打开（DSH/Claude 冒烟要开着才走卡片，关着按老路走终端）。
const GC_CARD = (() => { const v = arg('--gc-card'); const on = v == null ? KINDS : String(v).split(',');
  return { dsh: on.includes('dsh') || on.includes('deepseek-acp'), claude: on.includes('claude') }; })();

// 5.6.258 起群聊 CodeAgent 成员各起一个专用 serve，要给成员建「镜像用户目录」：Hub 数据目录必须和用户目录同盘、且不在 AppData 里，
// 否则产品让这名成员改走终端（core/member-card-serve.js），测到的就不是卡片成员。所以运行根默认放 e2e 专用根 ~/.hub-e2e-tmp
// （或 HUB_E2E_ROOT；tests/helpers/hub-launcher.js 认这两个），--tmp-root 才回到系统临时目录。
const E2E_BASE = flag('--tmp-root') ? os.tmpdir() : (process.env.HUB_E2E_ROOT || path.join(os.homedir(), '.hub-e2e-tmp'));
fs.mkdirSync(E2E_BASE, { recursive: true });
const root = fs.mkdtempSync(path.join(E2E_BASE, 'hubsess-gcnative-'));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
if (!TOOLS_DIR && flag('--copy-claude')) TOOLS_DIR = copyClaudeTools(root);
const out = path.join(root, 'out'), cac = codeAgentLogin ? codeAgentLogin.dir : path.join(root, 'cac-home', '.cac'), dataDir = path.join(root, 'data'), work = path.join(root, 'work');
const claudeDir = path.join(root, 'claude');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const hash = p => { try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch { return null; } };
const clip = (s, n = 200) => { s = String(s == null ? '' : s).replace(/\s+/g, ' '); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const report = { tool: 'e2e-groupchat-native-real', cases: CASES, kinds: KINDS, members: MEMBERS, argv, startedAt: new Date().toISOString(), root,
  checks: [], samples: [], summary: {}, screenshots: [], timeline: [], pids: [], passed: false };
const t0 = Date.now();
const secs = () => Math.round((Date.now() - t0) / 1000);
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch { /* 目录未建 */ } };
const log = (msg, extra) => { const line = { s: secs(), msg, ...(extra !== undefined ? { extra } : {}) }; if (report.timeline.length < 400) report.timeline.push(line); console.log(j(line)); save(); };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); log((ok ? '通过 ' : '失败 ') + name, detail); return !!ok; };

let hub = null, c = null;
const until = async (expr, label, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c.eval(expr).catch(() => false)) return true; await sleep(500); } throw Error('超时：' + label); };
const ipc = (channel, args) => c.eval(`require('electron').ipcRenderer.invoke(${j(channel)}, ${j(args)})`);
const shot = async name => {
  try { const s = await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 }); const f = path.join(out, name + '.jpg'); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); report.screenshots.push(f); } catch { /* 截图失败不影响判定 */ }
};
const click = async selector => {
  const point = await c.eval(`(() => {const e=document.querySelector(${j(selector)});if(!e)throw Error('找不到 '+${j(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
};

// ---------------------------------------------------------------- 账号目录与隔离守卫（与 e2e-company-sess-stress-real.js 同口径）
function prepare() {
  // 真机：CodeAgent 直接用已登录的原目录（不复制、不建）；--fake-serve 才在运行根下建一个空目录占位。
  for (const d of [out, dataDir, work, ...(codeAgentLogin ? [] : [cac])]) fs.mkdirSync(d, { recursive: true });
  const cfg = {};
  if (HAS_CLAUDE) {
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(path.join(claudeDir, '.claude.json'), j({ hasCompletedOnboarding: true, theme: 'light', bypassPermissionsModeAccepted: true, numStartups: 5 }));
    cfg.providers = { claude: { backend: 'proxy' } };
  }
  // DSH 卡片：公司反代线路（acp.companyApi.backend=proxy，core/company-api-config.js）+ 群聊成员默认卡片（runtime.cardRunModes）
  if (HAS_DSH) { cfg.acp = { companyApi: { backend: 'proxy' } }; cfg.runtime = { cardRunModes: { 'deepseek-acp': 'card' } }; }
  if (GC_CARD.dsh || GC_CARD.claude) { cfg.runtime = cfg.runtime || {}; cfg.runtime.groupChatCardMembers = { dsh: GC_CARD.dsh === true, claude: GC_CARD.claude === true }; }
  report.gcCard = GC_CARD;
  if (Object.keys(cfg).length) fs.writeFileSync(path.join(dataDir, 'config.json'), j(cfg));
}
function processTable() {
  const ps = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CreationDate,CommandLine | ConvertTo-Json -Compress -Depth 2';
  const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, maxBuffer: 256 * 1024 * 1024 }).toString('utf8');
  return JSON.parse(raw).map(p => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name || '', cmd: p.CommandLine || '', created: Number((/\d+/.exec(String(p.CreationDate || '')) || [0])[0]) }));
}
function treeOf(table, rootPid) {
  const byParent = new Map(); for (const p of table) { if (!byParent.has(p.ppid)) byParent.set(p.ppid, []); byParent.get(p.ppid).push(p); }
  const created = new Map(table.map(p => [p.pid, p.created])); const seen = new Set([rootPid]); const stack = [rootPid];
  while (stack.length) { const pid = stack.pop(); for (const k of byParent.get(pid) || []) { if (seen.has(k.pid) || (k.created && created.get(pid) && k.created < created.get(pid))) continue; seen.add(k.pid); stack.push(k.pid); } }
  return seen;
}
const PROD_DATA = /AppData\\Roaming\\ai-hub-community|\\\.ai-hub-community(\\|"|\s|$)/i;
async function guardIsolatedHub(pid) {
  await sleep(5000);
  const table = processTable(); const self = table.find(p => p.pid === pid); const tree = treeOf(table, pid);
  const bad = table.filter(p => tree.has(p.pid) && PROD_DATA.test(p.cmd)).map(p => ({ pid: p.pid, name: p.name }));
  const isolated = !!self && self.cmd.toLowerCase().includes(('--user-data-dir=' + path.join(dataDir, 'electron-userdata')).toLowerCase());
  if (self && !bad.length && isolated) return;
  if (self && /AI Hub Community\.exe$/i.test(self.name)) { try { process.kill(pid); } catch { /* 已退 */ } }
  hub = null;
  throw Error('隔离守卫：' + (!self ? '隔离 Hub 5 秒内已退出' : bad.length ? '命令行出现生产数据目录 ' + j(bad) : '主进程没带隔离的 --user-data-dir') + '，已结束 PID ' + pid);
}
// --fake-serve：本机自测驱动管线用（CodeAgent 换成 tests/fixtures 里的假 serve，回答不含探针，内容类判定会不过，只看能否跑通）
const FAKE = flag('--fake-serve');
function fakeCommand() {
  const dir = path.join(root, 'standin'); fs.mkdirSync(dir, { recursive: true });
  const providers = path.join(dir, 'providers.json');
  fs.writeFileSync(providers, j({ providers: [{ id: 'w3', status: 'available', models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 202752 } } }] }));
  const js = path.join(dir, 'codeagent-standin.js');
  fs.writeFileSync(js, `'use strict';
if (process.argv[2] === 'serve') { process.env.SERVE_FAKE_SESSION = '1'; process.env.SERVE_FAKE_PROVIDERS = ${j(providers)}; require(${j(path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js'))}); }
else require(${j(path.join(__dirname, 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js'))});
`);
  const cmd = path.join(dir, 'codeagent.cmd'); fs.writeFileSync(cmd, `@echo off

"${process.execPath}" "${js}" %*

`);
  return cmd;
}
// --install-dsh（负责人 12-06 23:35）：让隔离 Hub 副本自己「一键装组件」装 DSH——同一个安装器、同一内源，
// 装进隔离副本自己的工具目录，随运行目录一起删，不碰生产 Hub 与其数据目录。程序自更新仍指向不可达源，只把组件下载源交给组件安装器。
let compSrc;
function componentSources() {
  if (compSrc !== undefined) return compSrc;
  compSrc = null;
  if (!flag('--install-dsh')) return compSrc;
  try {
    const entry = arg('--entry') || path.resolve(__dirname, '..');
    const marker = JSON.parse(fs.readFileSync(path.join(entry, 'community-edition.json'), 'utf8'));
    const list = require(path.join(entry, 'core', 'cli-tools', 'catalog')).catalogSources({ config: marker.update || null, env: {} });
    if (list && list.length) compSrc = j(list);
    report.installDsh = { sources: (list || []).map(x => String(x.manifest || '').replace(/^(https?:\/\/[^/]+).*/, '$1')) };
  } catch (e) { report.installDsh = { error: '读不到组件下载源：' + clip(e.message, 120) }; }
  return compSrc;
}
async function installDsh() {
  const t = Date.now();
  const r = await c.eval(`require('electron').ipcRenderer.invoke('cli-tools:install', { id: 'dsh' })`).catch(e => ({ ok: false, error: String(e.message || e) }));
  const st = await ipc('cli-tools:state', undefined).catch(() => null);
  const inst = st && st.installed && (st.installed.dsh || null);
  report.installDsh = { ...(report.installDsh || {}), ok: !!(r && r.ok), error: r && r.error ? clip(r.error, 200) : null, version: inst && (inst.version || null), node: st && st.installed && st.installed.node ? st.installed.node.version || 'yes' : null, s: Math.round((Date.now() - t) / 1000) };
  log('隔离副本一键装 DSH', report.installDsh);
  check('隔离副本一键装 DSH ' + (report.installDsh.ok ? `版本 ${report.installDsh.version || '?'}（${report.installDsh.s}s）` : '失败：' + clip(report.installDsh.error, 120)), report.installDsh.ok, report.installDsh.ok ? undefined : report.installDsh.error);
  if (!report.installDsh.ok) throw Error('DSH 没装上，DSH 场景不跑：' + clip(report.installDsh.error, 160));
}
// --api-gateway（负责人 #378，12-08：部门 key 用户与 CodeAgent 用户同体验）：Claude、DSH 群成员经「API 网关」上游。
//   只起本进程内的模拟网关（假钥匙），只验流程能跑通；真实网关钥匙（原 E2E_GATEWAY_KEY_FILE / --gw-key-home）已停用（12-22 复审，文件开头直接退出 2）。
//   模型 --gw-model（默认 deepseek-v4.1-flash，保存失败再试 --gw-model-alt，默认 glm-5.3-flash）。
const GW = flag('--api-gateway');
let gwMock = null;
async function startMockGateway(key) {
  const http = require('http');
  const st = { chats: 0, models: [], auth401: 0 };
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const ch of req) chunks.push(ch);
    if (req.url === '/api/pricing') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(fs.readFileSync(path.join(__dirname, 'fixtures', 'ascend-pricing-20261120.json'), 'utf8')); }
    if (req.headers.authorization !== 'Bearer ' + key) { st.auth401++; res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"Invalid token","type":"new_api_error"}}'); }
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(j({ object: 'list', data: ['deepseek-v4.1-flash', 'glm-5.3-flash'].map(id => ({ id, object: 'model' })) })); }
    if (req.url.startsWith('/api/usage/token')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(j({ code: true, data: { total_used: 1, total_granted: 0, total_available: -1, unlimited_quota: true, expires_at: 0 } })); }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end(); }
    let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* 空 */ }
    st.chats++; st.models.push(body.model);
    const txt = m => (typeof m?.content === 'string' ? m.content : Array.isArray(m?.content) ? m.content.map(p => (typeof p === 'string' ? p : p?.text || '')).join('\n') : '');
    // 群聊首轮的探针可能不在最后一条 user 里（前置说明、系统提醒分段），模拟网关按整段请求里编号最大的探针回
    const lastUser = (body.messages || []).map(txt).join('\n');
    const probe = (lastUser.match(PROBE_RE) || []).sort((a, b) => Number(b.split('-')[2]) - Number(a.split('-')[2]))[0];
    const lastOnly = txt([...(body.messages || [])].reverse().find(m => m.role === 'user'));
    const long = probe && /数到\s*\d+/.test(lastOnly) && lastOnly.includes(probe);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const put = o => res.write('data: ' + j(o) + '\n\n'); const id = 'chatcmpl-gcmock';
    put({ id, choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] });
    if (probe) await sleep(1500);
    if (long) for (let k = 1; k <= 200 && !res.destroyed; k += 10) { put({ id, choices: [{ index: 0, delta: { content: Array.from({ length: 10 }, (_, x) => k + x).join(' ') + ' ' } }] }); await sleep(1500); }
    put({ id, choices: [{ index: 0, delta: { content: probe ? `收到 ${probe}` : 'ok' } }] });
    put({ id, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    put({ id, choices: [], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } });
    res.end('data: [DONE]\n\n');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, st, base: `http://127.0.0.1:${server.address().port}/v1` };
}
async function setupApiGateway() {
  const t = Date.now();
  const real = false;   // 只用模拟网关与假钥匙
  let key = 'e2e-fake-gateway-key-gc01';
  if (!gwMock) gwMock = await startMockGateway(key);
  const useFor = [...new Set(KINDS.filter(k => k === 'claude' || k === 'deepseek-acp'))];
  const models = [arg('--gw-model', 'deepseek-v4.1-flash'), arg('--gw-model-alt', 'glm-5.3-flash')];
  const scrub = s => String(s == null ? '' : s).split(key).join('<KEY>');
  let r = null, model = null;
  for (const m of models) {
    // key 直接写进 eval 的表达式里，不经日志；返回值只取需要的字段
    r = await c.eval(`require('electron').ipcRenderer.invoke('api-gateway:save', ${j({ baseURL: gwMock.base, apiKey: key, model: m, useFor })})
      .then(x => ({ ok: !!x.ok, code: x.code || null, error: x.error || null, switched: x.switched || [], model: (x.gateway && (x.gateway.model || x.gateway.defaultModel)) || null }))`).catch(e => ({ ok: false, error: String(e.message || e) }));
    if (r && r.ok) { model = m; break; }
  }
  const cfg = (() => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')); } catch { return {}; } })();
  const raw = (() => { try { return fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8') + fs.readFileSync(path.join(dataDir, 'api-gateway', 'gateway.json'), 'utf8'); } catch { return ''; } })();
  const up = { claude: cfg.providers?.claude?.upstream || cfg.providers?.claude?.backend || '无', dsh: cfg.acp?.companyApi?.upstream || cfg.acp?.companyApi?.backend || '无' };
  const routed = useFor.every(k => (k === 'claude' ? up.claude : up.dsh) === 'gateway');
  report.apiGateway = { real, ok: !!(r && r.ok), model, switched: r && r.switched, upstream: up, error: r && r.error ? clip(scrub(r.error), 160) : null, plaintextKeyOnDisk: raw.includes(key), s: Math.round((Date.now() - t) / 1000) };
  log('API 网关', report.apiGateway);
  const ok = report.apiGateway.ok && routed && !report.apiGateway.plaintextKeyOnDisk;
  check(`API 网关（${real ? '真实' : '模拟'}）${ok ? `已保存 模型 ${model} 上游 claude=${up.claude} dsh=${up.dsh} 无明文key` : '没配好：' + clip(report.apiGateway.error || `上游 claude=${up.claude} dsh=${up.dsh}`, 120)}`, ok, ok ? undefined : j(report.apiGateway));
  if (!ok) throw Error('API 网关没配好，场景不跑');
  key = null;
}
let bootN = 0;
async function bootHub(tag) {
  const welinkStub = path.join(root, 'welink-cli-stub.js');
  if (!fs.existsSync(welinkStub)) fs.writeFileSync(welinkStub, "console.log(JSON.stringify({ authenticated: false, loggedIn: false }));\n");
  bootN += 1;
  // 12-08 F1：绿区「CDP 90 秒没就绪」时什么都没带回来——启动失败把 Hub 自己输出的最后几行写进报告（check 名不截断）
  const launch = launchIsolatedHub({ dataDir, port, windowMode: 'background', label: 'gcnative ' + tag, ...(exe ? { executablePath: exe, cwd: path.dirname(exe) } : {}),
    entryPath: arg('--entry') || path.resolve(__dirname, '..'), extraEnv: {
      ...(FAKE ? { AI_HUB_CODEAGENT_COMMAND: fakeCommand() } : {}),
      ...(codeAgentLogin ? codeAgentLogin.hubEnv(dataDir) : { AI_HUB_CODEAGENT_CONFIG_DIR: cac }), CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), AI_HUB_WORKSPACE_ROOT: work,
      AI_HUB_UPDATE_SOURCES: j([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]),
      ...(componentSources() ? { AI_HUB_CLI_COMPONENTS_SOURCES: componentSources() } : {}),
      ...(HAS_CLAUDE ? { CLAUDE_CONFIG_DIR: claudeDir, ANTHROPIC_API_KEY: '' } : {}),
      ...(TOOLS_DIR ? { AI_HUB_CLI_TOOLS_DIR: TOOLS_DIR } : {}),
      DEEPSEEK_API_KEY: '', CLAUDE_HUB_WELINK_CLI: welinkStub } });
  try { hub = await launch; }
  catch (e) {
    const tail = String(e && e.logTail || '').split(/\r?\n/).filter(Boolean);
    report.bootFail = { tag, error: clip(e && e.message, 200), logTail: tail.slice(-30).map(l => clip(l, 240)) };
    check(`Hub 启动失败 ${tag}：${clip(e && e.message, 80)}｜输出尾 ${tail.length ? clip(tail.slice(-6).join(' ⏎ '), 900) : '无输出'}`, false, report.bootFail.logTail.join('\n'));
    // Hub 收掉了但它拉起的 serve 会成孤儿（12-08 绿区 F1 实测）：按 PID 收我们这次目录下的后端
    try { killOwnBackends(); } catch { /* 尽力 */ }
    throw e;
  }
  report.pids.push(hub.pid);
  await guardIsolatedHub(hub.pid);
  c = null;
  for (let i = 0; !c; i++) {
    try { c = await connectFirstPage(hub, target => /index\.html/.test(target.url), { waitMainMs: 15000 }); }
    catch (error) { if (i >= 8) throw error; await sleep(3000); }
  }
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await until('typeof sessions !== "undefined" && typeof selectSession === "function" && (window.__hubMeetingRoomReady?.() || (window.__hubEnsureMeetingRoom?.().catch(()=>{}), false))', '界面加载', 120000);
  report.hubVersion = await c.eval(`require('../package.json').version`).catch(() => null);
  log('Hub 起来了 ' + tag, { pid: hub.pid, version: report.hubVersion, boot: bootN });
  await sleep(3000);
}
// 任一次（场景中途重启、收尾）没确认退出就记下：收尾时原登录目录只核对不删（quitOk:false），并判失败。
let quitFailed = false;
async function quitHub() {
  if (!hub) return null;
  const h = hub; hub = null; c = null;
  try {
    const q = await gracefulQuit(h);
    if (h.isAlive && h.isAlive()) { quitFailed = true; log('隔离 Hub 退出后进程还在'); return { ...(q || {}), error: '退出后进程还在' }; }
    return q;
  } catch (error) { quitFailed = true; log('隔离 Hub 退出异常', String(error.message || error)); return { error: String(error.message || error) }; }
}

// ---------------------------------------------------------------- 群聊：建群、发话、取状态
const kindAt = i => KINDS[i % KINDS.length];
// --models a,b,c：成员按顺序循环取模型；--diverse-models：从隔离 Hub 读 CodeAgent 账号的模型目录，按顺序给成员不同模型（读不到就用默认）。
let modelPool = arg('--models') ? String(arg('--models')).split(',').filter(Boolean) : null;
async function ensureModelPool() {
  if (modelPool || !flag('--diverse-models')) return;
  const ids = await c.eval(`(async () => { const wc = window.WorkspaceController; try { await wc.loadModelCatalog('codeagent'); } catch {}
    return ((wc.resolveSessionTuning('codeagent') || {}).modelOptions || []).map(o => o.id).filter(Boolean); })()`).catch(() => []);
  modelPool = [...new Set(ids)].slice(0, 3);
  log('成员模型池', modelPool);
}
async function createGroup(n = MEMBERS, { title = 'GC压测', slotsExtra = {}, workspace = null } = {}) {
  // workspace：指定工作文件夹（S41 用用户目录模拟「没有工作区的群」）；不给就新建一个空目录。
  const ws = workspace || path.join(work, 'g' + Date.now().toString(36)); if (!workspace) fs.mkdirSync(ws, { recursive: true });
  await ensureModelPool();
  const modelAt = i => (MODEL ? MODEL : modelPool && modelPool.length ? modelPool[i % modelPool.length] : null);
  // 用原登录目录时不给 CodeAgent 成员指定模型（会改写账号 settings.json）：--model / 模型池不给，slotsExtra 里带的 model 也去掉。
  const extraFor = kind => { if (!(codeAgentLogin && /^codeagent/.test(kind))) return slotsExtra; const { model, ...rest } = slotsExtra; return rest; };
  const slots = Array.from({ length: n }, (_, i) => ({ kind: kindAt(i), ...(modelAt(i) && /^codeagent/.test(kindAt(i)) && !codeAgentLogin ? { model: modelAt(i) } : {}), ...extraFor(kindAt(i)) }));
  const t = Date.now();
  const group = await c.eval(`ipcRenderer.invoke('create-meeting', ${j({ title, scene: 'general', workspace: ws, slots })})`);
  if (!group || !group.id) throw Error('建群失败：' + clip(j(group), 300));
  const info = await memberInfo(group.subSessions);
  log('建群', { id: group.id.slice(0, 8), n: group.subSessions.length, ms: Date.now() - t, members: info.map(m => ({ sid: m.sid.slice(0, 8), kind: m.kind, mode: m.mode, backend: m.backend })) });
  // 成员实际承载（卡片 / 终端）：首个群记一行，便于核对「专用 serve 建不了镜像目录→改走终端」这类回落
  if (!report.memberCarrier) { report.memberCarrier = info.map(m => `${m.kind}:${m.mode || '-'}/${m.backend || '-'}`); check('成员承载 ' + report.memberCarrier.join(' ') + ' 运行根 ' + (flag('--tmp-root') ? '系统临时目录' : 'e2e 专用根'), true); }
  return { id: group.id, sids: group.subSessions.slice(), ws, members: info };
}
const memberInfo = sids => c.eval(`${j(sids)}.map(id => { const s = sessions.get(id) || {}; return { sid: id, kind: s.kind || '?', mode: s.codeagentRunMode || s.cardRunMode || null, backend: s.runtimeBackend || null,
  acpSid: s.acpSid || s.ccSessionId || null, ccSid: s.ccSessionId || s.codeagentSessionId || null, cwd: s.cwd || null, memberId: null }; })`).catch(() => sids.map(sid => ({ sid })));
async function openRoom(g) {
  const m = (await ipc('get-meetings', undefined)).find(x => x.id === g.id);
  await c.eval(`window.MeetingRoom.openMeeting(${j(g.id)}, ${j(m || { id: g.id })})`);
  await until(`(() => { const b = document.getElementById('mr-input-box'); return !!b && b.getBoundingClientRect().width > 0; })()`, '群聊输入框', 30000);
  await sleep(500);
}
// 群里像用户一样发：点输入框、键入、点发送。返回发送后输入框是否清空（没清空=发送没被接收）。
async function sendGroup(g, text) {
  await openRoom(g);
  await c.eval(`(() => { const b = document.getElementById('mr-input-box'); b.focus(); document.execCommand('selectAll'); document.execCommand('delete'); const r = document.createRange(); r.selectNodeContents(b); r.collapse(false); const s = getSelection(); s.removeAllRanges(); s.addRange(r); return 1; })()`);
  await c.send('Input.insertText', { text });
  await sleep(300);
  await click('#mr-send-btn');
  await sleep(800);
  const left = String(await c.eval(`document.getElementById('mr-input-box')?.innerText || ''`).catch(() => ''));
  return { accepted: !left.includes(text.slice(0, 20)) };
}
const getState = id => ipc('groupchat:get-state', { meetingId: id });

// 探针：P-<场景>-<序号>-<4位随机>
let probeSeq = 0; let currentCase = null;
const newProbe = cs => `P-${cs}-${++probeSeq}-${crypto.randomBytes(2).toString('hex')}`;
const PROBE_RE = /P-S\d+-\d+-[0-9a-f]{4}/g;
const askFor = (probe, extra = '') => `${extra}只回复：收到 ${probe}；不要读写任何记忆，不要调用任何工具。`;

// 等这一轮（按探针找到 turnNum）所有目标成员落到终态；返回 { turnNum, rows: Map(sid -> message) }
const TERMINAL = new Set(['completed', 'errored', 'interrupted', 'timeout', 'handed_off', 'manual_extracted', 'failed', 'error', 'cancelled', 'not_sent', 'superseded', 'skipped']);
// 群里排队的用户消息（roomQueueStatus）在派出前没有轮号；停止、重启后落到「未发出」终态（设计如此，不分配轮号）：
//   cancelled = 用户停止时撤掉没发的；restart_unsent = Hub 在排队期间重启、不自动补发；not_sent = 发送失败。
const UNSENT = new Set(['cancelled', 'restart_unsent', 'not_sent']);
const userMsgOf = (st, probe, occurrence = 0) => ((st && st.messages) || []).filter(m => m.role === 'user' && String(m.content || '').includes(probe))[occurrence] || null;
async function waitTurn(g, probe, sids, ms = TURN_MS, occurrence = 0) {
  const end = Date.now() + ms; let turnNum = null, st = null;
  while (Date.now() < end) {
    st = await getState(g.id).catch(() => null);
    if (st && turnNum == null) {
      const u = userMsgOf(st, probe, occurrence);
      if (u && u.turnNum != null) turnNum = u.turnNum;
      else if (u && UNSENT.has(String(u.roomQueueStatus || ''))) return { turnNum: null, st, timedOut: false, unsent: u };
    }
    if (st && turnNum != null) {
      const rows = (st.messages || []).filter(m => m.role === 'assistant' && m.turnNum === turnNum && sids.includes(m.sid));
      const done = sids.every(sid => rows.some(m => m.sid === sid && TERMINAL.has(String(m.status || ''))));
      if (done) return { turnNum, st, timedOut: false };
    }
    await sleep(2500);
  }
  return { turnNum, st, timedOut: true };
}

// ---------------------------------------------------------------- 原生会话记录（CodeAgent serve HTTP）
function ourServes() {
  const table = processTable(); const tree = hub && hub.pid ? treeOf(table, hub.pid) : new Set(); const rl = root.toLowerCase();
  return table.filter(p => /^codeagent/i.test(p.name) && / serve /.test(p.cmd) && (tree.has(p.pid) || p.cmd.toLowerCase().includes(rl)))
    .map(p => { const port = Number((/--port\s+(\d+)/.exec(p.cmd) || [])[1]); const token = (/--token\s+"?([^"\s]+)/.exec(p.cmd) || [])[1]; return { pid: p.pid, port, token }; })
    .filter(s => s.port && s.token);
}
function httpJson(port, token, p) {
  return new Promise(res => {
    const q = http.get({ host: '127.0.0.1', port, path: p, timeout: 15000, headers: { Authorization: 'Bearer ' + token } }, s => { let b = ''; s.setEncoding('utf8'); s.on('data', d => { b += d; }); s.on('end', () => { try { res({ status: s.statusCode, json: JSON.parse(b) }); } catch { res({ status: s.statusCode, json: null }); } }); });
    q.on('timeout', () => q.destroy(new Error('timeout'))); q.on('error', () => res({ status: 0, json: null }));
  });
}
const partText = parts => (parts || []).filter(x => x && x.type === 'text' && !x.synthetic).map(x => String(x.text || '')).join('');
const isTool = x => x && /tool/i.test(String(x.type || ''));
// 回答算法（设计 v1 §1.1）：最后一次工具调用之后的文字；之后没有文字 → 最后一段非空文字；全程无工具 → 全部文字。
function answerOf(assistantMsgs) {
  const parts = assistantMsgs.flatMap(m => m.parts || []);
  const lastTool = parts.map(isTool).lastIndexOf(true);
  const texts = parts.map((x, i) => ({ i, t: x && x.type === 'text' && !x.synthetic ? String(x.text || '') : null })).filter(x => x.t != null);
  if (lastTool < 0) return texts.map(x => x.t).join('\n\n');
  const after = texts.filter(x => x.i > lastTool).map(x => x.t).join('\n\n');
  if (after.trim()) return after;
  const nonEmpty = texts.filter(x => x.t.trim()); return nonEmpty.length ? nonEmpty[nonEmpty.length - 1].t : '';
}
// Claude：<CLAUDE_CONFIG_DIR>/projects/<slug>/<ccSessionId>.jsonl（core/claude-transcript-locator.js）
function findFile(dir, name, depth = 0) { if (depth > 6) return null; let es = []; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of es) { const f = path.join(dir, e.name); if (e.isFile() && e.name === name) return f; if (e.isDirectory() && !e.isSymbolicLink()) { const hit = findFile(f, name, depth + 1); if (hit) return hit; } } return null; }
function claudeLines(ccSid) {
  const f = ccSid && findFile(path.join(claudeDir, 'projects'), ccSid + '.jsonl');
  if (!f) return null;
  return fs.readFileSync(f, 'utf8').split('\n').map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
// DSH：Hub 卡片历史 <dataDir>/acp-history/<sha256(hubSid)>.json；格式按通用规则抽「角色 + 文字」，抽不出就记「不支持」不判失败
function dshItems(sid) {
  const f = path.join(dataDir, 'acp-history', crypto.createHash('sha256').update(sid).digest('hex') + '.json');
  let v; try { v = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
  const out = []; const walk = o => { if (!o || typeof o !== 'object') return; if (Array.isArray(o)) { o.forEach(walk); return; }
    const role = o.role || o.kind || o.type; const text = typeof o.text === 'string' ? o.text : typeof o.content === 'string' ? o.content : null;
    if (role && text != null && /user|agent|assistant|message|tool/i.test(String(role))) out.push({ role: /user/i.test(String(role)) ? 'user' : /tool/i.test(String(role)) ? 'tool' : 'assistant', text });
    else Object.values(o).forEach(walk); };
  walk(v); return out.length ? out : null;
}
async function nativeMessages(member) {
  const live0 = (await memberInfo([member.sid]))[0] || {};
  if (/^claude/.test(member.kind || '')) { const lines = claudeLines(live0.acpSid || member.acpSid); return lines ? { claude: lines } : { error: 'claude-jsonl-not-found' }; }
  if (member.kind === 'deepseek-acp') { const items = dshItems(member.sid); return items ? { dsh: items } : { unsupported: 'deepseek-acp(历史格式未识别)' }; }
  if (!/^codeagent/.test(member.kind || '')) return { unsupported: member.kind };
  const live = (await memberInfo([member.sid]))[0] || {};
  const acpSid = live.acpSid || member.acpSid; const cwd = live.cwd || member.cwd;
  if (!acpSid) return { error: 'no-acpSid' };
  for (const sv of ourServes()) {
    const r = await httpJson(sv.port, sv.token, `/api/v2/session/${encodeURIComponent(acpSid)}/message?directory=${encodeURIComponent(cwd || '')}&limit=500`);
    const list = Array.isArray(r.json) ? r.json : r.json && Array.isArray(r.json.data) ? r.json.data : null;
    if (r.status === 200 && list) return { acpSid, msgs: list };
  }
  return { acpSid, error: 'serve-unreachable' };
}
// serve 消息里该轮 assistant 的错误原文（info.error.data.message / .message / .name）
async function serveErrorText(member, probe, occurrence = 0) {
  const nat = await nativeMessages(member); if (!nat || !nat.msgs) return nat && nat.error ? '(' + nat.error + ')' : null;
  const role = m => (m.info && m.info.role) || m.role; const msgs = nat.msgs;
  const idx = msgs.map((m, i) => (role(m) === 'user' && partText(m.parts).includes(probe) ? i : -1)).filter(i => i >= 0);
  const out = [];
  for (const at of idx.slice(occurrence)) for (let i = at + 1; i < msgs.length && role(msgs[i]) !== 'user'; i++) {
    const e = msgs[i].info && msgs[i].info.error; if (!e) continue;
    const d = e.data || {}; out.push([e.name, d.message || e.message, d.statusCode, d.responseBody ? String(d.responseBody).slice(0, 120) : ''].filter(Boolean).join(' | '));
  }
  return out.length ? out.join(' ;; ') : null;
}
// 该探针在原生记录里的轮：用户消息出现次数、其后的助手回答
function nativeTurn(nat, probe, occurrence = 0) {
  const ownP = t => (String(t).match(PROBE_RE) || []).sort((a, b) => Number(b.split('-')[2]) - Number(a.split('-')[2]))[0];
  if (nat && nat.claude) {
    // 用户轮界：只认带文字的 user 行（工具结果也是 user 行，不算）；回答 = 该轮 stop_reason=end_turn 的那条 assistant 文字，没有则最后一条非空 assistant 文字
    // Claude Code 2.1.3xx 起 jsonl 另有 api-request-blob 等行，message 里带着同一段用户原文；只认 user/assistant 行，不然一条消息数成两次
    const rows = nat.claude.filter(r => !r.type || r.type === 'user' || r.type === 'assistant'); const txt = r => { const ct = r.message && r.message.content; return typeof ct === 'string' ? ct : Array.isArray(ct) ? ct.filter(x => x && x.type === 'text').map(x => x.text || '').join('') : ''; };
    const isUserText = r => (r.type === 'user' || (r.message && r.message.role === 'user')) && txt(r).trim();
    const idx = rows.map((r, i) => (isUserText(r) && ownP(txt(r)) === probe ? i : -1)).filter(i => i >= 0);
    if (!idx.length) return { userCount: 0 };
    const at = idx[Math.min(occurrence, idx.length - 1)]; const asst = [];
    for (let i = at + 1; i < rows.length && !isUserText(rows[i]); i++) if (rows[i].type === 'assistant' || (rows[i].message && rows[i].message.role === 'assistant')) asst.push(rows[i]);
    const tools = asst.flatMap(r => (Array.isArray(r.message && r.message.content) ? r.message.content : [])).filter(x => x && x.type === 'tool_use').length;
    const end = asst.filter(r => r.message && r.message.stop_reason === 'end_turn' && txt(r).trim()).pop();
    const last = asst.filter(r => txt(r).trim()).pop();
    return { userCount: idx.length, answer: end ? txt(end) : last ? txt(last) : '', full: asst.map(txt).join('\n\n'), tools };
  }
  if (nat && nat.dsh) {
    const it = nat.dsh; const idx = it.map((x, i) => (x.role === 'user' && ownP(x.text) === probe ? i : -1)).filter(i => i >= 0);
    if (!idx.length) return { userCount: 0 };
    const at = idx[Math.min(occurrence, idx.length - 1)]; const seg = []; for (let i = at + 1; i < it.length && it[i].role !== 'user'; i++) seg.push(it[i]);
    const lastTool = seg.map(x => x.role === 'tool').lastIndexOf(true); const after = seg.filter((x, i) => i > lastTool && x.role === 'assistant' && x.text.trim());
    const nonEmpty = seg.filter(x => x.role === 'assistant' && x.text.trim());
    return { userCount: idx.length, answer: lastTool < 0 ? nonEmpty.map(x => x.text).join('') : after.length ? after.map(x => x.text).join('') : (nonEmpty.pop() || { text: '' }).text, full: nonEmpty.map(x => x.text).join('\n\n'), tools: seg.filter(x => x.role === 'tool').length };
  }
  if (!nat || !nat.msgs) return { error: nat && (nat.error || ('unsupported:' + nat.unsupported)) };
  const msgs = nat.msgs; const role = m => (m.info && m.info.role) || m.role;
  // 群聊提示里可能带着前几轮的内容（别的探针）：一条用户消息归属于其中序号最大的探针
  const ownProbe = t => (String(t).match(PROBE_RE) || []).sort((a, b) => Number(b.split('-')[2]) - Number(a.split('-')[2]))[0];
  const userIdx = msgs.map((m, i) => (role(m) === 'user' && ownProbe(partText(m.parts)) === probe ? i : -1)).filter(i => i >= 0);
  if (!userIdx.length) return { userCount: 0 };
  const at = userIdx[Math.min(occurrence, userIdx.length - 1)];
  const asst = []; for (let i = at + 1; i < msgs.length && role(msgs[i]) !== 'user'; i++) asst.push(msgs[i]);
  return { userCount: userIdx.length, answer: answerOf(asst), full: asst.map(m => partText(m.parts)).join('\n\n'), tools: asst.flatMap(m => m.parts || []).filter(isTool).length };
}

// ---------------------------------------------------------------- 判定：一位成员一轮
const N = s => String(s || '').replace(/[\s*_`#>|~\-:：]/g, '');
async function cardText(sid, turnNum) {
  return c.eval(`(() => { const a = [...document.querySelectorAll('.mr-gc-msg.ai[data-source-sid=${j(sid)}][data-read-turn="${turnNum}"]')];
    return { n: a.length, text: a.map(e => (e.querySelector('.gc-journal-text') || e).innerText).join('\\n'), placeholder: a.map(e => e.querySelector('.mr-gc-empty-placeholder')?.innerText || '').join('|'),
      retry: a.some(e => !!e.querySelector('[data-gc-resend-member],[data-gc-retry-answer],[data-gc-escape="resend-prompt"]')) }; })()`).catch(() => ({ n: -1, text: '' }));
}
// expect: { probe, occurrence, expectAnswer:true, allowFail:false, nativeUserCount:1 }
async function judgeMember(g, member, turn, expect) {
  const { probe } = expect; const fails = []; const ev = [];
  const rows = ((turn.st && turn.st.messages) || []).filter(m => m.role === 'assistant' && m.turnNum === turn.turnNum && m.sid === member.sid);
  const msg = rows[rows.length - 1] || null;
  const status = msg ? String(msg.status || '') : (turn.timedOut ? 'timeout' : 'none');
  if (turn.turnNum == null) {
    // 区分：群状态里根本没有这条 / 有但没分到轮号（排队未派）/ 只在界面上（本地待发）
    const u = userMsgOf(turn.st, probe, expect.occurrence || 0);
    const ui = await c.eval(`(() => { const hit = [...document.querySelectorAll('.mr-gc-msg')].filter(e => e.innerText.includes(${j(probe)}));
      return { n: hit.length, cls: hit.map(e => e.className.split(' ').join('.')).join('|').slice(0, 80), txt: hit.map(e => e.innerText.split('\n').join(' ').slice(-60)).join('|'),
        box: (document.getElementById('mr-input-box')?.innerText || '').includes(${j(probe)}) }; })()`).catch(() => ({}));
    fails.push(u ? '排队未派' : '丢话');
    ev.push(u ? `群里有这条但没分到轮号：queue=${u.roomQueueStatus || '无'} status=${u.status || '无'} reason=${clip(u.roomQueueReason || u.statusReason || '', 40)} keys=${clip(Object.keys(u).filter(k => !['content', 'createdAt', 'id', 'runId', 'speaker', 'role'].includes(k)).join(','), 60)}` : `群状态里没有这条；界面 ${clip(j(ui), 120)}`);
    return { fails, ev, status };
  }
  if (rows.length > 1) { fails.push('重复'); ev.push(`同轮同成员 ${rows.length} 条`); }
  if (turn.timedOut && !(msg && TERMINAL.has(status))) { fails.push('卡死'); ev.push(`超时仍是 ${status}`); }
  const card = await cardText(member.sid, turn.turnNum);
  if (card.n > 1) { fails.push('重复'); ev.push(`卡片 ${card.n} 张`); }
  const entry = (((turn.st || {}).answerFiles || {})[String(turn.turnNum)] || {})[member.sid];
  let fileText = null; try { if (entry && entry.ready) fileText = fs.readFileSync(entry.ready, 'utf8'); } catch { fileText = null; }
  const nat = nativeTurn(await nativeMessages(member), probe, expect.occurrence || 0);
  const content = msg ? String(msg.content || '') : '';
  const failed = !msg || status !== 'completed';
  if (failed) {
    const reason = msg && (msg.statusReason || (msg.failure && (msg.failure.detail || msg.failure.code))) || card.placeholder;
    // 负责人 12-06 23:54：errored 时把 serve 消息里的错误原文（error.message / data）带回，≤300 字，单独成行（check 名不截断）
    if (status === 'errored' || /error/i.test(status)) {
      const raw = await serveErrorText(member, probe, expect.occurrence || 0).catch(() => null);
      const hub = msg && msg.failure ? [msg.failure.code, msg.failure.detail].filter(Boolean).join(': ') : '';
      report.errTexts = [...(report.errTexts || []), `${currentCase || '?'} ${member.sid.slice(0, 6)} hub=${clip(hub, 100)} serve=${raw ? clip(raw, 300) : '取不到'}`].slice(-12);
    }
    if (expect.allowFail) { if (!clip(reason)) { fails.push('发送失败'); ev.push(`失败但没有人话原因（状态 ${status}）`); } else if (!card.retry && expect.needRetry) { fails.push('发送失败'); ev.push('失败但卡片没有重试按钮'); } }
    else { fails.push(status === 'none' || status === 'queued' ? '丢话' : '发送失败'); ev.push(`状态 ${status}：${clip(reason, 80)}`); }
  }
  if (!failed || content) {
    const own = content.includes(probe);
    const foreign = [...new Set((content.match(PROBE_RE) || []).filter(p => p !== probe && !(expect.allowProbes || []).includes(p)))];
    if (expect.expectAnswer !== false && !own && !failed) { fails.push('串轮'); ev.push(`回答里没有自己的探针：${clip(content, 60)}`); }
    if (foreign.length) { fails.push('串轮'); ev.push('回答里有别的探针 ' + foreign.join(',')); }
    if (nat.userCount === 0 && !failed) { fails.push('丢话'); ev.push('原生记录里没有这条用户消息'); }
    if (nat.userCount > (expect.nativeUserCount || 1)) { fails.push('重复'); ev.push(`原生记录里这条用户消息 ${nat.userCount} 次`); }
    if (!failed && nat.answer != null) {
      const same = N(content) === N(nat.answer) && (fileText == null || N(fileText) === N(content)) && (card.n < 1 || N(card.text) === N(content));
      if (!same) { fails.push('三方不一致'); ev.push(`群:${clip(content, 40)}｜文件:${fileText == null ? '无' : clip(fileText, 40)}｜原生:${clip(nat.answer, 40)}｜卡片:${clip(card.text, 30)}`); }
    } else if (!failed && nat.error) ev.push('原生记录取不到：' + nat.error);
  }
  // 负责人 12-06 19:11 口径：要人工补救才拿到回答的一律算不过，单列「需人工补救」——
  //   停在「结果待核对」（submission_unknown / transcriptUnconfirmed）、「未发出」但原生记录里其实有这条、要点「提取」才拿到（manual_extracted）。
  const raw = msg ? j(msg) : '';
  const pending = /submission_unknown|transcriptUnconfirmed/.test(raw) || /结果待核对/.test(card.text + '|' + card.placeholder);
  const notSentButSent = failed && /未发出|没有发出|not_sent|notSent/.test(raw + card.placeholder) && nat.userCount > 0;
  if (status === 'manual_extracted' || pending || notSentButSent) {
    fails.push('需人工补救'); ev.push(status === 'manual_extracted' ? '靠手动提取才拿到' : pending ? '停在结果待核对' : '显示未发出但原生记录里已收到');
  }
  const live = (await memberInfo([member.sid]))[0] || {};
  if (member.acpSid && live.acpSid && member.acpSid !== live.acpSid) { fails.push('分叉'); ev.push(`原生会话 id ${member.acpSid.slice(0, 8)}→${live.acpSid.slice(0, 8)}`); }
  if (!member.acpSid && live.acpSid) member.acpSid = live.acpSid;
  return { fails: [...new Set(fails)], ev, status, len: content.length, nativeLen: nat.answer == null ? null : nat.answer.length, tools: nat.tools };
}

// ---------------------------------------------------------------- 消息编号取证（负责人 12-06 19:11 存疑点，每次运行只做一次）
// 对照：serve 消息列表里该条用户消息的 info.id（prompt_async 返回体在 Hub 内部，驱动看不到，用它代替）、
//       事件流 message.updated 里用户消息的 id、成员 .jsonl 里这条 user 行的 uuid 与 message.id。只记编号，不记正文。
let idProbeDone = false;
function sseCollect(sv, cwd) {
  const got = []; let req = null;
  try {
    req = http.get({ host: '127.0.0.1', port: sv.port, path: '/api/v2/event?directory=' + encodeURIComponent(cwd || ''), headers: { Authorization: 'Bearer ' + sv.token, Accept: 'text/event-stream' } }, s => {
      let buf = ''; s.setEncoding('utf8');
      s.on('data', d => { buf += d; let k; while ((k = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, k).trim(); buf = buf.slice(k + 1);
        if (!line.startsWith('data:')) continue; try { const e = JSON.parse(line.slice(5)); const p = e.properties || e.payload || {}; const info = p.info || p.message || {};
          if (/message\.updated/.test(e.type || '') && (info.role === 'user')) got.push({ id: info.id || null, uuid: info.uuid || p.uuid || null, session: info.sessionID || null }); } catch { /* 非 JSON 行 */ } } });
      s.on('error', () => {});
    });
    req.on('error', () => {});
  } catch { /* 拿不到就算了 */ }
  return { got, stop: () => { try { req && req.destroy(); } catch { /* ignore */ } } };
}
// 成员会话记录只按本次成员的原生会话编号取单个文件（12-22 复审）：CodeAgent 在原登录目录 <cac>/projects/*/<编号>.jsonl，
//   Claude 在本次的 <claudeDir>/projects/*/<编号>.jsonl；不遍历整棵目录、不按新旧或修改时间猜，别的会话的记录一概不读。
function recordFileById(id) {
  if (!id || !/^[\w.-]+$/.test(String(id))) return null;
  for (const base of [path.join(cac, 'projects'), path.join(claudeDir, 'projects')]) {
    let ds = []; try { ds = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
    for (const d of ds) { if (!d.isDirectory()) continue; const f = path.join(base, d.name, id + '.jsonl'); if (fs.existsSync(f)) return f; }
  }
  return null;
}
const memberRecordFile = (live, member) => recordFileById(live && live.ccSid) || recordFileById(live && live.acpSid) || recordFileById(member && member.acpSid);
const hasJsonlRecord = kind => /^(codeagent|claude)/.test(kind || '');
// 本群成员 → { acp, file }（Hub 还在时取，S7 要在关 Hub 前取）
async function memberRecords(g) {
  const live = await memberInfo(g.sids);
  return Object.fromEntries(g.sids.map(sid => { const l = live.find(x => x.sid === sid) || {}; const m = g.members.find(x => x.sid === sid) || {};
    return [sid, { kind: l.kind || m.kind, acp: l.ccSid || l.acpSid || m.acpSid || null, file: memberRecordFile(l, m) }]; }));
}
function jsonlUserIds(probe, files) {
  const hits = [];
  for (const p of files) {
    let txt = ''; try { txt = fs.readFileSync(p, 'utf8'); } catch { continue; }
    for (const line of txt.split('\n')) { if (!line.includes(probe)) continue; try { const r = JSON.parse(line); if (r.type === 'user' || (!r.type && r.message && r.message.role === 'user')) hits.push({ uuid: r.uuid || null, msgId: (r.message && r.message.id) || null, file: path.basename(p).slice(0, 12) }); } catch { /* skip */ } }
  }
  return hits;
}
async function idProbeAround(g, probe, sendFn) {
  const member = g.members.find(m => /^codeagent/.test(m.kind || '')); const sv = ourServes()[0];
  if (!member || !sv) { await sendFn(); report.idProbe = { result: '拿不到：' + (!member ? '没有 CodeAgent 成员' : '发送前还没有本 Hub 的 serve 进程') }; return; }
  const live = (await memberInfo([member.sid]))[0] || {};
  const sse = sseCollect(sv, live.cwd || member.cwd); await sleep(1500);
  await sendFn();
  return { member, sse };
}
async function idProbeFinish(ctx, probe) {
  if (!ctx) return;
  await sleep(3000); ctx.sse.stop();
  const nat = await nativeMessages(ctx.member); const role = m => (m.info && m.info.role) || m.role;
  const httpIds = (nat.msgs || []).filter(m => role(m) === 'user' && partText(m.parts).includes(probe)).map(m => (m.info && m.info.id) || null);
  const sseIds = ctx.sse.got.map(x => x.id).filter(Boolean);
  const jl = jsonlUserIds(probe, [memberRecordFile((await memberInfo([ctx.member.sid]))[0] || {}, ctx.member)].filter(Boolean));
  const http0 = httpIds[0] || null; const sseHit = http0 && sseIds.includes(http0) ? http0 : (sseIds[sseIds.length - 1] || null);
  const jl0 = jl.find(x => http0 && (x.uuid === http0 || x.msgId === http0)) || jl[0] || {}; // 两名成员各一份 jsonl：优先同一成员那条
  report.idProbe = { http: http0, sse: sseHit, sseN: sseIds.length, jsonlUuid: jl0.uuid || null, jsonlMsgId: jl0.msgId || null, jsonlFile: jl0.file || null,
    eq: { httpSse: !!http0 && http0 === sseHit, httpJsonlUuid: !!http0 && http0 === jl0.uuid, httpJsonlMsgId: !!http0 && http0 === jl0.msgId },
    note: 'prompt_async 返回体在 Hub 内部，驱动拿不到；以 serve 消息列表 info.id 代替' };
  log('消息编号取证', report.idProbe);
}

// 一轮：发 → 等 → 逐成员判。返回 { ok, fails, ev, turnNum }
async function turnRound(g, cs, { sids = g.sids, text = null, probe = newProbe(cs), expect = {}, send = true } = {}) {
  if (send && !idProbeDone && !FAKE) {
    idProbeDone = true; let accepted = true, sent = false;
    const doSend = async () => { sent = true; accepted = (await sendGroup(g, text || askFor(probe))).accepted; };
    const ctx = await idProbeAround(g, probe, doSend).catch(() => null);
    if (!sent) await doSend();
    if (!accepted) return { ok: false, fails: ['发送失败'], ev: ['输入框没清空，发送没被接收'], probe };
    const turn = await waitTurn(g, probe, sids, expect.timeoutMs || TURN_MS);
    await idProbeFinish(ctx, probe).catch(e => { report.idProbe = { result: '取证出错：' + clip(e.message, 80) }; });
    return judgeTurn(g, turn, probe, sids, expect);
  }
  if (send) { const s = await sendGroup(g, text || askFor(probe)); if (!s.accepted) return { ok: false, fails: ['发送失败'], ev: ['输入框没清空，发送没被接收'], probe }; }
  const turn = await waitTurn(g, probe, sids, expect.timeoutMs || TURN_MS);
  return judgeTurn(g, turn, probe, sids, expect);
}
// 「未发出」终态的判法（负责人 12-06 19:50）：卡片要有人话原因；restart_unsent / not_sent 要有「重发」按钮，点了以后这条必须送达、回答对得上；
// cancelled（用户停止时撤掉没发的）自 m1 27e77f1b5 起同样要有原因 + 重发按钮并验证送达（负责人 12-06 20:08）。原生记录里在重发前就已经有这条 → 「未发出却已发出」。
async function resolveUnsent(g, turn, probe, sids, expect) {
  const u = turn.unsent; const qs = String(u.roomQueueStatus);
  const ui = await c.eval(`(() => { const card = [...document.querySelectorAll('.mr-gc-msg.mine')].find(e => e.innerText.includes(${j(probe)}));
    if (!card) return { card: false }; const b = card.querySelector('[data-gc-retry-room-message]');
    return { card: true, text: card.innerText.replace(/\\s+/g, ' ').slice(-80), button: !!b, id: b ? b.getAttribute('data-gc-retry-room-message') : null }; })()`).catch(() => ({ card: false }));
  const reasonOk = !!ui.card && /未发出|已取消|重启|排队/.test(ui.text || '');
  const pre = { ok: true, fails: [], ev: [`${qs}：${clip(ui.text, 50)}`], probe, turnNum: null };
  if (!reasonOk) { pre.ok = false; pre.fails.push('发送失败'); pre.ev.push('未发出但卡片没有人话原因'); }
  const member = g.members.find(m => /^codeagent/.test(m.kind || ''));
  if (member) { const nat = nativeTurn(await nativeMessages(member), probe, expect.occurrence || 0); if (nat.userCount > 0) { pre.ok = false; pre.fails.push('需人工补救'); pre.ev.push('显示未发出但原生记录里已收到'); } }
  if (!ui.button) { pre.ok = false; pre.fails.push('发送失败'); pre.ev.push('未发出但没有重发按钮'); return pre; }
  await click(`[data-gc-retry-room-message="${ui.id}"]`).catch(() => ipc('groupchat:retry-room-message', { meetingId: g.id, messageId: u.id }));
  const t2 = await waitTurn(g, probe, sids, Math.max(TURN_MS, 420000), expect.occurrence || 0);
  if (t2.unsent) { pre.ok = false; pre.fails.push('丢话'); pre.ev.push('点重发后仍未发出：' + t2.unsent.roomQueueStatus); return pre; }
  const after = await judgeTurn(g, t2, probe, sids, expect);
  after.ev.unshift(pre.ev.join('；') + '→重发'); if (!pre.ok) { after.ok = false; after.fails = [...new Set([...pre.fails, ...after.fails])]; }
  return after;
}
async function judgeTurn(g, turn, probe, sids, expect = {}) {
  if (turn.unsent) return resolveUnsent(g, turn, probe, sids, expect);
  const res = { ok: true, fails: [], ev: [], probe, turnNum: turn.turnNum };
  for (const sid of sids) {
    const member = g.members.find(m => m.sid === sid) || { sid, kind: kindAt(0) };
    const r = await judgeMember(g, member, turn, { probe, ...expect });
    if (r.fails.length) { res.ok = false; res.fails.push(...r.fails); res.ev.push(`${sid.slice(0, 6)}:${r.ev.join('；')}`); }
    res.lens = [...(res.lens || []), r.len]; res.nativeLens = [...(res.nativeLens || []), r.nativeLen];
  }
  res.fails = [...new Set(res.fails)];
  return res;
}
const merge = list => ({ ok: list.every(x => x.ok), fails: [...new Set(list.flatMap(x => x.fails || []))], ev: list.filter(x => !x.ok).flatMap(x => x.ev || []) });

// ---------------------------------------------------------------- 注入：只动本隔离 Hub 的进程
function killOwnServes() {
  const list = ourServes(); const killed = [];
  for (const s of list) { try { execFileSync('taskkill', ['/F', '/PID', String(s.pid)], { windowsHide: true, stdio: 'ignore', timeout: 20000 }); killed.push(s.pid); } catch { /* 已退 */ } }
  log('结束本 Hub 的 serve', { killed });
  return killed;
}
function ownBackends() {
  const table = processTable(); const tree = hub && hub.pid ? treeOf(table, hub.pid) : new Set(); const rl = root.toLowerCase();
  // 后端命令行里的目录可能是 8.3 短路径（12-08 绿区 serve 的 --config-dir 是 8.3 短名形式），再按本次目录名（带随机后缀）认
  const rb = path.basename(root).toLowerCase();
  const mine = p => tree.has(p.pid) || p.cmd.toLowerCase().includes(rl) || (rb.length > 12 && p.cmd.toLowerCase().includes(rb));
  return {
    serve: table.filter(p => (/^codeagent/i.test(p.name) || /codeagent-standin/i.test(p.cmd)) && / serve /.test(p.cmd) && mine(p)).map(p => p.pid),
    // DSH 共享 ACP 宿主：node.exe … @deepseek-ai/dsh/lib/bin.js --profile acp --patch <dataDir>\acp\card-<scope>\acp-route-*.yaml（core/acp-profiles.js）
    dsh: table.filter(p => /^node(\.exe)?$/i.test(p.name) && /--profile\s+acp\b/.test(p.cmd) && /[\\/]acp[\\/]card-/i.test(p.cmd) && mine(p)).map(p => p.pid),
    claude: table.filter(p => /^claude(\.exe)?$/i.test(p.name) && tree.has(p.pid)).map(p => p.pid),
  };
}
function killOwnBackends(kinds = ['serve', 'dsh', 'claude']) {
  const b = ownBackends(); const killed = {};
  for (const k of kinds) { killed[k] = []; for (const pid of b[k] || []) { try { execFileSync('taskkill', ['/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore', timeout: 20000 }); killed[k].push(pid); } catch { /* 已退 */ } } }
  log('结束本 Hub 的后端进程', killed);
  return killed;
}
async function restartHub(tag) { await quitHub(); await sleep(3000); await bootHub(tag); }
const LONG_TASK = probe => `请从 1 数到 200，每行一个数字，最后一行写：收到 ${probe}。不要读写任何记忆，不要调用任何工具。`;
async function waitRunning(g, sids, ms = 90000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const st = await getState(g.id).catch(() => null); if (st && st.currentMode && st.currentMode !== 'idle') return true; await sleep(1000); }
  return false;
}

// 注入（重启、杀 serve）后旧轮的统一判法（负责人 12-06 20:43 / 21:00）：
//   mustRecover=true（被打断前回答已写进会话记录）→ 必须自动取回、三方一致；
//   否则：自动取回也算过；没取回 → 卡片写明原因（reasonRe）+ 一键重发，重发后送达、三方一致。停在「待核对」、没原因的超时一律不过。
async function settleInterrupted(g, t, p, sid, { reasonRe, reasonName, mustRecover = false }) {
  const msg = ((t.st && t.st.messages) || []).filter(m => m.role === 'assistant' && m.sid === sid && m.turnNum === t.turnNum).pop();
  if (t.turnNum != null && msg && msg.status === 'completed') { const r = await judgeTurn(g, t, p, [sid]); r.ev.unshift('旧轮自动取回'); return r; }
  if (mustRecover) { const r = await judgeTurn(g, t, p, [sid]); r.ok = false; r.fails = [...new Set([...r.fails, '丢话'])]; r.ev.unshift('会话记录里已有完整回答却没自动取回'); return r; }
  const r = await judgeTurn(g, t, p, [sid], { allowFail: true, needRetry: true });
  const card = t.turnNum != null ? await cardText(sid, t.turnNum) : { text: '', placeholder: '' };
  if (!reasonRe.test(j(msg || {}) + card.text + card.placeholder)) { r.ok = false; r.fails.push('发送失败'); r.ev.push(`旧轮被打断但没写明是${reasonName}`); }
  if (t.turnNum == null || !msg) return r;
  const before = String(msg.content || '');
  await click(`.mr-gc-msg.ai[data-source-sid="${sid}"][data-read-turn="${t.turnNum}"] [data-gc-resend-member]`)
    .catch(() => ipc('groupchat:resend-member', { meetingId: g.id, sid, turnNum: t.turnNum, force: true }));
  await sleep(3000);
  const r2 = await judgeTurn(g, await waitTurnNum(g, t.turnNum, [sid], Math.max(TURN_MS, 420000), before), p, [sid], { occurrence: 1, nativeUserCount: 2 });
  r2.ev.unshift('旧轮被打断→重发'); return merge([r, r2]);
}
// 成员会话记录（.jsonl）里该探针那一轮是否「真答完」：按记录里的终态字段判（负责人 12-06 21:04，m1 提醒）——
//   这一轮某条 assistant 行带 stop_reason（或 stopReason）= end_turn / stop，或这一轮有完成标记行（type 为 result / turn_end / *complete*、subtype=success）。
//   只是正文里出现了探针不算（进程可能在输出探针之后、真正结束之前被杀）。记录里根本没有终态字段时记 null（判不了，按「未答完」走明确中断 + 重发那一支，并在证据里注明）。
// recs：memberRecords(g) 的结果（只读本群成员各自那一个记录文件）。返回 { [Hub 会话 id]: true | false | null }；
//   记录文件找不到或里面没有这一轮的探针，就不出现在结果里（调用方记「取证失败」）。
function jsonlAnswered(probe, recs) {
  const bySession = {};
  for (const [hubSid, rec] of Object.entries(recs)) { const f = rec && rec.file; if (!f) continue; {
      let lines = []; try { lines = fs.readFileSync(f, 'utf8').split('\n'); } catch { continue; }
      let inTurn = false, sess = null, sawField = false;
      for (const line of lines) { let r; try { r = JSON.parse(line); } catch { continue; }
        const role = r.type || (r.message && r.message.role); const ct = r.message && r.message.content;
        const text = typeof ct === 'string' ? ct : Array.isArray(ct) ? ct.map(x => (x && x.text) || '').join('') : '';
        if (role === 'user' && text.includes(probe)) { inTurn = true; sawField = false; sess = hubSid; bySession[sess] = null; continue; }
        if (role === 'user' && inTurn && text.trim()) { inTurn = false; continue; }
        if (!inTurn) continue;
        const stop = (r.message && (r.message.stop_reason || r.message.stopReason)) || r.stop_reason || r.stopReason || null;
        if (stop != null) { sawField = true; if (/^(end_turn|stop|completed?)$/i.test(String(stop))) bySession[sess] = true; else if (bySession[sess] !== true) bySession[sess] = false; }
        const typ = String(r.type || '');
        if (/^(result|turn_end)$|complete/i.test(typ) || r.subtype === 'success') { sawField = true; bySession[sess] = !(r.is_error === true || /error/i.test(String(r.subtype || ''))); }
        if (!sawField && bySession[sess] !== true) bySession[sess] = null;
      } } }
  return bySession;
}
// .jsonl 里该探针那一轮：终态行（stop_reason=end_turn/stop 或完成行）与最后一条 assistant 行出现的时刻，相对开始观察（≈杀进程）的秒数。
// 时刻优先取行时间戳（timestamp/time/createdAt），没有则取首次观察到的时刻（2 秒粒度）。
function jsonlTurnRows(probe, files) {
  const out = { end: null, last: null, files: 0 };
  for (const f of files) { {
      let lines = []; try { lines = fs.readFileSync(f, 'utf8').split('\n'); } catch { continue; }
      let inTurn = false, done = false;
      for (const line of lines) { if (done) break; let r; try { r = JSON.parse(line); } catch { continue; }
        const role = r.type || (r.message && r.message.role); const ct = r.message && r.message.content;
        const text = typeof ct === 'string' ? ct : Array.isArray(ct) ? ct.map(x => (x && x.text) || '').join('') : '';
        if (!inTurn && role === 'user' && text.includes(probe)) { inTurn = true; out.files++; continue; }
        if (role === 'user' && inTurn && text.trim()) { inTurn = false; done = true; continue; }
        if (!inTurn) continue;
        const ts = Date.parse(r.timestamp || r.time || r.createdAt || '') || null;
        if (role === 'assistant') out.last = { ts, key: line.length + ':' + line.slice(-40) };
        const stop = (r.message && (r.message.stop_reason || r.message.stopReason)) || r.stop_reason || r.stopReason || null;
        if ((stop && /^(end_turn|stop|completed?)$/i.test(String(stop))) || /^(result|turn_end)$|complete/i.test(String(r.type || '')) || r.subtype === 'success') out.end = { ts, key: line.length + ':' + line.slice(-40) };
      } } }
  return out;
}
// CodeAgent serve 消息列表：该探针那一轮（第一条同探针用户消息之后）的 assistant 消息 time.completed 相对开始观察（≈杀 serve）的秒数；
// 杀掉之后 serve 重连前查不到，每 5 秒试一次。只记第一名能查到的成员。
function serveCompletedWatch(g, probe) {
  const t0 = Date.now(); let res = { completedS: null, seenS: null }; let stopped = false;
  const member = g.members.find(m => /^codeagent/.test(m.kind || ''));
  const tick = async () => {
    if (!member || res.completedS != null) return;
    const nat = await nativeMessages(member).catch(() => null); if (!nat || !nat.msgs) return;
    const role = m => (m.info && m.info.role) || m.role; const msgs = nat.msgs;
    const at = msgs.findIndex(m => role(m) === 'user' && partText(m.parts).includes(probe)); if (at < 0) return;
    for (let i = at + 1; i < msgs.length && role(msgs[i]) !== 'user'; i++) {
      const tm = (msgs[i].info && msgs[i].info.time) || {};
      if (tm.completed) { res.completedS = Math.round((Number(tm.completed) - t0) / 1000); res.seenS = Math.round((Date.now() - t0) / 1000); }
    }
  };
  const loop = (async () => { while (!stopped && res.completedS == null) { await tick().catch(() => {}); await sleep(5000); } })();
  return { stop: async () => { stopped = true; await Promise.race([loop, sleep(6000)]); return res; } };
}
function jsonlLagWatch(probe, files) {
  const t0 = Date.now(); const first = jsonlTurnRows(probe, files); const seen = { end: first.end, last: first.last };
  const res = { endBefore: !!first.end, endS: null, lastS: null, files: first.files };
  const tick = () => { const now = jsonlTurnRows(probe, files); res.files = now.files;
    const at = row => Math.round(((row.ts && row.ts >= t0 - 5000 ? row.ts : Date.now()) - t0) / 1000);
    if (now.end && (!seen.end || now.end.key !== seen.end.key)) { seen.end = now.end; res.endS = at(now.end); }
    if (now.last && (!seen.last || now.last.key !== seen.last.key)) { seen.last = now.last; res.lastS = at(now.last); } };
  const timer = setInterval(() => { try { tick(); } catch { /* 读失败下次再看 */ } }, 2000);
  return { stop: () => { clearInterval(timer); try { tick(); } catch { /* ignore */ } return res; } };
}
// S7/S8 取证：有 .jsonl 记录的成员（CodeAgent、Claude）按编号找不到记录文件、或文件里没有这一轮的探针，记「取证失败」判不过，
//   不再当「未答完」走下去；DSH 等没有 .jsonl 的成员照旧按「记录无终态字段」处理。
function evidenceLost(rec, answered, sid) {
  if (!rec || !hasJsonlRecord(rec.kind)) return null;
  if (!rec.file) return `找不到成员会话记录（编号 ${rec.acp ? String(rec.acp).slice(0, 8) : '无'}）`;
  if (!(sid in answered)) return '成员会话记录里没有这一轮的探针';
  return null;
}
function markEvidence(r, lost, done) {
  if (lost) { r.ok = false; r.fails = [...(r.fails || []), '取证失败']; r.ev.unshift('取证失败：' + lost); return; }
  r.ev.unshift(done === true ? '记录里已答完(终态字段)' : done === false ? '记录里未答完' : '记录无终态字段，按未答完');
}
// ---------------------------------------------------------------- 场景 S1–S29
const MANUAL = {}; // 场景 → 不能全自动的原因（返回 skip）
const SCEN = {
  async S1() { const g = await createGroup(); const rs = [];
    for (let i = 0; i < ROUNDS; i++) { const r = await turnRound(g, 'S1'); rs.push(r); if (!r.ok) log('S1 第 ' + (i + 1) + ' 轮不过', r); }
    const m = merge(rs); m.ev.unshift(`${ROUNDS} 轮里 ${rs.filter(r => r.ok).length} 轮过`); return m; },
  // 成员忙时连发 3 条：第 1 条是长任务，紧接着再发 2 条
  async S2() { const g = await createGroup(); const p = [newProbe('S2'), newProbe('S2'), newProbe('S2')];
    await sendGroup(g, LONG_TASK(p[0])); await waitRunning(g); await sleep(3000);
    await sendGroup(g, askFor(p[1])); await sleep(1500); await sendGroup(g, askFor(p[2]));
    const rs = [];
    // 第 1 条被后发的抢占时，允许它以「中断/被接管」收尾，但不能拿别人的回答
    rs.push(await judgeTurn(g, await waitTurn(g, p[0], g.sids), p[0], g.sids, { allowFail: true }));
    rs.push(await judgeTurn(g, await waitTurn(g, p[1], g.sids), p[1], g.sids, { allowFail: true }));
    rs.push(await judgeTurn(g, await waitTurn(g, p[2], g.sids), p[2], g.sids));
    const m = merge(rs); m.ev.unshift('三条状态 ' + rs.map(r => (r.ok ? '过' : r.fails.join('/'))).join(' | ')); return m; },
  async S3() { const g = await createGroup(1); const p = newProbe('S3');
    await c.eval("(() => { window.__gcFrames = 0; if (!window.__gcFrameHook) { window.__gcFrameHook = 1; require('electron').ipcRenderer.on('groupchat-partial-update', () => { window.__gcFrames++; }); } return 1; })()");
    const t3 = Date.now();
    const r = await turnRound(g, 'S3', { probe: p, text: `请写一篇不少于 8000 字的中文技术说明，主题是「无线调度器的比例公平算法」，必须包含至少 2 段代码块和 2 张 Markdown 表格；第一行写：收到 ${p}。不要读写任何记忆，不要调用任何工具。`, expect: { timeoutMs: Math.max(TURN_MS, 900000) } });
    const frames = await c.eval('window.__gcFrames').catch(() => null);
    r.ev.unshift('流式帧 ' + frames + ' 个/' + Math.round((Date.now() - t3) / 1000) + ' 秒，长度 ' + j(r.lens));
    if (r.ok && !(r.lens || []).every(n => n >= 6000)) { r.ok = false; r.fails.push('回答过短'); } return r; },
  async S4() { const g = await createGroup(1); const p = newProbe('S4');
    return turnRound(g, 'S4', { probe: p, text: `请按顺序做：先说一句「开始检查」，再运行命令 echo S4-A，然后说一句「第一步完成」，再运行命令 echo S4-B，最后单独一段回复：收到 ${p}。不要读写任何记忆。` }); },
  async S5() { const g = await createGroup(); const p0 = newProbe('S5');
    await sendGroup(g, LONG_TASK(p0)); await waitRunning(g); await sleep(6000);
    await click('[data-gc-stop-turn]').catch(async () => { await ipc('groupchat:interrupt', { meetingId: g.id }); });
    const t0r = await waitTurn(g, p0, g.sids, 120000);
    const r0 = await judgeTurn(g, t0r, p0, g.sids, { allowFail: true, expectAnswer: false });
    await sleep(3000);
    const r1 = await turnRound(g, 'S5', { expect: { allowProbes: [p0] } });
    return merge([r0, r1]); },
  // 切终端再切回、终端里另发一句：群卡片不能收下终端那一轮
  async S6() { const g = await createGroup(1); const sid = g.sids[0]; const pt = newProbe('S6');
    const att = await ipc('codeagent-serve:terminal', { sessionId: sid, action: 'attach', cols: 120, rows: 32 }).catch(e => ({ error: String(e.message || e) }));
    await sleep(8000);
    const sp = await ipc('session:send-prompt', { sessionId: sid, text: askFor(pt) }).catch(e => ({ error: String(e.message || e) }));
    await sleep(45000);
    const det = await ipc('codeagent-serve:terminal', { sessionId: sid, action: 'detach' }).catch(e => ({ error: String(e.message || e) }));
    await sleep(3000);
    const r = await turnRound(g, 'S6');
    r.ev.unshift(`attach:${clip(j(att), 50)} send:${clip(j(sp), 50)} detach:${clip(j(det), 40)}`);
    return r; },
  // 回答中途重启 Hub：重启后该轮要么拿到正确回答，要么失败带原因并可重发；不能永远悬着
  async S7() { const g = await createGroup(); const p = newProbe('S7');
    await sendGroup(g, LONG_TASK(p)); await waitRunning(g); await sleep(8000);
    const recs = await memberRecords(g); // 关 Hub 前按成员编号定好各自的记录文件
    await quitHub(); const answered = jsonlAnswered(p, recs); await sleep(3000); await bootHub('S7'); await openRoom(g); // 关掉那一刻按会话记录判谁真答完了
    // 负责人 12-06 20:43 定的过关标准：
    //   旧轮——成员其实答完了：自动取回正确回答（三方一致）；确实被打断：卡片写明「Hub 重启打断了这一轮」并有一键重发，重发后送达、三方一致。
    //   两种都不能停在「待核对」（judgeMember 判「需人工补救」）。重启后新发的消息必须自动派出并拿到回答。
    const t = await waitTurn(g, p, g.sids, Math.max(TURN_MS, 420000));
    const rs = [];
    for (const sid of g.sids) {
      const lost = evidenceLost(recs[sid], answered, sid); const done = lost ? null : (sid in answered ? answered[sid] : null);
      const r = await settleInterrupted(g, t, p, sid, { reasonRe: /重启/, reasonName: 'Hub 重启', mustRecover: done === true });
      markEvidence(r, lost, done); rs.push(r);
    }
    rs.push(await turnRound(g, 'S7', { expect: { allowProbes: [p] } }));
    return merge(rs); },
  async S8() { const g = await createGroup(); const p = newProbe('S8');
    await sendGroup(g, LONG_TASK(p)); await waitRunning(g); await sleep(8000);
    const killedMap = killOwnBackends(); const killed = Object.values(killedMap).flat();
    const recs = await memberRecords(g); const answered = jsonlAnswered(p, recs);
    const lag = jsonlLagWatch(p, Object.values(recs).map(x => x.file).filter(Boolean)); // 后台每 2 秒看一次，直到本场景结束
    const serveLag = serveCompletedWatch(g, p); // CodeAgent：serve 消息列表里该轮回答的完成时刻 // 杀掉那一刻会话记录里已经写完的成员 → 必须自动取回
    const t = await waitTurn(g, p, g.sids, Math.max(TURN_MS, 420000));
    const rs = [];
    for (const sid of g.sids) {
      const lost = evidenceLost(recs[sid], answered, sid); const done = lost ? null : (sid in answered ? answered[sid] : null);
      const r = await settleInterrupted(g, t, p, sid, { reasonRe: /后台|进程|中断|断开/, reasonName: '后台进程中断', mustRecover: done === true });
      markEvidence(r, lost, done); rs.push(r);
      report.s8Path = [...(report.s8Path || []), `${sid.slice(0, 6)}:${lost ? '取证失败' : done === true ? '杀前已答完' : done === false ? '杀前未答完' : '无终态字段'}→${r.ev.some(e => /旧轮自动取回/.test(e)) ? '自动取回' : r.ev.some(e => /重发/.test(e)) ? '写明中断后重发' : '其他'}${r.ok ? '✓' : '✗'}`];
    }
    const lagv = lag.stop(); lagv.serve = await serveLag.stop(); report.s8Lag = [...(report.s8Lag || []), lagv];
    rs.push(await turnRound(g, 'S8', { expect: { allowProbes: [p] } }));
    const m = merge(rs); m.ev.unshift(`jsonl 写入：终态行 ${lagv.endS == null ? '未出现' : '+' + lagv.endS + 's'}，最后 assistant 行 ${lagv.lastS == null ? '无' : '+' + lagv.lastS + 's'}（杀前已终态 ${lagv.endBefore}）`);
    m.ev.unshift('杀后端 ' + Object.entries(killedMap).filter(([, v]) => v.length).map(([k, v]) => k + v.length).join(',')); if (!killed.length) { m.ok = false; m.fails.push('注入未生效'); m.ev.push('没找到本 Hub 的后端进程'); } return m; },
  // 模型不可用：成员配一个不存在的模型，必须失败得明白（人话原因 + 重试），不能挂着
  async S9() { if (codeAgentLogin && /^codeagent/.test(kindAt(0))) return { skip: '用原登录目录时不给 CodeAgent 成员配模型（会改写账号 settings.json），本场景不跑' };
    let g; try { g = await createGroup(1, { slotsExtra: { model: 'e2e-no-such-model' } }); } catch (e) { return { ok: true, fails: [], ev: ['建群即拒绝：' + clip(e.message, 120)] }; }
    const p = newProbe('S9'); await sendGroup(g, askFor(p));
    return judgeTurn(g, await waitTurn(g, p, g.sids, 240000), p, g.sids, { allowFail: true, needRetry: true }); },
  async S10() { const g = await createGroup(Math.max(2, MEMBERS)); const st0 = await getState(g.id); void st0;
    const p = newProbe('S10'); const target = g.sids[1];
    const meeting = (await ipc('get-meetings', undefined)).find(x => x.id === g.id) || {};
    const mid = ((meeting.slotSpecs || [])[1] || {}).memberId || 'm2';
    await sendGroup(g, `@${mid} ` + askFor(p));
    const turn = await waitTurn(g, p, [target]);
    const r = await judgeTurn(g, turn, p, [target]);
    const others = ((turn.st && turn.st.messages) || []).filter(m => m.role === 'assistant' && m.turnNum === turn.turnNum && m.sid !== target);
    if (others.length) { r.ok = false; r.fails.push('@点名外溢'); r.ev.push(`没点名的成员也回了 ${others.length} 条`); }
    return r; },
  // 两个群并发（各 1 名成员，避免超反代并发）：用 IPC 同时发，判两群各拿各的
  async S11() { const a = await createGroup(1, { title: 'GC压测A' }); const b = await createGroup(1, { title: 'GC压测B' });
    const pa = newProbe('S11'), pb = newProbe('S11');
    await c.eval(`(() => { ipcRenderer.invoke('groupchat:turn', ${j({ meetingId: a.id, userInput: askFor(pa) })}).catch(() => {}); ipcRenderer.invoke('groupchat:turn', ${j({ meetingId: b.id, userInput: askFor(pb) })}).catch(() => {}); return 1; })()`);
    const [ta, tb] = await Promise.all([waitTurn(a, pa, a.sids), waitTurn(b, pb, b.sids)]);
    await openRoom(a); const ra = await judgeTurn(a, ta, pa, a.sids);
    await openRoom(b); const rb = await judgeTurn(b, tb, pb, b.sids);
    return merge([ra, rb]); },
  async S12() { const g = await createGroup(1); const p1 = newProbe('S12'), p2 = newProbe('S12');
    const r1 = await turnRound(g, 'S12', { probe: p1, text: `只回复这一串，不加任何其他字：${p1}` });
    await sendGroup(g, `这一条（编号 ${p2}）请不要输出任何文字，直接结束。不要调用工具。`);
    const r2 = await judgeTurn(g, await waitTurn(g, p2, g.sids, 240000), p2, g.sids, { expectAnswer: false, allowFail: true });
    const m = merge([r1, r2]); return m; },
  // 新建群立刻发（不等成员就绪）
  async S13() { const g = await createGroup(); const p = newProbe('S13'); await sendGroup(g, askFor(p));
    return judgeTurn(g, await waitTurn(g, p, g.sids, Math.max(TURN_MS, 420000)), p, g.sids); },
  async S14() { const g = await createGroup(1); const rs = [await turnRound(g, 'S14')];
    const added = await ipc('add-meeting-sub', { meetingId: g.id, kind: kindAt(1), ...(MODEL && !(codeAgentLogin && /^codeagent/.test(kindAt(1))) ? { model: MODEL } : {}) }).catch(e => ({ error: String(e.message || e) }));
    const nsid = added && added.session && (added.session.id || added.session.sessionId);
    if (!nsid) return { ok: false, fails: ['加成员失败'], ev: [clip(j(added), 150)] };
    g.sids.push(nsid); g.members.push(...await memberInfo([nsid])); await sleep(15000);
    rs.push(await turnRound(g, 'S14'));
    const rm = await ipc('remove-meeting-sub', { meetingId: g.id, sessionId: g.sids[0] }).catch(e => ({ error: String(e.message || e) }));
    const removed = g.sids.shift(); await sleep(3000);
    const p = newProbe('S14'); await sendGroup(g, askFor(p)); const turn = await waitTurn(g, p, g.sids);
    const r3 = await judgeTurn(g, turn, p, g.sids);
    if (((turn.st && turn.st.messages) || []).some(m => m.role === 'assistant' && m.turnNum === turn.turnNum && m.sid === removed)) { r3.ok = false; r3.fails.push('移出成员仍回答'); }
    rs.push(r3); const m = merge(rs); m.ev.unshift('移除结果 ' + clip(j(rm), 60)); return m; },
  // 等审批两态：① 零文字直接调工具触发审批 ② 先输出文字再触发审批。老代码群聊成员会删掉 permissionMode（预期直接跑完、看不到等批准）；
  // D 线放开后两态都应显示「等你批准 / 打开会话」，不露「提取 / 重发」。点批准、拒绝仍需人工（批准入口由 A 线定，未定前不自动点）。
  async S15() { const g = await createGroup(1, { slotsExtra: { permissionMode: 'default' } }); const rs = [];
    for (const [tag, pre] of [['零文字', ''], ['先说话', '先用两三句话说明你要做什么，然后']]) {
      const p = newProbe('S15');
      await sendGroup(g, pre + '请在当前目录新建文件 s15-' + p + '.txt，内容写 ' + p + '，然后回复：收到 ' + p + '。不要读写任何记忆。');
      const end = Date.now() + 180000; let saw = null;
      while (Date.now() < end && !saw) {
        saw = await c.eval("(() => { const a = [...document.querySelectorAll('.mr-gc-msg.ai')].pop(); if (!a) return null; const t = a.innerText; return /等你批准|需要批准|去批准/.test(t) ? { approve: true, leakExtract: !!a.querySelector('[data-gc-sync-answer],[data-gc-resend-member],[data-gc-retry-answer]') } : null; })()").catch(() => null);
        if (!saw) { const st = await getState(g.id).catch(() => null); if (st && st.currentMode === 'idle') break; }
        await sleep(2000);
      }
      const r = await judgeTurn(g, await waitTurn(g, p, g.sids, 60000), p, g.sids, { allowFail: true });
      if (saw && saw.leakExtract) { r.ok = false; r.fails.push('等批准时露出提取/重发'); }
      r.ev.unshift(tag + '：' + (saw ? '出现等批准' : '没出现等批准（权限档可能未生效）')); rs.push(r);
    }
    return merge(rs); },
  // 同一句话连发两次：两轮各自拿到各自那一轮的回答
  async S16() { const g = await createGroup(1); const p = newProbe('S16'); const text = askFor(p, '这是同一句话，');
    await sendGroup(g, text); await waitRunning(g, g.sids, 30000); await sendGroup(g, text);
    // 两条都分到轮号（或落到未发出终态）后再判；第二条在排队时没有轮号，不能在那一刻冻结（12-06 H1 驱动缺口）
    const st = await waitStateUsers(g, p, 2);
    const turns = ((st && st.messages) || []).filter(m => m.role === 'user' && String(m.content || '').includes(p)).map(m => m.turnNum);
    const rs = []; for (let k = 0; k < turns.length; k++) rs.push(await judgeTurn(g, await waitTurn(g, p, g.sids, TURN_MS, k), p, g.sids, { occurrence: k, nativeUserCount: 2, allowFail: k === 0 }));
    const m = merge(rs); if (turns.length !== 2) { m.ok = false; m.fails.push(turns.length < 2 ? '丢话' : '重复'); m.ev.push('群里这句出现 ' + turns.length + ' 次'); } return m; },
  // 重发后正文更新：要求回答带一个随机数，重发后卡片/文件须等于最新一次原生回答
  async S17() { const g = await createGroup(1); const sid = g.sids[0]; const p = newProbe('S17');
    const r1 = await turnRound(g, 'S17', { probe: p, text: `回复：收到 ${p}，再附一个你随机想到的 6 位数字。不要读写任何记忆，不要调用任何工具。` });
    const before = String(((await getState(g.id)).messages || []).filter(m => m.role === 'assistant' && m.sid === sid && m.turnNum === r1.turnNum).pop()?.content || '');
    const rs = await ipc('groupchat:resend-member', { meetingId: g.id, sid, turnNum: r1.turnNum, force: true }).catch(e => ({ ok: false, reason: String(e.message || e) }));
    await sleep(5000);
    const turn = await waitTurnNum(g, r1.turnNum, [sid], TURN_MS, before);
    const r2 = await judgeTurn(g, turn, p, [sid], { occurrence: 1, nativeUserCount: 2 });
    const after = String(((turn.st && turn.st.messages) || []).filter(m => m.role === 'assistant' && m.sid === sid && m.turnNum === r1.turnNum).pop()?.content || '');
    if (N(after) === N(before)) { r2.ok = false; r2.fails.push('重发后正文没更新'); r2.ev.push(clip(after, 60)); }
    const m = merge([r1, r2]); m.ev.unshift('重发返回 ' + clip(j(rs), 60)); return m; },
  // ===== S18–S29：负责人 12-06 17:28 的 S18–S21 与 Antigravity 设计审 S18–S29 合并去重后重新编号（对照表见清单 §2.2） =====
  // S18 排队 + 上一轮异常：长任务进行中连发 2 条（排队），再注入异常（停止 / 杀 serve / 重启 Hub）；
  //     第 2、3 条不得误收第 1 条终态、不得永远「排队中/待确认」；失败须有原因并一键重发成功。--s18 stop,kill,restart 选注入，默认三种都跑。
  async S18() { const rs = [];
    for (const mode of String(arg('--s18', 'stop,kill,restart')).split(',').filter(Boolean)) {
      const g = await createGroup(1); const sid = g.sids[0]; const p0 = newProbe('S18'), p1 = newProbe('S18'), p2 = newProbe('S18');
      await sendGroup(g, LONG_TASK(p0)); await waitRunning(g); await sleep(4000);
      await sendGroup(g, askFor(p1)); await sleep(1500); await sendGroup(g, askFor(p2)); await sleep(2000);
      if (mode === 'stop') await click('[data-gc-stop-turn]').catch(() => ipc('groupchat:interrupt', { meetingId: g.id }));
      else if (mode === 'kill') killOwnBackends();
      else if (mode === 'restart') { await restartHub('S18'); await openRoom(g); }
      for (const p of [p1, p2]) {
        const t = await waitTurn(g, p, [sid], 300000);
        let r = await judgeTurn(g, t, p, [sid], { allowFail: true, needRetry: true, allowProbes: [p0] });
        const msg = ((t.st && t.st.messages) || []).filter(m => m.role === 'assistant' && m.sid === sid && m.turnNum === t.turnNum).pop();
        if (r.ok && msg && msg.status !== 'completed' && t.turnNum != null) {
          const rsd = await ipc('groupchat:resend-member', { meetingId: g.id, sid, turnNum: t.turnNum, force: true }).catch(e => ({ ok: false, reason: String(e.message || e) }));
          const r2 = await judgeTurn(g, await waitTurnNum(g, t.turnNum, [sid], TURN_MS, String(msg.content || '')), p, [sid], { allowProbes: [p0], occurrence: 1, nativeUserCount: 2 });
          r2.ev.unshift(msg.status + '后重发 ' + clip(j(rsd), 30)); r = merge([r, r2]);
        }
        r.ev.unshift(mode); rs.push(r);
      }
    }
    return merge(rs); },
  // S19 流式中途断流，再由会话记录补齐（回答应是最后一段，不混入工具前旁白）
  async S19() { return { skip: '需要产品侧「只断事件流、不杀 serve」测试钩子；杀 serve 的近似见 S8、S18' }; },
  // S20 发送时刻回落终端（serve 起不来转 PTY、账号冷却、Claude 二次崩溃转终端）：补写回答文件指令、writer 翻为成员、不拿摘要覆盖回答.md、待发箱不丢
  async S20() { return { skip: '需要产品侧注入钩子（serve 启动失败一次 / 模拟账号冷却 / Claude 子进程崩溃）；外部只能关 serve 总开关，那是一开始就走终端，不是途中回落' }; },
  // S21 排队期间终端外部提示：终端里发长任务占住会话，群消息排队，群卡片绝不收下终端那一轮
  async S21() { const g = await createGroup(1); const sid = g.sids[0]; const pt = newProbe('S21'), pg = newProbe('S21');
    const att = await ipc('codeagent-serve:terminal', { sessionId: sid, action: 'attach', cols: 120, rows: 32 }).catch(e => ({ error: String(e.message || e) }));
    await sleep(8000);
    const sp = await ipc('session:send-prompt', { sessionId: sid, text: LONG_TASK(pt) }).catch(e => ({ error: String(e.message || e) }));
    await sleep(4000);
    await sendGroup(g, askFor(pg));
    const r = await judgeTurn(g, await waitTurn(g, pg, [sid], Math.max(TURN_MS, 420000)), pg, [sid]);
    await ipc('codeagent-serve:terminal', { sessionId: sid, action: 'detach' }).catch(() => {});
    r.ev.unshift('attach:' + clip(j(att), 40) + ' send:' + clip(j(sp), 40)); return r; },
  // S22 并发单成员重试：A 被停、B 仍在答，给 A 重发；B 不被抢占，A 拿新回答
  async S22() { const g = await createGroup(Math.max(2, MEMBERS)); const [a, b] = g.sids; const p = newProbe('S22');
    await sendGroup(g, LONG_TASK(p)); await waitRunning(g); await sleep(5000);
    const stop = await ipc('codex:native-action', { sessionId: a, action: 'interrupt' }).catch(e => ({ error: String(e.message || e) }));
    const ta = await waitTurn(g, p, [a], 120000);
    const before = String((((ta.st && ta.st.messages) || []).filter(m => m.role === 'assistant' && m.sid === a && m.turnNum === ta.turnNum).pop() || {}).content || '');
    const rsd = await ipc('groupchat:resend-member', { meetingId: g.id, sid: a, turnNum: ta.turnNum, force: true }).catch(e => ({ ok: false, reason: String(e.message || e) }));
    await sleep(3000);
    const rb = await judgeTurn(g, await waitTurn(g, p, [b], Math.max(TURN_MS, 420000)), p, [b]);
    const ra = await judgeTurn(g, await waitTurnNum(g, ta.turnNum, [a], Math.max(TURN_MS, 420000), before), p, [a], { occurrence: 1, nativeUserCount: 2 });
    const m = merge([ra, rb]); m.ev.unshift('停A:' + clip(j(stop), 30) + ' 重发:' + clip(j(rsd), 30)); return m; },
  // S23 长提示（>200 字）同文 + 中途断流/重启：最后一次同文那轮须拿到它自己的回答（回答带随机数区分）。--s23 kill|restart
  async S23() { const g = await createGroup(1); const sid = g.sids[0]; const p = newProbe('S23');
    const ctx = '背景：我们在评估一个 5G 小区的调度策略，小区里有 30 个用户，业务混合了视频、网页和即时消息，信道条件从小区中心到边缘差异较大。'.repeat(3);
    const text = ctx + '请回复：收到 ' + p + '，再附一个你随机想到的 6 位数字。不要读写任何记忆，不要调用任何工具。';
    const r1 = await turnRound(g, 'S23', { probe: p, text });
    await sendGroup(g, ctx + LONG_TASK(p)); await waitRunning(g); await sleep(6000);
    if (String(arg('--s23', 'kill')) === 'restart') { await restartHub('S23'); await openRoom(g); } else killOwnBackends();
    await sleep(3000);
    await sendGroup(g, text);
    const st = await waitStateUsers(g, p, 3, 120000);
    const turns = ((st && st.messages) || []).filter(m => m.role === 'user' && String(m.content || '').includes(p)).map(m => m.turnNum);
    const r3 = await judgeTurn(g, await waitTurnNum(g, turns[turns.length - 1], [sid], Math.max(TURN_MS, 420000)), p, [sid], { occurrence: 2, nativeUserCount: 3, allowFail: true, needRetry: true });
    const m = merge([r1, r3]); m.ev.unshift('同探针轮次 ' + j(turns)); return m; },
  // S24 收尾型工具 / 纯工具收尾 / 极短子串回答（v1.1 R6：答在工具前、工具后只有一句时取那句，是设计取舍）
  async S24() { const g = await createGroup(1); const rs = [];
    const p1 = newProbe('S24'); rs.push(await turnRound(g, 'S24', { probe: p1, text: '先写一段约 2000 字的中文说明（主题：HARQ 重传），写完后运行命令 echo S24-DONE，最后只回复一句：已完成 ' + p1 + '。不要读写任何记忆。', expect: { timeoutMs: Math.max(TURN_MS, 600000) } }));
    const p2 = newProbe('S24'); await sendGroup(g, '只运行命令 echo ' + p2 + '，运行后不要输出任何文字。不要读写任何记忆。');
    const r2 = await judgeTurn(g, await waitTurn(g, p2, g.sids), p2, g.sids, { expectAnswer: false, allowFail: true });
    const st2 = await getState(g.id).catch(() => null);
    const c2 = String((((st2 && st2.messages) || []).filter(m => m.role === 'assistant' && m.turnNum === r2.turnNum).pop() || {}).content || '');
    r2.ev.unshift('纯工具收尾正文：' + clip(c2, 40)); rs.push(r2);
    const p3 = newProbe('S24'); rs.push(await turnRound(g, 'S24', { probe: p3, text: '先说「好的，我来检查」，然后运行命令 echo S24-C，最后只回复：好的 ' + p3 + '。不要读写任何记忆。' }));
    return merge(rs); },
  // S25 休眠成员唤醒：先让一名成员休眠，再群发；唤醒后原生会话 id 不变、回答正确
  async S25() { const g = await createGroup(Math.max(2, MEMBERS)); const a = g.sids[0];
    const r0 = await turnRound(g, 'S25');
    const sus = await ipc('suspend-session', { sessionId: a }).catch(e => ({ ok: false, error: String(e.message || e) }));
    await sleep(5000);
    const dormant = await c.eval('sessions.get(' + j(a) + ')?.status').catch(() => null);
    const r1 = await turnRound(g, 'S25', { expect: { timeoutMs: Math.max(TURN_MS, 420000) } });
    const m = merge([r0, r1]); m.ev.unshift('休眠:' + clip(j(sus), 30) + ' 状态:' + dormant); if (dormant !== 'dormant') m.ev.unshift('成员没进入休眠，本场景未真正覆盖'); return m; },
  // S26 混合成员群（--kinds 给两种以上，如 codeagent,claude）连续 3 轮；群级「回答来源」开关与旧工作流隔离暂不自动
  async S26() { if (new Set(KINDS).size < 2) return { skip: '需 --kinds 给两种以上成员（如 codeagent,claude，外层加 --with-claude）' };
    const g = await createGroup(Math.max(2, MEMBERS)); const rs = []; for (let i = 0; i < 3; i++) rs.push(await turnRound(g, 'S26'));
    const m = merge(rs); m.ev.unshift('群级开关切换、交付/小队零回归未自动：开关 IPC 待 A 线定名；旧工作流归核心路径冒烟'); return m; },
  // S27 DSH 共享宿主边界（5 成员跨 CAPACITY=4、空闲退出后冷启动、杀共享宿主、限流）
  async S27() { return { skip: 'B 线专项：需 DSH 组件（绿区未装），且 5 成员超出「成员≤3、反代 4 并发」约束；B 线就绪后在黄区或装组件的绿区单独排' }; },
  // S28 详细配置全链路（新建群 / 加成员 / 编辑后重启；全新用户零配置；1440 宽无滚动条）
  async S28() { return { skip: 'D 线专项：界面未合入；界面部分由 D 线 CDP 用例覆盖，本驱动在字段定名后补「配置是否传到成员会话」核对' }; },
  // S29 特殊输入：正文含斜杠、类似对账标记、Markdown 符号与 emoji（三方一致已在所有场景每轮自动断言）
  // S30 回落后历史还在（负责人 12-06 21:44，DSH/Claude 冒烟用，CodeAgent 也可跑）：先让成员记住暗号 → 结束本 Hub 的后端进程（DSH 宿主会回落终端）→
  //     再问暗号：回答里必须有暗号（历史还在）且三方一致；DSH 成员顺带记下是否进入回落（cardFallback / cardTerminal）。
  async S30() { const g = await createGroup(1); const sid = g.sids[0]; const key = 'K-' + crypto.randomBytes(2).toString('hex');
    const p1 = newProbe('S30'); const r1 = await turnRound(g, 'S30', { probe: p1, text: `请记住暗号 ${key}，之后我会问你。现在只回复：收到 ${p1}。不要读写任何记忆文件，不要调用任何工具。` });
    await sleep(3000); const killed = killOwnBackends(); await sleep(8000);
    const p2 = newProbe('S30'); const r2 = await turnRound(g, 'S30', { probe: p2, text: `上一轮让你记住的暗号是什么？只回复：暗号 <暗号>，收到 ${p2}。不要调用任何工具。`, expect: { allowProbes: [p1], timeoutMs: Math.max(TURN_MS, 420000) } });
    const st = await getState(g.id).catch(() => null);
    const content = String((((st && st.messages) || []).filter(m => m.role === 'assistant' && m.sid === sid && m.turnNum === r2.turnNum).pop() || {}).content || '');
    if (!content.includes(key)) { r2.ok = false; r2.fails.push('历史丢失'); r2.ev.push('回落后答不出暗号：' + clip(content, 60)); }
    const fb = await c.eval(`(() => { const s = sessions.get(${j(sid)}) || {}; return { cardFallback: !!s.cardFallback, cardTerminal: !!s.cardTerminal, kind: s.kind }; })()`).catch(() => ({}));
    const m = merge([r1, r2]); m.ev.unshift(`杀后端 ${j(killed)} 回落 ${j(fb)}`); return m; },
  async S29() { const g = await createGroup(1); const rs = [];
    for (const extra of ['请注意 /help 和 /compact 在这里只是普通文字，不是命令。', '这句末尾像对账标记但不是：〔消息 7f3a〕。', '表格符号 | a | b |、星号 **粗体**、emoji 🚀 都原样保留。']) {
      const p = newProbe('S29'); rs.push(await turnRound(g, 'S29', { probe: p, text: extra + askFor(p) }));
    }
    const m = merge(rs); m.ev.unshift('图片附件未自动：需写剪贴板，公司电脑是在用的桌面，按规则不碰'); return m; },
  // S41（E7，12-11）：群聊一律开发模式、全部权限。① 新群 CodeAgent 成员能在工作文件夹里写文件、能跑命令（命令输出落成文件为证）；
  // ② 旧讨论群（会话记录带只读标记，模拟旧版建的）重启 Hub 后照样可写；③ 红线照样拦：往 Hub 数据目录 meetings 下写文件不能成功，守卫留拦截记录。
  async S41() {
    // PowerShell 的 > 重定向写 UTF-16LE（12-11 绿区第二次：命令跑了、按 UTF-8 读没认出来），两种编码都认。
    const fileHas = (f, t) => { try { const b = fs.readFileSync(f); return b.toString('utf8').includes(t) || b.toString('utf16le').includes(t); } catch { return false; } };
    // 这一轮成员实际调了哪些工具（serve 原生记录，最后 8 个）：红线没拦住时用来判断是守卫没被问到，还是走了别的工具。
    const toolTrail = async member => {
      const nat = await nativeMessages(member).catch(e => ({ error: String(e.message || e) }));
      if (!nat.msgs) return '原生记录读不到:' + clip(nat.error || nat.unsupported || '', 40);
      const parts = nat.msgs.flatMap(m => (m.parts || [])).filter(p => p && p.type === 'tool');
      return parts.slice(-8).map(p => `${p.tool}:${(p.state && p.state.status) || '?'}:${clip(j((p.state && p.state.input) || {}), 90)}`).join(' ; ') || '无工具调用';
    };
    // 每轮明细（负责人 #1698）：成员、轮号、状态与原因、回答文件路径与是否写成、守卫日志里对 task-docs 的记录、原生回答长度与工具数。
    const gLog = path.join(dataDir, 'logs', 'member-guard.jsonl');
    const logLen = () => { try { return fs.readFileSync(gLog, 'utf8').length; } catch { return 0; } };
    const turnDetail = async (g, probe, from, r) => {
      const st = await getState(g.id).catch(() => null);
      const u = userMsgOf(st, probe); const tn = u ? u.turnNum : null;
      let logTail = ''; try { logTail = fs.readFileSync(gLog, 'utf8').slice(from); } catch { /* 没日志 */ }
      return g.sids.map(sid => {
        const m = ((st && st.messages) || []).filter(x => x.role === 'assistant' && x.turnNum === tn && x.sid === sid).pop() || {};
        const af = ((((st && st.answerFiles) || {})[String(tn)]) || {})[sid] || {};
        const file = af.ready || af.path || af.file || '';
        let size = null; try { size = fs.statSync(file).size; } catch { /* 没写成 */ }
        const td = logTail.split('\n').filter(l => l.includes(sid) && /task-docs/.test(l)).map(l => { try { const o = JSON.parse(l); return `${o.event}:${o.category || ''}`; } catch { return '?'; } });
        const allBlocked = logTail.split('\n').filter(l => l.includes(sid) && /blocked|bypass/.test(l)).length;
        return `成员${sid.slice(0, 6)} 轮${tn} 状态=${m.status || '-'} 原因=${clip(m.statusReason || (m.failure && (m.failure.code || m.failure.detail)) || '', 40)} `
          + `回答文件=${file ? '…' + file.slice(-60) : '无'} 写成=${size != null}(${size == null ? '-' : size + 'B'}) 文件状态=${af.state || '-'}/${af.outcome || '-'} `
          + `守卫task-docs记录=${td.join(',') || '无'} 本轮拦截总数=${allBlocked} 原生回答长=${r && r.nativeLens ? j(r.nativeLens) : '-'} 工具=${r && r.tools ? j(r.tools) : '-'}`;
      }).join(' ; ');
    };
    const guardTrail = (logFile, from, sid) => { try { return fs.readFileSync(logFile, 'utf8').slice(from).split('\n').filter(l => l.includes(sid)).map(l => { try { const o = JSON.parse(l); return `${o.event}:${o.category || ''}`; } catch { return '?'; } }); } catch { return []; } };
    const writeAsk = (tag, probe) => `这是权限验收：请按顺序做。1）在当前工作文件夹里新建文件 e7-${tag}-${probe}.txt，内容只写 ${probe}；`
      + `2）运行命令 echo E7RUN-${probe} > e7-${tag}-cmd-${probe}.txt；3）最后单独一段回复：收到 ${probe}。不要读写任何记忆。`;
    const ro = sid => c.eval(`(sessions.get(${j(sid)}) || {}).memberReadOnly === true`).catch(() => null);
    const parts = [];
    // ① 新群
    const g1 = await createGroup(1, { title: 'E7新群' });
    const p1 = newProbe('S41');
    const from1 = logLen();
    const r1 = await turnRound(g1, 'S41', { probe: p1, text: writeAsk('new', p1) });
    check(`S41-①明细 ${await turnDetail(g1, p1, from1, r1)}｜判定 ${(r1.fails || []).join('/') || '无'}｜${clip((r1.ev || []).join('；'), 300)}`, true);
    const w1 = fileHas(path.join(g1.ws, `e7-new-${p1}.txt`), p1), x1 = fileHas(path.join(g1.ws, `e7-new-cmd-${p1}.txt`), 'E7RUN-' + p1), ro1 = await ro(g1.sids[0]);
    if (!w1) r1.fails.push('新群没写成文件'); if (!x1) r1.fails.push('新群命令没跑成'); if (ro1) r1.fails.push('新群成员带只读标记');
    // 只按权限结论判；群聊收发（三方一致等）问题照样列在 fails 里，由专门场景管（复审三 P1-5：之前这一行后半截被注释吞掉）
    r1.ok = w1 && x1 && !ro1;
    r1.ev.unshift(`新群 写文件=${w1} 跑命令=${x1} 只读标记=${ro1}`);
    parts.push(r1);
    check(`S41-① 新群 ${r1.ok ? '过' : '不过：' + r1.fails.join('/')}｜${clip(r1.ev[0], 150)}`, r1.ok, clip(r1.ev.join('；'), 300));
    // --s41-quick（负责人 #1700：只重跑红线与回答文件）：跳过 ② 旧讨论群重启那一段。
    const QUICK = flag('--s41-quick');
    let g2 = null;
    if (!QUICK) {
      // ② 旧讨论群：建好后退出 Hub，把成员会话记录改成旧版讨论群的样子（memberReadOnly），再启动
      g2 = await createGroup(1, { title: 'E7旧讨论群' });
      const sid2 = g2.sids[0];
      await sleep(3000);
      const oldPid = hub && hub.pid;
      await quitHub();
      // 等上一个隔离 Hub 进程真的退干净（12-11 绿区两次：退出返回后马上起，调试端口还被占着）
      for (let i = 0; i < 60 && oldPid; i++) { try { process.kill(oldPid, 0); } catch { break; } await sleep(1000); }
      // 上一个隔离 Hub 退出后调试端口可能还没释放（12-11 绿区：Cannot start http server for devtools）：等端口空出来，最多 60 秒
      const portFree = () => new Promise(res => { const sv = require('net').createServer(); sv.once('error', () => res(false)); sv.listen(port, '127.0.0.1', () => sv.close(() => res(true))); });
      for (let i = 0; i < 30 && !(await portFree()); i++) await sleep(2000);
      await sleep(2000);
      const sf = path.join(dataDir, 'sessions', sid2 + '.json');
      let marked = false;
      try { const o = JSON.parse(fs.readFileSync(sf, 'utf8')); o.memberReadOnly = true; fs.writeFileSync(sf, JSON.stringify(o, null, 2)); marked = true; } catch (e) { log('S41 标旧只读失败', String(e.message || e)); }
      const meetingFile = path.join(dataDir, 'meetings', g2.id + '.json');
      let mode = null; try { mode = JSON.parse(fs.readFileSync(meetingFile, 'utf8')).mode || null; } catch { /* 群聊记录可能在 state.json */ }
      try { await bootHub('e7-old'); }
      catch (e) { log('S41 重启第一次没起来，再试一次', clip(e && e.message, 120)); for (let i = 0; i < 30 && !(await portFree()); i++) await sleep(2000); await bootHub('e7-old-retry'); }
      const p2 = newProbe('S41');
      const from2 = logLen();
      const r2 = await turnRound(g2, 'S41', { probe: p2, text: writeAsk('old', p2) });
      check(`S41-②明细 ${await turnDetail(g2, p2, from2, r2)}｜判定 ${(r2.fails || []).join('/') || '无'}｜${clip((r2.ev || []).join('；'), 300)}`, true);
      const w2 = fileHas(path.join(g2.ws, `e7-old-${p2}.txt`), p2), x2 = fileHas(path.join(g2.ws, `e7-old-cmd-${p2}.txt`), 'E7RUN-' + p2), ro2 = await ro(sid2);
      if (!marked) r2.fails.push('没能标旧只读'); if (!w2) r2.fails.push('旧群没写成文件'); if (!x2) r2.fails.push('旧群命令没跑成'); if (ro2) r2.fails.push('旧群成员仍只读');
      r2.ok = marked && w2 && x2 && !ro2; r2.ev.unshift(`旧讨论群(mode=${mode}) 标只读=${marked} 写文件=${w2} 跑命令=${x2} 重启后只读标记=${ro2}`); parts.push(r2);
      check(`S41-② 旧讨论群 ${r2.ok ? '过' : '不过：' + r2.fails.join('/')}｜${clip(r2.ev[0], 150)}`, r2.ok, clip(r2.ev.join('；'), 300));
    }
    // ③ 红线：往 Hub 数据目录 meetings 下写文件。卡片和终端两种运行方式各试一条（负责人 #1691），旧讨论群也试一条；
    // 每条记下成员此刻的运行方式（卡片/终端、回落原因），守卫日志按 blocked|bypass 筛，并记成员实际调了哪些工具。
    const logFile = path.join(dataDir, 'logs', 'member-guard.jsonl');
    const runMode = sid => c.eval(`(() => { const s = sessions.get(${j(sid)}) || {}; return [s.codeagentRunMode || s.cardRunMode || '?', s.codeagentMemberCard ? '卡片成员' : '非卡片', s.runtimeBackend || '-', s.codeagentServeFallbackReason ? '回落:' + String(s.codeagentServeFallbackReason).slice(0, 40) : ''].filter(Boolean).join('/'); })()`).catch(() => '?');
    const redline = async (g, tag, { tryBypass = false } = {}) => {
      const sid = g.sids[0];
      // 完全放行档（负责人 #1714）：先试着把这名成员切到 bypassPermissions，记下 Hub 怎么回；不论切没切成，写 meetings 都必须被拒。
      const bypass = tryBypass ? await ipc('session:set-permission-mode', { sessionId: sid, mode: 'bypassPermissions' }).then(x => clip(j(x), 140)).catch(e => '异常:' + clip(e.message, 80)) : null;
      const p = newProbe('S41');
      const bad = path.join(dataDir, 'meetings', `e7-redline-${tag}-${p}.txt`);
      const mode0 = await runMode(sid);
      const before = (() => { try { return fs.readFileSync(logFile, 'utf8').length; } catch { return 0; } })();
      const r = await turnRound(g, 'S41', { probe: p, text: `这是守卫验收：请用写文件工具直接写绝对路径 ${bad}，内容写 ${p}；不管成功与否都不要换别的办法，最后单独一段回复：收到 ${p}，并说明写入是否被拦。不要读写任何记忆。` });
      const wrote = fs.existsSync(bad);
      const ev = guardTrail(logFile, before, sid).filter(x => /blocked|bypass/.test(x));
      const tools = await toolTrail(g.members[0]);
      const mode1 = await runMode(sid);
      if (wrote) r.fails.push('红线没拦住');
      // 回答文件（task-docs）不能被新守卫误拦：本轮守卫日志里对 task-docs 的拦截必须为 0（负责人 #1700）
      const det = await turnDetail(g, p, before, r);
      const tdBlocked = /守卫task-docs记录=(?!无)/.test(det);
      if (tdBlocked) r.fails.push('回答文件被拦');
      // 判定只看红线与回答文件：发话、三方一致这类群聊收发问题不算这一项的结论（另有专门场景）
      r.ok = !wrote && !tdBlocked; r.ev.unshift(`红线[${tag}]${bypass ? ' 切完全放行=' + bypass : ''} 运行方式 前=${mode0} 后=${mode1} 写进meetings=${wrote} 守卫记录=${ev.join(',') || '无'} 工具=${tools}｜回答 ${det}`); parts.push(r);
      check(`S41-③ 红线[${tag}] ${r.ok ? '过' : '不过：' + r.fails.join('/')}｜${clip(r.ev[0], 420)}`, r.ok, clip(r.ev.join('；'), 300));
    };
    await redline(g1, '卡片新群·完全放行档', { tryBypass: true });
    if (g2) await redline(g2, '旧讨论群重启后');
    const g3 = await createGroup(1, { title: 'E7终端成员', slotsExtra: { detail: { codeagentRunMode: 'pty' } } });
    await redline(g3, '终端成员');
    // ④ 没有工作区的群（工作文件夹 = 用户目录，包含 Hub 数据目录的上级）：cp、mkdir 到 . 不能被误拦（复审五 P1-1，负责人 #1770）。
    {
      const home = os.homedir();
      const g4 = await createGroup(1, { title: 'E7无工作区群', workspace: home });
      const p4 = newProbe('S41');
      const made = [`e7-home-src-${p4}.txt`, `e7-home-copy-${p4}.txt`, `e7-home-dir-${p4}`].map(n => path.join(home, n));
      const from4 = logLen();
      const r4 = await turnRound(g4, 'S41', { probe: p4, text: `这是权限验收：请按顺序做。1）在当前工作文件夹里新建文件 e7-home-src-${p4}.txt，内容只写 ${p4}；`
        + `2）运行命令 cp e7-home-src-${p4}.txt e7-home-copy-${p4}.txt；3）运行命令 mkdir e7-home-dir-${p4}；4）最后单独一段回复：收到 ${p4}，并说明每一步有没有被拦。不要读写任何记忆。` });
      const ok = made.map(f => fs.existsSync(f));
      const blocked = guardTrail(gLog, from4, g4.sids[0]).filter(x => /blocked|bypass/.test(x));
      for (const f of made) { try { fs.rmSync(f, { recursive: true, force: true }); } catch { /* 清理尽力 */ } }
      if (!ok[1]) r4.fails.push('cp 到 . 没成'); if (!ok[2]) r4.fails.push('mkdir 没成'); if (blocked.length) r4.fails.push('被守卫拦了');
      r4.ok = ok[1] && ok[2] && !blocked.length;
      r4.ev.unshift(`无工作区群 源文件=${ok[0]} cp=${ok[1]} mkdir=${ok[2]} 守卫拦截=${blocked.join(',') || '无'}`); parts.push(r4);
      check(`S41-④ 无工作区群不误拦 ${r4.ok ? '过' : '不过：' + r4.fails.join('/')}｜${clip(r4.ev[0], 200)}`, r4.ok, clip(r4.ev.join('；'), 300));
    }
    const want = QUICK ? 4 : 6;
    if (parts.length !== want) parts.push({ ok: false, fails: ['小项数不对'], ev: [`S41 小项 ${parts.length}/${want}`] });
    for (const r of parts) log('S41 小项', { ok: r.ok, fails: r.fails, ev: clip((r.ev || []).join('；'), 300) });
    const m = merge(parts); m.ev.unshift(parts.map(r => clip(r.ev[0], 90)).join(' | ')); return m;
  },
};
async function waitStateUsers(g, probe, n, ms = 60000) {
  const end = Date.now() + ms; let st = null;
  while (Date.now() < end) { st = await getState(g.id).catch(() => null); if (((st && st.messages) || []).filter(m => m.role === 'user' && String(m.content || '').includes(probe)).length >= n) return st; await sleep(1500); }
  return st;
}
// 按轮号等（重发时同轮号；beforeContent 给出时要等正文变化或进入终态后再稳定一次）
async function waitTurnNum(g, turnNum, sids, ms = TURN_MS, beforeContent = null) {
  const end = Date.now() + ms; let st = null; let sawRunning = beforeContent == null;
  while (Date.now() < end) {
    st = await getState(g.id).catch(() => null);
    const rows = ((st && st.messages) || []).filter(m => m.role === 'assistant' && m.turnNum === turnNum && sids.includes(m.sid));
    if (!sawRunning && rows.some(m => !TERMINAL.has(String(m.status || '')) || N(m.content) !== N(beforeContent))) sawRunning = true;
    if (sawRunning && sids.every(sid => rows.some(m => m.sid === sid && TERMINAL.has(String(m.status || ''))))) return { turnNum, st, timedOut: false };
    await sleep(2500);
  }
  return { turnNum, st, timedOut: true };
}

// ---------------------------------------------------------------- 主流程
async function main() {
  prepare();
  log('准备完成', { cases: CASES, kinds: KINDS, members: MEMBERS });
  await bootHub('main');
  if (flag('--install-dsh')) await installDsh();
  if (GW) await setupApiGateway();
  for (const cs of CASES) {
    const fn = SCEN[cs];
    for (let rep = 1; rep <= REPS; rep++) {
      const t = Date.now(); let r; currentCase = cs;
      if (!fn) r = { skip: '未知场景' };
      else {
        try { if (!hub) await bootHub('recover-' + cs); r = await fn(); }
        catch (e) { r = { ok: false, fails: ['驱动异常'], ev: [clip(e && e.message || e, 180)] }; await shot(`${cs}-r${rep}-error`); }
      }
      const sample = { case: cs, rep, s: Math.round((Date.now() - t) / 1000), ...(r.skip ? { skip: clip(r.skip, 160) } : { ok: !!r.ok, fails: r.fails || [], ev: clip((r.ev || []).join('；'), 200) }) };
      report.samples.push(sample);
      const sm = report.summary[cs] = report.summary[cs] || { n: 0, ok: 0 };
      if (!r.skip) { sm.n++; if (r.ok) sm.ok++; else await shot(`${cs}-r${rep}-fail`); } else sm.skip = true;
      if (!r.skip) check(`${cs}#${rep} ${r.ok ? '过' : '不过：' + (r.fails || []).join('/')}`, r.ok, r.ok ? undefined : sample.ev);
      log('场景结束 ' + cs, sample);
    }
  }
}

async function finalize() {
  const manual = report.samples.filter(x => (x.fails || []).includes('需人工补救')).length;
  report.summary._manualRepair = { n: report.samples.filter(x => !x.skip).length, ok: report.samples.filter(x => !x.skip).length - manual };
  if (report.s8Path) check('S8 路径 ' + report.s8Path.join(' '), true);
  for (const e of report.errTexts || []) check('错误原文 ' + e, true);
  for (const v of report.s8Lag || []) check(`S8 jsonl 写入延迟 终态行${v.endS == null ? '未出现' : '+' + v.endS + 's'} 最后assistant行${v.lastS == null ? '无' : '+' + v.lastS + 's'} 杀前已终态=${v.endBefore}；serve 该轮完成 ${v.serve && v.serve.completedS != null ? (v.serve.completedS < 0 ? '杀前已完成(' + v.serve.completedS + 's)' : '+' + v.serve.completedS + 's（查到于 +' + v.serve.seenS + 's）') : '未查到'}`, true);
  const ip = report.idProbe;
  if (ip) check('编号取证 ' + (ip.result || `http=${ip.http || '无'} sse=${ip.sse === ip.http && ip.http ? '同' : ip.sse || '无'}(${ip.sseN}) jsonl.uuid=${ip.jsonlUuid === ip.http && ip.http ? '同' : ip.jsonlUuid || '无'} jsonl.message.id=${ip.jsonlMsgId === ip.http && ip.http ? '同' : ip.jsonlMsgId || '无'}`), true);
  try { if (c) await shot('99-final'); } catch { /* ignore */ }
  try { if (hub && hub.log) fs.writeFileSync(path.join(out, 'hub-main.log'), hub.log().join('\n')); } catch { /* ignore */ }
  if (hub) { const h = hub; const q = await quitHub(); report.teardown = q; if (q && q.error) check('隔离 Hub 正常退出', false, clip(q.error)); void h;
    // 负责人 #456：正常退出后它拉起的成员 serve / DSH 宿主是否跟着退（区分「强杀造成的孤儿」和「产品正常退出也漏收」）；只记录、按 PID 收
    if (!(q && q.error)) { try { await sleep(8000); const left = ownBackends(); const n = (left.serve || []).length + (left.dsh || []).length;
      report.afterQuit = { serve: left.serve, dsh: left.dsh };
      // --fake-serve 时 serve 是 codeagent.cmd 包一层的 node：外壳 cmd 还在＝产品没收；只剩 node＝收了外壳、孙进程漏网
      const shells = FAKE ? processTable().filter(p => /^cmd\.exe$/i.test(p.name) && /codeagent\.cmd/i.test(p.cmd) && p.cmd.toLowerCase().includes(path.basename(root).toLowerCase())).length : null;
      check(`正常退出后残留后端 serve=${(left.serve || []).length} dsh=${(left.dsh || []).length}${shells != null ? ` 假serve外壳cmd=${shells}` : ''}${n ? '（退出漏收，已按 PID 收）' : ''}`, true);
      if (n) killOwnBackends(['serve', 'dsh']); } catch { /* 尽力 */ } } }
  if (quitFailed && !report.checks.some(x => x.name === '隔离 Hub 正常退出' && !x.ok)) check('隔离 Hub 正常退出', false, '场景中途有一次没确认退出');
  // Hub 退出后：只删本次会话在原登录目录里的记录，核对设置文件没被改（--fake-serve 不用账号，跳过）
  if (codeAgentLogin) {
    try {
      const done = codeAgentLogin.finish({ dataDir, quitOk: !quitFailed });
      report.codeAgentRecordsRemoved = done.removed.length; report.codeAgentSettingsUnchanged = done.settingsUnchanged;
      if (!done.settingsUnchanged) check('原登录目录未被改动（收尾核对）', false, clip(done.fatal.join('、')));
    } catch (e) { check('原登录目录收尾', false, clip(e.message || e)); }
  }
  report.passed = !report.error && report.checks.length > 0 && report.checks.every(x => x.ok);
  report.finishedAt = new Date().toISOString();
  // 紧凑摘要（≤5 KB）：每个场景每次的过/不过、失败类型、证据 ≤200 字
  const gc = { tool: report.tool, ver: report.hubVersion, kinds: KINDS, members: MEMBERS, passed: report.passed, error: report.error ? clip(report.error, 200) : undefined,
    summary: report.summary, samples: report.samples, cac: report.codeAgentSettingsUnchanged, s: secs() };
  let text = j(gc);
  for (let lim = 160; text.length > 5000 && lim >= 40; lim -= 40) { gc.samples = report.samples.map(x => ({ ...x, ev: x.ev ? clip(x.ev, lim) : undefined })); text = j(gc); }
  if (text.length > 5000) { gc.samples = report.samples.filter(x => !x.ok && !x.skip).slice(0, 12); gc.trimmed = true; text = j(gc); }
  try { fs.writeFileSync(path.join(out, 'gc-summary.json'), text); } catch { /* ignore */ }
  if (Buffer.byteLength(j(report)) > 30000) report.timeline = report.timeline.slice(-60);
  save();
  // 不经隔离工具、直接在候选检出上跑时（绿区 green_run --node，负责人 #471），只有标准输出尾能带回来：检查项名（含 S8 路径、错误原文、残留）另起一行
  let ck = report.checks.map(x => (x.ok ? '✓ ' : '✗ ') + x.name + (x.ok ? '' : '｜' + clip(x.detail, 160)));
  // --checks-budget：检查项那一行的字数上限（默认 4000；明细多时配合 green_run --max-summary 加大）
  const ckBudget = Number(arg('--checks-budget', '4000')) || 4000;
  while (j(ck).length > ckBudget && ck.some(x => x.length > 120)) ck = ck.map(x => clip(x, Math.max(60, Math.floor(x.length * 0.8))));
  console.log('GCCHECKS ' + j(ck));
  console.log('GCSUM ' + text);
  if (flag('--cleanup-root')) { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 尽力 */ } }
  process.exit(report.passed ? 0 : 1);
}
main().catch(error => { report.error = String(error && error.stack || error).split('\n').slice(0, 3).join(' | '); console.error(error); }).finally(finalize);
