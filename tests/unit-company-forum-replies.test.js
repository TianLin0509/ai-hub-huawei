'use strict';
// 帖子页「今日看点」头版第 2 期：跟帖取数脱敏、神评、吵架现场归派计数、官方说标题匹配、情绪占比、模型结果核对、整版与复制文字。全部用虚构样例。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const R = require('../core/company-forum/replies');
const F = require('../core/company-forum/frontpage');
const M = require('../core/company-forum/summary');
const { CompanyForum } = require('../core/company-forum/service');

const DAY = '2026-12-11';
const at = (day, hh = 9) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d, hh).getTime(); };
const NAME = '示例马甲甲';
const REAL = '示例实名乙';
const xsRaw = (floor, like, text, extra = {}) => ({ commentId: 'c' + floor, floor, likeCount: like, createTime: at(DAY, 9) + floor, content: text, maskId: 'm' + floor, maskName: NAME, faceUrl: 'https://img.example/face.png', isOwner: false,
  commentReplyList: { page: { pageSize: 10, totalRows: 1 }, list: [{ commentReplyId: 'r' + floor, maskName: NAME, createTime: at(DAY, 10), content: `回复 ${NAME}：同意楼上`, likeCount: 2 }] }, ...extra });
const jxRaw = (floor, like, html, extra = {}) => ({ id: 'j' + floor, floor, upvoteCount: like, createTime: `${DAY} 09:${String(floor).padStart(2, '0')}:00`, content: html, userId: 'u1', creatorName: REAL, login: 'x00000000', replys: [{ id: 'jr', upvoteCount: 1, createTime: `${DAY} 10:00:00`, content: `<p>@${REAL} 说得对</p>`, creatorName: REAL, toUser: REAL }], ...extra });

test('脱敏：只留正文、赞、楼层、时间；点名、回复某人的跟帖和楼中楼整条丢掉并记略过条数；人名字段一个不带', () => {
  const a = R.slimXs(xsRaw(3, 48, '这事得分两头看，先试点'));
  assert.deepEqual(Object.keys(a).sort(), ['d', 'f', 'l', 's', 't', 'x']);
  assert.equal(a.x, '这事得分两头看，先试点', '存的是原文，中文标点不变');
  assert.equal(a.s.length, 0); assert.equal(a.d, 1, '「回复 某某：」的楼中楼整条略过');
  assert.deepEqual(R.slimXs(xsRaw(4, 9, `@${NAME} 这事得分两头看`)), { drop: 1 }, '点名的跟帖整条丢');
  const b = R.slimJx(jxRaw(5, 2, '<p>先把排风装上再说</p>'));
  assert.equal(b.x, '先把排风装上再说', '只拆最外层一个 <p>');
  assert.deepEqual(R.slimJx(jxRaw(6, 2, '<div><p>先把排风装上&nbsp;再说</p><img src="x.png"></div>')), { drop: 1 }, '里面还有标签、实体就丢');
  assert.equal(b.s.length, 0); assert.equal(b.d, 1);
  assert.ok(!JSON.stringify([a, b]).includes(NAME) && !JSON.stringify([a, b]).includes(REAL) && !JSON.stringify(b).includes('x00000000'));
  assert.equal(R.slimJx({ ...jxRaw(6, 1, 'x'), isHidden: true }), null, '隐藏的跟帖不要');
});

