'use strict';
// 「AI HUB 用户调研」5 题版（renderer/feature-survey.js + core/survey-answer-rules.js）：
// 有效字数判定、标题与正文生成、提交计划（部分失败只重试失败项、已提交不重发）、主页卡、细则与活动阶段。
// 用最小的假 DOM 跑脚本；真实点击路径见 tests/e2e-feature-survey-cdp.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const RULES = require('../core/survey-answer-rules.js');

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

function load({ store = null, withRow = true, now = null, config = null } = {}) {
  const row = fakeEl('div');
  const kv = store || new Map();
  const window = { __issueReward: withRow ? { activityRow: () => row } : {} };
  const document = {
    readyState: 'complete', head: fakeEl('head'), body: fakeEl('body'),
    getElementById: () => null, querySelector: () => null,
    createElement: fakeEl, addEventListener() {},
  };
  const baseConfig = require(path.join(ROOT, 'core/feature-survey-config.json'));
  const req = id => (id === '../core/feature-survey-config.json' ? { ...baseConfig, ...(config || {}) } : require(id));
  const FixedDate = now ? class extends Date { constructor(...a) { super(...(a.length ? a : [now])); } } : Date;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer', 'feature-survey.js'), 'utf8'), {
    window, document, require: req, setTimeout, Date: FixedDate,
    localStorage: { getItem: k => kv.get(k) ?? null, setItem: (k, v) => kv.set(k, v) },
  });
  return { api: window.__featureSurvey, row, store: kv };
}

const GOOD = {
  1: '分身功能最好用，能帮我整理会议纪要，愿意推荐给组里同事',
  2: '启动有点慢，希望首次打开时能显示进度并缩短到十秒以内',
  3: '希望增加团队共享的提示词库，大家可以互相复用好的写法',
  4: '是组长在周会上演示后推荐的，之后在内源首页又看到了介绍',
  5: '感谢团队一直快速响应反馈，希望继续保持这样的迭代节奏',
};

test('题目：5 道题题面一字不改，前缀按题序对应', () => {
  assert.deepEqual(RULES.QUESTIONS.map(q => q.text), [
    '你觉得AI HUB最好用的功能是哪个？ 你愿意把AI HUB推荐给同事吗？',
    '你觉得AI HUB最大的问题是什么？ 你希望如何改进？',
    '你最希望AI HUB增加的功能或者优化的功能是哪个？',
    '你是从什么渠道了解到AI HUB的？',
    '你最想对AI HUB团队说的话',
  ]);
  assert.deepEqual(RULES.QUESTIONS.map(q => q.tag), ['【调研·最好用】', '【调研·问题】', '【调研·新功能】', '【调研·渠道】', '【调研·寄语】']);
});

test('有效字数：去空白后非空（≥1 字）即有效，不限 15 字、不拦短反馈，仅拒绝空串/纯空白', () => {
  assert.equal(RULES.MIN_CHARS, 1);
  assert.equal(RULES.effectiveLength('  一二三 四五\n六  '), 6);
  assert.equal(RULES.effectiveLength(null), 0);
  assert.deepEqual({ ...RULES.answerState('') }, { len: 0, valid: false, reason: 'empty' });
  assert.deepEqual({ ...RULES.answerState('   \n\t  ') }, { len: 0, valid: false, reason: 'empty' });
  for (const [text, len] of [
    ['好', 1],
    ['好用', 2],
    ['挺好', 2],
    ['侧栏不错', 4],
    ['建议支持 1M', 6],
    ['无', 1],
    ['  好用  ', 2],
  ]) {
    assert.deepEqual({ ...RULES.answerState(text) }, { len, valid: true, reason: '' }, `自由短反馈有效：${text}`);
    assert.equal(RULES.isValidAnswer(text), true);
    assert.equal(RULES.isFiller(text), false);
  }
  for (const n of [1, 2, 3, 4, 5]) assert.equal(RULES.isValidAnswer(GOOD[n]), true, `样例第 ${n} 题有效`);
});

