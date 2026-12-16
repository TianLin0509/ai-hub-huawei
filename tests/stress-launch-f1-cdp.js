'use strict';
// 启动中心 F1 · 压测（2026-12-09 测试线 m2）。隔离 Hub（全新数据目录、隐藏窗口、无头 CDP、1440×900），替身 Claude Code（不连模型）。
// 每项记：耗时、建成会话数、渲染进程 JS 堆（performance.memory）与主进程内存前后、DOM 节点数前后、F1 报错（window.__f1Errors）与 console.error。
//   A 连点「启动」20 次（鼠标真点，间隔 ~30ms）→ 只建 1 个
//   B Ctrl+Shift+N 连按 10 次（~50ms 一次，先读 quickStart 的防重入：quickBusy + isSubmitting）→ 只建 1 个
//   C 短时间连续新建 12 个会话（每次开启动中心 → 点启动 → 等建成）→ 12 个都建成、无报错
//   D MCP 全开（full）启动 → 启动参数带 --mcp-config、不带 --strict-mcp-config
//   E 最近配置写满 60 条（上限 50）→ 打开启动中心、应用第 50 条，量重画耗时
//   F 慢网：模型清单接口（company-api:get / claude:model-catalog）拦成 30 秒才回 → 2 秒内按钮出现进行中状态，最终建成或给出人话原因
// 用法：node tests/stress-launch-f1-cdp.js [--only A,B] [--out <目录>]；输出 <out>/20261209-launch-f1-stress.json。
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const argOf = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : ''; };
const out = path.resolve(argOf('--out') || process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/launch-f1-stress');
const only = new Set((argOf('--only') || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean));
const q = JSON.stringify;
const FIX = path.join(__dirname, 'fixtures', 'f1-fake-cli');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub f1 stress '));
  const home = path.join(root, 'home dir');
  const data = path.join(root, 'data');
  const fakeBin = path.join(home, 'fake-bin');
  for (const dir of [home, data, fakeBin, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
  // 不放 codeagent.cmd：装了 CodeAgent 时 Claude Code 默认走公司模型线路（要真 CodeAgent 起反代），替身跑不起来。
  for (const file of fs.readdirSync(FIX).filter(f => !/^codeagent/.test(f))) fs.copyFileSync(path.join(FIX, file), path.join(fakeBin, file));
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    [pathKey]: [fakeBin, system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    AI_HUB_UPDATE_SOURCES: q([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]),
    AI_HUB_CLI_COMPONENTS_SOURCES: q([{ id: 'none', name: '测试不装', manifest: 'http://127.0.0.1:9/hub-update/components/components.json' }]),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const trace = () => { try { return fs.readFileSync(path.join(home, 'f1-fake-trace.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  const report = { started: new Date().toISOString(), root, items: [], fixture: '隔离 Hub + 替身 Claude Code（tests/fixtures/f1-fake-cli），不连模型' };
  let hub, cdp;
  const until = async (expression, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) { try { last = await cdp.eval(expression); if (last) return last; } catch (e) { last = e.message; } await sleep(200); }
    throw new Error('等待超时：' + label + (last ? `（最后：${String(last).slice(0, 160)}）` : ''));
  };
  async function point(selector) {
    return cdp.eval(`(()=>{const e=document.querySelector(${q(selector)});if(!e)throw Error('找不到 '+${q(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('不可见 '+${q(selector)});return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
  }
  async function clickAt(p) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...p });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...p });
  }
  const click = async selector => { await clickAt(await point(selector)); await sleep(120); };
  const visible = selector => cdp.eval(`(()=>{const e=document.querySelector(${q(selector)});if(!e)return false;const r=e.getBoundingClientRect();return r.width>0&&r.height>0;})()`);
  async function shot(name) {
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, `20261209-f1-stress-${name}.png`), Buffer.from(image.data, 'base64'));
  }
  const sessionCount = () => cdp.eval('[...sessions.values()].filter(s => s.kind === "claude" && !s.closed).length');
  async function metrics() {
    const page = JSON.parse(await cdp.eval(`JSON.stringify({heapMB: performance.memory ? +(performance.memory.usedJSHeapSize/1048576).toFixed(1) : null,
      dom: document.getElementsByTagName('*').length, f1Errors: (window.__f1Errors||[]).length, consoleErrors: (window.__f1ConsoleErrors||[]).length,
      rss: (typeof process!=='undefined' && process.memoryUsage) ? +(process.memoryUsage().rss/1048576).toFixed(1) : null})`));
    return page;
  }
  async function openLauncher() {
    if (await visible('#new-session-submit')) return;
    if (!(await visible('#home-create-session'))) await click('#btn-home');
    await until('document.getElementById("home-create-session")?.getBoundingClientRect().width > 0', '主页「新建会话」可见');
    await click('#home-create-session');
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0 && !!window.LaunchF1', '启动中心打开');
  }
  async function closeLauncher() {
    await cdp.eval('window.LaunchCenter?.close?.(); 1').catch(() => {});
    await sleep(300);
  }
  async function pickClaudePty() {
    await click('#lc-f1-left .new-session-option[data-kind="claude"]');
    await until('WorkspaceController.launchSnapshot().kind === "claude"', '选中 Claude Code', 10000);
    await sleep(600);
    const pty = '.lcc-seg[data-for="new-session-run-mode"] [data-lcc-value="pty"]';
    if (await visible(pty) && await cdp.eval('document.getElementById("new-session-run-mode").value !== "pty"')) {
      await click(pty);
      await until('document.getElementById("new-session-run-mode").value === "pty"', '运行方式选终端', 8000);
    }
  }
  const idle = () => until('!WorkspaceController.isSubmitting() && !document.querySelector("#new-session-submit")?.disabled', '启动按钮空闲', 60000).catch(() => {});

  async function item(id, title, fn) {
    if (only.size && !only.has(id)) return;
    const rec = { id, title };
    report.items.push(rec);
    const sessions0 = await sessionCount();
    rec.before = await metrics();
    const t0 = Date.now();
    try {
      Object.assign(rec, await fn(rec) || {});
      rec.ok = !rec.fail;
    } catch (error) {
      rec.error = `[${id}] ${String(error && error.message || error)}`;
      await shot(`${id}-FAIL`).catch(() => {});
    }
    rec.ms = Date.now() - t0;
    await idle();
    rec.after = await metrics();
    rec.sessionsCreated = (await sessionCount()) - sessions0;
    rec.newF1Errors = JSON.parse(await cdp.eval(`JSON.stringify((window.__f1Errors||[]).slice(${rec.before.f1Errors}))`));
    rec.newConsoleErrors = JSON.parse(await cdp.eval(`JSON.stringify((window.__f1ConsoleErrors||[]).slice(${rec.before.consoleErrors}))`));
    if (rec.newF1Errors.length) { rec.ok = false; rec.error = (rec.error || '') + ` F1 报错：${rec.newF1Errors.join('；').slice(0, 300)}`; }
    if (!rec.ok) process.exitCode = 1;
    console.log(`${rec.ok ? '✓' : '✗'} ${id} ${title} · ${rec.ms}ms · 建成 ${rec.sessionsCreated} · 堆 ${rec.before.heapMB}→${rec.after.heapMB}MB · DOM ${rec.before.dom}→${rec.after.dom}${rec.error ? ' · ' + rec.error : ''}`);
    await closeLauncher();
  }

  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'f1-stress', extraEnv: env });
    cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url));
    await cdp.send('Runtime.evaluate', { expression: "localStorage.setItem('hub.launch.f1.advOpen','1')" }); // 本用例要点高级区控件：先展开「高级设置」（12-16 精简后默认收起）
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.WorkspaceController && !!document.querySelector("#home-create-session")', '主界面就绪', 90000);
    if (await cdp.eval('!!document.querySelector("#first-run-prep .fr-go")').catch(() => false)) await cdp.eval('document.querySelector("#first-run-prep .fr-go").click()');
    await cdp.eval(`(()=>{if(window.__f1Stress)return 1;window.__f1Stress={delay:{}};window.__f1ConsoleErrors=[];
      const orig=ipcRenderer.invoke.bind(ipcRenderer);
      ipcRenderer.invoke=async(ch,...a)=>{const d=window.__f1Stress.delay[ch];if(d)await new Promise(r=>setTimeout(r,d));return orig(ch,...a)};
      const ce=console.error.bind(console);console.error=(...a)=>{window.__f1ConsoleErrors.push(a.map(String).join(' ').slice(0,300));ce(...a)};
      window.addEventListener('error',e=>window.__f1ConsoleErrors.push('error: '+(e.message||'')));
      window.addEventListener('unhandledrejection',e=>window.__f1ConsoleErrors.push('rejection: '+String(e.reason&&e.reason.message||e.reason)));return 1})()`);
    await until('[...document.querySelectorAll("#lc-f1-left .new-session-option[data-kind=claude]")].some(b => !b.closest(".lc-f1-missing")) || document.querySelectorAll(".new-session-option").length > 0', '启动中心节点就绪', 20000).catch(() => {});
    await sleep(2500);

    await item('A', '连点「启动」20 次只建 1 个', async rec => {
      await openLauncher();
      await pickClaudePty();
      const p = await point('#new-session-submit');
      const before = await sessionCount();
      for (let i = 0; i < 20; i++) { await clickAt(p); await sleep(30); }
      await until(`[...sessions.values()].filter(s => s.kind === "claude" && !s.closed).length > ${before}`, '至少建成 1 个', 60000);
      await sleep(4000); // 多等一会，看有没有第二个
      const made = (await sessionCount()) - before;
      rec.clicks = 20;
      if (made !== 1) { rec.fail = true; rec.error = `连点 20 次建了 ${made} 个会话（应为 1）`; }
    });

    await item('B', 'Ctrl+Shift+N 连按 10 次（按上次配置）只建 1 个', async rec => {
      await closeLauncher();
      rec.lastConfig = await cdp.eval('JSON.stringify(LaunchF1.state().last && {kind: LaunchF1.state().last.kind, runMode: LaunchF1.state().last.runMode})');
      const before = await sessionCount();
      const key = { key: 'N', code: 'KeyN', windowsVirtualKeyCode: 78, modifiers: 2 | 8 };
      const tPress = await cdp.eval('Date.now()');
      for (let i = 0; i < 10; i++) {
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
        await sleep(50);
      }
      await until(`[...sessions.values()].filter(s => s.kind === "claude" && !s.closed).length > ${before}`, '快速启动建成', 60000);
      await sleep(4000);
      const made = (await sessionCount()) - before;
      rec.presses = 10;
      // 每个新会话相对第一次按键的建成时间（毫秒）：区分「锁没挡住并发」还是「建成后又被后面的按键再启动」。
      rec.createdAtMs = JSON.parse(await cdp.eval(`JSON.stringify([...sessions.values()].filter(s=>s.kind==='claude'&&(s.createdAt||0)>=${tPress}).map(s=>(s.createdAt||0)-${tPress}).sort((a,b)=>a-b))`));
      if (made !== 1) { rec.fail = true; rec.error = `连按 10 次建了 ${made} 个会话（应为 1）`; }
    });

    await item('C', '短时间连续新建 12 个会话', async rec => {
      const per = [];
      for (let i = 0; i < 12; i++) {
        const t = Date.now();
        const before = await sessionCount();
        await openLauncher();
        if (await cdp.eval('WorkspaceController.launchSnapshot().kind !== "claude"')) await pickClaudePty();
        await click('#new-session-submit');
        await until(`[...sessions.values()].filter(s => s.kind === "claude" && !s.closed).length > ${before}`, `第 ${i + 1} 个建成`, 60000);
        per.push(Date.now() - t);
        await idle();
      }
      rec.perCreateMs = per;
      rec.avgCreateMs = Math.round(per.reduce((a, b) => a + b, 0) / per.length);
      rec.maxCreateMs = Math.max(...per);
      await shot('C-12-sessions');
    });

    await item('D', 'MCP 全开（full）启动', async rec => {
      await openLauncher();
      await pickClaudePty();
      await click('#lc-f1-mcp');
      await until('!document.getElementById("lc-f1-pop-mcp").hidden', 'MCP 弹层', 5000);
      await click('#lc-f1-pop-mcp [data-f1-mcp="full"]');
      await until('WorkspaceController.launchSnapshot().mcpProfile === "full"', 'MCP 选成 full', 5000);
      rec.chip = await cdp.eval('document.getElementById("lc-f1-mcp").innerText');
      const n0 = trace().length;
      const before = await sessionCount();
      await click('#new-session-submit');
      await until(`[...sessions.values()].filter(s => s.kind === "claude" && !s.closed).length > ${before}`, 'full 会话建成', 60000);
      const deadline = Date.now() + 30000;
      let t;
      while (Date.now() < deadline && !(t = trace().slice(n0).find(x => x.persona === 'claude'))) await sleep(300);
      if (!t) throw new Error('替身没被启动');
      const joined = t.args.join(' ');
      rec.args = joined.replace(/--mcp-config \S+( [^-]\S*)*/, m => m.slice(0, 160)).slice(0, 900);
      rec.mcpConfigs = (joined.match(/--mcp-config/g) || []).length;
      if (/--strict-mcp-config/.test(joined)) { rec.fail = true; rec.error = 'MCP full 却带了 --strict-mcp-config'; }
    });

    await item('E', '最近配置写满（写 60 条，上限 50）后打开、应用', async rec => {
      await closeLauncher();
      rec.wrote = await cdp.eval(`(()=>{const last=LaunchF1.state().last||{kind:'claude'};for(let i=0;i<60;i++)LaunchF1.history.add({...last, workspacePath:'D:/stress/项目-'+i, workspaceMode:'existing', workspace:{path:'D:/stress/项目-'+i}, at:Date.now()-i});return LaunchF1.state().recentCount})()`);
      if (rec.wrote !== 50) { rec.fail = true; rec.error = `最近配置条数 ${rec.wrote}，应封顶 50`; }
      const t = Date.now();
      await openLauncher();
      await until('document.querySelectorAll("[data-f1-recent]").length > 0', '最近配置画出', 10000);
      rec.openMs = Date.now() - t;
      rec.chips = await cdp.eval('document.querySelectorAll("[data-f1-recent]").length');
      const t2 = Date.now();
      rec.apply = await cdp.eval('LaunchF1.applyRecent(49).then(r => JSON.stringify(r))');
      rec.applyMs = Date.now() - t2;
      await shot('E-recent-50');
    });

    await item('F', '慢网：模型清单接口 30 秒才回', async rec => {
      await closeLauncher();
      await cdp.eval('window.__f1Stress.delay = {"company-api:get": 30000, "claude:model-catalog": 30000}; 1');
      try {
        await openLauncher();
        await pickClaudePty();
        const before = await sessionCount();
        const t = Date.now();
        await click('#new-session-submit');
        // 「绝不没有响应」：2 秒内按钮要有进行中的变化。
        const feedback = await until('(()=>{const b=document.getElementById("new-session-submit");return (b.disabled||/中|…/.test(b.innerText)) && b.innerText})()', '2 秒内有进行中提示', 2000).catch(() => '');
        rec.feedbackWithin2s = !!feedback;
        rec.buttonText = String(feedback || await cdp.eval('document.getElementById("new-session-submit").innerText')).slice(0, 60);
        await shot('F-slow-pending');
        const created = await until(`[...sessions.values()].filter(s => s.kind === "claude" && !s.closed).length > ${before} || (document.getElementById("new-session-error")?.innerText||"")`, '慢网下建成或给出原因', 90000);
        rec.resultMs = Date.now() - t;
        rec.result = created === true ? '建成' : String(created).slice(0, 200);
        if (!rec.feedbackWithin2s) { rec.fail = true; rec.error = '点启动后 2 秒内按钮没有任何进行中变化'; }
      } catch (error) {
        rec.statusAtEnd = await cdp.eval('(document.getElementById("lc-f1-status")?.innerText||"")+" | "+(document.getElementById("lc-f1-notice")?.innerText||"")+" | "+document.getElementById("new-session-submit").innerText').catch(() => '');
        await shot('F-slow-end');
        throw error;
      } finally {
        await cdp.eval('window.__f1Stress.delay = {}; 1');
      }
    });
    report.totalSessions = await sessionCount();
    report.final = await metrics();
  } catch (error) {
    report.fatal = String(error && error.stack || error);
    process.exitCode = 1;
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    if (hub) { report.teardown = await gracefulQuit(hub).catch(e => String(e)); fs.writeFileSync(path.join(out, '20261209-f1-stress-hub.log'), hub.log().join('\n')); }
    report.ok = !report.fatal && report.items.every(i => i.ok);
    fs.writeFileSync(path.join(out, '20261209-launch-f1-stress.json'), JSON.stringify(report, null, 2));
    console.log('report:', path.join(out, '20261209-launch-f1-stress.json'));
  }
}

main();
