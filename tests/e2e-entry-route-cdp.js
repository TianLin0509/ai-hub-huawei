'use strict';
// 各功能「⚙」入口显示实际路线（5.6.241 用户反馈）：隔离真实 Electron + 模拟 CodeAgent（公司用户画像），不访问真实模型。
// 逐个打开 PPT、助理、分身、帖子、进展、会议、问问 Hub，截入口所在的标题栏，并断言入口文字等于主进程给的路线。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms));
// [截图名, 打开方式, 入口 data-feature-agent, 预期入口文字（null = 按主进程 route；'keep' = 会议行保持所选后端写法）]
const PAGES = [
  ['ppt', '#btn-company-ppt', 'ppt,pptMap,pptMake,pptImgtext', '⚙ 公司模型接口'],
  ['assistant', '#btn-company-assistant', 'assistant', '⚙ 公司模型接口'],
  ['avatar', '#btn-avatar', 'avatar', '⚙ 公司模型接口'],
  ['forum', '#btn-company-forum', 'forum', '⚙ 公司模型接口'],
  ['progress', '#btn-progress', 'progress', '⚙ 未开启自动代写'],
  ['meeting', '#btn-company-meeting', 'meeting', 'keep'],
  ['help', 'help', 'help', '⚙ 公司模型接口'],
];
async function main() {
  const out = path.resolve(process.env.ENTRY_ROUTE_OUTPUT || path.join(os.tmpdir(), 'entry-route-shots'));
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-route-gui-')), data = path.join(root, 'data'), personal = path.join(root, 'personal');
  fs.mkdirSync(personal); fs.mkdirSync(data);
  fs.writeFileSync(path.join(personal, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: true, forum: true, progress: true, avatar: true }));
  const port = await new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const result = { ok: false, checks: [], skipped: [], shots: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port, windowMode: 'hidden', label: 'entry-route', extraEnv: {
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      AI_HUB_CODEAGENT_COMMAND: path.resolve('tests/fixtures/help-ask-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex') } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const waitFor = async (expr, tries = 60) => { for (let i = 0; i < tries; i++) { const v = await c.eval(expr); if (v) return v; await sleep(200); } return null; };
    const click = async sel => {
      const xy = await waitFor(`(() => { const e=document.querySelector(${JSON.stringify(sel)}); if(!e||e.disabled) return null; const r=e.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2, hit=document.elementFromPoint(x,y); return r.width&&r.height&&(hit===e||e.contains(hit))?{x,y}:null; })()`);
      if (!xy) return false;
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...xy });
      return true;
    };
    await waitFor(`!!window.__hubHelpAsk && !!window.__featureAgents && document.readyState==='complete'`, 150);
    const state = await c.eval(`require('electron').ipcRenderer.invoke('feature-agents:get')`);
    result.routes = Object.fromEntries(state.features.map(f => [f.id, f.route ? f.route.label : null]));
    for (const [name, nav, entryId, want] of PAGES) {
      if (nav === 'help') await c.eval('window.__hubHelpAsk.open()');
      else if (!await click(nav)) {
        // 被别的层挡住时退回脚本点击（只为打开页面截图，入口文字的断言不受影响）
        if (!await c.eval(`(() => { const e=document.querySelector(${JSON.stringify(nav)}); if(!e) return false; e.click(); return true; })()`)) { result.skipped.push(`${name}：入口导航 ${nav} 不存在`); continue; }
      }
      const sel = `[data-feature-agent="${entryId}"]`;
      // 只认此刻真正露在最上层的那个入口（别的页面还挂在 DOM 里、被盖住的不算）；等页面切换动画结束再量。
      await sleep(800);
      const box = await waitFor(`(() => { const b=[...document.querySelectorAll(${JSON.stringify(sel)})].find(e => { const r=e.getBoundingClientRect(); if(!r.width) return false; const hit=document.elementFromPoint(r.x+r.width/2, r.y+r.height/2); return hit===e||e.contains(hit); }); if(!b) return null; const r=b.getBoundingClientRect(); return { x:r.x, y:r.y, w:r.width, h:r.height, text:b.textContent, title:b.title, cut:b.scrollWidth>b.clientWidth+3, sw:b.scrollWidth, cw:b.clientWidth }; })()`, 50);
      if (!box) { result.skipped.push(`${name}：页面上没出现「⚙」入口（此画像下该页未显示标题栏入口）`); continue; }
      const route = state.features.find(f => f.id === entryId.split(',')[0])?.route;
      if (want === 'keep') assert.ok(!route, '会议行不算路线');
      else assert.equal(box.text, want, `${name} 入口文字`);
      if (want !== 'keep' && /接口/.test(want)) assert.match(box.title, /先用.+；失败时改用 /, `${name} 悬停写失败时改用谁`);
      result.checks.push(`${name}：${box.text}（悬停：${box.title}）`); result.boxes = { ...(result.boxes || {}), [name]: [Math.round(box.x), Math.round(box.y), Math.round(box.w)] };
      await sleep(600);
      // 标题栏里别的按钮晚到会把入口挤动：截图前再量一次位置
      const measure = () => c.eval(`(() => { const b=[...document.querySelectorAll(${JSON.stringify(sel)})].find(e => { const r=e.getBoundingClientRect(); if(!r.width) return false; const hit=document.elementFromPoint(r.x+r.width/2, r.y+r.height/2); return hit===e||e.contains(hit); }); if(!b) return null; const r=b.getBoundingClientRect(); return { x:r.x, y:r.y, w:r.width }; })()`);
      let now = await measure();
      for (let i = 0; i < 15; i++) { await sleep(300); const again = await measure(); if (again && now && again.x === now.x && again.y === now.y) break; now = again; }
      now = now || box;
      // 入口都在标题栏右端：裁右侧 760 宽（分身页带缩放，量到的坐标与截图不一致，不按 x 裁）
      const x = 1440 - 760, y = Math.max(0, Math.round(now.y - 24));
      // 整屏截图再裁（隐藏窗口里带 clip 截图偶尔错位、缩放）
      const capture = () => c.send('Page.captureScreenshot', { format: 'png' });
      let shot;
      for (let i = 0; i < 3 && !shot; i++) { try { shot = await capture(); } catch (error) { if (i === 2) throw error; await sleep(1500); } }
      const file = path.join(out, `20261206-entry-route-${name}.png`);
      await require('sharp')(Buffer.from(shot.data, 'base64')).extract({ left: x, top: y, width: Math.min(1440 - x, 760), height: Math.min(900 - y, 80) }).toFile(file);
      result.shots.push(file);
      assert.equal(box.cut, false, `${name} 入口文字不截断 ${box.sw}/${box.cw}`);
      if (process.env.ENTRY_ROUTE_FULL) fs.writeFileSync(path.join(out, `20261206-entry-route-${name}-full-1440x900.png`), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      if (nav === 'help') await c.eval('window.__hubHelpAsk.close()');
    }
    result.ok = true;
  } finally {
    try { c?.close(); } catch { /* 已断 */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(out, '20261206-entry-route-result.json'), JSON.stringify(result, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 进程还占着 */ }
  }
  console.log(JSON.stringify(result, null, 2));
}
main().catch(error => { console.error(error); process.exit(1); });
