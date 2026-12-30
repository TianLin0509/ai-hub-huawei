'use strict';
// 年度报告：不用 Agent、只靠本机统计。数字逐个和原始消息独立核对；没有依据的话不说；分享隐藏姓名时一个名字都不带出去。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const Core = require('../core/company-assistant/annual-badges-report');
const { analyze } = require('../core/company-assistant/annual-badges');
const View = require('../renderer/annual-badges-report');
const { demo, CAST } = require('./fixtures/annual-report-demo');
const { WelinkArchive } = require('../core/company-assistant/archive');
const NOW = Date.parse('2026-12-23T07:00:00Z'), ZONE = 28800000;
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'abr-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
let cached; async function result(t) { if (cached) return structuredClone(cached); const f = demo(tmp(t), NOW); cached = await analyze(f.archive, f.owner, f.settings, { now: NOW }); return structuredClone(cached); }
// 小档案：rows = [谁, '月-日 时:分[:秒]', 正文, 类型]
async function small(t, convs, settings = {}, names = {}) {
  const dir = tmp(t), service = { dir, settings: () => ({}), auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'me001' } }) }, now: () => NOW }, archive = service.archive = new WelinkArchive(service), idx = archive.loadIndex('me001'); let n = 0;
  for (const [id, name, rows, meta] of convs) {
    archive.append('me001', { id, name, group: false }, rows.map(([who, when, t2, ct = 'TEXT_MSG']) => ({ id: String(++n), at: Date.parse(`2026-${when.replace(' ', 'T')}${when.length < 13 ? ':00' : ''}Z`) - ZONE, a: who === 'me' ? 'me001' : id, t: t2, ct, ...(who === 'me' ? { m: 1 } : {}) })));
    idx.convs[id] = { name, group: false, count: rows.length, backfill: 'done', ...meta };
  }
  Object.assign(idx.names, names); archive.saveIndex('me001', idx);
  return analyze(archive, 'me001', settings, { now: NOW });
}

test('总数、天数、字数和原始消息逐项对得上', async t => {
  const f = demo(tmp(t), NOW), r = (await analyze(f.archive, f.owner, f.settings, { now: NOW })).report, rows = CAST.flatMap((_, i) => f.archive.read(f.owner, 'peer' + i)), mine = rows.filter(x => x.m);
  const days = new Set(rows.map(x => Math.floor((x.at + ZONE) / 86400000)));
  assert.equal(r.total, rows.length); assert.equal(r.sent, mine.length); assert.equal(r.days, days.size); assert.equal(r.people, 12);
  assert.equal(r.chars, mine.filter(x => x.ct === 'TEXT_MSG').reduce((n, x) => n + [...x.t.replace(/\s/g, '')].length, 0));
  assert.equal(r.image, mine.filter(x => x.ct === 'IMAGE_MSG').length);
  assert.equal(r.daily.reduce((n, x) => n + x[1], 0), rows.length); assert.equal(r.months.reduce((a, b) => a + b), rows.length);
  assert.equal(r.phrases.find(x => x.w === '收到').n, mine.filter(x => /收到/.test(x.t)).length);
  assert.equal(r.keywords.find(x => x.w === '评审').n, mine.filter(x => /评审/.test(x.t)).length);
});

test('最晚一条：凌晨算前一晚；回话中位数从对方第一句算起，隔夜的不算', async t => {
  const rows = [['peer', '03-02 10:00', '在忙吗'], ['peer', '03-02 10:01', '有个事'], ['me', '03-02 10:04', '你说'], ['me', '03-05 23:50', '还没睡'], ['me', '03-09 01:20', '改完了'], ['me', '03-10 05:30', '早'], ['peer', '03-11 18:00', '明天聊'], ['me', '03-12 09:00', '好']];
  const { report: r } = await small(t, [['peer', '云朵卷', rows]]);
  assert.equal(r.late.time, '01:20'); assert.equal(r.late.date, '2026-03-09'); assert.equal(r.early.time, '05:30');
  assert.equal(r.reply, null); // 样本太少不给结论
  const P = Core.createReport().person('x').done([{ at: 0, mine: false }, { at: 60000, mine: false }, { at: 240000, mine: true }, { at: 240000 + 5 * 3600000, mine: false }], { first: 0, last: 1 });
  assert.deepEqual(P.reply, [[240000], []]);
});

