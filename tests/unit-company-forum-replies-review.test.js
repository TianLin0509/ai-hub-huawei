'use strict';
// 头版第 2 期返工 1：复审 P1×7、P2×4 与「xGate 没运行就不空等后两站」逐条复现。输入取自复审报告；人名、工号都是虚构的。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const R = require('../core/company-forum/replies');
const F = require('../core/company-forum/frontpage');
const { CompanyForum } = require('../core/company-forum/service');

const DAY = '2026-12-11';
const at = (day, hh = 9) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d, hh).getTime(); };
function forum(t, deps = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-review-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return new CompanyForum({ dataDir, now: () => at(DAY, 9), accountEmail: () => 'user@corp.example', noTimer: true, noCollect: true, ...deps });
}
// 页面脚本放进 vm 跑，接口由 api(url, body) 假装。
function pageRunner(api, calls) {
  const fetch = async (url, init = {}) => { const body = init.body ? JSON.parse(init.body) : null; calls.push({ url, body }); const r = await api(url, body); return { ok: r.ok !== false, status: r.ok === false ? 500 : 200, text: async () => JSON.stringify(r.json ?? r) }; };
  return script => vm.runInNewContext(script, { fetch, window: {}, AbortController, clearTimeout, setTimeout, document: { cookie: 'XSRF-TOKEN=t; x-csrf-token=t' }, JSON, Date, Math, Number, String, Array, encodeURIComponent, decodeURIComponent, Promise });
}
const snapOf = sites => ({ day: DAY, sites });
const xsSite = posts => ({ id: 'xinsheng', ok: true, base: 'https://xs.example', lists: [{ key: 'click', label: '24小时点击', posts }] });
const jxSite = posts => ({ id: 'jx', ok: true, base: 'https://jx.example', lists: [{ key: 'hot', label: '热点', posts }] });
const w3Site = (policy, corporate) => ({ id: 'w3', ok: true, base: 'https://w3.example', lists: [{ key: 'policy', label: '政策讲话', posts: policy }, { key: 'corporate', label: '公司文件', posts: corporate }] });
const xsPost = (i, title) => ({ rank: i, title, url: `https://xs.example/next/detail/#/index?uuid=u-${i}` });
const doc = (i, title) => ({ rank: i, title, url: `https://w3.example/viewDoc.do?did=${i}` });

test('P1-1 任免类帖子和发文不取跟帖、不取正文、不进模型', async t => {
  const calls = [];
  const run = pageRunner(url => (url.includes('/docDetail/') ? { data: { docAttribute: { content: '<p>正文第一句话足够长。</p>' } } } : { status: '0', data: { list: [{ floor: 1, likeCount: 3, content: '正常跟帖' }] } }), calls);
  const f = forum(t, { edgeBrowser: { query: async ({ script }) => ({ ok: true, value: await run(script) }) } });
  const snap = snapOf([xsSite([xsPost(1, '关于示例甲同志任职的通知'), xsPost(2, '园区班车调整')]), w3Site([doc(1, '把确定性的事情做扎实')], [doc(2, '关于调整示例乙同志职务的通知'), doc(3, '示例部干部任前公示')])]);
  const file = await f.fetchReplies(snap);
  assert.ok(!calls.some(c => /u-1\b/.test(c.url)), '任免帖不取跟帖');
  assert.ok(!calls.some(c => /\/(2|3)\?lang/.test(c.url)), '任免发文不取正文');
  assert.deepEqual(Object.keys(file.docs), ['https://w3.example/viewDoc.do?did=1']);
  const disk = fs.readFileSync(f.file(`replies-${DAY}.json`), 'utf8');
  assert.ok(!/示例甲|示例乙|任前公示/.test(disk));
  // 存档里混进了任免发文（旧版存的）：也不进模型
  fs.writeFileSync(f.file(`replies-${DAY}.json`), JSON.stringify({ ...file, docs: { ...file.docs, x: { title: '关于免去示例丙职务的通知', text: '示例丙……' } } }));
  f.write(`forum-${DAY}.json`, snap);
  const front = f.frontInputFor(snap);
  assert.ok(!JSON.stringify(front).includes('示例丙'));
});

