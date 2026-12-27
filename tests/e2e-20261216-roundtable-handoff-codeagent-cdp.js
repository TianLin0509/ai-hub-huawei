'use strict';
// AI 网页圆桌「交给 CodeAgent」真界面端到端（2026-12-16）。
// 用户路径：侧栏「网页」→ 点一场已答完一轮的圆桌 → 点本轮「交给 CodeAgent」→ 新建会话窗口出现、预选 CodeAgent → 点「创建会话」
//   → 会话建出，新会话输入框里有本轮问题与各成员完整回答，且没有自动发出去。
// 预置（不登录网页 AI）：隔离数据目录里写 web-sessions.json（两位成员网页：DeepSeek、Kimi，未加载、休眠态）
//   和 web-roundtables.json（一场圆桌、一轮「同题提问」、两位成员均已答完）。其余全部走真界面、真 IPC、真主进程。
// CodeAgent：默认用替身（serve 走脚本会话假 serve 并记下每条发进来的正文，其他命令走号池替身；HOME、CodeAgent 配置目录都隔离）；
//   HUB_E2E_REAL_CODEAGENT=1 时用本机真实 CodeAgent（真实用户 HOME 与 ~/.cac 登录态，只隔离 Hub 数据目录与工作目录）。
// 运行方式（终端 / 卡片）按产品默认，不强改；实际是哪种写进结果。
// 用法：node tests/e2e-20261216-roundtable-handoff-codeagent-cdp.js
//   截图与结果 JSON 写到 HUB_E2E_ARTIFACT_DIR（默认 <仓库>/artifacts/20261216-roundtable-handoff）；退出码 0 = 通过，1 = 不通过。
//   HUB_E2E_DETECTOR_SELFTEST=1（只在替身模式）：最后真点一次发送，确认「没发出」的判据能看到真实发送。
//   工作树要有 node_modules（git worktree 用目录联接指向主仓库的 node_modules）：Electron 主进程不认 NODE_PATH。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
// 命令行写法（绿区远程命令不便设环境变量）：--real-codeagent 等同 HUB_E2E_REAL_CODEAGENT=1；--out <目录> 等同 HUB_E2E_ARTIFACT_DIR。
{ const argv = process.argv.slice(2); if (argv.includes('--real-codeagent')) process.env.HUB_E2E_REAL_CODEAGENT = '1';
  const at = argv.indexOf('--out'); if (at >= 0 && argv[at + 1]) process.env.HUB_E2E_ARTIFACT_DIR = argv[at + 1]; }
const REAL = process.env.HUB_E2E_REAL_CODEAGENT === '1';
const STAMP = '20261216-rt-handoff-';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const j = JSON.stringify;
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