test('标题 = 前缀 + 回答首句，总长 ≤ 60；正文带来源标记与题面', () => {
  assert.equal(RULES.titleFor(2, '启动慢。其他再说'), '【调研·问题】启动慢');
  assert.equal(RULES.titleFor(3, '\n\n  团队提示词库  \n第二行'), '【调研·新功能】团队提示词库');
  assert.equal(RULES.titleFor(5, '【调研·寄语】已经带了前缀'), '【调研·寄语】已经带了前缀', '不重复加前缀');
  const long = RULES.titleFor(1, '长'.repeat(100));
  assert.equal(Array.from(long).length, 60);
  assert.ok(long.startsWith('【调研·最好用】') && long.endsWith('…'));
  assert.equal(RULES.titleFor(9, 'x'), '');
  assert.equal(RULES.descriptionFor(4, ' 组长推荐 '), '组长推荐\n\n—— 来自「AI HUB 用户调研」· 第 4 题：你是从什么渠道了解到AI HUB的？ ——');
  // 开奖脚本能从 Issue 里认回题号和原回答
  const it = RULES.parseIssue({ title: RULES.titleFor(4, GOOD[4]), description: RULES.descriptionFor(4, GOOD[4]), iid: 12, author: { username: 'a' } });
  assert.deepEqual({ ...it }, { n: 4, author: 'a', iid: 12, answer: GOOD[4], createdAt: '' });
  // 服务端会在正文后追加环境行，认题与切回答不受影响
  const withEnv = RULES.parseIssue({ title: RULES.titleFor(4, GOOD[4]), description: RULES.descriptionFor(4, GOOD[4]) + '\n\n---\n> 环境：AI HUB-Huawei v5.6.253 · Windows 11 · 页面：AI HUB 用户调研\n', iid: 13, author: { username: 'a' } });
  assert.equal(withEnv.answer, GOOD[4]);
});

test('提交计划：1–5 字自由短反馈与长反馈均进计划；空题/纯空格跳过', () => {
  const { api } = load();
  const p = api.planOf(GOOD, {}, {});
  assert.deepEqual([...p.todo], [1, 2, 3, 4, 5]);
  assert.equal(p.button, '提交');
  const shortPlan = api.planOf({ 1: '好用', 2: '侧栏不错', 3: '   ', 4: '', 5: '加油' }, {}, {});
  assert.deepEqual([...shortPlan.todo], [1, 2, 5]);
  assert.deepEqual([...shortPlan.invalid], []);
  assert.equal(api.planOf({}, {}, {}).todo.length, 0);
  assert.equal(api.planOf({ 1: '  \n\t ' }, {}, {}).todo.length, 0);
});

test('部分失败只重试失败项：第 3 条失败后，按钮「重试失败的 1 条」，只发第 3 题', () => {
  const { api } = load();
  const done = { 1: { iid: 501 }, 2: { iid: 502 }, 4: { iid: 504 }, 5: { iid: 505 } };
  const p = api.planOf(GOOD, done, { 3: { state: 'failed', reason: '网络断开' } });
  assert.deepEqual([...p.todo], [3]);
  assert.equal(p.button, '重试失败的 1 条');
  assert.equal(p.doneCount, 4);
  // 待核实的不自动重发
  const u = api.planOf(GOOD, done, { 3: { state: 'uncertain' } });
  assert.deepEqual([...u.todo], []);
  assert.deepEqual([...u.uncertain], [3]);
  // 只答了部分、已提交 2 条，再补答别的题 → 「提交剩下的 N 条」
  assert.equal(api.planOf(GOOD, { 1: { iid: 1 }, 2: { iid: 2 } }, {}).button, '提交剩下的 3 条');
});

