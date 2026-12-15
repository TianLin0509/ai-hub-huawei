'use strict';
// 头版第 2 期返工 5：跟帖类引用一个英文字母都不许、数字按整条总数限 5 个、「回复」去掉非汉字后再查；
// 标题走「标题规则」；4 个出口补检；复核 r5 的 47 条输入；模糊测试加三类；2 MB 用真超限数据按字节断言。人名、工号都是虚构的。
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-r5-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return new CompanyForum({ dataDir, now: () => at(DAY, 9), accountEmail: () => 'user@corp.example', noTimer: true, noCollect: true, ...deps });
}
function pageRunner(api) {
  const fetch = async (url, init = {}) => { const r = await api(url, init.body ? JSON.parse(init.body) : null); return { ok: true, status: 200, text: async () => JSON.stringify(r) }; };
  return script => vm.runInNewContext(script, { fetch, window: {}, AbortController, clearTimeout, setTimeout, document: { cookie: 'XSRF-TOKEN=t' }, JSON, Date, Math, Number, String, Array, encodeURIComponent, decodeURIComponent, Promise });
}

const R5_CASES = [
  'WANG，FANG 说得对', 'CHEN， WEI 的分享很扎实', 'LI：MING 负责这个模块', 'ZHAO:QIANG 提出的新方案', 'LI（MING）在会上明确表态', 'CHEN(WEI) 建议先试点', 'WANG、FANG 都同意这个结论', 'JOHN—DOE 是项目接口人', 'DAVID；CHEN 已经确认进度', 'ALICE;WANG 发来的最新说明', 'KEVIN「LI」在群里回应了', 'SMITH“JOHN”的评审意见',
  '（RE: 李明）我赞同这个观点', 'RE: 王芳：说得很客观', 'RE：赵强，同意楼上看法', 'RE 李明：这个方案可行', 'REPLY: 周涛，已确认收到', 'REPLY 王芳：建议先灰度', 'TO: 陈伟，麻烦同步一下进度', 'FROM: 刘洋，请各组核对', 'AT 张伟：请问排期定了吗', 'RE：LI：完全同意',
  '回，复 陈伟：非常赞同', '回：复 刘洋：支持这个方案', '回—复 赵强：同意', '「回」「复」周涛：已落实', '回、复 王芳：确实如此',
  '找外包 LWX 88991 问下', '工号 LWX-88991 负责对接', '工号 LWX:88991 请核实', '找 ZWX（88991）确认一下', '工号 LWX 889 · 9123 核对', '工号 ZWX 0088 · 9911 负责这块', '王芳（LWX 88991）负责这块',
  '找工号 0088   9911 确认进度', '工号 (0088) (9911) 负责这块', '找工号 0088 · 9911 问一下', '找工号 0088 — 9911 问一下', '找工号 0088 … 9911 确认', '联系电话 (138) (8899) (1234)',
  '工号 0088 99 11 确认进度', '工号 00 88 99 11 负责对接', '找工号 00.88.99.11 核实', '工号 00 8899 11 帮忙看下', '联系电话 138 88 99 12 34 找我', '工号 0088杠9911 负责对接', '李明（0088 99 11）请看下方案',
];

test('r5 的 47 条全部不能引用；派名「RE:李」「TO:王」也作废', () => {
  assert.equal(R5_CASES.length, 47);
  for (const x of R5_CASES) assert.equal(R.isQuotable(x), false, JSON.stringify(x));
  for (const n of ['RE:李', 'TO:王', '回，复']) assert.equal(R.isQuotable(n), false, n);
});

test('模糊测试三类各 200 条：大写拼音名用逗号或空格隔开、字母和数字隔开写、数字分段写，全部被拒', () => {
  let seed = 512;
  const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const pick = a => a[rnd(a.length)];
  const SUR = ['WANG', 'LI', 'ZHANG', 'LIU', 'CHEN', 'YANG', 'ZHAO', 'HUANG', 'ZHOU', 'WU'];
  const GIV = ['FANG', 'MING', 'WEI', 'YANG', 'JING', 'FAN', 'QIANG', 'LEI', 'TAO', 'MIN'];
  const SEP = [' ', '，', ',', '、', '：', ':', '；', ';', '—', '·', '（', '(', '「', '“', ' ， ', '   '];
  const TAIL = ['说得对', '负责这块', '确认一下', '请看下方案', ''];
  const seg = () => { const d = String(10000000 + rnd(89999999)); const cuts = pick([[4, 4], [4, 2, 2], [2, 2, 2, 2], [2, 4, 2], [3, 3, 2], [3, 2, 3]]); let i = 0; return cuts.map(n => { const x = d.slice(i, i + n); i += n; return x; }).join(pick([' ', '.', '-', '·', ' · ', '   ', '杠', '）（'])); };
  for (let i = 0; i < 200; i++) {
    const a = pick(SUR) + pick(SEP) + pick(GIV) + ' ' + pick(TAIL);
    const b = '找 ' + pick(['LWX', 'ZWX', 'Z', 'WX', 'LWX']) + pick([' ', '-', ':', '（', ' · ', '   ']) + String(10000 + rnd(89999)) + pick(TAIL);
    const c = '工号 ' + seg() + ' ' + pick(TAIL);
    for (const x of [a, b, c]) assert.equal(R.isQuotable(x), false, `#${i} ${JSON.stringify(x)}`);
  }
});

