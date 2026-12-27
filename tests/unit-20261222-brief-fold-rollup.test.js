'use strict';
// 长回答精要折叠、同一轮多次回答归并、系统提醒不算提问：接进卡片后的行为。真实界面的整套流程见 e2e-20261222-brief-fold-rollup-cdp.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const { marked } = require('marked');
const view = require('../renderer/conversation-message-view');
const { patrolResumeText } = require('../core/auto-resume/decide');
const { noticeText } = require('../core/orchestration/prompt');
const escapeHtml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const P = '华东本周新增的问题主要来自两个新接入的模块，老模块与上周持平，缺陷密度没有变差。'.repeat(5);
const BRIEF = '**只有华东超过阈值。**', DETAIL = `## 计算口径\n\n${P}\n\n|区域|值|\n|-|-|\n|华东|0.62|`;
const MARKED = `${BRIEF}\n\n<!-- hub:detail -->\n\n${DETAIL}`, PLAIN = [P, P, P, P, P, P].join('\n\n');
const body = (text, briefFold) => view.renderMessageBody(text, { copyMenu: true, copySlot: 's|t', briefFold, escapeHtml, renderMarkdown: t => marked.parse(t) });
const done = { live: false, watched: false, incomplete: false, alwaysOpen: false };

test('写了分界：精要在外、详情收在一个折叠里，不再套长消息框', () => {
  const html = body(MARKED + '\n\n' + PLAIN, done);
  assert.equal((html.match(/<details class="conversation-long-message brief-detail"/g) || []).length, 1);
  assert.doesNotMatch(html, /conversation-long-frame|conversation-long-preview|<details[^>]*brief-detail"[^>]* open/);
  assert.ok(html.indexOf('只有华东超过阈值') < html.indexOf('brief-detail') && html.indexOf('计算口径') > html.indexOf('brief-detail'));
  assert.match(html, /展开详情 · [\d,]+ 字，含 1 张表/);
  assert.match(html, /以后都展开/);
});
test('没写分界：写完的长回答自动折；还在输出、看着写完、中断或失败的不折', () => {
  assert.match(body(PLAIN, done), /brief-detail/);
  for (const state of [{ live: true }, { watched: true }, { incomplete: true }]) assert.doesNotMatch(body(PLAIN, { ...done, ...state }), /brief-detail/, JSON.stringify(state));
  assert.match(body(MARKED, { ...done, live: true }), /正在写详情 · 已 [\d,]+ 字/);
  assert.doesNotMatch(body(MARKED, { ...done, incomplete: true }), /brief-detail/);
  assert.match(body(MARKED, { ...done, alwaysOpen: true }), /brief-detail" open[^>]*>[\s\S]*恢复折叠/);
});
test('没传折叠状态的地方（群聊、助理页、用户消息）和原来一样', () => {
  assert.doesNotMatch(body(PLAIN, null), /brief-detail/);
  assert.doesNotMatch(view.renderMessageBody(MARKED, { isUser: true, briefFold: done, escapeHtml, renderMarkdown: t => t }), /brief-detail/);
});
test('复制、导出、最近几轮复制都是全文，不带分界标记；代码里的示例保留', () => {
  const { cardMarkdownSource, sourceFor } = require('../renderer/reply-copy-menu');
  const { stripDetailMarkers } = require('../core/brief-detail-split');
  if (cardMarkdownSource) assert.equal(cardMarkdownSource({ role: 'assistant', text: MARKED }), `${BRIEF}\n\n${DETAIL}`);
  if (sourceFor) { body(MARKED, done); assert.equal(sourceFor('s:s|t'), `${BRIEF}\n\n${DETAIL}`); }
  const { formatRecentConversation } = require('../renderer/recent-turn-copy');
  const copied = formatRecentConversation([{ role: 'user', text: '问' }, { role: 'assistant', text: MARKED }], 1).text;
  assert.match(copied, /计算口径/); assert.doesNotMatch(copied, /hub:detail/);
  const sample = '写法：\n\n```\n<!-- hub:detail -->\n```';
  assert.equal(stripDetailMarkers(sample), sample);
  // 去掉标记只动标记那一处：代码里的连续空行、CRLF 都原样保留；用户自己发的标记也不删。
  const code = '结论。\r\n\r\n<!-- hub:detail -->\r\n\r\n```py\r\na = 1\r\n\r\n\r\nb = 2\r\n```';
  assert.equal(stripDetailMarkers(code), '结论。\r\n\r\n```py\r\na = 1\r\n\r\n\r\nb = 2\r\n```');
  assert.match(formatRecentConversation([{ role: 'user', text: '<!-- hub:detail -->\n这行是什么？' }, { role: 'assistant', text: '分界。' }], 1).text, /hub:detail/);
  const { formatSessionMarkdown } = require('../renderer/session-export');
  const md = formatSessionMarkdown({ title: 't', turns: [{ role: 'user', text: '问' }, { role: 'assistant', text: MARKED }] }).text;
  assert.match(md, /计算口径/); assert.doesNotMatch(md, /hub:detail/);
});
test('Hub 自动续跑不切断一轮：复制最近一轮带原问题和前后几次回答，导出只数真正的提问', () => {
  const turns = [{ role: 'user', text: '汇总三个项目' }, { role: 'assistant', text: '项目 A 完成。' }, { role: 'user', text: patrolResumeText('后台任务已完成') }, { role: 'assistant', text: '全部完成。' }];
  const recent = require('../renderer/recent-turn-copy').formatRecentConversation(turns, 1);
  assert.equal(recent.availableRounds, 1);
  for (const re of [/汇总三个项目/, /项目 A 完成/, /全部完成/]) assert.match(recent.text, re);
  const out = require('../renderer/session-export').formatSessionMarkdown({ title: 't', turns });
  assert.equal(out.rounds, 1); assert.match(out.text, /## Hub\n/);
});
test('Codex 中断的半截回答经过显示转换后仍认作没写完，整条露出', () => {
  const { displayChatTurns } = require('../renderer/simple-chat-display');
  const { createTurnCardRenderer } = require('../renderer/turn-card-renderer');
  const node = { addEventListener() {}, removeEventListener() {} };
  const renderer = createTurnCardRenderer({ document: { ...node, createElement: () => ({ ...node }) }, window: {}, root: node, container: node, bridgeIpc: null,
    getSessionContext: () => ({ kind: 'codex', status: 'idle' }), getActiveSessionId: () => 's', formatAbsoluteTime: () => '10:12', escapeHtml,
    normalizeMarkdownPathBreaks: t => t, marked: { parse: t => marked.parse(t) }, DOMPurify: { sanitize: t => t } });
  const turn = extra => ({ id: 'c1', role: 'assistant', source: 'codex-rollout', kind: 'codex', text: PLAIN, ts: 1, ...extra });
  const html = extra => displayChatTurns([turn(extra)]).map(t => renderer.renderTurnCard(t, { sessionId: 's' })).join('');
  assert.match(html({ stopReason: 'completed' }), /brief-detail/);
  assert.doesNotMatch(html({ stopReason: 'partial_commentary', deliveryContext: { nativeOutcome: 'interrupted' } }), /brief-detail/);
  renderer.dispose?.();
});
test('全局搜索跳转：摘要带 Markdown 记号、省略号、跨段时也找得到命中那一段', () => {
  const { findHitSpot } = require('../renderer/search-hit-spot');
  const nodes = ['验证结论', '三项全部通过，读取延迟降到 5 毫秒。', '华东本周新增 31 条问题，其中 22 条来自新接入的模块。', '下周三复查。'].map(textContent => ({ textContent }));
  assert.equal(findHitSpot(nodes, '…延迟降到 **5 毫秒**。\n\n- 华东本周新增 **31 条问题**，其中 22 条来自新接入的模块。\n\n下周…'), nodes[2]);
  assert.equal(findHitSpot(nodes, '## 验证结论'), nodes[0]);
  assert.equal(findHitSpot(nodes, '完全无关的一句话在这里'), null);
  // 摘要跨标题、表格、正文时，短标题、短单元格要赢过旁边的长段；同一个词多处出现时按摘要认。
  const table = '## 各区域对比\n\n|区域|W49|\n|-|-|\n|西南|0.45|\n\n华东本周新增 31 条问题，其中 22 条来自本周新接入的两个模块，老模块质量没有变差。\n\n## 计算口径\n\n缺陷密度等于新增问题数除以变更千行数，计算口径和上周一致。';
  const blocks = ['各区域对比', '区域', 'W49', '西南', '0.45', '华东本周新增 31 条问题，其中 22 条来自本周新接入的两个模块，老模块质量没有变差。', '计算口径', '缺陷密度等于新增问题数除以变更千行数，计算口径和上周一致。'].map(textContent => ({ textContent }));
  assert.equal(findHitSpot(blocks, table, '西南'), blocks[3]);
  assert.ok([blocks[6], blocks[7]].includes(findHitSpot(blocks, table, '计算口径')));
  assert.equal(findHitSpot(blocks, table, '老模块 质量'), blocks[5]);
  const langs = ['用 C 写的旧模块', '用 C# 写的新模块'].map(textContent => ({ textContent }));
  assert.equal(findHitSpot(langs, '', 'C#'), langs[1]);
  const git = ['read git status output', 'gitstatus 是函数名'].map(textContent => ({ textContent }));
  assert.equal(findHitSpot(git, '', 'git status'), git[0]);
});
test('全局搜索两个入口（搜索面板、顶栏统一搜索）都把搜索词带进会话定位', () => {
  const { sessionHits } = require('../core/unisearch');
  const [item] = sessionHits({ results: [{ key: 'k', title: '各区域数据', hubSessionId: 'h', bestMatch: { eventId: 'e', text: '|西南|0.45|' } }] }, ['西南', '周对比']);
  assert.equal(item.action.payload.query, '西南 周对比');
  const read = f => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'renderer', f), 'utf8');
  assert.match(read('global-session-search.js'), /openHit\(hit, \{[^}]*query: queryInput\.value/);
  assert.match(read('renderer.js'), /openGlobalSearchHit\(payload, \{ focus: true, query: payload\.query \}\)/);
  assert.match(read('renderer.js'), /focusOrdinarySearchHit\(hit, opts\.preview, target\.id, navSeq, opts\.query\)/);
});
test('详情里的日志行不当成链接定义搬到精要里', () => {
  const html = body(`结论。\n\n<!-- hub:detail -->\n\n${P}\n\n[错误]: build failed after timeout`, done);
  assert.equal(html.split('build failed after timeout').length - 1, 1);
});
test('两半之间的引用式链接照常能点；切点不落在行内公式和加粗中间', () => {
  const html = body(`结论见[报告][1]。\n\n<!-- hub:detail -->\n\n${P}\n\n[1]: https://example.com/r`, done);
  assert.match(html, /<a href="https:\/\/example\.com\/r">报告<\/a>/);
  const { splitBriefAndDetail } = require('../core/brief-detail-split');
  const filler = '缓存命中率在三个月里从六成升到九成，读取延迟随之下降，没有出现回退。';
  for (const [open, close] of [['**', '**'], ['$', '$'], ['\\(', '\\)']]) {
    const r = splitBriefAndDetail(filler.repeat(4) + `${open}第一段。第二段；第三段！ 第四段。${'中间内容。'.repeat(30)}${close}` + filler.repeat(20));
    if (r.folded) { const n = s => r.brief.split(s).length - 1; assert.ok(open === close ? n(open) % 2 === 0 : n(open) === n(close), open); }
  }
});
test('Hub 自动发的提醒认作系统提醒：折成一行、不算提问；用户原话照旧', () => {
  const { isTeamMessage, teamNoticeSummary } = require('../renderer/team-notice-identity');
  for (const text of [patrolResumeText('后台任务已完成'), noticeText([{ state: 'done', text: '项目 C 已完成' }])]) {
    assert.equal(isTeamMessage(text), true); assert.equal(teamNoticeSummary(text).kind, 'system');
  }
  for (const text of ['【Hub 通知】是什么意思？', '【Hub 通知】\n- 为什么一直收到重复提醒？']) assert.equal(isTeamMessage(text), false, text);
});
test('长列表、「回归」「选型」这类字眼不再被当成等用户决定；真的要他选仍整条不折', () => {
  const { splitBriefAndDetail } = require('../core/brief-detail-split');
  const steps = '1. 回归测试跑完 320 条，全部通过。\n2. 选型对比了三种缓存，读取都在 5 毫秒内。\n3. 返回值和旧接口一致。';
  assert.equal(splitBriefAndDetail([P, P, P, steps, P, P].join('\n\n')).folded, true);
  for (const ask of ['1. 推荐：先上缓存，两天。\n2. 先改表结构，一周。', '缺一天数据，是按 4 天折算，还是等补齐再出？', '回 1 或 2 就行。', '**🔔 待处理**\n\n- A 立即上线（推荐）\n- B 延后一天', '1. 先上缓存，两天。\n2. 先改表结构，一周。\n\n以上两个方案二选一，先走方案一更稳。', '1. 立即上线。\n2. 延后一天。\n\n推荐方案一，回 1。'])
    assert.equal(splitBriefAndDetail([P, P, P, ask, P, P].join('\n\n')).folded, false, ask);
});
test('默认规则不要求模型写分界标记（免得经各条外发通道露给别人）；没写标记的长回答照样自动折', () => {
  const fs = require('node:fs'), path = require('node:path');
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'core', 'hub-rules-default.md'), 'utf8'), /hub:detail/);
  const r = require('../core/brief-detail-split').splitBriefAndDetail(PLAIN);
  assert.equal(r.folded, true); assert.equal(r.mode, 'auto');
});