test('取数脚本在页面里跑：心声按最热取 1 页、稼先翻页后本地按赞排、发文只要正文；落盘的存档里没有任何人名字段', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-replies-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, body: init.body ? JSON.parse(init.body) : null, headers: init.headers || {} });
    let data;
    if (url.includes('/comments/list')) data = { status: '0', data: { page: { totalRows: 3 }, list: [xsRaw(1, 48, '自由最重要'), xsRaw(2, 16, '味道太大了'), xsRaw(3, 0, '围观')] } };
    else if (url.includes('/comment/root')) data = { status: 'success', result: { totalCount: 2, comments: [jxRaw(1, 1, '<p>一般</p>'), jxRaw(2, 9, '<p>最赞的一条</p>')] } };
    else if (url.includes('/docDetail/auth/')) data = { data: { docAttribute: { content: '<p>一、质量是主线。</p><p>二、示例产品线明年按项目逐个闭环。</p>' } } };
    return { text: async () => JSON.stringify(data) };
  };
  const run = async script => vm.runInNewContext(script, { fetch, window: {}, AbortController, clearTimeout, document: { cookie: 'XSRF-TOKEN=tok1; x-csrf-token=tok2' }, setTimeout, JSON, Date, Math, Number, String, Array, encodeURIComponent, decodeURIComponent, Promise });
  const browser = { query: async ({ script }) => ({ ok: true, value: await run(script) }) };
  const f = new CompanyForum({ dataDir, now: () => at(DAY, 9), accountEmail: () => 'user@corp.example', noTimer: true, noCollect: true, edgeBrowser: browser });
  const snap = { day: DAY, sites: [
    { id: 'xinsheng', ok: true, base: 'https://xs.example', lists: [{ key: 'click', label: '24小时点击', posts: [{ rank: 1, title: '园区窗口之争', url: 'https://xs.example/next/detail/#/index?uuid=u-1' }] }] },
    { id: 'jx', ok: true, base: 'https://jx.example', lists: [{ key: 'hot', label: '热点', posts: [{ rank: 1, title: '排风怎么装', id: 'p77', url: 'https://jx.example/x' }] }] },
    { id: 'w3', ok: true, base: 'https://w3.example', lists: [{ key: 'policy', label: '政策讲话', posts: [{ rank: 1, title: '把确定性的事情做扎实', url: 'https://w3.example/viewDoc.do?did=5001&cata=9' }] }] },
  ] };
  const file = await f.fetchReplies(snap);
  const xs = calls.find(c => c.url.includes('/comments/list'));
  assert.equal(xs.body.sortBy, 3); assert.equal(xs.body.pageParam.pageSize, 100); assert.equal(xs.body.uuid, 'u-1'); assert.equal(xs.headers['X-XSRF-TOKEN'], 'tok1');
  const jx = calls.find(c => c.url.includes('/comment/root'));
  assert.equal(jx.body.destId, 'p77'); assert.equal(jx.body.pagination.pageSize, 200); assert.equal(jx.headers['x-Csrf-Token'], 'tok2');
  assert.ok(calls.some(c => c.url.includes('/docDetail/auth/5001')));
  assert.equal(JSON.stringify(file.posts['https://jx.example/x'].list.map(c => c.l)), '[9,1]', '稼先本地按赞排');
  assert.match(file.docs['https://w3.example/viewDoc.do?did=5001&cata=9'].text, /示例产品线明年按项目逐个闭环/);
  assert.equal(file.log.length, 3);
  assert.ok(file.log.every(x => x.requests >= 1 && x.ms >= 0));
  const disk = fs.readFileSync(path.join(dataDir, 'company-forum', `replies-${DAY}.json`), 'utf8');
  for (const bad of [NAME, REAL, 'x00000000', 'maskName', 'creatorName', 'faceUrl', 'login', 'userId', 'toUser']) assert.ok(!disk.includes(bad), `存档里不该有 ${bad}`);
});

test('今日神评：两站合并按赞取最高，同赞取更早；亚军一条；没有跟帖就不出', () => {
  const file = { day: DAY, posts: {
    a: { site: 'xinsheng', title: '甲', list: [{ f: 3, l: 48, t: 5, x: '冠军原话', s: [{ l: 60, t: 9, x: '楼中楼更高' }] }, { f: 4, l: 48, t: 1, x: '同赞更早' }] },
    b: { site: 'jx', title: '乙', list: [{ f: 1, l: 2, t: 1, x: '稼先' }] } } };
  const top = R.topComments(file, k => ({ a: '帖甲', b: '帖乙' })[k], 3);
  assert.deepEqual(top.map(c => c.text), ['楼中楼更高', '同赞更早', '冠军原话']);
  assert.equal(top[0].floor, 3); assert.equal(top[0].title, '帖甲');
  assert.equal(R.topComments({ posts: {} }, () => '').length, 0);
});

