'use strict';
// 12-21 决策 1-B「API 来源 4 套合一」真机用例：隔离数据、独立 CDP、后台无头窗口、1440×900、鼠标键盘操作、假 Key + 本机假网关。
// 路径 F（全新用户）：Token 页「部门 API」只有一套（连接管理组件）→「添加 API Key」统一窗口添加 → 列表出现 →「管理」在同一窗口展开 →
//   「‹ 返回连接管理」→ 工具「设置」→ 免费 API 页只剩 1 个自动签到开关。
// 路径 U（老用户升级）：用 --old 指向的旧版源码先配 3 个来源 + Claude 自有接口，退出后用新版打开同一数据目录，来源与工具配置不丢。
// 路径 E（老入口）：__companyApiOpen 的几种调用都在统一窗口里打开，不再出现独立老弹窗。
// 用法：node tests/e2e-20261221-conn-unify-cdp.js [--old 旧版源码目录 | --seed-same] [--out 目录] [--label 名]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { startFakeAscend } = require('./helpers/fake-ascend-gateway');

const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const REPO = path.resolve(path.join(__dirname, '..'));
const OLD = arg('--old') ? path.resolve(arg('--old')) : null;
// --seed-same：没有旧版源码树时（如绿区），用本版主进程写入老用户数据再重开。P1 未改存储格式与主进程来源接口，写出的数据与旧版一致；真跨版本升级用 --old。
const SEED_SAME = !OLD && process.argv.includes('--seed-same');
const LABEL = arg('--label') || 'home';
const OUT = path.resolve(arg('--out') || path.join(REPO, 'artifacts', `20261221-conn-unify-${LABEL}`));
const KEYS = ['a', 'b', 'c'].map(x => ['sk', 'e2eUnify20261221' + x, 'AbCdEfGhIjKlMnOp'].join('-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
async function wait(fn, label, timeout = 30000) { const end = Date.now() + timeout; let e; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (x) { e = x; } await sleep(150); } throw Error('Timeout ' + label + (e ? ': ' + e.message : '')); }

const PAGE_LIB = `(()=>{
  const vis=e=>{if(!e)return false;const r=e.getBoundingClientRect();if(!r.width||!r.height)return false;const s=getComputedStyle(e);return s.visibility!=='hidden'&&s.display!=='none'&&!e.closest('[hidden]')};
  window.__u={vis,
    where(){const tk=document.getElementById('codeagent-accounts-page');const menu=document.getElementById('new-session-menu');const dlg=document.getElementById('hub-conn-dialog');
      const legacy=[...document.querySelectorAll('dialog#company-api-dialog')].some(d=>d.open);
      return {token:!!tk&&!tk.hidden,launch:!!menu&&menu.style.display!=='none'&&vis(menu),dialog:!!dlg&&dlg.open,panel:!!(dlg&&dlg.querySelector('#company-api-dialog.is-embedded')),legacyDialog:legacy}},
    pt(sel){const e=[...document.querySelectorAll(sel)].find(vis);if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,text:(e.innerText||e.value||'').trim().slice(0,40)}},
    text(sel){const e=[...document.querySelectorAll(sel)].find(vis);return e?e.innerText.replace(/\\s+/g,' ').slice(0,600):''},
    count(sel){return [...document.querySelectorAll(sel)].filter(vis).length},
  };return 'ok';})()`;

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const ROOT = fs.mkdtempSync(path.join(process.env.TEMP || os.tmpdir(), 'conn-unify-'));
  const report = { label: LABEL, repo: REPO, old: OLD, started: new Date().toISOString(), F: {}, U: {}, E: {}, errors: [] };
  const gws = await Promise.all(KEYS.map(key => startFakeAscend({ key })));
  let hub, cdp;
  async function launch(name, entry, dataName = name) {
    const base = path.join(ROOT, dataName), DATA = path.join(base, 'data'), HOME = path.join(base, 'home'), APPDATA = path.join(HOME, 'AppData', 'Roaming');
    for (const d of [DATA, HOME, APPDATA]) fs.mkdirSync(d, { recursive: true });
    hub = await launchIsolatedHub({ entryPath: entry, cwd: entry, dataDir: DATA, port: await freePort(), windowMode: 'hidden', label: 'conn-unify-' + name,
      extraEnv: { USERPROFILE: HOME, APPDATA, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_CONFIG_DIR: path.join(HOME, '.claude'), CODEX_HOME: path.join(HOME, '.codex') } });
    cdp = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 30000 });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait(() => cdp.eval('document.readyState==="complete" && !!window.__hubTokenOpen && !!window.WorkspaceController'), 'renderer ready', 60000);
    await sleep(1500);
    await cdp.eval(PAGE_LIB);
  }
  async function quit() { try { cdp?.close?.(); } catch {} if (hub) await gracefulQuit(hub).catch(e => report.errors.push('quit: ' + e.message)); hub = null; cdp = null; }
  const shot = async name => { const im = await cdp.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(OUT, `20261221-unify-${LABEL}-${name}.png`); fs.writeFileSync(f, Buffer.from(im.data, 'base64')); return path.basename(f); };
  const ev = expr => cdp.eval(expr);
  const where = () => ev('window.__u.where()');
  async function click(sel) {
    const p = await ev(`window.__u.pt(${JSON.stringify(sel)})`);
    if (!p) throw Error('找不到可见控件 ' + sel);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
    for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1 });
    return p.text;
  }
  async function typeInto(sel, text, replace = false) {
    await click(sel);
    if (replace) await ev(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(sel)})].find(window.__u.vis);e.select&&e.select();return 1})()`);
    await cdp.send('Input.insertText', { text });
    await sleep(200);
  }
  async function openToken(view) {
    await click('#btn-rail-accounts');
    await wait(async () => (await where()).token, 'Token 页');
    await sleep(500);
    for (let i = 0; i < 3; i++) {
      await click(`[data-tk="nav"][data-v="${view}"]`).catch(() => {});
      const ok = await wait(() => ev(`document.querySelector('#codeagent-accounts-page .caa-main')?.dataset.tkView === ${JSON.stringify(view)}`), '切到 ' + view, 4000).catch(() => false);
      if (ok) break;
    }
    await sleep(1500);
  }
  const closeAll = () => ev(`(()=>{document.getElementById('hub-conn-dialog')?.dispatchEvent(new Event('cancel'));return 1})()`);

  try {
    // ===== F：全新用户 =====
    await launch('F', REPO);
    await openToken('dept');
    const F = report.F;
    F.deptText = await ev(`window.__u.text('[data-tk-conn-slot]')`);
    F.legacyButtons = await ev(`window.__u.count('[data-tk="src-legacy"],[data-tk="api-kind"]')`);
    F.toolsRows = await ev(`window.__u.count('[data-tk-conn-slot] [data-cn-tool]')`);
    F.shots = [await shot('F0-token-dept-fresh')];
    F.clicks = 0;
    await click('[data-tk-conn-slot] [data-cn="add-open"]'); F.clicks++;
    await sleep(1200);
    F.afterAdd = await where();
    F.shots.push(await shot('F1-unified-add'));
    // 测试启动器把 DEEPSEEK_API_KEY 设成空串，会出现「检测到」一行；真实全新用户没有这个变量，跳过且不计点击。
    if (await ev(`!!window.__u.pt('#hub-conn-dialog [data-cn="manual-entry"]')`)) { F.envArtifact = true; await click('#hub-conn-dialog [data-cn="manual-entry"]'); await sleep(400); }
    await typeInto('#hub-conn-dialog [data-cn-url]', gws[0].origin + '/v1', true);
    await typeInto('#hub-conn-dialog [data-cn-key]', KEYS[0]);
    await click('#hub-conn-dialog [data-cn="connect"]'); F.clicks++;
    await wait(async () => !(await where()).dialog, '保存后关窗', 40000).catch(e => report.errors.push('F save: ' + e.message));
    await sleep(1500);
    F.afterSave = await where();
    F.rows = await ev(`window.__u.count('[data-tk-conn-slot] [data-cn-src]')`);
    F.shots.push(await shot('F2-token-after-save'));
    await click('[data-tk-conn-slot] [data-cn="src-manage"]');
    await wait(async () => (await where()).panel, '管理面板', 15000).catch(e => report.errors.push('F manage: ' + e.message));
    await sleep(1500);
    F.manage = await where();
    F.manageText = await ev(`window.__u.text('#company-api-dialog')`);
    F.shots.push(await shot('F3-manage-panel'));
    await click('#company-api-dialog .company-api-close.is-back');
    await sleep(800);
    F.afterBack = await where();
    F.backText = (await ev(`window.__u.text('#hub-conn-dialog .lc-f1-conn')`)).slice(0, 300);
    F.shots.push(await shot('F4-back-overview'));
    await click('#hub-conn-dialog [data-cn="tool-set"][data-kind="claude"]');
    await wait(async () => (await where()).panel, '工具设置面板', 15000).catch(e => report.errors.push('F tool: ' + e.message));
    await sleep(1200);
    F.tool = await where();
    F.toolModes = await ev(`window.__u.count('#company-api-dialog [data-api-mode]')`);
    F.shots.push(await shot('F5-tool-panel'));
    await closeAll(); await sleep(600);
    F.afterClose = await where();
    await click('[data-tk="nav"][data-v="free"]'); await sleep(1200);
    F.freeAutoSwitches = await ev(`window.__u.count('[data-tk="auto"]')`);
    F.shots.push(await shot('F6-free-page'));
    await quit();

    // ===== U：老用户升级 =====
    if (OLD || SEED_SAME) {
      report.U.seedEntry = OLD ? 'old-tree' : 'same-tree';
      await launch('U-old', OLD || REPO, 'U');
      const seeded = await ev(`(async()=>{const ipc=require('electron').ipcRenderer;const out=[];
        for(const [i,u] of ${JSON.stringify(gws.map(g => g.origin + '/v1'))}.entries()){const r=await ipc.invoke('api-sources:add',{baseURL:u,apiKey:${JSON.stringify(KEYS)}[i],label:'老来源 '+(i+1),model:''});out.push(!!(r&&r.ok));}
        const own=await ipc.invoke('company-api:save',{kind:'claude',baseURL:${JSON.stringify(gws[2].origin + '/v1')},apiKey:${JSON.stringify(KEYS[2])},model:'deepseek-v4.1-flash'});
        const list=await ipc.invoke('api-sources:list');return {added:out,own:!!(own&&own.ok),count:(list.sources||[]).filter(s=>s.keySet).length,labels:(list.sources||[]).filter(s=>s.keySet).map(s=>s.label)}})()`);
      report.U.seeded = seeded;
      await quit();
      await launch('U-new', REPO, 'U');
      await openToken('dept');
      await sleep(800);
      const U = report.U;
      U.rows = await ev(`window.__u.count('[data-tk-conn-slot] [data-cn-src]')`);
      U.deptText = await ev(`window.__u.text('[data-tk-conn-slot]')`);
      U.shots = [await shot('U1-token-after-upgrade')];
      U.list = await ev(`(async()=>{const r=await require('electron').ipcRenderer.invoke('api-sources:list');return (r.sources||[]).filter(s=>s.keySet).map(s=>s.label)})()`);
      U.claude = await ev(`(async()=>{const r=await require('electron').ipcRenderer.invoke('company-api:get');const p=r.providers&&r.providers.claude||{};return {backend:p.backend||'',baseURL:p.baseURL||'',model:p.model||'',apiKeySet:!!p.apiKeySet}})()`);
      await quit();
    }

    // ===== E：老入口 =====
    await launch('E', REPO);
    const E = report.E;
    const entries = [['无参数', ''], ['claude', "'claude'"], ['gateway', "'claude',undefined,{mode:'gateway'}"], ['own', "'claude',undefined,{mode:'own'}"], ['adding', "'claude',undefined,{mode:'gateway',adding:true}"]];
    for (const [name, args] of entries) {
      await ev(`window.__companyApiOpen(${args})`);
      await sleep(1500);
      E[name] = await where();
      if (name === 'gateway') E.gatewayShot = await shot('E1-entry-gateway');
      await closeAll(); await sleep(500);
    }
    await quit();
  } catch (error) {
    report.errors.push(String(error && error.stack || error));
    try { if (cdp) report.lastShot = await shot('error'); } catch {}
    await quit();
  } finally {
    for (const g of gws) await g.close?.();
    report.finished = new Date().toISOString();
    // 判定（绿区摘要只看这一行）：全新用户 2 次点击 0 跳页、管理/设置同窗展开可返回、免费页 1 个开关；老用户 3 来源 + Claude 自有接口不丢；老入口不出独立老弹窗。
    const F = report.F, U = report.U, E = report.E, noJump = s => s && s.token && !s.launch && !s.legacyDialog;
    const checks = {
      F_fresh_slot: /已接的来源/.test(F.deptText || '') && F.legacyButtons === 0 && F.toolsRows === 3,
      F_two_clicks: F.clicks === 2 && noJump(F.afterAdd) && F.afterAdd.dialog && noJump(F.afterSave) && !F.afterSave.dialog && F.rows >= 1,
      F_manage_panel: !!(F.manage && F.manage.panel && F.manage.dialog) && /连接管理 · 详细设置/.test(F.manageText || '') && !!(F.afterBack && F.afterBack.dialog && !F.afterBack.panel),
      F_tool_panel: !!(F.tool && F.tool.panel) && F.toolModes === 3 && !!(F.afterClose && !F.afterClose.dialog),
      F_free_one_switch: F.freeAutoSwitches === 1,
      ...(U.seedEntry ? { U_upgrade_kept: !!(U.seeded && U.seeded.count === 3 && U.seeded.own) && U.rows >= 3 && (U.list || []).length === 3 && U.claude && U.claude.backend === 'api' && U.claude.apiKeySet } : {}),
      E_entries_unified: ['无参数', 'claude', 'gateway', 'own'].every(k => E[k] && E[k].dialog && E[k].panel && !E[k].legacyDialog) && !!(E.adding && E.adding.dialog && !E.adding.panel && !E.adding.legacyDialog),
      no_errors: report.errors.length === 0,
    };
    report.checks = checks;
    report.pass = Object.values(checks).every(Boolean);
    process.exitCode = report.pass ? 0 : 1;
    const f = path.join(OUT, `20261221-unify-${LABEL}-report.json`);
    fs.writeFileSync(f, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ pass: report.pass, checks: report.checks, seedEntry: U.seedEntry || null, clicks: F.clicks, envArtifact: !!F.envArtifact, Urows: U.rows, Uclaude: U.claude, errors: report.errors.map(e => String(e).slice(0, 300)) }, null, 1));
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
  }
}
main();
