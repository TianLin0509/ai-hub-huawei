'use strict';
// 技能市场合树真机验收 B（负责人 12-22 #3715）：隔离实例不带任何登录凭据，只测
//   ① 打开技能页 2 秒内先显示本地技能和已有的目录缓存（不被联网读取挡住）；
//   ② 全量官方目录（约 44K 条）可搜：搜最后一条的名字能搜到，记搜索耗时。
// 目录缓存来源：SKILL_PLAZA_CATALOG_CACHE_DIR（默认 %USERPROFILE%\green-work\catalog-cache）下有真实的 skill-plaza-official-v1.json（/ inner）就用真实的；
// 没有就现场合成 SKILL_PLAZA_SYNTH_COUNT（默认 44000）条，报告里标 synthetic:true（合成数据）。
// 截图 1440×900 存到 %USERPROFILE%\green-work\shots-20261222-skill-catalog（或 SKILL_PLAZA_SHOTS_DIR）。
//   node tests/e2e-skill-plaza-catalog-green.js --exe <HUB exe> --entry <app dir> --port 19710 --root-file <f>
const fs = require('fs'), path = require('path'), os = require('os');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { marketOrigin, toItem } = require('../core/skill-plaza/agentcenter-cloud');
const { DEFAULT_DOMAIN } = require('../core/company-domain');

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const exe = arg('--exe'), port = Number(arg('--port', '19710'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubsess-skillcat-'));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
const out = path.join(root, 'out'), dataDir = path.join(root, 'data'), home = path.join(root, 'home');
const keep = process.env.SKILL_PLAZA_SHOTS_DIR || path.join(os.homedir(), 'green-work', 'shots-20261222-skill-catalog');
for (const d of [out, dataDir, home, keep]) fs.mkdirSync(d, { recursive: true });
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const report = { case: 'skill-plaza-catalog-green', startedAt: new Date().toISOString(), checks: [], kept: [], passed: false };
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch {} };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); save(); return !!ok; };

