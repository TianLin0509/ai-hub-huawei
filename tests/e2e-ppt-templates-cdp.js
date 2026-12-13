'use strict';
// 做页「模板库」与「帮我挑模板」端到端（2026-12-12）：真实隔离 Hub（后台无窗）+ CDP 鼠标点击，全新用户（没装模板库、没配模型）。
// 真实：主进程下载 → 逐文件核验 → 换目录、做页列表、框架示意与生成（做页引擎）。
// 替身：内源换成本机文件服务（模拟慢速下载与一次失败，不连真内源）；「模型提交页面说明」与「公司模型挑模板」的回包是夹具。
// 用法：node tests/e2e-ppt-templates-cdp.js --src <模板库源目录>；截图写到 PPT_TPL_UI_OUT（默认 artifacts/ppt-templates-<时间>）。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { build } = require('../scripts/build-ppt-templates');
const j = JSON.stringify, sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const port = () => new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const p = server.address().port; server.close(() => resolve(p)); }); });
const argSrc = process.argv.indexOf('--src');
const SRC = argSrc > 0 ? process.argv[argSrc + 1] : process.env.PPT_TPL_SRC;
const out = process.env.PPT_TPL_UI_OUT || path.resolve(__dirname, '../artifacts', `ppt-templates-${Date.now()}`);