test('不重复提交：已提交的题不进计划；5 题都成功后按钮为「完成」并获得资格', () => {
  const { api } = load();
  const done = Object.fromEntries([1, 2, 3, 4, 5].map(n => [n, { iid: 600 + n, valid: true }]));
  const p = api.planOf(GOOD, done, {});
  assert.deepEqual([...p.todo], []);
  assert.equal(p.button, '完成');
  assert.equal(p.finished, true);
  assert.equal(api.eligible(done), true);
  assert.equal(api.eligible({ ...done, 5: { iid: 605, valid: false } }), false, '提交时无效的不算资格');
  const { 4: _drop, ...four } = done;
  assert.equal(api.eligible(four), false, '4 题不够');
  // 已提交记录在本机，按版本号的键名存
  assert.equal(api.keys.DONE_KEY, 'hub:userSurvey5:v2:submitted');
});

test('单条结果：成功给 #iid，改发维护人、待核实、失败各有状态', () => {
  const { api } = load();
  const ok = api.itemOutcome({ ok: true, iid: 301, webUrl: 'https://example.invalid/issues/301' });
  assert.equal(ok.state, 'ok'); assert.equal(ok.chip, '已提交 #301'); assert.equal(ok.done.iid, 301);
  assert.equal(api.itemOutcome({ ok: true, iid: 1, webUrl: 'javascript:alert(1)' }).done.url, '', '非 http 链接不保留');
  assert.equal(api.itemOutcome({ ok: true, via: 'welink-fallback' }).chip, '已改发维护人');
  assert.equal(api.itemOutcome({ ok: false, uncertain: true }).state, 'uncertain');
  const f = api.itemOutcome({ ok: false, reason: '网络断开', code: 'api-error' });
  assert.deepEqual([f.state, f.reason, f.code], ['failed', '网络断开', 'api-error']);
});

test('主页卡：标题「AI HUB 用户调研」、副标题含「答 5 题抽 Gemini Ultra 家庭组车位」，收起键换新版本号', () => {
  const { row, api } = load({ now: new Date(2026, 11, 8, 12) });
  assert.equal(row.children.length, 1);
  const card = row.children[0];
  assert.equal(card.id, 'feature-survey-card');
  assert.match(card.innerHTML, /AI HUB 用户调研/);
  assert.match(card.innerHTML, /答 5 题抽 Gemini Ultra 家庭组车位/);
  assert.match(card.innerHTML, /data-fs="close"/);
  assert.equal(card.querySelector('[data-fs="go"]').textContent, '去答题 ›');
  assert.notEqual(api.keys.KEY, 'hub:featureSurvey:v1:dismissed');
  // 旧版收起过的老用户照样看到；新版收起过的不再出现
  assert.equal(load({ store: new Map([['hub:featureSurvey:v1:dismissed', '1']]), now: new Date(2026, 11, 8, 12) }).row.children.length, 1);
  assert.equal(load({ store: new Map([[api.keys.KEY, '1']]), now: new Date(2026, 11, 8, 12) }).row.children.length, 0);
  assert.doesNotThrow(() => load({ withRow: false }));
});