test('标题规则：站点标题照常显示、可当头条；命中 @、回复类、工号形状的不当头条、不进复制文字', () => {
  for (const ok of ['【讨论】食堂新菜单大家觉得怎么样', 'DeepSeek 和 Claude 哪个写代码更好用？', '2026 年 Q4 绩效考核什么时候出结果？', '5G 与 Wi-Fi 7 信号对比', '关于印发《研发规范（V2.0）》的通知', '12-18 班车路线调整', '2026-12-11 的帖', 'A 帖']) assert.ok(R.titleSafe(ok), ok);
  for (const bad of ['@李明 请说明班车方案', '回复 王芳：关于班车', 'Re: 班车方案', '请 z00889911 说明', '工号 LWX-88991 的帖', '电话 13888991234']) assert.equal(R.titleSafe(bad), false, bad);
  const xs = p => ({ id: 'jx', name: '稼先社区', short: '稼先', ok: true, lists: [{ key: 'hot', label: '热点', posts: p }] });
  const snap = { day: DAY, sites: [xs([{ rank: 1, title: '@李明 z00889911 请说明班车方案', url: 'u1', replies: 999 }, { rank: 2, title: '【讨论】DeepSeek 和 Claude 哪个好用', url: 'u2', replies: 50 }, { rank: 3, title: '班车方案', url: 'u3', replies: 1 }])] };
  const page = F.buildFrontPage({ day: DAY, snapshots: { [DAY]: snap }, issueDays: [DAY] });
  assert.equal(page.lead.title, '【讨论】DeepSeek 和 Claude 哪个好用', '带【】和小写字母的正常标题照样能当头条');
  assert.ok(page.boards.lists[0].rows.some(r => r.title.startsWith('@李明')), '页面榜单照常显示');
  const text = F.copyText(page);
  assert.ok(!text.includes('李明') && !text.includes('z00889911'), text);
  assert.match(text, /DeepSeek/);
});

test('4 个出口补检：发文正文落盘只留能引用的句子；旧档的模型标题、派名、情绪读出再检；别错过、榜单的复制文字按标题规则', async t => {
  const run = pageRunner(() => ({ data: { docAttribute: { content: '<p>一、质量是主线</p><p>二、联系人：Zhang Wei（z00889911），邮箱 zw' + '@' + 'corp.example</p><p>三、明年一月起执行。</p>' } } }));
  const f = forum(t, { edgeBrowser: { query: async ({ script }) => ({ ok: true, value: await run(script) }) } });
  const file = await f.fetchReplies({ day: DAY, sites: [{ id: 'w3', ok: true, base: 'https://w3.example', lists: [{ key: 'policy', label: '政策讲话', posts: [{ rank: 1, title: '关于质量的讲话', url: 'https://w3.example/v?did=1' }] }] }] });
  assert.equal(Object.values(file.docs)[0].text, '一、质量是主线\n三、明年一月起执行。', '段落分开过检，联系人那段不落盘，其余段不被连带删掉');
  const disk = fs.readFileSync(f.file(`replies-${DAY}.json`), 'utf8');
  assert.ok(!/Zhang|z00889911|corp\.example/.test(disk));
  // 旧档模型结果
  const lead = { rank: 1, title: '班车方案怎么定', url: 'u1', replies: 500 };
  const snap = { day: DAY, sites: [{ id: 'jx', ok: true, short: '稼先', lists: [{ key: 'hot', label: '热点', posts: [lead] }] }, { id: 'w3', ok: true, lists: [{ key: 'corporate', label: '公司文件', posts: [{ title: '关于对李明（l00889911）通报处理于 12 月 18 日前反馈的通知', url: 'd1', time: at(DAY) }] }] }],
    frontAi: { leadKey: 'u1', title: '@张三 与 Zhang San 引发 500 楼争议', factions: { names: ['@张三', 'Re:甲'], pick: [1, 2] }, mood: { sky: '有人在吵', total: 10, rows: [{ name: '某某', share: 100 }] } } };
  const replies = { day: DAY, posts: { u1: { site: 'jx', title: '班车方案怎么定', list: [{ f: 1, l: 5, t: 1, x: '支持' }, { f: 2, l: 3, t: 2, x: '反对' }] } } };
  const page = F.buildFrontPage({ day: DAY, snapshots: { [DAY]: snap }, issueDays: [DAY], replies });
  assert.equal(page.lead.aiTitle, undefined); assert.equal(page.fight, null); assert.equal(page.mood, null);
  const text = F.copyText(page);
  assert.ok(!/张三|Zhang|李明|l00889911/.test(text), text);
  assert.ok(page.deadlines.some(d => d.title.includes('李明')), '页面「别错过」照常显示原标题');
});

