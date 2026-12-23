'use strict';
// 提示框不挡点击（2026-12-23）：隔离 Hub + 真实鼠标事件，后台窗口（屏幕外、不抢焦点），不连任何 AI。
//   1) 纯文字提示盖住旁边按钮：点击落到按钮；2) 自定义卡片没有按钮：同样落到下面的按钮；
//   5) 真实分屏：两边都挂出「重发」条，鼠标停在调高条上出了提示，马上去点任一边的按钮都点得中（1440 和 1100 宽）。
//   3) 带按钮的卡片：移进去不消失、按钮点得到；4) 超高要滚动的：能滚，且不盖住旁边的按钮。
// 用法：node tests/e2e-20261223-tooltip-passthrough-cdp.js（截图写到 HUB_E2E_ARTIFACT_DIR 或 artifacts/tooltip-passthrough）
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/tooltip-passthrough');
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tip-pass-')), home = path.join(root, 'home'), data = path.join(root, 'data');
  for (const d of [out, data, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  const steps = [];
  const step = (name, ok, detail) => { steps.push(!!ok); console.log(ok ? 'PASS' : 'FAIL', name, JSON.stringify(detail)); };
  let hub, cdp;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'tip-pass', extraEnv: {
      USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CODEX_HOME: path.join(home, 'codex'),
      CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', CLAUDE_HUB_E2E: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      CLAUDE_HUB_WELINK_CLI: path.resolve(__dirname, 'fixtures/welink-cli-standin.js'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const end = Date.now() + 60000; Date.now() < end && !(await cdp.eval('!!document.__hubTooltip').catch(() => false));) await sleep(300);
    await sleep(1500);
    const move = (x, y) => cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    const press = async (x, y) => { for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); };
    const tip = () => cdp.eval(`(()=>{const c=document.getElementById('hub-tip');if(!c||c.hidden)return null;const r=c.getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,side:c.dataset.side,scroll:c.scrollTop}})()`);
    // 一层空白台面盖住主页，摆一个锚点和一个紧贴在它下方的按钮；提示默认朝下弹，正好盖住按钮。
    await cdp.eval(`(()=>{const s=document.createElement('div');s.id='tp-stage';s.style.cssText='position:fixed;inset:0;z-index:9000;background:#f4f6f9';
      s.innerHTML='<span id="tp-anchor" style="position:absolute;left:690px;top:430px;width:60px;height:24px;background:#cfe0ff"></span><button id="tp-under" style="position:absolute;left:670px;top:466px;width:100px;height:28px">重发</button>';
      document.body.append(s);window.__tp={under:0,inside:0};document.getElementById('tp-under').addEventListener('click',()=>window.__tp.under++);
      const T=document.__hubTooltip;T.registerRich('.tp-plain-rich',()=>{const d=document.createElement('div');d.textContent='账号用量说明，没有按钮';d.style.height='60px';return d});
      T.registerRich('.tp-button-rich',()=>{const d=document.createElement('div');d.style.height='60px';const b=document.createElement('button');b.id='tp-inside';b.textContent='测到 Claude';b.addEventListener('click',()=>window.__tp.inside++);d.append(b);return d});return 1})()`);
    const hover = async (title, cls = '') => {
      await move(200, 850); await sleep(500);
      await cdp.eval(`(()=>{const a=document.getElementById('tp-anchor');a.className=${JSON.stringify(cls)};a.removeAttribute('data-hub-tip');a.title=${JSON.stringify(title)};window.__tp.under=window.__tp.inside=0;return 1})()`);
      await move(720, 442);
      for (const end = Date.now() + 5000; Date.now() < end && !(await tip());) await sleep(60);
      await sleep(250); return tip();
    };
    const shot = async name => fs.writeFileSync(path.join(out, name + '.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    const over = (t, x, y) => !!t && t.left < x && t.right > x && t.top < y && t.bottom > y;
    const count = () => cdp.eval('window.__tp');
    for (const [name, title, cls] of [['纯文字', '拖动调整输入框高度，双击恢复默认\n松开后自动记住这次的高度', ''], ['自定义卡片没有按钮', 'x', 'tp-plain-rich']]) {
      const t = await hover(title, cls); await shot(name);
      await move(720, 480); await press(720, 480); await sleep(150); const c = await count();
      step(name + '：提示盖在按钮上，点击落到按钮', over(t, 720, 480) && c.under === 1, { tip: t, ...c });
    }
    const t3 = await hover('x', 'tp-button-rich'); await shot('带按钮的卡片');
    const b = await cdp.eval(`(()=>{const r=document.getElementById('tp-inside')?.getBoundingClientRect();return r?{x:r.x+r.width/2,y:r.y+r.height/2}:null})()`);
    if (b) { await move(b.x, b.y); await sleep(700); await press(b.x, b.y); await sleep(150); }
    const c3 = await count(); step('带按钮的卡片：移进去不消失、按钮点得到、没盖住旁边按钮', !!b && c3.inside === 1 && c3.under === 0 && !over(t3, 720, 480), { tip: t3, ...c3 });
    const t4 = await hover(Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 行说明`).join('\n')); await shot('超高要滚动');
    const mid = t4 && { x: (t4.left + t4.right) / 2, y: (t4.top + t4.bottom) / 2 };
    if (mid) { await move(mid.x, mid.y); await sleep(400); await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...mid, deltaX: 0, deltaY: 200 }); await sleep(500); }
    const after = await tip(); step('超高：能滚动、没盖住旁边按钮', !!t4 && !!after && after.scroll > 0 && !over(t4, 720, 480), { tip: t4, after });
    await move(200, 850); await sleep(600); step('移开后收起', !(await tip()), {});
    // 真实分屏（界面层的示例会话，不连模型）。点击在最外层截住，只看落在谁身上，不真重发。
    await cdp.eval(`document.getElementById('tp-stage').remove();window.__hubE2E.addFakeSessions(['tp-a','tp-b'].map((id,i)=>({id,kind:'claude',title:'分屏'+(i+1),cwd:'D:\\\\work\\\\demo',status:'idle',currentModel:{id:'GLM-5.2-WX'},createdAt:Date.now()-9e5,lastMessageTime:Date.now()-i*6e4})));window.__hubE2E.selectSession('tp-a');1`); await sleep(1500);
    await cdp.eval(`document.getElementById('btn-toolbar-style').click();1`); await sleep(500);
    await cdp.eval(`[...document.querySelectorAll('#toolbar-style-panel button')].find(b=>b.textContent.trim()==='双屏').click();1`); await sleep(1000);
    await cdp.eval(`document.querySelector('.session-item[data-session-id="tp-b"]').click();1`); await sleep(1500);
    await cdp.eval(`(()=>{document.getElementById('toolbar-style-panel')?.remove();window.__hit=[];window.addEventListener('click',e=>{e.preventDefault();e.stopImmediatePropagation();const b=e.target.closest('button'),bar=e.target.closest('.floating-input-bar');window.__hit.push(b?(bar?.dataset.sessionId+'/'+b.textContent.trim()):('别处 '+(e.target.className||e.target.tagName)))},true);return 1})()`);
    const bars = `[...document.querySelectorAll('.floating-input-bar')].filter(b=>b.checkVisibility())`;
    const tried = [], missed = [], sides = new Set(); let covered = 0;
    for (const width of [1440, 1100]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false }); await sleep(900);
      await cdp.eval(`${bars}.forEach(b=>{b._resendStrip.clear();b._resendStrip.show({text:'第一条',reason:'终端没有响应',help:{text:'消息没送到',primary:'重发',alt:'查看后台'}})});1`); await sleep(300);
      const spots = await cdp.eval(`${bars}.map(b=>{const c=e=>{const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,left:r.left,right:r.right}};return {id:b.dataset.sessionId,grip:c(b.querySelector('.composer-resize-handle')),buttons:[...b.querySelectorAll('.composer-resend-btn')].filter(x=>x.checkVisibility()).map(x=>({name:b.dataset.sessionId+'/'+x.textContent.trim(),...c(x)}))}})`);
      if (width === 1440) step('分屏：两个输入栏、各有两个按钮', spots.length === 2 && spots.every(s => s.buttons.length === 2), spots.map(s => s.buttons.map(b => b.name)));
      // 调高条整条都能悬停：左、中、右三处都停一遍，提示横向位置不变，但鼠标路径不同。
      for (const from of spots) for (const button of spots.flatMap(s => s.buttons)) for (const gx of [from.grip.left + 20, from.grip.x, from.grip.right - 20]) {
        await move(width / 2, 200); await sleep(320);
        await move(gx, from.grip.y); for (const end = Date.now() + 3000; Date.now() < end && !(await tip());) await sleep(40);
        const t = await tip(); if (!tried.length) await shot('真实分屏-' + width);
        await cdp.eval('window.__hit.length=0;1'); await move(button.x, button.y); const still = !!(await tip()); await press(button.x, button.y); await sleep(60);
        const hit = (await cdp.eval('window.__hit'))[0] || ''; const cover = over(t, button.x, button.y); covered += cover ? 1 : 0; sides.add(t?.side);
        tried.push(hit); if (!t || !still || hit !== button.name) missed.push({ width, from: from.id, want: button.name, hit, tip: !!t, still, cover });
      }
    }
    step('分屏：鼠标停在调高条上再点「重发」「查看后台」，都点得中', tried.length === 48 && !missed.length, { tried: tried.length, 提示盖住按钮的次数: covered, 朝向: [...sides], missed: missed.slice(0, 4), missedCount: missed.length });
  } finally { if (cdp) await cdp.close().catch(() => {}); if (hub) await gracefulQuit(hub); }
  const ok = steps.length === 7 && steps.every(Boolean);
  console.log(JSON.stringify({ ok, passed: steps.filter(Boolean).length, total: steps.length, out }));
  if (!ok) process.exitCode = 1;
}
main().catch(error => { console.error(error); process.exitCode = 1; });
