'use strict';
// 「三大功能共创调研」活动页（renderer/feature-survey.js）：入口卡出现、标题前缀、细则就地展开、提交终态。
// 用最小的假 DOM 跑脚本；真实点击路径见 tests/e2e-feature-survey-cdp.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function fakeEl(tag) {
  const attrs = {};
  const parts = {};
  return {
    querySelector(sel) { return (parts[sel] = parts[sel] || fakeEl('part')); },
    remove() { this.removed = true; },
    tag, attrs, children: [], classList: { add() {}, toggle() {} }, listeners: {},
    setAttribute(k, v) { attrs[k] = v; }, getAttribute: k => attrs[k],
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    append(...c) { this.children.push(...c); }, appendChild(c) { this.children.push(c); },
  };
}

function load({ dismissed = false, withRow = true, now = null, config = null } = {}) {
  const row = fakeEl('div');
  const store = new Map(dismissed ? [['hub:featureSurvey:v1:dismissed', '1']] : []);
  const window = { __issueReward: withRow ? { activityRow: () => row } : {} };
  const document = {
    readyState: 'complete', head: fakeEl('head'), body: fakeEl('body'),
    getElementById: () => null, querySelector: () => null,
    createElement: fakeEl, addEventListener() {},
  };
  const baseConfig = require(path.join(ROOT, 'core/feature-survey-config.json'));
  const req = id => (id === '../core/feature-survey-config.json' ? { ...baseConfig, ...(config || {}) } : require(id));
  // 固定「今天」：脚本里 new Date() 不带参数时取这个时刻
  const FixedDate = now ? class extends Date { constructor(...a) { super(...(a.length ? a : [now])); } } : Date;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer', 'feature-survey.js'), 'utf8'), {
    window, document, require: req, setTimeout, Date: FixedDate,
    localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
  });
  return { api: window.__featureSurvey, row };
}

test('主页入口：调研卡挂进活动行（与「提 issue 有奖」卡并排），带「去提建议」与细则', () => {
  const { row } = load({ now: new Date(2026, 11, 5, 12) });
  assert.equal(row.children.length, 1);
  const card = row.children[0];
  assert.equal(card.id, 'feature-survey-card');
  assert.match(card.innerHTML, /<button type="button" class="ir-go" data-fs="go">/);
  assert.equal(card.querySelector('[data-fs="go"]').textContent, '去提建议 ›');
  assert.match(card.innerHTML, /数字分身 · 社区与团队 · PPT/);
  assert.match(card.innerHTML, /Gemini Ultra/);
  // 收起过的不再出现；活动行拿不到（主页还没渲染）时也不报错
  assert.equal(load({ dismissed: true }).row.children.length, 0);
  assert.doesNotThrow(() => load({ withRow: false }));
});

test('入口仍和原活动卡共用一行：issue-reward.js 提供活动行且原卡照旧挂上', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer/issue-reward.js'), 'utf8');
  assert.match(src, /function activityRow\(\)/);
  assert.match(src, /window\.__issueReward = \{[^}]*activityRow/);
  const html = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');
  assert.ok(html.indexOf('src="issue-reward.js"') < html.indexOf('src="feature-survey.js"'), '调研脚本在活动卡脚本之后加载');
});

test('标题前缀：三项功能各带【调研·…】，没填标题取正文第一句，超长截断到 60 字', () => {
  const { api } = load();
  assert.equal(api.titleFor('avatar', '', '希望分身能记住我的写作风格。其他'), '【调研·分身】希望分身能记住我的写作风格');
  assert.equal(api.titleFor('community', '组队时看不到成员进度', '正文'), '【调研·社区】组队时看不到成员进度');
  assert.equal(api.titleFor('ppt', '【调研·PPT】已经带了前缀', ''), '【调研·PPT】已经带了前缀', '不重复加前缀');
  const long = api.titleFor('ppt', '长'.repeat(100), '');
  assert.equal(long.length, 60);
  assert.ok(long.startsWith('【调研·PPT】') && long.endsWith('…'));
  assert.equal(api.titleFor('nope', 'x', 'y'), '');
  assert.equal(api.titleFor('avatar', '', '最希望它新增什么本领？\n能自动起草周报'), '【调研·分身】能自动起草周报', '点进来的引导问题不当标题');
  assert.match(api.descriptionFor('avatar', ' 正文 '), /^正文\n\n—— 来自「三大功能共创调研」· 数字分身 ——$/);
});

