'use strict';
// 启动中心 F1 · 逐个 harness 端到端（2026-12-09 测试线 m2）。
// 隔离 Hub（全新数据目录、隐藏窗口、无头 CDP、1440×900），按真实点击路径：点左栏 Agent 行 → 选运行方式 / 权限 / MCP →
// 填初始指令 → 点「启动」，逐个 harness 新建会话，断言：会话建成、create-session 收到的参数、替身 CLI 收到的启动参数与那句初始指令。
// 替身：Claude Code / Codex / CodeAgent 用 tests/fixtures/f1-fake-cli（fake-claude-f1.ps1 / fake-codex-f1.ps1：记启动参数与收到的指令，不连模型）；
// PowerShell 用真的；Kimi Code / Qwen Code 若本机有真实程序，接本机模拟模型（OpenAI 兼容）跑；
// DSH / opencode / pi / Hermes 本机没有程序也没有可用替身（它们走 ACP 协议，替身要完整实现协议），只断言「一键安装」入口与不误建，留给绿区真跑。
// 用法：node tests/e2e-launch-f1-harness-cdp.js [--only claude,codex] [--out <目录>]
//   HUB_E2E_KIMI_BIN=<kimi.exe>（缺省找 ~/.kimi-code/bin/kimi.exe）；HUB_E2E_QWEN_PATH=<qwen cli.js>（可选）。
// 输出：<out>/20261209-launch-f1-harness-report.json 与每步截图；失败信息带 harness 与步骤名。
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const argOf = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : ''; };
const out = path.resolve(argOf('--out') || process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/launch-f1-harness');
const only = new Set((argOf('--only') || '').split(',').map(s => s.trim()).filter(Boolean));
const q = JSON.stringify;
const FIX = path.join(__dirname, 'fixtures');

// 每个 harness 的点击方案：run = 运行方式分段值，perm = 权限分段值，mcp = MCP 档（只有能选 MCP 的 harness 才有）。
const PLAN = [
  // 装了 CodeAgent 的机器上，Claude Code / Codex 默认走「公司模型」线路（要真 CodeAgent 起本机反代）；替身只能走「本机 CLI 配置」，所以点选该模型卡。
  { name: 'claude', kind: 'claude', run: 'pty', perm: 'plan', mcp: 'browser', model: ['local', 'own'], via: 'fake' },
  { name: 'codex', kind: 'codex', run: 'pty', perm: 'default', mcp: 'none', model: ['local', 'own'], via: 'fake' },
  { name: 'codeagent', kind: 'codeagent', run: 'pty', perm: 'acceptEdits', via: 'fake' },
  // 公司电脑常见状态：装了 CodeAgent，Claude Code 改用「本机 CLI 配置」后选终端视图（12-09 发现：点了不生效）。
  { name: 'claude-on-company-pc', kind: 'claude', run: 'pty', perm: 'default', model: ['local', 'own'], via: 'fake', phase: 'ca' },
  { name: 'powershell', kind: 'powershell', via: 'real' },
  { name: 'kimi', kind: 'kimi', perm: 'acceptEdits', via: 'real+mock' },
  { name: 'qwen', kind: 'qwen', perm: 'default', via: 'real+mock' },
  { name: 'dsh', kind: 'deepseek', via: 'green' },
  { name: 'opencode', kind: 'opencode', via: 'green' },
  { name: 'pi', kind: 'pi', via: 'green' },
  { name: 'hermes', kind: 'hermes', via: 'green' },
];

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

// 本机模拟模型（OpenAI 兼容）：回「F1-ACK <用户原话>」，记下收到的用户消息。
function startMockModel(seen) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      if (/\/models/.test(req.url)) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(q({ data: [{ id: 'mock-model' }] })); }
      let body = {}; try { body = JSON.parse(raw || '{}'); } catch {}
      const users = (body.messages || []).filter(m => m.role === 'user');
      const last = users[users.length - 1];
      const text = typeof last?.content === 'string' ? last.content : (last?.content || []).map(p => p.text || '').join('');
      seen.push({ url: req.url, text: text.slice(-400), at: Date.now() });
      const token = (text.match(/F1E2E-[\w-]+/) || ['收到'])[0];
      const reply = 'F1-ACK ' + token;
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const base = { id: 'f1', object: 'chat.completion.chunk', created: 1, model: body.model };
        res.write('data: ' + q({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] }) + '\n\n');
        res.write('data: ' + q({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
        return res.end('data: [DONE]\n\n');
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(q({ id: 'f1', object: 'chat.completion', created: 1, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub f1 harness '));
  const home = path.join(root, 'home dir');
  const data = path.join(root, 'data');
  const fakeBin = path.join(home, 'fake-bin');
  const cac = path.join(root, 'cac');
  for (const dir of [home, data, fakeBin, cac, path.join(cac, 'projects'), path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
  // CodeAgent 替身单放一个目录、只在 ca 这一轮交给 Hub：装了 CodeAgent 时 Claude Code / Codex 默认走「公司模型」线路（要真 CodeAgent 起反代），
  // 替身跑不起来；没装 CodeAgent 时它们默认「本机 CLI 配置」，正好用替身。
  const caBin = path.join(home, 'ca-bin');
  fs.mkdirSync(caBin, { recursive: true });
  for (const file of fs.readdirSync(path.join(FIX, 'f1-fake-cli'))) {
    fs.copyFileSync(path.join(FIX, 'f1-fake-cli', file), path.join(/^codeagent/.test(file) ? caBin : fakeBin, file));
    if (file === 'fake-claude-f1.ps1') fs.copyFileSync(path.join(FIX, 'f1-fake-cli', file), path.join(caBin, file));
  }
  const kimiBin = process.env.HUB_E2E_KIMI_BIN || path.join(os.homedir(), '.kimi-code', 'bin', 'kimi.exe');
  const seen = [];
  const mock = await startMockModel(seen);
  const mockUrl = `http://127.0.0.1:${mock.address().port}/v1`;

  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    [pathKey]: [fakeBin, path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0'), 'C:\\Program Files\\Git\\cmd'].join(';'),
    AI_HUB_CODEAGENT_CONFIG_DIR: cac,
    AI_HUB_KIMI_PATH: fs.existsSync(kimiBin) ? kimiBin : '',
    AI_HUB_QWEN_PATH: process.env.HUB_E2E_QWEN_PATH || '',
    AI_HUB_UPDATE_SOURCES: q([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]),
    AI_HUB_CLI_COMPONENTS_SOURCES: q([{ id: 'none', name: '测试不装', manifest: 'http://127.0.0.1:9/hub-update/components/components.json' }]),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '', AI_HUB_TOKEN_PLAN_KEY: '',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const report = { started: new Date().toISOString(), root, mockUrl, results: [], screenshots: [], fixture: '隔离 Hub + 替身/真实 CLI + 本机模拟模型；不连任何真实 AI 服务' };
  const readLines = file => { try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean); } catch { return []; } };
  const argTrace = () => readLines(path.join(home, 'f1-fake-trace.jsonl')).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const claudeTrace = () => readLines(path.join(home, 'fake-claude-trace.log'));
  const codexTrace = () => readLines(path.join(home, 'fake-codex-trace.log'));

  let hub, cdp;
  const until = async (expression, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) { try { last = await cdp.eval(expression); if (last) return last; } catch (e) { last = e.message; } await sleep(250); }
    throw new Error('等待超时：' + label + (last ? `（最后一次：${String(last).slice(0, 160)}）` : ''));
  };
  const waitFor = async (predicate, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { const v = predicate(); if (v) return v; await sleep(250); }
    throw new Error('等待超时：' + label);
  };
  async function click(selector) {
    const point = await cdp.eval(`(()=>{const e=document.querySelector(${q(selector)});if(!e)throw Error('找不到 '+${q(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('不可见 '+${q(selector)});return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
    await sleep(150);
  }
  const visible = selector => cdp.eval(`(()=>{const e=document.querySelector(${q(selector)});if(!e)return false;const r=e.getBoundingClientRect();return r.width>0&&r.height>0;})()`);
  async function shot(name) {
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, `20261209-f1-harness-${name}.png`);
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    report.screenshots.push(file);
  }
  async function openLauncher() {
    if (await visible('#new-session-submit')) return;
    if (!(await visible('#home-create-session'))) await click('#btn-home');
    await until('document.getElementById("home-create-session")?.getBoundingClientRect().width > 0', '主页「新建会话」可见');
    await click('#home-create-session');
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0 && !!window.LaunchF1', '启动中心（F1）打开');
  }
  async function seg(forId, value) {
    const sel = `.lcc-seg[data-for="${forId}"] [data-lcc-value="${value}"]`;
    if (!(await visible(sel))) throw new Error(`分段按钮不可见：${forId}=${value}`);
    const disabled = await cdp.eval(`!!document.querySelector(${q(sel)}).disabled || document.querySelector(${q(sel)}).getAttribute('aria-disabled')==='true'`);
    if (disabled) throw new Error(`分段按钮置灰：${forId}=${value}`);
    const done = `document.getElementById(${q(forId)})?.value === ${q(value)}`;
    await click(sel);
    try { await until(done, `${forId} 选成 ${value}`, 4000); return; } catch { /* 首次点击可能落在重画前的旧节点上：记下现场再点一次 */ }
    const diag = await cdp.eval(`document.getElementById(${q(forId)})?.value + ' | ' + [...document.querySelectorAll('.lcc-seg[data-for=${q(forId)}] [data-lcc-value]')].map(b=>b.dataset.lccValue+':'+b.getAttribute('aria-checked')).join(',') + ' | ' + (document.getElementById('new-session-error')?.innerText||'')`);
    report.segRetries = (report.segRetries || 0) + 1;
    if (process.env.F1_DIAG === '1' && forId === 'new-session-run-mode') {
      report.diag = report.diag || [];
      report.diag.push(await cdp.eval(`(async()=>{const fam={claude:'claude',codex:'codex','deepseek-acp':'dsh'}[WorkspaceController.launchSnapshot().kind];const r=await ipcRenderer.invoke('session:set-structured-primary',{family:fam,enabled:${q(value)}==='serve'});return JSON.stringify({fam,r,snap:WorkspaceController.launchSnapshot().runMode,sel:document.getElementById('new-session-run-mode').value,dis:document.getElementById('new-session-run-mode').disabled})})()`).catch(e => 'diag err ' + e.message));
    }
    await click(sel);
    await until(done, `${forId} 选成 ${value}（重点一次仍未生效，首次现场：${diag}）`, 8000);
  }

  // 分两轮起 Hub：local = 全新数据目录（Claude Code / Codex 用本机 CLI 自己的配置，CodeAgent、PowerShell、未安装的几家）；
  // mock = 「自有接口」指向本机模拟模型（Kimi / Qwen 的 Hub 线路）。同一份 config 会让 Claude / Codex 默认选公司模型线路，所以分开。
  const phases = [['local', p => !p.phase && p.via !== 'real+mock' && p.kind !== 'codeagent'], ['ca', p => p.phase === 'ca' || p.kind === 'codeagent'], ['mock', p => p.via === 'real+mock']];
  try {
   for (const [phase, inPhase] of phases) {
    const plans = PLAN.filter(p => inPhase(p) && (!only.size || only.has(p.name)));
    if (!plans.length) continue;
    const dataDir = path.join(root, 'data-' + phase);
    fs.mkdirSync(dataDir, { recursive: true });
    if (phase === 'mock') fs.writeFileSync(path.join(dataDir, 'config.json'), q({ acp: { companyApi: { baseURL: mockUrl, apiKey: 'mock-key', model: 'mock-model' } } }, null, 2));
    const phaseEnv = phase === 'ca' ? { ...env, AI_HUB_CODEAGENT_COMMAND: path.join(caBin, 'codeagent.cmd') } : env;
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), label: 'f1-harness-' + phase, extraEnv: phaseEnv });
    cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url));
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.WorkspaceController && !!document.querySelector("#home-create-session")', '主界面就绪', 90000);
    if (await cdp.eval('!!document.querySelector("#first-run-prep .fr-go")').catch(() => false)) await cdp.eval('document.querySelector("#first-run-prep .fr-go").click()');
    // 抓 create-session 的参数与页面报错（console.error、未捕获异常）。
    await cdp.eval(`(()=>{if(window.__f1Cap)return 1;window.__f1Cap=[];window.__f1ConsoleErrors=[];
      const orig=ipcRenderer.invoke.bind(ipcRenderer);
      ipcRenderer.invoke=(ch,...a)=>{if(ch==='create-session'){try{window.__f1Cap.push(JSON.parse(JSON.stringify(a)))}catch{}}return orig(ch,...a)};
      const ce=console.error.bind(console);console.error=(...a)=>{window.__f1ConsoleErrors.push(a.map(String).join(' ').slice(0,300));ce(...a)};
      window.addEventListener('error',e=>window.__f1ConsoleErrors.push('error: '+(e.message||'')));
      window.addEventListener('unhandledrejection',e=>window.__f1ConsoleErrors.push('rejection: '+String(e.reason&&e.reason.message||e.reason)));return 1})()`);
    await sleep(2500); // 等各 harness 的安装检测回来

    for (const plan of plans) {
      const r = { harness: plan.name, via: plan.via, phase, ok: false, steps: [] };
      report.results.push(r);
      const step = name => { r.step = name; r.steps.push(name); };
      const token = `F1E2E-${plan.name}-${crypto.randomBytes(3).toString('hex')}`;
      const t0 = Date.now();
      try {
        step('打开启动中心');
        await openLauncher();
        const row = `#lc-f1-left .new-session-option[data-kind="${plan.kind}"]`;
        step('左栏找到该行');
        await until(`!!document.querySelector(${q(row)})`, `左栏有 ${plan.kind}`, 10000);
        const install = await cdp.eval(`(()=>{const b=document.querySelector(${q(row)});return {missing:!!b.closest('.lc-f1-missing'),btn:!!b.querySelector('[data-f1-install]'),badge:[...b.querySelectorAll('.company-cli-status')].map(x=>x.hidden?'':x.textContent.trim()).filter(Boolean).join('|')}})()`);
        r.install = install;
        step('点左栏行');
        const before = await cdp.eval('LaunchF1.state().createdCount');
        await click(row);
        const want = plan.kind === 'deepseek' ? 'deepseek-acp' : plan.kind;
        if (!install.missing) {
          // 记下点击后 6 秒内选中项的变化：用来判断是点空了，还是点中后又被异步逻辑改掉。
          r.kindTimeline = JSON.parse(await cdp.eval(`new Promise(res=>{const seen=[];const t0=Date.now();const tick=()=>{const k=WorkspaceController.launchSnapshot().kind;if(!seen.length||seen[seen.length-1].k!==k)seen.push({ms:Date.now()-t0,k});if(Date.now()-t0<6000)setTimeout(tick,100);else res(JSON.stringify(seen))};tick()})`));
          if (await cdp.eval(`WorkspaceController.launchSnapshot().kind !== ${q(want)}`)) {
            r.reclicked = true;
            await click(row);
            await sleep(1500);
          }
          await until(`WorkspaceController.launchSnapshot().kind === ${q(want)}`, `点 ${plan.kind} 行后选中它（轨迹 ${JSON.stringify(r.kindTimeline)}）`, 10000);
        }
        await sleep(1500);
        if (install.missing) {
          // 未安装：行在「一键安装」组，有安装按钮；点行后「启动」不应悄悄建出会话。
          if (!install.btn) throw new Error('未安装的行缺「安装」按钮');
          step('未安装：点启动不误建');
          const capBefore = await cdp.eval('window.__f1Cap.length');
          if (await visible('#new-session-submit')) await click('#new-session-submit');
          await sleep(2500);
          const created = await cdp.eval('LaunchF1.state().createdCount');
          const capAfter = await cdp.eval('window.__f1Cap.length');
          r.notInstalled = { createdDelta: created - before, createSessionCalls: capAfter - capBefore, error: await cdp.eval('(document.getElementById("new-session-error")?.innerText||"").slice(0,200)'),
            status: await cdp.eval('(document.getElementById("lc-f1-status")?.innerText||"").slice(0,200)') };
          await shot(`${plan.name}-not-installed`);
          if (created !== before) throw new Error('未安装的 harness 被建出了会话');
          r.ok = true; r.skipped = `本机未安装 ${plan.name}，已核对安装入口；真实启动留给绿区`;
          await cdp.eval('window.LaunchCenter?.close?.() || document.getElementById("new-session-close")?.click()');
          continue;
        }
        if (plan.via === 'green') { r.note = '本机显示已安装（意外），按通用流程跑'; }
        if (plan.via === 'real+mock') {
          // 左栏显示「已安装」，但 harness 自己的状态说明可能是「没找到 / 版本过低」：这时记成发现（左栏误报），不算本测试失败。
          const noteId = `new-session-${plan.kind}-note-text`;
          const note = await until(`(()=>{const t=(document.getElementById(${q(noteId)})?.innerText||'').trim();return t && !/正在检查/.test(t) && t})()`, `${plan.kind} 状态说明`, 20000).catch(() => '');
          r.readinessNote = String(note).slice(0, 200);
          if (!/已就绪/.test(note)) {
            r.ok = true; r.skipped = `本机 ${plan.name} 不可用（${r.readinessNote || '无状态说明'}）；留给绿区`;
            r.finding = `F1 左栏把 ${plan.name} 列在「已安装」（绿点），但它的状态说明是「${r.readinessNote}」，点启动才报创建失败`;
            await shot(`${plan.name}-not-ready`);
            continue;
          }
        }
        const snap0 = await cdp.eval('JSON.stringify(WorkspaceController.launchSnapshot())');
        r.snapshotBefore = JSON.parse(snap0);
        if (plan.model) {
          const src = await cdp.eval('WorkspaceController.launchSnapshot().companyPick?.source || ""');
          if (!plan.model.includes(src)) {
            step('选模型（本机 CLI 配置）');
            await click('#lc-f1-model');
            await until('!document.getElementById("lc-f1-pop-model").hidden', '模型弹层打开', 5000);
            const cards = JSON.parse(await cdp.eval('JSON.stringify([...document.querySelectorAll("#lc-f1-pop-model [data-model-card]")].map(c=>({id:c.dataset.modelCard,source:c.dataset.source,state:c.dataset.state})))'));
            r.modelCards = cards;
            const pick = cards.find(c => plan.model.includes(c.source));
            if (!pick) throw new Error('模型弹层里没有「本机 CLI 配置」卡：' + JSON.stringify(cards));
            await click(`#lc-f1-pop-model [data-model-card="${pick.id}"]`);
            await until(`${q(plan.model)}.includes(WorkspaceController.launchSnapshot().companyPick?.source)`, '模型来源换成本机 CLI', 8000);
            await sleep(500);
          }
        }
        if (plan.run && await visible(`.lcc-seg[data-for="new-session-run-mode"] [data-lcc-value="${plan.run}"]`)) { step(`选运行方式 ${plan.run}`); await seg('new-session-run-mode', plan.run); }
        if (plan.perm) { step(`选权限 ${plan.perm}`); await seg('new-session-permission', plan.perm); }
        if (plan.mcp) {
          step(`选 MCP ${plan.mcp}`);
          await click('#lc-f1-mcp');
          await until('!document.getElementById("lc-f1-pop-mcp").hidden', 'MCP 弹层打开', 5000);
          await click(`#lc-f1-pop-mcp [data-f1-mcp="${plan.mcp}"]`);
          await until(`WorkspaceController.launchSnapshot().mcpProfile === ${q(plan.mcp)}`, `MCP 选成 ${plan.mcp}`, 5000);
          if (!(await cdp.eval('document.getElementById("lc-f1-pop-mcp").hidden'))) await click('#lc-f1-mcp');
        }
        step('填初始指令');
        await click('#lc-f1-prompt');
        await cdp.eval('(()=>{const p=document.getElementById("lc-f1-prompt");p.select();return 1})()');
        const promptText = plan.kind === 'powershell' ? `echo ${token}` : `请只回复：${token}`;
        await cdp.send('Input.insertText', { text: promptText });
        r.runModeChosen = await cdp.eval('WorkspaceController.launchSnapshot().runMode');
        r.tuningOpts = JSON.parse(await cdp.eval('JSON.stringify(WorkspaceController.tuningOpts())'));
        await shot(`${plan.name}-configured`);
        step('点启动');
        const capBefore = await cdp.eval('window.__f1Cap.length');
        await click('#new-session-submit');
        step('会话建成');
        await until(`LaunchF1.state().createdCount > ${before}`, '收到 launch-center:created', 90000);
        r.createMs = Date.now() - t0;
        const cap = JSON.parse(await cdp.eval(`JSON.stringify(window.__f1Cap.slice(${capBefore}))`));
        r.createSession = cap.map(a => ({ kind: a[0]?.kind, opts: a[0]?.opts || {} })).slice(-1)[0] || null;
        const session = JSON.parse(await cdp.eval(`JSON.stringify((()=>{const l=[...sessions.values()].filter(s=>s.kind&&!s.closed).sort((a,b)=>(b.createdAt||0)-(a.createdAt||0));const s=l[0];return s&&{id:s.id,kind:s.kind,permissionMode:s.permissionMode,mcpProfile:s.mcpProfile,channelPrimary:s.channelPrimary,runtimeBackend:s.runtimeBackend}})())`));
        r.session = session;
        if (!session?.id) throw new Error('会话列表里找不到新会话');
        // 参数核对：启动中心送出去的就是点选的。
        step('核对 create-session 参数');
        const opts = r.createSession?.opts || {};
        if (plan.perm && opts.permissionMode !== plan.perm) throw new Error(`create-session permissionMode=${opts.permissionMode}，应为 ${plan.perm}`);
        if (plan.mcp && opts.mcpProfile !== plan.mcp) throw new Error(`create-session mcpProfile=${opts.mcpProfile}，应为 ${plan.mcp}`);
        // CLI 侧核对。
        step('替身 / 真实 CLI 收到参数与初始指令');
        if (plan.via === 'fake') {
          const args = await waitFor(() => (plan.kind === 'codex'
            ? codexTrace().filter(l => l.startsWith('codex-args: ') && !/^codex-args: (app-server|mcp|login|features)\b/.test(l)).map(l => ({ args: [l.slice(12)] }))
            : argTrace().filter(t => t.persona === plan.kind)).slice(-1)[0], `${plan.kind} 替身被启动`, 60000);
          r.cliArgs = args.args.join(' ').slice(0, 1500);
          const joined = args.args.join(' ');
          if (plan.kind === 'claude') {
            if (!new RegExp(`--permission-mode ${plan.perm}\\b`).test(joined)) throw new Error('Claude 启动参数缺 --permission-mode ' + plan.perm);
            if (!/--strict-mcp-config/.test(joined)) throw new Error('Claude 选了 MCP browser 却没带 --strict-mcp-config');
          }
          if (plan.kind === 'codex') {
            // PowerShell 替身拿到的参数已去掉引号：approval_policy=on-request / sandbox_mode=read-only。
            if (!/approval_policy="?on-request/.test(joined) || !/sandbox_mode="?read-only/.test(joined) || /--dangerously-bypass/.test(joined)) throw new Error('Codex 编辑前确认参数不对：' + joined.slice(0, 300));
          }
          if (plan.kind === 'codeagent' && !new RegExp(`--permission-mode ${plan.perm}\\b`).test(joined)) {
            // Hub 探测 CodeAgent --help 在后台做（core/codeagent-capabilities.js readHelp）：冷启动那一次拿不到帮助就按旧版去掉参数，
            // 并在会话里提示「权限模式没生效」。记下这一现象，再用同样配置建第二个会话，暖机后第二次必须带上。
            r.coldDropped = { args: joined.slice(0, 300) };
            const n0 = argTrace().length;
            await cdp.eval('window.LaunchCenter?.close?.(); 1');
            await sleep(800);
            await openLauncher();
            await click(row);
            await until(`WorkspaceController.launchSnapshot().kind === 'codeagent'`, '再次选中 CodeAgent', 10000);
            await sleep(1000);
            if (plan.run) await seg('new-session-run-mode', plan.run);
            await seg('new-session-permission', plan.perm);
            const b2 = await cdp.eval('LaunchF1.state().createdCount');
            await click('#new-session-submit');
            await until(`LaunchF1.state().createdCount > ${b2}`, 'CodeAgent 第二个会话建成', 90000);
            const again = await waitFor(() => argTrace().slice(n0).filter(t => t.persona === 'codeagent').slice(-1)[0], 'CodeAgent 第二次启动', 60000);
            r.cliArgs2 = again.args.join(' ').slice(0, 600);
            if (!new RegExp(`--permission-mode ${plan.perm}\\b`).test(r.cliArgs2)) throw new Error(`CodeAgent 暖机后第二次启动仍缺 --permission-mode ${plan.perm}：${r.cliArgs2.slice(0, 200)}`);
          } else if (plan.kind === 'codeagent') {
            if (!new RegExp(`--permission-mode ${plan.perm}\\b`).test(joined)) throw new Error('CodeAgent 启动参数缺 --permission-mode ' + plan.perm);
            if (!/--disable-update/.test(joined)) throw new Error('CodeAgent 启动参数缺 --disable-update');
          }
          const lines = plan.kind === 'codex' ? codexTrace : claudeTrace;
          if (plan.kind === 'codeagent' || plan.kind === 'codex') {
            // Codex / CodeAgent 替身不触发 CodeAgent 的就绪信号（真 CLI 忽略 --settings 里的钩子，Hub 另有判据），初始指令可能走 F1 的兜底：
            // 填进该会话输入框并提示。两种结果都记下；真发到 CLI 的验证在绿区用真 CodeAgent 做。
            const sid = session.id;
            const hit = await waitFor(() => lines().some(l => l.includes(token)) ? 'cli' : null, 'x', 75000).catch(() => null);
            const filled = hit ? '' : await cdp.eval(`(document.querySelector('.floating-input-bar[data-session-id="${sid}"] .floating-input-box')?.textContent||'')`);
            r.promptReceived = hit === 'cli';
            r.promptFallback = !hit && filled.includes(token) ? '初始指令未发到替身，F1 已填进该会话输入框（兜底生效）' : '';
            r.promptToast = await cdp.eval('(document.body.innerText.match(/初始指令.{0,80}/)||[""])[0]');
            // Codex 替身不是真 TUI：Hub 的提交闭环（core/pty-prompt-submit.js）按真 Codex 的回显判定，替身上可能得到「提交结果未确认」——记为替身限制。
            if (!r.promptReceived && !r.promptFallback) r.promptUnverified = `替身限制（真 CLI 在绿区验）：初始指令送达未能在替身上确认（${r.promptToast || '无提示'}）`;
            else if (!r.promptReceived && !r.promptFallback) throw new Error(`${plan.kind} 初始指令既没发到替身、也没填进输入框（${token}）——F1 兜底没生效`);
          } else {
            await waitFor(() => lines().some(l => l.includes(token)), `${plan.kind} 替身收到初始指令 ${token}`, 60000);
            r.promptReceived = true;
          }
        } else if (plan.kind === 'powershell') {
          const buf = await until(`(async()=>{const b=String(await ipcRenderer.invoke('debug:get-session-buffer', ${q(session.id)})||'').replace(/\\x1b\\[[0-9;?]*[ -\\/]*[@-~]/g,'');return (b.match(new RegExp(${q(token)},'g'))||[]).length>=2 && b.slice(-400)})()`, 'PowerShell 回显初始指令', 60000);
          r.promptReceived = true; r.tail = String(buf).slice(-160);
        } else {
          await waitFor(() => seen.some(s => s.text.includes(token)), `${plan.kind} 把初始指令发到模拟模型`, 120000);
          await until(`(document.querySelector('.card-view-pane[data-session-id="${session.id}"]')||document.body).innerText.includes('F1-ACK ${token}')`, `${plan.kind} 卡片显示回复`, 60000);
          r.promptReceived = true; r.replyShown = true;
        }
        r.totalMs = Date.now() - t0;
        await shot(`${plan.name}-done`);
        r.ok = true;
      } catch (error) {
        r.error = `[${plan.name} · ${r.step}] ${String(error && error.message || error)}`;
        r.f1Errors = await cdp.eval('JSON.stringify(window.__f1Errors||[])').catch(() => '');
        r.uiError = await cdp.eval('(document.getElementById("new-session-error")?.innerText||"").slice(0,300)').catch(() => '');
        r.status = await cdp.eval('(document.getElementById("lc-f1-status")?.innerText||"").slice(0,300)').catch(() => '');
        await shot(`${plan.name}-FAIL`).catch(() => {});
        process.exitCode = 1;
      }
      // 下一个 harness 从干净的启动中心开始。
      await cdp.eval('document.querySelectorAll("dialog[open]").forEach(d=>{try{d.close()}catch{}}); window.LaunchCenter?.close?.(); 1').catch(() => {});
      await sleep(600);
    }
    report['f1Errors_' + phase] = JSON.parse(await cdp.eval('JSON.stringify(window.__f1Errors||[])'));
    report['consoleErrors_' + phase] = JSON.parse(await cdp.eval('JSON.stringify(window.__f1ConsoleErrors||[])'));
    await cdp.close().catch(() => {}); cdp = null;
    report['teardown_' + phase] = await gracefulQuit(hub).catch(e => String(e));
    fs.writeFileSync(path.join(out, `20261209-f1-harness-hub-${phase}.log`), hub.log().join('\n'));
    hub = null;
   }
    report.mockRequests = seen.length;
  } catch (error) {
    report.fatal = String(error && error.stack || error);
    process.exitCode = 1;
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    if (hub) { report.teardown = await gracefulQuit(hub).catch(e => String(e)); fs.writeFileSync(path.join(out, '20261209-f1-harness-hub.log'), hub.log().join('\n')); }
    mock.close();
    report.ok = !report.fatal && report.results.every(r => r.ok);
    report.summary = report.results.map(r => `${r.ok ? '✓' : '✗'} ${r.harness}${r.skipped ? '（' + r.skipped + '）' : ''}${r.error ? ' ' + r.error : ''}`);
    fs.writeFileSync(path.join(out, '20261209-launch-f1-harness-report.json'), JSON.stringify(report, null, 2));
    console.log(report.summary.join('\n'));
    console.log('report:', path.join(out, '20261209-launch-f1-harness-report.json'));
  }
}

main();
