'use strict';
// 2026-12-07 弹窗统一瘦身（公司版卡片与流程）：
// - 会话互发、hub 回报在对话卡片里折成「来自 X：第一句」，写给 AI 的回复说明不进正文；
// - 换模型卡有 ×、ESC 能关；没有候选模型时不出大卡，改成一行可 × 的提示并把取消回给主进程；
// - 卡片里的折叠不用原生黑三角；思考过程标题不再塞原文预览；
// - 首启准备页查完就停表、给「N 项完成、M 项需要处理」结论，每项可跳过，路径收进 ⓘ。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const PEER = '【来自会话 资料整理（a1b2c3d4）】这条消息由另一个 Hub 会话经 hub 命令发来，不是用户本人。回复对方用 hub session send --to a1b2c3d4 --message "…"（找不到 hub 命令时用 "$CLAUDE_HUB_CLI"）。\n\n周报初稿好了，请看第三节。\n第二行';

test('peer messages and hub reports fold to "from X: first sentence" without the AI reply instructions', () => {
  const { peerCardFold } = require('../renderer/queued-prompt-summary');
  const peer = peerCardFold(PEER);
  assert.deepEqual({ kind: peer.kind, from: peer.from, summary: peer.summary }, { kind: 'peer', from: '资料整理', summary: '周报初稿好了，请看第三节。' });
  assert.doesNotMatch(peer.body, /hub session send|不是用户本人/);
  const reply = peerCardFold('【hub 回报】你盯着的会话「资料整理」（a1b2c3d4）回复了（前 800 字，全文用 hub session read --id a1b2c3d4）：\n\n已改完第三节。\n细节');
  assert.deepEqual({ kind: reply.kind, from: reply.from, summary: reply.summary }, { kind: 'hub', from: '资料整理', summary: '已改完第三节。' });
  const failed = peerCardFold('【hub 回报】你发给「资料整理」（a1b2c3d4）的消息没有送达：对方会话已关闭。需要的话重新 hub session send。');
  assert.equal(failed.from, 'Hub');
  assert.equal(failed.summary, '你发给「资料整理」的消息没有送达：对方会话已关闭。');
  // 用户自己打的话（哪怕开头像）照原样显示。
  assert.equal(peerCardFold('【来自会话 甲（ab12cd34）】帮我看看'), null);
  assert.equal(peerCardFold('普通的一句话'), null);
});

test('the turn card renders peer messages folded, with the raw text in a second-level fold', () => {
  const src = read('renderer/turn-card-renderer.js');
  assert.match(src, /peerCardFold\(turn\.text\)/);
  assert.match(src, /来自 \$\{peerFold\.from\}：/);
  assert.match(src, /<details class="peer-notice-raw" data-copy-exclude><summary>原文<\/summary>/);
  // 思考过程标题：人话 + 灰字字数，不再有「前 200 字符」原文预览。
  assert.doesNotMatch(src, /turn-thinking-preview/);
  assert.match(src, /思考过程<span class="turn-thinking-count">/);
  const groups = read('renderer/notice-groups.js');
  assert.match(groups, /peer: '会话消息', hub: 'Hub 回报'/);
});

test('card disclosures use the thin arrow instead of the native triangle', () => {
  const css = read('renderer/styles/card-disclosure.css');
  for (const sel of ['.turn-thinking-summary', '.tc-raw > summary', '.teh-raw > summary', '.peer-notice-raw > summary', '.chat-process > summary', '.assistant-turn-context > summary', '.conversation-header-activity > summary']) {
    assert.ok(css.includes(sel + '::-webkit-details-marker'), sel + ' 隐藏原生三角');
    assert.ok(css.includes(sel + '::before'), sel + ' 画细箭头');
  }
  assert.match(css, /list-style: none/);
  assert.match(css, /width: 4px; height: 4px/);
  assert.match(read('renderer/index.html'), /<link rel="stylesheet" href="styles\/card-disclosure\.css">/);
});