test('细则：默认长期开放（无空日期拼接）、不限字数、奖品名额、上证指数种子与可复算；有限期配置仍兼容', () => {
  const { api, row } = load({ now: new Date(2026, 11, 26, 12) });
  const html = row.children[0].innerHTML;
  assert.match(html, /<ol class="ir-rules-list" data-ir-rules hidden>(<li>[^<]+<\/li>){5}<\/ol>/);
  const rules = api.rulesItems().join('\n');
  assert.match(rules, /活动时间：长期开放，欢迎随时反馈/);
  assert.doesNotMatch(rules, /至\s*（含当天）|；\s*开奖|NaN/);
  for (const w of ['5 题均填写有效反馈（不限字数），每人 1 次', 'Gemini Ultra 家庭组车位，共 5 个', '公告日上证指数收盘点数', '首条 Issue 编号', '复算']) assert.ok(rules.includes(w), w);
  assert.doesNotMatch(rules, /15 字|凑字|Top|评分/);
  assert.match(load({ config: { seats: 8 } }).api.rulesItems().join(''), /共 8 个/, '名额来自配置');
  // 若手工配置了有限期，细则照常显示起止日期与开奖日；无 drawDate 时不拼空「； 开奖」
  assert.match(load({ config: { end: '2026-12-24', drawDate: '2026-12-25' } }).api.rulesItems().join('\n'), /12-07 至 12-24（含当天）；12-25 开奖/);
  const noDraw = load({ config: { end: '2026-12-24', drawDate: '' } }).api.rulesItems().join('\n');
  assert.match(noDraw, /活动时间：12-07 至 12-24（含当天）/);
  assert.doesNotMatch(noDraw, /；\s*开奖/);
});

test('配置与长期开放：默认 end/drawDate 留空，2026-12-26 及 2027-06-01 永不过期；有限期配置仍按阶段重算', () => {
  const cfg = require('../core/feature-survey-config.json');
  for (const k of ['start', 'end', 'drawDate', 'seats', 'seedRule', 'winners']) assert.ok(k in cfg, k);
  assert.equal(cfg.end, '', '默认配置长期无限期');
  assert.equal(cfg.drawDate, '', '默认配置不写死过期开奖日');
  const at = (y, m, d) => new Date(y, m - 1, d, 12);
  // 长期开放：2026-12-26 与未来日期（如 2027-06-01）始终进行中
  const { api } = load();
  for (const d of [at(2026, 12, 26), at(2027, 1, 2), at(2027, 6, 1)]) {
    const st = api.phaseState(d);
    assert.deepEqual(
      { ended: st.ended, hideCard: st.hideCard, badge: st.badge, goLabel: st.goLabel, goDisabled: st.goDisabled },
      { ended: false, hideCard: false, badge: '长期开放', goLabel: '去答题 ›', goDisabled: false },
      `长期开放日期 ${d.toISOString().slice(0, 10)}`
    );
    assert.equal(Number.isNaN(api.period(d).daysLeft), false);
    const loaded = load({ now: d });
    assert.equal(loaded.row.children.length, 1, '主页卡恢复可见');
    assert.equal(loaded.row.children[0].querySelector('[data-fs="phase"]').textContent, '长期开放');
    assert.equal(loaded.row.children[0].querySelector('[data-fs="go"]').textContent, '去答题 ›');
    assert.equal(loaded.row.children[0].querySelector('[data-fs="go"]').disabled, false);
  }
  assert.equal(api.phaseState(at(2026, 12, 6)).badge, '12-07 开始');
  // 有限期配置（手传 end）兼容原逻辑
  const limited = load({ config: { end: '2026-12-24', drawDate: '2026-12-25' } }).api;
  assert.equal(limited.phaseState(at(2026, 12, 7)).badge, '还剩 18 天');
  assert.equal(limited.phaseState(at(2026, 12, 24)).badge, '还剩 1 天');
  const ended = limited.phaseState(at(2026, 12, 25));
  assert.deepEqual([ended.ended, ended.goDisabled], [true, true]);
  assert.equal(limited.phaseState(at(2027, 1, 2)).hideCard, true, '有限期结束满 7 天隐藏');
  const ww = load({ config: { end: '2026-12-24', drawDate: '2026-12-25', winners: ['小明'] } }).api.phaseState(at(2027, 1, 20));
  assert.deepEqual([ww.hideCard, ww.goDisabled, ww.goLabel], [false, false, '查看中签名单 ›']);
});