// ---- 归并：只实现用到的那几样 DOM ----
class El {
  constructor(tag, cls = '') {
    this.tagName = tag.toUpperCase(); this.dataset = {}; this.children = []; this.own = ''; this.parentElement = null; this.isConnected = true; this.listeners = {};
    const set = new Set(cls.split(' ').filter(Boolean));
    this.classList = { contains: n => set.has(n), add: n => set.add(n), remove: n => set.delete(n), toggle: (n, on) => (on ? set.add(n) : set.delete(n)) };
    this.set = set;
  }
  get className() { return [...this.set].join(' '); } set className(v) { this.set.clear(); String(v).split(' ').filter(Boolean).forEach(n => this.set.add(n)); }
  get ownerDocument() { return doc; } get childNodes() { return this.children; }
  get textContent() { return this.own + this.children.map(c => c.textContent).join(''); } set textContent(v) { this.children = []; this.own = String(v); }
  set innerHTML(html) { for (const m of html.matchAll(/<(\w+) class="([^"]+)"/g)) this.append(new El(m[1], m[2])); }
  sib(d) { const all = this.parentElement?.children || []; return all[all.indexOf(this) + d] || null; }
  get previousElementSibling() { return this.sib(-1); } get nextElementSibling() { return this.sib(1); }
  append(...nodes) { for (const n of nodes) { n.remove(); this.children.push(n); n.parentElement = this; } } appendChild(n) { this.append(n); return n; }
  before(n) { n.remove(); const all = this.parentElement.children; all.splice(all.indexOf(this), 0, n); n.parentElement = this.parentElement; }
  prepend(n) { n.remove(); this.children.unshift(n); n.parentElement = this; }
  remove() { const all = this.parentElement?.children; if (all) all.splice(all.indexOf(this), 1); this.parentElement = null; }
  contains(n) { for (let e = n; e; e = e.parentElement) if (e === this) return true; return false; }
  one(sel) { // 单个复合选择器：标签、类、[data-request-id]、:not(.x)
    const not = [...sel.matchAll(/:not\(\.([\w-]+)\)/g)].map(m => m[1]), rest = sel.replace(/:not\([^)]*\)/g, '');
    const tag = /^[a-z]\w*/.exec(rest)?.[0];
    if (/\[(?!data-request-id\])/.test(rest)) return false; // 其他属性选择器这里用不到
    return (!tag || tag.toUpperCase() === this.tagName) && [...rest.matchAll(/\.([\w-]+)/g)].every(m => this.set.has(m[1])) && !not.some(n => this.set.has(n)) && (!rest.includes('[data-request-id]') || 'requestId' in this.dataset);
  }
  matches(list) {
    return list.split(',').some(sel => { const parts = sel.trim().split(/\s*>\s*/); let e = this; for (const p of parts.reverse()) { if (!e || !e.one(p)) return false; e = e.parentElement; } return true; });
  }
  closest(sel) { for (let e = this; e; e = e.parentElement) if (e.matches(sel)) return e; return null; }
  querySelectorAll(sel) { return this.children.flatMap(c => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)]); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  cloneNode() { const n = new El(this.tagName, this.className); n.own = this.own; n.append(...this.children.map(c => c.cloneNode())); return n; }
  replaceWith(...nodes) { nodes.forEach(n => this.before(n)); this.remove(); }
  setAttribute() {} removeAttribute() {} addEventListener(t, f) { this.listeners[t] = f; } click() { this.listeners.click({ preventDefault() {} }); }
}
const doc = { createElement: tag => new El(tag), defaultView: {} };
const el = (tag, cls, ...kids) => { const n = new El(tag, cls); for (const k of kids) typeof k === 'string' ? (n.own = k) : n.append(k); return n; };
let seq = 0;
function card(role, text, { kind, phase = 'message', segments, request } = {}) {
  const inner = segments ? segments.map((t, i) => { const s = el('section', 'reply-segment', el('p', '', t)); s.dataset.messageId = 'm' + i; return s; }) : text ? [el('p', '', text)] : [];
  const content = el('div', 'turn-content', el('div', 'turn-head', el('span', 'turn-meta', '10:1' + (seq % 10))), el('div', 'turn-body' + (inner.length ? '' : ' turn-body-empty'), ...inner));
  if (request) { const r = el('div', 'turn-perm'); r.dataset.requestId = 'r'; content.append(r); }
  const c = el('div', `turn-card ${role}${kind ? ' team-notice' : ''}`, content);
  Object.assign(c.dataset, { turnId: 't' + (++seq), sessionId: 's', phase, ...(kind ? { noticeKind: kind } : {}) });
  return c;
}
const rollup = () => require('../renderer/card-stage-rollup');
const page = (...cards) => { const p = el('div', 'msg-overlay', ...cards); rollup().syncAll(p); return p; };
const rolled = p => p.children.map(c => (c.classList.contains('stage-rolled') ? 1 : 0)).join('');

