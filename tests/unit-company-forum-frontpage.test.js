'use strict';
// 帖子页「今日看点」头版（第 1 期）：头条选题、今日数字、日期抽取、徽标对比、整版与复制文字。全部用固定样例数据。
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../core/company-forum/frontpage');

const at = (day, hh = 9) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d, hh).getTime(); };
const post = (rank, title, extra = {}) => ({ rank, title, url: `https://forum.corp.example/p/${encodeURIComponent(title)}`, views: null, replies: null, ...extra });
const doc = (title, day, extra = {}) => ({ title, url: `https://docs.corp.example/d/${encodeURIComponent(title)}`, time: at(day), board: '示例部', ...extra });
function snap(day, { jx = [], click = [], reply = [], policy = [], corporate = [], bulletins = [] } = {}) {
  return { day, at: at(day), sites: [
    { id: 'jx', name: '稼先社区', short: '稼先', ok: true, lists: [{ key: 'hot', label: '热点', posts: jx }] },
    { id: 'xinsheng', name: '心声社区', short: '心声', ok: true, lists: [{ key: 'click', label: '24小时点击', posts: click }, { key: 'reply', label: '24小时回复', posts: reply }] },
    { id: 'w3', name: '公司发文', short: '发文', ok: true, lists: [{ key: 'policy', label: '政策讲话', posts: policy }, { key: 'corporate', label: '公司文件', posts: corporate }, { key: 'bulletins', label: '公告', posts: bulletins }] },
  ] };
}

test('头条：有回复数时取全站回复最多的帖，副标题只写可数事实', () => {
  const s = snap('2026-12-11', { jx: [post(1, '食堂新窗口试营业', { replies: 40, views: 900 }), post(2, '年度技术大会议程', { replies: 120, views: 3000 })], click: [post(1, '园区班车调整')] });
  const lead = F.pickLead(s, { days: [], snaps: {} });
  assert.equal(lead.title, '年度技术大会议程');
  assert.deepEqual(lead.facts, ['在榜第 1 天', '阅读 3000', '回复 120', '稼先·热点']);
  assert.equal(lead.rule, 'replies');
});

test('头条：都没有回复数时按跨榜出现、连续在榜天数、名次排；任免标题不选', () => {
  const y = snap('2026-12-10', { click: [post(1, '老话题'), post(2, '园区班车调整')] });
  const t = snap('2026-12-11', { click: [post(1, '关于任命示例同志职务的通知'), post(2, '新话题'), post(3, '老话题'), post(4, '园区班车调整')], reply: [post(1, '老话题'), post(2, '新话题')] });
  // 「新话题」「老话题」都跨两个榜；老话题昨天也在榜，连续 2 天胜出。
  const lead = F.pickLead(t, { days: ['2026-12-10'], snaps: { '2026-12-10': y } });
  assert.equal(lead.title, '老话题');
  assert.equal(lead.days, 2);
  assert.equal(lead.rule, 'cross');
  assert.ok(!lead.facts.some(x => x.startsWith('回复')));
});

test('头条：论坛榜单全空时不出头条', () => {
  assert.equal(F.pickLead(snap('2026-12-11', { policy: [doc('讲话一', '2026-12-11')] }), { days: [], snaps: {} }), null);
});

test('日期抽取：中文月日、数字月日 + 截止 / 起，算剩余天数', () => {
  const r = F.extractDates('关于年度报名的通知：12 月 15 日起开放，12-18 截止，请于 2027 年 1 月 5 日前提交材料。附件 3-4 人一组。', '2026-12-11');
  const byDate = Object.fromEntries(r.map(x => [x.date, x]));
  assert.equal(byDate['2026-12-15'].kind, 'start');
  assert.equal(byDate['2026-12-15'].left, 4);
  assert.equal(byDate['2026-12-18'].kind, 'deadline');
  assert.equal(byDate['2027-01-05'].kind, 'deadline');
  assert.equal(byDate['2027-01-05'].left, 25);
  assert.equal(r.length, 3, '「3-4 人」后面没有截止 / 起，不算日期');
});