test('十枚本机徽章互不重复，每句话里都有数字；特点相同的一群人也不重名', async t => {
  const r = await result(t);
  assert.equal(new Set(r.people.map(p => p.tag)).size, 10); for (const p of r.people) assert.match(p.story, /\d|一样多/, p.tag);
  assert.equal(r.people.find(p => p.name === '薄荷熊').tag, '深夜电台');
  const same = Array.from({ length: 10 }, (_, i) => ['p' + i, '伙伴' + 'ABCDEFGHIJ'[i], Array.from({ length: 24 }, (_, k) => [k % 2 ? 'me' : 'p', `0${1 + k % 6}-1${k % 5} 10:${10 + k}`, '嗯'])]);
  const s = await small(t, same); assert.equal(new Set(s.people.map(p => p.tag)).size, 10);
});

test('记录中间可能缺一段的，不说「久别重逢」「今年新朋」', () => {
  const at = (mo, d, h) => Date.UTC(2026, mo - 1, d, h) - ZONE, items = [];
  for (const mo of [6, 11]) for (let i = 0; i < 80; i++) items.push({ at: at(mo, 2 + i % 20, 2 + i % 7) + i, mine: i % 2 === 1 });
  items.sort((a, b) => a.at - b.at);
  const p = { n: 160, m: 80, r: 80, d: 40, first: items[0].at, last: items.at(-1).at, openMe: 5, openThem: 5, late: 0, weekend: 0, lunch: 0 };
  const tags = complete => Core.traits(Core.createReport().person('x').done(items, p, { complete }), at(1, 1, 0)).map(x => x.tag);
  assert.ok(tags(true).includes('久别重逢') && tags(true).includes('今年新朋'));
  assert.ok(!tags(false).includes('久别重逢') && !tags(false).includes('今年新朋'));
});

test('关键词不带人名、网址、凭据和半句话', async t => {
  const line = '云朵卷 把仿真报告发到 https://a.example.com/secretpath 密码是 Abcd1234xyz 然后我们看看';
  const { report: r } = await small(t, [['peer', '云朵卷', Array.from({ length: 12 }, (_, i) => ['me', `03-02 10:${10 + i}`, line])]]);
  const w = r.keywords.map(x => x.w).join('|'); assert.match(w, /仿真/); assert.doesNotMatch(w, /云朵|朵卷|secret|example|abcd/i);
});

test('16 种人格都有名字，短语不重复；样本不够不给', () => {
  assert.equal(Object.keys(Core.TYPES).length, 16); assert.equal(new Set(Object.values(Core.TYPES).map(x => x[0])).size, 16);
  const hours = Array(24).fill(0); hours[10] = 90; hours[21] = 10;
  const base = { hours, mid: 60000, openMe: 30, openThem: 10, avg: 9, sent: 100 };
  assert.equal(Core.persona(base).code, '昼快起简'); hours[21] = 40; assert.equal(Core.persona({ ...base, mid: 600000, openThem: 60, avg: 30 }).code, '夜稳接详');
  assert.equal(Core.persona({ ...base, sent: 99 }), null);
});

test('名单缩短时，找不到的伙伴不崩溃，分享图不泄露姓名', async t => {
  const r = await result(t);
  r.people = r.people.slice(0, 1);
  r.report.fastMe = { who: 2, ms: 2000 };
  for (const anon of [false, true]) {
    const pages = View.slides(r, { nameOf: i => r.people[i].name, anon });
    assert.match(pages.find(p => p.key === 'reply').html, /一位伙伴/);
    if (anon) assert.ok(!pages.map(View.slideHtml).join('').includes(r.people[0].name));
  }
});

test('分享隐藏姓名：每一页都没有任何人的名字；没有数据的页不出现', async t => {
  const r = await result(t), names = r.people.map(p => p.name), opt = { nameOf: i => names[i] };
  const open = View.slides(r, opt).map(View.slideHtml).join(''), anon = View.slides(r, { ...opt, anon: true }).map(View.slideHtml).join('');
  assert.ok(open.includes(names[0])); for (const n of names) assert.ok(!anon.includes(n), n);
  assert.ok(!View.slides(r, { ...opt, hide: ['评审'] }).find(s => s.key === 'words').html.includes('评审'));
  const bare = structuredClone(r); Object.assign(bare.report, { late: null, reply: null, phrases: [], keywords: [], persona: null, chars: 10, haha: 0, ask: 0, wow: 0, image: 0, file: 0 });
  assert.deepEqual(View.slides(bare, opt).map(s => s.key), ['open', 'total', 'people', 'day', 'sum']);
  assert.doesNotMatch(open + anon, /undefined|NaN|null/);
});

