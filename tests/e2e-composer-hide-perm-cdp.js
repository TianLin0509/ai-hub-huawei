'use strict';
// 输入框「收起」全局保持 + 「权限」选择框：隔离 Hub（隐藏窗口、独立数据目录、模拟 CodeAgent），1440×900，真实鼠标点击。
//   node tests/e2e-composer-hide-perm-cdp.js --shots <截图目录> [--prefix <文件名前缀>]
// 路径：看权限选择框 → 打开菜单 → 收起 → 切到另一个会话 → 新建会话 → 重启 Hub → 始终收起 → 别处写字临时展开 → 点「展开输入框」恢复。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback; };

function seed(dir) {
  const { writeProbed } = require(path.join(REPO, 'core/codeagent-model-probe'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'capture-personal', expiresAt: Date.now() + 86400000 } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  writeProbed(path.join(dir, 'hub-models.json'), { models: ['GLM-5.2-WX-Auto'], defaultModel: 'GLM-5.2-WX-Auto', source: 'test-fixture' });
}

const STATE = `(() => {
  const bar = document.querySelector('#terminal-panel .floating-input-bar');
  if (!bar) return null;
  const vis = e => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const r = bar.getBoundingClientRect();
  return { sid: bar.dataset.sessionId, collapsed: bar.classList.contains('composer-is-collapsed'),
    inputVisible: vis(bar.querySelector('.floating-input-box')), expandVisible: vis(bar.querySelector('.composer-expand')),
    collapseVisible: vis(bar.querySelector('.composer-collapse')), chip: bar.querySelector('.composer-permission')?.textContent || null,
    barH: Math.round(r.height), pref: localStorage.getItem('hub.sessionComposer.collapsed.v1'),
    clip: { x: 0, y: Math.max(0, r.y - 330), width: innerWidth, height: Math.min(innerHeight, r.bottom + 4) - Math.max(0, r.y - 330), scale: 1 } };
})()`;

async function run() {
  const shots = arg('shots', path.join(REPO, 'artifacts'));
  const prefix = arg('prefix', '20261207-m61');
  fs.mkdirSync(shots, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-hideperm-')), data = path.join(root, 'data'), work = path.join(root, 'work'), personal = path.join(root, 'personal');
  for (const dir of [data, work, path.join(root, 'scan')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  seed(personal);
  const ev = { steps: [], rendererErrors: [], shots: [] };
  const check = (name, ok, detail) => { ev.steps.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) }); };
  const extraEnv = { AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/help-ask-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CODEAGENT_POOL_FAKE_LOG: path.join(root, 'fake.jsonl'),
    CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex') };
  let hub, c;
  const boot = async label => {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label, extraEnv });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') ev.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch {} });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait('typeof selectSession === "function"', 'renderer ready');
    await sleep(1500);
  };
  const wait = async (expr, what, timeout = 30000) => {
    let last; for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(200); }
    throw Error('Timeout ' + what + (last ? ': ' + last : ''));
  };
  const click = async selector => {
    const xy = await c.eval(`(()=>{const b=document.querySelector(${JSON.stringify(selector)});if(!b||!b.getClientRects().length)return null;const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    if (!xy) throw Error('not clickable: ' + selector);
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...xy });
    await sleep(500);
  };
  const shot = async (name, clip) => {
    const file = path.join(shots, `${prefix}-${name}.png`);
    const st = clip || (await c.eval(STATE))?.clip;
    // 本机负载高时截图偶尔超时：重试一次；仍失败只记下，不让功能检查中断（截图是证据，不是被测功能）。
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        fs.writeFileSync(file, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png', ...(st ? { clip: st } : {}) })).data, 'base64'));
        ev.shots.push(file);
        return;
      } catch (error) { if (attempt === 2) (ev.shotErrors ||= []).push(name + ': ' + error.message); else await sleep(2000); }
    }
  };
  const create = async (title, extra = {}) => {
    const created = await c.eval(`ipcRenderer.invoke('create-session',${JSON.stringify({ kind: 'codeagent', opts: { cwd: work, title, codeagentRunMode: 'pty', ...extra } })})`);
    if (!created?.id) throw Error('create failed ' + JSON.stringify(created));
    await sleep(2500);
    await c.eval(`selectSession(${JSON.stringify(created.id)})`);
    await wait(`document.querySelector('#terminal-panel .floating-input-bar')?.dataset.sessionId===${JSON.stringify(created.id)}`, 'bar for ' + title);
    await sleep(1200);
    await c.eval(`[...document.querySelectorAll('button')].filter(b=>b.textContent.trim()==='知道了'&&b.offsetParent).forEach(b=>b.click())`);
    return created.id;
  };
  try {
    await boot('hideperm-1');
    let a = await create('示例 A：收起与权限', { permissionMode: 'default' });
    let st = await c.eval(STATE);
    check('默认不收起（默认体验不变）', !st.collapsed && st.inputVisible && st.collapseVisible, st.chip);
    check('权限选择框在输入框工具条上，显示当前档', /^权限 · /.test(st.chip || ''), st.chip);
    await shot('1-composer-default');
    await click('#terminal-panel .composer-permission');
    const menu = await c.eval(`(()=>{const m=document.querySelector('#terminal-panel .composer-permission-popover');if(!m||m.hidden)return null;return {items:[...m.querySelectorAll('.cs-item')].map(b=>({t:b.querySelector('.cs-label').textContent,dis:b.disabled,on:b.classList.contains('on')})),note:m.querySelector('.cs-note')?.textContent}})()`);
    check('权限菜单五档全列、当前档打勾；CodeAgent 终端写明「换权限要新建会话」及原因', menu && menu.items.length === 5 && menu.items.some(i => i.on)
      && /续接后仍按开会话时的权限执行/.test(menu.note || ''), menu);
    await shot('2-permission-menu', { x: 0, y: 0, width: 1440, height: 900, scale: 1 });
    // CodeAgent 终端点「完全放开」：确认「用新权限新建会话」，带风险提示。
    await click('#terminal-panel .composer-permission-popover .cs-item[data-mode="bypassPermissions"]');
    const confirm = await c.eval(`document.querySelector('#terminal-panel .composer-permission-popover .cs-confirm')?.innerText||''`);
    check('点档位先确认「用新权限新建会话」，完全放开带风险提示', /新建会话/.test(confirm) && /完全放开/.test(confirm) && /不再问你/.test(confirm), confirm.slice(0, 160));
    await shot('3-new-session-confirm', { x: 0, y: 0, width: 1440, height: 900, scale: 1 });
    const before = await c.eval(`[...sessions.keys()]`);
    await click('#terminal-panel .composer-permission-popover [data-new]');
    const busyText = await c.eval(`document.querySelector('#terminal-panel .composer-permission')?.textContent`);
    ev.busyText = busyText;
    const fresh = await wait(`(()=>{const b=document.querySelector('#terminal-panel .floating-input-bar');const id=b?.dataset.sessionId;return id&&!${JSON.stringify(before)}.includes(id)?id:null})()`, 'new session selected', 40000).catch(() => null);
    ev.afterNew = fresh ? await c.eval(`(()=>{const n=sessions.get(${JSON.stringify(fresh)});const o=sessions.get(${JSON.stringify(a)});return {newMode:n?.permissionMode,newCwd:n?.cwd,oldMode:o?.permissionMode,oldStatus:o?.status,oldCwd:o?.cwd}})()`) : null;
    check('点下即有反馈，新会话用所选权限建好并切过去，原会话保留原档', /新建中|权限/.test(busyText || '') && ev.afterNew && ev.afterNew.newMode === 'bypassPermissions'
      && ev.afterNew.oldMode === 'default' && ev.afterNew.newCwd === ev.afterNew.oldCwd, { busyText, afterNew: ev.afterNew });
    await shot('4-new-session-created', { x: 0, y: 0, width: 1440, height: 900, scale: 1 });
    await sleep(1500);
    if (fresh) a = fresh;
    // 收起。
    await click('#terminal-panel .composer-collapse');
    st = await c.eval(STATE);
    check('点收起：输入框藏起、出现「展开输入框」、偏好记下', st.collapsed && !st.inputVisible && st.expandVisible && st.pref === '1', { barH: st.barH });
    await shot('5-collapsed');
    const b = await create('示例 B：新建会话');
    st = await c.eval(STATE);
    check('新建会话也是收起的', st.sid === b && st.collapsed && st.expandVisible, { barH: st.barH });
    await c.eval(`selectSession(${JSON.stringify(a)})`);
    await wait(`document.querySelector('#terminal-panel .floating-input-bar')?.dataset.sessionId===${JSON.stringify(a)}`, 'back to A');
    await sleep(800);
    st = await c.eval(STATE);
    check('切回原会话仍收起', st.collapsed && !st.inputVisible);
    // 重启 Hub。
    try { c.ws.close(); } catch {}
    await gracefulQuit(hub);
    await boot('hideperm-2');
    await c.eval(`selectSession(${JSON.stringify(a)})`).catch(() => {});
    await wait(`document.querySelector('#terminal-panel .floating-input-bar')`, 'bar after restart', 40000);
    await sleep(1500);
    st = await c.eval(STATE);
    check('重启 Hub 后仍收起', st.collapsed && st.expandVisible && st.pref === '1', { sid: st.sid });
    await shot('6-collapsed-after-restart');
    // 别处往输入框写字（与首页带问题、进度条「继续」同一写法）：只把这个输入框临时展开，偏好不变。
    await c.eval(`(()=>{const i=document.querySelector('#terminal-panel .floating-input-box');i.textContent='引用：上一条回答里的结论';i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await sleep(500);
    st = await c.eval(STATE);
    check('收起时别处写字：这个输入框临时展开、全局偏好不变', !st.collapsed && st.inputVisible && st.pref === '1');
    await shot('7-revealed-by-quote');
    await c.eval(`(()=>{const i=document.querySelector('#terminal-panel .floating-input-box');i.textContent='';i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await click('#terminal-panel .composer-collapse');
    await click('#terminal-panel .composer-expand');
    st = await c.eval(STATE);
    check('点「展开输入框」恢复正常，偏好清掉', !st.collapsed && st.inputVisible && st.pref === null && /^权限 · /.test(st.chip || ''));
    await shot('8-expanded');
    ev.rendererErrors = ev.rendererErrors.filter(Boolean);
  } catch (error) {
    ev.error = error.message;
    ev.stateAtError = await c?.eval(STATE).catch(() => null);
    ev.statusAtError = await c?.eval(`(()=>{const id=document.querySelector('#terminal-panel .floating-input-bar')?.dataset.sessionId;const s=id&&sessions.get(id);return s?{status:s.status,permissionMode:s.permissionMode,kind:s.kind}:null})()`).catch(() => null);
    await shot('error', { x: 0, y: 0, width: 1440, height: 900, scale: 1 }).catch(() => {});
    check('无异常跑完', false, error.message);
  } finally {
    try { c?.ws?.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  ev.pass = ev.steps.every(s => s.ok);
  console.log(JSON.stringify(ev, null, 1));
  process.exitCode = ev.pass ? 0 : 1;
}
run().catch(e => { console.error(e.stack || e.message); process.exit(1); });