// ── 预置的圆桌内容：一段像样的无线技术问答 ──
const QUESTION = '如何评估 MU-MIMO 调度的增益？想在系统级仿真里给出可信的对比结论，基线、指标和场景分别该怎么选？';
const ANSWER_DEEPSEEK = [
  '评估 MU-MIMO 调度增益，关键是「同口径对比」：除了调度算法，其他条件全部对齐。',
  '',
  '**1. 基线怎么选**',
  '- 主基线：同一套信道、同一套 PF（比例公平）权重下的 SU-MIMO 调度，每 TTI 只调一个用户、按秩自适应选层数。',
  '- 辅基线：MU-MIMO 但配对只看信道相关性阈值（不做容量估计），用来拆出「配对算法」本身的贡献。',
  '- 两组基线和被测算法逐 TTI 对齐随机种子，否则业务到达和信道衰落的差异会淹没 3%～5% 量级的增益。',
  '',
  '**2. 指标**',
  '- 小区平均吞吐（Mbps）和 5% 边缘用户吞吐要一起看，只报平均吞吐容易掩盖边缘用户被饿死。',
  '- 平均配对层数、配对成功率，用来解释增益从哪来。',
  '- PRB 利用率与 PDCCH 开销：配对多了，控制信道可能先成为瓶颈。',
  '',
  '**3. 场景**',
  '- 至少覆盖低负载（每小区 5 用户）和高负载（每小区 30 用户以上），MU 增益主要出现在高负载、用户空间可分的场景。',
  '- 信道建议用 3GPP 38.901 UMa，并分别跑 64T64R 与 32T32R，看天线规模对增益的影响。',
].join('\n');
const ANSWER_KIMI = [
  '补充几个容易被忽略、但会让结论不可信的点：',
  '',
  '1. **CSI 时延与老化**：理想 CSI 下的 MU 增益往往比真实高一倍以上。建议同时跑「SRS 周期 5 ms / 20 ms」两档，报告增益随 CSI 老化的衰减曲线。',
  '2. **层间干扰的建模**：预编码如果用 ZF 或 RZF，要确认链路级抽象（EESM / MIESM）里计入了残余层间干扰，否则 SINR 被高估、MCS 选得过高、BLER 失控。',
  '3. **统计显著性**：每个配置至少跑 10 个随机种子，给出均值和 95% 置信区间；增益小于置信区间宽度时不要下结论。',
  '4. **公平性约束**：对比时固定 PF 的遗忘因子，或者干脆报告 Jain 公平性指数，避免「增益」来自牺牲了公平性。',
  '',
  '一句话结论：先用 SU-MIMO 同口径基线对齐，再在高负载、真实 CSI 时延下看平均吞吐和 5% 边缘吞吐两项同时提升，才能说 MU-MIMO 调度有增益。',
].join('\n');
// 输入框里要核对出现的片段（各成员各取两处，问题取全文）。
const EXPECT_SNIPPETS = ['如何评估 MU-MIMO 调度的增益', '## DeepSeek', '## Kimi', '逐 TTI 对齐随机种子', '3GPP 38.901 UMa', 'CSI 时延与老化', 'Jain 公平性指数'];
const SPY_MARKERS = ['逐 TTI 对齐随机种子', 'Jain 公平性指数'];

function writeFixture(data, fixtureUrl) {
  const now = Date.now();
  const tableId = 'wrt-e2e1216mimo', ds = 'web-e2e1216ds01', km = 'web-e2e1216km01';
  const asked = now - 25 * 60000, doneAt = now - 21 * 60000;
  const item = (id, site, url) => ({ id, site, identity: 'main', roundtableId: tableId, title: '', customTitle: '', url,
    createdAt: asked - 60000, lastActiveAt: doneAt, lastCompletedAt: doneAt, unread: false, engine: 'embed' });
  fs.writeFileSync(path.join(data, 'web-sessions.json'), j({ version: 1, settings: { dockEnabled: false },
    items: [item(ds, 'deepseek', fixtureUrl.replace('{site}', 'deepseek')), item(km, 'kimi', fixtureUrl.replace('{site}', 'kimi'))] }, null, 2));
  const job = (member, text, url) => ({ id: 'job-' + member, requestId: 'req-' + member, member, prompt: QUESTION,
    status: 'done', phase: 'attempted', text, error: '', baseline: null, anchor: null, url, mode: '', updatedAt: doneAt });
  const round = { id: 'r-e2e1216a', kind: 'ask', prompt: QUESTION, fresh: false, createdAt: asked,
    jobs: [job(ds, ANSWER_DEEPSEEK, 'https://chat.deepseek.com/'), job(km, ANSWER_KIMI, 'https://www.kimi.com/')] };
  fs.writeFileSync(path.join(data, 'web-roundtables.json'), j({ version: 1, tables: [{ id: tableId, title: '如何评估 MU-MIMO 调度的增益',
    members: [ds, km], ownedMembers: [ds, km], captain: ds, createdAt: asked - 60000, updatedAt: doneAt, rounds: [round] }] }, null, 2));
  return { tableId, roundId: round.id, members: [ds, km] };
}

