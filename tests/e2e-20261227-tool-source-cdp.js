'use strict';
// 从「部门 API」给单个工具选来源，再从「管理」改名，重开同一份隔离数据复查。
// 只连接随机本地端口。测试窗口和用户目录均由 hub-launcher 隔离。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { startFakeAscend } = require('./helpers/fake-ascend-gateway');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().on('error', reject);
  s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); });
});

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-source-'));
  const home = path.join(root, 'home'), dataDir = path.join(root, 'data'), roaming = path.join(home, 'AppData', 'Roaming');
  for (const dir of [dataDir, roaming]) fs.mkdirSync(dir, { recursive: true });
  const gateway = await startFakeAscend({ key: ['sk', 'e2eToolSource', 'IsolatedFixtureOnly'].join('-') });
  let hub, page, dept;
  const check = (label, ok) => { console.log(ok ? 'PASS' : 'FAIL', label); if (!ok) process.exitCode = 1; };
  const ev = expr => page.eval(expr);
  async function until(expr, label, timeout = 25000) {
    const end = Date.now() + timeout;
    do { if (await ev(expr)) return; await wait(140); } while (Date.now() < end);
    throw Error('等待超时 ' + label);
  }
  async function click(sel) {
    const arg = JSON.stringify(sel);
    await until(`!!window.__toolButton(${arg})`, sel);
    const p = await ev(`(()=>{const b=window.__toolButton(${arg});b.scrollIntoView({block:'center',behavior:'instant'});const r=b.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { ...p, type, button: 'left', clickCount: 1 });
  }
  async function start() {
    const cwd = path.join(__dirname, '..');
    hub = await launchIsolatedHub({ entryPath: cwd, cwd, dataDir, port: await freePort(), windowMode: 'hidden', label: 'tool-source',
      extraEnv: { USERPROFILE: home, APPDATA: roaming, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex') } });
    page = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 40000 });
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('document.readyState==="complete" && !!window.__hubTokenOpen && !!window.WorkspaceController', '打开主窗口', 60000);
    await ev(`window.__toolButton=s=>[...document.querySelectorAll(s)].find(b=>!b.disabled && b.getClientRects().length && getComputedStyle(b).visibility!=='hidden');true`);
    await wait(1000);
  }
  async function stop() {
    page?.close?.(); page = null;
    if (hub) await gracefulQuit(hub);
    hub = null;
  }
  async function token() {
    await click('#btn-rail-accounts');
    await until('!document.getElementById("codeagent-accounts-page").hidden', 'Token');
    await wait(500);
    if (!await ev(`document.querySelector('#codeagent-accounts-page .caa-main')?.dataset.tkView==='dept'`)) await click('[data-tk="nav"][data-v="dept"]');
    await until(`!!window.__toolButton('[data-tk-conn-slot] [data-cn="tool-set"]')`, '工具列表');
    await wait(700);
  }
  const tool = '[data-tk-conn-slot] [data-cn-tool="deepseek-acp"]';
  const gatewayTab = '#company-api-dialog [data-api-mode="gateway"]';
  const form = '#company-api-dialog [data-src-connect]';
  const back = '#company-api-dialog .company-api-close.is-back';
  const pick = () => ev(`(async()=>{const p=(await require('electron').ipcRenderer.invoke('company-api:get')).providers;
    const launch=require(${JSON.stringify('./launch-model-cards')}).defaultPick('deepseek-acp',p['deepseek-acp']);
    return {picked:p['deepseek-acp']?.launchPick?.gatewayId||'',model:p['deepseek-acp']?.launchPick?.model||'',launch:launch?.gatewayId||'',
      claude:p.claude?.launchPick?.gatewayId||'',codex:p.codex?.launchPick?.gatewayId||'',backend:p['deepseek-acp']?.backend||''}})()`);
  async function save() {
    await click(form + ' button[type="submit"]');
    await until(`(()=>{const f=document.querySelector('${form}');return !!f && !f.querySelector('[type="submit"]').disabled && !!f.querySelector('[role="status"]').innerText.trim()})()`, '保存结果', 65000);
    return ev(`document.querySelector('${form} [role="status"]').innerText.slice(0,130)`);
  }
  try {
    await start();
    // 先有部门网关，界面才会提供切回它的选项。此处不改变三个工具原来的线路。
    dept = await startFakeAscend({ key: 'local-fixture-department-only' });
    const configured = await ev(`require('electron').ipcRenderer.invoke('api-gateway:save',${JSON.stringify({
      baseURL: dept.baseURL, apiKey: dept.key, useFor: [],
    })}).then(r=>r.ok)`);
    if (!configured) throw Error('隔离的部门网关未就绪');
    const source = await ev(`(async()=>{const r=await require('electron').ipcRenderer.invoke('api-sources:add',${JSON.stringify({
      label: '部门备用', named: true, baseURL: gateway.baseURL, apiKey: gateway.key, model: ''
    })});return r.ok ? r.sourceId : ''})()`);
    if (!/^src_[a-z0-9_]+$/.test(source)) throw Error('未生成隔离的具名来源');
    const before = await pick();
    await token();
    await click(tool + ' [data-cn="tool-set"]');
    await click(gatewayTab);
    await click(`[data-src-select="${source}"]`);
    const msg = await save();
    const chosen = await pick();
    console.log('保存提示', msg);
    check('工具保存已验证的来源和模型', chosen.picked === source && chosen.model && chosen.launch === source);
    check('原有路由和另两个工具不变', chosen.backend === before.backend && !chosen.claude && !chosen.codex);
    await click(back);
    await click(`#hub-conn-dialog [data-cn-src="${source}"] [data-cn="src-manage"]`);
    await click(form + ' input[name="label"]');
    await ev(`document.querySelector('${form} input[name="label"]').select();true`);
    await page.send('Input.insertText', { text: '部门备用二' });
    const renamed = await save();
    check('来源管理只改资料', /已保存/.test(renamed) && JSON.stringify(await pick()) === JSON.stringify(chosen));
    await stop();
    await start();
    const restored = await pick();
    check('重启后保留工具的来源和模型', restored.launch === source && restored.model === chosen.model && !restored.claude);
    await ev(`window.WorkspaceController.openNewSessionModal({kind:'deepseek-acp'});true`);
    await until(`(()=>{ const s=window.WorkspaceController.launchSnapshot();return s.kind==='deepseek-acp' && !!s.companyPick })()`,'启动中心模型');
    const launch = await ev(`(()=>{
      const s=window.WorkspaceController.launchSnapshot();
      const selected=[...document.querySelectorAll('#new-session-model-cards [data-model-card]')].filter(el=>
        el.matches('[aria-pressed="true"],[aria-checked="true"],.active,.selected,.is-selected')).map(el=>el.dataset.modelCard);
      window.WorkspaceController.closeNewSessionModal();
      return {source:s.companyPick?.gatewayId,model:s.companyPick?.model,selected};
    })()`);
    console.log('UI-state',JSON.stringify(launch));
    check('真正打开启动中心后选中同一张来源模型卡', launch.source===source && launch.model===chosen.model &&
      launch.selected.includes('gw@'+source+':'+chosen.model));
    await token();
    check('概览回显工具和来源新名称', await ev(`document.querySelector('${tool}').innerText.includes('部门备用二')`));
    await click(tool + ' [data-cn="tool-set"]');
    await until(`!!window.__toolButton('${gatewayTab}')`, '重开面板');
    const onSource = `!!document.querySelector('[data-src-chip="${source}"][aria-current="true"]')`;
    const active = await ev(`document.querySelector('${gatewayTab}').getAttribute('aria-checked')==='true' && ${onSource}`);
    check('重开设置自动定位已选来源', active);
    if (!active) return;
    await click('[data-api-kind="claude"]');
    await click(gatewayTab);
    check('切换工具不把上一个来源套给它', !await ev(onSource));
    await click('[data-api-kind="deepseek-acp"]');
    await until(onSource, '切回原工具');
    await click(form + ' input[name="baseURL"]');
    await ev(`document.querySelector('${form} input[name="baseURL"]').select();true`);
    await page.send('Input.insertText', { text: gateway.origin + '/changed/v1' });
    const failed = await save();
    check('改地址未重新授权时不发送旧密钥且保留原选择', /地址改了/.test(failed) && JSON.stringify(await pick()) === JSON.stringify(restored));

    // 同一位用户切回原来的部门网关。保存确实生效，但曾因来源列表刷新再次重画，提示只闪过一帧。
    await click('[data-src-select="default"]');
    const original = '#company-api-dialog [data-gateway-form]';
    if (!await ev(`document.querySelector('${original}').elements.baseURL.value===${JSON.stringify(dept.baseURL)}`)) throw Error('测试网关地址不符');
    const requests = dept.seen.length;
    await click(original + ' button[type="submit"]');
    await until(`(async()=>{const p=(await require('electron').ipcRenderer.invoke('company-api:get')).providers['deepseek-acp'];
      return p.upstream==='gateway' && !p.launchPick})()`, '切回原网关');
    await wait(1200);
    const backToDefault = await pick();
    check('切回原网关后不再沿用其他来源', backToDefault.launch === 'default' && !backToDefault.picked && dept.seen.length > requests);
    check('切回原网关后仍能读到保存结果', await ev(`document.querySelector('${original} [role="status"]')?.innerText.includes('已保存')`));
  } finally {
    try { await stop(); } finally { await Promise.all([gateway.close(), dept?.close()]); }
    if (path.dirname(root) === os.tmpdir() && path.basename(root).startsWith('tool-source-')) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
main().catch(e => { console.error('FAIL', e.stack); process.exitCode = 1; });
