'use strict';
// 头版第 2 期返工 4：引用检测改白名单（isQuotable）。复核 r4 报告的 39 条输入、500 条随机生成的「姓名 + 工号」变体全部要被拒；
// 所有会上屏、落盘、进模型的引用文字都要过检；发文脚本的 \s 正则；以及 r4 的 P2。人名、工号都是虚构的。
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-r4-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return new CompanyForum({ dataDir, now: () => at(DAY, 9), accountEmail: () => 'user@corp.example', noTimer: true, noCollect: true, ...deps });
}
function pageRunner(api, calls = []) {
  const fetch = async (url, init = {}) => { const body = init.body ? JSON.parse(init.body) : null; calls.push({ url, body }); const r = await api(url, body); return { ok: true, status: 200, text: async () => JSON.stringify(r) }; };
  return script => vm.runInNewContext(script, { fetch, window: {}, AbortController, clearTimeout, setTimeout, document: { cookie: 'XSRF-TOKEN=t' }, JSON, Date, Math, Number, String, Array, encodeURIComponent, decodeURIComponent, Promise });
}

// 复核 r4 报告里的 39 条（38 条曾穿透上一版）
const R4_CASES = [
  '（Re: 李明）我赞同这个观点', '嗯，Re: 王芳：说得很客观', '> Re: 赵强 同意楼上', 'Re 李明：这个方案可行', 'Reply 王芳：建议先试点', 'Replying to 赵强: 非常赞同', 'Replied to 周涛: 已确认',
  'LI Ming 的分享太干货了', 'CHEN WEI 讲得很有道理', 'Wang,Fang 说得对', 'J. Chen 提出这个方案', 'Wang-Fang 在会上表态了', '找 li.ming 或 chen_wei 对齐一下', '问下 ZhangSan 怎么处理', '3FLi Ming说得有道理',
  '联系 zhangsan(at)corp.example 确认', '工号 ❶❷❸❹❺❻❼❽ 的同事',
  '找工号 z0088-9911 问一下', '找工号 0088 9911 确认进度', '找 lwx889-9123 核对', '工号 z-0088-9911 负责这块', '联系电话 138-8899-1234 找我', '找外包 lwx 88991 问下',
  '<div>回</div><div>复 陈伟：赞同</div>', '回<br>复 陈伟：赞同', '回<!-- note -->复 陈伟：赞同', '工号 <div>z0088</div><div>9911</div> 的同事', '找 lwx8899<!-- x -->123 问一下',
  '回&ZeroWidthSpace;复 陈伟：赞同', '回&lrm;复 陈伟：赞同', '工号 z0088&ZeroWidthSpace;9911 负责对接', '&amp;amp;amp;amp;commat;陈伟 同意',
  '回\u034f复 刘洋：支持', '回\ufe0f复 刘洋：支持', '回\u2066复 刘洋：支持', '工号 z0088\u034f9911 帮看一下', '工号 0088\u20669911 的同学', '找 lwx889\u061c9123 核实', '找 z0088&#847;9911 核实',
];

test('r4 的 39 条全部不能引用', () => {
  assert.equal(R4_CASES.length, 39);
  for (const x of R4_CASES) assert.equal(R.isQuotable(x), false, JSON.stringify(x));
});

test('500 条随机生成的「姓名 + 工号」变体（分隔符、括号、零宽、全角、HTML 片段）全部被拒', () => {
  let seed = 20261212;
  const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const pick = a => a[rnd(a.length)];
  const CN = ['李明', '王芳', '张伟', '刘洋', '陈静', '杨帆', '赵强', '黄磊', '周涛', '吴敏'];
  const PY = ['Li Ming', 'Wang Fang', 'zhangwei', 'LIU YANG', 'chen.jing', 'Yang_Fan', 'ZhaoQiang', 'HUANG Lei', 'zhou-tao', 'Wu,Min'];
  const ID = () => pick([() => 'z' + String(10000000 + rnd(89999999)), () => 'lwx' + String(1000000 + rnd(8999999)), () => String(10000000 + rnd(89999999)), () => 'z' + (1000 + rnd(8999)) + '-' + (1000 + rnd(8999)), () => '1' + (30 + rnd(60)) + '-' + (1000 + rnd(8999)) + '-' + (1000 + rnd(8999))])();
  const SEP = [' ', '', '-', '_', '.', '·', '/', ',', '，', '：', ':', '\u200b', '\u3000', '\u034f', '\u2066'];
  const WRAP = [x => x, x => `(${x})`, x => `（${x}）`, x => `【${x}】`, x => `<span>${x}</span>`, x => `<!-- ${x} -->`, x => `&nbsp;${x}`];
  const FW = x => x.replace(/[0-9A-Za-z]/g, c => String.fromCharCode(c.charCodeAt(0) + 0xFEE0));
  const ZW = x => x.split('').join(pick(['\u200b', '\u200c', '\ufeff', '']));
  const LEAD = ['回复', '回覆', '@', '＠', 'Re: ', '', '', ''];
  const TAIL = ['说得对', '同意楼上', '建议先试点', '这个方案可行', ''];
  let n = 0;
  for (let i = 0; i < 500; i++) {
    // 每条至少带一样能指认人的东西：拼音名或工号（单独一个中文名本来就认不出来，见回执限制）
    const who = rnd(2) ? pick(PY) : ID();
    let core = pick(LEAD) + pick(CN) + pick(SEP) + pick(WRAP)(who);
    if (rnd(3) === 0) core = FW(core);
    if (rnd(3) === 0) core = ZW(core);
    const x = core + pick(SEP) + pick(TAIL);
    assert.equal(R.isQuotable(x), false, `#${i} ${JSON.stringify(x)}`);
    n += 1;
  }
  assert.equal(n, 500);
});