test('名字和关键词里的尖括号按文字显示', async t => {
  const r = await result(t); r.report.keywords[0].w = '<img src=x>';
  const html = View.slides(r, { nameOf: () => '<b>x</b>' }).map(View.slideHtml).join(''); assert.ok(!html.includes('<img src=x>') && !html.includes('<b>x</b>'));
});

// ---- 增量审查 2 的反例（2026-12-23）----
test('只有最近几个月的档案，不把老同事说成今年新朋；导出和档案接不上时也不说久别重逢', async t => {
  const talk = (mo, n) => Array.from({ length: n }, (_, i) => [i % 2 ? 'me' : 'p', `${mo}-${String(2 + i % 20).padStart(2, '0')} 1${i % 6}:${10 + i % 50}`, '嗯']), only = ['今年新朋', '久别重逢'];
  const { WelinkArchive: A } = require('../core/company-assistant/archive'), X = require('../core/company-assistant/welink-export-import'), start = Date.UTC(2026, 0, 1) - ZONE;
  const run = async file => {
    const dir = tmp(t), service = { dir, settings: () => ({}), auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'me001' } }) }, now: () => NOW }, archive = service.archive = new A(service), idx = archive.loadIndex('me001'); idx.createdAt = NOW;
    archive.append('me001', { id: 'p', name: '甲甲', group: false }, talk('11', 160).map(([w, d, x], i) => ({ id: String(i + 1), at: Date.parse(`2026-${d.replace(' ', 'T')}:00Z`) - ZONE, a: w === 'me' ? 'me001' : 'p', t: x, ct: 'TEXT_MSG', ...(w === 'me' ? { m: 1 } : {}) })));
    idx.convs.p = { name: '甲甲', group: false, count: 160, backfill: 'done' }; archive.saveIndex('me001', idx);
    if (file) { const txt = talk('01', 40).concat(file === 'joined' ? [['p', '11-25 09:00', '嗯嗯嗯']] : []).map(([w, d, x]) => `${w === 'me' ? '我' : '甲甲'}(${w === 'me' ? 'me001' : 'p'})\t2026-${d}:00\r\n${x}`).join('\r\n\r\n').replace(/2026-01-02/g, '2026-01-01'); const out = X.importOne({ archive, owner: 'me001', buf: Buffer.from(txt), fileName: '甲甲.txt', isMine: a => a === 'me001' }); assert.equal(out.ok, true, out.reason); }
    const seen = []; const orig = Core.badges; Core.badges = (list, s) => { seen.push(...Core.traits(list[0], s).map(x => x.tag)); return orig(list, s); };
    try { await analyze(archive, 'me001', {}, { now: NOW }); } finally { Core.badges = orig; } return seen.filter(x => only.includes(x));
  };
  assert.deepEqual(await run(''), []); assert.deepEqual(await run('gap'), []); assert.ok((await run('joined')).includes('久别重逢')); assert.ok(start);
});

test('对方上午说完、下午另起话头，回话时间从新话头算', () => {
  const H = 3600000, P = Core.createReport().person('x').done([{ at: 0, mine: true }, { at: 60000, mine: false }, { at: 3 * H, mine: false }, { at: 3 * H + 30000, mine: true }], { first: 0, last: 1 });
  assert.deepEqual(P.reply[0], [30000]);
});

