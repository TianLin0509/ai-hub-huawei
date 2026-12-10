'use strict';

// 只导出某一条回答（2026-12-11）：隔离 Hub 真实鼠标操作。
// 每段回复悬停「复制 ▾」→「导出为 Markdown 文件」，卡片头「复制 ▾」→「导出为 HTML 文件」；
// 用法：node tests/e2e-reply-export-one-cdp.js [截图目录]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = JSON.stringify;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-reply-export-'));
const out = path.resolve(process.argv[2] || path.join('output', '20261211-reply-export-one'));
fs.mkdirSync(out, { recursive: true });
const savePath = path.join(root, 'saved', '这条回答.md');
fs.mkdirSync(path.dirname(savePath), { recursive: true });

const ANSWER = '📌 **结论：选方案 B**\n\n| 方案 | 时延 |\n| --- | --- |\n| A | 12 ms |\n| B | 8 ms |\n\n- 理由一：时延低\n- 理由二：改动小';

let hub, c;
async function until(expr, ms = 15000, debug = '') {
  for (const t = Date.now(); Date.now() - t < ms;) { if (await c.eval(expr)) return; await sleep(100); }
  throw new Error('timeout: ' + expr + (debug ? ' | ' + j(await c.eval(debug)) : ''));
}
async function center(selector) {
  return c.eval(`(()=>{const e=document.querySelector(${j(selector)});if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:Math.min(r.y+r.height/2,r.y+40)}})()`);
}
async function hover(selector) {
  for (let i = 0; i < 3; i++) {
    const p = await center(selector); assert.ok(p, 'missing ' + selector);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x + i, y: p.y }); await sleep(250);
    if (await c.eval(`document.querySelector(${j(selector)}).matches(':hover')`)) return;
  }
}
async function click(selector) {
  const p = await center(selector); assert.ok(p, 'missing ' + selector);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
  for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1 });
}
async function shot(file) {
  const res = await c.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(out, file), Buffer.from(res.data, 'base64'));
  return path.join(out, file);
}
async function waitFile(file, ms = 15000) {
  for (const t = Date.now(); Date.now() - t < ms;) { if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8'); await sleep(100); }
  throw new Error('没有写出 ' + file);
}

async function main() {
  const ev = { out, shots: [] };
  const port = await new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  hub = await launchIsolatedHub({ dataDir: path.join(root, 'data'), port, label: 'reply-export', windowMode: 'background', extraEnv: {
    CLAUDE_HUB_E2E: '1', CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), AI_HUB_SESSION_EXPORT_PATH: savePath } });
  c = await connectFirstPage(hub);
  await until('!!window.__hubE2E');
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const now = Date.now();
  await c.eval(`(()=>{
    window.__hubE2E.cardQuestionNavigator.mountFixture({sessionId:'reply-export-fixture',count:1,clear:true});
    const m=(t)=>window._mountSessionTurnCard('reply-export-fixture',t,{kind:'codex'});
    m({id:'u-1',role:'user',text:'A 和 B 选哪个？',ts:${now}+5});
    m({id:'answer',role:'assistant',kind:'codex',text:${j(ANSWER)},ts:${now}+10,stopReason:'completed'});
  })()`);
  const S = '.turn-card[data-turn-id="answer"] .reply-copy-frame';
  const card = '.turn-card[data-turn-id="answer"]';
  await until(`!!document.querySelector(${j(S)})`);
  await c.eval(`document.querySelector(${j(S)}).scrollIntoView({block:'center'})`); await sleep(150);

  // ① 每段回复的下拉 → 导出为 Markdown 文件
  await hover(S);
  await click(S + ' > .reply-copy .reply-copy-caret'); await sleep(200);
  ev.replyMenu = await c.eval(`[...document.querySelectorAll(${j(S + ' .reply-copy-popover .reply-copy-item')})].map(b=>b.textContent)`);
  assert.deepEqual(ev.replyMenu.slice(-2), ['导出为 Markdown 文件', '导出为 HTML 文件']);
  ev.shots.push(await shot('20261211-plus5-7-export-one-reply.png'));
  await click(S + ' > .reply-copy [data-reply-copy="export-md"]');
  const md = await waitFile(savePath);
  ev.markdown = md;
  assert.equal(md, ANSWER + '\n');
  await until(`/已导出/.test(document.querySelector(${j(S + ' > .reply-copy .reply-copy-btn')}).textContent)`, 8000);
  ev.replyBtnAfter = await c.eval(`document.querySelector(${j(S + ' > .reply-copy .reply-copy-btn')}).textContent`);

  // ② 卡片头下拉 → 导出为 HTML 文件（用户消息卡片头没有导出项）
  await sleep(2000);
  await hover(card); await click(card + ' .card-copy-caret'); await sleep(200);
  ev.cardMenu = await c.eval(`[...document.querySelectorAll(${j(card + ' .card-copy-popover .ta-btn')})].map(b=>b.textContent)`);
  assert.deepEqual(ev.cardMenu, ['复制为图片', '复制为 Markdown', '复制为 HTML', '导出为 Markdown 文件', '导出为 HTML 文件']);
  ev.userCardExport = await c.eval(`document.querySelectorAll('.turn-card[data-turn-id="u-1"] [data-action^="export-"]').length`);
  assert.equal(ev.userCardExport, 0);
  ev.shots.push(await shot('20261211-plus5-7-export-one-reply-card.png'));
  await click(card + ' [data-action="export-html"]');
  const html = await waitFile(savePath.replace(/\.md$/, '.html'));
  ev.htmlHead = html.slice(0, 300);
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /<strong[^>]*>结论：选方案 B<\/strong>/);
  assert.match(html, /<table[^>]*>/);
  assert.doesNotMatch(html, /复制为|导出为|<button|<script/);
  await until(`/已导出/.test(document.querySelector(${j(card + ' .turn-actions .ta-btn[data-action="copy"]')}).textContent)`, 8000);

  ev.passed = true;
  fs.writeFileSync(path.join(out, '20261211-plus5-7-evidence.json'), JSON.stringify(ev, null, 2));
  console.log(JSON.stringify(ev, null, 2));
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; })
  .finally(async () => { try { if (c) c.close?.(); if (hub) await gracefulQuit(hub); } catch {} });