test('提交走现有一键反馈 IPC，不另起通道；终态有「完成 / 重试失败的 N 条」；对外不出现内部称呼', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer/feature-survey.js'), 'utf8');
  assert.match(src, /ipc\.invoke\('hub-feedback:issue-submit'/);
  assert.match(src, /ipc\.invoke\('hub-feedback:issue-state'\)/);
  assert.match(src, /'hub-feedback:issue-progress'/);
  assert.match(src, /正在提交第 \$\{k\}\/\$\{list\.length\} 条…/);
  assert.match(src, /btn\.textContent = '提交中…'/);
  assert.ok(src.includes('forceRetryAfterUncertain: !!force'));
  const internal = new RegExp('\u7279\u6218|\u516c\u53f8-\u5bb6\u91cc|\u901a\u9053'); // 用转义写，免得本测试自己被公开版泄露扫描命中
  for (const f of ['renderer/feature-survey.js', 'core/survey-answer-rules.js', 'core/i18n/locales/en/feature-survey.json', 'core/feature-survey-config.json']) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, f), 'utf8'), internal, f);
  }
  // 去掉 15 字及凑字文案
  assert.doesNotMatch(src, /至少 15 字|不能凑字|像是凑字|还差 \$\{/);
  assert.ok(src.includes('写下你的真实想法（不限字数）'));
  assert.ok(src.includes('已写 ${st.len} 字 ✓'));
  assert.ok(src.includes('请先至少回答一题'));
  assert.ok(src.includes('后续定期开奖并公布名单。'), 'drawDate 为空时不拼接空日期');
});

test('心声勾选受 config.voiceEnabled 控制，默认关（提交通道定下前不显示）；隐私命中标黄与拦截照常', () => {
  assert.equal(require('../core/feature-survey-config.json').voiceEnabled, false);
  const src = fs.readFileSync(path.join(ROOT, 'renderer/feature-survey.js'), 'utf8');
  assert.ok(src.includes("CONFIG.voiceEnabled === true ? `<label class=\"fs-voice\">"), '只有显式打开才渲染勾选');
  assert.ok(src.includes("el.classList.toggle('risk', risks.length > 0)"), '命中隐私规则的题标黄');
  assert.ok(src.includes('这些内容会公开，请改掉后再提交（已标黄）'), '提交前拦下并提示');
});

test('审查 P1：改发维护人的题不计入抽奖，可补提为 Issue；只认带 #iid 的题', () => {
  const { api } = load();
  const all = Object.fromEntries([1, 2, 3, 4, 5].map(n => [n, { iid: 700 + n, valid: true }]));
  assert.equal(api.eligible(all), true);
  const relayed = { ...all, 3: { via: 'welink', valid: true } };
  assert.equal(api.eligible(relayed), false, '改发维护人的题没有 Issue，开奖脚本不认');
  assert.equal(api.eligible({ ...all, 2: { iid: 0, valid: true } }), false);
  const p = api.planOf(GOOD, relayed, {});
  assert.deepEqual([...p.reissue], [3], '可补提的题');
  assert.deepEqual([...p.todo], [], '不会自动重发');
  const src = fs.readFileSync(path.join(ROOT, 'renderer/feature-survey.js'), 'utf8');
  assert.ok(src.includes('已改发维护人，不计入抽奖'));
  assert.ok(src.includes('data-fs-reissue>补提为 Issue</button>'));
  assert.ok(src.includes('autoFallbackWelink: !relayedItem'), '补提时不再改发维护人');
});