test('日期抽取：过去的日子、太远的日子、非法日期都丢掉；跨年自动推到明年', () => {
  assert.deepEqual(F.extractDates('12 月 1 日召开', '2026-12-11'), []);
  assert.deepEqual(F.extractDates('2 月 30 日截止', '2026-12-11'), []);
  assert.deepEqual(F.extractDates('6 月 1 日起施行', '2026-12-11'), []);
  const r = F.extractDates('1 月 8 日截止', '2026-12-28');
  assert.equal(r[0].date, '2027-01-08');
  assert.equal(r[0].left, 11);
});

test('别错过：按日期排，标「N 天后 / 还剩 N 天」，命中关注词标与你有关；任免发文不进', () => {
  const s = snap('2026-12-11', { corporate: [doc('年度评优 12 月 20 日截止', '2026-12-11'), doc('新版报销流程 12 月 15 日起施行', '2026-12-10', { abstract: '适用于示例产品线全体员工' }), doc('关于示例同志任职的通知 12 月 12 日起', '2026-12-11')] });
  const due = F.deadlines('2026-12-11', { days: [], snaps: { '2026-12-11': s } }, ['示例产品线']);
  assert.deepEqual(due.map(x => [x.date, x.label, x.me]), [['2026-12-15', '4 天后', true], ['2026-12-20', '还剩 9 天', false]]);
});

test('榜单速览徽标：新 / ↑N / ↓N / 连续在榜 N 天，对比上一份存档', () => {
  const d9 = snap('2026-12-09', { jx: [post(1, 'B 帖')] });
  const d10 = snap('2026-12-10', { jx: [post(1, '甲帖'), post(2, 'C 帖'), post(3, 'B 帖')] });
  const d11 = snap('2026-12-11', { jx: [post(1, 'B 帖'), post(2, 'D 帖'), post(3, '甲帖')] });
  const b = F.boards('2026-12-11', { days: ['2026-12-09', '2026-12-10'], snaps: { '2026-12-09': d9, '2026-12-10': d10, '2026-12-11': d11 } });
  const jx = b.lists.find(x => x.site === 'jx');
  const badges = Object.fromEntries(jx.rows.map(r => [r.title, r.badges.map(x => x.text)]));
  assert.deepEqual(badges['B 帖'], ['↑2', '连续在榜 3 天']);
  assert.deepEqual(badges['D 帖'], ['新']);
  assert.deepEqual(badges['甲帖'], ['↓2', '连续在榜 2 天']);
  // 心声两个榜当天为空，不出空榜。
  assert.equal(b.lists.length, 1);
});

test('榜单速览：没有前一份存档时不出徽标（不假装是新的）', () => {
  const b = F.boards('2026-12-11', { days: [], snaps: { '2026-12-11': snap('2026-12-11', { jx: [post(1, '甲帖')] }) } });
  assert.deepEqual(b.lists[0].rows[0].badges, []);
  assert.equal(b.compared, false);
});

test('今日数字：存档不够上月同期时写「存档满 X 天后出现」，其余照算；反差最大的当大数字', () => {
  const d10 = snap('2026-12-10', { corporate: [doc('通知甲', '2026-12-10')], policy: [doc('讲话一 示例产品线', '2026-12-08')] });
  const d11 = snap('2026-12-11', { corporate: [doc('通知乙', '2026-12-11'), doc('通知丙', '2026-12-11'), doc('通知丁', '2026-12-11'), doc('通知甲', '2026-12-10')], policy: [doc('讲话二', '2026-12-11', { excerpt: '示例产品线要……示例产品线还要……示例产品线' }), doc('讲话一 示例产品线', '2026-12-08')] });
  const n = F.numbers('2026-12-11', { days: ['2026-12-10'], snaps: { '2026-12-10': d10, '2026-12-11': d11 } }, ['示例产品线']);
  const by = Object.fromEntries(n.items.map(x => [x.key, x]));
  assert.equal(by.appoint.pending, true);
  assert.match(by.appoint.text, /存档满 41 天后出现（现有 2 天）/);
  assert.equal(by.docs.value, 4, '今天发布的 3 篇通知 + 1 篇讲话');
  assert.equal(by.docs.prev, 1);
  assert.equal(by.speech.value, 3);
  assert.equal(by.speech.prev, 1);
  assert.equal(n.big, 'docs', '4 vs 1 反差 3 倍，大于 3 vs 1 的 2 倍');
});

