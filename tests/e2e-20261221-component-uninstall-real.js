'use strict';
// 组件一键卸载真机验收（2026-12-21，绿区跑）：隔离 Hub + 隔离用户目录，组件从公司内源真实下载安装，
// 卸载全程用真实鼠标点组件中心的「卸载…」「卸载全部外部 Agent…」，再真实装回。
// 每个组件一轮：装 → 卸（凭据勾选/保留各验一次）→ 再装；外加「卸载全部外部 Agent」一轮（含非 Hub 进程占用、非 HUB-H 安装的 Gemini 不被动）。
// 不写系统剪贴板（不点「复制」）；WeLink 会改本机 HKCU 用户 PATH（装时加、卸时去），只在测试机跑。
// 用法：node tests/e2e-20261221-component-uninstall-real.js <输出目录>
const fs = require('node:fs'), path = require('node:path'), net = require('node:net'), os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/20261221-uninstall-e2e');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const R = { passed: false, rounds: [], checks: [], notCovered: [], screenshots: [], t0: Date.now() };
const put = (f, t = 'x') => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); return f; };
const exists = p => fs.existsSync(p);
let hub, c, foreign;

(async () => {
  fs.mkdirSync(out, { recursive: true });
  try {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-uninstall-e2e-'));
    const data = path.join(root, 'data'), home = path.join(root, 'home'), work = path.join(root, 'work');
    for (const d of [data, home, work]) fs.mkdirSync(d, { recursive: true });
    R.isolation = root;
    // 非 HUB-H 安装的 Gemini CLI（npm 全局形态，PATH 上能找到、能答 --version）和它的凭据：全程不能被动。
    const npmDir = path.join(home, 'AppData', 'Roaming', 'npm');
    const gemini = put(path.join(npmDir, 'gemini.cmd'), '@echo 0.9.0\r\n');
    const geminiCred = put(path.join(home, '.gemini', 'oauth_creds.json'), '{"t":"fake"}');
    const hubEnv = {
      USERPROFILE: home, CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HOME: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
      PATH: `${npmDir};${process.env.PATH || process.env.Path || ''}`,
      AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    };
    fs.mkdirSync(hubEnv.LOCALAPPDATA, { recursive: true });
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'uninstall-real', extraEnv: hubEnv });
    R.pid = hub.pid;
    c = await connectFirstPage(hub);
    const until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr).catch(() => false)) return; await _waitMs(200); } throw Error('Timeout: ' + expr); };
    const click = async selector => {
      const point = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing '+${JSON.stringify(selector)});if(e.disabled)throw Error('Disabled '+${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    };
    const inv = (ch, args = {}) => c.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(ch)}, ${JSON.stringify(args)})`, { timeoutMs: 15 * 60 * 1000 });
    const comp = async id => ((await inv('components:uninstall-inventory')).components || []).find(x => x.id === id);
    const shot = async label => {
      await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await _waitMs(200);
      const file = `20261221-uninstall-${label}-1440-claude.png`;
      fs.writeFileSync(path.join(out, file), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      R.screenshots.push(file);
    };
    const dlgText = () => c.eval(`document.querySelector('.cu-dialog')?.innerText||''`);
    const openCenter = async () => {
      await c.eval(`window.__componentCenter.open()`);
      await until(`document.querySelector('#env-check-dialog')?.open && document.querySelector('[data-ec-tab="components"]').getAttribute('aria-selected')==='true' && document.querySelectorAll('[data-ec-id]').length>3`, 120000);
    };
    const rerun = async () => { await c.eval(`window.__envCheck.run({fresh:true})`); await c.eval(`document.querySelector('[data-ec-tab="components"]').click()`); await _waitMs(800); };
    // 一轮卸载：点行内「卸载…」→ 确认框 → 可选取消某些凭据 → 删除并卸载 → 等完成。
    let keepMode;   // 'all'：因绿区常驻同名程序，本轮凭据全部保留
    const uninstallViaUi = async (id, { keep: keepList = [], label } = {}) => {
      keepMode = keepList;
      await rerun();
      await until(`!!document.querySelector('[data-cu-one="${id}"]')`, 60000);
      await click(`[data-cu-one="${id}"]`);
      await until(`!!document.querySelector('.cu-dialog')?.open && !!document.querySelector('[data-cu="run"]')`, 60000);
      // 被占用（如刚装完 Hub 还在探测版本）：点「重新检查」最多 3 次，仍占用就如实失败并带上框里的说明。
      for (let i = 0; i < 3 && await c.eval(`document.querySelector('[data-cu="run"]').disabled`); i++) {
        R.checks.push(`${id} 确认框第 ${i + 1} 次显示占用：${(await dlgText()).match(/(另有|Hub 后台|个 Hub 会话)[^\n]*/)?.[0] || ''}`);
        await _waitMs(3000); await click('[data-cu="recheck"]');
        await until(`!!document.querySelector('[data-cu="run"]')`, 60000);
      }
      // 绿区机器上常驻着别人的同名程序（如 claude.exe）：勾着凭据时产品按设计挡住（提示用户先关掉）。
      // 测试不结束别人的进程，改为取消勾选凭据、只卸程序，并把「凭据删除未覆盖」如实记下。
      if (await c.eval(`document.querySelector('[data-cu="run"]').disabled`) && /另有 \d+ 个不是 Hub 启动的程序/.test(await dlgText())) {
        const blocker = (await dlgText()).match(/另有[^\n]*/)?.[0] || '';
        await c.eval(`[...document.querySelectorAll('[data-cu-cred]')].forEach(e => { if (e.checked) e.click(); })`);
        await until(`!document.querySelector('[data-cu="run"]').disabled`, 30000).catch(() => {});
        R.notCovered.push(`${id}：绿区常驻同名程序，凭据删除这一步未覆盖（${blocker.slice(0, 80)}）；已验证产品会挡住并提示关掉`);
        keepMode = 'all';
      }
      for (const p of keepList) await c.eval(`(()=>{const e=[...document.querySelectorAll('[data-cu-cred]')].find(x=>x.dataset.cuCred.toLowerCase()===${JSON.stringify(p.toLowerCase())});if(e&&e.checked)e.click();})()`);
      if (label) await shot(`${label}-confirm`);
      await click('[data-cu="run"]');
      await until(`!!document.querySelector('[data-cu="copy-report"]') || document.querySelector('.cu-dialog .cu-err') || document.querySelector('.cu-busy')`, 180000);
      const text = await dlgText();
      if (label) await shot(`${label}-done`);
      await click('[data-cu="close"]').catch(() => {});
      return text;
    };
    const installCli = async id => { const r = await inv('cli-tools:install', { id }); return { ok: !!r.ok, error: r.error || null }; };

    await until('!!window.__componentCenter', 120000);
    await openCenter();
    await shot('center-initial');
    R.checks.push(`初始：组件中心打开，Gemini 显示为非 HUB-H 安装：${JSON.stringify((await comp('gemini'))?.others?.map(o => o.sourceLabel))}`);

    // ---------- 每个 CLI 一轮：装 → 卸 → 再装 ----------
    const credSeed = { claude: [path.join(home, '.claude', '.credentials.json'), path.join(home, '.claude.json')], codex: [path.join(home, '.codex', 'auth.json')], dsh: [path.join(home, '.dsh', 'auth.json')] };
    for (const id of ['claude', 'codex', 'dsh', 'git']) {
      const round = { id };
      R.rounds.push(round);
      const before = await comp(id);
      round.install1 = before?.hub ? { ok: true, already: true } : await installCli(id);
      const after = await comp(id);
      if (!after?.hub) {
        round.result = 'not-covered';
        R.notCovered.push(`${id}：HUB-H 没有装（${round.install1.error || (after?.others?.length ? '本机已有别处装的，安装器复用了它' : '安装器没有写登记')}）`);
        continue;
      }
      for (const f of credSeed[id] || []) put(f, '{"fake":true}');
      round.programs = after.programs;
      const keep = id === 'claude' ? [path.join(home, '.claude.json')] : [];
      round.dialog = (await uninstallViaUi(id, { keep, label: id })).slice(0, 600);
      const gone = await comp(id);
      round.afterUninstall = { hub: gone.hub, programsLeft: after.programs.filter(exists), credsLeft: (credSeed[id] || []).filter(exists) };
      if (gone.hub || round.afterUninstall.programsLeft.length) throw Error(`${id} 卸后仍在：${JSON.stringify(round.afterUninstall)}`);
      round.credsKeptForBlocker = keepMode === 'all';
      if (keepMode === 'all') { if (!(credSeed[id] || []).every(exists)) throw Error(`${id} 取消勾选的凭据被删了`); }
      else if (id === 'claude') {
        if (!exists(path.join(home, '.claude.json'))) throw Error('取消勾选的 .claude.json 被删了');
        if (exists(path.join(home, '.claude', '.credentials.json'))) throw Error('勾选的 .claude 没删');
        await _waitMs(13000);   // hook 看护 10 秒一轮
        round.claudeDirRecreated = exists(path.join(home, '.claude'));
        if (round.claudeDirRecreated) throw Error('卸载删掉的 .claude 被 Hub 重建了');
      } else if ((credSeed[id] || []).some(exists)) throw Error(`${id} 勾选的凭据没删`);
      // 依赖它的入口：组件中心这一行回到「一键安装」（Claude/Codex/DSH 有一键安装）。
      await rerun();
      if (['claude', 'codex', 'dsh'].includes(id)) {
        await until(`!!document.querySelector('[data-ec-install="${id}"]')`, 60000);
        round.rowShowsInstall = true;
      }
      if (id === 'claude') await shot('claude-after-uninstall-row');
      round.install2 = await installCli(id);
      const again = await comp(id);
      round.reinstalled = !!again?.hub;
      if (!round.reinstalled) throw Error(`${id} 装不回：${JSON.stringify(round.install2)}`);
      if (id === 'claude') {
        await _waitMs(13000);
        round.hookRedeployedAfterReinstall = exists(path.join(home, '.claude', 'settings.json'));
      }
      round.result = 'pass';
    }
    // Node：只在本机没有可用 Node 时由 DSH 顺带补装；装上了才测。
    const node = await comp('node');
    if (node?.hub) {
      const round = { id: 'node' }; R.rounds.push(round);
      round.dialog = (await uninstallViaUi('node', { label: 'node' })).slice(0, 400);
      round.afterUninstall = { hub: (await comp('node')).hub };
      round.install2 = await inv('cli-tools:install', { id: 'dsh', repair: true });
      round.reinstalled = !!(await comp('node'))?.hub;
      round.result = round.reinstalled && !round.afterUninstall.hub ? 'pass' : 'fail';
    } else R.notCovered.push('node：本机已有可用 Node，DSH 不补装 HUB-H 自管的 Node，没有可卸的');

    // ---------- WeLink CLI、PPT Doctor ----------
    for (const [id, installCall] of [['welink', () => inv('env-check:fix', { id: 'welink', act: 'welink-install' })], ['ppt-doctor', () => inv('components:doctor-install')]]) {
      const round = { id }; R.rounds.push(round);
      round.install1 = await installCall().catch(e => ({ ok: false, error: e.message }));
      const d = await comp(id);
      if (!d?.hub) { round.result = 'not-covered'; R.notCovered.push(`${id}：没装上（${round.install1?.error || '无登记'}）`); continue; }
      round.programs = d.programs;
      round.dialog = (await uninstallViaUi(id, { label: id })).slice(0, 500);
      round.afterUninstall = { hub: (await comp(id)).hub, programsLeft: d.programs.filter(exists) };
      if (id === 'welink') {
        const userPath = (() => { try { return execFileSync('reg.exe', ['query', 'HKCU\\Environment', '/v', 'Path'], { encoding: 'utf8', windowsHide: true }); } catch { return ''; } })();
        round.userPathStillHasDir = d.programs.some(p => userPath.toLowerCase().includes(p.toLowerCase()));
      }
      round.install2 = await installCall().catch(e => ({ ok: false, error: e.message }));
      round.reinstalled = !!(await comp(id))?.hub;
      round.result = !round.afterUninstall.hub && !round.afterUninstall.programsLeft.length && !round.userPathStillHasDir && round.reinstalled ? 'pass' : 'fail';
      if (id === 'welink' && round.reinstalled) {
        // 测试机收尾：再卸一次，免得把 Hub 的 welink 目录留在绿区用户 PATH 里。
        await uninstallViaUi('welink');
      }
    }

    // ---------- 卸载全部外部 Agent ----------
    {
      const round = { id: 'all-agents' }; R.rounds.push(round);
      for (const id of ['claude', 'codex', 'dsh']) if (!(await comp(id))?.hub) await installCli(id);
      for (const f of [...credSeed.claude, ...credSeed.codex, ...credSeed.dsh]) put(f, '{"fake":true}');
      const codexDir = (await comp('codex'))?.programs?.[0];
      // 一个不是 Hub 起的进程占着 Codex 目录：Hub 只能列出它、不能结束它。
      if (codexDir) foreign = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', path.join(codexDir, 'marker')], { windowsHide: true, stdio: 'ignore' });
      await rerun();
      await click('[data-cu-all]');
      await until(`!!document.querySelector('.cu-dialog')?.open && !!document.querySelector('[data-cu="run"]')`, 60000);
      const t1 = await dlgText();
      round.listsGeminiAsNotHub = /不是 HUB-H 装的[\s\S]*Gemini/.test(t1);
      round.busyShown = foreign ? /PID\s*\d+/.test(t1) && await c.eval(`document.querySelector('[data-cu="run"]').disabled`) : null;
      await shot('all-busy');
      if (foreign) { foreign.kill(); foreign = null; await _waitMs(1500); round.foreignStillAlive = false; }
      await click('[data-cu="recheck"]');
      await until(`!!document.querySelector('[data-cu="run"]')`, 60000);
      await _waitMs(1500);
      // 绿区常驻的同名程序（claude.exe 等）还挡着：先只取消 .claude 系凭据，仍挡就全部取消，如实记下。
      for (const pick of [`/[\\\\/]\\.claude/i.test(e.dataset.cuCred)`, 'true']) {
        if (!await c.eval(`document.querySelector('[data-cu="run"]').disabled`)) break;
        const blocker = (await dlgText()).match(/另有[^\n]*/)?.[0] || '';
        await c.eval(`[...document.querySelectorAll('[data-cu-cred]')].forEach(e => { if (e.checked && ${pick}) e.click(); })`);
        await _waitMs(3000);
        R.notCovered.push(`卸载全部：绿区常驻同名程序挡住，${pick === 'true' ? '全部' : 'Claude'}凭据保留未删（${blocker.slice(0, 80)}）`);
      }
      await until(`!document.querySelector('[data-cu="run"]').disabled`, 30000);
      await shot('all-confirm');
      await click('[data-cu="run"]');
      await until(`!!document.querySelector('[data-cu="copy-report"]') || !!document.querySelector('.cu-dialog .cu-err')`, 300000);
      round.doneText = (await dlgText()).slice(0, 800);
      await shot('all-done');
      await click('[data-cu="close"]').catch(() => {});
      const inv2 = (await inv('components:uninstall-inventory')).components;
      round.hubLeft = inv2.filter(x => x.agent && x.hub).map(x => x.id);
      round.credsLeft = [...credSeed.claude, ...credSeed.codex, ...credSeed.dsh].filter(exists);
      round.geminiUntouched = exists(gemini) && exists(geminiCred);
      round.result = !round.hubLeft.length && round.geminiUntouched && round.listsGeminiAsNotHub ? 'pass' : 'fail';
      // 再装回一个，确认卸载全部后仍能一键装
      round.reinstallClaude = await installCli('claude');
      round.reinstalledClaude = !!(await comp('claude'))?.hub;
    }
    R.passed = R.rounds.every(r => r.result === 'pass' || r.result === 'not-covered') && R.rounds.some(r => r.result === 'pass');
    if (!R.passed) process.exitCode = 1;
  } catch (error) {
    R.error = String(error.stack || error).slice(0, 1500); process.exitCode = 1;
    if (c) try { R.failureText = (await c.eval(`(document.querySelector('.cu-dialog[open]')||document.querySelector('#env-check-dialog'))?.innerText?.slice(0,1500)||''`)); await (async () => { const f = '20261221-uninstall-failure-claude.png'; fs.writeFileSync(path.join(out, f), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); R.screenshots.push(f); })(); } catch (e) { R.captureError = e.message; }
  } finally {
    if (foreign) try { foreign.kill(); } catch (_) {}
    if (hub) { try { R.teardown = await gracefulQuit(hub); } catch (e) { R.teardownError = e.message; } }
    if (c) try { await c.close(); } catch (_) {}
    R.minutes = +((Date.now() - R.t0) / 60000).toFixed(1);
    fs.writeFileSync(path.join(out, '20261221-uninstall-e2e-claude.json'), JSON.stringify(R, null, 2));
    // 摘要（回家 ≤5 KB）：每轮一行
    const brief = { passed: R.passed, minutes: R.minutes, rounds: R.rounds.map(r => ({ id: r.id, result: r.result, i1: r.install1 && (r.install1.ok ? 'ok' : String(r.install1.error || '').slice(0, 80)), un: r.afterUninstall, re: r.reinstalled, extra: { claudeDirRecreated: r.claudeDirRecreated, hookBack: r.hookRedeployedAfterReinstall, row: r.rowShowsInstall, pathLeft: r.userPathStillHasDir, gemini: r.geminiUntouched, busy: r.busyShown, notHubListed: r.listsGeminiAsNotHub, hubLeft: r.hubLeft, credsLeft: r.credsLeft && r.credsLeft.length, reClaude: r.reinstalledClaude } })), notCovered: R.notCovered, error: R.error, failureText: R.failureText && R.failureText.slice(0, 600), out };
    console.log('E2E_SUMMARY ' + JSON.stringify(brief));
  }
})();