test('一轮三次回答夹两条系统提醒：收起前两次，点开看列表和全文；用户插话就断开', () => {
  const p = page(card('user', '问'), card('assistant', '项目 A 整理完。延期一项。'), card('user', '续跑', { kind: 'system' }), card('assistant', '项目 B 整理完。'), card('user', '通知', { kind: 'system' }), card('assistant', '三个项目已汇总。'));
  assert.equal(rolled(p), '010100');
  const host = p.children[5], box = () => host.querySelector('.stage-rollup');
  assert.match(box().textContent, /阶段汇报 2 条.*项目 B 整理完。/);
  box().querySelector('.stage-rollup-bar').click();
  assert.equal(box().querySelectorAll('.stage-rollup-row').length, 2); assert.doesNotMatch(box().textContent, /延期一项/);
  box().querySelector('.stage-rollup-head').click(); assert.match(box().textContent, /延期一项/);
  assert.equal(host.querySelectorAll('.turn-body').length, 1, '全文副本不能被当成这张卡的正文');
  assert.equal(rolled(page(card('user', '问'), card('assistant', '答一。'), card('user', '再问'), card('assistant', '答二。'))), '0000');
});
test('空回答不顶掉上一条；进展不算回答；等授权的回答不收', () => {
  assert.equal(rolled(page(card('user', '问'), card('assistant', '答一。'), card('assistant', ''))), '000');
  assert.equal(rolled(page(card('user', '问'), card('assistant', '答一。'), card('assistant', '过程', { phase: 'commentary' }))), '000');
  assert.equal(rolled(page(card('user', '问'), card('assistant', '答一。', { request: true }), card('assistant', '答二。'))), '000');
});
test('同一张卡里先后几段回答：只露最后一段；搜索命中的那段摊开', () => {
  const p = page(card('user', '问'), card('assistant', '', { segments: ['第一段。', '第二段。', '第三段。'] }));
  const segs = p.children[1].querySelectorAll('.reply-segment'), state = () => segs.map(s => (s.classList.contains('stage-rolled') ? 1 : 0)).join('');
  assert.equal(state(), '110');
  assert.equal(rollup().reveal(segs[0].children[0]), true); assert.equal(state(), '010');
});
test('流式更新时没变化就不重建那一行；收起的条数变了才重建', () => {
  const p = page(card('user', '问'), card('assistant', '答一。'), card('assistant', '答二'));
  const box = p.children[2].querySelector('.stage-rollup');
  p.children[2].querySelector('p').textContent = '答二，继续写'; rollup().sync(p.children[2]);
  assert.equal(p.children[2].querySelector('.stage-rollup'), box);
  p.append(card('assistant', '答三。')); rollup().sync(p.children[3]);
  assert.equal(rolled(p), '0110'); assert.match(p.children[3].querySelector('.stage-rollup').textContent, /阶段汇报 2 条/);
});
test('最后那张卡逐段更新时，已收起的段不露出来、那一行不重建', () => {
  const { syncAttributes } = require('../renderer/card-morph');
  const attrs = (cls, extra = {}) => { const a = new Map(Object.entries({ class: cls, ...extra })); return { classList: { contains: n => a.get('class').split(' ').includes(n) }, get attributes() { return [...a].map(([name, value]) => ({ name, value })); },
    getAttribute: n => a.get(n) ?? null, setAttribute: (n, v) => a.set(n, v), removeAttribute: n => a.delete(n), hasAttribute: n => a.has(n) }; };
  const old = attrs('reply-segment stage-rolled');
  syncAttributes(old, attrs('reply-segment'));
  assert.equal(old.getAttribute('class'), 'reply-segment stage-rolled');
});
test('收起的卡里有产出文件：全文下面有入口，点了把原卡片摊回原位', () => {
  for (const make of [() => card('assistant', '周报已生成。'), () => card('assistant', '', { segments: ['周报已生成。', '附件补齐。'] })]) {
  const first = make(); first.querySelector('.turn-content').append(el('div', 'turn-files'));
  const p = page(card('user', '问'), first, card('assistant', '全部完成。')), box = () => p.children[2].querySelector('.stage-rollup');
  box().querySelector('.stage-rollup-bar').click(); box().querySelector('.stage-rollup-head').click();
  box().querySelector('.stage-rollup-show').click();
  assert.equal(rolled(p), '000');
  }
});
test('用户停下来正在看的那条不当面收走', () => {
  const first = card('assistant', '答一。'), p = el('div', 'msg-overlay', card('user', '问'), first, card('assistant', '答二。'));
  const rect = (top, height) => () => ({ top, height, bottom: top + height });
  p._cardFollowController = { isFollowing: () => false }; p.getBoundingClientRect = rect(0, 600); first.getBoundingClientRect = rect(100, 200);
  rollup().syncAll(p); assert.equal(rolled(p), '000');
  first.getBoundingClientRect = rect(-500, 200); rollup().syncAll(p); assert.equal(rolled(p), '010', '滚出视口后照常收');
});