test('吵架现场：占比由程序按归派结果数，按楼层和按赞加权两种口径；每派最多 3 条高赞原话', () => {
  const list = [{ x: '一', l: 10, f: 1 }, { x: '二', l: 0, f: 2 }, { x: '三', l: 5, f: 3 }, { x: '四', l: 0, f: 4 }];
  const t = R.tallyFactions(list, [1, 1, 2, 0], ['自由派', '受害派']);
  assert.equal(t.total, 4);
  const g = Object.fromEntries(t.groups.map(x => [x.name, x]));
  assert.equal(g['自由派'].share, 50); assert.equal(g['受害派'].share, 25); assert.equal(g['围观'].share, 25);
  // 按赞加权：(10+1)+(0+1)=12，(5+1)=6，(0+1)=1，共 19。
  assert.equal(g['自由派'].wshare, Math.round(12 / 19 * 100));
  assert.deepEqual(g['自由派'].quotes.map(q => q.text), ['一', '二']);
  assert.equal(R.tallyFactions(list, [9, 9], ['甲']), null, '编号对不上就不出');
});

test('官方说·大家说：发文标题去掉套话后和论坛帖按最长公共片段对上；对不上不出', () => {
  const posts = [{ title: '差旅住宿新标准要来了？' }, { title: '把确定性的事情做扎实，大家怎么看' }];
  assert.equal(R.matchDoc('关于差旅住宿新标准的通知', posts).title, '差旅住宿新标准要来了？');
  assert.equal(R.matchDoc('把确定性的事情做扎实——在示例工作会议上的讲话', posts).title, '把确定性的事情做扎实，大家怎么看');
  assert.equal(R.matchDoc('关于年度信息安全自查的通知', posts), null);
});

test('情绪天气：程序数 4 类占比，按最大类给固定模板；样本少于 10 条不出', () => {
  const m = R.moodOf([1, 1, 1, 1, 1, 2, 2, 3, 4, 4, 0]);
  assert.equal(m.total, 10); assert.equal(m.top, 1);
  assert.equal(m.sky, '多云转吐槽，局部求助');
  assert.deepEqual(m.rows.map(r => [r.name, r.share]), [['吐槽', 50], ['求助', 20], ['正经', 20], ['晒', 10]]);
  assert.equal(R.moodOf([1, 2, 3]), null);
});

test('模型结果核对：派名限 4 字、编号越界作废；发文原句必须逐字出自原文；标题不能等于原标题', () => {
  const f = R.frontInput({ lead: { title: '原标题', facts: ['回复 986'] }, leadList: Array.from({ length: 12 }, (_, i) => ({ x: '跟帖' + i })), moodList: Array.from({ length: 12 }, () => ({ x: '心声' })), docs: [{ key: 'd1', title: '讲话', text: '一、质量是主线。二、示例产品线明年按项目逐个闭环。' }] });
  const prompt = R.frontPrompt(f);
  assert.match(prompt, /L12\. 跟帖11/); assert.match(prompt, /\[D1\] 讲话/);
  const r = R.parseFront({ front: { title: '窗口吵到 986 楼', factions: ['自由派别名太长', '受害派'], pick: [1, 2, 0, 9, 1, 1, 2, 2, 0, 1, 1, 2], mood: [1, 2, 3, 4, 7], quotes: [{ doc: 'D1', text: '「示例产品线明年按项目逐个闭环。」' }, { doc: 'D1', text: '明年全面闭环' }] } }, f);
  assert.equal(r.title, '窗口吵到 986 楼');
  assert.deepEqual(r.factions.names, ['自由派别', '受害派']);
  assert.equal(r.factions.pick[3], null);
  assert.equal(r.mood, undefined, '有效情绪类别不到 10 条不算');
  assert.equal(r.quotes.d1, '示例产品线明年按项目逐个闭环。', '改写过的原句丢掉，逐字的留下');
  assert.equal(R.parseFront({ front: { title: '原标题' } }, f), null);
  assert.equal(R.parseFront({}, f), null);
});

