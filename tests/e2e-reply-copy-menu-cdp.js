'use strict';

// 每段回复悬停「复制 ▾」（2026-12-09）：隔离 Hub 真实鼠标操作。
// 覆盖：短回复（<200 字）、多段回复（每段只复制自己）、长消息框（同一组件只一个）、卡片模式会话（Kimi 卡片）；
// 三种格式：复制 = 看到的正文；Markdown = 原文；HTML = text/html 带 <strong>/<table>、无按钮文字，同时有 text/plain；
// 复制为图片；多选时隐藏；卡片头下拉的 Markdown / HTML。截图 1440×900。
// 用法：node tests/e2e-reply-copy-menu-cdp.js [截图目录]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = JSON.stringify;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-reply-copy-'));
const out = path.resolve(process.argv[2] || path.join('output', '20261209-reply-copy-menu'));
fs.mkdirSync(out, { recursive: true });

const SHORT = '📌 **已修好**：短回复也能悬停复制了。\n\n| 项 | 结果 |\n| --- | --- |\n| 单测 | 通过 |';
const SEG1 = '**第一段**：先看了测试输出，定位到 `copy` 按钮门槛。';
const SEG2 = '第二段：已改完，下面是对照。\n\n- 改前：≥1200 字才有按钮\n- 改后：每段都有';
const para = '这一段用来把消息撑成长消息，验证长消息框里只有一个「复制 ▾」组件，复制只取这一块，不含别的段落和按钮文字。';
const LONG = ['📌 **长消息：复制只取这一块**', '', ...Array.from({ length: 6 }, (_, i) => `${i + 1}. **第 ${i + 1} 项**：${para}`), '',
  '| 项目 | 结果 |', '| --- | --- |', '| 单测 | 通过 |', '', ...Array.from({ length: 14 }, () => para)].join('\n');
const CODE_FIRST = '```js\nfunction hello(name) {\n  return `你好，${name}`;\n}\n```\n\n上面是示例代码。';
const NEAR_FULL = '这一段刚好写到接近整行宽度，用来验证点「复制为 Markdown」以后按钮文字变宽时正文不会重排跳动，'.repeat(3);
const CARD = '卡片模式会话的回复：**Kimi** 走结构化卡片，也要有「复制 ▾」。';

let hub, c;
async function until(expr, ms = 15000, debug = '') {
  for (const t = Date.now(); Date.now() - t < ms;) { if (await c.eval(expr)) return; await sleep(100); }
  throw new Error('timeout: ' + expr + (debug ? ' | ' + j(await c.eval(debug)) : ''));
}
async function center(selector) {
  return c.eval(`(()=>{const e=document.querySelector(${j(selector)});if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:Math.min(r.y+r.height/2,r.y+40)}})()`);
}
async function hover(selector) {
  // 刚滚动完的第一下移动偶尔不触发 :hover，挪开再移回一次。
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
// 长消息框比一屏还高时按顶边对齐，右上角的按钮才在屏内。
const reveal = async host => { await c.eval(`(()=>{const h=document.querySelector(${j(host)});h.scrollIntoView({block:h.offsetHeight>innerHeight*0.6?'start':'center'})})()`); await sleep(150); };
async function hoverTop(selector) {
  const p = await c.eval(`(()=>{const r=document.querySelector(${j(selector)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+20}})()`);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y }); await sleep(250);
}
const opacity = sel => c.eval(`getComputedStyle(document.querySelector(${j(sel)})).opacity`);
const clip = () => c.eval("(()=>{const cb=require('electron').clipboard;return {text:cb.readText(),html:cb.readHTML(),img:!cb.readImage().isEmpty()}})()");
const reset = () => c.eval("require('electron').clipboard.writeText('SENTINEL')");
const label = sel => c.eval(`document.querySelector(${j(sel)}).textContent`);

// 从宿主里点一种格式，等按钮显示结果；返回剪贴板。
async function copyFrom(host, format) {
  await until(`!document.querySelector(${j(host + ' > .reply-copy .reply-copy-btn')}).hasAttribute('aria-busy')`, 30000);
  await reset();
  await reveal(host);
  await hover(host);
  if (format === 'text') await click(host + ' > .reply-copy .reply-copy-btn');
  else { await click(host + ' > .reply-copy .reply-copy-caret'); await sleep(150); await click(host + ` > .reply-copy [data-reply-copy="${format}"]`); }
  const shown = host + ' > .reply-copy .reply-copy-btn';
  await until(`(()=>{const b=document.querySelector(${j(shown)});const cb=require('electron').clipboard;
    return !b.hasAttribute('aria-busy') && /已复制|失败/.test(b.textContent) && (cb.readText()!=='SENTINEL' || !cb.readImage().isEmpty() || /失败/.test(b.textContent))})()`,
    30000, `document.querySelector(${j(shown)}).textContent`);
  return { label: await label(shown), ...(await clip()) };
}

