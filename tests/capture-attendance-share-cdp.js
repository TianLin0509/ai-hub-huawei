'use strict';
//   Hub 走真实取数链路读一次打卡，打开考勤页，按页面同一份 viewModel 调 openShareCard；
//   截预览（隐私开关关 / 开两种），核对关的时候卡上没有任何一天的打卡时刻；点「复制图片」后从假剪贴板读回图片；
//   「保存 PNG」走 attendance-share:save-png 写到测试给的路径并核对；深色主题再复制一次；注入一次截图失败看「重试」能接上；Esc 与点遮罩都能关。
// 用法：node tests/capture-attendance-share-cdp.js --out <新目录>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const key = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// 上月 1 号到昨天的全部工作日都打卡（上月有数据才有「比上月」），到、走时刻按日期轮换，几天过 22 点。
const ARRIVE = ['08:12', '08:47', '09:05', '08:31', '08:55', '07:58', '09:20'];
const LEAVE = ['19:42', '21:15', '22:36', '18:50', '20:28', '23:05', '20:02', '19:18'];
function punchDays() {
  const now = new Date(), out = [];
  for (const d = new Date(now.getFullYear(), now.getMonth() - 1, 1); key(d) < key(now); d.setDate(d.getDate() + 1)) {
    if (d.getDay() === 0 || d.getDay() === 6) continue;
    const i = out.length;
    out.push({ date: key(d), a: ARRIVE[i % ARRIVE.length], b: LEAVE[(i * 3) % LEAVE.length] });
  }
  return out;
}
const card = p => ({ attendanceDate: p.date, clockInDate: p.date, earlyClockInTime: p.a, lateClockInTime: p.b, earlyClockTag: '智,S', lateClockTag: '智,S', dataSource: 'realtime' });

function fakeSite(punches) {
  const html = `<!doctype html><meta charset="utf-8"><title>考勤</title><body><div id="app"><h1>我的考勤</h1><span id="t">打卡记录</span><div id="out"></div></div><script>
    document.getElementById('t').onclick=()=>fetch('/attendanceCompanion/services/attendance/card/queryCardRecord',{method:'POST',body:'{"jsonParam":"x"}'}).then(r=>r.json()).then(j=>{document.getElementById('out').textContent='共 '+j.length+' 天'});
    </script>`;
  const srv = http.createServer((req, res) => {
    if (req.url.includes('queryCardRecord')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(punches.map(card))); }
    if (req.url.includes('/attendanceDocument/')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"status":200,"ok":true,"data":[]}'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html);
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv)));
}