test('白名单放行的正常话：中文、中文标点、ASCII 数字（返工 5 起一个英文字母都不许）；存的是原文', () => {
  for (const ok of ['今天食堂排队太长了', '这个方案挺好，真的吗？！（支持一下）', '排了 52 个人', '《年度计划》第 3 条：先试点。', '涨了 15% 左右', '这个方案挺好\r\n建议先试点']) {
    assert.ok(R.isQuotable(ok), ok);
    assert.equal(R.safeText(ok), ok.replace(/[\r\n]+/g, ' '), '原文不改中文标点');
  }
  for (const bad of ['AI 写的周报 3 天就上线了', 'GPU 不够用', 'AIGPUS 很好用', 'AI GPU 都缺', 'A 计划', 'iPhone 好用', '520,000 人', '电话 12345678', '回 复 你', 'x'.repeat(201)]) assert.equal(R.isQuotable(bad), false, bad);
});

test('发文脚本里 \\s 正则写对了：正文里的小写 s 不会被吃掉，多段换行合成空格', async () => {
  const run = pageRunner(() => ({ data: { docAttribute: { content: '<p>一、systems 与 service 要稳。</p><p>二、business 先行。</p>' } } }));
  const v = await run(R.w3Script([{ key: 'k', id: '1' }]));
  assert.equal(v.docs.k, '一、systems 与 service 要稳。\n二、business 先行。', '段落换行保留，小写 s 不被吃掉');
});

test('旁路都过检：帖子标题、模型标题和派名、发文原句与正文、旧存档、官方说里的任免帖', async t => {
  // 标题不能引用的帖子：不取跟帖、不当头条
  const calls = [];
  const run = pageRunner(() => ({ status: '0', data: { list: [{ floor: 1, likeCount: 3, content: '正常跟帖' }] } }), calls);
  const f = forum(t, { edgeBrowser: { query: async ({ script }) => ({ ok: true, value: await run(script) }) } });
  const xs = { id: 'xinsheng', ok: true, base: 'https://xs.example', lists: [{ key: 'click', label: '24小时点击', posts: [{ rank: 1, title: '@李明 z00889911 请说明班车方案', url: 'https://xs.example/x?uuid=u-1', replies: 999 }, { rank: 2, title: '班车方案怎么定', url: 'https://xs.example/x?uuid=u-2', replies: 3 }] }] };
  const file = await f.fetchReplies({ day: DAY, sites: [xs] });
  assert.ok(!calls.some(c => c.url.includes('u-1')));
  assert.deepEqual(Object.values(file.posts).map(p => p.title), ['班车方案怎么定']);
  assert.equal(F.pickLead({ day: DAY, sites: [xs] }, { days: [], snaps: {} }).title, '班车方案怎么定');
  // 模型输出：标题、派名带标记作废；原句不能引用作废
  const fi = R.frontInput({ lead: { title: '班车方案怎么定', facts: ['回复 500'] }, leadList: Array.from({ length: 12 }, () => ({ x: '跟帖' })), moodList: [], docs: [{ key: 'd', title: '通知', text: '二、联系人：张伟（z00889911）。三、按项目闭环推进各项工作。' }] });
  assert.equal(R.parseFront({ front: { title: '@张三 与 Zhang San 引发 500 楼争议' } }, fi), null);
  assert.equal(R.parseFront({ front: { factions: ['@张三', 'Re:甲'], pick: Array(12).fill(1) } }, fi), null);
  assert.equal(R.parseFront({ front: { quotes: [{ doc: 'D1', text: '二、联系人：张伟（z00889911）。' }] } }, fi), null);
  assert.equal(R.parseFront({ front: { quotes: [{ doc: 'D1', text: '三、按项目闭环推进各项工作。' }] } }, fi).quotes.d, '三、按项目闭环推进各项工作。');
  // 交给模型的发文正文：带联系人、工号的句子整句不进
  fs.writeFileSync(f.file(`replies-${DAY}.json`), JSON.stringify({ day: DAY, posts: {}, docs: { d: { title: '关于差旅标准的通知', list: 'policy', text: '一、差旅标准上调。二、联系人：张伟（z00889911），邮箱 zw' + '@' + 'corp.example。三、明年一月起执行。' } }, log: [] }));
  const front = f.frontInputFor({ day: DAY, sites: [] });
  assert.equal(front.docs[0].text, '一、差旅标准上调。\n三、明年一月起执行。', '按句过检，用换行拼');
  // 旧存档读出时再检：旧版存进去的「@某某」跟帖不进神评、不进吵架现场
  const old = { day: DAY, posts: { k: { site: 'xinsheng', title: '正常帖', list: [{ f: 1, l: 99, t: 1, x: '@李明 说得对' }, { f: 2, l: 5, t: 2, x: '正常一条', s: [{ l: 50, t: 3, x: 'Re: 王芳 同意' }] }] } } };
  assert.deepEqual(R.topComments(old, () => '正常帖', 3).map(c => c.text), ['正常一条']);
  assert.deepEqual(R.leadListOf(old, 'k').map(c => [c.x, c.s.length]), [['正常一条', 0]]);
  // 官方说：论坛帖是任免类的不配对
  const snap = { day: DAY, sites: [{ id: 'jx', ok: true, lists: [{ key: 'hot', label: '热点', posts: [{ rank: 1, title: '关于差旅标准讨论与张三任职的讨论', url: 'p1', replies: 9 }] }] }], frontAi: { quotes: { d: '一、差旅标准上调。' } } };
  const page = F.buildFrontPage({ day: DAY, snapshots: { [DAY]: snap }, issueDays: [DAY], replies: { day: DAY, posts: { p1: { site: 'jx', title: '关于差旅标准讨论与张三任职的讨论', list: [{ f: 1, l: 9, t: 1, x: '支持' }] } }, docs: { d: { title: '关于差旅标准讨论的通知', text: '一、差旅标准上调。' } } } });
  assert.equal(page.official, null);
});

