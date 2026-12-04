'use strict';
// 卡片段落级更新（renderer/card-morph.js）的真实 DOM 用例：隔离 Hub 的真实页面（Chromium DOM）里直接调对齐函数，逐条断言
// （媒体块整体比对、失败图片重试、template、负载标与折叠按钮跳过、文字原地改）。不调模型，隐藏窗口。
// 用法：node tests/e2e-card-morph-dom-cdp.js [输出目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const repo = path.resolve(__dirname, '..'), out = path.resolve(process.argv[2] || 'artifacts/card-morph-dom'), tag = 'card-morph';
const { launchIsolatedHub, gracefulQuit, _waitMs } = require(path.join(repo, 'tests/helpers/hub-launcher'));
const { connectFirstPage } = require(path.join(repo, 'tests/helpers/cdp-client'));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

const PAGE_CASES = String.raw`(() => {
  const m = require(['.', 'card-morph'].join('/')); // 页面里按 renderer 目录解析（拼接写法，免得导出检查当成本目录引用）
  const mk = html => { const d = document.createElement('div'); d.innerHTML = html; return d; };
  const run = (oldHtml, newHtml, skip) => {
    const old = mk(oldHtml); document.body.appendChild(old); const next = mk(newHtml);
    const stats = m.morphCardChildren(old, next, skip); return { old, stats };
  };
  const results = [];
  const check = (name, ok, detail) => results.push({ name, ok: !!ok, detail });
  const mm = (code, state) => '<div class="code-block-wrap" data-lang="mermaid"' + (state ? ' data-mermaid-state="' + state + '"' : '') + '><pre><code>' + code + '</code></pre>' + (state === 'shown' ? '<div class="card-mermaid-figure"><img class="card-mermaid-img"></div>' : '') + '</div>';
  // 1 流程图源码相同（旧块已画好）：整块保留同一元素，图还在
  { const r = run('<p>a</p>' + mm('graph TD; A-->B', 'shown'), '<p>a</p>' + mm('graph TD; A-->B'));
    const wrap = r.old.querySelector('.code-block-wrap'); check('mermaid-same-kept', wrap.dataset.mermaidState === 'shown' && !!wrap.querySelector('.card-mermaid-img'), r.stats); r.old.remove(); }
  // 2 流程图源码不同：整块替换，旧块脱离页面（迟到的绘制结果按 isConnected 作废）
  { const old = mk('<p>a</p>' + mm('graph TD; A-->B', 'pending')); document.body.appendChild(old); const oldWrap = old.querySelector('.code-block-wrap');
    m.morphCardChildren(old, mk('<p>a</p>' + mm('graph TD; A-->C')));
    const wrap = old.querySelector('.code-block-wrap');
    check('mermaid-changed-replaced', !oldWrap.isConnected && wrap !== oldWrap && !wrap.dataset.mermaidState && wrap.textContent.includes('A-->C'), null); old.remove(); }
  // 3 图片地址相同：保留（已显示的图片不重载）
  { const img = (src, shown) => '<span class="card-md-image" data-md-image-src="' + src + '"' + (shown ? ' data-md-image-state="shown"' : '') + '>' + (shown ? '<img src="data:image/png;base64,AA==">' : '') + '</span>';
    const r = run('<p>x</p>' + img('a.png', true), '<p>x</p>' + img('a.png', false));
    check('image-same-kept', r.old.querySelector('.card-md-image').dataset.mdImageState === 'shown', r.stats); r.old.remove();
  // 4 图片地址不同：整块替换
    const old = mk('<p>x</p>' + img('a.png', true)); document.body.appendChild(old); const oldHolder = old.querySelector('.card-md-image');
    m.morphCardChildren(old, mk('<p>x</p>' + img('b.png', false)));
    check('image-changed-replaced', !oldHolder.isConnected && old.querySelector('.card-md-image').dataset.mdImageSrc === 'b.png', null); old.remove(); }
  // 5 template 内容不同：替换（isEqualNode 不比 content）
  { const r = run('<template><b>old</b></template>', '<template><b>new</b></template>');
    check('template-content-replaced', r.old.querySelector('template').innerHTML === '<b>new</b>', r.stats); r.old.remove(); }
  // 6 标题栏的模型负载标：留在原位，后面的按钮还是同一个元素（不错位、不整换）
  { const skip = n => n.nodeType === 1 && (n.classList?.contains('streaming-indicator') || n.classList?.contains('turn-model-load'));
    const old = mk('<div class="turn-head"><span class="turn-who">AI</span><span class="turn-model-load">负载 30%</span><button class="act">复制</button></div><div class="turn-body"><p>一</p></div>');
    document.body.appendChild(old); const btn = old.querySelector('.act'), badge = old.querySelector('.turn-model-load');
    m.morphCardChildren(old, mk('<div class="turn-head"><span class="turn-who">AI</span><button class="act">复制</button></div><div class="turn-body"><p>一</p><p>二</p></div>'), skip);
    check('load-badge-skipped', badge.isConnected && old.querySelector('.act') === btn && old.querySelector('.turn-body').textContent === '一二', null); old.remove(); }
  // 7 文字变化只改文字，段落元素不换
  { const old = mk('<p>第一段</p><p>第二段</p>'); document.body.appendChild(old); const p1 = old.children[0], p2 = old.children[1];
    m.morphCardChildren(old, mk('<p>第一段</p><p>第二段更长了</p><p>第三段</p>'));
    check('text-patched-in-place', old.children[0] === p1 && old.children[1] === p2 && p2.textContent === '第二段更长了' && old.children.length === 3, null); old.remove(); }
  // 8 图片块查盘失败（blocked）或加载出错（error）：同一地址也换成新块，让它重新走图片处理（本地文件稍后生成能显示）
  { for (const st of ['blocked', 'error']) {
      const old = mk('<span class="card-md-image" data-md-image-src="out.png" data-md-image-state="' + st + '">out.png<span class="card-md-image-note">图片文件不存在</span></span>');
      document.body.appendChild(old); const oldHolder = old.querySelector('.card-md-image');
      m.morphCardChildren(old, mk('<span class="card-md-image" data-md-image-src="out.png">out.png</span>'));
      const holder = old.querySelector('.card-md-image');
      check('image-' + st + '-retried', !oldHolder.isConnected && holder !== oldHolder && !holder.dataset.mdImageState, null); old.remove(); } }
  // 9 长文折叠：正文上的 body-foldable / folded 保留，同级的折叠按钮是同一个元素（跳过不对齐），后面的节点不错位
  { const skip = n => n.nodeType === 1 && (n.classList?.contains('streaming-indicator') || n.classList?.contains('turn-model-load') || n.classList?.contains('body-fold-toggle'));
    const old = mk('<div class="turn-body body-foldable folded"><p>长文</p></div><button class="body-fold-toggle">展开</button><div class="turn-actions"><button class="act">复制</button></div>');
    document.body.appendChild(old); const toggle = old.querySelector('.body-fold-toggle'), act = old.querySelector('.act'), body = old.querySelector('.turn-body');
    m.morphCardChildren(old, mk('<div class="turn-body"><p>长文</p><p>又一段</p></div><div class="turn-actions"><button class="act">复制</button></div>'), skip);
    check('fold-toggle-kept', old.querySelector('.body-fold-toggle') === toggle && old.querySelector('.act') === act && old.querySelector('.turn-body') === body
      && body.classList.contains('body-foldable') && body.classList.contains('folded') && body.textContent === '长文又一段', null); old.remove(); }
  // 10 流式从 20 行涨到 40 行（复审 r5 P1）：20 行时加了正文折叠且用户点了折叠；跨过长文门槛后正文改成自带「收起全文」的长文块，
  //    对齐 + 挂进页面后处理之后只剩一套折叠（无 .body-fold-toggle、正文不带 body-foldable/folded）；再缩回 2 行时也不留折叠条
  { const fold = turnCardRenderer.postProcessLongTextFold;
    const skip = n => n.nodeType === 1 && (n.classList?.contains('streaming-indicator') || n.classList?.contains('turn-model-load') || n.classList?.contains('body-fold-toggle'));
    const lines = k => Array.from({ length: k }, (_, i) => '<p style="margin:0;height:24px">第' + (i + 1) + '行</p>').join('');
    const card = html => '<div class="turn-head"><span class="turn-who">AI</span></div><div class="turn-body">' + html + '</div><div class="turn-actions"><button class="act">复制</button></div>';
    const old = document.createElement('div'); old.className = 'turn-card'; old.dataset.sessionId = 'dom-case'; old.dataset.turnId = 't10';
    old.innerHTML = card(lines(20)); document.body.appendChild(old); fold(old);
    const had20 = !!old.querySelector('.body-fold-toggle') && old.querySelector('.turn-body').classList.contains('body-foldable');
    old.querySelector('.turn-body').classList.add('folded');
    m.morphCardChildren(old, mk(card('<div class="conversation-long-frame"><details class="conversation-long-message" open><summary>长消息</summary>' + lines(40) + '</details></div>')), skip); fold(old);
    const body = old.querySelector('.turn-body');
    const one = old.querySelectorAll('.body-fold-toggle').length === 0 && !body.classList.contains('body-foldable') && !body.classList.contains('folded')
      && old.querySelectorAll('.conversation-long-message').length === 1;
    old.innerHTML = card(lines(20)); fold(old); old.querySelector('.turn-body').classList.add('folded');
    m.morphCardChildren(old, mk(card(lines(2))), skip); fold(old);
    const shrink = old.querySelectorAll('.body-fold-toggle').length === 0 && !old.querySelector('.turn-body').classList.contains('folded');
    check('long-message-single-fold', had20 && one && shrink, { had20, one, shrink }); old.remove(); }
  return results;
})()`;

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm18-dom-cases-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  let hub, results = null, error = null;
  try {
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), label: 'm18-dom-cases', windowMode: 'hidden', extraEnv: { HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    const c = await connectFirstPage(hub);
    for (const end = Date.now() + 30000; Date.now() < end;) { if (await c.eval(`typeof require==='function'&&typeof ipcRenderer!=='undefined'`).catch(() => false)) break; await _waitMs(200); }
    results = await c.eval(PAGE_CASES);
  } catch (e) { error = e.message; }
  finally {
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  const passed = (results || []).filter(r => r.ok).length;
  console.log(JSON.stringify({ passed, total: (results || []).length, failed: (results || []).filter(r => !r.ok), error }));
  fs.writeFileSync(path.join(out, `${tag}-dom-cases.json`), JSON.stringify({ results, error }, null, 2));
  process.exitCode = error || passed !== (results || []).length ? 1 : 0;
})();
