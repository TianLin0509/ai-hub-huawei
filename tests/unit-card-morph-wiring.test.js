'use strict';
// 段落级原地更新的接线（2026-12-04）：默认走逐节点对齐，window.__hubCardMorph=false 回到整卡换新；
// 离屏阶段只做不依赖排版的加工，图片/流程图、长文折叠在挂进页面之后做。对齐本身的正确性见隔离 Hub 实测
// （对齐出来的卡片与整卡重建的卡片文字、结构一致）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'turn-card-renderer.js'), 'utf8');
const morph = require('../renderer/card-morph');

test('card-morph 导出对齐所需的函数', () => {
  for (const name of ['morphCardChildren', 'morphNode', 'syncAttributes', 'syncRootAttributes']) assert.equal(typeof morph[name], 'function', name);
});

test('原地更新默认逐节点对齐、有退路开关；整卡换新路径保持原样', () => {
  assert.match(src, /const morph = win\.__hubCardMorph !== false;/);
  assert.match(src, /require\('\.\/card-morph'\)\.morphCardChildren\(existing, newCard,/);
  assert.match(src, /else \{\n?\s*existing\.replaceChildren\(\.\.\.Array\.from\(newCard\.childNodes\)\);/);
  assert.match(src, /if \(morphed\) _postProcessMountedTurnCard\(existing, sessionId\);\s*else _postProcessTurnCard\(existing, sessionId, true\);/);
});

test('离屏加工不碰依赖页面的步骤；挂进页面后补图片、折叠', () => {
  const pre = src.slice(src.indexOf('function _preProcessTurnCard'), src.indexOf('function _postProcessMountedTurnCard'));
  const post = src.slice(src.indexOf('function _postProcessMountedTurnCard'), src.indexOf('function patchTurnCardInPlace'));
  assert.doesNotMatch(pre, /cardMedia|postProcessLongTextFold|syncProgressClamp/);
  assert.match(post, /cardMedia\.processCard/);
  assert.match(post, /postProcessLongTextFold/);
});

// 最小假节点：只实现 mediaKey 用到的接口
function el(classes, attrs = {}, code = null) {
  return { nodeType: 1, classList: { contains: c => classes.includes(c) }, getAttribute: n => attrs[n] ?? null,
    querySelector: sel => (sel === 'pre code' && code !== null ? { textContent: code } : null) };
}

test('媒体块身份：流程图按源码（末尾空白不算）、图片按地址与说明，其余元素不是媒体块（复审 P0）', () => {
  const { mediaKey } = morph;
  const mm = code => el(['code-block-wrap'], { 'data-lang': 'mermaid' }, code);
  assert.equal(mediaKey(mm('graph TD; A-->B')), mediaKey(mm('graph TD; A-->B\n\n')));
  assert.notEqual(mediaKey(mm('graph TD; A-->B')), mediaKey(mm('graph TD; A-->C')));
  assert.equal(mediaKey(el(['code-block-wrap'], { 'data-lang': 'js' }, 'x')), null, '普通代码块不是媒体块');
  const img = (src, alt = '') => el(['card-md-image'], { 'data-md-image-src': src, 'data-md-image-alt': alt });
  assert.equal(mediaKey(img('a.png', '图')), mediaKey(img('a.png', '图')));
  assert.notEqual(mediaKey(img('a.png')), mediaKey(img('b.png')));
  assert.equal(mediaKey(el(['turn-body'])), null);
  assert.equal(mediaKey({ nodeType: 3 }), null);
});

test('流程图贴图前核对开画时的源码，变了就不贴、按新源码重新排队（审查 P1）', () => {
  const media = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'card-media.js'), 'utf8');
  assert.match(media, /function applyMermaid\(wrap, result, source = null\)/);
  assert.match(media, /if \(source !== null && mermaidSource\(wrap\) !== source\) \{[\s\S]{0,200}watchMermaid\(wrap\);/);
  assert.equal((media.match(/applyMermaid\(wrap, result, source\)/g) || []).length, 2, '两处开画都带源码');
});

test('离屏加工或对齐出错时用加工前的副本整卡换新并走完整加工（审查 P1）', () => {
  assert.ok(src.includes('const pristineHtml = newCard.innerHTML;'), '兜底副本存 HTML 字符串，不深克隆');
  assert.ok(src.includes('existing.innerHTML = pristineHtml;') && src.includes("console.warn('[card-morph]"), '出错时整卡换新并记日志');
  assert.match(src, /if \(morphed\) _postProcessMountedTurnCard\(existing, sessionId\);\s*else _postProcessTurnCard\(existing, sessionId, true\);/);
});

test('对齐时跳过标题栏的「工作中」转圈和模型负载标；路径链接只在离屏阶段、公式之前加一次（复审 P1）', () => {
  assert.ok(src.includes("node.classList?.contains('streaming-indicator') || node.classList?.contains('turn-model-load')"), '对齐跳过负载标');
  const pre = src.slice(src.indexOf('function _preProcessTurnCard'), src.indexOf('function _postProcessMountedTurnCard'));
  const post = src.slice(src.indexOf('function _postProcessMountedTurnCard'), src.indexOf('function patchTurnCardInPlace'));
  assert.ok(pre.indexOf('wrapPathLinksInElement') >= 0 && pre.indexOf('wrapPathLinksInElement') < pre.indexOf('postProcessCardMath'), '路径链接在公式之前');
  assert.doesNotMatch(post, /wrapPathLinksInElement/, '挂进页面后不再扫路径');
});

test('切走会话时在画/在加载的媒体：结果回来不在页面上就清掉进行中状态，回到页面再处理（复审 r2 P1-1）', () => {
  const media = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'card-media.js'), 'utf8');
  assert.ok(media.includes('function retryWhenReconnected(node, run)'));
  assert.ok(media.includes("if (wrap.dataset.mermaidState === 'pending') {") && media.includes('retryWhenReconnected(wrap, () => { if (!wrap.dataset.mermaidState) watchMermaid(wrap); });'));
  assert.ok(media.includes("if (holder.dataset.mdImageState === 'loading') {") && media.includes('retryWhenReconnected(holder,'));
});

test('离屏阶段遇到待查的共享盘路径：挂进页面后给页面上的正文补登记；补链接时跳过公式（复审 r2 P1-2）', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  assert.ok(renderer.includes('window.__hubRememberNetworkPendingWrap = _rememberNetworkPendingWrap;'));
  assert.ok(renderer.includes("if (typeof opts?.onNetworkPending === 'function') opts.onNetworkPending();"));
  assert.ok(renderer.includes("p.classList?.contains('katex')"));
  assert.ok(src.includes('onNetworkPending: () => { card.__hubNetworkPending = true; }'));
  assert.ok(src.includes('if (newCard.__hubNetworkPending) {') && src.includes('win.__hubRememberNetworkPendingWrap(body, { sessionId, skipCodeBlocks: true })'));
});

test('跨过长文门槛或正文变短时清掉旧的正文折叠；被换掉的旧节点不再轮询（复审 r5）', () => {
  const fold = src.slice(src.indexOf('function postProcessLongTextFold'), src.indexOf('// 全局 click handler'));
  assert.ok(fold.includes("body.classList.remove('body-foldable', 'folded');"));
  assert.ok(fold.includes("if (body.querySelector('.conversation-long-message')) { clearBodyFold(); return; }"));
  assert.ok(fold.includes('if (body.scrollHeight <= _BODY_FOLD_THRESHOLD_PX) clearBodyFold();'));
  const media = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'card-media.js'), 'utf8');
  assert.ok(media.includes('else if (!node.parentNode) { clearInterval(timer);'));
});