// 三轮复核给出的全部脱敏输入（含 r3 报告的 47 条和前两轮的用例），人名、工号都是虚构的。
const RISKY_CASES = ['回复 张三(研发部)：同意', '回复 张三（测试部）：同意', '回复 (张三)：同意', '回复 张三 (Alex Wang)：同意', '回复 张三(00123456/研发)：同意', '回复 张三（00123456 深圳）：同意', '回复 张三((z00123456))：同意',
  '@(张三) 同意', '@（张三） 同意', '@【张三】 同意', '@张三 (Alex Wang) 同意', '@张三(zhangsan) 同意', '@张三(Alex 00123456) 同意', '@张三(研发)@李四 同意',
  '@Zhang, San 同意', '@Zhang, San (z00123456) 同意', '回复 Zhang, San：同意', '联系 zhangsan' + '@' + 'corp.example 问下', '发给 wang.wu' + '@' + 'corp.example 确认', '找 zhangsan-00123456 问', '找 zhang.san00123456 问',
  '回\u200b复 张三：同意', '回&#8203;复 张三：同意', '工号 z0012\u200b3456 的同事', '找 lwx1234&#8203;567 问一下', '工号 ｚ００１２３４５６ 的同事', '回覆 張三：同意', '回覆 张三 00123456：同意',
  'Re: Zhang San: agree', 'Re: 张三：同意', 'Reply to Zhang San: agree', '<div>@</div><div>张三 同意</div>', '&commat;张三 你说得对', '回复 张三&colon; 同意',
  '＠张三 00123456 你说得对', '＠张三，你说得对', '@\u200b张三 同意', '@🔥张三🔥 你说得对', '回复 🔥张三🔥：同意', '@张三@李四 你说得对', '@张三 @李四：同意',
  '@张三 00123456 你说得对', '回复 张三 00123456：同意楼上', '@张三 wx123456 你说得对', '@张三 lwx1234567，你说得对', '@张三 (wx123456) 你说得对', '找 zhangsan00123456 问一下',
  '<span>@</span><span>张三</span> 你说得对', '@Zhang San (z00123456)：说得好', '回复 张三\n00123456：同意', '（回复 张三：好的）赞同', '嗯，回复张三：同意', '回复\u3000张三：同意', '找 x00123456 问一下', '工号z00123456的同事',
  '&amp;commat;张三 同意', 'Zhang San 说得对'];
// HTML 注释、引号里带 > 的属性：注释整段去掉，标签去干净，不留半截 HTML。
// 白名单之后：原文里出现 < 或 & 就整条丢，不先去标签再判断。
const HTML_CASES = [['<!-- reply -> 张三 00123456 --> 同意', ''], ['<!-- if a > b 张三 --> 同意', ''], ['<!-- @张三 -->同意', ''], ['<span title="a>b">好</span> 同意', ''], ['&ldquo;好&rdquo;', '']];

