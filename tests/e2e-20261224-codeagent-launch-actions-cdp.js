'use strict';
// CodeAgent 启动选模型期间的「现在就发／打开后台」（renderer/launch-phase-actions.js）真实界面走查：隔离 Hub（后台窗口）+ 模拟 CodeAgent，不调模型。
// 进度事件由测试在页面里触发，看按钮出现时机、布局、点击结果；认不出菜单时放不放行由单测 unit-20261224-codeagent-unrecognized-2913 管。
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-actions-e2e-'));
const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PERSONAL = path.join(ROOT, 'personal');
const OUT = process.env.HUB_E2E_ARTIFACT_DIR || path.join(ROOT, 'artifacts');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
async function wait(fn, label, timeout = 60000) { const end = Date.now() + timeout; let last; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await sleep(100); } throw Error('Timeout ' + label + (last ? ': ' + last.message : '')); }
function ok(label, condition = true, detail = '') { assert(condition, label + (detail ? ' ' + detail : '')); console.log('PASS ' + label + (detail ? ' ' + detail : '')); }

async function run() {
  for (const dir of [DATA, WORK, PERSONAL, OUT]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(WORK, '.aiwork-root'), '');
  fs.writeFileSync(path.join(PERSONAL, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'fixture', expiresAt: Date.now() + 72 * 3600e3 } }));
  fs.writeFileSync(path.join(PERSONAL, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  const hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), label: 'launch-actions', windowMode: 'background', extraEnv: {
    AI_HUB_WORKSPACE_ROOT: WORK, AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, CODEAGENT_POOL_FAKE_LOG: path.join(ROOT, 'fake.jsonl'),
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'scan'), CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
  } });
  try {
    const c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
    const shot = async name => { const image = await c.send('Page.captureScreenshot', { format: 'png' }); const file = path.join(OUT, `20261224-启动按钮-${name}.png`); fs.writeFileSync(file, Buffer.from(image.data, 'base64')); console.log('SHOT ' + file); };
    const size = width => c.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await size(1440);
    await wait(() => c.eval('document.readyState==="complete"&&typeof selectSession==="function"&&!!window.__codeagentAccountsOpen'), 'app ready');
    const invoke = (channel, payload) => c.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(channel)},${JSON.stringify(payload)})`);
    const created = await invoke('create-session', { kind: 'codeagent', opts: { cwd: WORK, title: '新版适配', codeagentAccount: 'personal' } });
    await wait(async () => (await invoke('get-sessions')).find(s => s.id === created.id && s.ccSessionId), 'native identity', 90000);
    const sid = JSON.stringify(created.id);
    await c.eval(`selectSession(${sid})`);
    await wait(() => c.eval(`activeSessionId===${sid}`), 'selected');
    await c.eval(`currentView!=='card'&&applyViewMode('card')`);
    await wait(() => c.eval(`currentView==='card'`), 'card view');
    await c.eval(`document.querySelectorAll('dialog[open]').forEach(d=>d.close())`);

    const phase = payload => c.eval(`(require('electron').ipcRenderer.emit('codeagent-launch-phase',{},${JSON.stringify({ sessionId: created.id, ...payload })}),true)`);
    const look = async () => JSON.parse(await c.eval(`JSON.stringify((()=>{const i=document.querySelector('#msg-overlay .streaming-indicator');if(!i)return {shown:false,buttons:[]};
      const o=document.getElementById('msg-overlay').getBoundingClientRect();
      return {shown:true,label:i.dataset.label,buttons:[...i.querySelectorAll('.launch-phase-actions button')].map(b=>{const r=b.getBoundingClientRect();const h=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return {text:b.textContent,hit:h===b,inside:r.right<=o.right+1&&r.bottom<=innerHeight}})}})())`));
    const click = async action => {
      const xy = JSON.parse(await c.eval(`JSON.stringify((()=>{const r=document.querySelector('[data-launch-action="${action}"]').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})())`));
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...xy, button: 'left', clickCount: 1 });
    };

    const waiting = { label: '正在切换到 GLM-5.2：等 CodeAgent 的模型菜单出来', picking: true };
    await phase({ clear: true });
    await phase({ ...waiting, canSendNow: true });
    ok('刚开始不出按钮', (await look()).buttons.length === 0);
    await wait(async () => (await look()).buttons.length === 2, '第 2 秒起出现两个按钮', 6000);
    let s = await look();
    ok('两个按钮都看得见、点得到、不出界', s.buttons.map(b => b.text).join() === '现在就发,打开后台' && s.buttons.every(b => b.hit && b.inside), JSON.stringify(s));
    await shot('1-1440宽');
    await size(900); await sleep(300);
    s = await look();
    ok('900 宽也点得到、不出界', s.buttons.length === 2 && s.buttons.every(b => b.hit && b.inside), JSON.stringify(s));
    await shot('2-900宽');
    await size(1440); await sleep(200);

    await click('send-now');
    await wait(() => c.eval(`/这一步已经结束/.test(document.body.innerText)`), '没有消息在等时点「现在就发」给出说明', 5000);
    ok('点「现在就发」走到主进程；没有消息在等时说明已结束，按钮恢复可点', !(await c.eval(`document.querySelector('[data-launch-action="send-now"]').disabled`)));
    await phase(waiting);
    await wait(async () => (await look()).buttons.map(b => b.text).join() === '打开后台', '没有消息在等时只留「打开后台」', 4000);
    ok('没有消息在等时只留「打开后台」');
    await click('open-backstage');
    await wait(() => c.eval(`currentView==='pty'`), '点「打开后台」切到终端', 8000);
    ok('点「打开后台」切到终端');
    await phase({ clear: true });
    await c.eval(`applyViewMode('card')`);
    await wait(async () => (await look()).buttons.length === 0, '这一步结束后按钮收起', 5000);
    ok('这一步结束后按钮收起');
    console.log('ALL PASS');
  } finally { await gracefulQuit(hub).catch(() => {}); }
}
run().catch(error => { console.error('FAIL', error && error.stack || error, error && error.logTail || ''); process.exitCode = 1; });
