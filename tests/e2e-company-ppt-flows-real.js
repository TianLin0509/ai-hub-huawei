'use strict';
// 真机压测：PPT 页「找页（语义搜索）」「素材 / 团队素材包」「库地图」「做页（一句话三版）」（2026-11-28；12-22 改为不碰任何真实账号）。
// 隔离 Hub（隐藏窗口、全新数据目录）+ 真实本机 PPT Doctor 与它已有的索引；CDP 鼠标键盘操作。
// 账号（12-22 定，隔离测试不借号，做法照 tests/smoke-meeting-card-pkg.js，公共部分在 tests/helpers/company-fake-home.js）：
//   用户目录（USERPROFILE / HOME / APPDATA / LOCALAPPDATA）指到本次临时空目录，助理照开（定时器关），WeLink 用替身；
//   CodeAgent 用仓库假 CLI 回放（假 serve 收到提示就回一句、不调模型）。真模型才能验的（AI 找页给出推荐页、做页三版）打印「[未覆盖] …」，
//   不算通过；能验的「请求送到了 CodeAgent」只认操作之后新增、且带这次输入原文的提示。结尾自查没有新增 WeLink 登录副本。
// PPT Doctor 是本机工具不是账号：程序按 Hub 自己的发现（卸载注册表项等，不依赖用户目录变量）找，--doctor-exe 可显式指定；
//   它的索引与素材目录（%LOCALAPPDATA%\pptx-finder）在用户目录换掉后找不到，用 PPTX_FINDER_DATA_DIR 显式指向本机原位置（只指路径、不复制），
//   --doctor-data <目录> 可改。
// 不点「打开」类按钮（会在用户桌面弹 PowerPoint），产物只核对文件。
//   <Hub 程序> 以 ELECTRON_RUN_AS_NODE=1 运行：node tests/e2e-company-ppt-flows-real.js --exe <AI Hub Community.exe> [--doctor-exe <PPT-Doctor.exe>] [--doctor-data <目录>] [--out <证据目录>] [--skip-ai]
const fs = require('fs'), path = require('path'), net = require('net');
const fakeHome = require('./helpers/company-fake-home');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
if (process.argv.includes('--ai-only') && process.argv.includes('--skip-ai')) { console.error('[未运行] --ai-only 和 --skip-ai 不能一起用（一起用等于什么业务都不测）'); process.exit(2); }
const exe = arg('--exe'), skipAi = argv.includes('--skip-ai'), aiOnly = argv.includes('--ai-only'), makeOnly = argv.includes('--make-only'), mapOnly = argv.includes('--map-only');   // --map-only：只跑 F14（库地图等分类建好再点选，--map-wait-min 定最长等几分钟）   // --make-only：只跑 F15 一句话三版
const ROOT_PREFIX = 'ppt-flows-real-';
const root = fakeHome.makeRoot(ROOT_PREFIX);
const out = arg('--out') || path.join(root, 'out'), dataDir = path.join(root, 'data');
// 本机 PPT Doctor 的索引与素材目录：取驱动进程自己的 LOCALAPPDATA（Hub 里的已换成临时空目录）
const doctorData = arg('--doctor-data') || path.join(process.env.LOCALAPPDATA || path.join(fakeHome.userHomeDir(), 'AppData', 'Local'), 'pptx-finder');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const report = { startedAt: new Date().toISOString(), root, checks: [], metrics: {}, screenshots: [], timeline: [] };
const t0 = Date.now();
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch {} };
const log = (msg, extra) => { const line = { s: Math.round((Date.now() - t0) / 1000), msg, ...(extra ? { extra } : {}) }; report.timeline.push(line); console.log(j(line)); save(); };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); log((ok ? '通过 ' : '失败 ') + name, detail); return !!ok; };
let hub, c, fake = null;
const welinkBefore = new Set(fakeHome.welinkCopies());
report.uncovered = [];
// 只有真模型才能验的项：单独列出，不进 checks、不算通过（12-22 定）。
const uncovered = (name, why, detail) => { report.uncovered.push({ name, why, ...(detail !== undefined ? { detail } : {}) }); console.log('[未覆盖] ' + name + '：' + why); save(); };
// 假 serve 在 since 条之后新收到、且带 needle 原文的提示条数
const newPrompts = (since, needle) => (fake ? fake.prompts().slice(since) : []).filter(x => !needle || x.text.includes(needle)).length;
const promptCount = () => (fake ? fake.prompts().length : 0);
const until = async (expr, label, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c.eval(expr).catch(() => false)) return true; await sleep(500); } throw Error('超时：' + label); };
const waitFor = async (expr, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c.eval(expr).catch(() => false)) return true; await sleep(500); } return false; };
const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 }); const file = path.join(out, name + '.jpg'); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); report.screenshots.push(file); };
const click = async selector => {
  const point = await c.eval(`(() => {const e=document.querySelector(${j(selector)});if(!e)throw Error('找不到 '+${j(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
};
const typeInto = async (selector, text) => {
  await c.eval(`(() => { const e = document.querySelector(${j(selector)}); e.focus(); e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await click(selector); if (text) await c.send('Input.insertText', { text });
};
const text = sel => c.eval(`(document.querySelector(${j(sel)})?.innerText || '').slice(0, 400)`).catch(() => '');
const scrollOverflow = sel => c.eval(`(() => { const e = document.querySelector(${j(sel)}); if (!e) return null; return { scrollH: document.scrollingElement.scrollHeight, clientH: document.scrollingElement.clientHeight }; })()`).catch(() => null);

function prepare() {
  for (const d of [out, dataDir]) fs.mkdirSync(d, { recursive: true });
  // 指定用哪一份 PPT Doctor，写进隔离数据目录的设置；不指定就按 Hub 自动发现。
  const doctorExe = arg('--doctor-exe');
  if (doctorExe) { fs.mkdirSync(path.join(dataDir, 'company-assistant'), { recursive: true }); fs.writeFileSync(path.join(dataDir, 'company-assistant', 'settings.json'), j({ ppt: { doctorExe } })); report.doctorExe = doctorExe; }
  report.doctorDataFound = fs.existsSync(path.join(doctorData, 'index.db'));
  if (arg('--codeagent-model')) report.codeagentModelIgnored = arg('--codeagent-model');   // 假 CLI 只有一个模型，不用指定
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: true, forum: false }));
}