test('审查 P2-1/2：待核实时不显示「完成」，重开按状态给重试入口；待核实题只读，强制重试前重跑隐私与字数检查', () => {
  const { api } = load();
  const done = { 1: { iid: 1 }, 2: { iid: 2 }, 4: { iid: 4 }, 5: { iid: 5 } };
  const p = api.planOf(GOOD, done, { 3: { state: 'uncertain' } });
  assert.equal(p.finished, false);
  assert.equal(p.button, '核实待确认的 1 条');
  // 待核实状态写进本机，重开、重启后读回
  const store = new Map([['hub:userSurvey5:v2:uncertain', JSON.stringify({ 3: { state: 'uncertain', reason: '超时' } })]]);
  assert.equal(load({ store }).api.keys.UNSURE_KEY, 'hub:userSurvey5:v2:uncertain');
  const src = fs.readFileSync(path.join(ROOT, 'renderer/feature-survey.js'), 'utf8');
  assert.ok(src.includes("el.readOnly = !!d || sending || status[x.n]?.state === 'uncertain'"), '待核实题只读');
  assert.ok(src.includes('function restoreEntry()') && src.includes('if (!sending) restoreEntry();'), '重开重画入口');
  assert.ok(src.includes('const badList = (force || reissue) ? list.filter(n => !RULES.isValidAnswer(a[n])) : [];'), '强制重试前重跑字数检查');
  assert.ok(/const risky = \(force \|\| reissue\)/.test(src), '强制重试前重跑隐私检查');
});

test('审查 P2-6：提示里每句话、每个列表项单独成节点，英文模式能逐句翻译', () => {
  const i18n = require('../core/i18n');
  i18n.setLanguage('en');
  try {
    for (const [zh, en] of [
      ['已提交 5 条', 'Submitted 5'],
      ['第 3 题 #303', 'Q3 #303'],
      ['核实待确认的 2 条', 'Check 2 unconfirmed'],
      ['补提为 Issue', 'Resubmit as Issue'],
      ['这些内容会公开，请改掉后再提交（已标黄）。', 'This will be public; please remove it before submitting (highlighted in yellow).'],
      ['长期开放', 'Always open'],
      ['活动时间：长期开放，欢迎随时反馈', 'Dates: always open — feedback welcome anytime'],
      ['抽奖资格：5 题均填写有效反馈（不限字数），每人 1 次', 'Eligibility: valid feedback for all 5 questions (no length limit); one entry per person'],
      ['已写 3 字 ✓', '3 chars ✓'],
      ['请先至少回答一题', 'Please answer at least one question first'],
    ]) assert.equal(i18n.translate(zh), en, zh);
  } finally { i18n.setLanguage('zh'); }
  const src = fs.readFileSync(path.join(ROOT, 'renderer/feature-survey.js'), 'utf8');
  assert.ok(src.includes("${sp(`已提交 ${ok.length} 条`)}："), '「已提交 N 条」与题号列表分开');
});

test('Antigravity 复审：公布中签名单后主页卡不受「只显示 3 天」限制；改过回答清掉旧拦截提示；异常退出也重画按钮', () => {
  const days = JSON.stringify(['2026-12-07', '2026-12-08', '2026-12-09']);
  const at = new Date(2027, 0, 1, 12);
  const endedCfg = { end: '2026-12-24', drawDate: '2026-12-25' };
  assert.equal(load({ store: new Map([['hub:userSurvey5:v2:shownDays', days]]), now: at, config: endedCfg }).row.children.length, 0, '有限期没名单：结束满 7 天后不再显示');
  const withW = load({ store: new Map([['hub:userSurvey5:v2:shownDays', days]]), now: at, config: { ...endedCfg, winners: ['小明'] } }).row.children;
  assert.equal(withW.length, 1, '有名单：照常显示');
  assert.equal(withW[0].querySelector('[data-fs="go"]').textContent, '查看中签名单 ›');
  const src = fs.readFileSync(path.join(ROOT, 'renderer/feature-survey.js'), 'utf8');
  assert.ok(src.includes("if (q('msg').dataset.kind === 'warn') { message('', ''); restoreEntry(); }"));
  assert.ok(/sending = false;\n\s+paint\(\); \/\/ 异常退出时/.test(src.replace(/\r\n/g, '\n')));
});

