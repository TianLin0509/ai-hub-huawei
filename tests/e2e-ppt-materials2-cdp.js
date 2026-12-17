'use strict';
// 素材页「团队素材库·第二期（可选）」端到端（2026-12-13）：真实隔离 Hub（后台无窗）+ CDP 鼠标点击，全新用户（没装第二期）。
// 真实：主进程下载 → 逐文件核验 → 换目录 → 素材列表并入第二期并按综合分排序。
// 替身：内源换成本机文件服务（模拟慢速下载与一次失败，不连真内源）。组件用打包方出的开发版（component.json 版本号改写成三段式，zip 字节不变）。
// 用法：node tests/e2e-ppt-materials2-cdp.js --component <组件目录，含 component.json 与 component.zip>；截图写到 PPT_M2_UI_OUT（默认 artifacts/ppt-materials2-<时间>）。
// 安装包与真实内源（发版前在候选安装包上验证）：node tests/e2e-ppt-materials2-cdp.js --exe <安装目录里的主程序 exe> --real-openx
//   --exe：用安装好的程序启动（隔离数据目录、隔离用户目录、隐藏窗口；目录里有 resources/app.asar 时跑的就是安装包里的代码）。
//   --real-openx：不起本机替身，从公司内源下载（程序按自带清单去内源找 ppt-doctor-materials2-<版本>）；
//     真实网络没法注入失败和放慢，所以跳过「失败重试」「切页签」「取消」三步，只走 未装 → 下载 → 装好 → 列表刷新。
//   --keep-data：用 --exe 跑时保留隔离目录（--exe 默认成功就删、失败保留便于排查；源码态照旧不删）。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const j = JSON.stringify, sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const port = () => new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const p = server.address().port; server.close(() => resolve(p)); }); });
delete process.env.ELECTRON_RUN_AS_NODE;   // 用安装包自带的运行时跑本脚本时，别让启动的程序也当成纯 Node
const argv = process.argv.slice(2);
const arg = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const COMP = arg('--component') || process.env.PPT_M2_COMPONENT;
const EXE = arg('--exe') ? path.resolve(arg('--exe')) : '';
const REAL = argv.includes('--real-openx');
const KEEP = argv.includes('--keep-data');
const out = process.env.PPT_M2_UI_OUT || path.resolve(__dirname, '../artifacts', `ppt-materials2-${Date.now()}`);

