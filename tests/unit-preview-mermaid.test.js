'use strict';
// Issue #40：文件预览里的 Markdown 文档，```mermaid 代码块画成图（复用会话卡片的离线 mermaid 与沙箱框架）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { wrapMarkdownMermaid, createCardMedia } = require('../renderer/card-media.js');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

// 极简假 DOM：只够 wrapMarkdownMermaid / processMarkdown 用（父子关系、className、closest、insertBefore）。
function el(tag, className = '') {
  const node = { tagName: tag.toUpperCase(), className, dataset: {}, style: {}, children: [], parentNode: null, isConnected: true, textContent: '',
    attrs: {},
    classList: { add(c) { node.className = (node.className + ' ' + c).trim(); }, contains(c) { return node.className.split(/\s+/).includes(c); },
      remove(...cs) { node.className = node.className.split(/\s+/).filter(c => !cs.includes(c)).join(' '); } },
    removeAttribute(k) { delete node.attrs[k]; if (k === 'data-action') delete node.dataset.action; },
    get parentElement() { return node.parentNode; },
    appendChild(child) { if (child.parentNode) child.parentNode.removeChild(child); child.parentNode = node; node.children.push(child); return child; },
    append(...kids) { for (const k of kids) node.appendChild(k); },
    removeChild(child) { node.children = node.children.filter(c => c !== child); child.parentNode = null; return child; },
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      const i = node.children.indexOf(ref); child.parentNode = node;
      if (i < 0) node.children.push(child); else node.children.splice(i, 0, child);
      return child;
    },
    remove() { if (node.parentNode) node.parentNode.removeChild(node); },
    addEventListener() {}, setAttribute() {},
    closest(sel) {
      const cls = sel.replace(/^\./, '');
      for (let n = node; n; n = n.parentNode) if (n.className && n.className.split(/\s+/).includes(cls)) return n;
      return null;
    },
    all() { const out = []; for (const c of node.children) { out.push(c, ...c.all()); } return out; },
    querySelectorAll(sel) {
      const nodes = node.all();
      if (sel === 'pre > code') return nodes.filter(n => n.tagName === 'CODE' && n.parentNode?.tagName === 'PRE');
      if (sel === '[data-action]') return nodes.filter(n => n.dataset.action !== undefined);
      if (sel === '.md-mermaid-wrap[data-mermaid-state="shown"]') return nodes.filter(n => n.classList.contains('md-mermaid-wrap') && n.dataset.mermaidState === 'shown');
      if (/data-lang="mermaid"/.test(sel)) return nodes.filter(n => n.dataset.lang === 'mermaid' && n.classList.contains('code-block-wrap') && !n.dataset.mermaidState);
      return [];
    },
    querySelector(sel) {
      if (sel === 'pre code') return node.all().find(n => n.tagName === 'CODE' && n.parentNode?.tagName === 'PRE') || null;
      if (sel === 'pre') return node.all().find(n => n.tagName === 'PRE') || null;
      const cls = sel.replace(/^\./, '');
      return node.all().find(n => n.className.split(/\s+/).includes(cls)) || null;
    },
  };
  return node;
}
const fakeDoc = { createElement: tag => el(tag) };
function codeBlock(lang, text) {
  const pre = el('pre'), code = el('code', lang ? 'language-' + lang : ''); code.textContent = text; pre.appendChild(code); return pre;
}

test('预览 Markdown：只把 language-mermaid 代码块包成与会话卡片同构的 mermaid 块，其余代码块不动，重复处理不重复包', () => {
  const body = el('div', 'preview-markdown');
  const p = el('p'); const mer = codeBlock('mermaid', 'flowchart TD\n  A-->B'); const js = codeBlock('js', 'let a = 1'); const plain = codeBlock('', 'x');
  body.append(p, mer, js, plain);
  assert.equal(wrapMarkdownMermaid(body, fakeDoc), 1);
  const wrap = body.children[1];
  assert.ok(wrap.classList.contains('code-block-wrap'), '包上 code-block-wrap，复用卡片的点击与「复制源码」');
  assert.equal(wrap.dataset.lang, 'mermaid');
  assert.equal(wrap.children[0], mer, '原代码块原样放进包装里（画不出来时按源码显示）');
  assert.equal(body.children[2], js); assert.equal(body.children[3], plain);
  assert.equal(wrapMarkdownMermaid(body, fakeDoc), 0, '已包过的不再包');
  assert.equal(body.querySelectorAll('pre > code').length, 3);
});

test('预览 Markdown：没有 mermaid 代码块时不建画图框架、不读 3.5 MB 的 mermaid（不拖慢普通文档）', () => {
  let observed = 0;
  class FakeIO { observe() { observed++; } unobserve() {} }
  const doc = { createElement() { throw new Error('不该建任何元素'); } };
  const media = createCardMedia({ document: doc, window: { IntersectionObserver: FakeIO } });
  const body = el('div', 'preview-markdown'); body.append(el('p'), codeBlock('python', 'print(1)'));
  assert.equal(media.processMarkdown(body), 0);
  assert.equal(observed, 0);
  assert.deepEqual(media._mermaidStats(), { drawing: false, queued: 0, watching: 0 });
});