function fakeDocument() {
  const byId = new Map();
  const make = tag => ({ tagName: tag, style: {}, dataset: {}, children: [], listeners: {}, value: '', textContent: '', disabled: false,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    setAttribute() {}, addEventListener(type, fn) { this.listeners[type] = fn; },
    appendChild(child) { child.parent = this; this.children.push(child); if (child.id) byId.set(child.id, child); return child; },
    append(...children) { children.forEach(child => this.appendChild(child)); },
    remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); },
    querySelectorAll() { return []; },
  });
  return { body: make('body'), createElement: make, getElementById: id => byId.get(id) || null, querySelectorAll: () => [], addEventListener() {} };
}

test('the model card closes with × and ESC, same as "keep paused"', () => {
  const notices = require('../renderer/sticky-notice');
  for (const how of ['close', 'esc']) {
    const document = fakeDocument();
    let cancelled = 0;
    const notice = notices.showUnavailableModelNotice(document, { sessionId: 's-' + how, originalModel: 'OLD-1', suggestedModel: 'NEW-1', availableModels: ['NEW-1'], message: '原模型 OLD-1 不可用' },
      () => ({ ok: true }), () => { cancelled += 1; });
    const stack = document.body.children[0];
    assert.equal(stack.children.length, 1);
    assert.equal(notice.modelParts.close.textContent, '×');
    if (how === 'close') notice.modelParts.close.listeners.click();
    else notice.listeners.keydown({ key: 'Escape', stopPropagation() {} });
    assert.equal(stack.children.length, 0, how + ' 关掉卡片');
    assert.equal(cancelled, 1, how + ' 等同取消');
  }
});

test('with no replacement model there is no big card: a one-line notice with reason, next step and cancel sent back', async () => {
  const notices = require('../renderer/sticky-notice');
  const document = fakeDocument();
  let cancelled = 0;
  const notice = notices.showUnavailableModelNotice(document, { requestId: 'r-none', creation: true, originalModel: 'OLD-1', reason: '账号没有这个模型的权限', availableModels: [], suggestedModel: '', message: '原模型 OLD-1 不可用' },
    () => assert.fail('nothing to select'), () => { cancelled += 1; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelled, 1, '新建会话的确认直接按取消回给主进程');
  assert.match(notice.dataset.text, /暂无可用替代模型/);
  assert.match(notice.dataset.text, /原因：账号没有这个模型的权限/);
  assert.match(notice.dataset.text, /下一步：到「Token」页确认登录/);
  assert.equal(notice.className, 'hub-sticky-notice');
  assert.deepEqual(notice.modelParts, {});
  const flat = node => [node.textContent, ...(node.children || []).map(flat)];
  const texts = flat(notice).flat(Infinity);
  assert.ok(texts.includes('×'), '能 × 关');
  assert.ok(texts.includes('去 Token 页'), '下一步按钮');
  assert.ok(!texts.includes('知道了'), '不再只有一个「知道了」');
});

test('first-run page: stops the clock when done, every item can be skipped, paths go into ⓘ, ESC enters the Hub', () => {
  const src = read('renderer/first-run-prep.js');
  assert.match(src, /finished = true; clearInterval\(ticker\); ticker = null; paintSummary\(\);/);
  // 第 2 轮复审：只有 ok 才算「完成」，跳过的单独写。
  // 第 3 轮复核：每种组合写成整句（need = 需要处理 + 等前面的）。
  assert.match(src, /查完了：\$\{c\.ok\} 项完成、\$\{need\} 项需要处理/);
  assert.match(src, /el\('button', 'fr-skip', '跳过'\)/);
  assert.match(src, /settleStalled\(\)/);
  assert.match(src, /event\.key !== 'Escape'/);
  const line = src.split('\n').find(l => l.includes('const PATH_RE = '));
  const PATH_RE = eval(line.replace(/^\s*const PATH_RE = /, '').replace(/;\s*$/, ''));
  assert.deepEqual('v24.14.0 · C:\\Program Files\\nodejs\\node.exe'.match(PATH_RE), ['C:\\Program Files\\nodejs\\node.exe']);
  assert.deepEqual('已查 D:\\tools\\codeagent\\codeagent.exe 和 PATH，点'.match(PATH_RE), ['D:\\tools\\codeagent\\codeagent.exe']);
});
