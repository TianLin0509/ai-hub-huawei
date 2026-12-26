'use strict';
// 「AI HUB 用户调研」开奖（scripts/survey-draw.js + core/survey-answer-rules.js）：资格判定、排序、抽签确定性可复算。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const RULES = require('../core/survey-answer-rules.js');
const DRAW = require('../scripts/survey-draw.js');

const ANS = n => `这是第${n}题的真实回答，内容具体，讲了使用场景和改进想法`;
const SHORT_ANS = { 1: '好用', 2: '侧栏太挤', 3: '支持 1M', 4: '同事推荐', 5: '加油' };
let iidSeq = 100;
function userIssues(author, { skip = [], empty = [], short = false, startIid = null, date = '2026-12-10T02:00:00Z' } = {}) {
  if (startIid) iidSeq = startIid;
  return RULES.QUESTIONS.filter(q => !skip.includes(q.n)).map(q => {
    const text = empty.includes(q.n) ? '   \n\t  ' : short ? SHORT_ANS[q.n] : ANS(q.n);
    return {
      iid: iidSeq++, title: RULES.titleFor(q.n, text || '无标题'),
      description: RULES.descriptionFor(q.n, text),
      author: { username: author }, created_at: date,
    };
  });
}

function sample() {
  iidSeq = 100;
  return [
    ...userIssues('zhang'), // 100-104
    ...userIssues('li', { skip: [5] }), // 105-108，缺 1 题
    ...userIssues('wang', { empty: [2] }), // 109-113，第 2 题纯空白
    ...userIssues('zhao', { short: true }), // 114-118，1–4 字自由短反馈也有效
    ...userIssues('early', { date: '2026-12-05T02:00:00Z' }), // 活动前
    { iid: 50, title: '普通 issue', description: 'x', author: { username: 'zhao' } },
    ...userIssues('chen', { date: '2026-12-26T02:00:00Z' }), // 12-26 长期开放后提交
    ...userIssues('sun', { date: '2027-06-01T02:00:00Z' }), // 2027 年长期开放提交
    ...userIssues('zhou'),
    ...userIssues('wu'),
  ];
}

test('资格：5 题均非空（含 1–5 字自由短反馈）、默认长期开放不截断结束日期；手传 end 仍按日期过滤', () => {
  // 默认 end='' 长期开放：12-26 的 chen 与 2027-06-01 的 sun 及自由短反馈 zhao 全部有资格；空白回答 wang 与活动前 early 不计入
  const ever = RULES.eligibleList(sample(), { start: '2026-12-07', end: '' });
  assert.deepEqual(ever.map(e => e.author), ['zhang', 'zhao', 'chen', 'sun', 'zhou', 'wu']);
  assert.equal(ever[0].firstIid, 100);
  assert.deepEqual(ever[0].iids, [100, 101, 102, 103, 104]);
  // 手传 end='2026-12-24' 时依然按日期截断（chen 与 sun 被过滤）
  const cut = RULES.eligibleList(sample(), { start: '2026-12-07', end: '2026-12-24' });
  assert.deepEqual(cut.map(e => e.author), ['zhang', 'zhao', 'zhou', 'wu']);
});

test('同一人同一题提交多次，取最早一条，仍只算 1 次资格', () => {
  iidSeq = 10;
  const list = [...userIssues('a'), ...userIssues('a')];
  const el = RULES.eligibleList(list);
  assert.equal(el.length, 1);
  assert.deepEqual(el[0].iids, [10, 11, 12, 13, 14]);
});

test('抽签确定性：同一名单同一种子结果相同；第 k 轮 = SHA-256("种子#k") mod 剩余人数，可手工复算', () => {
  const el = RULES.eligibleList(sample(), { start: '2026-12-07', end: '' });
  const a = RULES.draw(el, 3412.5, 5);
  const b = RULES.draw(el, '3412.50', 5);
  assert.deepEqual(a, b, '3412.5 与 "3412.50" 规范化后一致');
  assert.equal(a.seed, '3412.50');
  assert.equal(a.winners.length, 5);
  assert.equal(new Set(a.winners.map(w => w.author)).size, 5, '不重复中签');
  // 手工复算
  const pool = el.map(e => e.author);
  for (const w of a.winners) {
    const h = crypto.createHash('sha256').update(`3412.50#${w.round}`).digest('hex');
    const idx = Number(BigInt('0x' + h) % BigInt(pool.length));
    assert.equal(pool[idx], w.author, `第 ${w.round} 轮`);
    pool.splice(idx, 1);
  }
  assert.notDeepEqual(RULES.draw(el, 3412.51, 5).winners.map(w => w.author), a.winners.map(w => w.author), '种子变了结果会变（本样例）');
  // 人数少于名额：全部中签
  assert.equal(RULES.draw(el.slice(0, 2), 3000, 5).winners.length, 2);
  assert.throws(() => RULES.draw(el, 'abc', 5), /种子不是数字/);
});