async function run() {
  const i = process.argv.indexOf('--out');
  const out = path.resolve(i > 0 ? process.argv[i + 1] : path.join(REPO, 'artifacts', 'attendance-share-' + Date.now()));
  fs.mkdirSync(out, { recursive: true });
  const punches = punchDays();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-att-share-')), data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false, attendance: true }));
  const srv = await fakeSite(punches);
  const savePath = path.join(root, '2026-share-saved.png');
  const evidence = { punches: punches.length, steps: [], checks: [], rendererErrors: [] };
  const check = (name, ok, detail) => { evidence.checks.push({ name, ok: !!ok, detail }); if (!ok) throw Error('未通过：' + name + ' ' + JSON.stringify(detail ?? '')); };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'background', label: 'attendance-share', extraEnv: {
      CLAUDE_HUB_COMPANY_ATTENDANCE: '1', CLAUDE_HUB_ATTENDANCE_TIMER: '0', CLAUDE_HUB_ATTENDANCE_EDGE: '0',
      CLAUDE_HUB_ATTENDANCE_URL: `http://127.0.0.1:${srv.address().port}/apps/attendanceflow/#/myAttendance`,
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', AI_HUB_ATTENDANCE_SHARE_PATH: savePath,
    } });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') evidence.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* */ } });
    await c.send('Runtime.enable');
    // 不用 Emulation 改视口：message-image:capture 按真实窗口取像素，改了视口会和截图区域错位。
    const wait = async (expr, label, timeout = 30000) => { for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* */ } await sleep(150); } throw Error('Timeout ' + label); };
    const shot = async name => { await sleep(500); fs.writeFileSync(path.join(out, name + '.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); evidence.steps.push('shot ' + name); };
    const clickSel = sel => c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return false;e.click();return true})()`);
    const cardText = () => c.eval(`document.querySelector('.asc-overlay [data-share-card]')?.innerText || ''`);
    const statusText = () => c.eval(`document.querySelector('.asc-overlay [data-asc-status]')?.innerText || ''`);

    // 截到的确实是放大后的整张卡（四角是画框底色、里面是内卡白面），不是弹层里的预览被裁了一块。
    const framed = dataUrl => c.eval(`(async()=>{const img=new Image();img.src=${JSON.stringify(dataUrl)};await img.decode();const cv=document.createElement('canvas');cv.width=img.width;cv.height=img.height;const x=cv.getContext('2d');x.drawImage(img,0,0);
      const p=(a,b)=>[...x.getImageData(a,b,1,1).data].slice(0,3);const o=p(4,4),i=p(Math.round(img.width*0.1),Math.round(img.height*0.12));return {outer:o,inner:i,differs:o.some((v,k)=>Math.abs(v-i[k])>6)}})()`);
    await wait(`!!document.getElementById('btn-company-attendance')`, 'nav button');
    evidence.viewport = await c.eval(`({w:innerWidth,h:innerHeight,dpr:devicePixelRatio})`);
    await clickSel('#btn-company-attendance');
    await wait(`(()=>{const p=document.getElementById('company-attendance-page');return p&&!p.hidden})()`, 'page open');
    const synced = await c.eval(`ipcRenderer.invoke('company-attendance:sync')`);
    evidence.sync = { ok: synced?.lastResult?.ok, got: synced?.lastResult?.got, error: synced?.lastResult?.error };
    check('真实取数链路读到打卡', synced?.lastResult?.ok, evidence.sync);

    const open = `ipcRenderer.invoke('company-attendance:status').then(st=>{const vm=require(['.','company-attendance-page'].join('/')).viewModel(st);
      window.__shareCard=require(['.','attendance-share-card'].join('/')).openShareCard({document,window,ipcRenderer,vm,status:st,showMessage:m=>{window.__shareMsg=m}});return !!window.__shareCard})`;
    check('openShareCard 打开弹层', await c.eval(open));
    await wait(`document.querySelector('.asc-overlay.ready [data-share-card]')`, 'card ready');
    evidence.layout = await c.eval(`(()=>{const d=document.querySelector('.asc-dialog').getBoundingClientRect(),cd=document.querySelector('.asc-overlay [data-share-card]').getBoundingClientRect();
      return {dialog:[Math.round(d.width),Math.round(d.height)],card:[Math.round(cd.width),Math.round(cd.height)],zoom:document.querySelector('[data-asc-frame]').style.zoom,fitsY:d.bottom<=innerHeight}})()`);
    check('弹层在窗口内放得下', evidence.layout.fitsY, evidence.layout);

    // 隐私开关关：卡上不出现任何一天的到、走时刻
    const offText = await cardText();
    evidence.offText = offText;
    const punchTimes = [...new Set(punches.flatMap(p => [p.a, p.b]))];
    const leaked = punchTimes.filter(t => offText.includes(t));
    check('隐私关：卡上没有具体打卡时刻', leaked.length === 0, leaked);
    check('隐私关：默认未勾选', !(await c.eval(`document.querySelector('[data-asc-times]').checked`)));
    check('卡片含品牌角标与净加班大数字', /AI HUB-H · 考勤/.test(offText) && /本月净加班/.test(offText), offText.slice(0, 120));
    await shot('01-分享预览-隐私关');

    await clickSel('[data-asc-times]');
    await sleep(300);
    const onText = await cardText();
    const shown = punchTimes.filter(t => onText.includes(t));
    check('隐私开：卡上出现每日时刻', shown.length >= 3, shown.slice(0, 6));
    await shot('02-分享预览-显示每日时刻');
    await clickSel('[data-asc-times]');
    await sleep(200);

    // 复制图片 → 假剪贴板读回图片
    check('测试用的是内存假剪贴板', await c.eval(`process.env.CLAUDE_HUB_E2E_FAKE_CLIPBOARD_ACTIVE==='1'`));
    await c.eval(`require('electron').clipboard.writeText('SENTINEL')`);
    await clickSel('.asc-overlay [data-asc="copy"]');
    evidence.copyImmediate = await c.eval(`({btn:document.querySelector('.asc-overlay [data-asc="copy"]').textContent,status:document.querySelector('.asc-overlay [data-asc-status]').innerText})`);
    check('点下立刻显示「正在生成…」', /正在生成/.test(evidence.copyImmediate.btn + evidence.copyImmediate.status), evidence.copyImmediate);
    await wait(`/已复制|失败/.test(document.querySelector('.asc-overlay [data-asc-status]')?.innerText||'')`, 'copy done', 20000);
    evidence.copyStatus = await statusText();
    check('复制成功提示', /已复制/.test(evidence.copyStatus), evidence.copyStatus);
    const img = await c.eval(`(()=>{const img=require('electron').clipboard.readImage();return img.isEmpty()?null:{size:img.getSize(),data:img.toDataURL()}})()`);
    check('剪贴板里是图片', !!img && img.size.width > 300, img && img.size);
    evidence.clipboardImage = img.size;
    evidence.frameLight = await framed(img.data);
    check('浅色：剪贴板图是带画框的整张卡', evidence.frameLight.differs, evidence.frameLight);
    fs.writeFileSync(path.join(out, '03-剪贴板里的分享图.png'), Buffer.from(img.data.split(',')[1], 'base64'));
    evidence.steps.push('saved clipboard image');
    check('图片按放大后的设备像素截，宽于卡片的 CSS 宽度', img.size.width >= 720 * Math.min(2, evidence.viewport.dpr) * 0.97, { img: img.size, dpr: evidence.viewport.dpr });

    evidence.staleCapture = await c.eval(`ipcRenderer.invoke('message-image:capture',{x:0,y:0,width:0,height:0,first:true})`);
    await c.eval(`ipcRenderer.invoke('clipboard:write-text','用户之后复制的文字')`);
    // 保存图片：走 attendance-share:save-png；隔离实例由环境变量给出保存路径（不弹系统对话框），核对真的写出了 PNG
    await clickSel('.asc-overlay [data-asc="save"]');
    await wait(`/已保存|失败|取消/.test(document.querySelector('.asc-overlay [data-asc-status]')?.innerText||'')`, 'save done', 20000);
    evidence.saveStatus = await statusText();
    const saved = fs.existsSync(savePath) ? fs.readFileSync(savePath) : null;
    evidence.download = { path: savePath, size: saved && saved.length, png: !!saved && saved[0] === 0x89 && saved.slice(1, 4).toString() === 'PNG', status: evidence.saveStatus };
    check('保存图片：写出 PNG 文件并提示保存位置', evidence.download.png && /已保存到/.test(evidence.saveStatus), evidence.download);
    if (saved) fs.copyFileSync(savePath, path.join(out, '03b-保存出的分享图.png'));

    // 失败一次 → 一句原因 + 重试 → 重试成功
    await c.eval(`(()=>{const orig=ipcRenderer.invoke;window.__origInvoke=orig;ipcRenderer.invoke=function(ch,...a){if(ch==='message-image:capture'){ipcRenderer.invoke=orig;return Promise.resolve({ok:false,error:'窗口当前不可见，未能截到画面'})}return orig.call(this,ch,...a)}})()`);
    await clickSel('.asc-overlay [data-asc="copy"]');
    await wait(`/失败/.test(document.querySelector('.asc-overlay [data-asc-status]')?.innerText||'')`, 'error shown', 10000);
    evidence.errorStatus = await statusText();
    check('失败显示原因与「重试」', /复制失败：窗口当前不可见/.test(evidence.errorStatus) && await c.eval(`!!document.querySelector('.asc-overlay [data-asc="retry"]')`), evidence.errorStatus);
    await shot('04-失败与重试');
    await clickSel('.asc-overlay [data-asc="retry"]');
    await wait(`/已复制/.test(document.querySelector('.asc-overlay [data-asc-status]')?.innerText||'')`, 'retry ok', 20000);
    check('重试后复制成功', true);

    // 生成中关闭：放大层立刻移除，之后不再写剪贴板、不再改界面
    await c.eval(`require('electron').clipboard.writeText('BEFORE-CLOSE')`);
    await clickSel('.asc-overlay [data-asc="copy"]');
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    evidence.closeMid = { overlay: await c.eval(`!!document.querySelector('.asc-overlay')`), layer: await c.eval(`!!document.querySelector('.asc-capture')`) };
    await sleep(1500);
    evidence.closeMid.layerLater = await c.eval(`!!document.querySelector('.asc-capture')`);
    evidence.closeMid.clip = await c.eval(`require('electron').clipboard.readText()`);
    evidence.closeMid.imageLater = await c.eval(`!require('electron').clipboard.readImage().isEmpty()`);
    check('生成中按 Esc：弹层和放大层立刻消失，之后也没有残留', !evidence.closeMid.overlay && !evidence.closeMid.layer && !evidence.closeMid.layerLater, evidence.closeMid);
    check('生成中关闭后不再写剪贴板', evidence.closeMid.clip === 'BEFORE-CLOSE' && !evidence.closeMid.imageLater, evidence.closeMid);
    await c.eval(open);
    await wait(`document.querySelector('.asc-overlay.ready')`, 'reopen after mid-close');
    evidence.bigWeight = await c.eval(`getComputedStyle(document.querySelector('.asc-overlay .asc-big')).fontWeight`);
    check('大数字字重 400', evidence.bigWeight === '400', evidence.bigWeight);

    // Esc 关闭；再开一次，点遮罩关闭
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(200);
    check('Esc 关闭弹层', !(await c.eval(`!!document.querySelector('.asc-overlay')`)));
    check('Esc 只关分享弹层，考勤页仍开着', await c.eval(`!document.getElementById('company-attendance-page').hidden`));
    await c.eval(open);
    await wait(`document.querySelector('.asc-overlay.ready')`, 'reopen');
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 6, y: Math.round(evidence.viewport.h / 2), button: 'left', clickCount: 1 });
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 6, y: Math.round(evidence.viewport.h / 2), button: 'left', clickCount: 1 });
    await sleep(200);
    check('点遮罩关闭弹层', !(await c.eval(`!!document.querySelector('.asc-overlay')`)));
    check('截图层没有残留', !(await c.eval(`!!document.querySelector('.asc-capture')`)));

    // 深色主题：预览 + 复制出的图片（核验 color-mix 分档在截图里的效果）
    await c.eval(`document.documentElement.dataset.theme='dark'`);
    await c.eval(open);
    await wait(`document.querySelector('.asc-overlay.ready')`, 'reopen dark');
    await shot('05-分享预览-深色主题');
    await clickSel('.asc-overlay [data-asc="copy"]');
    await wait(`/已复制|失败/.test(document.querySelector('.asc-overlay [data-asc-status]')?.innerText||'')`, 'dark copy', 20000);
    const dark = await c.eval(`(()=>{const img=require('electron').clipboard.readImage();return img.isEmpty()?null:{size:img.getSize(),data:img.toDataURL()}})()`);
    check('深色主题下复制出图片', !!dark, dark && dark.size);
    evidence.frameDark = await framed(dark.data);
    check('深色：剪贴板图是带画框的整张卡', evidence.frameDark.differs, evidence.frameDark);
    fs.writeFileSync(path.join(out, '06-剪贴板里的分享图-深色.png'), Buffer.from(dark.data.split(',')[1], 'base64'));
    evidence.layoutDark = await c.eval(`(()=>{const cd=document.querySelector('.asc-overlay [data-share-card]');return {ratio:+(cd.offsetHeight/cd.offsetWidth).toFixed(3)}})()`);
  } catch (error) { evidence.error = error.message; }
  finally {
    fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(evidence, null, 2));
    try { c?.close?.(); } catch { /* */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    srv.close();
  }
  console.log(JSON.stringify({ out, error: evidence.error || null, viewport: evidence.viewport, layout: evidence.layout, clipboardImage: evidence.clipboardImage, download: evidence.download,
    checks: `${evidence.checks.filter(x => x.ok).length}/${evidence.checks.length}`, rendererErrors: evidence.rendererErrors.length }));
  if (evidence.error) process.exitCode = 1;
}
run();