test('细则：沿用就地展开标记，写清时间、四个评分维度、Top 5 奖励与公布方式', () => {
  const { api, row } = load({ now: new Date(2026, 11, 5, 12) });
  const html = row.children[0].innerHTML;
  assert.match(html, /<button type="button" class="ir-rules" data-ir="rules" aria-expanded="false">活动细则 ⓘ<\/button>/);
  assert.match(html, /<ol class="ir-rules-list" data-ir-rules hidden>(<li>[^<]+<\/li>){5}<\/ol>/);
  assert.match(html, /class="ir-main" data-ir-box/);
  const rules = api.rulesItems().join('\n');
  assert.match(rules, /12-04 至 12-17/);
  for (const w of ['真实性', '具体程度', '可落地性', '影响面', 'Top 5', 'Gemini Ultra', '公布获奖昵称']) assert.ok(rules.includes(w), w);
});

test('活动时间来自配置：进行中显示剩余天数（含当天），过期为已结束', () => {
  const { api } = load();
  assert.equal(api.config.start, '2026-12-04');
  assert.deepEqual({ ...api.period(new Date(2026, 11, 4, 10)) }, { phase: 'on', daysLeft: 14, daysSinceEnd: 0, start: '12-04', end: '12-17' });
  assert.equal(api.period(new Date(2026, 11, 17, 23)).daysLeft, 1);
  assert.equal(api.period(new Date(2026, 11, 18, 0)).phase, 'over');
  assert.equal(api.period(new Date(2026, 11, 3)).phase, 'before');
});

test('提交终态：成功、改发维护人、待核实、敏感拦截、失败各有一句人话和下一步按钮', () => {
  const { api } = load();
  const ok = api.outcomeOf({ ok: true, via: 'openx-issue', iid: 108, webUrl: 'https://example.invalid/issues/108' });
  assert.equal(ok.kind, 'ok'); assert.equal(ok.button, '已提交 ✓'); assert.equal(ok.disabled, true); assert.equal(ok.clear, true);
  assert.deepEqual([...ok.actions], ['again', 'url', 'mine']);
  assert.match(ok.html, /#108/);
  const wl = api.outcomeOf({ ok: true, via: 'welink-fallback', issueReason: '403' });
  assert.match(wl.html, /改发维护人/); assert.ok(wl.actions.includes('again')); assert.ok(!wl.actions.includes('url'));
  const unsure = api.outcomeOf({ ok: false, uncertain: true, reason: '超时' });
  assert.deepEqual([...unsure.actions], ['force', 'mine'], '没有列表地址时给重试与我的反馈');
  const unsure2 = api.outcomeOf({ ok: false, uncertain: true, issuesUrl: 'https://example.invalid/issues' });
  assert.deepEqual([...unsure2.actions], ['issues', 'force', 'mine'], '有列表地址时先给「去内源看看」');
  assert.equal(unsure2.url, 'https://example.invalid/issues');
  assert.equal(unsure.button, '待核实，勿重复提交'); assert.equal(unsure.disabled, true); assert.equal(unsure.clear, false);
  const risk = api.outcomeOf({ ok: false, code: 'public-risk', reason: '含工号' });
  assert.equal(risk.disabled, false); assert.deepEqual([...risk.actions], ['handoff-private']);
  const fail = api.outcomeOf({ ok: false, reason: '网络断开' });
  assert.equal(fail.kind, 'error'); assert.equal(fail.button, '提交建议'); assert.deepEqual([...fail.actions], ['retry', 'handoff']);
  assert.match(fail.html, /网络断开/);
  assert.equal(api.outcomeOf({ ok: false, reason: '<b>x</b>' }).html.includes('<b>x'), false, '原因转义');
});

test('一键反馈窗口接受调研转过来的标题与类型（不另起通道）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer/hub-feedback.js'), 'utf8');
  assert.match(src, /if \(prefill && prefill\.category\) setCategory\(prefill\.category\);/);
  assert.match(src, /prefill\.title\.trim\(\)\.slice\(0, 60\)/);
  const survey = fs.readFileSync(path.join(ROOT, 'renderer/feature-survey.js'), 'utf8');
  assert.match(survey, /ipc\.invoke\('hub-feedback:issue-submit'/);
  // 对外不出现内部称呼（用转义写，免得本测试自己被公开版泄露扫描命中）
  const internal = new RegExp('\u7279\u6218|\u516c\u53f8-\u5bb6\u91cc');
  for (const f of ['renderer/feature-survey.js', 'core/i18n/locales/en/feature-survey.json', 'core/feature-survey-config.json']) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, f), 'utf8'), internal, f);
  }
});

