'use strict';
// Token 页「添加 API Key」就地弹窗真机实测（2026-12-20 用户：不要跳来跳去）。隔离数据、独立 CDP、后台无头窗口、鼠标键盘操作。
// 同一脚本可对旧版跑（--repo 指向旧版源码），输出前后对比：点击次数、是否离开 Token 页、截图（1440×900）。
// 场景：A 全新用户默认地址粘 Key；B 成功路径（本机假网关，作为自建服务）后 Token 页显示可用；C 只设 DEEPSEEK_API_KEY 被识别；
//       D 整段粘贴裸 Key 回退网关；E 其他入口（主页提示「连接管理」、启动中心模型卡）。
// Key 全是假值；回执只记渠道名和地址，不记 Key。用法：node tests/e2e-20261220-token-inplace-key-cdp.js [--repo 目录] [--out 目录] [--label after]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { startFakeAscend } = require('./helpers/fake-ascend-gateway');

const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const REPO = path.resolve(arg('--repo') || path.join(__dirname, '..'));
const LABEL = arg('--label') || 'after';
const OUT = path.resolve(arg('--out') || path.join(__dirname, '..', 'artifacts', `20261220-token-inplace-${LABEL}`));
const FAKE_KEY = ['sk', 'e2eFakeKey20261220', 'AbCdEfGhIjKlMnOp'].join('-');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
async function wait(fn, label, timeout = 30000) { const end = Date.now() + timeout; let e; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (x) { e = x; } await sleep(150); } throw Error('Timeout ' + label + (e ? ': ' + e.message : '')); }