test('返工 3 脱敏：先归一化再检测，命中（@、回复/回覆/Re:、邮箱、账号工号、6 位以上数字、英文人名形状）就整条丢，不落盘', async t => {
  for (const x of RISKY_CASES) {
    assert.equal(R.safeText(x), '', `应整条丢：${JSON.stringify(x)}`);
    assert.equal(R.slimXs({ floor: 1, likeCount: 9, content: x }).x, undefined, JSON.stringify(x));
    assert.equal(R.slimJx({ floor: 1, upvoteCount: 9, content: `<p>${x}</p>` }).x, undefined, JSON.stringify(x));
  }
  for (const [x, y] of HTML_CASES) assert.equal(R.safeText(x), y, JSON.stringify(x));
  for (const ok of ['今天食堂排队太长了', '三点开会，2026 年见', '这个方案「挺好」，赞 52 个', '真的吗？！（支持一下）']) assert.ok(R.safeText(ok), ok);
  assert.equal(R.htmlToText('<p>2026年12月11日印发，文号 20261211</p><!-- a > b 内部备注 -->'), '2026年12月11日印发，文号 20261211', '发文正文只转纯文本，数字日期原样留，注释去掉');
  // 整条走一遍取数：命中的跟帖、楼中楼一条都不进存档，只记略过条数
  const run = pageRunner(() => ({ status: '0', data: { page: { totalRows: RISKY_CASES.length + 1 }, list: RISKY_CASES.map((x, i) => ({ floor: i + 2, likeCount: 100 + i, content: x })).concat([{ floor: 1, likeCount: 1, content: '正常的一条', commentReplyList: { list: RISKY_CASES.slice(0, 5).map(x => ({ content: x, likeCount: 50 })) } }]) } }), []);
  const f = forum(t, { edgeBrowser: { query: async ({ script }) => ({ ok: true, value: await run(script) }) } });
  const file = await f.fetchReplies(snapOf([xsSite([xsPost(1, '园区班车调整')])]));
  const post = Object.values(file.posts)[0];
  assert.deepEqual(post.list.map(c => c.x), ['正常的一条']);
  assert.equal(post.list[0].s.length, 0);
  assert.equal(post.skipped, RISKY_CASES.length + 5);
  const disk = fs.readFileSync(f.file(`replies-${DAY}.json`), 'utf8');
  assert.ok(!/张三|張三|李四|Zhang|Alex|zhangsan|wang\.wu|00123456|lwx|z0012/.test(disk), disk.slice(0, 300));
});

