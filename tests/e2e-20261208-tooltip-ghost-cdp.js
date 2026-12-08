'use strict';
// 悬停提示残影实测（2026-12-08）：隔离数据 + 隐藏窗口的真实 AI Hub，用真实鼠标事件（CDP Input）悬停。
//   1) 输入框上方模拟一条通栏权限确认条（和 CodeAgent 真实确认条同宽）（title 为一大段 heredoc 命令）→ 悬停出卡片 → 卡片高度受限、贴在锚点旁；
//      然后把这条移除（模拟确认后整行重绘）→ 卡片要在 0.5 秒内消失（鼠标不动，收不到 mouseout）。
//   2) 回归：悬停真实界面里带 title 的按钮出卡片，移开后照常收起；相邻按钮之间移动照常换内容。
// 用法：node tests/e2e-20261208-tooltip-ghost-cdp.js（截图写到 HUB_E2E_ARTIFACT_DIR 或 artifacts/tooltip-ghost）
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/tooltip-ghost');
const TAG = process.env.TIP_E2E_TAG || 'fix';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tip-ghost-'));
  const data = path.join(root, 'data');
  fs.mkdirSync(out, { recursive: true });
  const report = { tag: TAG, startedAt: new Date().toISOString(), steps: [], shots: [] };
  let hub, cdp;
  const shot = async name => {
    // 隐藏窗口不跑 requestAnimationFrame，卡片停在淡入起点（透明）；截图前补上 is-on 才看得见。
    // 截图会让隐藏窗口收到窗口事件、提前收起卡片：拍之前在原位放一个同样式的静态副本（只用于截图，拍完即删）。
    await cdp.eval(`(()=>{const c=document.querySelector('.hub-tip:not(.m92-shot)');if(!c||c.hidden)return 0;const k=c.cloneNode(true);k.classList.add('m92-shot','is-on');k.removeAttribute('id');k.style.transition='none';k.scrollTop=0;document.body.appendChild(k);return 1;})()`);
    await sleep(150);
    const st = () => cdp.eval(`(()=>{const c=document.querySelector('.hub-tip');return c?(c.hidden?'hidden':getComputedStyle(c).opacity+'@'+c.style.top):'none';})()`);
    if (process.env.TIP_E2E_DEBUG) console.log('DEBUG before', name, await st());
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    if (process.env.TIP_E2E_DEBUG) console.log('DEBUG after', name, await st());
    await cdp.eval(`(()=>{document.querySelectorAll('.m92-shot').forEach(n=>n.remove());return 1;})()`);
    const file = path.join(out, `20261208-tooltip-ghost-m92-${TAG}-${name}.png`);
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    report.shots.push(file);
  };
  const move = (x, y) => cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  const card = () => cdp.eval(`(()=>{const c=document.querySelector('.hub-tip:not(.m92-shot)');if(!c||c.hidden)return null;const r=c.getBoundingClientRect();return {top:Math.round(r.top),left:Math.round(r.left),width:Math.round(r.width),height:Math.round(r.height),scroll:c.scrollHeight>c.clientHeight,text:c.textContent.slice(0,40)};})()`);
  const step = (name, ok, detail) => { report.steps.push({ name, ok: !!ok, detail }); console.log(ok ? 'PASS' : 'FAIL', name, JSON.stringify(detail)); };
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'tooltip-ghost', windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline && !(await cdp.eval('!!document.__hubTooltip').catch(() => false))) await sleep(300);
    await sleep(1500);

    // ── 1) 模拟权限确认条：放在右上角标题栏下方，title 是一大段 heredoc（旧版就是整段 JSON 塞进 title）
    const longCmd = "cat > /tmp/demo.py <<'EOF'\\n" + Array.from({ length: 120 }, (_, i) => `print('line ${'$'}{i}')`).join('\\n') + '\\nEOF';
    await cdp.eval(`(()=>{const s=document.createElement('span');s.id='m92-fake-perm';s.className='native-strip-text native-quiet-question';
      s.textContent='允许 Bash：cat > /tmp/demo.py？';
      s.title=JSON.stringify({command:${JSON.stringify(longCmd)}},null,2);
      Object.assign(s.style,{position:'fixed',top:'700px',left:'300px',right:'24px',zIndex:10040,padding:'4px 10px',background:'#fff7e6',border:'1px solid #f0b400',borderRadius:'6px',font:'12px Microsoft YaHei'});
      document.body.appendChild(s);return true;})()`);
    const r = await cdp.eval(`(()=>{const r=document.getElementById('m92-fake-perm').getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
    await move(r.x - 40, r.y + 80); await sleep(100);
    await move(r.x, r.y);
    let shown = null;
    for (const t0 = Date.now(); Date.now() - t0 < 3000 && !shown;) { await sleep(80); shown = await card(); }
    await sleep(200); shown = (await card()) || shown;

    step('悬停权限确认条出卡片', !!shown, shown);
    step('超长内容卡片高度受限（≤420px，可滚动）', shown && shown.height <= 421 && shown.scroll, shown);
    step('卡片在锚点上方、不盖住锚点（旧版被夹到 y=8 并盖住确认条）', shown && shown.top > 8 && shown.top + shown.height <= 700, shown);
    await shot('1-hover-long');
    // 截图会让隐藏窗口收到窗口事件、把卡片收起；重新悬停一次再测移除，免得截图干扰计时。
    await move(720, 300); await sleep(500);
    await move(r.x, r.y);
    let again = null;
    for (const t0 = Date.now(); Date.now() - t0 < 3000 && !again;) { await sleep(80); again = await card(); }
    step('重新悬停后卡片在显示（测移除的前提）', !!again, again);
    // 鼠标不动、锚点被移除时浏览器不一定补发 mouseover/mouseout（窗口不在前台、卡片盖住锚点等），
    // 这里拦下这两类事件，只看卡片自己能不能发现锚点没了。
    await cdp.eval(`(()=>{window.__m92stop=e=>e.stopImmediatePropagation();window.addEventListener('mouseover',window.__m92stop,true);window.addEventListener('mouseout',window.__m92stop,true);document.getElementById('m92-fake-perm').remove();return 1;})()`);
    const t0 = Date.now(); let gone = null;
    while (Date.now() - t0 < 2000) { if (!(await card())) { gone = Date.now() - t0; break; } await sleep(40); }
    step('锚点被移除后卡片 0.5 秒内消失（鼠标不动）', gone !== null && gone <= 500, { ms: gone });
    await sleep(200);
    await shot('2-after-remove');
    await cdp.eval(`(()=>{window.removeEventListener('mouseover',window.__m92stop,true);window.removeEventListener('mouseout',window.__m92stop,true);return 1;})()`);

    // ── 2) 回归：真实界面里带 title 的可见按钮
    const btns = await cdp.eval(`(()=>{const out=[];for(const b of document.querySelectorAll('button[title]')){const r=b.getBoundingClientRect();if(r.width<8||r.height<8||r.top<0||r.bottom>900)continue;const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);if(hit!==b&&!b.contains(hit))continue;out.push({x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2),t:b.title.slice(0,30)});if(out.length>=2)break;}return out;})()`);
    step('找到两个真实带提示的按钮', btns.length >= 1, btns);
    if (btns.length) {
      await move(btns[0].x, btns[0].y); await sleep(700);
      const c1 = await card();
      step('悬停真实按钮出卡片', !!c1, c1);
      await shot('3-real-button');
      if (btns[1]) {
        await move(btns[1].x, btns[1].y); await sleep(700);
        const c2 = await card();
        step('移到相邻按钮：卡片换成新内容', c2 && c1 && c2.text !== c1.text, { c1: c1 && c1.text, c2: c2 && c2.text });
      }
      await move(720, 600); await sleep(600);
      step('移开后卡片收起', !(await card()));
    }
  } catch (e) {
    step('脚本异常', false, String(e && e.stack || e));
  } finally {
    try { cdp?.close?.(); } catch {}
    if (hub) await gracefulQuit(hub, { allowAlreadyExited: true }).catch(e => { report.notes = ['gracefulQuit: ' + e.message]; });
    report.pass = report.steps.every(s => s.ok);
    fs.writeFileSync(path.join(out, `20261208-tooltip-ghost-m92-${TAG}.json`), JSON.stringify(report, null, 2));
    console.log(report.pass ? 'ALL PASS' : 'HAS FAIL');
    process.exitCode = report.pass ? 0 : 1;
  }
}
main();
