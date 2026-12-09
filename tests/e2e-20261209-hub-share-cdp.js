'use strict';
// 底栏「分享」（2026-12-09）真实隔离 Hub 验证（后台无头、内存剪贴板，不碰系统剪贴板）：
// 按钮在「用户群」右边同一行；点一下立刻有反馈；剪贴板 text / html / image 三种格式内容正确（配置来自本机模拟的远端 hub-share.json）；
// 「只复制链接」「只复制二维码图片」；复制失败给原因和「重试」；几秒后自动收起；1440 宽浅色、深色截图。
// 用法：node tests/e2e-20261209-hub-share-cdp.js [截图输出目录]
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const share = require('../core/hub-share/share-config.js');
const openx = require('../core/app-update/openx-config.js');
const { COPIED_TITLE } = require('../renderer/hub-share.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' · ' + JSON.stringify(detail).slice(0, 600) : ''}`); };

const ROOT = new URL(openx.fileSite).hostname.split('.').slice(-2).join('.');
// 远端只覆盖群码，介绍用默认文案（截图里的卡片即正式文案）。
const REMOTE = { schema: 1, groupQrText: `https://app.${ROOT}/qr/E2E-remote-1209` };
const INTRO = share.defaultShareConfig().intro;

const LAYOUT = `(() => {
  const f = document.getElementById('hub-system-footer'); const fr = f && f.getBoundingClientRect();
  const s = document.querySelector('#sidebar-strip .strip-hub-share'); const g = document.querySelector('#sidebar-strip .strip-user-groups');
  if (!f || !s || !g) return { missing: true, share: !!s, groups: !!g };
  const sr = s.getBoundingClientRect(), gr = g.getBoundingClientRect();
  return { density: f.dataset.density, footerH: Math.round(fr.height), footerScroll: f.scrollWidth - f.clientWidth, text: s.innerText.trim(), title: s.title,
    rightOfGroups: sr.left >= gr.right - 0.5, adjacent: s.previousElementSibling === g, sameRow: Math.abs((sr.top + sr.height / 2) - (gr.top + gr.height / 2)) < 3,
    sameHeight: Math.abs(sr.height - gr.height) < 1, sameColor: getComputedStyle(s).color === getComputedStyle(g).color, insideFooter: sr.right <= fr.right + 0.5 && sr.left >= fr.left };
})()`;
const PANEL = `(() => { const p = document.getElementById('hub-share-panel'); if (!p) return null; const r = p.getBoundingClientRect();
  const b = document.querySelector('#sidebar-strip .strip-hub-share');
  return { hidden: p.hidden, state: p.dataset.state || '', title: p.querySelector('[data-hs-title]').textContent, status: p.querySelector('[data-hs-status]').textContent,
    text: p.querySelector('[data-hs-text]').textContent, cardShown: !p.querySelector('[data-hs-card]').hidden, retryShown: !p.querySelector('[data-hs-retry]').hidden,
    busy: b && b.getAttribute('aria-busy'), label: b && b.innerText.trim(), inView: r.left >= 0 && r.right <= innerWidth && r.top >= 0, rect: { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } }; })()`;
const CLIP = `(() => { const c = require('electron').clipboard; const img = c.readImage();
  return { fake: process.env.CLAUDE_HUB_E2E_FAKE_CLIPBOARD_ACTIVE === '1', text: c.readText(), html: c.readHTML(), imageEmpty: img.isEmpty(), size: img.isEmpty() ? null : img.getSize(), png: img.isEmpty() ? '' : img.toDataURL() }; })()`;

(async () => {
  const out = process.argv[2] || 'D:/AIWork/20261204-hubh-200-lead/shots';
  fs.mkdirSync(out, { recursive: true });
  // 本机模拟内源 Pages 上的 hub-share.json，验证远端配置能覆盖默认值。
  let served = 0;
  const server = http.createServer((req, res) => { served++; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(REMOTE)); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-share-'));
  const opts = { dataDir, port: 9400 + Math.floor(Math.random() * 400), label: 'hub-share',
    extraEnv: { AI_HUB_SHARE_CONFIG_URL: `http://127.0.0.1:${server.address().port}/hub-share.json` } };
  if (process.env.HUB_E2E_ELECTRON_EXE) opts.executablePath = process.env.HUB_E2E_ELECTRON_EXE;
  const hub = await launchIsolatedHub(opts);
  let page;
  const shot = async name => {
    const s = await page.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, name); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); console.log('shot', file); return file;
  };
  const waitFor = async (expr, ms = 8000) => { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await page.eval(expr); if (v) return v; await sleep(150); } return v; };
  const theme = async id => { await page.eval(`document.getElementById('btn-theme').click()`); await sleep(250); await page.eval(`document.querySelector('[data-theme-id="${id}"]')?.click()`); await sleep(400); await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`); await sleep(200); return page.eval('document.documentElement.dataset.theme'); };
  const away = async () => { await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 720, y: 200 }); };
  try {
    page = await connectFirstPage(hub, null, { waitMainMs: 30000 });
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    let layout = await waitFor(`(() => { const l = ${LAYOUT}; return l.missing ? null : l; })()`, 60000);
    await sleep(4000); // 让渲染进程启动后的预读配置先回来
    layout = await page.eval(LAYOUT);
    check('1440：「分享」紧挨在「用户群」右边、同一行、同高同色、底栏一行不溢出', layout && layout.adjacent && layout.rightOfGroups && layout.sameRow && layout.sameHeight && layout.sameColor && layout.insideFooter && layout.text === '分享' && layout.footerH <= 40 && layout.footerScroll <= 0, layout);
    check('悬停提示写清用途', /WeLink/.test(layout?.title || '') && /下载链接/.test(layout?.title || ''), layout?.title);
    const lightTheme = await page.eval('document.documentElement.dataset.theme');

    // 点一次：同一帧里弹层就出现（立即反馈）
    const instant = await page.eval(`(() => { document.querySelector('#sidebar-strip .strip-hub-share').click(); return ${PANEL}; })()`);
    check('点击后立刻弹出卡片并显示进行中', instant && !instant.hidden && (instant.busy === 'true' || /正在|已复制/.test(instant.title)), instant);
    const done = await waitFor(`(() => { const p = ${PANEL}; return p && p.state ? p : null; })()`, 6000);
    check('几百毫秒内变成「已复制，去 WeLink 粘贴」，卡片预览二维码图和文字', done && done.state === 'ok' && done.title === COPIED_TITLE && done.cardShown && done.text.includes(INTRO) && done.inView && done.busy === null && done.label === '分享', done);
    check('远端 hub-share.json 被读取（覆盖群码）', served >= 1, { served });
    const expectedConfig = share.normalizeShareConfig(REMOTE);
    const expectedText = share.buildShareText(expectedConfig);
    const clip = await page.eval(CLIP);
    check('剪贴板 text：介绍 + 下载链接 + 群链接', clip.fake && clip.text === expectedText && clip.text.includes(expectedConfig.downloadUrl), { text: clip.text });
    check('剪贴板 html：图文，含可点的下载链接和卡片图', /<a href="[^"]*latest\.html">/.test(clip.html) && clip.html.includes(REMOTE.groupQrText) && /<img src="data:image\/png;base64,/.test(clip.html), { htmlLen: clip.html.length });
    check('剪贴板 image：720×300 分享卡片', !clip.imageEmpty && clip.size && clip.size.width === 720 && clip.size.height === 300, clip.size);
    const cardFile = path.join(out, '20261209-share-card-from-clipboard.png');
    if (clip.png) fs.writeFileSync(cardFile, Buffer.from(clip.png.split(',')[1], 'base64'));
    const decode = spawnSync('python', ['-I', '-c', 'import sys,cv2,numpy as np\nimg=cv2.imdecode(np.fromfile(sys.argv[1],dtype=np.uint8),1)\nprint(cv2.QRCodeDetector().detectAndDecode(img)[0])', cardFile], { encoding: 'utf8', windowsHide: true });
    if (decode.status === 0) check('卡片图里的二维码扫出来就是远端群码', decode.stdout.trim() === REMOTE.groupQrText, { decoded: decode.stdout.trim() });
    else console.log('SKIP 二维码解码（本机没有 python/opencv）');
    await shot('20261209-share-panel-light-1440.png');

    // 只复制链接 / 只复制二维码图片
    await page.eval(`document.querySelector('#hub-share-panel [data-hs-copy="link"]').click()`);
    await waitFor(`/只复制链接/.test(document.querySelector('#hub-share-panel [data-hs-status]').textContent)`, 4000);
    const linkClip = await page.eval(CLIP);
    check('「只复制链接」：只有文字，含下载链接', linkClip.text === expectedText && linkClip.imageEmpty, { text: linkClip.text.slice(0, 80), imageEmpty: linkClip.imageEmpty });
    await page.eval(`document.querySelector('#hub-share-panel [data-hs-copy="image"]').click()`);
    await waitFor(`/二维码图片/.test(document.querySelector('#hub-share-panel [data-hs-status]').textContent)`, 4000);
    const imgClip = await page.eval(CLIP);
    check('「只复制二维码图片」：只有卡片图', !imgClip.imageEmpty && imgClip.text === '', { size: imgClip.size, text: imgClip.text });

    // 自动收起（鼠标不在卡片上）
    await away();
    const autoClosed = await waitFor(`document.getElementById('hub-share-panel').hidden`, 12000);
    check('几秒后自动收起', autoClosed === true, { autoClosed });
    await shot('20261209-share-footer-light-1440.png');

    // 失败：主进程回报剪贴板被占用 → 原因 + 「重试」；重试成功
    await page.eval(`(() => { const ipc = require('electron').ipcRenderer; window.__hsOrig = ipc.invoke;
      ipc.invoke = function (ch, ...a) { if (ch === 'hub-share:copy') return Promise.resolve({ ok: false, error: '剪贴板被其他程序占用，写入后读回不一致' }); return window.__hsOrig.call(this, ch, ...a); }; })()`);
    await page.eval(`document.querySelector('#sidebar-strip .strip-hub-share').click()`);
    const failed = await waitFor(`(() => { const p = ${PANEL}; return p && p.state === 'error' ? p : null; })()`, 6000);
    check('复制失败：标题「没复制成功」，写清原因，出现「重试」', failed && failed.title === '没复制成功' && /剪贴板被其他程序占用/.test(failed.status) && failed.retryShown, failed);
    await shot('20261209-share-panel-error-light-1440.png');
    await page.eval(`require('electron').ipcRenderer.invoke = window.__hsOrig`);
    await page.eval(`document.querySelector('#hub-share-panel [data-hs-retry]').click()`);
    const retried = await waitFor(`(() => { const p = ${PANEL}; return p && p.state === 'ok' ? p : null; })()`, 6000);
    check('点「重试」后复制成功', retried && retried.title === COPIED_TITLE && !retried.retryShown, retried);
    await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);

    // 深色主题
    const dark = await theme('dark');
    check('切到深色主题', dark === 'dark', { dark, lightTheme });
    await sleep(500);
    await shot('20261209-share-footer-dark-1440.png');
    await page.eval(`document.querySelector('#sidebar-strip .strip-hub-share').click()`);
    const darkDone = await waitFor(`(() => { const p = ${PANEL}; return p && p.state === 'ok' ? p : null; })()`, 6000);
    const darkColors = await page.eval(`(() => { const p = document.getElementById('hub-share-panel'); const cs = getComputedStyle(p); return { bg: cs.backgroundColor, fg: cs.color }; })()`);
    check('深色下卡片可读（背景与文字颜色不同、背景不是纯白）', darkDone && darkColors.bg !== darkColors.fg && darkColors.bg !== 'rgb(255, 255, 255)', darkColors);
    await shot('20261209-share-panel-dark-1440.png');
    await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
    if (lightTheme && lightTheme !== 'dark') await theme(lightTheme);

    // 与「用户群」弹层互斥：分享卡片开着时点「用户群」，分享卡片收起；反过来也一样
    await page.eval(`document.querySelector('#sidebar-strip .strip-hub-share').click()`);
    await waitFor(`document.getElementById('hub-share-panel').dataset.state === 'ok'`, 6000);
    await page.eval(`document.querySelector('#sidebar-strip .strip-user-groups').click()`);
    await sleep(300);
    const excl1 = await page.eval(`({ share: !document.getElementById('hub-share-panel').hidden, groups: !document.getElementById('welink-user-groups-panel').hidden })`);
    await page.eval(`document.querySelector('#sidebar-strip .strip-hub-share').click()`);
    await sleep(300);
    const excl2 = await page.eval(`({ share: !document.getElementById('hub-share-panel').hidden, groups: !document.getElementById('welink-user-groups-panel').hidden })`);
    check('与「用户群」弹层互斥，不会两张叠在一起', !excl1.share && excl1.groups && excl2.share && !excl2.groups, { excl1, excl2 });
    await waitFor(`document.getElementById('hub-share-panel').dataset.state === 'ok'`, 6000);
    await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);

    // 窄窗口：1000 宽紧凑档只留图标仍在底栏内；800 宽最小档要么留图标（公司版外壳），要么收进「⋯」
    for (const width of [1000, 800]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 760, deviceScaleFactor: 1, mobile: false });
      await sleep(1500);
      const narrow = await page.eval(`(() => { const f = document.getElementById('hub-system-footer'); const fr = f.getBoundingClientRect();
        const s = document.querySelector('#sidebar-strip .strip-hub-share'); const r = s ? s.getBoundingClientRect() : { width: 0 };
        const label = s && s.querySelector('.strip-hub-share-label');
        const more = document.getElementById('footer-status-details');
        return { density: f.dataset.density, shown: r.width > 0, inside: r.width > 0 && r.right <= fr.right + 0.5 && r.left >= fr.left,
          labelShown: !!label && label.getBoundingClientRect().width > 0, footerH: Math.round(fr.height), scroll: f.scrollWidth - f.clientWidth, hasMore: !!more }; })()`);
      let folded = null;
      if (!narrow.shown && narrow.hasMore) {
        await page.eval(`document.getElementById('footer-status-details').click()`);
        await sleep(300);
        folded = await page.eval(`[...document.querySelectorAll('[data-footer-action], #footer-status-popover button, .footer-status-popover button')].map(b => b.textContent.trim()).filter(Boolean)`);
        await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
      }
      const ok = narrow.footerH <= 40 && narrow.scroll <= 0 && (narrow.shown ? narrow.inside && (width >= 1000 ? !narrow.labelShown : true) : Array.isArray(folded) && folded.includes('分享'));
      check(`${width} 宽：底栏一行不溢出，「分享」${narrow.shown ? '只留图标在底栏内' : '收进「⋯」'}`, ok, { ...narrow, folded });
      await shot(`20261209-share-footer-${width}.png`);
    }
  } finally {
    try { await page?.close(); } catch {}
    await gracefulQuit(hub);
    server.close();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }
  const failedChecks = results.filter(r => !r.ok);
  console.log(`${results.length - failedChecks.length}/${results.length} ${failedChecks.length ? 'FAIL' : 'PASS'}`);
  process.exit(failedChecks.length ? 1 : 0);
})().catch(e => { console.error('FAIL', e.stack || e.message); if (e.logTail) console.error(e.logTail); process.exit(1); });