async function main() {
  const ev = { out, shots: [] };
  const port = await new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  hub = await launchIsolatedHub({ dataDir: path.join(root, 'data'), port, label: 'reply-copy', windowMode: 'background', extraEnv: {
    CLAUDE_HUB_E2E: '1', CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude') } });
  c = await connectFirstPage(hub);
  await until('!!window.__hubE2E');
  const now = Date.now();
  await c.eval(`(()=>{
    window.__hubE2E.cardQuestionNavigator.mountFixture({sessionId:'reply-copy-fixture',count:1,clear:true});
    const m=(t)=>window._mountSessionTurnCard('reply-copy-fixture',t,{kind:'codex'});
    m({id:'short-answer',role:'assistant',kind:'codex',text:${j(SHORT)},ts:${now}+10,stopReason:'completed'});
    m({id:'u-2',role:'user',text:'分两段说一下',ts:${now}+20});
    m({id:'multi-answer',role:'assistant',kind:'codex',text:${j(SEG1 + '\n\n' + SEG2)},ts:${now}+30,stopReason:'completed',
      replySegments:[{id:'seg-1',ts:${now}+120000,text:${j(SEG1)}},{id:'seg-2',ts:${now}+300000,text:${j(SEG2)}}]});
    m({id:'u-3',role:'user',text:'来个长的',ts:${now}+40});
    m({id:'long-answer',role:'assistant',kind:'codex',text:${j(LONG)},ts:${now}+50,stopReason:'completed'});
  })()`);
  const S = '.turn-card[data-turn-id="short-answer"] .reply-copy-frame';
  const M1 = '.turn-card[data-turn-id="multi-answer"] .reply-segment[data-message-id="seg-1"] [data-reply-copy-host]';
  const M2 = '.turn-card[data-turn-id="multi-answer"] .reply-segment[data-message-id="seg-2"] [data-reply-copy-host]';
  const L = '.turn-card[data-turn-id="long-answer"] .conversation-long-frame';
  await until(`!!document.querySelector(${j(L)}) && !!document.querySelector(${j(M2)}) && !!document.querySelector(${j(S)})`);

  // 结构：短回复在白色气泡里；多段每段一个；长消息框一个；整屏没有旧按钮。
  ev.structure = await c.eval(`({
    shortInBubble: !!document.querySelector('.turn-card[data-turn-id="short-answer"] .chat-message-bubble .reply-copy'),
    multi: document.querySelectorAll('.turn-card[data-turn-id="multi-answer"] .reply-copy').length,
    long: document.querySelectorAll('.turn-card[data-turn-id="long-answer"] .reply-copy').length,
    legacy: document.querySelectorAll('.conversation-long-actions,[data-action^="long-copy"]').length,
    user: document.querySelectorAll('.turn-card.user .reply-copy').length })`);
  assert.deepEqual(ev.structure, { shortInBubble: true, multi: 2, long: 1, legacy: 0, user: 0 });

  // 悬停才出现
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 3, y: 3 }); await sleep(200);
  const before = await opacity(S + ' > .reply-copy');
  await c.eval(`document.querySelector(${j(S)}).scrollIntoView({block:'center'})`); await sleep(100);
  await hover(S);
  ev.hover = [before, await opacity(S + ' > .reply-copy')];
  assert.deepEqual(ev.hover, ['0', '1']);

  // 复制为图片（先于改视口做：窗口截图按真实窗口像素取）
  const img = await copyFrom(S, 'image');
  ev.image = { label: img.label, img: img.img };
  assert.equal(img.label, '已复制图片'); assert.ok(img.img);

  // 三种格式
  const plain = await copyFrom(S, 'text');
  ev.plain = plain.text;
  assert.equal(plain.label, '已复制');
  assert.ok(plain.text.startsWith('📌 已修好') && plain.text.includes('单测'), plain.text);
  assert.ok(!/复制为|Markdown|▾/.test(plain.text), '纯文本混进了按钮文字');
  const md = await copyFrom(S, 'markdown');
  ev.markdown = md.text;
  assert.equal(md.label, '已复制 Markdown');
  assert.equal(md.text, SHORT.trim(), 'Markdown 应是原文');
  const html = await copyFrom(S, 'html');
  ev.html = { label: html.label, plain: html.text, html: html.html.slice(0, 600) };
  assert.equal(html.label, '已复制 HTML');
  assert.match(html.html, /<strong[^>]*>已修好<\/strong>/);
  assert.match(html.html, /<table[^>]*style="[^"]*border-collapse/);
  assert.doesNotMatch(html.html, /复制为|reply-copy|<button|<script|class=|data-/);
  assert.ok(html.text.includes('已修好') && !/复制为/.test(html.text), 'text/plain 兜底');

  // 多段：每段只复制自己
  const s1 = await copyFrom(M1, 'text'), s2md = await copyFrom(M2, 'markdown');
  ev.segments = { seg1: s1.text, seg2md: s2md.text };
  assert.ok(s1.text.includes('第一段') && !s1.text.includes('第二段'), s1.text);
  assert.ok(!/发出|最新/.test(s1.text), '段落时间戳不该进复制');
  assert.equal(s2md.text, SEG2);

  // 长消息：同一组件
  const lmd = await copyFrom(L, 'markdown');
  assert.equal(lmd.text, LONG.trim());
  const lt = await copyFrom(L, 'text');
  ev.long = { mdLen: lmd.text.length, textHead: lt.text.slice(0, 30) };
  assert.ok(lt.text.startsWith('📌 长消息') && !/长消息 ·|展开全文|收起全文|复制为/.test(lt.text));

  // 卡片头下拉：Markdown / HTML（整卡口径）
  const card = '.turn-card[data-turn-id="short-answer"]';
  await reset();
  await reveal(card); await hover(card); await click(card + ' .card-copy-caret'); await sleep(150);
  ev.cardMenuItems = await c.eval(`[...document.querySelectorAll(${j(card + ' .card-copy-popover .ta-btn')})].map(b=>b.textContent)`);
  assert.deepEqual(ev.cardMenuItems, ['复制为图片', '复制为 Markdown', '复制为 HTML', '导出为 Markdown 文件', '导出为 HTML 文件']);
  await click(card + ' [data-action="copy-markdown"]');
  await until(`/已复制|失败/.test(document.querySelector(${j(card + ' .turn-actions .ta-btn[data-action="copy"]')}).textContent)`, 8000);
  ev.cardMarkdown = (await clip()).text;
  assert.equal(ev.cardMarkdown, SHORT.trim());
  await reset();
  await reveal(card); await hover(card); await click(card + ' .card-copy-caret'); await sleep(150);
  await click(card + ' [data-action="copy-html"]');
  await until(`/已复制|失败/.test(document.querySelector(${j(card + ' .turn-actions .ta-btn[data-action="copy"]')}).textContent)`, 8000);
  const cardHtml = await clip();
  assert.match(cardHtml.html, /<strong[^>]*>已修好<\/strong>/); assert.doesNotMatch(cardHtml.html, /复制为|<button/);
  // 返工 P1-4：卡片头「复制」刚点完马上点「复制为 Markdown」：两次都执行，结束后按钮回到「复制」，不卡在「✓」或结果字样
  const headBtn = card + ' .turn-actions .ta-btn[data-action="copy"]';
  await reset(); await reveal(card); await hover(card);
  await click(headBtn); await sleep(60);
  await click(card + ' .card-copy-caret'); await sleep(120); await click(card + ' [data-action="copy-markdown"]');
  await until(`require('electron').clipboard.readText() === ${j(SHORT.trim())}`, 8000, `require('electron').clipboard.readText()`);
  await sleep(2100);
  ev.cardHeadAfter = await label(headBtn);
  assert.equal(ev.cardHeadAfter, '复制');

  // 返工 P1-3：下拉点外面、按 Esc 收起；开另一个时前一个收起
  const openMenu = async host => { await reveal(host); await hover(host); await click(host + ' > .reply-copy .reply-copy-caret'); await sleep(150); };
  const isOpen = host => c.eval(`document.querySelector(${j(host + ' > .reply-copy .reply-copy-menu')}).open`);
  await openMenu(S); assert.equal(await isOpen(S), true);
  await click('.turn-card[data-turn-id="u-2"] .chat-message-bubble'); await sleep(150);
  ev.menuOutsideClosed = !(await isOpen(S));
  await openMenu(S);
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); await sleep(150);
  ev.menuEscClosed = !(await isOpen(S));
  // 不同卡片上的两个下拉（同一张卡相邻两段时，上一段打开的下拉会盖住下一段的按钮，用户本来就点不到）
  await openMenu(S); await openMenu(M2);
  ev.menuExclusive = { m1: await isOpen(S), m2: await isOpen(M2) };
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); await sleep(150);
  assert.deepEqual([ev.menuOutsideClosed, ev.menuEscClosed, ev.menuExclusive], [true, true, { m1: false, m2: true }]);

  // 返工 P1-1：真实 DOM 里的 HTML 清洗
  ev.sanitize = await c.eval(`(()=>{
    const m = require(${j(path.join(__dirname, '..', 'renderer', 'reply-copy-menu.js'))});
    const el = document.createElement('div');
    el.innerHTML = '<p><strong>正文</strong><a href="java&#9;script:alert(1)">a</a><a href="vbscript:x">b</a><a href="data:text/html,x">c</a>'
      + '<a href="https://ok.example/">ok</a><img src="data:image/svg+xml,&lt;svg onload=alert(1)&gt;"><img src="file:///C:/s.png"><img src="https://ok.example/i.png"></p>'
      + '<form><input value="pw"><textarea>t</textarea><select><option>o</option></select></form><svg><use></use></svg><!-- secret comment -->'
      + '<noscript>ns</noscript><video src="https://v"></video><table><tr><td onclick="x()">1</td></tr></table>'
      + '<details><summary>收起的标题</summary>隐藏原文XYZ</details><details open><summary>展开的标题</summary>展开正文</details>'
      + '<div class="conversation-user-text">第一行\\n第二行</div><ul><li><input type="checkbox" checked>已办</li></ul>';
    document.body.appendChild(el);
    const html = m.htmlOf(el); el.remove(); return html; })()`);
  for (const bad of [/script:/i, /vbscript/i, /data:text/i, /svg/i, /file:/i, /<form|<input|<textarea|<select|<option/i, /secret comment|<!--/, /noscript|<video/i, /onclick/i])
    assert.doesNotMatch(ev.sanitize, bad, `清洗后不应含 ${bad}`);
  assert.match(ev.sanitize, /href="https:\/\/ok\.example\/"/); assert.match(ev.sanitize, /src="https:\/\/ok\.example\/i\.png"/);
  assert.match(ev.sanitize, /<strong[^>]*>正文<\/strong>/);
  // r3：与 AI Hub 对齐——收起的折叠只带标题、不带隐藏原文；用户消息保留换行；勾选框换成字符
  assert.doesNotMatch(ev.sanitize, /隐藏原文XYZ/);
  assert.match(ev.sanitize, /收起的标题/); assert.match(ev.sanitize, /展开正文/);
  assert.match(ev.sanitize, /white-space:pre-wrap;">第一行\n第二行/);
  assert.match(ev.sanitize, /☑已办/);

  // r3 P1 几何：① 首块是代码块：代码块不被挤窄、代码自带的 Copy 与「复制 ▾」不重叠
  await c.eval(`window._mountSessionTurnCard('reply-copy-fixture',{id:'code-first',role:'assistant',kind:'codex',
    text:${j(CODE_FIRST)},ts:Date.now()+60,stopReason:'completed'},{kind:'codex'})`);
  const CF = '.turn-card[data-turn-id="code-first"] .reply-copy-frame';
  await until(`!!document.querySelector(${j(CF + ' pre')})`);
  await reveal(CF); await hover(CF);
  ev.codeFirst = await c.eval(`(()=>{const f=document.querySelector(${j(CF)});const pre=f.querySelector('pre').getBoundingClientRect();
    const wrap=(f.querySelector('.code-block-wrap')||f.querySelector('pre')).getBoundingClientRect();
    const bar=f.querySelector('.reply-copy-bar').getBoundingClientRect();const cc=f.querySelector('.code-copy');const ccr=cc&&cc.getBoundingClientRect();
    const hit=(a,b)=>!!a&&!!b&&a.width>0&&b.width>0&&a.left<b.right&&b.left<a.right&&a.top<b.bottom&&b.top<a.bottom;
    return {frameW:Math.round(f.getBoundingClientRect().width),preW:Math.round(pre.width),wrapW:Math.round(wrap.width),barOverCodeCopy:hit(bar,ccr),barOverPre:hit(bar,pre)}})()`);
  assert.ok(ev.codeFirst.frameW - ev.codeFirst.wrapW <= 2, '代码块占满外框：' + j(ev.codeFirst));
  assert.deepEqual([ev.codeFirst.barOverCodeCopy, ev.codeFirst.barOverPre], [false, false], j(ev.codeFirst));

  // ② 反馈文字变宽（复制 → 已复制 Markdown）前后正文高度不变：首行接近满宽的回复
  await c.eval(`window._mountSessionTurnCard('reply-copy-fixture',{id:'near-full',role:'assistant',kind:'codex',
    text:${j(NEAR_FULL)},ts:Date.now()+70,stopReason:'completed'},{kind:'codex'})`);
  const NF = '.turn-card[data-turn-id="near-full"] .reply-copy-frame';
  await until(`!!document.querySelector(${j(NF)})`);
  const hBefore = await c.eval(`document.querySelector(${j(NF)}).getBoundingClientRect().height`);
  const nf = await copyFrom(NF, 'markdown');
  const hAfter = await c.eval(`document.querySelector(${j(NF)}).getBoundingClientRect().height`);
  ev.feedbackReflow = { label: nf.label, hBefore, hAfter };
  assert.equal(nf.label, '已复制 Markdown');
  assert.equal(hAfter, hBefore, '反馈文字变宽不应让正文重排：' + j(ev.feedbackReflow));
  // 未悬停时第二行满宽（位置盒不探进第二行）
  ev.secondLine = await c.eval(`(()=>{const p=document.querySelector(${j(NF + ' > p')});const r=document.createRange();r.selectNodeContents(p);
    const rs=[...r.getClientRects()].filter(x=>x.width);const tops=[...new Set(rs.map(x=>Math.round(x.top)))].sort((a,b)=>a-b);
    const right=t=>Math.max(...rs.filter(x=>Math.round(x.top)===t).map(x=>x.right));
    return {lines:tops.length,line1:Math.round(right(tops[0])),line2:tops[1]!=null?Math.round(right(tops[1])):null,frameRight:Math.round(p.getBoundingClientRect().right)}})()`);
  if (ev.secondLine.line2 != null) assert.ok(ev.secondLine.frameRight - ev.secondLine.line2 < 30, '第二行应满宽：' + j(ev.secondLine));

  // 多选时隐藏
  // 夹具会话没走切换视图流程（多选控制器未设为可用），这里直接加多选控制器会加的同一个类（card-multi-select.js syncDom）。
  await c.eval(`document.getElementById('msg-overlay').classList.add('multi-select-active')`);
  await sleep(100);
  ev.multiSelectHidden = await c.eval(`getComputedStyle(document.querySelector(${j(S + ' > .reply-copy')})).display === 'none'`);
  assert.ok(ev.multiSelectHidden, '多选时应隐藏');
  await c.eval(`document.getElementById('msg-overlay').classList.remove('multi-select-active')`);

  // 截图：1440×900，浅色、深色两套主题
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(2100); // 等卡片头按钮复原，截图里不留上一步的结果字样
  ev.geometry = {};
  for (const theme of ['claude', 'dark']) {
    await c.eval(`document.documentElement.dataset.theme=${j(theme)}`); await sleep(300);
    const suffix = theme === 'claude' ? '' : '-dark';
    for (const [name, host] of [['short', S], ['multi', M2], ['long', L]]) {
      await reveal(host);
      await hoverTop(host);
      ev.shots.push(await shot(`20261209-copydd-${name}-hover${suffix}.png`));
      await click(host + ' > .reply-copy .reply-copy-caret'); await sleep(200);
      if (name === 'short') {
        // 返工 P1-6：按钮与下拉不盖正文首行、不贴卡片头按钮
        ev.geometry[theme] = await c.eval(`(()=>{
          const host=document.querySelector(${j(S)}), card=host.closest('.turn-card');
          const btn=host.querySelector(':scope > .reply-copy').getBoundingClientRect();
          const pop=host.querySelector('.reply-copy-popover').getBoundingClientRect();
          const range=document.createRange(); range.selectNodeContents(host.querySelector(':scope > p')); const rs=[...range.getClientRects()].filter(r=>r.width); const top=Math.min(...rs.map(r=>r.top)); const first=rs.filter(r=>r.top<top+4); const line={left:Math.min(...first.map(r=>r.left)),right:Math.max(...first.map(r=>r.right)),top:Math.min(...first.map(r=>r.top)),bottom:Math.max(...first.map(r=>r.bottom))};
          const head=[...card.querySelectorAll('.turn-actions .ta-btn, .turn-actions summary')].filter(e=>e.checkVisibility({visibilityProperty:true})).map(e=>e.getBoundingClientRect()).filter(r=>r.width);
          const hit=(a,b)=>a.left<b.right&&b.left<a.right&&a.top<b.bottom&&b.top<a.bottom;
          return { btnOverLine: hit(btn,line), popOverLine: hit(pop,line), btnOverHead: head.some(r=>hit(btn,r)),
            gapToHead: Math.round(Math.min(...head.map(r=>Math.max(btn.left-r.right, r.left-btn.right, btn.top-r.bottom, r.top-btn.bottom)))) };
        })()`);
      }
      ev.shots.push(await shot(`20261209-copydd-${name}-menu${suffix}.png`));
      await click(host + ' > .reply-copy .reply-copy-caret'); await sleep(100);
    }
  }
  for (const g of Object.values(ev.geometry)) {
    assert.deepEqual([g.btnOverLine, g.popOverLine, g.btnOverHead], [false, false, false], j(ev.geometry));
    assert.ok(g.gapToHead >= 6, '按钮与卡片头按钮至少隔 6px：' + j(ev.geometry));
  }
  await c.eval(`document.documentElement.dataset.theme='claude'`); await sleep(200);

  // r3 P1 几何 ③：非公司外壳（社区版，气泡按内容收缩）短回复不折行、组件不占正文排版
  await c.eval(`document.documentElement.removeAttribute('data-hw-shell')`); await sleep(200);
  await c.eval(`window._mountSessionTurnCard('reply-copy-fixture',{id:'plain-short',role:'assistant',kind:'codex',text:'好的，已修完。',ts:Date.now()+80,stopReason:'completed'},{kind:'codex'})`);
  const PS = '.turn-card[data-turn-id="plain-short"] .reply-copy-frame';
  await until(`!!document.querySelector(${j(PS)})`);
  await reveal(PS); await hover(PS);
  ev.nonHwShort = await c.eval(`(()=>{const p=document.querySelector(${j(PS + ' > p')});const r=document.createRange();r.selectNodeContents(p);
    const rs=[...r.getClientRects()].filter(x=>x.width);const lines=new Set(rs.map(x=>Math.round(x.top))).size;
    const rc=document.querySelector(${j(PS + ' > .reply-copy')});return {lines,float:getComputedStyle(rc).float,pos:getComputedStyle(rc).position,opacity:getComputedStyle(rc).opacity}})()`);
  ev.shots.push(await shot('20261209-copydd-nonhw-short-hover.png'));
  assert.deepEqual([ev.nonHwShort.lines, ev.nonHwShort.float, ev.nonHwShort.pos], [1, 'none', 'absolute'], j(ev.nonHwShort));
  await c.eval(`document.documentElement.dataset.hwShell='1'`); await sleep(200);

  // 卡片模式会话（Kimi 卡片，结构化后端）
  await c.eval(`(()=>{
    window.__hubE2E.cardQuestionNavigator.mountFixture({sessionId:'reply-copy-card',count:1,clear:true});
    window.__hubE2E.addFakeSession({id:'reply-copy-card',kind:'kimi',title:'Kimi 卡片',cardRunMode:'card',runtimeBackend:'acp',channelPrimary:'structured',status:'idle'});
    window._mountSessionTurnCard('reply-copy-card',{id:'kimi-answer',role:'assistant',kind:'kimi',text:${j(CARD)},ts:Date.now()+10,stopReason:'completed'},{kind:'kimi'});
  })()`);
  const K = '.turn-card[data-turn-id="kimi-answer"] .reply-copy-frame';
  await until(`!!document.querySelector(${j(K)})`);
  const kmd = await copyFrom(K, 'markdown');
  assert.equal(kmd.text, CARD);
  await sleep(2100);
  await c.eval(`document.querySelector(${j(K)}).scrollIntoView({block:'center'})`); await sleep(150);
  await hover(K);
  ev.shots.push(await shot('20261209-copydd-cardmode-hover.png'));
  await click(K + ' > .reply-copy .reply-copy-caret'); await sleep(200);
  ev.shots.push(await shot('20261209-copydd-cardmode-menu.png'));

  ev.passed = true;
  fs.writeFileSync(path.join(out, '20261209-copydd-evidence.json'), JSON.stringify(ev, null, 2));
  console.log(JSON.stringify(ev, null, 2));
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; })
  .finally(async () => { try { if (c) c.close?.(); if (hub) await gracefulQuit(hub); } catch {} });