// #3169：先给出完整答复，后台任务或续跑又带出一句短状态，完整答复被收成一行，用户看不到答案。
const ANSWER = '延期的是华东项目，原因是两个新接入模块的接口还没定稿，预计下周三补齐，其余两个项目按期。'.repeat(5);
test('#3169 只更新状态时，简短的中途说明不会顶掉原来展开的完整答复', () => {
  const text = [ANSWER, '我再同步一下待办。', '任务 #5 有意保持未完成。'];
  const split = page(card('user', '问'), ...text.map(t => card('assistant', t)));
  assert.equal(rolled(split), '0010');
  const same = page(card('user', '问'), card('assistant', '', {segments: text}));
  assert.deepEqual(same.children[1].querySelectorAll('.reply-segment').map(s => s.classList.contains('stage-rolled')), [false, true, false]);
});
test('最后只是一句短状态：前面那条完整答复留着不收，更早的照旧收', () => {
  assert.equal(rolled(page(card('user', '问'), card('assistant', ANSWER), card('assistant', '后台任务已全部完成。'))), '000');
  assert.equal(rolled(page(card('user', '问'), card('assistant', '先查一下。'), card('assistant', ANSWER), card('user', '通知', { kind: 'system' }), card('assistant', '已收到通知。'), card('assistant', '无需再处理。'))), '010010');
  const p = page(card('user', '问'), card('assistant', '', { segments: ['先看三个项目。', ANSWER, '待办已更新。'] }));
  assert.equal(p.children[1].querySelectorAll('.reply-segment').map(x => (x.classList.contains('stage-rolled') ? 1 : 0)).join(''), '100');
});
test('最后一次也是完整答复，或前后都是短句：照旧只摊开最后一次；新答复写长以后旧的才收', () => {
  assert.equal(rolled(page(card('user', '问'), card('assistant', ANSWER), card('assistant', ANSWER))), '010');
  assert.equal(rolled(page(card('user', '问'), card('assistant', '项目 A 整理完。'), card('assistant', '全部完成。'))), '010');
  const p = page(card('user', '问'), card('assistant', ANSWER), card('assistant', '新的'));
  assert.equal(rolled(p), '000');
  p.children[2].querySelector('p').textContent = ANSWER; rollup().sync(p.children[2]);
  assert.equal(rolled(p), '010');
});
test('量长短只算正文：每段自带的复制菜单和时间行不算；同卡、分卡一致', () => {
  const words = html => html.replace(/<[^>]*>/g, '');
  const say = c => c.repeat(400), menu = words(require('../renderer/reply-copy-menu').menuHtml());
  assert.ok(menu.length > 40, '真实菜单的文字');
  const dress = el => { const m = new El('div', 'reply-copy'); m.textContent = menu; el.prepend(m); const s = new El('div', 'reply-stamp'); s.textContent = '10:12 发出隔 3 分最新'; el.prepend(s); };
  for (const [a, b, want] of [[200, 20, '00'], [300, 60, '00'], [600, 140, '00'], [300, 120, '10'], [190, 12, '10']]) {
    const texts = [say('答').slice(0, a), say('尾').slice(0, b)];
    if (a > 400) texts[0] = '答'.repeat(a);
    const p = page(card('user', '问'), card('assistant', '', { segments: texts })), segs = p.children[1].querySelectorAll('.reply-segment');
    segs.forEach(dress); rollup().syncAll(p);
    assert.equal(segs.map(x => (x.classList.contains('stage-rolled') ? 1 : 0)).join(''), want, a + '/' + b);
  }
});
test('第三条边写边变长：更早收起的答复不会冒出来，最近那条只收一次', () => {
  const p = page(card('user', '问'), card('assistant', '早'.repeat(500)), card('assistant', '近'.repeat(200)), card('assistant', '新'));
  const seen = [];
  for (const n of [5, 20, 40, 66, 67, 120, 140, 199, 200, 400]) { p.children[3].querySelector('p').textContent = '新'.repeat(n); rollup().sync(p.children[3]); seen.push(rolled(p)); }
  assert.deepEqual(seen, [...Array(4).fill('0100'), ...Array(6).fill('0110')]);
});