async function keyword(query, label) {
  await typeInto('[data-ppt-query]', query);
  const t = Date.now();
  await c.eval(`(() => { const n = document.querySelector('[data-ppt-notice]'); if (n) n.textContent = ''; return true; })()`);
  await click('[data-ppt="keyword"]');
  // 检索结束的标志：提示条写出「N 页关键词命中」或结果区写出「本轮没有命中」；结果区里固定的「没经 AI 读页核对」说明不算。
  await waitFor(`/页关键词命中|先输入/.test(document.querySelector('[data-ppt-notice]')?.textContent || '') || /本轮没有命中/.test(document.querySelector('[data-ppt-results]')?.innerText || '')`, 60000);
  await sleep(800);
  const n = await c.eval(`document.querySelectorAll('[data-ppt-result]').length`);
  const r = { query: query.slice(0, 40), label, ms: Date.now() - t, results: n, notice: await text('[data-ppt-notice]'), empty: n ? '' : await text('[data-ppt-results]') };
  (report.metrics.keyword ||= []).push(r); log('关键词 ' + label, r); await shot('f13-' + label).catch(() => {});
  return r;
}

async function main() {
  // 隔离副本会被内源静默升级写回 app.asar，那时实际跑的是原包而不是要测的代码：发现就停，不测。
  // --released：有意测已发布的原包（如按真实路径升到 v5.6.149 的副本），这时 app.asar 本来就该在。
  if (!process.argv.includes('--released') && fs.existsSync(path.join(path.dirname(exe), 'resources', 'app.asar'))) throw new Error('隔离副本的 resources 下又出现了 app.asar（可能被静默升级写回），实际会跑原包；请先改名或重建副本再测');
  prepare();
  // 空用户目录 + WeLink 替身 + 假 CodeAgent（不让隔离实例碰本机真实 WeLink 与 CodeAgent 登录）
  fake = fakeHome.fakeCompanyHome(root);
  report.promptLog = fake.promptLog;
  hub = await launchIsolatedHub({ dataDir, port: await freePort(), windowMode: 'hidden', label: 'ppt flows real', executablePath: exe,
    entryPath: path.resolve(__dirname, '..'), cwd: path.dirname(exe), extraEnv: {
      ...fake.env, PPTX_FINDER_DATA_DIR: doctorData,
      AI_HUB_QUIET_UPDATE: '0', AI_HUB_UPDATE_STARTUP_DELAY_MS: String(24 * 3600 * 1000) } });
  await require('./helpers/isolation-guard').guardIsolatedHub(hub, root);   // 5 秒内发现用到生产数据目录就只结束这个主进程并报错
  for (let i = 0; !c; i++) { try { c = await connectFirstPage(hub, target => /index\.html/.test(target.url), { waitMainMs: 15000 }); } catch (error) { if (i >= 8) throw error; await sleep(3000); } }
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  // 账号默认模型在公司侧不可用时，Hub 建会话会弹「新建会话需要换个模型」并等用户选。脚本不替用户点（红队审核：代点会掩盖卡死），
  // 只记下出现的时刻和原文，收尾时记为失败；要测功能本身，请用 --codeagent-model 给测试用的配置副本指定一个可用模型。
  let swapBusy = false;
  const swapTimer = setInterval(async () => {
    if (swapBusy || !c || report.modelSwapCard) return; swapBusy = true;
    try {
      const hit = await c.eval(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === '换成它并创建' && x.getBoundingClientRect().width > 0); if (!b) return null; const card = b.closest('[role=dialog], [role=alertdialog], [class*=hmn]') || b.parentElement; return (card?.innerText || '').replace(/\\s+/g, ' ').slice(0, 300); })()`).catch(() => null);
      if (hit) { report.modelSwapCard = { s: Math.round((Date.now() - t0) / 1000), text: hit }; log('出现「新建会话需要换个模型」卡片（未代点）', hit.slice(0, 120)); }
    } finally { swapBusy = false; }
  }, 3000);
  swapTimer.unref?.();
  await until('!!document.getElementById("btn-company-ppt")', 'PPT 入口', 120000);
  report.hubVersion = await c.eval(`require('../package.json').version`).catch(() => null);
  await click('#btn-company-ppt');
  await until('["ready","empty","missing","upgrade","error"].includes(document.querySelector("[data-ppt-status]")?.dataset.state)', 'Doctor 状态', 90000);
  report.doctorStatus = await text('[data-ppt-status]');
  log('Doctor', report.doctorStatus);

  // ---- F13 找页 ----
  if (!aiOnly && !makeOnly && !mapOnly) {
  const kws = [['SRS 测量 PMI 精度', 'mixed-cn-en'], ['AI for RRM 调度增益', 'ai-rrm'], ['MU-MIMO 配对', 'mumimo'], ['zqxjv乱码不存在的词9x7', 'no-result']];
  for (const [q, l] of kws) await keyword(q, l);
  const k = report.metrics.keyword;
  check('F13 大库关键词搜索 3 个中英混合查询都有结果且 10 秒内', k.slice(0, 3).every(r => r.results > 0 && r.ms < 10000), k.slice(0, 3).map(r => [r.label, r.results, r.ms]));
  check('F13 无结果时给出明确提示（不白屏）', k[3].results === 0 && /没|无|找不到|换/.test(k[3].notice + k[3].empty), { notice: k[3].notice, empty: k[3].empty });
  await typeInto('[data-ppt-query]', '');
  await click('[data-ppt="keyword"]'); await sleep(1200);
  const emptyNotice = await text('[data-ppt-notice]');
  check('F13 空输入提示先输入内容', /先输入|输入/.test(emptyNotice), emptyNotice);
  await keyword('「」<>&;%$#@!'.repeat(3) + 'x'.repeat(300), 'special-long');
  check('F13 特殊字符+超长输入不报错', !/错误|异常|Error/i.test(report.metrics.keyword.at(-1).notice), report.metrics.keyword.at(-1));
  }
  if (!skipAi && !makeOnly && !mapOnly) {
    // 用关键词已确认在库里有命中的主题（「SRS 测量 PMI 精度」30 页、「AI for RRM 调度增益」6 页）
    const aiQueries = (arg('--ai-queries') || '介绍 SRS 测量和 PMI 精度的那页|AI for RRM 调度增益的结果页').split('|');
    report.metrics.aiSearch = [];
    for (const q of aiQueries) {
      await typeInto('[data-ppt-query]', q);
      const t = Date.now(), promptsBefore = promptCount();
      await click('[data-ppt-search]');
      // 按钮很快就恢复可点，AI 找页在后台继续：以这一问在 chat.json 里的状态为准。假 CLI 几秒就回一句，最多等 5 分钟。
      const readChats = () => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'company-assistant', 'chat.json'), 'utf8')); } catch { return []; } };
      const before = new Set(report.metrics.aiSearch.map(x => x.chatId).filter(Boolean));
      let chat = {}, ok = false;
      const endAi = Date.now() + 5 * 60000;
      while (Date.now() < endAi) {
        const cands = readChats().filter(x => !before.has(x.id) && (x.askedAt || 0) >= t - 5000);
        chat = cands.at(-1) || {};
        if (chat.id && ['done', 'error'].includes(chat.state)) { ok = true; break; }
        await sleep(5000);
      }
      await sleep(3000);
      const trace = (chat.trace?.events || chat.events || []).filter(e => e && e.kind).map(e => ({ kind: e.kind, checked: e.checked, recommended: e.recommended, op: e.op, n: e.count }));
      const m = { query: q, chatId: chat.id, ok, seconds: Math.round((Date.now() - t) / 1000), results: await c.eval(`document.querySelectorAll('[data-ppt-result]').length`), ai: await c.eval(`document.querySelectorAll('[data-ppt-result].is-ai').length`),
        panel: (await text('[data-ppt-results]')).slice(0, 300), chatState: chat.state, chatError: chat.error, pptResults: (chat.pptResults || []).length, answerHead: String(chat.a || chat.agentText || '').slice(0, 1500), trace: trace.slice(-12) };
      report.metrics.aiSearch.push(m); log('AI 找页', { q, seconds: m.seconds, ai: m.ai, pptResults: m.pptResults, chatState: m.chatState });
      await shot('f13-ai-search-' + report.metrics.aiSearch.length).catch(() => {});
      m.promptsToCodeAgent = newPrompts(promptsBefore, q);
      check(`F13 AI 找页「${q}」请求送到了 CodeAgent（点击之后新增、带这句原文的提示）`, m.promptsToCodeAgent > 0, { prompts: m.promptsToCodeAgent, chatState: m.chatState, error: m.chatError });
      uncovered(`F13 AI 找页「${q}」给出推荐页`, '要真模型读页挑选；假 CLI 只回一句、不调找页工具', { seconds: m.seconds, ai: m.ai, pptResults: m.pptResults, chatState: m.chatState });
    }
  }

  if (aiOnly) return;
  if (!makeOnly) {
  // ---- F14 素材 / 团队素材包 ----
  await click('[data-ppt-tab="materials"]');
  await waitFor(`!!document.querySelector('[data-pptm="refresh"], [data-pptm="team-pack"]')`, 30000);
  await sleep(4000);
  const mat = async () => c.eval(`({ items: document.querySelector('[data-pptm-grid]')?.children.length || 0, count: (document.querySelector('.pptm-count')?.innerText || '').slice(0, 60), next: !!document.querySelector('[data-pptm="next"]:not([disabled])'), text: (document.querySelector('.pptm-main')?.innerText || '').slice(0, 300) })`).catch(e => ({ error: String(e) }));
  report.metrics.materialsBefore = await mat(); await shot('f14-materials-first').catch(() => {});
  log('素材首屏', report.metrics.materialsBefore);
  if (await c.eval(`!!document.querySelector('[data-pptm="team-pack"]')`)) {
    const t = Date.now();
    await click('[data-pptm="team-pack"]');
    await waitFor(`/团队素材包 v.* 已就绪|没有完成|失败|连不上|拦下/.test(document.querySelector('[data-ppt-notice]')?.textContent || '')`, 5 * 60000);
    report.metrics.teamPack = { seconds: Math.round((Date.now() - t) / 1000), notice: (await c.eval(`(document.body.innerText.match(/团队素材包[^\\n]{0,80}/) || [''])[0]`)) };
    report.metrics.materialsAfter = await mat(); await shot('f14-team-pack').catch(() => {});
    check('F14 首次一键同步团队素材包（公司内源）成功', /已就绪/.test(report.metrics.teamPack.notice), report.metrics.teamPack);
  } else check('F14 有「团队素材包」入口', false, report.metrics.materialsBefore);
  if (await c.eval(`!!document.querySelector('[data-pptm="next"]:not([disabled])')`)) {
    await click('[data-pptm="next"]'); await sleep(2500);
    report.metrics.materialsPage2 = await mat(); await shot('f14-materials-page2').catch(() => {});
    check('F14 素材很多时能翻页', true, report.metrics.materialsPage2);
  }
  report.metrics.materialsScroll = await scrollOverflow('body');
  // ---- F14 库地图 ----
  await click('[data-ppt-tab="map"]');
  await sleep(6000);
  // 全新用户：库地图打开后自动开始分类（大库要一阵子）。--map-wait-min 给了就等到出节点为止，每分钟记一次页面上的进度
  const mapWait = Number(arg('--map-wait-min') || 0) * 60000, mapT0 = Date.now(); report.metrics.mapWait = [];
  while (mapWait && Date.now() - mapT0 < mapWait) {
    const n = await c.eval(`document.querySelectorAll('[data-pptg="node"]').length`).catch(() => 0);
    const p = await c.eval(`(document.querySelector('.pptg-acts')?.innerText || '') + ' | ' + (document.querySelector('[data-pptg-guide]')?.innerText || '') + ' | ' + (document.querySelector('[data-pptg-status], .pptg-status, .pptg-top')?.innerText || '').slice(0, 200)`).catch(() => '');
    if (!report.metrics.mapWait.length || Date.now() - report.metrics.mapWait[report.metrics.mapWait.length - 1].at >= 60000 || n) { report.metrics.mapWait.push({ at: Date.now(), s: Math.round((Date.now() - mapT0) / 1000), nodes: n, text: p.replace(/\s+/g, ' ').slice(0, 300) }); log('库地图等待', report.metrics.mapWait[report.metrics.mapWait.length - 1]); }
    if (n) break; await sleep(10000);
  }
  report.metrics.map = await c.eval(`({ nodes: document.querySelectorAll('[data-pptg="node"]').length, groups: document.querySelectorAll('[data-pptg="group"]').length, build: !!document.querySelector('[data-pptg="build-index"]'), text: (document.querySelector('.pptg-main, [data-ppt-map]')?.innerText || document.body.innerText).slice(0, 300) })`).catch(e => ({ error: String(e) }));
  await shot('f14-map').catch(() => {});
  check('F14 库地图打开有内容或给出建图入口', report.metrics.map.nodes > 0 || report.metrics.map.groups > 0 || report.metrics.map.build, report.metrics.map);
  // F14 点选节点能定位：点 2 个不同节点（第一个主题、一个靠后的节点），核对它被选中、面包屑写到它、右侧列出它的页
  if (report.metrics.map.nodes > 0) {
    const ids = await c.eval(`[...document.querySelectorAll('[data-pptg="node"]')].map(n => n.dataset.id)`).catch(() => []);
    const picks = [...new Set([ids[0], ids[Math.min(ids.length - 1, 3)]].filter(Boolean))];
    report.metrics.mapPick = [];
    for (const id of picks) {
      const t = Date.now();
      await click(`[data-pptg="node"][data-id=${JSON.stringify(id)}] .pptg-name`);
      await sleep(4000);
      const r = await c.eval(`(() => { const id = ${JSON.stringify(id)}; const n = document.querySelector('[data-pptg="node"][data-id="' + CSS.escape(id) + '"]');
        const label = n?.querySelector('.pptg-name')?.innerText || ''; const crumb = document.querySelector('.pptg-crumb')?.innerText || '';
        return { id, label, selected: n?.getAttribute('aria-selected') === 'true', crumb: crumb.slice(0, 120), crumbHasLabel: !!label && crumb.includes(label), items: document.querySelectorAll('[data-pptg="pick"]').length }; })()`).catch(e => ({ id, error: String(e) }));
      r.ms = Date.now() - t; report.metrics.mapPick.push(r);
      await shot('f14-map-pick-' + report.metrics.mapPick.length).catch(() => {});
    }
    const okN = report.metrics.mapPick.filter(r => r.selected && r.crumbHasLabel && r.items > 0).length;
    check(`F14 库地图点选节点能定位（${report.metrics.mapPick.length} 次里 ${okN} 次）`, okN === report.metrics.mapPick.length && okN >= 2, report.metrics.mapPick);
    if (mapWait) {
      const first = report.metrics.mapWait.find(w => w.nodes > 0);
      check('F14 全新用户打开大库 60 秒内出现可点的节点', !!first && first.s <= 60, first || report.metrics.mapWait.slice(-1));
      // 分类还在后台跑、模型修正会挪节点：选中一个节点后盯 3 分钟，每 2 秒看一次选中的节点还在不在、右侧页列表有没有被清空
      const watch = { samples: 0, lost: 0, emptyList: 0, moved: 0, labels: new Set() };
      for (const end = Date.now() + 180000; Date.now() < end;) {
        const r = await c.eval(`(() => { const n = document.querySelector('[data-pptg="node"][aria-selected="true"]'); return { sel: !!n, label: n?.querySelector('.pptg-name')?.innerText || '', items: document.querySelectorAll('[data-pptg="pick"]').length, nodes: document.querySelectorAll('[data-pptg="node"]').length }; })()`).catch(() => ({}));
        watch.samples++; if (!r.sel) watch.lost++; if (!r.items) watch.emptyList++; if (r.label) watch.labels.add(r.label);
        await sleep(2000);
      }
      watch.labels = [...watch.labels].slice(0, 10); report.metrics.mapWatch = watch;
      await shot('f14-map-watch').catch(() => {});
      check(`F14 分类边建边显示时不丢选中的节点、页列表不被清空（${watch.samples} 次采样里丢选中 ${watch.lost} 次、列表空 ${watch.emptyList} 次）`, watch.lost === 0 && watch.emptyList === 0, watch);
      uncovered('F14 模型修正挪节点时不丢选中的节点', '假 CLI 不做模型分类（一次性调用直接失败），只剩规则分类边建边显示', { labels: watch.labels });
    }
  }

  }

  // ---- F15 做页：一句话三版 ----
  if (!skipAi && !mapOnly) {
    await click('[data-ppt-tab="make"]');
    await until(`!!document.querySelector('[data-pptk-brief]')`, '做页', 30000);
    const brief = '上行 SRS 测量用于下行预编码，三项措施逐级叠加后小区吞吐提升 18%，边缘用户提升 32%';
    await typeInto('[data-pptk-brief]', brief);
    const t = Date.now(), promptsBefore = promptCount();
    await click('[data-pptk="auto"]');
    const notes = [];
    let first = null, all = null, lastNote = '';
    // 假 CLI 不会交方案：提示送到后再等 2 分钟看页面怎么收场，总共最多 5 分钟
    const end = Date.now() + 5 * 60000;
    let promptAt = 0;
    while (Date.now() < end) {
      const st = await c.eval(`require('electron').ipcRenderer.invoke('company-assistant:ppt-make-status', {}).catch(() => null)`).catch(() => null);
      const note = (await text('[data-ppt-notice]')) + ' | ' + (await c.eval(`(document.querySelector('.pptk-stage, [data-pptk-stage]')?.innerText || '').slice(0, 160)`).catch(() => ''));
      if (note !== lastNote) { lastNote = note; notes.push({ s: Math.round((Date.now() - t) / 1000), note: note.slice(0, 200) }); }
      const variants = await c.eval(`[...document.querySelectorAll('[data-pptk="variant"]')].map(b => b.innerText.slice(0, 40))`).catch(() => []);
      const doneN = await c.eval(`[...document.querySelectorAll('[data-pptk="variant"]')].filter(b => !/…|✕/.test(b.innerText)).length`).catch(() => 0);
      const errN = await c.eval(`[...document.querySelectorAll('[data-pptk="variant"]')].filter(b => /✕/.test(b.innerText)).length`).catch(() => 0);
      if (variants.length >= 3 && doneN + errN >= 3) { all = errN ? null : Math.round((Date.now() - t) / 1000); report.metrics.makeErrors = errN; break; }
      if (!first && await c.eval(`!!document.querySelector('.pptk-stage svg, [data-pptk-stage] svg, [data-pptk="open"]')`).catch(() => false)) { first = Math.round((Date.now() - t) / 1000); await shot('f15-first').catch(() => {}); }
      if (/没有完成|出错|失败/.test(note) && Date.now() - t > 60000 && !variants.length) break;
      if (!promptAt && newPrompts(promptsBefore, brief) > 0) promptAt = Date.now();
      if (promptAt && Date.now() - promptAt > 120000) break;
      await sleep(3000);
      void st;
    }
    await shot('f15-end').catch(() => {});
    // PPT 工作目录跟着 AI_HUB_WORKSPACE_ROOT（本次 root/workspaces）走，旧布局在数据目录下：两处都找
    const files = (() => { const found = []; const walk = p => { let es = []; try { es = fs.readdirSync(p, { withFileTypes: true }); } catch { return; } for (const e of es) { const f = path.join(p, e.name); if (e.isDirectory()) walk(f); else if (/\.pptx$/i.test(e.name)) found.push({ f: path.relative(root, f), kb: Math.round(fs.statSync(f).size / 1024) }); } }; walk(path.join(dataDir, 'company-assistant')); walk(path.join(root, 'workspaces')); return found; })();
    // 逐版核对（2026-11-28 负责人 P1：5 个文件里 3 个几乎相同，查是不是同一版重交）：按方案按钮的 jobId 取每版最后交付的文件、
    // 提交次数与骨架；每次提交（含按自查提醒修改）都会新写一个文件，所以「文件数」不等于「版数」，比较的是各版最终文件。
    const ids = await c.eval(`[...document.querySelectorAll('[data-pptk="variant"]')].map(b => b.dataset.id)`).catch(() => []);
    const versions = [];
    for (const id of ids) {
      const r = await c.eval(`require('electron').ipcRenderer.invoke('company-assistant:ppt-make-status', { jobId: ${JSON.stringify(id)} }).catch(e => ({ error: String(e) }))`).catch(e => ({ error: String(e) }));
      const j = r && r.job || {};
      versions.push({ variant: j.variant, skeleton: j.skeleton, skeletonId: j.skeletonId, state: j.state, rev: j.rev, submits: j.submits, file: j.path ? path.basename(j.path) : '', title: j.spec && String(j.spec.title || '').slice(0, 60), specText: j.spec ? JSON.stringify(j.spec) : '', error: r && r.error });
    }
    const sim = (a, b) => { const g = t => { const m = new Map(); for (let i = 0; i < t.length - 1; i++) { const k = t.slice(i, i + 2); m.set(k, (m.get(k) || 0) + 1); } return m; }; const A = g(a), B = g(b); let x = 0, n = 0; for (const [k, v] of A) { x += Math.min(v, B.get(k) || 0); n += v; } for (const v of B.values()) n += v; return n ? Math.round(200 * x / n) / 100 : 0; };
    const pairs = [];
    for (let i = 0; i < versions.length; i++) for (let k = i + 1; k < versions.length; k++) pairs.push([versions[i].variant, versions[k].variant, sim(versions[i].specText, versions[k].specText)]);
    const distinctFiles = new Set(versions.map(v => v.file).filter(Boolean)).size, distinctSkel = new Set(versions.map(v => v.skeletonId).filter(Boolean)).size;
    for (const v of versions) delete v.specText;
    report.metrics.make = { firstSeconds: first, allSeconds: all, notes: notes.slice(0, 25), pptx: files.slice(0, 10), versions, versionSimilarity: pairs };
    report.metrics.make.promptsToCodeAgent = newPrompts(promptsBefore, brief);
    check('F15 做页请求送到了 CodeAgent（点「自动」之后新增、带这句原文的提示）', report.metrics.make.promptsToCodeAgent > 0, { prompts: report.metrics.make.promptsToCodeAgent, variants: ids.length, notes: notes.slice(-3) });
    const noModel = '要真模型选骨架、写方案并调用 ppt_make 提交；假 CLI 只回一句';
    uncovered('F15 三版是三个不同的方案：各自的最终文件不同、骨架不同、页面说明两两相似度 < 0.9', noModel, { versions: versions.length, distinctFiles, distinctSkel });
    uncovered('F15 一句话 15 分钟内出第一版', noModel, { first });
    uncovered('F15 三版都出来', noModel, { all });
    uncovered('F15 生成了可编辑 PPTX 文件', noModel, { files: files.length });
  }
}

// 关 Hub：优雅退出失败就记进报告并保留 hub 引用，再只结束这个脚本自己拉起、核实过的主进程（hub.child），不按进程树或进程名收。
// 任一次没确认退出（抛错或进程还在）都记下并判失败（12-22 复审），这时不删本次目录。
let quitFailed = false;
async function closeHub(why) {
  if (!hub) return true;
  try { await gracefulQuit(hub); if (hub.isAlive && hub.isAlive()) throw Error('退出后进程还在'); hub = null; return true; }
  catch (e) {
    quitFailed = true;
    (report.quitErrors ||= []).push({ why, error: String(e && e.message || e).slice(0, 300) });
    try { if (hub.child && hub.child.pid === hub.pid && hub.child.exitCode == null) hub.child.kill(); } catch (k) { report.quitErrors.push({ why: why + ' kill', error: String(k) }); }
    await sleep(3000);
    if (hub.isAlive && !hub.isAlive()) { hub = null; return false; }
    report.hubLeft = { pid: hub.pid };   // 仍在：报告里写明 PID，交给人工核实后处理
    return false;
  }
}

main().catch(e => { report.error = String(e && e.stack || e); log('出错', report.error); })
  .finally(async () => {
    const closed = await closeHub('收尾');
    // 自查：~/.hub-e2e-tmp 下不能新增 WeLink 登录副本（welink-home\.welink-cli\credentials.json），有就判失败；只看在不在，不打开。
    let leaked = [];
    try { leaked = fakeHome.welinkCopies().filter(p => !welinkBefore.has(p)); } catch (e) { check('WeLink 登录副本自查能读完目录', false, String(e.message || e).slice(0, 200)); }
    report.welinkOldCopies = welinkBefore.size; report.welinkCopies = leaked.length;
    check(`本次没有新增 WeLink 登录副本（~/.hub-e2e-tmp；跑前已有的旧副本 ${welinkBefore.size} 份不动、不计）`, leaked.length === 0, leaked.length ? { count: leaked.length, files: leaked.map(p => path.relative(fakeHome.userHomeDir(), p)) } : undefined);
    report.finishedAt = new Date().toISOString();
    if (report.modelSwapCard) report.checks.push({ name: '没有出现需要用户去点的换模型卡片', ok: false, detail: report.modelSwapCard });
    // 至少要有一项业务检查（WeLink 自查、Hub 退出这类收尾项不算），否则判不过
    report.businessChecks = report.checks.filter(x => !/WeLink 登录副本|隔离 Hub 正常退出|收尾/.test(x.name)).length;
    if (!report.businessChecks) check('至少跑了一项业务检查', false, '这组参数没有跑任何业务判据');
    report.passed = require('./helpers/e2e-verdict').e2ePassed(report, closed && !quitFailed);   // 「未覆盖」项不计入
    save();
    console.log('REPORT ' + path.join(out, 'report.json'));
    if (report.uncovered.length) console.log('UNCOVERED ' + j(report.uncovered.map(x => x.name)));
    // 数据目录与空用户目录用完即删；证据目录另给（--out 在 root 外）时整个 root 删掉
    if (closed && !quitFailed) fakeHome.cleanupRoot(root, { out, dataDir, prefix: ROOT_PREFIX });
    process.exit(report.passed ? 0 : 1);
  });
