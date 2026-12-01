'use strict';
// 面板边界拖拽真机验收（2026-12-01）：隔离 Electron + CDP 真实鼠标事件。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const net = require('node:net');
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}
async function waitFor(client, expr, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { if (await client.eval(expr)) return; } catch (_) {}
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('waitFor 超时：' + expr);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-edge-resize-'));
const out = path.resolve('artifacts', '20261201-edge-resize-e2e');
fs.mkdirSync(out, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const SESSION_SASH = '#session-sidebar + .hub-edge-sash';
const QUOTA_SASH = '.hub-edge-sash[data-edge="left"]';
let hub, c;
const report = { checks: [] };
const check = (v, label) => { assert(v, label); report.checks.push(label); console.log('PASS ' + label); };
const shot = async name => {
  const r = await c.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(out, `20261201-edge-resize-${name}.png`), Buffer.from(r.data, 'base64'));
};
const mouse = (type, x, y, extra = {}) => c.send('Input.dispatchMouseEvent', {
  type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1, ...extra,
});
const widthOf = sel => c.eval(`Math.round(document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect().width)`);
const sashInfo = sel => c.eval(`(()=>{const s=document.querySelector(${JSON.stringify(sel)});if(!s)return null;const r=s.getBoundingClientRect();return {x:r.left,y:r.top+r.height/2,h:r.height,hidden:s.hidden}})()`);
async function drag(x0, y, x1) {
  await mouse('mouseMoved', x0, y);
  await mouse('mousePressed', x0, y);
  for (let i = 1; i <= 8; i++) { await mouse('mouseMoved', x0 + (x1 - x0) * i / 8, y, { buttons: 1 }); await sleep(16); }
  await mouse('mouseReleased', x1, y);
  await sleep(250);
}
async function setViewport() {
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
}

(async () => {
  try {
    hub = await launchIsolatedHub({ dataDir: path.join(root, 'data'), port: await getFreePort(), extraEnv: { CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex') } });
    c = await connectFirstPage(hub);
    await setViewport();
    await waitFor(c, `!!document.querySelector(${JSON.stringify(SESSION_SASH)}) && typeof displayPresets!=="undefined"`);
    await sleep(800);

    const s = await sashInfo(SESSION_SASH);
    check(s && !s.hidden && s.h > 300, '会话栏右边界有拖拽条，贯穿整列');
    const w0 = await widthOf('#session-sidebar');
    const hit = await c.eval(`[-1,0,2,3].map(d=>document.elementFromPoint(${s.x}+d,${s.y})?.classList.contains('hub-edge-sash'))`);
    check(hit.every(Boolean), `边界附近 -1~+3px 都抓得到拖拽条（命中 ${JSON.stringify(hit)}）`);
    const cursor = await c.eval(`getComputedStyle(document.querySelector('.hub-edge-sash'),'::before').cursor`);
    check(cursor === 'col-resize', '悬停指针为左右拉动 col-resize');
    await mouse('mouseMoved', s.x + 1, s.y);
    await sleep(700);
    check(await c.eval(`getComputedStyle(document.querySelector('.hub-edge-sash'),'::after').opacity==='1'`), '悬停稍停浮出蓝色细线');
    await shot('1-hover');

    await drag(s.x + 1, s.y, s.x + 1 + 160);
    const w1 = await widthOf('#session-sidebar');
    check(Math.abs(w1 - (w0 + 160)) <= 2, `往右拖 160px，会话栏 ${w0}→${w1}`);
    await mouse('mouseMoved', 900, 400);
    await sleep(300);
    await shot('2-wider');
    check(await c.eval(`JSON.parse(localStorage.getItem('hub.displayPresets.v1'))[displayPresets.mode].sessionWidth`) === w1, '宽度写进显示参数（与「会话栏宽」滑块同一个值）');

    await c.send('Page.reload');
    await sleep(500);
    await c.close();
    c = await connectFirstPage(hub);
    await setViewport();
    await waitFor(c, `!!document.querySelector(${JSON.stringify(SESSION_SASH)})`);
    await sleep(800);
    check(Math.abs(await widthOf('#session-sidebar') - w1) <= 1, '刷新后保持拖过的宽度');

    const s2 = await sashInfo(SESSION_SASH);
    await drag(s2.x + 1, s2.y, s2.x + 1 - 2000);
    check(await widthOf('#session-sidebar') === 152, '往左拖到底停在下限 152px');
    const s3 = await sashInfo(SESSION_SASH);
    await drag(s3.x + 1, s3.y, s3.x + 1 + 3000);
    const wmax = await widthOf('#session-sidebar');
    check(wmax === 560, `往右拖到底停在上限 560px（实得 ${wmax}）`);

    const s4 = await sashInfo(SESSION_SASH);
    await mouse('mouseMoved', s4.x + 1, s4.y);
    await mouse('mousePressed', s4.x + 1, s4.y);
    await mouse('mouseReleased', s4.x + 1, s4.y);
    await mouse('mousePressed', s4.x + 1, s4.y, { clickCount: 2 });
    await mouse('mouseReleased', s4.x + 1, s4.y, { clickCount: 2 });
    await sleep(400);
    check(Math.abs(await widthOf('#session-sidebar') - w0) <= 1, `双击边界恢复默认宽度 ${w0}`);

    // 手机显示模式：宽度单独记，双击回到手机预设 200px。
    await c.eval(`displayPresets.setMode('phone')`);
    await sleep(500);
    const p0 = await sashInfo(SESSION_SASH);
    await drag(p0.x + 1, p0.y, p0.x + 1 + 100);
    check(Math.abs(await widthOf('#session-sidebar') - 300) <= 2, '手机模式往右拖 100px：200→300');
    const p1 = await sashInfo(SESSION_SASH);
    await mouse('mouseMoved', p1.x + 1, p1.y);
    await mouse('mousePressed', p1.x + 1, p1.y);
    await mouse('mouseReleased', p1.x + 1, p1.y);
    await mouse('mousePressed', p1.x + 1, p1.y, { clickCount: 2 });
    await mouse('mouseReleased', p1.x + 1, p1.y, { clickCount: 2 });
    await sleep(400);
    check(Math.abs(await widthOf('#session-sidebar') - 200) <= 1, '手机模式双击恢复手机预设 200px');
    await c.eval(`displayPresets.setMode('desktop')`);
    await sleep(500);
    check(Math.abs(await widthOf('#session-sidebar') - w0) <= 1, '切回电脑模式，电脑宽度不受手机模式影响');

    // 整页（社区页等）用 visibility:hidden 藏会话栏时，拖拽条也要藏。
    await c.eval(`document.body.classList.add('community-page-open')`);
    await sleep(300);
    check((await sashInfo(SESSION_SASH)).hidden, '整页遮掉会话栏（visibility:hidden）时拖拽条隐藏');
    await c.eval(`document.body.classList.remove('community-page-open')`);
    await sleep(300);
    check(!(await sashInfo(SESSION_SASH)).hidden, '离开整页后拖拽条回来');
    // 拖动中途收起会话栏：就地结束拖动，不留拖动状态。
    const d0 = await sashInfo(SESSION_SASH);
    await mouse('mouseMoved', d0.x + 1, d0.y);
    await mouse('mousePressed', d0.x + 1, d0.y);
    await mouse('mouseMoved', d0.x + 41, d0.y, { buttons: 1 });
    await sleep(100);
    await c.eval(`document.querySelector('#app-container').classList.add('sidebar-collapsed')`);
    await sleep(500);
    check(!(await c.eval(`document.documentElement.classList.contains('hub-edge-resizing')`)), '拖动中途收起会话栏，不残留拖动状态');
    await mouse('mouseReleased', d0.x + 41, d0.y);
    await c.eval(`document.querySelector('#app-container').classList.remove('sidebar-collapsed')`);
    await sleep(500);
    // 在窗口外松手（收不到 pointerup）：鼠标回来时键已松开，就地结束。
    const e0 = await sashInfo(SESSION_SASH);
    await mouse('mouseMoved', e0.x + 1, e0.y);
    await mouse('mousePressed', e0.x + 1, e0.y);
    await mouse('mouseMoved', e0.x + 31, e0.y, { buttons: 1 });
    await sleep(100);
    await mouse('mouseMoved', e0.x + 61, e0.y, { buttons: 0 });
    await sleep(200);
    check(!(await c.eval(`document.documentElement.classList.contains('hub-edge-resizing')`)), '窗口外松手后回来，拖动状态自动结束');
    await mouse('mouseReleased', e0.x + 61, e0.y);
    await sleep(200);
    await c.eval(`document.querySelector('#app-container').classList.add('sidebar-collapsed')`);
    await sleep(400);
    check((await sashInfo(SESSION_SASH)).hidden, '会话栏收起时拖拽条隐藏');
    await c.eval(`document.querySelector('#app-container').classList.remove('sidebar-collapsed')`);
    await sleep(400);
    check(!(await sashInfo(SESSION_SASH)).hidden, '展开后拖拽条回来');

    const hasQuota = await c.eval(`!!document.querySelector('${QUOTA_SASH} + #account-quota-panel')`);
    if (hasQuota) {
      await c.eval(`(()=>{const p=document.querySelector('#account-quota-panel');p.hidden=false;p.classList.remove('is-collapsed','is-overlay')})()`);
      await sleep(400);
      const q = await sashInfo(QUOTA_SASH);
      check(q && !q.hidden, '右侧账号看板左边界有拖拽条');
      const qLeft = await c.eval(`document.querySelector('#account-quota-panel').getBoundingClientRect().left`);
      const hitEdge = await c.eval(`[-1,0,2].map(d=>document.elementFromPoint(${qLeft}+d,${q.y})?.classList.contains('hub-edge-sash'))`);
      check(hitEdge.every(Boolean), `拖拽条落在看板可见边缘上（命中 ${JSON.stringify(hitEdge)}）`);
      const qw0 = await widthOf('#account-quota-panel');
      await drag(qLeft, q.y, qLeft - 120);
      const qw1 = await widthOf('#account-quota-panel');
      check(Math.abs(qw1 - (qw0 + 120)) <= 2, `右侧账号看板往左拖 120px：${qw0}→${qw1}`);
      check(await c.eval(`localStorage.getItem('hub.accountQuotaPanel.width')`) === String(qw1), '看板宽度记在本机');
      // 往右拖到底：停在下限（HUB-H 号池卡片 256px，不裁控件）
      const q2 = await sashInfo(QUOTA_SASH);
      const qLeft2 = await c.eval(`document.querySelector('#account-quota-panel').getBoundingClientRect().left`);
      await drag(qLeft2, q2.y, qLeft2 + 2000);
      const qmin = await widthOf('#account-quota-panel');
      const expectMin = await c.eval(`document.querySelector('#account-quota-panel').classList.contains('qp') ? 256 : 200`);
      check(qmin === expectMin, `看板往右拖到底停在下限 ${expectMin}px（实得 ${qmin}）`);
      // 窄屏浮层：不跟拖过的宽度走，固定默认宽
      await c.eval(`(()=>{const p=document.querySelector('#account-quota-panel');p.style.setProperty('--cq-panel-width','520px');p.classList.add('is-overlay')})()`);
      await sleep(300);
      if (await c.eval(`document.querySelector('#account-quota-panel').classList.contains('qp')`)) {
        check(await widthOf('#account-quota-panel') === 256, '窄屏浮层固定 256px，不按存下的 520px 展开');
      }
      check((await sashInfo(QUOTA_SASH)).hidden, '窄屏浮层时拖拽条隐藏');
      await c.eval(`document.querySelector('#account-quota-panel').classList.remove('is-overlay')`);
      await sleep(300);
      await shot('3-quota-wider');
      await c.eval(`document.querySelector('#account-quota-panel').classList.add('is-collapsed')`);
      await sleep(300);
      check((await sashInfo(QUOTA_SASH)).hidden, '看板收起成细栏时拖拽条隐藏');
    } else {
      console.log('SKIP 本发行配置没建账号看板');
    }
    check(!(await c.eval(`document.documentElement.classList.contains('hub-edge-resizing')`)), '拖完没有残留拖动状态');
    report.passed = true;
  } catch (e) {
    report.error = String(e.stack || e);
    console.error('FAIL', e);
    process.exitCode = 1;
  } finally {
    fs.writeFileSync(path.join(out, '20261201-edge-resize-report.json'), JSON.stringify(report, null, 2));
    try { await c?.close(); } catch (_) {}
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
})();