test('关键词里没有忽略名单的人、通讯录里没聊过的人、工号、忽略词、域名和已隐去的占位', async t => {
  const line = '王小明 和 李建国 看下 z00123456 的 仿真 git.example.cn/abc 和 www.portal.com 密码: qwer1234 以及 北极星 计划 report.docx';
  const { report: r } = await small(t, [['peer', '云朵卷', Array.from({ length: 12 }, (_, i) => ['me', `03-02 10:${10 + i}`, line])]], { ignoreConversations: [{ id: 'w1', name: '王小明' }], ignoreKeywords: ['北极星'] }, { z9: '李建国' });
  const w = r.keywords.map(x => x.w).join('|'); assert.match(w, /仿真/); assert.doesNotMatch(w, /小明|建国|Z0|北极|EXAMPLE|PORTAL|GIT|隐去|已隐|QWER|DOCX|REPORT/i);
});

test('记录不是从年初开始时，页面不写「全年」；徽章名里带着本人名字时，隐藏姓名也不露', async t => {
  const r = await result(t); r.scope.from = '2026-08-04'; r.people[0].tag = r.people[0].name + '专线';
  const html = View.slides(r, { nameOf: i => r.people[i].name, anon: true }).map(View.slideHtml).join(''); assert.doesNotMatch(html, /全年/); assert.ok(!html.includes(r.people[0].name));
});

test('隐藏姓名：Agent 写的徽章名带着姓名、英文名或称呼都换掉；各页都不说全年，有人没补到年初就留着入口', async t => {
  const r = await result(t), tag = (name, x) => { const q = structuredClone(r); q.people[0].name = name; q.people[0].tag = x; return View.slides(q, { nameOf: i => q.people[i].name, anon: true }).map(View.slideHtml).join(''); };
  for (const [n, x] of [['张三P7', '张三专线'], ['李四（经理）', '李四搭档'], ['ALICE', 'Alice铁粉'], ['李建国', '李总专线'], ['王小明', '老王搭子'], ['王小明', '小明同学']]) assert.ok(!tag(n, x).includes(x), x);
  assert.ok(tag('张三', '深夜电台').includes('深夜电台'));
  const html = whole => { r.scope.whole = whole; return View.slides(r, { nameOf: () => 'x' }).map(View.slideHtml).join(''); };
  assert.doesNotMatch(html(true), /全年|data-abr-short/); assert.doesNotMatch(html(false), /全年/); assert.match(html(false), /data-abr-short/);
});

test('各项都不算突出的十个人：先给十人里最明显的特点，不都叫「几月搭子」', () => {
  const start = Date.UTC(2026, 0, 1) - 28800000, DAY = 86400000, report = Core.createReport();
  // 每人 5 个月、每月 160 条；前五位只在某一项上比别人略多，都不到单独发徽章的门槛
  [{ haha: 18 }, { thanks: 14 }, { image: 24 }, { file: 9 }, { ask: 22 }, {}, {}, {}, {}, {}].forEach((x, i) => {
    const P = report.person('u' + i), items = [];
    for (let m = 0; m < 5; m++) for (let k = 0; k < 160; k++) items.push({ at: start + (215 + m * 30 + (k % 20)) * DAY + (10 + (k % 6)) * 3600000 + k * 400000, mine: k % 12 < 7 });
    items.sort((a, b) => a.at - b.at);
    let asked = 0;
    items.forEach((it, n) => {
      let row = { t: n < (x.haha || 0) ? '哈哈哈' : n < (x.thanks || 0) ? '谢谢你' : '这件事按计划走', ct: 'TEXT_MSG' };
      if (n < (x.image || 0)) row = { t: '', ct: 'IMAGE_MSG' }; else if (n < (x.file || 0)) row = { t: '', ct: 'FILE_MSG' }; else if (!it.mine && asked < (x.ask || 0)) { asked++; row = { t: '这样可以吗？', ct: 'TEXT_MSG' }; }
      P.take(row, it.mine);
    });
    const m = items.filter(y => y.mine).length;
    P.done(items, { n: items.length, m, r: items.length - m, d: 100, first: items[0].at, last: items.at(-1).at, openMe: 10, openThem: 10, late: 0, weekend: 0, lunch: 0 }, { complete: false });
  });
  const got = Core.badges(report.people, start).map(x => x.tag);
  assert.equal(new Set(got).size, 10, got.join());
  for (const [i, tag] of [[0, '快乐源泉'], [1, '暖心伙伴'], [2, '斗图选手'], [3, '文件快递'], [4, '追问达人']]) assert.equal(got[i], tag, got.join());
});