test('预览 Markdown：mermaid 块进入可视区才画；画不出来回退为源码并加一行小提示，不抛错', async () => {
  let callback = null; const observed = [];
  class FakeIO { constructor(cb) { callback = cb; } observe(n) { observed.push(n); } unobserve() {} }
  const media = createCardMedia({ document: fakeDoc, window: { IntersectionObserver: FakeIO } });
  const body = el('div', 'preview-markdown');
  // 引用图片的源码在第一道安全检查就失败，不去建框架，正好走回退路径。
  body.append(codeBlock('mermaid', 'flowchart TD\n  A@{ img: "x.png" }'));
  assert.equal(media.processMarkdown(body), 1);
  const wrap = body.children[0];
  assert.deepEqual(observed, [wrap], '交给可视区观察，不立刻画');
  assert.equal(wrap.dataset.mermaidState, undefined);
  callback([{ target: wrap, isIntersecting: true }]);
  await new Promise(r => setTimeout(r, 750));
  await new Promise(r => setImmediate(r));
  assert.equal(wrap.dataset.mermaidState, 'failed');
  const note = wrap.querySelector('.card-mermaid-note');
  assert.ok(note, '有一行小提示');
  assert.match(note.textContent, /按源码显示/);
  assert.equal(wrap.querySelector('pre').style.display, undefined, '源码代码块仍然可见');
});