// 页面内：记录 IPC 调用（只记渠道名与地址），可见性探针。
const PAGE_LIB = `(()=>{
  const ipc=require('electron').ipcRenderer;
  if(!window.__e2eIpc){window.__e2eIpc=[];const raw=ipc.invoke.bind(ipc);ipc.invoke=(ch,req)=>{if(/^api-(sources|gateway):/.test(ch))window.__e2eIpc.push({ch,baseURL:req&&req.baseURL||''});return raw(ch,req)};}
  const vis=e=>{if(!e)return false;const r=e.getBoundingClientRect();if(!r.width||!r.height)return false;const s=getComputedStyle(e);return s.visibility!=='hidden'&&s.display!=='none'&&!e.closest('[hidden]')};
  window.__e2e={
    vis,
    where(){const tk=document.getElementById('codeagent-accounts-page');const menu=document.getElementById('new-session-menu');const dlg=document.getElementById('hub-conn-dialog');const conn=document.querySelector('.lc-f1-conn:not(.is-dialog)');
      return {token:!!tk&&!tk.hidden,launch:!!menu&&menu.style.display!=='none'&&vis(menu),launchConn:!!conn&&vis(conn),dialog:!!dlg&&dlg.open,companyApi:!!document.querySelector('#company-api-dialog[open]')}},
    pt(sel,root){const r0=root?document.querySelector(root):document;const e=[...(r0||document).querySelectorAll(sel)].find(vis);if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,text:(e.innerText||e.value||'').trim().slice(0,40)}},
    dlgHtml(){const d=document.getElementById('hub-conn-dialog');return d&&d.open?d.innerText.slice(0,1500):''},
    val(sel){const e=[...document.querySelectorAll(sel)].find(vis);return e?e.value:null},
  };return 'ok';})()`;

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const ROOT = fs.mkdtempSync(path.join(process.env.TEMP || os.tmpdir(), 'tk-inplace-'));
  const report = { label: LABEL, repo: REPO, started: new Date().toISOString(), scenarios: {}, errors: [] };
  const gw = await startFakeAscend({ key: FAKE_KEY });
  let hub, cdp;
  async function launch(name, extraEnv = {}, opts = {}) {
    const DATA = path.join(ROOT, name, 'data'), HOME = path.join(ROOT, name, 'home'), APPDATA = path.join(HOME, 'AppData', 'Roaming');
    for (const d of [DATA, HOME, APPDATA]) fs.mkdirSync(d, { recursive: true });
    // 全新用户：本机家目录为空（不让真实家目录里的 Claude/Codex 配置被「发现」），不预填任何 Key。
    hub = await launchIsolatedHub({ ...opts, entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), windowMode: 'hidden', label: 'tk-inplace-' + name,
      extraEnv: { USERPROFILE: HOME, APPDATA, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_CONFIG_DIR: path.join(HOME, '.claude'), CODEX_HOME: path.join(HOME, '.codex'), ...extraEnv } });
    report.pids = [...(report.pids || []), hub.pid || hub.child?.pid];
    cdp = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 30000 });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait(() => cdp.eval('document.readyState==="complete" && !!window.__hubTokenOpen && !!window.WorkspaceController'), 'renderer ready', 60000);
    await sleep(1500);
    await cdp.eval(PAGE_LIB);
  }
  async function quit() { try { cdp?.close?.(); } catch {} if (hub) await gracefulQuit(hub).catch(e => report.errors.push('quit: ' + e.message)); hub = null; cdp = null; }
  const shot = async name => { const im = await cdp.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(OUT, `20261220-tk-${LABEL}-${name}.png`); fs.writeFileSync(f, Buffer.from(im.data, 'base64')); return f; };
  const ev = expr => cdp.eval(expr);
  const where = () => ev('window.__e2e.where()');
  async function click(sel, root) {
    const p = await ev(`window.__e2e.pt(${JSON.stringify(sel)},${JSON.stringify(root || null)})`);
    if (!p) throw Error('找不到可见控件 ' + sel);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
    for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1 });
    return p.text;
  }
  async function typeInto(sel, text, { replace = false } = {}) {
    await click(sel);
    if (replace) { await ev(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(sel)})].find(window.__e2e.vis);e.select&&e.select();return 1})()`); }
    await cdp.send('Input.insertText', { text }); // 等同粘贴
    await sleep(200);
  }
  async function openTokenDept() {
    await click('#btn-rail-accounts');
    await wait(async () => (await where()).token, 'Token 页打开');
    await sleep(600);
    await click('[data-tk="nav"][data-v="dept"]');
    await wait(() => ev(`!!window.__e2e.pt('[data-tk="src-add"]')`), '部门 API 子页');
    await sleep(800);
  }
  const newSourcesSent = () => ev(`window.__e2eIpc.filter(x=>x.ch==='api-sources:add'||x.ch==='api-gateway:adopt')`);

  try {
    // ===== A：全新用户，默认地址，粘 Key → 验证 =====
    await launch('A');
    await openTokenDept();
    const A = report.scenarios.A = { clicks: 0, jumps: 0, steps: [] };
    A.shots = [await shot('A0-token-dept')];
    A.steps.push('点「添加 API Key」：' + await click('[data-tk="src-add"]')); A.clicks++;
    await sleep(1200);
    A.afterAdd = await where();
    if (!A.afterAdd.token || A.afterAdd.launch) A.jumps++;
    // 测试启动器强制把 DEEPSEEK_API_KEY 设成空串（防误用真 Key），发现阶段只看变量名，所以会出现检测项；真实全新用户没有这个变量。
    // 这一步单独记录、不计入用户点击数。
    if (await ev(`!!window.__e2e.pt('[data-cn="manual-entry"]')`)) {
      A.envArtifact = '测试启动器把 DEEPSEEK_API_KEY 设为空串，出现「检测到」一行；点「手动填写」跳过（真实全新用户不会出现，不计点击）';
      A.shots.push(await shot('A1a-launcher-empty-env'));
      await click('[data-cn="manual-entry"]'); await sleep(400);
    }
    A.shots.push(await shot('A1-after-add'));
    A.urlField = await ev(`window.__e2e.val('[data-cn-url]')`);
    A.gatewayLinkShown = await ev(`!!window.__e2e.pt('[data-cn="gateway"]')`);
    if (!A.urlField && A.gatewayLinkShown) { A.steps.push('点「使用部门模型网关」'); await click('[data-cn="gateway"]'); A.clicks++; await sleep(400); A.urlField = await ev(`window.__e2e.val('[data-cn-url]')`); }
    await typeInto('[data-cn-key]', FAKE_KEY); A.steps.push('粘贴 Key');
    A.steps.push('点「' + await click('[data-cn="connect"]') + '」'); A.clicks++;
    await wait(async () => (await ev(`([...document.querySelectorAll('.lc-f1-conn [data-cn-msg]')].find(window.__e2e.vis)||{}).innerText||''`)).match(/失败|已收到|连接/) || !(await where()).dialog, '验证结果', 40000).catch(e => A.steps.push('等待结果超时：' + e.message));
    A.sent = await newSourcesSent();
    A.result = await ev(`([...document.querySelectorAll('.lc-f1-conn [data-cn-msg]')].find(window.__e2e.vis)||{}).innerText||''`);
    A.end = await where();
    A.shots.push(await shot('A2-after-verify'));
    // ===== B：成功路径（本机假网关作为自建服务），保存后 Token 页立即显示可用 =====
    const B = report.scenarios.B = { steps: [] };
    if (A.end.dialog) {
      await typeInto('[data-cn-url]', gw.origin + '/v1', { replace: true }); B.steps.push('地址改为本机假网关');
      await typeInto('[data-cn-key]', FAKE_KEY, { replace: true }); B.steps.push('粘贴 Key');
      B.steps.push('点「' + await click('[data-cn="connect"]') + '」');
      await wait(async () => !(await where()).dialog, '弹窗关闭', 40000).catch(e => B.steps.push('未关闭：' + e.message + ' / ' + String(e)));
      await sleep(1500);
      B.end = await where();
      B.rows = await ev(`[...document.querySelectorAll('#codeagent-accounts-page [data-source-row]')].map(r=>r.innerText.replace(/\\s+/g,' ').slice(0,160))`);
      B.toast = await ev(`[...document.querySelectorAll('.toast,.hub-toast,[class*=toast]')].map(e=>e.innerText).filter(Boolean).join(' | ').slice(0,200)`);
      B.shots = [await shot('B1-saved-token')];
    } else B.skipped = '弹窗不在（旧版跳到启动中心），跳过';
    await quit();

    // ===== C：只设 DEEPSEEK_API_KEY 环境变量 =====
    // 启动器默认禁止传 DEEPSEEK_API_KEY；这里是假值，其余目录仍都在测试根内。
    await launch('C', { DEEPSEEK_API_KEY: FAKE_KEY }, { allowExternalState: true });
    await openTokenDept();
    const C = report.scenarios.C = { steps: [] };
    C.steps.push('点「添加 API Key」'); await click('[data-tk="src-add"]');
    await sleep(2000);
    C.where = await where();
    const connText = `([...document.querySelectorAll('.lc-f1-conn')].find(window.__e2e.vis)||{}).innerText||''`;
    C.text = (await ev(connText)).slice(0, 600);
    C.detected = /DEEPSEEK/.test(C.text);
    C.quick = await ev(`!!window.__e2e.pt('[data-cn="quick"]')`);
    C.shots = [await shot('C1-env-detected')];
    if (C.quick) {
      C.steps.push('点「一键使用」'); await click('[data-cn="quick"]');
      await sleep(4000);
      C.sent = await ev(`window.__e2eIpc.filter(x=>/preview|adopt/.test(x.ch))`);
      C.after = (await ev(connText)).slice(0, 400);
      C.shots.push(await shot('C2-after-quick'));
    }
    // ===== D：整段粘贴裸 Key =====
    const D = report.scenarios.D = { steps: [] };
    if ((await where()).dialog || (await where()).launchConn) {
      if (await ev(`!!window.__e2e.pt('[data-cn="manual-entry"]')`)) { await click('[data-cn="manual-entry"]'); await sleep(300); }
      await click('[data-cn="paste"]'); D.steps.push('切到「整段粘贴」');
      await typeInto('[data-cn-paste]', FAKE_KEY); D.steps.push('粘贴裸 Key');
      await click('[data-cn="preview"]'); D.steps.push('点「预览识别结果」');
      await sleep(500);
      D.url = await ev(`window.__e2e.val('[data-cn-url]')`);
      D.msg = await ev(`([...document.querySelectorAll('.lc-f1-conn [data-cn-msg]')].find(window.__e2e.vis)||{}).innerText||''`);
      D.shots = [await shot('D1-paste-bare-key')];
    }
    // ===== E：其他入口 =====
    const E = report.scenarios.E = {};
    await ev(`(()=>{document.getElementById('hub-conn-dialog')?.dispatchEvent(new Event('cancel'));window.LaunchF1?.closeConn?.();const m=document.getElementById('new-session-menu');if(m)m.style.display='none';window.__codeagentAccountsHide?.();return 1})()`);
    await sleep(800);
    // 主页提示行：「去连接」展开后点「连接管理」
    await click('#btn-rail-home').catch(() => {});
    await sleep(800);
    E.homeConnect = { before: await where() };
    if (await ev(`!!window.__e2e.pt('[data-home-connect="expand"]')`)) { await click('[data-home-connect="expand"]'); await sleep(400); }
    if (await ev(`!!window.__e2e.pt('[data-home-connect="connect"]')`)) {
      await click('[data-home-connect="connect"]'); await sleep(1500);
      E.homeConnect.after = await where();
      E.homeConnect.shot = await shot('E1-home-connect');
    } else E.homeConnect.note = '主页未显示「连接管理」按钮';
    await ev(`(()=>{document.getElementById('hub-conn-dialog')?.dispatchEvent(new Event('cancel'));window.LaunchF1?.closeConn?.();const m=document.getElementById('new-session-menu');if(m)m.style.display='none';return 1})()`);
    // 首页欢迎卡「查看并导入」（有本机配置时才出）
    E.welcome = { present: await ev(`!!document.querySelector('[data-gw="adopt"]')`), visible: await ev(`!!window.__e2e.pt('[data-gw="adopt"]')`) };
    if (E.welcome.present) {
      await ev(`document.querySelector('[data-gw="adopt"]').click()`); await sleep(1500);
      E.welcome.after = await where();
      await ev(`(()=>{document.getElementById('hub-conn-dialog')?.dispatchEvent(new Event('cancel'));window.LaunchF1?.closeConn?.();const m=document.getElementById('new-session-menu');if(m)m.style.display='none';return 1})()`);
    }
    // 启动中心模型卡「用部门 API key」：保持在启动中心内的连接管理
    await ev(`window.LaunchCenter?.open?.('session')`); await sleep(1500);
    E.launchGw = { present: await ev(`!!window.__e2e.pt('[data-model-card="gw-setup"]')`) };
    if (E.launchGw.present) { await click('[data-model-card="gw-setup"]'); await sleep(1200); E.launchGw.after = await where(); E.launchGw.shot = await shot('E2-launch-gw'); }
    await quit();
  } catch (error) {
    report.errors.push(String(error && error.stack || error));
    try { if (cdp) report.lastShot = await shot('error'); } catch {}
    await quit();
  } finally {
    await gw.close?.();
    report.finished = new Date().toISOString();
    const f = path.join(OUT, `20261220-tk-${LABEL}-report.json`);
    fs.writeFileSync(f, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
  }
}
main();