// ---- 新界面（2026-12-24）----
const pageOf = (r, key, o = {}) => View.slideHtml(View.slides(r, { nameOf: i => r.people[i].name, ...o }).find(s => s.key === key));

test('稿纸：行首不落标点也不重字；分享图只填口头禅，不夹带关键词', async t => {
  const r = await result(t); r.report.chars = 90000;
  r.report.phrases = ['好的', '收到', '哈哈', '谢谢', '辛苦了'].map(w => ({ w, n: 9 })); r.report.keywords = ['稍等', '评审', '数据', '版本', '交付', '方案', '北斗计划'].map(w => ({ w, n: 9 }));
  const cells = html => [...html.matchAll(/<text x="([\d.]+)" y="([\d.]+)"[^>]*font-size="21"[^>]*>(.)<\/text>/g)].map(m => ({ x: +m[1], y: +m[2], ch: m[3] }));
  const open = cells(pageOf(r, 'chars')), x0 = Math.min(...open.map(c => c.x)), text = open.map(c => c.ch).join('');
  assert.ok(open.length > 60); for (const c of open.filter(c => c.x === x0)) assert.doesNotMatch(c.ch, /[，。]/);
  assert.doesNotMatch(text, /版版|数数|评评|交交|方方|收收/); assert.match(text, /北斗/);
  const anon = cells(pageOf(r, 'chars', { anon: true })).map(c => c.ch).join(''); assert.match(anon, /好的/); assert.doesNotMatch(anon, /北斗|评审|数据/);
});