// ---------- 整版：快照 + 跟帖存档 + 模型结果 ----------
const post = (rank, title, extra = {}) => ({ rank, title, url: `https://forum.corp.example/p/${encodeURIComponent(title)}`, views: null, replies: null, ...extra });
function fullDay() {
  const snap = { day: DAY, at: at(DAY), sites: [
    { id: 'jx', name: '稼先社区', short: '稼先', ok: true, lists: [{ key: 'hot', label: '热点', posts: [post(1, '螺蛳粉窗口要不要开', { replies: 986, views: 52000 }), post(2, '把确定性的事情做扎实，大家怎么看', { replies: 40 })] }] },
    { id: 'xinsheng', name: '心声社区', short: '心声', ok: true, lists: [{ key: 'click', label: '24小时点击', posts: [post(1, '园区班车调整')] }] },
    { id: 'w3', name: '公司发文', short: '发文', ok: true, lists: [{ key: 'policy', label: '政策讲话', posts: [{ rank: 1, title: '把确定性的事情做扎实——在示例工作会议上的讲话', url: 'https://docs.corp.example/d1', time: at(DAY) }] }] },
  ] };
  const leadKey = 'https://forum.corp.example/p/' + encodeURIComponent('螺蛳粉窗口要不要开');
  const okKey = 'https://forum.corp.example/p/' + encodeURIComponent('把确定性的事情做扎实，大家怎么看');
  const replies = { day: DAY, posts: {
    [leadKey]: { site: 'jx', title: '螺蛳粉窗口要不要开', total: 986, list: [{ f: 1, l: 1204, t: 1, x: '终于不用跑两公里了' }, { f: 2, l: 1507, t: 2, x: '三楼开会闻着味' }, { f: 3, l: 806, t: 3, x: '打工人最后的自由' }, { f: 4, l: 2311, t: 4, x: '建议写进融合度调查' }] },
    [okKey]: { site: 'jx', title: '把确定性的事情做扎实，大家怎么看', total: 40, list: [{ f: 7, l: 1024, t: 1, x: '能上能下不难，难的是落地' }] } },
    docs: { 'https://docs.corp.example/d1': { title: '把确定性的事情做扎实——在示例工作会议上的讲话', url: 'https://docs.corp.example/d1', text: '一、质量是主线。二、示例产品线明年按项目逐个闭环。' } } };
  // 归派按 leadListOf 的顺序（赞从高到低）：2311、1507、1204、806。
  snap.frontAi = { leadKey, title: '螺蛳粉窗口吵到 986 楼', factions: { names: ['自由派', '受害派'], pick: [0, 2, 1, 1] }, mood: R.moodOf([1, 1, 1, 1, 1, 2, 2, 3, 4, 4]), quotes: { 'https://docs.corp.example/d1': '示例产品线明年按项目逐个闭环。' } };
  return { snap, replies, leadKey };
}

test('整版第 2 期：头条用模型标题、神评、吵架现场、官方说、情绪天气都出；复制文字不带任何跟帖原话', () => {
  const { snap, replies } = fullDay();
  const page = F.buildFrontPage({ day: DAY, snapshots: { [DAY]: snap }, issueDays: [DAY], replies });
  assert.equal(page.lead.title, '螺蛳粉窗口要不要开');
  assert.equal(page.lead.aiTitle, '螺蛳粉窗口吵到 986 楼');
  assert.equal(page.shen.first.text, '建议写进融合度调查'); assert.equal(page.shen.first.likes, 2311); assert.equal(page.shen.second.likes, 1507);
  assert.equal(page.fight.read, 4);
  assert.deepEqual(page.fight.groups.map(g => [g.name, g.share]), [['自由派', 50], ['受害派', 25], ['围观', 25]]);
  assert.equal(page.official.length, 1);
  assert.equal(page.official[0].quote, '示例产品线明年按项目逐个闭环。');
  assert.equal(page.official[0].reply.text, '能上能下不难，难的是落地');
  assert.equal(page.mood.sky, '多云转吐槽，局部求助');
  assert.equal(page.replyCount, 5);
  const text = F.copyText(page);
  for (const said of ['建议写进融合度调查', '三楼开会闻着味', '能上能下不难', '示例产品线明年']) assert.ok(!text.includes(said), said);
  assert.match(text, /【头条】螺蛳粉窗口吵到 986 楼/);
  assert.match(text, /自由派约 50%/);
  assert.match(text, /【今日神评】赞 2311/);
});