// 替身 CodeAgent（同 tests/e2e-codeagent-lean2-launch-cdp.js）：serve 走脚本会话假 serve，并把每条送进发消息接口的正文记到 promptLog；
// 其余命令（--version、--help、终端会话）走号池替身；终端会话里回车会写原生记录（answerFile 非空即开），用来核对没发出去。
function writeStandIn(root, promptLog) {
  const dir = path.join(root, 'standin');
  fs.mkdirSync(dir, { recursive: true });
  const providers = path.join(dir, 'providers.json');
  fs.writeFileSync(providers, j({ providers: [{ id: 'w3', status: 'available',
    models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 202752 } } }] }));
  const js = path.join(dir, 'codeagent-standin-rt-handoff.js');
  fs.writeFileSync(js, `'use strict';
process.env.SERVE_FAKE_PROMPT_LOG = ${j(promptLog)};
process.env.CODEAGENT_POOL_FAKE_ANSWER_MODEL_FILE = ${j(path.join(dir, 'answer-model.txt'))};
if (process.argv[2] === 'serve') {
  process.env.SERVE_FAKE_SESSION = '1';
  process.env.SERVE_FAKE_PROVIDERS = ${j(providers)};
  require(${j(path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js'))});
} else {
  require(${j(path.join(__dirname, 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js'))});
}
`);
  const cmd = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  return cmd;
}

// 替身终端会话的原生记录里，除了启动时那条占位「fake」，有没有别的用户消息（有 = 发出去了）。
function ptyUserMessages(configDir) {
  const found = [];
  const walk = dir => { let names = []; try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of names) { const p = path.join(dir, d.name); if (d.isDirectory()) walk(p); else if (d.name.endsWith('.jsonl')) {
      for (const line of fs.readFileSync(p, 'utf8').split('\n')) { try { const m = JSON.parse(line); if (m.type === 'user' && m.message?.content !== 'fake') found.push(String(m.message?.content).slice(0, 80)); } catch { /* 空行 */ } } } } };
  walk(path.join(configDir, 'projects'));
  return found;
}