test('今日数字：存档够长时任免按月对比，只给份数和部门数', () => {
  const snaps = {};
  const days = [];
  for (let t = at('2026-11-01'); t <= at('2026-12-11'); t += 86400000) days.push(F.dayKey(t));
  for (const k of days) snaps[k] = snap(k, {});
  snaps['2026-11-05'] = snap('2026-11-05', { corporate: [doc('关于甲同志任职的通知', '2026-11-05', { board: '一部' })] });
  snaps['2026-11-20'] = snap('2026-11-20', { corporate: [doc('关于乙同志任职的通知', '2026-11-20', { board: '一部' })] });
  snaps['2026-12-03'] = snap('2026-12-03', { corporate: [doc('关于丙同志任职的通知', '2026-12-03', { board: '一部' }), doc('关于丁同志免职的通知', '2026-12-03', { board: '二部' })] });
  const today = days.pop();
  const n = F.numbers(today, { days, snaps }, []);
  const ap = n.items.find(x => x.key === 'appoint');
  assert.equal(ap.value, 2);
  assert.equal(ap.prev, 1, '上月同期 = 11-01~11-11，只有 11-05 那份');
  assert.equal(ap.text, '本月任免通知 2 份，涉及 2 个部门；上月同期 1 份');
  assert.ok(!/甲|乙|丙|丁/.test(JSON.stringify(n)), '任免标题（含人名）不进头版');
});

test('整版：期号 = 有看点的存档天数，目录、读完分钟、往期指针；复制文字不带正文摘录', () => {
  const d9 = snap('2026-12-09', { jx: [post(1, '甲帖')] });
  const empty = { day: '2026-12-10', sites: [{ id: 'jx', ok: false, lists: [] }] };
  const d11 = snap('2026-12-11', { jx: [post(1, '甲帖', { replies: 5, views: 50, excerpt: '这是正文原话，不能进复制文字' })], corporate: [doc('年度评优 12 月 20 日截止', '2026-12-11')] });
  const snapshots = { '2026-12-09': d9, '2026-12-10': empty, '2026-12-11': d11 };
  const page = F.buildFrontPage({ day: '2026-12-11', snapshots, issueDays: ['2026-12-09', '2026-12-11'], watchWords: ['评优', '评优', ''] });
  assert.equal(page.issue, 2);
  assert.equal(page.prevIssue, '2026-12-09');
  assert.equal(page.nextIssue, null);
  assert.equal(page.weekday, '星期五');
  assert.equal(page.readCount, 1);
  assert.deepEqual(page.watchWords, ['评优']);
  assert.deepEqual(page.toc, { lead: 1, shen: 0, official: 0, numbers: 1, todo: 1, mine: ['评优'] });
  assert.equal(page.deadlines[0].me, true);
  assert.ok(page.minutes >= 1);
  const text = F.copyText(page);
  assert.match(text, /^今日看点 第 2 期 · 2026 年 12 月 11 日 星期五/);
  assert.match(text, /【头条】甲帖/);
  assert.ok(!text.includes('正文原话'));
  const old = F.buildFrontPage({ day: '2026-12-09', snapshots, issueDays: ['2026-12-09', '2026-12-11'] });
  assert.equal(old.issue, 1);
  assert.equal(old.prevIssue, null);
  assert.equal(old.nextIssue, '2026-12-11');
  assert.equal(F.buildFrontPage({ day: '2026-12-10', snapshots }), null, '没抓到内容的日子不出头版');
});