// 本地技能：员工助手两款（一款直接用、一款需转换）
const skill = (dir, name, description) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n正文。\n`); };
const wc = path.join(home, '.config', 'weclaw', 'opencode', 'skills');
skill(path.join(wc, 'demo-doc-proof'), 'demo-doc-proof', 'Word 文档校对');
skill(path.join(wc, 'demo-sheet-check'), 'demo-sheet-check', '表格核对');
fs.mkdirSync(path.join(home, '.claude'), { recursive: true });

// 目录缓存：真实优先，否则合成
const origin = marketOrigin(DEFAULT_DOMAIN);
const src = process.env.SKILL_PLAZA_CATALOG_CACHE_DIR || path.join(os.homedir(), 'green-work', 'catalog-cache');
let official = null;
for (const name of ['official', 'inner']) {
  const f = src && path.join(src, `skill-plaza-${name}-v1.json`);
  if (f && fs.existsSync(f)) {
    fs.copyFileSync(f, path.join(dataDir, path.basename(f)));
    const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
    report['cache_' + name] = { synthetic: false, length: rec.length, ageH: Math.round((Date.now() - rec.at) / 36e5), sameOrigin: rec.origin === origin };
    if (name === 'official') official = rec;
  }
}
if (!official) {
  const n = Number(process.env.SKILL_PLAZA_SYNTH_COUNT) || 44000;
  const items = [];
  for (let i = 0; i < n; i++) {
    const kind = i % 10 === 9 ? 'mcp' : 'skill', no = String(i).padStart(5, '0');
    items.push(toItem({ [kind === 'mcp' ? 'mcpId' : 'skillId']: `e2e-syn-${kind}-${no}`, displayName: `合成${kind === 'mcp' ? '连接器' : '技能'} ${no}`,
      description: `合成数据第 ${no} 条，用于测全量目录首屏与搜索`, downloadCount: n - i }, kind));
  }
  official = { ok: true, items, stats: null, counts: {}, totals: {}, origin, length: items.length, at: Date.now() - 3600e3 };
  fs.writeFileSync(path.join(dataDir, 'skill-plaza-official-v1.json'), j(official));
  report.cache_official = { synthetic: true, length: items.length };
}
save();

let hub = null, c = null;
(async () => {
  try {
    hub = await launchIsolatedHub({ dataDir, port, windowMode: 'hidden', label: 'skill-catalog-green', executablePath: exe,
      entryPath: arg('--entry') || path.resolve(__dirname, '..'), cwd: path.dirname(exe), extraEnv: {
        CLAUDE_HUB_HOME_DIR: home, AI_HUB_CODEAGENT_CONFIG_DIR: path.join(home, '.cac'), AI_HUB_CODEAGENT_SERVE: '0', CLAUDE_HUB_SKILL_PLAZA_CLOUD: '1',
        CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        AI_HUB_UPDATE_SOURCES: j([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]),
        DEEPSEEK_API_KEY: '', CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0' } });
    for (let i = 0; !c; i++) {
      try { c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 15000 }); } catch (e) { if (i >= 8) throw e; await sleep(3000); }
    }
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const has = expr => c.eval(`(()=>{try{return !!(${expr})}catch{return false}})()`).catch(() => false);
    const until = async (expr, ms = 30000, step = 50) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await has(expr)) return true; await sleep(step); } throw Error('等待超时：' + expr.slice(0, 160)); };
    const shot = async name => {
      await sleep(300);
      const s = await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 82 });
      const k = path.join(keep, '20261222-skill-catalog-' + name + '.jpg'); fs.writeFileSync(k, Buffer.from(s.data, 'base64')); report.kept.push(k); save();
    };
    await until(`!!document.getElementById('btn-skill-plaza') && typeof window.__skillPlazaShow==='function'`, 60000, 300);
    await sleep(1500);
    // ① 首屏：点开到本地卡片出现、到目录缓存出现
    const t0 = Date.now();
    await c.eval(`document.getElementById('btn-skill-plaza').click()`);
    // 全量目录有 4.4 万条，本地技能不一定排在第一页：按「筛选来源」里的条数判断数据到没到，另记第一张卡片出现的时间
    const srcCount = k => `Number(document.querySelector('#skill-plaza-page [data-spz-source="${k}"]')?.closest('label')?.querySelector('em')?.textContent||0)`;
    const local = `${srcCount('weclaw')}>=2`, cloudShown = `${srcCount('cloud')}>=1000`, card = `document.querySelector('#skill-plaza-page .spz-card')`;
    let cardMs = null;
    let localMs = null, cacheMs = null;
    for (const end = Date.now() + 30000; Date.now() < end && (localMs == null || cacheMs == null || cardMs == null);) {
      if (cardMs == null && await has(card)) cardMs = Date.now() - t0;
      if (localMs == null && await has(local)) localMs = Date.now() - t0;
      if (cacheMs == null && await has(cloudShown)) cacheMs = Date.now() - t0;
      await sleep(40);
    }
    report.firstPaint = { cardMs, localMs, cacheMs };
    check('打开技能页 2 秒内出现第一张卡片', cardMs != null && cardMs <= 2000, { cardMs });
    check('打开技能页 2 秒内出现本地技能', localMs != null && localMs <= 2000, { localMs });
    check('打开技能页 2 秒内出现目录缓存（官方条目或来源计数）', cacheMs != null && cacheMs <= 2000, { cacheMs });
    report.sources = await c.eval(`document.querySelector('#skill-plaza-page .spz-srcs')?.textContent||''`);
    await shot('1-first-screen');
    // ② 全量可搜：IPC 条数 + 搜最后一条
    const ipc = await c.eval(`require('electron').ipcRenderer.invoke('skill-plaza:catalog',{source:'official'}).then(r=>({n:(r.items||[]).length,cached:!!r.cached,stale:!!r.stale,needsLogin:!!r.needsLogin,error:r.error||''}))`);
    report.ipc = ipc;
    check('主进程读出全量目录条数与缓存一致', ipc.n === official.length, { ipc: ipc.n, cache: official.length });
    const last = official.items[official.items.length - 1];
    const q = last.displayName || last.name;
    const t1 = Date.now();
    await c.eval(`(()=>{const s=document.querySelector('#skill-plaza-page .spz-search');s.value=${j(q)};s.dispatchEvent(new Event('input',{bubbles:true}))})()`);
    let found = false;
    try { await until(`[...document.querySelectorAll('#skill-plaza-page .spz-card')].some(e=>e.dataset.id===${j(last.id)} || (e.dataset.id||'').endsWith(${j(':' + last.name)}))`, 15000, 40); found = true; } catch {}
    report.search = { query: report.cache_official.synthetic ? q : '(真实条目，名不外传)', ms: Date.now() - t1, found };
    check('搜全量目录最后一条能搜到', found, { ms: report.search.ms });
    await shot('2-search-last');
    report.passed = report.checks.every(x => x.ok);
  } catch (e) {
    report.error = String(e && e.stack || e).slice(0, 1500); if (e && e.logTail) report.logTail = String(e.logTail).slice(-2000);
    try { if (c) await (async () => { const s = await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 }); const k = path.join(keep, '20261222-skill-catalog-failure.jpg'); fs.writeFileSync(k, Buffer.from(s.data, 'base64')); report.kept.push(k); })(); } catch {}
  } finally {
    if (c) await c.close().catch(() => {});
    if (hub) await gracefulQuit(hub).catch(() => {});
    save();
    console.log('REPORT ' + path.join(out, 'report.json'));
    process.exitCode = report.passed ? 0 : 1;
  }
})();