test('#3169 简短结论后只有任务状态，分卡、同卡和多次状态更新都留住结论', () => {
  const answer = '任务确实执行过，随后停止。日志中没有启动报错，需检查停止时的调度记录。';
  const pending = '任务 #5 保持未完成。';
  const p = page(card('user', '任务启动了吗'), card('assistant', '先查一下。'), card('assistant', answer),
    card('user', '后台通知', {kind: 'auto-resume'}), card('assistant', pending));
  assert.equal(rolled(p), '01000');
  const s = page(card('user', '问'), card('assistant', '', { segments: [answer, pending, '任务 #5 仍 Pending。'] }));
  const segments = s.children[1].querySelectorAll('.reply-segment');
  const stamp = el('div', 'reply-stamp', '12:10 发出'), menu = el('div', 'reply-copy', '复制全文');
  segments.at(-1).prepend(stamp); segments.at(-1).append(menu);
  rollup().syncAll(s);
  assert.deepEqual(segments.map(x => x.classList.contains('stage-rolled')), [false, true, false]);
  segments.at(-1).querySelector('p').textContent = '任务 #5 保持未完成。实际原因已查到，用户取消了执行。';
  rollup().syncAll(s);
  assert.equal(segments[0].classList.contains('stage-rolled'), true, '正文继续输出时按普通答复处理');
  assert.equal(rolled(page(card('user', '问'), card('assistant', answer), card('user', '新问题'), card('assistant', pending))), '0000');
});