// 本机「内源」替身：fail=true 时包下载返回 503；slow=true 时按 8 KB / 150 ms 慢慢给（看得到进度、走秒，来得及切页签和取消）。
async function fakeSource(files) {
  const ctl = { fail: false, slow: true, hits: [] };
  const server = http.createServer(async (req, res) => {
    const name = req.url.replace(/^\//, '').split('?')[0];
    ctl.hits.push(name);
    const body = files[name];
    if (!body || (ctl.fail && name === 'component.zip')) { res.writeHead(ctl.fail ? 503 : 404); res.end(); return; }
    res.writeHead(200, { 'content-length': body.length, 'content-type': 'application/octet-stream' });
    if (!ctl.slow || name !== 'component.zip') { res.end(body); return; }
    for (let i = 0; i < body.length; i += 8192) { if (res.destroyed) return; res.write(body.subarray(i, i + 8192)); await sleep(150); }
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { ctl, url: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise(resolve => server.close(resolve)) };
}

async function main() {
  if (EXE) assert.ok(fs.existsSync(EXE), '--exe 指向的程序不存在：' + EXE);
  let manifest = null, devVersion = '', src = null;
  if (!REAL) {
    assert.ok(COMP && fs.existsSync(path.join(COMP, 'component.json')) && fs.existsSync(path.join(COMP, 'component.zip')), '用 --component 指定第二期组件目录（或加 --real-openx 走真实内源）');
    manifest = JSON.parse(fs.readFileSync(path.join(COMP, 'component.json'), 'utf8'));
    devVersion = manifest.version;
    manifest.version = String(manifest.version).replace(/-.*$/, '');   // 开发版 1.0.0-dev → 1.0.0（只改清单文字，zip 与哈希不变）
    const archive = fs.readFileSync(path.join(COMP, 'component.zip'));
    src = await fakeSource({ 'component.json': Buffer.from(j(manifest)), 'component.zip': archive });
  }
  const packaged = Boolean(EXE && fs.existsSync(path.join(path.dirname(EXE), 'resources', 'app.asar')));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-m2-e2e-')), dataDir = path.join(root, 'data');
  const home = path.join(root, 'home');
  for (const dir of [dataDir, out, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'empty')]) fs.mkdirSync(dir, { recursive: true });
  // 隔离用户目录与工作根（同模板库 e2e）：测试只写本次临时目录，不碰本机真实的 PPT 工作目录和 Hub 数据。
  const isolate = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    AI_HUB_CODEAGENT_COMMAND: path.join(__dirname, 'fixtures/help-ask-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'empty'),
    HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '',
  };
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: true, forum: false }));
  fs.mkdirSync(path.join(dataDir, 'company-assistant'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'company-assistant', 'settings.json'), j({ ppt: { workDir: path.join(root, 'ppt-work') } }));
  fs.mkdirSync(path.join(root, 'ppt-work'), { recursive: true });
  const welinkStub = path.join(root, 'welink-disabled.js');
  fs.writeFileSync(welinkStub, 'process.stdout.write(JSON.stringify({ authenticated: false, loggedIn: false }));');
  const result = { provenance: [
    EXE ? `程序=${EXE}（${packaged ? '安装包，跑的是 resources/app.asar 里的代码' : '目录里没有 app.asar，跑的是 --entry 指向的源码'}）` : '程序=源码树 + 本仓库的 Electron',
    '真实隔离Hub/CDP鼠标，全新数据目录；下载、核验、换目录、素材列表为真实主进程',
    REAL ? '内源=真实公司内源（程序自带清单）' : `内源=本机文件服务替身；组件 v${devVersion}${devVersion !== manifest.version ? `（开发版，清单版本号改写为 ${manifest.version}，zip 字节不变）` : ''}`,
  ].join('；'), root, checks: [], shots: [] };
  let hub, c;
  const wait = async (expr, label, timeout = 30000) => { const end = Date.now() + timeout; while (Date.now() < end) { if (await c.eval(expr)) return; await sleep(150); } throw new Error('timeout: ' + label); };
  const click = async selector => { const r = await c.eval(`(()=>{const e=document.querySelector(${j(selector)});if(!e)throw new Error('missing selector '+${j(selector)});const b=e.getBoundingClientRect();return{x:b.x+b.width/2,y:b.y+b.height/2}})()`); await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...r, button: 'left', clickCount: 1 }); await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...r, button: 'left', clickCount: 1 }); };
  const text = selector => c.eval(`document.querySelector(${j(selector)})?.textContent||''`);
  const row = () => c.eval('document.querySelector("[data-pptm-m2]")?.dataset.pptmM2||""');
  const shot = async name => { const image = await c.send('Page.captureScreenshot', { format: 'png' }); const target = path.join(out, `ppt-materials2-${name}${process.env.PPT_M2_SHOT_SUFFIX || ''}.png`); fs.writeFileSync(target, Buffer.from(image.data, 'base64')); result.shots.push(target); };
  try {
    hub = await launchIsolatedHub({ dataDir, port: await port(), windowMode: 'hidden', label: 'ppt-materials2', ...(EXE ? { executablePath: EXE, cwd: path.dirname(EXE), ...(arg('--entry') ? { entryPath: path.resolve(arg('--entry')) } : {}) } : {}), extraEnv: { ...isolate,
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', HUB_SESSION_SEARCH_CLAUDE_ROOTS: path.join(root, 'none'), CLAUDE_HUB_WELINK_CLI: welinkStub, PPTX_FINDER_DATA_DIR: path.join(root, 'pptx-finder'),
      // 测试情形：把下载源换成本机服务（内源不生效），第二期从本机「内源替身」下载。真实内源时不设，走程序默认的内源。
      ...(REAL ? {} : { AI_HUB_UPDATE_SOURCES: src.url, AI_HUB_PPT_MATERIALS2_SOURCES: src.url }),
      // 用安装包跑时不让程序在测试中途自己检查并安装更新（会改写安装目录）。
      ...(EXE ? { AI_HUB_UPDATE_STARTUP_DELAY_MS: String(24 * 3600 * 1000) } : {}) } });
    if (EXE) await require('./helpers/isolation-guard').guardIsolatedHub(hub, root);   // 用到生产数据目录就只结束这个进程并报错
    for (let i = 0; !c; i++) { try { c = await connectFirstPage(hub, ...(EXE ? [target => /index\.html/.test(target.url), { waitMainMs: 15000 }] : [])); } catch (error) { if (!EXE || i >= 8) throw error; await sleep(3000); } }
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    if (REAL) {
      // 真实内源：期望的版本和条数以程序自带清单为准
      const s0 = await c.eval(`ipcRenderer.invoke('company-assistant:ppt-materials2-status')`);
      assert.ok(s0 && s0.latest && s0.count, '程序里没有第二期清单（这个包没带第二期入口？）');
      manifest = { version: s0.latest, items: s0.count };
      result.checks.push(`程序自带清单：v${s0.latest} · ${s0.count} 条 · 约 ${s0.sizeMb} MB`);
    }
    await wait('!!document.getElementById("btn-company-ppt")', 'PPT nav'); await click('#btn-company-ppt');
    await wait('!!document.querySelector("[data-ppt-tab=materials]")', 'materials tab');
    await click('[data-ppt-tab="materials"]');
    await wait('!!document.querySelector("[data-pptm=packs]")', 'packs button');

    // 1) 管理来源：第二期一行（未装）
    // 全新用户素材库是空的：顶栏收起，引导卡里也有「管理来源」。点看得见的那个。
    await c.eval('(()=>{const b=[...document.querySelectorAll("[data-pptm=packs]")].find(e=>e.getBoundingClientRect().width>0);b.setAttribute("data-e2e-packs","1");return true})()');
    result.checks.push('素材库为空时入口：' + (await c.eval('document.querySelector("[data-e2e-packs]").closest(".pptm-guide")?"引导卡里的「管理来源」":"顶栏「管理来源」"')));
    await click('[data-e2e-packs]');
    await wait('document.querySelector("[data-pptm-m2]")?.dataset.pptmM2==="idle"', 'm2 idle row');
    const idle = await text('[data-pptm-m2]');
    assert.match(idle, /团队素材库·第二期（可选）/); assert.match(idle, /一键下载第二期（约 1 MB）/);
    await shot('01-not-installed');
    result.checks.push('素材来源管理：多一行「' + idle.replace(/\s+/g, ' ').trim() + '」');

    if (REAL) {
      // 真实内源：一键下载 → 下载中（来得及就截图）→ 装好
      await c.eval('(()=>{window.__m2seq=[];let last="";window.__m2timer=setInterval(()=>{const v=document.querySelector("[data-pptm-m2]")?.dataset.pptmM2||"";if(v!==last){window.__m2seq.push(v);last=v}},25);return true})()');
      await click('[data-pptm="m2-install"]');
      const t0 = Date.now();
      await wait('["running","error","installed"].includes(document.querySelector("[data-pptm-m2]")?.dataset.pptmM2)', 'click feedback', 3000);
      result.checks.push(`点击后 ${Date.now() - t0} ms 内出现进行中/结果`);
      if (await row() === 'running') { await shot('03-downloading'); result.checks.push('下载中：' + (await text('[data-pptm-m2]')).replace(/\s+/g, ' ').slice(0, 120)); }
      else result.checks.push('下载太快，没来得及截「下载中」');
      await wait('["installed","error"].includes(document.querySelector("[data-pptm-m2]")?.dataset.pptmM2)', 'installed or error', 180000);
      if (await row() === 'error') { await shot('02-download-failed'); throw new Error('真实内源下载失败：' + (await text('[data-pptm-m2]')).replace(/\s+/g, ' ')); }
      const seq = await c.eval('(clearInterval(window.__m2timer),window.__m2seq)');
      assert.ok(!seq.slice(seq.indexOf('running')).includes('idle'), '开始下载后闪回过「未下载」：' + seq.join(' → '));
      result.checks.push('状态序列：' + seq.join(' → '));
    } else {
    // 2) 失败 → 人话原因 + 重试
    src.ctl.fail = true;
    await click('[data-pptm="m2-install"]');
    const t0 = Date.now();
    await wait('["running","error"].includes(document.querySelector("[data-pptm-m2]")?.dataset.pptmM2)', 'click feedback', 3000);
    result.checks.push(`点击后 ${Date.now() - t0} ms 内出现进行中/结果`);
    await wait('document.querySelector("[data-pptm-m2]")?.dataset.pptmM2==="error"', 'download error', 60000);
    const err = await text('[data-pptm-m2]');
    assert.match(err, /没下成：第二期素材库下载失败/); assert.match(err, /重试/);
    await shot('02-download-failed');
    result.checks.push('下载失败：显示「没下成：' + err.replace(/.*没下成：/, '').replace(/重试$/, '').slice(0, 60) + '…」和【重试】');

    // 3) 重试 → 进度（百分比、已用秒数在走、取消按钮）
    src.ctl.fail = false;
    await click('[data-pptm-m2="error"] [data-pptm="m2-install"]');
    await wait('!!document.querySelector("[data-pptm-m2=running] .dlp")', 'progress bar', 5000);
    assert.ok(await c.eval('!!document.querySelector("[data-pptm-m2=running] [data-pptm=m2-cancel]:not([disabled])")'), '下载中有可点的「取消」');
    await wait('/已用 [1-9]/.test(document.querySelector("[data-pptm-m2=running] .dlp-elapsed")?.textContent||"")', 'elapsed shown', 8000);
    const elapsed = () => c.eval('document.querySelector("[data-pptm-m2=running] .dlp-elapsed")?.textContent||""');
    const el1 = await elapsed();
    await sleep(1600);
    assert.equal(await row(), 'running', '1.6 秒后仍在下载（替身慢速给包）');
    const el2 = await elapsed();
    assert.ok(el1 && el2 && el1 !== el2, `下载中已用秒数没走：${el1} → ${el2}`);
    result.checks.push(`下载中已用秒数在走：「${el1.trim()}」→「${el2.trim()}」`);
    await wait('/%/.test(document.querySelector("[data-pptm-m2=running] .dlp-pct")?.textContent||"")', 'percent', 10000);
    assert.equal(await row(), 'running');
    await shot('03-downloading');
    result.checks.push('下载中：' + (await text('[data-pptm-m2]')).replace(/\s+/g, ' ').slice(0, 90));

    // 3b) 切到别的页签再切回来：进度还在、已用秒数接着走
    await click('[data-ppt-tab="find"]');
    await sleep(1200);
    await click('[data-ppt-tab="materials"]');
    await wait('!!document.querySelector("[data-pptm-m2=running] .dlp-elapsed")', 'running after tab back', 5000);
    const el3 = await elapsed();
    await sleep(1300);
    assert.equal(await row(), 'running', '切回来后仍在下载');
    const el4 = await elapsed();
    assert.ok(el3 !== el4, `切回来后已用秒数停住了：${el3} → ${el4}`);
    result.checks.push(`切到「找页」再切回：已用秒数接着走「${el3.trim()}」→「${el4.trim()}」`);

    // 3c) 取消：按钮立刻变「正在取消…」且不被重画复原，随后落到未下载
    await click('[data-pptm="m2-cancel"]');
    await wait('/正在取消/.test(document.querySelector("[data-pptm=m2-cancel]")?.textContent||"") || document.querySelector("[data-pptm-m2]")?.dataset.pptmM2==="idle"', 'cancelling', 2000);
    if (await row() === 'running') {
      await sleep(400);
      if (await row() === 'running') assert.ok(await c.eval('(()=>{const b=document.querySelector("[data-pptm=m2-cancel]");return b.disabled&&/正在取消/.test(b.textContent)})()'), '重画后仍是「正在取消…」');
    }
    await wait('document.querySelector("[data-pptm-m2]")?.dataset.pptmM2==="idle"', 'cancelled to idle', 30000);
    result.checks.push('点「取消」：按钮变「正在取消…」不被复原，随后回到「未下载」');

    // 4) 再下一次直到装好：整个过程中不闪回「未下载」
    await c.eval('(()=>{window.__m2seq=[];let last="";window.__m2timer=setInterval(()=>{const v=document.querySelector("[data-pptm-m2]")?.dataset.pptmM2||"";if(v!==last){window.__m2seq.push(v);last=v}},25);return true})()');
    await click('[data-pptm="m2-install"]');
    await wait('document.querySelector("[data-pptm-m2]")?.dataset.pptmM2==="installed"', 'installed row', 90000);
    const seq = await c.eval('(clearInterval(window.__m2timer),window.__m2seq)');
    assert.equal(seq.at(-1), 'installed', '状态序列：' + seq.join(' → '));
    assert.ok(!seq.slice(seq.indexOf('running')).includes('idle'), '开始下载后闪回过「未下载」：' + seq.join(' → '));
    result.checks.push('第二次下载状态序列：' + seq.join(' → ') + '（中途不闪回「未下载」）');
    }
    const done = await text('[data-pptm-m2]');
    assert.match(done, new RegExp(`已装 v${manifest.version.replace(/\./g, '\\.')} · ${manifest.items} 条`));
    const modal = await c.eval('(()=>{const m=document.querySelector(".pptm-packs-modal").getBoundingClientRect();return{bottom:m.bottom,h:innerHeight}})()');
    assert.ok(modal.bottom <= modal.h, `来源管理弹窗超出一屏：${modal.bottom} > ${modal.h}`);
    await shot('04-installed');
    result.checks.push('装好：「' + done.replace(/\s+/g, ' ').trim() + '」，弹窗在一屏内');
    const st = await c.eval(`ipcRenderer.invoke('company-assistant:ppt-materials2-status')`);
    assert.deepEqual(st.installed, { version: manifest.version, count: manifest.items });
    assert.ok(fs.existsSync(path.join(root, 'ppt-work', 'ppt-team-materials2', 'installed.json')), '装进了本次临时的 PPT 工作目录');
    assert.ok(!fs.existsSync(path.join(root, 'ppt-work', 'ppt-team-materials')), '第一期目录没被碰');

    // 4) 列表自动刷新：关掉弹窗，网格里就是第二期素材（按综合分）
    await click('[data-pptm="pop-close"]');
    await wait('document.querySelectorAll(".pptm-card").length>0', 'grid filled', 15000);
    const list = await c.eval(`ipcRenderer.invoke('company-assistant:ppt-materials',{limit:5})`);
    const builtinCount = list.library?.builtinIcons?.count || 0;
    assert.equal(list.total, manifest.items + builtinCount);
    const scores = list.items.map(i => i.score);
    assert.ok(scores.every((s, i) => i === 0 || scores[i - 1] >= s), '按综合分降序：' + scores.join(','));
    assert.ok(list.items.every(i => i.source === 'team2' && typeof i.score === 'number' && i.role), '带 score、role');
    // 一屏：素材页不出现纵向滚动，网格卡片都在网格可见区域内
    const one = await c.eval(`(()=>{const s=document.querySelector('#company-ppt-page .pptw-scroll'),d=document.scrollingElement,g=document.querySelector('[data-pptm-grid]'),gb=g.getBoundingClientRect();return{page:s?s.scrollHeight-s.clientHeight:0,doc:d.scrollHeight-d.clientHeight,outside:[...g.querySelectorAll('.pptm-card')].filter(x=>x.getBoundingClientRect().bottom>gb.bottom+1).length}})()`);
    assert.ok(one.page <= 1 && one.doc <= 1, `素材页出现纵向滚动 ${one.page}/${one.doc}px`);
    assert.equal(one.outside, 0, '有卡片超出一屏');
    await sleep(1500);
    await shot('05-list-refreshed');
    result.checks.push(`列表自动刷新：共 ${list.total} 条，前 5 条综合分 ${scores.join(' / ')}，来源「团队素材库·第二期」`);
    result.ok = true;
  } catch (error) {
    result.ok = false; result.error = error.stack || error.message;
    try { await shot('99-failure'); result.debug = await c.eval('({row:document.querySelector("[data-pptm-m2]")?.outerHTML?.slice(0,600),pop:!document.querySelector("[data-pptm-pop]")?.hidden})'); } catch { /* 窗口已关 */ }
  } finally {
    try { if (c) c.close(); } catch { /* 已断开 */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    if (src) await src.close();
    // 用安装包跑、成功且没要求保留时删掉本次隔离目录（只删本次 mkdtemp 建的目录）；失败保留给排查。
    if (result.ok && EXE && !KEEP) { try { fs.rmSync(root, { recursive: true, force: true }); result.cleaned = true; } catch (error) { result.cleaned = false; result.cleanError = error.message; } }
    fs.writeFileSync(path.join(out, `ppt-materials2-result${process.env.PPT_M2_SHOT_SUFFIX || ''}.json`), JSON.stringify(result, null, 1));
    console.log(JSON.stringify({ ok: result.ok, checks: result.checks, error: result.error, debug: result.debug, shots: result.shots.length }, null, 1));
    process.exitCode = result.ok ? 0 : 1;
  }
}
main();