test('AG 复审 r2：改发维护人的题补提后待核实，仍能强制重试；补提失败不算进「已提交」；强制重试已改发题不再改发', () => {
  const { api } = load();
  const done = { 1: { iid: 1 }, 2: { iid: 2 }, 3: { via: 'welink', valid: true }, 4: { iid: 4 }, 5: { iid: 5 } };
  const p = api.planOf(GOOD, done, { 3: { state: 'uncertain' } });
  assert.deepEqual([...p.uncertain], [3], '改发题补提待核实 → 进待核实列表');
  assert.deepEqual([...p.reissue], [], '待核实时不再给补提');
  assert.equal(p.button, '核实待确认的 1 条');
  assert.equal(p.finished, false);
  // 已有 #iid 的题即使残留待核实状态也不再进列表
  assert.deepEqual([...api.planOf(GOOD, { ...done, 3: { iid: 3 } }, { 3: { state: 'uncertain' } }).uncertain], []);
  const src = fs.readFileSync(path.join(ROOT, 'renderer/feature-survey.js'), 'utf8');
  assert.ok(src.includes("const relayedItem = reissue || !!(loadDone()[n] && !loadDone()[n].iid);"));
  assert.ok(src.includes('autoFallbackWelink: !relayedItem'));
  assert.ok(src.includes("const ok = list.filter(n => done[n] && !['reissue-failed', 'uncertain'].includes(status[n]?.state));"), '补提失败不报「已提交」');
  assert.ok(src.includes("const unsure = QUESTIONS.filter(x => !done[x.n]?.iid && status[x.n]?.state === 'uncertain')"), '重开时改发题的待核实也给重试入口');
  assert.ok(src.includes("${why}，${sp('这些内容会公开") && src.includes("${why}。${sp('请填写内容"), '两段之间有标点');
});