test('连续看了 N 天：周末没打开不算断，工作日漏一天就断', () => {
  // 2026-12-11 周五；12-05/06 是周末。
  assert.equal(F.readStreak(['2026-12-04', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'], '2026-12-11'), 6);
  assert.equal(F.readStreak(['2026-12-04', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'], '2026-12-11'), 4);
  assert.equal(F.readStreak([], '2026-12-11'), 0);
});

test('任免识别：常见写法都认出来，不进任何栏目、不进复制文字（复审 P1-4）', () => {
  const titles = ['关于调整示例甲同志职务的通知', '关于示例乙同志调任的通知', '示例丙兼任示例部部长', '关于拟任示例丁同志的公示', '关于解聘示例戊的决定', '示例部人事调整通知', '关于聘任示例己的通知', '关于免去示例庚职务的通知', '示例辛试用期满转正的通知'];
  for (const t of titles) assert.ok(F.isAppoint({ title: t }), t);
  assert.ok(!F.isAppoint({ title: '关于调整园区班车时刻的通知' }));
  const d11 = snap('2026-12-11', { corporate: titles.map((t, i) => doc(t + ' 12 月 20 日前报到', '2026-12-11', { url: 'u' + i })), jx: titles.map((t, i) => post(i + 1, t, { replies: 99 })) });
  const page = F.buildFrontPage({ day: '2026-12-11', snapshots: { '2026-12-11': d11 }, issueDays: ['2026-12-11'] });
  const shown = JSON.stringify([page.lead, page.deadlines, page.boards]) + F.copyText(page);
  assert.ok(!/示例[甲乙丙丁戊己庚辛]/.test(shown), shown);
});

test('头版不展示正文摘录；复制文字不带关注词（复审 P1-4）', () => {
  const d11 = snap('2026-12-11', { jx: [post(1, '甲帖', { replies: 5, excerpt: '摘录里有人名示例甲' })],
    policy: [doc('讲话二', '2026-12-11', { excerpt: '示例设计部要……示例设计部' }), doc('讲话一', '2026-12-08', { excerpt: '示例设计部' })], corporate: [doc('示例设计部评优 12 月 20 日截止', '2026-12-11')] });
  const page = F.buildFrontPage({ day: '2026-12-11', snapshots: { '2026-12-11': d11 }, issueDays: ['2026-12-11'], watchWords: ['示例设计部'] });
  assert.ok(!JSON.stringify(page).includes('示例甲'));
  assert.equal(page.lead.excerpt, undefined);
  assert.ok(page.numbers.items.some(x => x.key === 'speech'));
  const text = F.copyText(page);
  assert.ok(!text.includes('示例设计部要'), text);
  assert.ok(!/「示例设计部」|与你有关/.test(text), text);
  assert.match(text, /提到关注词 2 次/);
});

test('别错过：发文自己的发布日不算截止日，不误标「今天」（复审 P2-2）', () => {
  const d11 = snap('2026-12-11', { corporate: [doc('年终总结安排', '2026-12-11', { excerpt: '2026 年 12 月 11 日 示例部印发。请于 12 月 25 日前提交。' })] });
  const page = F.buildFrontPage({ day: '2026-12-11', snapshots: { '2026-12-11': d11 }, issueDays: ['2026-12-11'] });
  assert.equal(page.deadlines.length, 1);
  assert.equal(page.deadlines[0].date, '2026-12-25');
  assert.equal(page.deadlines[0].label, '还剩 14 天');
  assert.equal(F.extractDates('12 月 11 日 发布', '2026-12-11').length, 0, '今天的日期没有截止 / 起之类的词不算');
  assert.equal(F.extractDates('12 月 11 日截止', '2026-12-11')[0].left, 0);
});

test('今日数字：没有发布时间的任免文按第一次出现的日子计，不跨天漂移（复审 P2-2）', () => {
  // 11-05 第一次看到，12-11 仍在榜：应算上月同期（11-01~11-11），不算本月。
  const appoint = { title: '关于任命示例甲的通知', url: 'https://docs.corp.example/a1', board: '示例部' };
  const snaps = {};
  const days = [];
  for (let i = 0; i <= 41; i++) { const d = F.dayKey(at('2026-11-01') + i * 86400000); if (d > '2026-12-11') break; snaps[d] = snap(d, { corporate: [doc('日常通知 ' + d, d)].concat(d >= '2026-11-05' ? [{ ...appoint }] : []) }); days.push(d); }
  const today = days.pop();
  const n = F.numbers(today, { days, snaps }, []);
  const a = n.items.find(x => x.key === 'appoint');
  assert.equal(a.value, 0, JSON.stringify(a));
  assert.equal(a.prev, 1);
});

// ---------- 存档保留与升级迁移（真实 service，隔离临时数据目录） ----------
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { CompanyForum, DEFAULT_SETTINGS } = require('../core/company-forum/service');
function forum(t, now = at('2026-12-11', 10)) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-frontpage-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const f = new CompanyForum({ dataDir, now: () => now, accountEmail: () => 'user@corp.example', noTimer: true, noCollect: true });
  return { f, dataDir };
}
const seedDays = (f, days) => { for (const d of days) f.write(`forum-${d}.json`, snap(d, { jx: [post(1, `${d} 的帖`)] })); };
const offset = n => F.dayKey(at('2026-12-11') - n * 86400000);

test('存档保留：默认 365 天；旧版设置（没有这一项、只留 7 天时的存档）升级后一份不删', async t => {
  const { f } = forum(t);
  assert.equal(DEFAULT_SETTINGS.keepDays, 365);
  f.write('settings.json', { enabled: true, syncTime: '08:30', perList: 20 });
  seedDays(f, [0, 3, 6, 8, 20, 200].map(offset));
  await f.prune();
  assert.equal(f.settings().keepDays, 365);
  assert.equal((await f.archiveDays()).length, 6);
});

test('存档保留：改成 30 天立即删掉更旧的；永久（0）不删；非法值一律拒绝、原值不动、不删档（复审 P1-1）', async t => {
  const { f } = forum(t);
  seedDays(f, [0, 10, 29, 31, 400].map(offset));
  f.setSettings({ keepDays: 30 }); await f.pruning;
  assert.deepEqual(await f.archiveDays(), [offset(29), offset(10), offset(0)]);
  seedDays(f, [400].map(offset));
  f.setSettings({ keepDays: 0 }); await f.pruning;
  await f.prune();
  assert.equal((await f.archiveDays()).length, 4);
  for (const bad of [true, false, null, '', -1, 3, 6.5, 3651, 99999, '30天', [30], {}, NaN]) {
    assert.throws(() => f.setSettings({ keepDays: bad, perList: 9 }), /保留天数/, `keepDays=${JSON.stringify(bad)} 应被拒绝`);
  }
  assert.equal(f.settings().keepDays, 0, '拒绝后保持原值');
  assert.notEqual(f.settings().perList, 9, '整次设置都不写');
  assert.equal((await f.archiveDays()).length, 4, '非法入参不触发清理');
  assert.equal(f.setSettings({ keepDays: '90' }).keepDays, 90);
  assert.equal(f.setSettings({ keepDays: 7 }).keepDays, 7);
  await f.pruning;
});

test('关注词与日期入参校验：非法就拒绝，已有的不清空（复审 P1-1）', async t => {
  const { f } = forum(t);
  seedDays(f, ['2026-12-11']);
  f.setWatchWords(['年终']);
  for (const bad of [undefined, null, '年终', 5, { a: 1 }, [{ a: 1 }], ['ok', 3], [null]]) assert.throws(() => f.setWatchWords(bad), /关注词/);
  assert.deepEqual(f.watchWords(), ['年终']);
  assert.deepEqual(f.setWatchWords(['  ' + '长'.repeat(40) + ' ', '']), ['长'.repeat(30)]);
  for (const bad of ['2026-1-1', '../x', '2026-12-11x', 20261211, {}]) await assert.rejects(f.frontpage(bad), /日期格式/);
  assert.equal((await f.frontpage(null)).page.day, '2026-12-11');
});

test('IPC：set-settings 非法保留天数返回失败且不删档；frontpage 一次调用里记「今天看过」', async t => {
  const { f } = forum(t);
  seedDays(f, [0, 10, 40].map(offset));
  const handlers = {};
  require('../main/ipc/company-forum-handlers').registerCompanyForumIpc({ handle: (n, fn) => { handlers[n] = fn; } }, f, {});
  const bad = await handlers['company-forum:set-settings']({}, { keepDays: true });
  assert.equal(bad.ok, false);
  assert.equal((await f.archiveDays()).length, 3);
  const ok = await handlers['company-forum:set-settings']({}, { keepDays: 30 });
  assert.equal(ok.settings.keepDays, 30);
  assert.equal((await f.archiveDays()).length, 2, '等删完才返回');
  assert.equal((await handlers['company-forum:frontpage']({}, { day: '<x>' })).ok, false);
  assert.equal((await handlers['company-forum:set-watch-words']({}, { words: 'abc' })).ok, false);
  const r = await handlers['company-forum:frontpage']({}, { day: '', markRead: true });
  assert.equal(r.page.day, '2026-12-11');
  assert.equal(r.streak, 1);
  assert.deepEqual(f.state().readDays, ['2026-12-11']);
});

test('头版接口：期号跳过没内容的日子，翻往期；关注词首次自动带部门、可改；打开记连续天数', async t => {
  const { f, dataDir } = forum(t);
  fs.mkdirSync(path.join(dataDir, 'community'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'community', 'department.json'), JSON.stringify({ d: '2026-12-11', dpt: '示例设计部, 示例BG' }));
  seedDays(f, ['2026-12-09', '2026-12-11']);
  f.write('forum-2026-12-10.json', { day: '2026-12-10', sites: [{ id: 'jx', ok: false, lists: [] }] });
  const r = await f.frontpage('');
  assert.deepEqual(r.issueDays, ['2026-12-09', '2026-12-11']);
  assert.equal(r.page.day, '2026-12-11');
  assert.equal(r.page.issue, 2);
  assert.equal(r.page.prevIssue, '2026-12-09');
  assert.deepEqual(r.watchWords, ['示例设计部']);
  assert.equal((await f.frontpage('2026-12-09')).page.issue, 1);
  assert.equal((await f.frontpage('2026-12-10')).page.day, '2026-12-11', '没内容的日子落到最新一期');
  assert.deepEqual(f.setWatchWords([' 年终 ', '年终', '', '示例设计部']), ['年终', '示例设计部']);
  assert.deepEqual((await f.frontpage('')).watchWords, ['年终', '示例设计部']);
  f.markRead('2026-12-10'); f.markRead();
  assert.equal((await f.frontpage('')).streak, 2);
  assert.deepEqual(await f.issueDays(), ['2026-12-09', '2026-12-11']);
  // 存档变了（新写一天）：缓存作废，期号跟着变。
  const v = f.archiveVer;
  seedDays(f, ['2026-12-10']);
  assert.ok(f.archiveVer > v);
  assert.equal((await f.frontpage('')).page.issue, 3);
});

test('期号索引文件坏了（null、数组、乱码）就重建，不崩（复审 P2-2）', async t => {
  for (const bad of ['null', '[]', '{"2026-12-11":null}', '乱码{']) {
    const { f } = forum(t);
    seedDays(f, ['2026-12-10', '2026-12-11']);
    fs.mkdirSync(f.dir, { recursive: true });
    fs.writeFileSync(f.file('frontpage-index.json'), bad);
    assert.deepEqual((await f.frontpage('')).issueDays, ['2026-12-10', '2026-12-11'], bad);
    const idx = JSON.parse(fs.readFileSync(f.file('frontpage-index.json'), 'utf8'));
    assert.equal(idx['2026-12-11'].c, true);
  }
});

test('删档时某个文件删不掉，跳过它接着删别的（复审 P3）', async t => {
  const { f } = forum(t);
  seedDays(f, [0, 40, 50].map(offset));
  f.write('settings.json', { keepDays: 30 });
  const real = fs.promises.unlink;
  t.after(() => { fs.promises.unlink = real; });
  fs.promises.unlink = async p => { if (p.includes(offset(40))) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return real(p); };
  assert.equal(await f.prune(), 1);
  assert.deepEqual(await f.archiveDays(), [offset(40), offset(0)]);
});

test('markRead 最多返回 400 天', t => {
  const { f } = forum(t);
  f.saveState({ readDays: Array.from({ length: 450 }, (_, i) => offset(i + 1)).sort() });
  assert.equal(f.markRead().length, 400);
});

test('性能：365 天存档（每天约 200KB，比审查的 87KB 更重）冷开 <150ms、翻页 <50ms（有索引文件时）', async t => {
  const { f, dataDir } = forum(t);
  const big = d => { const s = snap(d, { jx: Array.from({ length: 20 }, (_, i) => post(i + 1, `${d} 帖 ${i}`, { replies: i, views: 100 * i, excerpt: '示例正文。'.repeat(700) })) }); return s; };
  fs.mkdirSync(f.dir, { recursive: true });
  for (let i = 0; i < 365; i++) { const d = offset(i); fs.writeFileSync(f.file(`forum-${d}.json`), JSON.stringify(big(d))); }
  const size = fs.statSync(f.file(`forum-${offset(0)}.json`)).size;
  // 第一次（升级后从没建过索引）：要把一年的存档各读一遍，记下来备查。
  let t0 = process.hrtime.bigint();
  await f.frontpage('');
  const firstMs = Number(process.hrtime.bigint() - t0) / 1e6;
  // 冷开 = Hub 重启（新的 service 实例，内存缓存空，索引文件在）。
  const g = new CompanyForum({ dataDir, now: f.now, accountEmail: () => 'user@corp.example', noTimer: true, noCollect: true });
  t0 = process.hrtime.bigint();
  const r = await g.frontpage('', { markRead: true });
  const coldMs = Number(process.hrtime.bigint() - t0) / 1e6;
  t0 = process.hrtime.bigint();
  await g.frontpage(r.page.prevIssue);
  const flipMs = Number(process.hrtime.bigint() - t0) / 1e6;
  t0 = process.hrtime.bigint();
  await g.frontpage('');
  const backMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const line = `[perf] 单天 ${Math.round(size / 1024)}KB ×365：首次建索引 ${firstMs.toFixed(0)}ms，冷开 ${coldMs.toFixed(1)}ms，翻到前一期 ${flipMs.toFixed(1)}ms，翻回今天 ${backMs.toFixed(1)}ms`;
  console.log(line);
  if (process.env.FP_PERF_OUT) fs.appendFileSync(process.env.FP_PERF_OUT, line + '\n');
  assert.ok(coldMs < 150, line);
  assert.ok(flipMs < 50, line);
});

test('头版接口：一份存档都没有时返回空版面，不报错', async t => {
  const { f } = forum(t);
  const r = await f.frontpage('');
  assert.equal(r.page, null);
  assert.deepEqual(r.issueDays, []);
  assert.deepEqual(r.watchWords, [], '没查到部门就空着');
});