test('活动阶段每次重算：进行中显示剩余天数，结束后按钮置灰、提交也拦，满 7 天自动隐藏卡片', () => {
  const at = (y, m, d) => new Date(y, m - 1, d, 12);
  const { api } = load();
  assert.equal(api.phaseState(at(2026, 12, 4)).badge, '还剩 14 天');
  assert.equal(api.phaseState(at(2026, 12, 10)).badge, '还剩 8 天', '不是加载时算一次定死');
  const ended = api.phaseState(at(2026, 12, 18));
  assert.equal(ended.ended, true); assert.equal(ended.goDisabled, true); assert.equal(ended.goLabel, '活动已结束，感谢参与');
  assert.equal(ended.hideCard, false);
  assert.equal(api.phaseState(at(2026, 12, 24)).hideCard, false, '结束第 7 天仍显示');
  assert.equal(api.phaseState(at(2026, 12, 25)).hideCard, true, '结束满 7 天后隐藏');
  // 配了获奖名单：不隐藏，按钮改为查看名单
  const withWinners = load({ config: { winners: ['小明'] } }).api.phaseState(at(2027, 1, 20));
  assert.deepEqual([withWinners.hideCard, withWinners.goDisabled, withWinners.goLabel], [false, false, '查看获奖名单 ›']);
  // 主页卡：进行中按钮可点；结束后置灰；满 7 天不再挂出
  const live = load({ now: at(2026, 12, 5) }).row.children[0];
  assert.equal(live.querySelector('[data-fs="go"]').textContent, '去提建议 ›');
  assert.equal(live.querySelector('[data-fs="go"]').disabled, false);
  assert.equal(live.querySelector('[data-fs="phase"]').textContent, '还剩 13 天');
  const over = load({ now: at(2026, 12, 20) }).row.children[0];
  assert.equal(over.querySelector('[data-fs="go"]').disabled, true);
  assert.equal(load({ now: at(2026, 12, 26) }).row.children.length, 0);
  // 提交入口自己也校验活动期
  const src = fs.readFileSync(path.join(ROOT, 'renderer/feature-survey.js'), 'utf8');
  const body = src.slice(src.indexOf("async function submit("), src.indexOf("const input = currentInput();", src.indexOf("async function submit(")));
  assert.ok(body.includes('if (phaseState().ended)'), '提交前校验活动期');
});

test('Antigravity P2：待核实可强制重试、转一键反馈带上标题、不可点按钮置灰', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer/feature-survey.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(src.includes('forceRetryAfterUncertain: !!force'), '强制重试交给内源通道跳过防重复锁');
  assert.ok(src.includes("void open({ description: `${input.title}\n\n${input.description}`, title: input.title"), '标题进正文首行与标题框');
  const css = fs.readFileSync(path.join(ROOT, 'renderer/styles/issue-reward.css'), 'utf8');
  assert.match(css, /\.ir-go:disabled \{[^}]*cursor: default/);
  assert.match(css, /\.ir-go:hover:not\(:disabled\)/);
});