test('r4 P2：整帖跟帖都不能引用也记下来（计入略过、算取到）；纯图跟帖不算略过；中途 401 不算完成；Hub 窗口与员工助手路径', async t => {
  const run = pageRunner(() => ({ status: '0', data: { list: [{ floor: 1, likeCount: 3, content: '@李明 好' }, { floor: 2, likeCount: 1, content: '' }, { floor: 3, likeCount: 1, content: '   ' }] } }));
  const f = forum(t, { edgeBrowser: { query: async ({ script }) => ({ ok: true, value: await run(script) }) } });
  const file = await f.fetchReplies({ day: DAY, sites: [{ id: 'xinsheng', ok: true, base: 'https://xs.example', lists: [{ key: 'click', label: '点击', posts: [{ rank: 1, title: '正常帖', url: 'https://xs.example/x?uuid=u-1' }] }] }] });
  const post = Object.values(file.posts)[0];
  assert.equal(post.list.length, 0); assert.equal(post.skipped, 1, '只有点名那条算略过，纯图空帖不算');
  assert.ok(!file.log[0].error, '算取到了，不反复重抓');
  // 中途 401：v.stopped → 不算完成
  let calls = 0;
  const g = forum(t, { edgeBrowser: { query: async () => { calls += 1; return { ok: true, value: { stopped: true, requests: 1, posts: { 'https://xs.example/x?uuid=u-1': { total: 1, list: [{ f: 1, l: 1, t: 1, x: '一条' }] } } } }; } } });
  const snap = { day: DAY, sites: [{ id: 'xinsheng', ok: true, base: 'https://xs.example', lists: [{ key: 'click', label: '点击', posts: [{ rank: 1, title: '正常帖', url: 'https://xs.example/x?uuid=u-1' }] }] }] };
  assert.match((await g.fetchReplies(snap)).log[0].error, /登录失效/);
  await g.fetchReplies(snap);
  assert.equal(calls, 2);
  // Hub 窗口路径：Edge 没有时用 evaluate
  let hub = 0;
  const h = forum(t, { browser: { evaluate: async () => { hub += 1; return { ok: true, value: { posts: {}, requests: 0 } }; } } });
  await h.queryPage('xinsheng', 'https://xs.example', '1');
  assert.equal(hub, 1);
});

test('xGate 跳过后员工助手兜底成功：不留「跳过等待」和体检提示', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-r4-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const env = { CLAUDE_HUB_FORUM_SITES: JSON.stringify({ w3: 'http://127.0.0.1:1', xinsheng: 'http://127.0.0.1:2', jx: 'http://127.0.0.1:3' }), CLAUDE_HUB_DATA_DIR: dataDir };
  const f = new CompanyForum({ dataDir, env, now: () => at(DAY, 9), accountEmail: () => 'user@corp.example', noTimer: true, noCollect: true, noReplies: true,
    edgeBrowser: { capture: async () => ({ needsLogin: true, finalUrl: 'https://login.example/', text: '统一登录', textLength: 80 }) },
    diagnoseLogin: async () => ({ xgate: 'absent', title: 't', text: '没检测到 xGate。' }) });
  f.applyWeclaw = async (site, base, limit, entry) => { if (site.weclaw && !site.weclaw.prefer) { Object.assign(entry, { ok: true, needsLogin: false, lists: [{ key: 'x', label: 'x', posts: [{ title: '正常', url: 'u' }] }] }); return true; } return false; };
  const snap = await f.collect({ reason: 'manual' });
  const rescued = snap.sites.filter(e => e.ok);
  for (const e of rescued) { assert.equal(e.skippedWait, undefined); assert.equal(e.loginHint, undefined); }
});