// 本机「内源」替身：fail=true 时包下载返回 503；slow=true 时按 32 KB / 50 ms 慢慢给（看得到进度）。
async function fakeSource(files) {
  const ctl = { fail: false, slow: true, hits: [] };
  const server = http.createServer(async (req, res) => {
    const name = req.url.replace(/^\//, '').split('?')[0];
    ctl.hits.push(name);
    const body = files[name];
    if (!body || (ctl.fail && name === 'component.zip')) { res.writeHead(ctl.fail ? 503 : 404); res.end(); return; }
    res.writeHead(200, { 'content-length': body.length, 'content-type': 'application/octet-stream' });
    if (!ctl.slow || name !== 'component.zip') { res.end(body); return; }
    for (let i = 0; i < body.length; i += 16384) { if (res.destroyed) return; res.write(body.subarray(i, i + 16384)); await sleep(50); }
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { ctl, url: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise(resolve => server.close(resolve)) };
}

async function main() {
  assert.ok(SRC && fs.existsSync(path.join(SRC, 'index.json')), '用 --src 指定模板库源目录');
  const { manifest, archive } = build({ src: SRC, version: '1.0.0' });
  const src = await fakeSource({ 'component.json': Buffer.from(j(manifest)), 'component.zip': archive });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-tpl-e2e-')), dataDir = path.join(root, 'data');
  const home = path.join(root, 'home');
  for (const dir of [dataDir, out, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'empty')]) fs.mkdirSync(dir, { recursive: true });
  // 隔离用户目录与工作根（同按模板填 e2e）：测试只写本次临时目录，不碰本机真实的 PPT 工作目录和 Hub 数据。
  const isolate = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    AI_HUB_CODEAGENT_COMMAND: path.join(__dirname, 'fixtures/help-ask-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'empty'),
    HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '',
  };
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: true, forum: false }));
  // PPT 工作目录显式放进本次临时目录：不设时会跟着本机 Hub 工作根走，测试产物会落进真实工作目录。
  fs.mkdirSync(path.join(dataDir, 'company-assistant'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'company-assistant', 'settings.json'), j({ ppt: { workDir: path.join(root, 'ppt-work') } }));
  fs.mkdirSync(path.join(root, 'ppt-work'), { recursive: true });
  const welinkStub = path.join(root, 'welink-disabled.js');
  fs.writeFileSync(welinkStub, 'process.stdout.write(JSON.stringify({ authenticated: false, loggedIn: false }));');
  const result = { provenance: '真实隔离Hub/CDP鼠标，全新数据目录；下载、核验、换目录、做页列表、框架示意与生成为真实主进程与引擎；内源=本机文件服务替身；模型提交与公司模型挑模板为夹具', root, checks: [], shots: [] };
  let hub, c;
  const wait = async (expr, label, timeout = 30000) => { const end = Date.now() + timeout; while (Date.now() < end) { if (await c.eval(expr)) return; await sleep(150); } throw new Error('timeout: ' + label); };
  const click = async selector => { const r = await c.eval(`(()=>{const e=document.querySelector(${j(selector)});if(!e)throw new Error('missing selector '+${j(selector)});const b=e.getBoundingClientRect();return{x:b.x+b.width/2,y:b.y+b.height/2}})()`); await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...r, button: 'left', clickCount: 1 }); await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...r, button: 'left', clickCount: 1 }); };
  const text = selector => c.eval(`document.querySelector(${j(selector)})?.textContent||''`);
  const shot = async name => { const image = await c.send('Page.captureScreenshot', { format: 'png' }); const target = path.join(out, `20261212-p4-ui-${name}${process.env.PPT_TPL_SHOT_SUFFIX || ''}.png`); fs.writeFileSync(target, Buffer.from(image.data, 'base64')); result.shots.push(target); };
  const setCat = value => c.eval(`(()=>{const s=document.querySelector('[data-pptk-cat]');s.value=${j(value)};s.dispatchEvent(new Event('change',{bubbles:true}));return s.value})()`);
  const oneScreen = async label => {
    const m = await c.eval(`(()=>{const s=document.querySelector('#company-ppt-page .pptw-scroll'),d=document.scrollingElement;const cols=[...document.querySelectorAll('.pptk-left,.pptk-main,.pptk-side')].map(e=>e.scrollHeight-e.clientHeight);return{page:s?s.scrollHeight-s.clientHeight:0,doc:d.scrollHeight-d.clientHeight,cols}})()`);
    assert.ok(m.page <= 1 && m.doc <= 1, `${label}：页面出现纵向滚动 ${m.page}/${m.doc}px`);
    m.cols.forEach((over, i) => assert.ok(over <= 1, `${label}：第 ${i + 1} 栏内容超出 ${over}px`));
  };
  try {
    hub = await launchIsolatedHub({ dataDir, port: await port(), windowMode: 'hidden', label: 'ppt-templates', extraEnv: { ...isolate,
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', HUB_SESSION_SEARCH_CLAUDE_ROOTS: path.join(root, 'none'), CLAUDE_HUB_WELINK_CLI: welinkStub, PPTX_FINDER_DATA_DIR: path.join(root, 'pptx-finder'),
      // 测试情形：把下载源换成本机服务（内源不生效），模板库从本机「内源替身」下载。
      AI_HUB_UPDATE_SOURCES: src.url, AI_HUB_PPT_TEMPLATES_SOURCES: src.url } });
    c = await connectFirstPage(hub); await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait('!!document.getElementById("btn-company-ppt")', 'PPT nav'); await click('#btn-company-ppt');
    await wait('!!document.querySelector("[data-ppt-tab=make]")', 'make tab');
    await click('[data-ppt-tab="make"]');
    await wait('!!document.querySelector(".pptk-slide svg") && !document.querySelector(".pptk-busy")', 'first example');

    // 1) 内置框架照旧：「全部」只列内置；下拉里多一组模板库（未下载）
    const opts = await c.eval('[...document.querySelectorAll("[data-pptk-cat] option")].map(o=>o.value+"="+o.textContent)');
    assert.match(opts[0], /^=全部 · 23$/, opts.join(' | '));
    assert.ok(opts.some(o => /^lib:=模板库 · 未下载$/.test(o)), opts.join(' | '));
    assert.ok(!(await c.eval('[...document.querySelectorAll(".pptk-sk")].some(b=>b.classList.contains("is-lib"))')), '内置列表里没有混进模板库');
    await shot('00-builtin-unchanged');
    result.checks.push('打开做页：内置「全部 · 23」不变，下拉多一组「模板库 · 未下载」');

    // 2) 选模板库 → 就地一键下载
    await setCat('lib:');
    await wait('document.querySelector("[data-pptt-dl]")?.dataset.ppttDl==="idle"', 'download card');
    assert.match(await text('[data-pptt-dl]'), /一键下载模板库（约 2 MB）/);
    await oneScreen('未下载'); await shot('01-not-installed');
    result.checks.push('选「模板库」：列表区就地给「一键下载模板库（约 2 MB）」，一屏不滚动');

    // 3) 失败 → 人话原因 + 重试
    src.ctl.fail = true;
    await click('[data-pptk="tpl-install"]');
    const t0 = Date.now();
    await wait('["running","error"].includes(document.querySelector("[data-pptt-dl]")?.dataset.ppttDl)', 'click feedback', 3000);
    result.checks.push(`点击后 ${Date.now() - t0} ms 内出现进行中/结果`);
    await wait('document.querySelector("[data-pptt-dl]")?.dataset.ppttDl==="error"', 'download error', 60000);
    const err = await text('[data-pptt-dl]');
    assert.match(err, /没下成：模板库下载失败/); assert.match(err, /重试/);
    await shot('02-download-failed');
    result.checks.push('下载失败：显示「没下成：' + err.replace(/.*没下成：/, '').replace(/重试$/, '').slice(0, 60) + '…」和【重试】');

    // 4) 重试 → 进度 → 装好
    src.ctl.fail = false;
    await click('[data-pptk="tpl-install"]');
    await wait('!!document.querySelector("[data-pptt-dl=running] .dlp")', 'progress bar', 5000);
    await wait('/已用/.test(document.querySelector("[data-pptt-dl=running] .dlp-elapsed")?.textContent||"")', 'elapsed shown', 5000);
    // 下载中「已用 N 秒」在走（审查低-1）
    const el1 = await c.eval('document.querySelector("[data-pptt-dl=running] .dlp-elapsed")?.textContent||""');
    await sleep(1600);
    const el2 = await c.eval('document.querySelector("[data-pptt-dl=running] .dlp-elapsed")?.textContent');
    assert.notEqual(el1, el2, `下载中已用秒数没走：${el1} → ${el2}`);
    result.checks.push(`下载中已用秒数在走：「${el1.trim()}」→「${el2.trim()}」`);
    await wait('/%/.test(document.querySelector("[data-pptt-dl=running] .dlp-pct")?.textContent||"")', 'percent', 10000).catch(() => {});
    await shot('03-downloading');
    const prog = await text('[data-pptt-dl=running] .dlp');
    result.checks.push('下载中：' + prog.replace(/\s+/g, ' ').slice(0, 80));
    await wait('!document.querySelector("[data-pptt-dl]") && document.querySelectorAll(".pptk-sk.is-lib").length>0', 'installed list', 60000);
    const opts2 = await c.eval('[...document.querySelectorAll("[data-pptk-cat] option")].map(o=>o.textContent)');
    assert.ok(opts2.includes('模板库 · 全部 · 27'), opts2.join(' | '));
    assert.ok(await c.eval('[...document.querySelectorAll(".pptk-sk.is-lib img")].every(i=>i.complete&&i.naturalWidth>0)'), '缩略图都显示出来');
    assert.match(await text('[data-pptk-pager]'), /1 \/ \d/);
    await oneScreen('已装'); await shot('04-installed-list');
    result.checks.push(`装好：下拉出现「模板库 · 全部 · 27」与 ${opts2.filter(o => o.startsWith('模板库 · ') && !o.includes('全部')).length} 个分类，列表带缩略图、分页「${(await text('[data-pptk-pager]')).trim()}」`);
    const installedDir = await c.eval(`ipcRenderer.invoke('company-assistant:ppt-templates-status')`);
    assert.deepEqual(installedDir.installed, { version: '1.0.0', count: 27 });
    assert.ok(fs.existsSync(path.join(root, 'ppt-work', 'ppt-templates', 'installed.json')), '装进了本次临时的 PPT 工作目录');

    // 5) 选一个库模板 → 中间显示示意
    await setCat('lib:问题与价值');
    await wait('[...document.querySelectorAll(".pptk-sk.is-lib")].some(b=>b.dataset.id==="R05")', 'R05 row');
    await click('.pptk-sk[data-id="R05"]');
    await wait('document.querySelector(".pptk-sk.on")?.dataset.id==="R05" && !!document.querySelector(".pptk-slide svg") && !document.querySelector(".pptk-busy") && /原因分析页/.test(document.querySelector("[data-pptk-cap]")?.textContent||"")', 'R05 example', 30000);
    await oneScreen('库模板示意'); await shot('05-lib-template-example');
    result.checks.push('选中 R05：中间显示「框架示意 · 原因分析页…」（做页引擎现画）');

    // 6) 生成这一页（模型提交是夹具：把库模板的页面说明换上用户内容，经真实 ppt-make-render 生成）
    await c.eval(`(()=>{const invoke=ipcRenderer.invoke.bind(ipcRenderer);window.__tplRestore=()=>{ipcRenderer.invoke=invoke};window.__tplCalls=[];
      ipcRenderer.invoke=async(ch,a)=>{const name=ch.replace('company-assistant:','');
        if(name==='ppt-make-start'){window.__tplCalls.push([name,a]);const sk=(await invoke('company-assistant:ppt-make-skeletons')).skeletons.find(s=>s.id===a.skeletonId);const spec=JSON.parse(JSON.stringify(sk.spec));spec.title='上月故障变多：主要矛盾在配置变更';return invoke('company-assistant:ppt-make-render',{spec,skeletonId:a.skeletonId})}
        return invoke(ch,a)}})()`);
    await c.eval(`(()=>{const t=document.querySelector('[data-pptk-brief]');t.value='上月故障变多：配置变更占一半，硬件老化占两成，其余是外部依赖和误操作';t.dispatchEvent(new Event('input',{bubbles:true}))})()`);
    await click('[data-pptk="start"]');
    await wait('/生成成品/.test(document.querySelector("[data-pptk-cap]")?.textContent||"") && !document.querySelector(".pptk-busy")', 'generated', 30000);
    const call0 = await c.eval('window.__tplCalls[0]');
    assert.equal(call0[1].skeletonId, 'R05');
    await oneScreen('生成'); await shot('06-lib-template-generated');
    result.checks.push('生成这一页：用 R05 出成品（模型提交为夹具，生成走真实主进程引擎）');
    await c.eval('window.__tplRestore()');

    // 7) 帮我挑模板：先失败 → 重试 → 3 个并排 → 点一个
    await c.eval(`(()=>{const invoke=ipcRenderer.invoke.bind(ipcRenderer);window.__tplRestore=()=>{ipcRenderer.invoke=invoke};window.__pick={n:0,args:[]};
      ipcRenderer.invoke=async(ch,a)=>{const name=ch.replace('company-assistant:','');
        if(name==='ppt-templates-pick'){window.__pick.n++;window.__pick.args.push(a);await new Promise(r=>setTimeout(r,window.__pick.n===1?9000:3200));
          if(window.__pick.n===1)return{ok:false,error:'公司模型这次没答上（等了 45 秒没回），点「重试」再试一次'};
          return{ok:true,model:'夹具模型',exact:true,note:'',picks:[{id:'R05',why:'有痛点排序，能突出配置变更这个主要矛盾',name:'原因分析页：痛点排序加两张痛点卡',category:'问题与价值',library:true,preview:(await invoke('company-assistant:ppt-make-skeletons')).skeletons.find(s=>s.id==='R05').preview},{id:'U04',why:'四类原因各占一格，并列讲',name:'四宫格页：二乘二面板',category:'通用',library:true,preview:(await invoke('company-assistant:ppt-make-skeletons')).skeletons.find(s=>s.id==='U04').preview},{id:'cause-analysis',why:'原因到对策一条线',name:(await invoke('company-assistant:ppt-make-skeletons')).skeletons.find(s=>s.id==='cause-analysis').name,category:'现状与问题',library:false,preview:''}]}}
        return invoke(ch,a)}})()`);
    await click('[data-pptk="tpl-pick"]');
    const t1 = Date.now();
    await wait('!!document.querySelector("[data-pptt-pick=running]")', 'pick running', 2000);
    result.checks.push(`点「帮我挑模板」后 ${Date.now() - t1} ms 弹出进行中`);
    assert.match(await text('[data-pptk="tpl-pick"]'), /正在挑/);
    await wait('/正在第 2 步：公司模型挑选（已用 2 秒）/.test(document.querySelector("[data-pptt-pick=running]")?.textContent||"")', 'step text after 2s', 4000);
    await shot('07-pick-running');
    // 进行中关窗 → 按钮仍可点（不禁用）→ 再点弹窗回来、仍在进行，且没有重复问模型（审查中-4）
    await click('[data-pptk="pop-close"]');
    await wait('document.querySelector("[data-pptk-pop]").hidden', 'pick pop closed', 3000);
    const btn = await c.eval('(()=>{const b=document.querySelector("[data-pptk=tpl-pick]");return {text:b.textContent,disabled:b.disabled}})()');
    assert.equal(btn.disabled, false); assert.match(btn.text, /正在挑/);
    await click('[data-pptk="tpl-pick"]');
    await wait('!!document.querySelector("[data-pptt-pick=running]") && !document.querySelector("[data-pptk-pop]").hidden', 'pick reopened', 3000);
    assert.equal(await c.eval('window.__pick.n'), 1, '重开进度窗没有重复问模型');
    await shot('07b-pick-reopened');
    result.checks.push('挑模板进行中关窗后，按钮显示「' + btn.text + '」且可点，再点弹窗回到进行中，没有重复请求');
    await wait('!!document.querySelector("[data-pptt-pick=error]")', 'pick error', 15000);
    assert.match(await text('[data-pptt-pick=error]'), /没挑成：公司模型这次没答上.*重试/);
    await shot('08-pick-failed');
    await click('[data-pptk="tpl-pick-retry"]');
    await wait('!!document.querySelector("[data-pptt-pick=done]") && document.querySelectorAll(".pptt-card").length===3', 'pick done', 15000);
    await wait('document.querySelectorAll(".pptt-thumb img, .pptt-thumb svg").length===3', 'three thumbs', 20000);
    assert.deepEqual(await c.eval('[...document.querySelectorAll(".pptt-card")].map(b=>b.dataset.id)'), ['R05', 'U04', 'cause-analysis']);
    assert.equal((await c.eval('window.__pick.args[1].brief')).slice(0, 6), '上月故障变多');
    await shot('09-pick-three');
    result.checks.push('挑模板：失败给人话 +【重试】；重试后 3 张并排（2 张库模板预览图 + 1 张内置框架现画示意），各带一句理由');
    await click('.pptt-card[data-id="U04"]');
    await wait('document.querySelector(".pptk-sk.on")?.dataset.id==="U04" && document.querySelector("[data-pptk-pop]").hidden && !document.querySelector(".pptk-busy") && /四宫格页/.test(document.querySelector("[data-pptk-cap]")?.textContent||"")', 'chosen U04', 30000);
    assert.equal(await c.eval('document.querySelector("[data-pptk-cat]").value'), 'lib:');
    assert.match(await c.eval('document.querySelector("[data-pptk-brief]").value'), /上月故障变多/, '内容还在');
    await oneScreen('选中候选'); await shot('10-pick-chosen');
    result.checks.push('点 U04：弹窗关闭、左栏切到模板库并选中 U04、中间显示示意，内容框文字保留');
    await c.eval('window.__tplRestore()');
    result.ok = true;
  } catch (error) {
    result.ok = false; result.error = error.stack || error.message;
    try { await shot('99-failure'); result.debug = await c.eval('({cat:document.querySelector("[data-pptk-cat]")?.value,on:document.querySelector(".pptk-sk.on")?.dataset.id,ids:[...document.querySelectorAll(".pptk-sk")].map(b=>b.dataset.id),pager:document.querySelector("[data-pptk-pager]")?.textContent,popHidden:document.querySelector("[data-pptk-pop]")?.hidden,busy:!!document.querySelector(".pptk-busy"),cap:document.querySelector("[data-pptk-cap]")?.textContent})'); } catch { /* 窗口已关 */ }
  } finally {
    try { if (c) c.close(); } catch { /* 已断开 */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    await src.close();
    fs.writeFileSync(path.join(out, '20261212-p4-ui-result.json'), JSON.stringify(result, null, 1));
    console.log(JSON.stringify({ ok: result.ok, checks: result.checks, error: result.error, debug: result.debug, shots: result.shots.length }, null, 1));
    process.exitCode = result.ok ? 0 : 1;
  }
}
main();