test('预览面板接入：Markdown 挂上后交给 card-media 处理 mermaid，并接管图上按钮的点击；主窗口传入会话卡片同一个实例', () => {
  const preview = read('renderer/preview-panel-controller.js');
  assert.match(preview, /cardMedia = null,/);
  const body = preview.slice(preview.indexOf('if (MARKDOWN_EXTENSIONS.has(ext))'), preview.indexOf('if (IMAGE_EXTENSIONS.has(ext))'));
  assert.ok(body.indexOf('previewBodyEl.appendChild(markdown)') < body.indexOf('cardMedia.processMarkdown(markdown)'), '先挂到页面再处理（可视区判断要求已挂上）');
  assert.match(body, /markdown\.addEventListener\('click', event => \{ cardMedia\.onClick\(event\); \}\)/);
  assert.match(body, /catch \(error\) \{ console\.warn\('\[preview-mermaid\]'/, '出错只记日志，不打断预览');
  assert.match(read('renderer/renderer.js'), /cardMedia: turnCardRenderer\._cardMedia,/, '复用同一个画图框架与缓存，不重复加载 mermaid');
});

test('配色按图块所在位置取：会话卡片恒为 default（外观不变）；预览图在深色处画 dark，局部浅色面板里仍画 default', () => {
  const scheme = new Map();
  const win = { getComputedStyle: n => ({ colorScheme: scheme.get(n) || 'dark' }) }; // 根主题深色：没单独设的一律算 dark
  const media = createCardMedia({ document: fakeDoc, window: win });
  const card = el('div', 'code-block-wrap'); card.dataset.lang = 'mermaid';
  assert.equal(media._mermaidTheme(card), 'default', '会话卡片不跟主题，保持原来的白底 default 配色');
  const darkWrap = el('div', 'code-block-wrap md-mermaid-wrap');
  assert.equal(media._mermaidTheme(darkWrap), 'dark');
  const lightWrap = el('div', 'code-block-wrap md-mermaid-wrap'); scheme.set(lightWrap, 'light');
  assert.equal(media._mermaidTheme(lightWrap), 'default', '局部浅色（如助理面板 color-scheme:light）画浅色图');
  scheme.set(lightWrap, 'light dark');
  assert.equal(media._mermaidTheme(lightWrap), 'default');
  const frame = read('renderer/card-mermaid-frame.html');
  assert.match(frame, /var theme = data\.theme === 'dark' \? 'dark' : 'default';/);
  const media2 = read('renderer/card-media.js');
  assert.match(media2, /securityLevel: 'strict'/);
  assert.match(media2, /secure: \['secure', 'securityLevel'[^\]]*'theme'/, '图表源码里的 %%{init}%% 改不了主题与安全级别');
  assert.match(media2, /renderMermaid\(source, mermaidTheme\(wrap\)\)/, '画图按图块取配色');
  assert.match(media2, /mermaidCache\.get\(cacheKey\(mermaidSource\(wrap\), mermaidTheme\(wrap\)\)\)/, '缓存按配色区分');
  const css = read('renderer/styles/card-media.css');
  assert.match(css, /\.card-mermaid-figure\.card-mermaid-dark \.card-mermaid-thumb \{ background: var\(--surface-canvas/);
  assert.match(css, /\.preview-markdown \.card-mermaid-figure \{[^}]*overflow-x: auto/, '预览里图太宽可横向滚动');
});

test('切换 Hub 主题后，预览里已画好的图按新配色重画；配色没变的不动', () => {
  let scheme = 'light', moCallback = null; const observed = [];
  class FakeIO { observe(n) { observed.push(n); } unobserve() {} }
  class FakeMO { constructor(cb) { moCallback = cb; } observe() {} }
  const docRoot = el('html');
  const doc = { createElement: tag => el(tag), documentElement: docRoot, body: null };
  const media = createCardMedia({ document: doc, window: { IntersectionObserver: FakeIO, MutationObserver: FakeMO, getComputedStyle: () => ({ colorScheme: scheme }) } });
  const body = el('div', 'preview-markdown'); docRoot.appendChild(body);
  body.append(codeBlock('mermaid', 'flowchart TD\n  A-->B'));
  assert.equal(media.processMarkdown(body), 1);
  assert.equal(typeof moCallback, 'function', '有 mermaid 图时才开始盯主题变化');
  const wrap = body.children[0];
  // 模拟已按浅色画好
  wrap.dataset.mermaidState = 'shown'; wrap.dataset.mermaidTheme = 'default'; wrap.classList.add('card-mermaid-rendered');
  wrap.insertBefore(el('div', 'card-mermaid-figure'), wrap.children[0]);
  wrap.querySelector('pre').style.display = 'none';
  observed.length = 0;
  moCallback([]); // 主题属性变了但配色没变
  assert.equal(wrap.dataset.mermaidState, 'shown'); assert.equal(observed.length, 0);
  scheme = 'dark'; moCallback([]);
  assert.equal(wrap.dataset.mermaidState, undefined, '清掉旧图状态，重新排队画');
  assert.equal(wrap.querySelector('.card-mermaid-figure'), null, '旧图拿掉');
  assert.equal(wrap.querySelector('pre').style.display, '', '重画前先露出源码，不留空白');
  assert.deepEqual(observed, [wrap], '交回可视区懒渲染');
});

test('预览文件里手写的 data-action 被剥掉，触发不了拉网络图片等卡片动作', () => {
  const media = createCardMedia({ document: fakeDoc, window: {} });
  const body = el('div', 'preview-markdown');
  const fake = el('button'); fake.dataset.action = 'card-media-load-remote'; fake.attrs['data-action'] = 'card-media-load-remote';
  body.append(fake);
  media.processMarkdown(body);
  assert.equal(fake.dataset.action, undefined);
  const preview = read('renderer/preview-panel-controller.js');
  assert.match(preview, /const PREVIEW_SANITIZE = \{ FORBID_ATTR: \['data-action'\] \};/);
  assert.equal((preview.match(/DOMPurify\.sanitize\(marked\.(?:parser\(tokens\)|parse\(result\.content\)), PREVIEW_SANITIZE\)/g) || []).length, 2, '预览 Markdown 两条渲染路径都剥');
});

test('画图框架有尺寸后才报告就绪，已经排版则不等待，后续缩放不重复通知', () => {
  const script = read('renderer/card-mermaid-frame.html').match(/<script>([\s\S]*?)<\/script>/)[1];
  for (const sized of [false, true]) {
    const events = new EventTarget();
    const posted = [];
    const window = Object.assign(events, {
      innerWidth: sized ? 1600 : 0, innerHeight: sized ? 1200 : 0,
      parent: { postMessage: msg => posted.push(msg.type) },
    });
    require('node:vm').runInNewContext(script, { window });
    assert.deepEqual(posted, sized ? ['ready'] : []);
    for (const [w, h] of [[1600, 0], [0, 1200], [1600, 1200], [1366, 768]]) {
      window.innerWidth = w;
      window.innerHeight = h;
      events.dispatchEvent(new Event('resize'));
      assert.deepEqual(posted, sized || (w && h) ? ['ready'] : []);
    }
  }
});

test('首次绘图框架未就绪超时后，再打开相同有效源码会重建框架', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const doc = { body: el('body'), createElement(tag) {
    const node = el(tag);
    if (tag === 'iframe') node.getBoundingClientRect = () => ({ width: 0, height: 0 });
    return node;
  } };
  const media = createCardMedia({ document: doc, window: new EventTarget() });
  const advance = async ms => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); };
  for (let i = 0; i < 2; i++) {
    const body = el('div', 'preview-markdown');
    body.append(codeBlock('mermaid', 'flowchart TD\n  A[开始] --> B{判断}\n  B -->|是| C[处理]\n  B -->|否| D[结束]'));
    media.processMarkdown(body);
    await advance(610);
    assert.equal(doc.body.children.length, 1, '上次超时不应作为本张图的结果');
    await advance(20010);
    assert.equal(doc.body.children.length, 0);
    assert.match(body.querySelector('.card-mermaid-note').textContent, /按源码显示.*超时/);
  }
});