test('r5 P2：CRLF 不误拒；稼先空的楼中楼不计略过；旧档有条目被新规则滤掉时吵架现场不出（免得归派错位）', () => {
  assert.ok(R.isQuotable('这个方案挺好\r\n建议先试点'));
  assert.equal(R.slimJx({ floor: 1, upvoteCount: 1, content: '<p>好的</p>', replys: [{ content: '<p>   </p>' }, { content: '<p>@李明</p>' }] }).d, 1);
  const lead = { rank: 1, title: '班车方案怎么定', url: 'u1', replies: 500 };
  const snap = { day: DAY, sites: [{ id: 'jx', ok: true, lists: [{ key: 'hot', label: '热点', posts: [lead] }] }], frontAi: { leadKey: 'u1', factions: { names: ['支持派', '反对派'], pick: [1, 2, 2] } } };
  const ok = { day: DAY, posts: { u1: { site: 'jx', title: lead.title, list: [{ f: 1, l: 9, t: 1, x: '支持' }, { f: 2, l: 5, t: 2, x: '反对' }, { f: 3, l: 1, t: 3, x: '也反对' }] } } };
  assert.ok(F.buildFrontPage({ day: DAY, snapshots: { [DAY]: snap }, issueDays: [DAY], replies: ok }).fight);
  const stale = { day: DAY, posts: { u1: { site: 'jx', title: lead.title, list: [{ f: 1, l: 9, t: 1, x: '支持' }, { f: 2, l: 5, t: 2, x: 'Re: 旧版漏网' }, { f: 3, l: 1, t: 3, x: '也反对' }] } } };
  assert.equal(F.buildFrontPage({ day: DAY, snapshots: { [DAY]: snap }, issueDays: [DAY], replies: stale }).fight, null);
});

test('2 MB 上限：造出真超过 2 MB 的跟帖（按 UTF-8 字节），落盘后不超 2 MB', async t => {
  const line = '这条跟帖写得很长，'.repeat(20); // 180 字，全是能引用的字符
  const run = pageRunner(() => ({ status: '0', data: { list: Array.from({ length: 100 }, (_, i) => ({ floor: i + 1, likeCount: 100 - i, content: line, commentReplyList: { list: Array.from({ length: 10 }, () => ({ content: line, likeCount: 1 })) } })) } }));
  const f = forum(t, { edgeBrowser: { query: async ({ script }) => { const v = await run(script); return { ok: true, value: v }; } } });
  f.setSettings({ replyPosts: 40 });
  const posts = Array.from({ length: 40 }, (_, i) => ({ rank: i + 1, title: '帖子' + i, url: 'https://xs.example/x?uuid=u-' + i }));
  const raw = Buffer.byteLength(JSON.stringify(Array.from({ length: 40 }, () => Array.from({ length: 100 }, () => ({ x: line, s: Array(5).fill({ x: line }) })))), 'utf8');
  assert.ok(raw > 2e6 * 5, `造出的原始数据 ${raw} 字节，远超 2 MB`);
  await f.fetchReplies({ day: DAY, sites: [{ id: 'xinsheng', ok: true, base: 'https://xs.example', lists: [{ key: 'click', label: '点击', posts }] }] });
  const bytes = Buffer.byteLength(fs.readFileSync(f.file(`replies-${DAY}.json`), 'utf8'), 'utf8');
  assert.ok(bytes <= 2e6 && bytes > 1e6, `落盘 ${bytes} 字节`);
});