test('命令行：读 Issue JSON 与种子，默认长期开放不打印空日期，支持手传 --end 截断，两次运行结果一致', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'survey-draw-'));
  try {
    const file = path.join(dir, 'issues.json');
    fs.writeFileSync(file, JSON.stringify({ issues: sample() }));
    const run = (extra = []) => execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'survey-draw.js'), '--issues', file, '--seed', '3412.5', ...extra], { encoding: 'utf8', windowsHide: true });
    const out1 = JSON.parse(run(['--json']));
    assert.equal(out1.eligible.length, 6);
    assert.equal(out1.winners.length, 5);
    assert.equal(out1.start, '2026-12-07');
    assert.equal(out1.end, '');
    assert.deepEqual(out1, JSON.parse(run(['--json'])));
    // 长期开放文本输出无畸形空日期拼接
    const text = DRAW.formatText(DRAW.runDraw(sample(), { seed: 3412.5 }));
    assert.match(text, /活动期：2026-12-07 起（长期开放）；名额 5；种子 3412\.50/);
    assert.doesNotMatch(text, /至\s*；/);
    assert.match(text, /资格名单（6 人/);
    assert.match(text, /SHA-256\("3412\.50#1"\)/);
    // 手传 --end 2026-12-24 过滤后续日期，且文本输出起止日期正常
    const cutJson = JSON.parse(run(['--end', '2026-12-24', '--json']));
    assert.equal(cutJson.end, '2026-12-24');
    assert.deepEqual(cutJson.eligible.map(e => e.author), ['zhang', 'zhao', 'zhou', 'wu']);
    const cutText = run(['--end', '2026-12-24']);
    assert.match(cutText, /活动期：2026-12-07 至 2026-12-24；名额 5；种子 3412\.50/);
    // 兼容空 start/end
    assert.match(DRAW.formatText({ start: '', end: '', seats: 5, seed: '3412.50', eligible: [], winners: [] }), /活动期：长期开放；名额 5；种子 3412\.50/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('审查 P2-4/5：种子为空或非数字直接报错；认题同时核对正文来源标记，手写前缀冒充不算', () => {
  for (const bad of ['', '  ', null, undefined, 'abc', '-1', '1e3']) assert.throws(() => RULES.normalizeSeed(bad), /种子不是数字/, String(bad));
  assert.equal(RULES.normalizeSeed('3412.5'), '3412.50');
  const good = { title: RULES.titleFor(2, ANS(2)), description: RULES.descriptionFor(2, ANS(2)), iid: 9, author: { username: 'a' } };
  assert.equal(RULES.parseIssue(good).n, 2);
  assert.equal(RULES.parseIssue({ ...good, description: ANS(2) }), null, '没有来源标记');
  assert.equal(RULES.parseIssue({ ...good, description: RULES.descriptionFor(3, ANS(2)) }), null, '标记题号与标题前缀不一致');
  // 命令行空种子返回用法错误
  assert.equal(DRAW.main(['--issues', 'x.json', '--seed', '']), 2);
});

test('Antigravity 复审：author 是空对象时不变成「[object Object]」', () => {
  const it = RULES.parseIssue({ title: RULES.titleFor(1, ANS(1)), description: RULES.descriptionFor(1, ANS(1)), iid: 3, author: {} });
  assert.equal(it.author, '');
  assert.equal(RULES.parseIssue({ title: RULES.titleFor(1, ANS(1)), description: RULES.descriptionFor(1, ANS(1)), iid: 3, author: 'li' }).author, 'li');
});
