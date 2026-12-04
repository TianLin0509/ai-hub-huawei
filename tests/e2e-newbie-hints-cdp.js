'use strict';
// 新用户三条引导提示（2026-12-05）的隔离 Hub 实测：
//   新用户（全新数据目录，预置一份「缺 welink-cli」的首次准备结果）：
//     ③ 首页状态行：模拟当前 5.6.180、最新 5.6.216 → 出现「一键更新」「安装 welink-cli」；
//     ① 报错卡：用真实的 turn-error-help.enhanceCard 处理一张「401 Unauthorized」的助手卡 → 说明下面出现「先在命令行跑通 CodeAgent」；
//     ② 卡片区：模拟第一次提问后 45 秒无输出（直接触发计时到点）→ 卡片区下方出现「打开后台」；随后出现回答 → 立即收起；
//     「知道了」后该条写进状态文件，永久不再出现。
//   老用户（数据目录里首次引导已判为老用户）：三条都不出现，模块不挂钩子。
// 用法：node tests/e2e-newbie-hints-cdp.js --out <目录>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });

async function session(name, prepare, steps) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-newbie-' + name + '-')), data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  prepare(data);
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'newbie-' + name,
      extraEnv: { AI_HUB_NEWBIE_HINTS: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async (expr, label, timeout = 30000) => { for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* 页面还没好 */ } await sleep(200); } throw Error('Timeout ' + label); };
    const shot = async file => { await sleep(400); fs.writeFileSync(file, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); };
    await wait(`!!document.querySelector('.home-welcome-body') && !!window.__newbieHintsTest`, 'home ready');
    await sleep(1500);
    await steps({ c, wait, shot, data });
  } finally {
    try { c?.close?.(); } catch { /* 已断开 */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清 */ }
  }
}

async function run() {
  const i = process.argv.indexOf('--out');
  const out = path.resolve(i > 0 ? process.argv[i + 1] : path.join(os.tmpdir(), 'newbie-hints-e2e'));
  fs.mkdirSync(out, { recursive: true });
  const report = { checks: [] };
  const P = n => path.join(out, `20261205-m28-newbie-${n}.png`);

  // ---------- 新用户 ----------
  await session('new', data => {
    fs.writeFileSync(path.join(data, 'first-run-prep.json'), JSON.stringify({ schema: 1, at: Date.now() - 60000, rows: {
      welink: { id: 'welink', status: 'bad', detail: '没找到 welink-cli', fixes: [{ label: '一键安装', act: 'welink-install' }, { label: '再找一次', act: 'welink-find' }] } }, problems: ['welink'] }));
  }, async ({ c, wait, shot, data }) => {
    const st = await c.eval('window.__newbieHintsTest.state');
    assert.equal(st.newbie, true, '全新数据目录判为新用户');
    // ③ 版本落后（模拟更新状态）+ 缺 welink-cli
    await c.eval(`(()=>{const u=window.__appUpdate||{};const orig=u.state;window.__appUpdate={...u,state:()=>({...(orig?orig():{}),current:'5.6.180',latest:{version:'5.6.216'}})};window.__newbieHintsTest.paintStatus();return true})()`);
    await wait(`!!document.getElementById('newbie-status')`, 'status line');
    const line = await c.eval(`document.getElementById('newbie-status').textContent`);
    assert.match(line, /5\.6\.180.*5\.6\.216/); assert.match(line, /welink-cli/);
    await shot(P('3-home-status'));
    report.checks.push('③ 首页状态行：' + line.replace(/\s+/g, ' ').trim());

    // ① 报错卡要真实会话，见 tests/e2e-newbie-hints-real-cdp.js
    // ② 首问无输出在真实默认会话里测，见 tests/e2e-newbie-hints-real-cdp.js

    // 「知道了」永久关闭 ③
    await c.eval(`document.querySelector('#newbie-status [data-nbh-act="dismiss"]').click()`);
    await wait(`!document.getElementById('newbie-status')`, 'dismissed');
    await sleep(500);
    const saved = JSON.parse(fs.readFileSync(path.join(data, 'newbie-hints.json'), 'utf8'));
    assert.equal(saved.hints.outdated.dismissed, true);
    assert.equal(saved.hints.outdated.shown, 1);
    report.checks.push('「知道了」写入状态文件：' + JSON.stringify(saved.hints));
  });

  // ---------- 老用户 ----------
  await session('old', data => {
    fs.writeFileSync(path.join(data, 'first-steps.json'), JSON.stringify({ completedAt: Date.now() - 5 * 86400000, completedBy: 'existing-user' }));
    fs.writeFileSync(path.join(data, 'first-run-prep.json'), JSON.stringify({ schema: 1, at: Date.now() - 9 * 86400000, rows: {
      welink: { id: 'welink', status: 'bad', detail: '没找到 welink-cli', fixes: [{ label: '一键安装', act: 'welink-install' }] } }, problems: ['welink'] }));
  }, async ({ c, shot }) => {
    const st = await c.eval('window.__newbieHintsTest.state');
    assert.equal(st.newbie, false);
    await c.eval(`(()=>{const u=window.__appUpdate||{};const orig=u.state;window.__appUpdate={...u,state:()=>({...(orig?orig():{}),current:'5.6.180',latest:{version:'5.6.216'}})};window.__newbieHintsTest.paintStatus();
      const box=document.createElement('div');box.id='nbh-demo';box.innerHTML='<div class="turn-card assistant"><div class="turn-body"><p>API Error: 401 Unauthorized</p></div></div>';document.body.append(box);require(['.', 'turn-error-help'].join('/')).enhanceCard(box.querySelector('.turn-card'));
      window.__newbieHintsTest.onPromptStarted({hubSessionId:'sid-old',kind:'codeagent'});return true})()`);
    await sleep(600);
    const none = await c.eval(`({status:!!document.getElementById('newbie-status'),auth:!!document.querySelector('.nbh'),hook:!!window.__newbieHints})`);
    assert.deepEqual(none, { status: false, auth: false, hook: false });
    await c.eval(`document.getElementById('nbh-demo').remove()`);
    await shot(P('0-veteran-none'));
    report.checks.push('老用户：首页状态行、报错卡提示、钩子都不存在');
  });
  report.ok = true;
  console.log(JSON.stringify(report, null, 2));
}

run().catch(e => { console.error(e); process.exitCode = 1; });
