'use strict';
// Issue #526（Ctrl+点击网页链接外开）与 #206（等你确认提示音）隔离 Hub 实测：隐藏窗口、1440×900。
//   node tests/capture-20261208-link-chime-cdp.js --out <目录> [--label before|after]
// 流程：建 CodeAgent 会话 → 在对话卡片区放一条网页链接 → 真实鼠标事件 Ctrl+点击、普通点击（系统浏览器调用被替换成记录）
// → 设置页「通知」打开提示音开关 → 主进程会转发的 permission-request 钩子事件送进渲染进程 → 看是否响、是否重复响
// → 周边：发消息收尾、切会话、重启 Hub 后开关仍在且启动不补响。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const ENTRY = path.resolve(process.env.HUB_E2E_ENTRY || REPO);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });

function seed(dir) {
  const { writeProbed } = require(path.join(REPO, 'core/codeagent-model-probe'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'capture-personal', expiresAt: Date.now() + 86400000 } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  writeProbed(path.join(dir, 'hub-models.json'), { models: ['GLM-5.2-WX-Auto'], defaultModel: 'GLM-5.2-WX-Auto', source: 'test-fixture' });
}

async function run(out, label) {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'link-chime-')), data = path.join(root, 'data'), work = path.join(root, 'work'), personal = path.join(root, 'personal');
  for (const dir of [data, work, path.join(root, 'scan')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  seed(personal);
  const ev = { label, entry: ENTRY, shots: [], rendererErrors: [], steps: {}, startedAt: new Date().toISOString() };
  const extraEnv = { AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CODEAGENT_POOL_FAKE_LOG: path.join(root, 'fake.jsonl'),
    CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex') };
  let hub, c;
  const wait = async (expr, what, timeout = 30000) => {
    let last; for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(250); }
    throw Error('Timeout ' + what + (last ? ': ' + last : ''));
  };
  const open = async () => {
    hub = await launchIsolatedHub({ entryPath: ENTRY, cwd: ENTRY, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'link-chime-' + label, extraEnv });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') ev.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch {} });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait('typeof selectSession === "function"', 'renderer ready');
    await sleep(1500);
    // 系统浏览器调用改成记录（不真的拉起浏览器）；提示音合成改成计数（隐藏窗口没有声卡输出也能数到）。
    await c.eval(`(()=>{window.__ext=[];require('electron').shell.openExternal=async u=>{window.__ext.push(u)};
      const Real=window.AudioContext;window.__osc=0;window.AudioContext=class extends Real{createOscillator(){window.__osc++;return super.createOscillator()}};return true})()`);
  };
  const shot = async name => {
    await sleep(300);
    const image = Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64');
    const file = path.join(out, `20261208-m84-${label}-${name}.png`);
    fs.writeFileSync(file, image); ev.shots.push(file);
  };
  const click = async (sel, modifiers = 0) => {
    const box = await c.eval(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(sel)})].find(x=>x.offsetParent!==null);if(!e)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    if (!box) return false;
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1, modifiers });
    return true;
  };
  const previewState = () => c.eval(`(()=>{const p=document.getElementById('preview-panel');return {visible:!!p&&p.style.display!=='none'&&p.offsetParent!==null,ext:[...window.__ext],toast:(()=>{const t=document.getElementById('gc-fork-toast');return t&&t.style.display!=='none'?t.textContent:''})()}})()`);
  const closePreview = () => c.eval(`(()=>{const b=document.getElementById('preview-close')||document.querySelector('.preview-close');if(b){b.click();return true}return false})()`);
  const hook = (sid, event, extra = {}) => c.eval(`require('electron').ipcRenderer.emit('hook-event',{},${JSON.stringify({ event, sessionId: sid, eventAt: Date.now(), ...extra })})`);
  const chime = () => c.eval(`({osc:window.__osc,state:window.__hubE2E&&window.__hubE2E.approvalChime?window.__hubE2E.approvalChime.state():null})`);
  try {
    await open();
    const mk = async title => { const r = await c.eval(`ipcRenderer.invoke('create-session',${JSON.stringify({ kind: 'codeagent', opts: { cwd: work, title } })})`); if (!r?.id) throw Error('会话没建起来：' + JSON.stringify(r)); return r.id; };
    const sid = await mk('示例：带网页链接的会话');
    const sid2 = await mk('示例：另一个会话');
    await c.eval(`selectSession(${JSON.stringify(sid)})`);
    await wait(`!!document.querySelector('.floating-input-bar[data-session-id="${sid}"] .floating-input-box')`, 'composer');
    await sleep(4000);
    // ---- #526 ----
    // 卡片区放一条和 Markdown 渲染出来一样的网页链接。
    await c.eval(`(()=>{const host=document.getElementById('terminal-panel')||document.body;const d=document.createElement('div');d.id='m84-link-card';d.className='m84-card';
      d.style.cssText='position:absolute;left:40%;top:30%;z-index:50;padding:14px 18px;background:var(--bg-elevated,#fff);border:1px solid #ccd;border-radius:8px;font-size:14px';
      d.innerHTML='参考资料：<a href="https://example.com/issue526">https://example.com/issue526</a>';host.appendChild(d);return true})()`);
    await click('#m84-link-card a', 2); await sleep(500);
    ev.steps.ctrlClick = await previewState(); await shot('526-1-ctrl-click');
    await closePreview(); await sleep(500);
    await click('#m84-link-card a', 0); await sleep(2000);
    ev.steps.plainClick = await previewState(); await shot('526-2-plain-click');
    await closePreview(); await sleep(600);
    await c.eval(`document.getElementById('m84-link-card')?.remove()`);
    // ---- #206 ----
    ev.steps.chimeDefault = await c.eval(`localStorage.getItem('hub.approvalChime')`);
    // 默认关：等你确认不响
    await hook(sid2, 'prompt'); await sleep(500); await hook(sid2, 'permission-request', { toolName: 'Bash', toolInput: { command: 'echo hi' } }); await sleep(1500);
    ev.steps.offWaiting = await chime();
    await hook(sid2, 'stop', { lastAssistantMessage: '好的' }); await sleep(800);
    // 设置页「通知」打开开关（真实点击）
    await c.eval(`openConfigModal()`); await wait(`!!document.getElementById('cfg-tab-notify')`, 'config tabs');
    await click('#cfg-tab-notify'); await sleep(600);
    const before = (await chime()).osc;
    await click('#cfg-approval-chime'); await sleep(600);
    ev.steps.toggleOn = { checked: await c.eval(`document.getElementById('cfg-approval-chime').checked`), stored: await c.eval(`localStorage.getItem('hub.approvalChime')`), previewOsc: (await chime()).osc - before };
    await click('#cfg-approval-chime-test'); await sleep(300);
    ev.steps.testButton = await c.eval(`document.getElementById('cfg-approval-chime-test').textContent`);
    ev.steps.notifyTabScroll = await c.eval(`(()=>{const m=document.querySelector('#config-modal .config-body, #config-modal .modal-body, #config-modal');const s=[...document.querySelectorAll('#config-modal *')].find(e=>e.scrollHeight>e.clientHeight+4&&getComputedStyle(e).overflowY!=='visible');return s?{scrollH:s.scrollHeight,clientH:s.clientHeight}:null})()`);
    await shot('206-1-settings-notify');
    await c.eval(`(()=>{const b=document.getElementById('config-close')||document.querySelector('#config-modal .modal-close');if(b)b.click();return true})()`); await sleep(600);
    // 开启后：另一会话进入等权限 → 响一次；同一次等待再刷新不重复响
    const o1 = (await chime()).osc;
    await hook(sid2, 'prompt'); await sleep(500);
    await hook(sid2, 'permission-request', { toolName: 'Bash', toolInput: { command: 'rm -rf build' } }); await sleep(1500);
    const o2 = (await chime()).osc;
    await c.eval(`renderSessionList()`); await sleep(500); await c.eval(`renderSessionList()`); await sleep(500);
    const o3 = (await chime()).osc;
    ev.steps.onWaiting = { osc: o2 - o1, repeatOsc: o3 - o2, state: (await chime()).state, sidebarWaiting: await c.eval(`(()=>{const r=document.querySelector('[data-session-id="${sid2}"]');return r?r.innerText.slice(0,120):null})()`) };
    await shot('206-2-waiting');
    // 周边：处理完（收尾）→ 切会话 → 发消息
    await hook(sid2, 'stop', { lastAssistantMessage: '已完成。' }); await sleep(1000);
    await c.eval(`selectSession(${JSON.stringify(sid2)})`); await sleep(1500);
    ev.steps.afterStopSwitch = { state: (await chime()).state, active: await c.eval('activeSessionId') };
    // 重启 Hub：开关仍在；启动前就在等的不补响
    await hook(sid, 'prompt'); await sleep(300); await hook(sid, 'permission-request', { toolName: 'Edit' }); await sleep(1200);
    try { c.ws.close(); } catch {}
    await gracefulQuit(hub); hub = null;
    await open();
    await sleep(5000);
    ev.steps.afterRestart = { stored: await c.eval(`localStorage.getItem('hub.approvalChime')`), osc: (await chime()).osc, state: (await chime()).state };
    await shot('206-3-after-restart');
  } finally {
    try { c?.ws?.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(e => { ev.quitError = e.message; });
    ev.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(out, `20261208-m84-${label}-evidence.json`), JSON.stringify(ev, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  return ev;
}

if (require.main === module) {
  const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
  const label = arg('--label') || 'after';
  const out = arg('--out') || path.join(REPO, 'artifacts', 'link-chime');
  run(out, label).then(e => console.log(JSON.stringify({ steps: e.steps, errors: e.rendererErrors.slice(0, 3) }, null, 1)))
    .catch(e => { console.error(e && e.stack || e); process.exitCode = 1; });
}
module.exports = { run };
