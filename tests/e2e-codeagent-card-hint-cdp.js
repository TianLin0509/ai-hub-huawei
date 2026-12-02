'use strict';
// CodeAgent 卡片视图顶部提示条（renderer/codeagent-card-hint.js，2026-12-02）真实界面走查：隔离 Hub（后台窗口）+ 模拟 CodeAgent，不调模型。
//   新会话卡片视图出现提示且不盖卡片；点提示里的「后台」切到终端、提示收起，切回再出现；
//   写入第一条回答后自动消失、切走再切回也不再出现；点「已知晓」后新会话都不再显示。
// 用法：node tests/e2e-codeagent-card-hint-cdp.js   截图目录用 HUB_E2E_ARTIFACT_DIR 指定
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'card-hint-e2e-'));
const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PERSONAL = path.join(ROOT, 'personal'), LOG = path.join(ROOT, 'fake.jsonl');
const OUT = process.env.HUB_E2E_ARTIFACT_DIR || path.join(ROOT, 'artifacts');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
async function wait(fn, label, timeout = 60000) { const end = Date.now() + timeout; let last; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await sleep(100); } throw Error('Timeout ' + label + (last ? ': ' + last.message : '')); }
function ok(label, condition = true, detail = '') { assert(condition, label + (detail ? ' ' + detail : '')); console.log('PASS ' + label + (detail ? ' ' + detail : '')); }

function writeOneAnswer(file, sessionId) {
  const u = crypto.randomUUID(), a = crypto.randomUUID(), t = Date.now();
  const rows = [
    { type: 'user', sessionId, cwd: WORK, uuid: u, parentUuid: null, timestamp: new Date(t - 2000).toISOString(), message: { role: 'user', content: [{ type: 'text', text: '你好' }] } },
    { type: 'assistant', sessionId, cwd: WORK, uuid: a, parentUuid: u, timestamp: new Date(t - 1000).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: '你好，有什么可以帮你？' }] } },
  ];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
}