test('P1-3 Edge 取跟帖时不截任何接口响应（原始响应带人名，不进主进程）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'company-edge-browser.js'), 'utf8');
  const q = src.slice(src.indexOf('function query('), src.indexOf('function close()'));
  assert.match(q, /withPage\(\/\(\?!\)\//);
  for (const url of ['https://xs.example/xsapi/user/v1/posts/u/comments/list', 'https://jx.example/jxService/v1/comment/root', '']) assert.equal(/(?!)/.test(url), false);
});

test('P1-4 取跟帖走统一登录入口；退出 w3 登录时不取；Edge 停在登录页就不再试 Hub 窗口', async t => {
  const seen = [];
  let paused = false, hubCalls = 0;
  const f = forum(t, {
    edgeBrowser: { query: async ({ url }) => { seen.push(url); return { ok: false, needsLogin: true, error: '需要登录' }; } },
    browser: { evaluate: async () => { hubCalls += 1; return { ok: true, value: {} }; } },
    w3Paused: () => paused, env: {},
  });
  f.setSettings({ domain: 'corp.example' });
  await assert.rejects(f.queryPage('xinsheng', 'https://xinsheng.corp.example', '1'), /需要登录/);
  assert.match(seen[0], /^https:\/\/login\.corp\.example\/login1\/\?redirect=/);
  assert.equal(hubCalls, 0);
  paused = true;
  await assert.rejects(f.queryPage('xinsheng', 'https://xinsheng.corp.example', '1'), /退出 w3 登录/);
  assert.equal(seen.length, 1);
});

test('P1-5 全天一次：当天已取成功的站不再取；失败不覆盖已有的好数据；稼先只有头条候选翻 6 页', async t => {
  const calls = [];
  let fail = false;
  const run = pageRunner(url => {
    if (fail) return { ok: false, json: {} };
    if (url.includes('/comment/root')) return { status: 'success', result: { totalCount: 1000, comments: Array.from({ length: 200 }, (_, i) => ({ floor: i + 1, upvoteCount: i % 7, content: '稼先跟帖' + i })) } };
    return { status: '0', data: { page: { totalRows: 1 }, list: [{ floor: 1, likeCount: 5, content: '心声跟帖' }] } };
  }, calls);
  const f = forum(t, { edgeBrowser: { query: async ({ script }) => ({ ok: true, value: await run(script) }) } });
  const snap = snapOf([xsSite([xsPost(1, '园区班车调整')]), jxSite([{ rank: 1, title: '热帖甲', id: 'a', replies: 1000 }, { rank: 2, title: '热帖乙', id: 'b', replies: 50 }])]);
  const first = await f.fetchReplies(snap);
  const pages = id => calls.filter(c => c.body && c.body.destId === id).length;
  assert.equal(pages('a'), 5, '头条候选翻到总数（1000 条 = 5 页）');
  assert.equal(pages('b'), 1, '其余每帖 1 页');
  const n = calls.length;
  await f.fetchReplies(snap);
  assert.equal(calls.length, n, '第二次不再请求');
  // 某站失败：已有数据不被覆盖
  fs.writeFileSync(f.file(`replies-${DAY}.json`), JSON.stringify({ ...first, log: first.log.map(x => x.site === 'xinsheng' ? { ...x, error: '上次失败', got: 0 } : x) }));
  fail = true;
  const again = await f.fetchReplies(snap);
  assert.equal(again.posts['https://xs.example/next/detail/#/index?uuid=u-1'].list[0].x, '心声跟帖', '失败不覆盖');
  assert.match(R.xsScript([{ key: 'k', id: 'i' }]), /ac\.abort\(\),15000/, '每个请求 15 秒超时');
});

test('P1-6 模型结果核对：null/""/false/true 不当编号；空派名整组作废；标题里编的数字作废；单字原句、全编造原句不算数', () => {
  const f = R.frontInput({ lead: { title: '窗口要不要开', facts: ['回复 986', '阅读 52000'] }, leadList: Array.from({ length: 16 }, (_, i) => ({ x: 'L' + i })), moodList: Array.from({ length: 12 }, () => ({ x: 'M' })), docs: [{ key: 'd1', title: '讲话', text: '一、质量是主线。二、示例产品线明年按项目逐个闭环。' }] });
  const r = R.parseFront({ front: { title: '窗口吵到 986 楼', factions: ['自由派', '受害派'], pick: [null, '', false, true, 1, 1, 2, 2, 0, 1, 1, 2, 1, 1, 0, 2], mood: [null, '', false, true, 1, 2, 3, 4] } }, f);
  assert.deepEqual(r.factions.pick.slice(0, 4), [null, null, null, null]);
  assert.equal(r.mood, undefined, '有效情绪不到 10 条不算');
  assert.deepEqual(R.parseFront({ front: { mood: [null, '', false, true, 1, 2, 3, 4, 1, 1, 1, 1, 1, 1, 1, 1] } }, { ...f, leadList: [], lead: null, moodList: Array(16).fill({ x: 'M' }) }).mood.slice(0, 8), [0, 0, 0, 0, 1, 2, 3, 4]);
  assert.equal(R.parseFront({ front: { mood: Array(12).fill(9) } }, { ...f, leadList: [], lead: null, docs: [] }), null, '全非法：没有结果，ok 记 false');
  assert.equal(R.parseFront({ front: { factions: ['自由派', '自由派'], pick: Array(16).fill(1) } }, { ...f, lead: null, moodList: [], docs: [] }), null, '派名重复作废');
  assert.equal(R.parseFront({ front: { factions: ['围观', '受害派'], pick: Array(16).fill(1) } }, { ...f, lead: null, moodList: [], docs: [] }), null, '派名不许叫围观');
  assert.equal(R.parseFront({ front: { title: '98%反对，52%要关，200人联名' } }, { ...f, leadList: [], moodList: [], docs: [] }), null, '数字按整数比，子串不算；带百分号不算');
  assert.equal(R.parseFront({ front: { factions: ['', '受害派'], pick: Array(16).fill(1) } }, f), null, '空派名整组作废');
  assert.equal(R.parseFront({ front: { title: '窗口吵到 3000 楼' } }, f), null, '数字不在事实里');
  assert.equal(R.parseFront({ front: { title: '窗口吵到 986 楼' } }, f).title, '窗口吵到 986 楼');
  assert.equal(R.parseFront({ front: { quotes: [{ doc: 'D1', text: '质' }] } }, f), null, '单字原句不算');
  assert.equal(R.parseFront({ front: { quotes: [{ doc: 'D1', text: '明年全面闭环、全面提升质量' }] } }, f), null, '全编造：没有可用结果');
});

test('P1-7 跟帖存档紧凑写；写入让头版缓存作废（archiveVer 递增）。超 2 MB 裁剪见 r5 单测', async t => {
  const big = '合规的一条跟帖';
  const run = pageRunner(() => ({ status: '0', data: { list: Array.from({ length: 100 }, (_, i) => ({ floor: i, likeCount: 100 - i, content: big + i, commentReplyList: { list: Array.from({ length: 10 }, () => ({ content: big, likeCount: 1 })) } })) } }), []);
  const f = forum(t, { edgeBrowser: { query: async ({ script }) => ({ ok: true, value: await run(script) }) } });
  f.setSettings({ replyPosts: 3 });
  const v = f.archiveVer || 0;
  const posts = Array.from({ length: 3 }, (_, i) => xsPost(i + 1, '帖' + i));
  const file = await f.fetchReplies(snapOf([xsSite(posts)]));
  const raw = fs.readFileSync(f.file(`replies-${DAY}.json`), 'utf8');
  assert.ok(Buffer.byteLength(raw, 'utf8') <= 2e6, `存档 ${Buffer.byteLength(raw, 'utf8')} 字节`);
  assert.equal(Object.keys(file.posts).length, 3, 'replyPosts 设置生效');
  assert.ok(!raw.includes('\n '), '不缩进');
  assert.ok(Object.values(file.posts).every(p => p.list.length <= 100 && p.list.every(c => c.s.length <= 5)));
  assert.ok(f.archiveVer > v);
});

test('P2-1 发文讲话、制度各取前 3；P2-3 业务码不对、HTTP 出错记失败，隐藏的楼中楼不要，稼先链接里的 postId 认得出', async t => {
  const calls = [];
  const run = pageRunner(url => (url.includes('/docDetail/') ? { data: { docAttribute: { content: '<p>正文足够长的一句话。</p>' } } } : { status: '55004', data: {} }), calls);
  const f = forum(t, { edgeBrowser: { query: async ({ script }) => ({ ok: true, value: await run(script) }) } });
  const file = await f.fetchReplies(snapOf([xsSite([xsPost(1, '园区班车调整')]), w3Site([1, 2, 3, 4].map(i => doc(i, '讲话' + i)), [5, 6, 7].map(i => doc(i, '制度' + i)))]));
  assert.deepEqual(calls.filter(c => c.url.includes('/docDetail/')).map(c => c.url.match(/auth\/(\d+)/)[1]), ['1', '2', '3', '5', '6', '7']);
  assert.match(Object.values(file.docs)[0].text, /正文足够长的一句话/);
  const xs = file.log.find(x => x.site === 'xinsheng');
  assert.ok(xs.error && /^接口报错 55004$/.test(xs.errors.join()), JSON.stringify(xs));
  const s = R.slimJx({ floor: 1, upvoteCount: 1, content: '好的', replys: [{ content: '隐藏', isHidden: true }, { content: '可见' }] });
  assert.deepEqual(s.s.map(x => x.x), ['可见']);
  assert.equal(R.postIdOf('jx', { url: 'https://jx.example/community/postsDetails?postId=abc123' }), 'abc123');
});

test('P2-4 神评先排除任免帖再取前 2；只有一派不出吵架现场', () => {
  const file = { day: DAY, posts: { a: { site: 'jx', title: '关于任命示例甲的通知', list: [{ f: 1, l: 999, x: '恭喜' }] }, b: { site: 'jx', title: '正常帖', list: [{ f: 1, l: 5, x: '第一' }, { f: 2, l: 3, x: '第二' }] } } };
  const top = R.topComments(file, k => file.posts[k].title, 2, (k, p) => F.isAppoint({ title: p.title }));
  assert.deepEqual(top.map(c => c.text), ['第一', '第二']);
  const t1 = R.tallyFactions([{ x: '1', l: 1 }, { x: '2', l: 1 }], [1, 0], ['唯一派']);
  assert.equal(t1.groups.filter(g => g.id !== 0).length, 1);
});

test('xGate 没运行：第一个站停在登录页后，后面的站不再打开空等，直接标「需要登录」并保留重试', async t => {
  const opened = [];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-review-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const env = { CLAUDE_HUB_FORUM_SITES: JSON.stringify({ w3: 'http://127.0.0.1:1', xinsheng: 'http://127.0.0.1:2', jx: 'http://127.0.0.1:3' }), CLAUDE_HUB_DATA_DIR: dataDir };
  const mk = xgate => new CompanyForum({ dataDir, env, now: () => at(DAY, 9), accountEmail: () => 'user@corp.example', noTimer: true, noCollect: true, noReplies: true,
    edgeBrowser: { capture: async ({ url }) => { opened.push(url); return { needsLogin: true, finalUrl: 'https://login.example/', text: '统一登录 请输入账号', textLength: 120 }; } },
    diagnoseLogin: async () => ({ xgate, title: 't', text: xgate === 'absent' ? '没检测到 xGate 在运行。' : '没打开免密。' }) });
  const snap = await mk('absent').collect({ reason: 'manual' });
  assert.equal(opened.length, 1, '只打开了第一个站');
  assert.ok(snap.sites.every(e => e.needsLogin), '三站都标需要登录（各自有重试按钮）');
  assert.equal(snap.sites.filter(e => e.skippedWait).length, 2);
  opened.length = 0;
  await mk('unknown').collect({ reason: 'manual' });
  assert.equal(opened.length, 3, '体检不是「没运行」时照常每站都试');
});

test('复核 P1-4 xGate 跳过不误判：打不开（网络错误）、没停在公司登录页、走 Hub 窗口时都不跳', async t => {
  // 最后一种：CDP 超时、页面一个字都没读到（会回填请求地址），不算停在登录页（复核 r3 P2-1）。
  for (const cap of [{ navError: 'net::ERR_TIMED_OUT', finalUrl: 'https://login.example/', textLength: 50 }, { finalUrl: 'http://127.0.0.1:1/forbidden', textLength: 50 }, { finalUrl: 'https://login.example/', textLength: 0 }]) {
    const opened = [];
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-review-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const env = { CLAUDE_HUB_FORUM_SITES: JSON.stringify({ w3: 'http://127.0.0.1:1', xinsheng: 'http://127.0.0.1:2', jx: 'http://127.0.0.1:3' }), CLAUDE_HUB_DATA_DIR: dataDir };
    const f = new CompanyForum({ dataDir, env, now: () => at(DAY, 9), accountEmail: () => 'user@corp.example', noTimer: true, noCollect: true, noReplies: true,
      edgeBrowser: { capture: async ({ url }) => { opened.push(url); return { needsLogin: true, text: '', ...cap }; } },
      diagnoseLogin: async () => ({ xgate: 'absent', title: 't', text: '没检测到 xGate 在运行。' }) });
    await f.collect({ reason: 'manual' });
    assert.equal(opened.length, 3, JSON.stringify(cap));
  }
});

test('复核 r3 P2：只取到一部分不算完成；标题千分位畸形和全角数字不放行；情绪行里有 null 不报错；员工助手兜底成功不留跳过痕迹', async t => {
  // 只取到一部分：下次补取
  let calls = 0;
  const f = forum(t, { edgeBrowser: { query: async () => { calls += 1; return { ok: true, partial: true, value: { posts: { 'https://xs.example/next/detail/#/index?uuid=u-1': { total: 1, list: [{ f: 1, l: 1, t: 1, x: '一条' }] } }, requests: 1 } }; } } });
  const snap = snapOf([xsSite([xsPost(1, '园区班车调整'), xsPost(2, '另一帖')])]);
  const file = await f.fetchReplies(snap);
  assert.match(file.log[0].error, /一部分/);
  await f.fetchReplies(snap);
  assert.equal(calls, 2, '没取完的站下次补取');
  const fi = R.frontInput({ lead: { title: '窗口要不要开', facts: ['回复 986', '阅读 52000'] }, leadList: [], moodList: [], docs: [] });
  for (const bad of ['5,2000人联名反对', '窗口吵到 ３０００ 楼', '９８成反对，２００人联名']) assert.equal(R.parseFront({ front: { title: bad } }, fi), null, bad);
  assert.equal(R.parseFront({ front: { title: '窗口吵到 ９８６ 楼' } }, fi), null, '白名单只收 ASCII 数字，全角数字的标题作废');
  assert.equal(R.parseFront({ front: { title: '窗口吵到 986 楼' } }, fi).title, '窗口吵到 986 楼');
  const page = F.buildFrontPage({ day: DAY, snapshots: { [DAY]: { day: DAY, sites: [{ id: 'jx', ok: true, lists: [{ key: 'hot', label: '热点', posts: [{ rank: 1, title: 'A', replies: 3 }] }] }], frontAi: { mood: { sky: '晴，晒得多', total: 10, rows: [null, { name: '晒', share: 100 }] } } } }, issueDays: [DAY] });
  assert.deepEqual(page.mood.rows.map(r => r.name), ['晒']);
});

test('复审 P0：跟帖接口报错时，存档里只留固定类别，不留接口返回的原文', async t => {
  const calls = [];
  const run = pageRunner(url => (url.includes('/comments/') && url.includes('u-1') ? { status: '用户示例甲 00123456 无权限', data: null }
    : url.includes('/comments/') ? { ok: false } : { data: { docAttribute: { content: '' } } }), calls);
  const f = forum(t, { edgeBrowser: { query: async ({ script }) => ({ ok: true, value: await run(script) }) } });
  await f.fetchReplies(snapOf([xsSite([xsPost(1, '园区班车调整'), xsPost(2, '食堂新菜')])]));
  const disk = fs.readFileSync(f.file(`replies-${DAY}.json`), 'utf8');
  assert.ok(!/示例甲|00123456|无权限/.test(disk), '接口原文不落盘');
  const errs = JSON.parse(disk).log.flatMap(x => x.errors || []);
  assert.ok(errs.length >= 1 && errs.every(e => /^(HTTP \d{3}|超时|接口报错( \d{1,5})?|返回格式不对|其他错误)$/.test(e)), JSON.stringify(errs));
});

test('复审 P0 第二轮：浏览器通道整体报错时，存档和日志都不带原文', async t => {
  const logs = []; const orig = console.log; console.log = (...a) => { logs.push(a.join(' ')); };
  t.after(() => { console.log = orig; });
  const f = forum(t, { edgeBrowser: { query: async () => ({ ok: false, error: '用户示例甲 00123456 无权限' }) } });
  await f.fetchReplies(snapOf([xsSite([xsPost(1, '园区班车调整')])]));
  const disk = fs.readFileSync(f.file(`replies-${DAY}.json`), 'utf8');
  assert.ok(!/示例甲|00123456|无权限/.test(disk + logs.join('\n')), disk + logs.join('\n'));
  assert.match(disk, /浏览器查询失败/);
});