async function main() {
  const started = Date.now();
  // Electron 主进程不认 NODE_PATH：工作树里没有 node_modules（或指向主仓库 node_modules 的目录联接）时 Hub 起不来，先说清楚。
  if (!fs.existsSync(path.join(REPO, 'node_modules', 'node-pty'))) {
    console.error('缺少 ' + path.join(REPO, 'node_modules') + '：Electron 主进程不认 NODE_PATH。git worktree 里先建目录联接指向主仓库的 node_modules，例如\n'
      + '  powershell -NoProfile -Command "New-Item -ItemType Junction -Path <工作树>\\node_modules -Target <主仓库>\\node_modules"');
    process.exitCode = 1; return;
  }
  const tmpBase = process.env.HUB_E2E_ROOT || os.tmpdir(); fs.mkdirSync(tmpBase, { recursive: true });
  const root = fs.mkdtempSync(path.join(tmpBase, 'rt-handoff-'));
  const out = path.resolve(REPO, process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/20261216-roundtable-handoff');
  const home = path.join(root, 'home'), data = path.join(root, 'data'), work = path.join(root, 'workspaces'), caDir = path.join(root, 'codeagent');
  for (const dir of [out, data, work, path.join(root, 'empty')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  fs.writeFileSync(path.join(data, 'optional-features.json'), j({ assistant: false, forum: false }));
  // 圆桌现在会加载原网页。给两家独立的离线站点，草稿仍来自这轮已经提取的记录。
  const server = require('node:http').createServer((req,res) => {
    const ds = req.headers.host?.startsWith('deepseek.');
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.end('<article>' + (ds ? ANSWER_DEEPSEEK : ANSWER_KIMI) + '</article>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  server.unref();
  const fixtureUrl = `http://{site}.localhost:${server.address().port}/`;
  const fixture = writeFixture(data, fixtureUrl);
  const promptLog = path.join(root, 'serve-prompts.jsonl');

  const env = {
    HUB_WEB_SESSIONS_FIXTURE_URL: fixtureUrl, HUB_WEB_DOCK_SITES: 'none',
    AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  if (!REAL) {
    for (const dir of [home, caDir, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
    const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
    Object.assign(env, {
      USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
      [pathKey]: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
      AI_HUB_CODEAGENT_COMMAND: writeStandIn(root, promptLog), AI_HUB_CODEAGENT_CONFIG_DIR: caDir,
      CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js'), CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
    });
  }

  const result = { ok: false, mode: REAL ? 'real-codeagent' : 'stand-in', checks: [], shots: [], timings: {}, root, out,
    preseeded: ['web-sessions.json：两位成员网页 DeepSeek / Kimi（未加载，休眠态）', 'web-roundtables.json：一场圆桌、1 轮同题提问、两位成员均已答完',
      'optional-features.json：关闭助理与论坛（与发版冒烟一致）', REAL ? 'CodeAgent：本机真实 CodeAgent 与登录态' : 'CodeAgent：替身（脚本会话假 serve + 号池替身），HOME 与配置目录隔离'],
    rendererErrors: [] };
  const check = (name, ok, detail) => { result.checks.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ' ' + j(detail).slice(0, 300)}`); if (!ok) throw new Error('检查不通过：' + name); };
  let hub, c, step = '启动';
  const shot = async name => { await sleep(300); const s = await c.send('Page.captureScreenshot', { format: 'png' }); const p = path.join(out, STAMP + name + '.png'); fs.writeFileSync(p, Buffer.from(s.data, 'base64')); result.shots.push(p); return p; };
  const until = async (expr, what, ms = 30000) => {
    let last; for (const end = Date.now() + ms; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(150); }
    throw Error(`等待超时（${ms / 1000} 秒）：${what}${last ? '（' + last + '）' : ''}`);
  };
  // 真实鼠标点在控件中心；被别的元素盖住就算点不到。
  const click = async (selector, what = selector) => {
    const at = await until(`(()=>{const e=[...document.querySelectorAll(${j(selector)})].find(x=>x.getBoundingClientRect().width>0);if(!e||e.disabled)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,h=document.elementFromPoint(x,y);return h&&(h===e||e.contains(h))?{x,y}:null})()`, '可点：' + what, 20000);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...at });
    return at;
  };
  const listSessions = `(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');return (Array.isArray(l)?l:l.sessions||[])})()`;

  try {
    const only = 'EXCLUDE 127.0.0.1 , EXCLUDE localhost , EXCLUDE *.localhost';
    const extraArgs = [`--host-rules=MAP * 127.0.0.1:9 , ${only}`, `--host-resolver-rules=MAP * ~NOTFOUND , ${only}`];
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'background', label: 'rt-handoff-codeagent', extraEnv: env, extraArgs });
    c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/.test(t.url), { waitMainMs: 60000 });
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') result.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* 非 JSON */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`document.readyState==='complete' && !!window.WorkspaceController?.openNewSessionModal && !!document.querySelector('[data-session-days="web"]')`, '界面就绪', 90000);
    result.timings.readyMs = Date.now() - started;
    // 监视：会话建出事件；参数里带回答原文的 IPC 调用（判断材料有没有被自动发出去）。
    await c.eval(`(()=>{const ipc=require('electron').ipcRenderer;const W=window.__rtE2E={created:[],carry:[]};
      ipc.on('session-created',(_e,d)=>W.created.push({id:d&&(d.id||d.session?.id)||'',at:Date.now()}));
      const markers=${j(SPY_MARKERS)};const hit=a=>{try{const s=JSON.stringify(a);return markers.some(m=>s.includes(m));}catch{return false;}};
      for(const fn of ['invoke','send','sendSync']){const orig=ipc[fn].bind(ipc);ipc[fn]=(ch,...a)=>{if(hit(a))W.carry.push({fn,ch,at:Date.now()});return orig(ch,...a);};}
      return 1})()`);

    step = '1 侧栏「网页」打开圆桌';
    // 侧栏的网页分组默认收起：当前版式下入口是底部「网页与圆桌 · N」（.sidebar-web-head）；老版式是会话范围里的「网页」。
    const rtRow = `[data-wrt-open="${fixture.tableId}"]`;
    const visible = sel => `(()=>{const e=document.querySelector(${j(sel)});return !!e&&e.getBoundingClientRect().width>0&&!e.closest('[hidden]')})()`;
    if (await c.eval(visible('#btn-coding-web'))) await click('#btn-coding-web', 'AI 网页');
    else if (!(await c.eval(visible(rtRow)))) {
      const entry = await until(`['.sidebar-web-head','[data-session-days="web"]'].find(s=>${visible('__S__').replace(j('__S__'), 's')})||''`, '侧栏网页入口', 20000);
      result.sidebarEntry = entry;
      await click(entry, '侧栏网页入口 ' + entry);
    }
    await until(visible(rtRow), '侧栏出现预置的圆桌', 20000);
    await click(`[data-wrt-open="${fixture.tableId}"]`, '侧栏里的圆桌');
    const btn = '[data-wrt="handoff-codeagent"]';
    const pages = slot => `require('electron').ipcRenderer.invoke('web-sessions:list').then(x=>x.cells.filter(c=>c.slot==='${slot}'&&c.shown).length===2)`;
    await until(pages('primary'), '两家离线网页进入主区');
    // WebContents 可见时首次导航可能还在 about:blank。先等页面真的到站，再展开会让网页暂时隐藏的菜单。
    const bothLocal = urls => ['deepseek', 'kimi'].every(k => urls.some(u => u.startsWith(fixtureUrl.replace('{site}', k))));
    let webTargets;
    for (const end = Date.now() + 45000; ; await sleep(250)) {
      webTargets = await hubTargets(hub);
      if (bothLocal(webTargets) || webTargets.some(u => /deepseek\.com|kimi\.com/.test(u)) || Date.now() >= end) break;
    }
    check('打开圆桌只加载两家本机网页', bothLocal(webTargets) && !webTargets.some(u => /deepseek\.com|kimi\.com/.test(u)), webTargets);
    await click('[data-wrt="toggle-menu"]', '圆桌右上角更多');
    await until(`(()=>{const b=document.querySelector(${j(btn)});return !!b&&b.getBoundingClientRect().width>0})()`, '本轮「交给 CodeAgent」按钮', 20000);
    const page = await c.eval(`(()=>{const q=document.querySelector('.wrt-question');const b=document.querySelector(${j(btn)});
      return {question:q?q.textContent.trim():'',button:b.textContent.trim(),meta:(document.querySelector('.wrt-bar .wrt-menu')||{}).textContent||''}})()`);
    check('圆桌页显示本轮问题与「交给 CodeAgent」按钮', page.question.includes('如何评估 MU-MIMO 调度的增益') && page.button === '交给 CodeAgent' && /复制整轮/.test(page.meta), page);
    await shot('1-roundtable');

    step = '2 点「交给 CodeAgent」';
    const sessionsBefore = (await c.eval(listSessions)).map(s => s.id);
    const t0 = Date.now();
    await click(btn, '「交给 CodeAgent」');
    await until(`(()=>{const m=document.getElementById('new-session-menu');const s=document.getElementById('new-session-submit');return !!m&&m.style.display!=='none'&&!!s&&s.getBoundingClientRect().width>0})()`, '新建会话窗口出现', 15000);
    result.timings.modalMs = Date.now() - t0;
    const pre = await until(`(()=>{const o=document.querySelector('.new-session-option[data-kind="codeagent"]');return o&&o.getAttribute('aria-pressed')==='true'?{codeagent:true,runMode:(document.getElementById('new-session-run-mode')||{}).value||''}:null})()`, '预选 CodeAgent', 15000);
    check('点「交给 CodeAgent」打开新建会话窗口，预选 CodeAgent', pre.codeagent, { ...pre, ms: result.timings.modalMs });
    check('打开窗口时没有自动建会话', (await c.eval(listSessions)).length === sessionsBefore.length);
    await sleep(800); // 等窗口里的模型、目录、安装检测画完再截图
    await shot('2-new-session-codeagent');

    step = '3 点「创建会话」';
    const t1 = Date.now();
    await click('#new-session-submit', '「创建会话」');
    const sid = await until(`(async()=>{const l=${listSessions};const s=(await l).find(x=>!${j(sessionsBefore)}.includes(x.id));return s?s.id:null})()`, '会话建出', REAL ? 120000 : 60000);
    result.timings.createMs = Date.now() - t1;
    const info = await c.eval(`(async()=>{const s=(await ${listSessions}).find(x=>x.id===${j(sid)});return s?{kind:s.kind,runMode:s.codeagentRunMode||'',backend:s.runtimeBackend||'',status:s.status||'',title:s.title||''}:null})()`);
    result.session = { id: sid, ...info };
    check('建出的是 CodeAgent 会话', info && info.kind === 'codeagent', info);
    const created = await until(`window.__rtE2E.created.some(x=>x.id===${j(sid)})`, '收到 session-created', 10000).catch(() => false);
    result.sessionCreatedEvent = !!created;
    await until(`(()=>{const m=document.getElementById('new-session-menu');return !m||m.style.display==='none'})()`, '新建会话窗口关闭', 15000);
    // 鼠标还停在原「创建会话」按钮的位置，窗口关掉后正好悬在输入栏「只看回答」上、弹出说明遮住截图：挪到会话页空白处（用户点完也会移开鼠标）。
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 900, y: 620 });
    // 新会话出现在侧栏：「网页」范围只列网页，切回「全部」再看（用户也是这样找新会话的）。
    if (!(await c.eval(`!!document.querySelector('.session-item[data-session-id=${j(sid)}]')`))) await click('[data-session-days="all"]', '侧栏「全部」');
    await until(`!!document.querySelector('.session-item[data-session-id=${j(sid)}]')`, '侧栏出现新会话', 15000);
    result.checks.push({ name: '侧栏出现新会话', ok: true });

    step = '4 核对材料进了输入框、没有发出';
    const boxExpr = `(()=>{const bar=[...document.querySelectorAll('.floating-input-bar')].find(b=>b.dataset.sessionId===${j(sid)}&&b.isConnected);const box=bar&&bar.querySelector('.floating-input-box');
      return box && !box.closest('[inert]') && box.offsetWidth && getComputedStyle(box).visibility==='visible' ? box.innerText : ''})()`;
    const draft = await until(`(()=>{const t=${boxExpr};return t.includes('如何评估 MU-MIMO 调度的增益')?t:''})()`, '新会话输入框里出现本轮材料', REAL ? 90000 : 45000);
    result.timings.draftMs = Date.now() - t1;
    const missing = EXPECT_SNIPPETS.filter(s => !draft.replace(/\s+/g, ' ').includes(s.replace(/\s+/g, ' ')));
    check('新会话输入框里有本轮问题与两位成员的完整回答', !missing.length, { chars: draft.length, missing, head: draft.slice(0, 60) });
    await c.eval(`(()=>{const bar=[...document.querySelectorAll('.floating-input-bar')].find(b=>b.dataset.sessionId===${j(sid)});bar&&bar.scrollIntoView({block:'nearest'});return 1})()`);
    await shot('3-session-draft');
    // 记录输入框尺寸（诊断用，不判定）：材料较长时输入框有没有跟着长高、能不能滚动看全。
    result.draftBox = await c.eval(`(()=>{const bar=[...document.querySelectorAll('.floating-input-bar')].find(b=>b.dataset.sessionId===${j(sid)});const b=bar&&bar.querySelector('.floating-input-box');if(!b)return null;const s=getComputedStyle(b);return {clientHeight:b.clientHeight,scrollHeight:b.scrollHeight,maxHeight:s.maxHeight,overflowY:s.overflowY,lineHeight:s.lineHeight}})()`);
    // 等一会儿再看：材料仍在输入框、没有任何「发送」调用带着材料出去、会话没收到这条消息。
    await sleep(REAL ? 10000 : 6000);
    const after = await c.eval(boxExpr);
    const carry = await c.eval('window.__rtE2E.carry');
    const sendLike = carry.filter(x => /send|prompt|input|write|pty|submit|message|chat/i.test(x.ch));
    const notSent = { stillInBox: after.includes('如何评估 MU-MIMO 调度的增益'), ipcCarryingMaterial: carry, sendLike };
    if (!REAL) {
      let prompts = []; try { prompts = fs.readFileSync(promptLog, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return { raw: l }; } }); } catch { /* 没有文件 = 没发过 */ }
      notSent.servePrompts = prompts.length;
      notSent.ptyUserMessages = ptyUserMessages(caDir);
    }
    const status = await c.eval(`(async()=>{const s=(await ${listSessions}).find(x=>x.id===${j(sid)});return s?s.status||'':''})()`);
    notSent.sessionStatus = status;
    check('材料没有自动发送（仍在输入框、没有带材料的发送调用' + (REAL ? '' : '、CodeAgent 替身没收到消息') + '）',
      notSent.stillInBox && !sendLike.length && (REAL || (notSent.servePrompts === 0 && !notSent.ptyUserMessages.length)), notSent);
    await shot('4-not-sent');

    // 右分屏（2026-12-21 圆桌重做）：左边是刚建的会话，侧栏点圆桌 → 右屏挂载；窄宽下不横向溢出，全屏能进能退。
    step = '4b 右分屏里的圆桌';
    if (!process.argv.includes('--native-fullscreen')) await c.eval(`(()=>{const ipc=require('electron').ipcRenderer,prev=ipc.invoke;ipc.invoke=(ch,...a)=>ch==='preview:set-immersive'?Promise.resolve({ok:true}):prev(ch,...a);return true})()`);
    if (await c.eval(visible('#btn-coding-web'))) {
      await click('#btn-coding-web', 'AI 网页');
      await click(rtRow, '回到圆桌');
      await click('#coding-web-sidebar [data-cw="split"]', '与会话并排');
    } else {
      await click('#btn-toolbar-style', '顶栏样式');
      await click('#toolbar-style-panel [data-pick="two"]', '样式里的双屏');
      await until(`document.querySelector('#session-layout-buttons [data-session-layout="two"]')?.getAttribute('aria-pressed')==='true'`, '左右二分屏');
      if (await c.eval(visible('#toolbar-style-panel'))) await click('#btn-toolbar-style', '收起样式');
      if (!(await c.eval(visible(rtRow)))) await click('.sidebar-web-head', '侧栏网页入口');
      await click(rtRow, '侧栏里的圆桌（分屏）');
    }
    const pane = '.wrt-surface.is-split-pane';
    await until(pages('secondary'), '原网页已跟随圆桌到右分屏');
    await until(`document.querySelector('${pane} .wrt-question')?.getBoundingClientRect().width>0`, '圆桌挂到右屏');
    const split = await c.eval(`(()=>{const p=document.querySelector('${pane}'),r=p.getBoundingClientRect(),b=s=>p.querySelector(s).getBoundingClientRect();
      const over=['.wrt-bar','.wrt-reading-scroll','.wrt-actions','.wrt-composer'].filter(s=>{const e=p.querySelector(s);return e.scrollWidth>e.clientWidth+1||b(s).right>r.right+1});
      return {width:Math.round(r.width),over,oneRow:Math.abs(b('[data-wrt="submit-round"]').top-b('.wrt-actions .wrt-mode-btn').top)<12,composer:Math.round(b('.wrt-composer').height),height:Math.round(r.height),bottom:b('.wrt-composer').bottom<=r.bottom+1,main:document.querySelector('#web-roundtable-panel').hidden}})()`);
    check('右分屏窄宽：没有横向溢出，输入框完整露出', split.width < 760 && split.oneRow && !split.over.length && split.bottom && split.composer / split.height < 0.3 && split.main, split);
    await shot('4b-split');
    await click(`${pane} [data-wrt="fullscreen"]`, '分屏圆桌全屏');
    await until(`document.querySelector('${pane}').classList.contains('wrt-fullscreen')`, '分屏圆桌进入全屏');
    const splitFull = await c.eval(`(()=>{const r=document.querySelector('${pane}').getBoundingClientRect(),hit=(x,y)=>!!document.elementFromPoint(x,y)?.closest('${pane}');return {w:r.width,h:r.height,iw:innerWidth,ih:innerHeight,corners:[hit(20,20),hit(20,innerHeight-20),hit(innerWidth-20,innerHeight-20)]}})()`);
    check('分屏里的圆桌全屏后铺满整个窗口', splitFull.w === splitFull.iw && splitFull.h === splitFull.ih && splitFull.corners.every(Boolean), splitFull);
    await shot('4c-split-fullscreen');
    await click(`${pane} [data-wrt="fullscreen"]`, '退出全屏');
    await until(`!document.querySelector('.wrt-fullscreen')`, '退出全屏');
    check('退出后回到右屏原位', Math.abs(await c.eval(`document.querySelector('${pane}').getBoundingClientRect().width`) - split.width) < 3);
    // 自检（只在替身模式、HUB_E2E_DETECTOR_SELFTEST=1 时）：用户真点发送后，上面的「没发出」判据必须能看到这次发送，证明判据不是摆设。
    if (!REAL && process.env.HUB_E2E_DETECTOR_SELFTEST === '1') {
      step = '5 自检：真点发送后判据能看到';
      await click(`.floating-input-bar[data-session-id="${sid}"] .floating-input-send`, '输入栏发送按钮');
      const seen = await until(`(()=>{const c=window.__rtE2E.carry.filter(x=>!/native-draft/.test(x.ch));return c.length?c:null})()`, '发送调用带着材料出去', 30000).catch(() => []);
      let served = 0; const end = Date.now() + 30000;
      while (Date.now() < end && !(served = (() => { try { return fs.readFileSync(promptLog, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } })())) await sleep(300);
      check('自检：真点发送后能看到发送（IPC 监视 + 替身收到消息）', seen.length > 0 && served > 0, { ipc: seen, servePrompts: served });
      await shot('5-selftest-sent');
    }
    result.runtime = info.runMode || info.backend || '';
    result.rendererErrorsCount = result.rendererErrors.length;
    result.ok = true;
  } catch (error) {
    result.failedStep = step;
    result.error = error.stack || String(error);
    if (error.logTail) result.hubLogTail = error.logTail;
    console.error(`FAIL ${step}: ${error.message}`);
    if (error.logTail) console.error(error.logTail);
    if (c) { try { result.dom = (await c.eval('document.body.innerText')).slice(0, 1500); } catch { /* 页面不可用 */ } try { await shot('failure'); } catch { /* 截不到 */ } }
  } finally {
    try { await c?.close(); } catch { /* 已关 */ }
    server.close();
    if (hub) { try { result.teardown = await gracefulQuit(hub); } catch (e) { result.teardownError = e.message; if (result.ok) { result.ok = false; result.failedStep = '退出时 Hub 没收干净'; } } }
    result.elapsedMs = Date.now() - started;
    const file = path.join(out, STAMP + 'result.json');
    try { fs.writeFileSync(file, JSON.stringify(result, null, 2)); } catch { /* 目录不可写 */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
    console.log(JSON.stringify({ ok: result.ok, mode: result.mode, runtime: result.runtime || null, failedStep: result.failedStep || null, checks: result.checks.length, elapsedMs: result.elapsedMs, result: file }));
  }
  if (!result.ok) process.exitCode = 1;
}

// 列出 Hub 当前的 CDP 页面地址（核对没有去加载真实网站）。
async function hubTargets(hub) {
  try { const { listCdpTargets } = require('./helpers/hub-launcher'); const list = await listCdpTargets(hub); return (list || []).map(t => t.url || ''); }
  catch (e) { return ['<读不到: ' + e.message + '>']; }
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