test('没有跟帖存档、或模型结果对不上今天的头条：这几栏整栏不出，回到第 1 期版面', () => {
  const { snap, replies } = fullDay();
  const bare = F.buildFrontPage({ day: DAY, snapshots: { [DAY]: snap }, issueDays: [DAY] });
  assert.equal(bare.shen, null); assert.equal(bare.fight, null); assert.equal(bare.official, null);
  assert.ok(bare.boards, '官方说没有时榜单速览照出');
  const other = { ...snap, frontAi: { ...snap.frontAi, leadKey: 'x', title: 'x' } };
  const p2 = F.buildFrontPage({ day: DAY, snapshots: { [DAY]: other }, issueDays: [DAY], replies });
  assert.equal(p2.fight, null); assert.equal(p2.lead.aiTitle, undefined);
  assert.ok(p2.shen, '神评不靠模型');
});

test('摘要那一次调用顺带带上头版材料，回来后结果落到快照、字数和次数有记录', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-replies-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const f = new CompanyForum({ dataDir, now: () => at(DAY, 9), accountEmail: () => 'user@corp.example', noTimer: true, noCollect: true });
  const { snap, replies } = fullDay();
  delete snap.frontAi;
  f.write(`forum-${DAY}.json`, snap);
  f.write(`replies-${DAY}.json`, replies);
  const front = f.frontInputFor(snap);
  assert.equal(front.leadList.length, 4); assert.equal(front.docs.length, 1);
  const job = { day: DAY, picked: [{ source: 'P1', site: 'jx', title: '螺蛳粉窗口要不要开' }], prompt: 'x'.repeat(1234), front };
  f.finishSummary(job, JSON.stringify({ overview: [{ text: '大家在聊窗口', sources: ['P1'] }], items: [], front: { title: '螺蛳粉窗口吵到 986 楼', factions: ['自由派', '受害派'], pick: [0, 2, 1, 1], mood: [], quotes: [{ doc: 'D1', text: '示例产品线明年按项目逐个闭环。' }] } }), null);
  const saved = f.snapshot(DAY);
  assert.deepEqual(saved.frontModel.chars, 1234); assert.equal(saved.frontModel.calls, 1); assert.equal(saved.frontModel.ok, true);
  assert.equal(saved.frontAi.title, '螺蛳粉窗口吵到 986 楼');
  assert.equal(saved.overview.length, 1, '原来的摘要照常');
  const r = await f.frontpage('');
  assert.equal(r.page.fight.read, 4);
  assert.equal(r.page.official[0].quote, '示例产品线明年按项目逐个闭环。');
  assert.ok(!r.copy.includes('建议写进融合度调查'));
  assert.match(M.summaryPrompt([], { day: DAY }) + R.frontPrompt(front), /"front"/);
});

test('第 1 期遗留：任前公示、不再担任认作任免；当天发布、当天截止的日期不被过滤', () => {
  assert.ok(F.isAppoint({ title: '示例部干部任前公示' }));
  assert.ok(F.isAppoint({ title: '示例甲不再担任示例部部长' }));
  const day = '2026-12-11';
  const snap = { day, sites: [{ id: 'w3', ok: true, lists: [{ key: 'corporate', label: '公司文件', posts: [{ title: '临时通知', url: 'u', time: at(day), excerpt: '请于 12 月 11 日截止前提交。' }] }] }] };
  const due = F.deadlines(day, { days: [], snaps: { [day]: snap } }, []);
  assert.equal(due.length, 1); assert.equal(due[0].label, '今天截止');
});

test('删旧存档时跟帖存档一起删', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-replies-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const f = new CompanyForum({ dataDir, now: () => at(DAY, 9), accountEmail: () => 'user@corp.example', noTimer: true, noCollect: true });
  f.write('settings.json', { keepDays: 30 });
  for (const d of ['2026-10-01', '2026-12-10']) { f.write(`forum-${d}.json`, { day: d, sites: [] }); f.write(`replies-${d}.json`, { day: d, posts: {} }); }
  await f.prune();
  const left = fs.readdirSync(f.dir).filter(x => /^(forum|replies)-/.test(x)).sort();
  assert.deepEqual(left, ['forum-2026-12-10.json', 'replies-2026-12-10.json']);
});