test('321 去掉「只显示 3 天」与长期开放：活动期内一直显示；点 × 或 5 题都已提交不再显示；有限期结束后 7 天显示已结束卡、第 8 天不显示；公布名单照旧显示', () => {
  const at = (y, m, d) => new Date(y, m - 1, d, 12);
  const days3 = JSON.stringify(['2026-12-07', '2026-12-08', '2026-12-09']);
  const endedCfg = { end: '2026-12-24', drawDate: '2026-12-25' };
  const cards = opts => load(opts).row.children.filter(c => c.id === 'feature-survey-card');
  // 活动期第 4 个不同日子仍显示（旧规则此时已藏起）
  const s = new Map();
  for (const d of [7, 8, 9]) load({ store: s, now: at(2026, 12, d) });
  assert.equal(cards({ store: s, now: at(2026, 12, 10) }).length, 1, '第 4 天仍显示');
  // 已被 3 天规则藏起的老用户（旧 shownDays 记满 3 天），升级后重新看到
  assert.equal(cards({ store: new Map([['hub:userSurvey5:v2:shownDays', days3]]), now: at(2026, 12, 26) }).length, 1, '旧 shownDays=3 长期开放仍显示');
  // 点过 × 的仍不显示（遵守不打扰，不强行复活）
  assert.equal(cards({ store: new Map([['hub:userSurvey5:v2:dismissed', '1'], ['hub:userSurvey5:v2:shownDays', days3]]), now: at(2026, 12, 26) }).length, 0, '点过 × 不复活');
  // 5 题都已提交成内源 Issue 的不显示；还差 1 题、或有题只改发维护人（可补提）的照常显示
  const all = { 1: { iid: 1 }, 2: { iid: 2 }, 3: { iid: 3 }, 4: { iid: 4 }, 5: { iid: 5 } };
  const doneStore = d => new Map([['hub:userSurvey5:v2:submitted', JSON.stringify(d)]]);
  assert.equal(cards({ store: doneStore(all), now: at(2026, 12, 26) }).length, 0, '5 题全提交不重复打扰');
  assert.equal(cards({ store: doneStore({ ...all, 5: undefined }), now: at(2026, 12, 26) }).length, 1, '还差 1 题照常显示');
  assert.equal(cards({ store: doneStore({ ...all, 3: { via: 'welink', valid: true } }), now: at(2026, 12, 26) }).length, 1, '有题待补提照常显示');
  // 「5 题都已有效提交」与抽奖资格同一把尺子（eligible）：某题判为无效作答、或 #iid 非正数，仍显示
  assert.equal(cards({ store: doneStore({ ...all, 2: { iid: 2, valid: false } }), now: at(2026, 12, 26) }).length, 1, 'valid:false 仍显示');
  assert.equal(cards({ store: doneStore({ ...all, 4: { iid: '0' } }), now: at(2026, 12, 26) }).length, 1, 'iid 非正数仍显示');
  // 默认长期开放：2026-12-26 与 2027-06-01 均显示「长期开放」和可点「去答题 ›」
  for (const d of [at(2026, 12, 26), at(2027, 6, 1)]) {
    const c = cards({ now: d });
    assert.equal(c.length, 1);
    assert.equal(c[0].querySelector('[data-fs="phase"]').textContent, '长期开放');
    assert.deepEqual([c[0].querySelector('[data-fs="go"]').textContent, c[0].querySelector('[data-fs="go"]').disabled], ['去答题 ›', false]);
  }
  // 有限期配置：最后一天（含当天）仍显示「去答题」；结束后 7 天内显示「活动已结束，感谢参与」（置灰），第 8 天起不显示
  const last = cards({ now: at(2026, 12, 24), config: endedCfg });
  assert.equal(last.length, 1, '有限期最后一天含当天');
  assert.equal(last[0].querySelector('[data-fs="go"]').textContent, '去答题 ›');
  for (const d of [25, 31]) {
    const e = cards({ now: at(2026, 12, d), config: endedCfg });
    assert.equal(e.length, 1, `有限期结束后第 ${d - 24} 天显示已结束卡`);
    const go = e[0].querySelector('[data-fs="go"]');
    assert.deepEqual([go.textContent, go.disabled], ['活动已结束，感谢参与', true]);
  }
  assert.equal(cards({ now: at(2027, 1, 1), config: endedCfg }).length, 0, '有限期结束后第 8 天不显示');
  assert.equal(cards({ store: new Map([['hub:userSurvey5:v2:shownDays', days3]]), now: at(2026, 12, 28), config: endedCfg }).length, 1, '旧 shownDays 有限期结束 7 天内仍显示已结束卡');
  assert.equal(cards({ now: at(2026, 12, 6) }).length, 1, '活动开始前照旧显示（原行为）');
  // 公布中签名单后照旧显示名单（已提交 5 题的人也能看到）
  for (const store of [new Map(), doneStore(all)]) {
    const w = cards({ store, now: at(2027, 1, 20), config: { ...endedCfg, winners: ['小明'] } });
    assert.equal(w.length, 1, '有名单照常显示');
    assert.equal(w[0].querySelector('[data-fs="go"]').textContent, '查看中签名单 ›');
  }
  assert.equal(cards({ store: new Map([['hub:userSurvey5:v2:dismissed', '1']]), now: at(2027, 1, 20), config: { ...endedCfg, winners: ['小明'] } }).length, 0, '点过 × 公布名单后也不显示');
  // 旧的天数计数不再写入
  const fresh = new Map();
  load({ store: fresh, now: at(2026, 12, 26) });
  assert.equal(fresh.has('hub:userSurvey5:v2:shownDays'), false, '不再记显示天数');
});

test('321 ChatGPT 会员卡行为不变：仍有自己的 × 收起键，不受调研卡新规则影响', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer/issue-reward.js'), 'utf8');
  assert.ok(src.includes("const KEY = 'hub:issueReward:v1:dismissed';"));
  assert.ok(src.includes("const TITLE = '提 issue 赢 ChatGPT Plus 会员';"));
  assert.doesNotMatch(src, /userSurvey5|shownDays/);
});