test('圆桌：每个人都坐在桌面里，整张桌子都在画框里', async t => {
  const html = pageOf(await result(t), 'people'), [vx, vy, vw, vh] = html.match(/abr-crowd" viewBox="([^"]+)"/)[1].split(' ').map(Number);
  const [table, , ...seats] = [...html.slice(html.indexOf('abr-crowd')).matchAll(/<circle cx="(-?[\d.]+)" cy="(-?[\d.]+)" r="([\d.]+)" fill="(?:#FBF5E8|none|#FFFDF8|#F6E7C8)"/g)].map(m => m.slice(1, 4).map(Number));
  assert.ok(seats.length >= 5); const [cx, cy, R] = table;
  assert.ok(cx - R >= vx && cy - R >= vy && cx + R <= vx + vw && cy + R <= vy + vh);
  for (const [x, y, k] of seats) assert.ok(Math.hypot(x - cx, y - cy) + k <= R, [x, y, k].join());
});

test('每一页年度报告和分享海报都配齐了随包的练秋湖水彩背景图', async t => {
  const Scenes = require('../renderer/annual-badges-scenes');
  const r = await result(t), all = View.slides(r, { nameOf: i => r.people[i].name });
  assert.ok(all.length >= 10);
  const used = new Set();
  for (const s of all) {
    const id = Scenes.sceneIdOf(s.key);
    assert.ok(Scenes.SCENES[id], `missing scene for ${s.key}`);
    assert.ok(fs.existsSync(Scenes.sceneFile(id)), `missing webp file for ${id}`);
    used.add(id);
    const dom = View.slideHtml(s);
    assert.match(dom, /abr-has-scene/);
    assert.match(dom, new RegExp(`style="[^"]*--scene:url\\('assets/annual-badges-bg/${id}\\.webp'\\);--scene-pos:[^"]+"`));
    const inline = View.slideHtml(s, { inlineScene: true });
    assert.match(inline, /style="[^"]*--scene:url\('data:image\/webp;base64,[^']+'\);--scene-pos:[^"]+"/);
  }
  assert.equal(used.size, all.length, '每一页报告使用不同的练秋湖风景');
  for (const kind of ['top', 'person', 'self', 'letter']) {
    const id = Scenes.sceneIdOf(kind);
    assert.ok(fs.existsSync(Scenes.sceneFile(id)), `missing poster scene for ${kind}`);
  }
});

test('圆桌：很长的名字缩小或截断，不冲出自己的圆；标题也不叠成好几行', async t => {
  const r = await result(t), wide = s => [...s].reduce((n, c) => n + (c.codePointAt(0) < 0x2e80 ? .58 : 1), 0);
  const html = pageOf(r, 'people', { nameOf: i => 'Alexander Konstantin 欧阳锋' + i + '（外部顾问）' });
  const seats = [...html.matchAll(/r="([\d.]+)" fill="#(?:FFFDF8|F6E7C8)"[\s\S]*?<text [^>]*font-size="([\d.]+)"[^>]*>([^<]+)</g)]; assert.ok(seats.length >= 5);
  for (const [, rad, size, name] of seats) { assert.ok(+size >= 12); assert.ok(wide(name) * size <= rad * 1.5, name); assert.match(name, /^Al/); }
  assert.ok(wide(html.match(/abr-name">([^<]+)</)[1]) <= 9.01);
  assert.ok(pageOf(r, 'people').includes(`>${r.people[0].name}</text>`));
});

test('隐藏姓名：徽章名提到榜上另一位同事也换掉', async t => {
  const r = await result(t); r.people[0].name = '张三'; r.people[1].name = '李四光'; r.people[0].tag = '李四助攻王'; r.people[1].tag = '快乐源泉';
  const html = View.slides(r, { nameOf: () => 'x', anon: true }).map(View.slideHtml).join(''); assert.ok(!html.includes('李四')); assert.ok(html.includes('快乐源泉'));
  // 单独分析张三：结果里只有他一个人，十佳里的李四光也要认得
  const one = { ...r.people[0], story: '张三总和李四光一起出现。' }, out = View.unnamed(one, r.people);
  assert.deepEqual([out.tag, out.story], ['老搭档', 'TA总和同事一起出现。']); assert.equal(View.unnamed(r.people[1], r.people).tag, '快乐源泉'); assert.equal(one.tag, '李四助攻王');
});

test('藏词：只剩几个或全藏了，这一页和「全部恢复」都还在', async t => {
  const r = await result(t); r.report.keywords = r.report.keywords.slice(0, 6); const all = r.report.keywords.map(x => x.w);
  for (const hide of [all.slice(0, 1), all.slice(0, 5), all]) { const html = pageOf(r, 'words', { hide }); assert.match(html, /data-abr-tip/); assert.doesNotMatch(html, /undefined|NaN/); assert.ok(hide.every(w => !html.includes(`>${w}<`))); }
});

test('总结票根：没有口头禅、也没怎么「哈哈」时，不摆一个 0 出来', async t => {
  const r = await result(t); Object.assign(r.report, { phrases: [], haha: 0 });
  const html = pageOf(r, 'sum'); assert.doesNotMatch(html, /<b class="abr-num">0<\/b>|哈哈/); assert.match(html, /条在.+月，最热闹/); assert.equal((html.match(/<div><b class="abr-num">/g) || []).length, 6);
});

test('同一个数各处写法一致：平均字数只取整一次；没到 15% 的不写成 15%', () => {
  const hours = Array(24).fill(0); hours[10] = 854; hours[21] = 146; const base = { hours, mid: 60000, openMe: 30, openThem: 10, avg: 8.46, sent: 1000 };
  const p = Core.persona(base); assert.equal(p.code[0], '昼'); assert.match(p.dims[0].text, /^14% /);
  assert.match(p.dims[3].text, /平均一条 8 个字/); hours[21] = 200; assert.match(Core.persona(base).dims[0].text, /^19% /);
});

test('只给一部分人补了全年：月份走势只按这几位算，并写明是几位；不把没补的人堆到后几个月', async t => {
  const rows = months => months.flatMap(m => Array.from({ length: 20 }, (_, i) => [i % 2 ? 'me' : 'x', `${String(m).padStart(2, '0')}-${String(i + 1).padStart(2, '0')} 10:00`, '看一下这份材料'])), all = Array.from({ length: 12 }, (_, i) => i + 1);
  const old = { oldestAt: Date.parse('2026-01-01T01:00:00Z') }, late = { oldestAt: Date.parse('2026-09-01T01:00:00Z') };
  const convs = [...Array.from({ length: 5 }, (_, i) => ['f' + i, '全年' + i, rows(all), old]), ...Array.from({ length: 30 }, (_, i) => ['p' + i, '近期' + i, rows([9, 10, 11, 12]), late])];
  const r = (await small(t, convs)).report; assert.equal(r.monthsOf, 5); assert.ok(Math.max(...r.months.slice(0, 11)) - Math.min(...r.months.slice(0, 11)) <= 10, r.months.join());
});