async function run() {
  for (const dir of [DATA, WORK, PERSONAL, OUT]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(WORK, '.aiwork-root'), '');
  fs.writeFileSync(path.join(PERSONAL, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'fixture', expiresAt: Date.now() + 72 * 3600e3 } }));
  fs.writeFileSync(path.join(PERSONAL, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  const hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), label: 'card-hint', windowMode: 'background', extraEnv: {
    AI_HUB_WORKSPACE_ROOT: WORK, AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, CODEAGENT_POOL_FAKE_LOG: LOG,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'scan'), CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
  } });
  const c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
  const click = async selector => {
    const xy = await wait(() => c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;const r=e.getBoundingClientRect();if(!r.width)return null;const x=r.left+r.width/2,y=r.top+r.height/2,h=document.elementFromPoint(x,y);if(!(h===e||e.contains(h)))return null;return {x,y}})()`), 'clickable ' + selector);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...xy });
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...xy, button: 'left', clickCount: 1 });
  };
  const shot = async name => { await sleep(300); const image = await c.send('Page.captureScreenshot', { format: 'png' }); const file = path.join(OUT, `20261202-卡片提示条-${name}.png`); fs.writeFileSync(file, Buffer.from(image.data, 'base64')); console.log('SHOT ' + file); };
  const HINT = `document.getElementById('codeagent-card-hint')`;
  const hintShown = () => c.eval(`(()=>{const e=${HINT};return !!e&&!e.hidden&&e.getBoundingClientRect().height>0})()`);
  try {
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait(() => c.eval('document.readyState==="complete"&&typeof selectSession==="function"&&!!window.__codeagentAccountsOpen'), 'app ready');
    const invoke = (channel, payload) => c.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(channel)},${JSON.stringify(payload)})`);
    const newSession = async title => {
      const created = await invoke('create-session', { kind: 'codeagent', opts: { cwd: WORK, title, codeagentAccount: 'personal' } });
      const session = await wait(async () => (await invoke('get-sessions')).find(s => s.id === created.id && s.ccSessionId), 'native identity ' + title, 150000);
      const sid = JSON.stringify(session.id);
      await c.eval(`selectSession(${sid})`);
      await wait(() => c.eval(`activeSessionId===${sid}`), 'selected ' + title);
      if (await c.eval(`currentView!=='card'`)) await c.eval(`applyViewMode('card')`);
      await wait(() => c.eval(`currentView==='card'`), 'card view ' + title);
      return session;
    };

    const s1 = await newSession('hint one');
    await wait(hintShown, 'hint shown on new codeagent session', 8000);
    const geo = await c.eval(`(()=>{const h=${HINT}.getBoundingClientRect(),o=document.getElementById('msg-overlay').getBoundingClientRect(),b=document.getElementById('btn-backstage').getBoundingClientRect();return {hintBottom:Math.round(h.bottom),overlayTop:Math.round(o.top),hintH:Math.round(h.height),text:${HINT}.textContent,backstageVisible:b.width>0}})()`);
    ok('新 CodeAgent 会话卡片视图顶部出现提示', /后台/.test(geo.text) && geo.backstageVisible, geo.text);
    ok('提示条不盖卡片层（卡片层顶部让到提示条下方）', geo.overlayTop >= geo.hintBottom && geo.hintH <= 60, JSON.stringify(geo));
    await shot('1-新会话显示提示');

    await click('#codeagent-card-hint [data-cch="backstage"]');
    await wait(() => c.eval(`currentView==='pty'`), 'switched to backstage');
    ok('点提示里的「后台」切到后台终端，提示收起', !(await hintShown()));
    await shot('2-点后台后');
    await click('#btn-backstage');
    await wait(() => c.eval(`currentView==='card'`), 'back to card');
    await wait(hintShown, 'hint back after returning to card', 8000);
    ok('切回卡片、还没回答，提示仍在');

    // 第一条回答到达：写入会话记录并按正常路径加载卡片。
    const native = fs.readFileSync(LOG, 'utf8').trim().split('\n').map(JSON.parse).find(r => r.hubSession === s1.id && r.configDir);
    writeOneAnswer(path.join(native.configDir, 'projects', WORK.replace(/[^A-Za-z0-9]/g, '-'), s1.ccSessionId + '.jsonl'), s1.ccSessionId);
    await c.eval(`window._loadSessionHistoryToOverlay(${JSON.stringify(s1.id)},{forceScrollBottom:true})`);
    await wait(async () => !(await hintShown()), 'hint auto hides after first answer', 15000);
    const remembered = await c.eval(`JSON.parse(localStorage.getItem('hub:codeagentCardHintAnswered')||'[]').includes(${JSON.stringify(s1.id)})`);
    ok('收到第一条回答后提示自动消失并记住这个会话', remembered);
    await shot('3-有回答后自动消失');

    const s2 = await newSession('hint two');
    await wait(hintShown, 'hint shown on second session', 8000);
    ok('另一个新会话照常显示');
    await c.eval(`selectSession(${JSON.stringify(s1.id)})`);
    await wait(() => c.eval(`activeSessionId===${JSON.stringify(s1.id)}&&currentView==='card'`), 'back to s1');
    await sleep(2000);
    ok('切回已回答的会话不再出现', !(await hintShown()));
    await c.eval(`selectSession(${JSON.stringify(s2.id)})`);
    await wait(hintShown, 'hint shown again on s2', 8000);
    const s2Answered = await c.eval(`JSON.parse(localStorage.getItem('hub:codeagentCardHintAnswered')||'[]').includes(${JSON.stringify(s2.id)})`);
    ok('切会话时上一个会话的卡没有被误算成这个会话的回答', !s2Answered);
    await click('#codeagent-card-hint [data-cch="ack"]');
    await wait(async () => !(await hintShown()), 'hint hidden after ack', 5000);
    ok('点「已知晓」立即关闭', await c.eval(`localStorage.getItem('hub:codeagentCardHintAck')==='v1'`));
    await newSession('hint three');
    await sleep(2500);
    ok('已知晓后新会话不再显示', !(await hintShown()));
    await shot('4-已知晓后新会话');
    console.log('ALL PASS');
  } finally {
    try { c.close(); } catch {}
    await gracefulQuit(hub).catch(() => {});
  }
}

run().catch(error => { console.error('FAIL', error && error.stack || error); process.exitCode = 1; });
