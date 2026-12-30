'use strict';
// WeLink 客户端导出（TXT）补档：解析、与档案对照、导入存取、年度徽章统计合并。
// 格式依据 2026-12-23 公司真机两份本人导出的结构统计（消息头「显示名(账号)<TAB>日期 时:分:秒」、无标题行、同秒多条），
// 这里的文字和账号都是虚构的。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createHash } = require('node:crypto');
const W = require('../core/company-assistant/welink-export-import');
const { WelinkArchive } = require('../core/company-assistant/archive');
const { analyze } = require('../core/company-assistant/annual-badges');

const ZONE = 8 * 3600000;
const bj = (y, mo, d, h = 9, mi = 0, s = 0) => Date.UTC(y, mo - 1, d, h, mi, s) - ZONE;
const head = (name, acc, at) => { const d = new Date(at + ZONE); const p = n => String(n).padStart(2, '0'); return `${name}(${acc})\t${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`; };
const txtOf = msgs => msgs.map(([name, acc, at, body]) => head(name, acc, at) + '\r\n' + body).join('\r\n\r\n') + '\r\n';
const sha = f => createHash('sha256').update(fs.readFileSync(f)).digest('hex');

test('消息头要严格：带秒、TAB、账号括号，正文里像时间的行算正文', () => {
  const p = W.parse(Buffer.from('\uFEFF' + [
    '小麦(u100)\t2026-01-03 09:00:01', '第一行', '2026-01-03 09:05 会上说的时间', '  2026-01-03 09:06:07', '',
    '小麦(u100)\t2026-01-03 09:00:01', '同一秒第二条',
    '小麦 2026-01-03 09:00:02', // 没有括号账号和 TAB：正文
    '星星(u200)\t2026/1/4 10:00:00', '[图片]',
  ].join('\r\n')));
  assert.equal(p.rows.length, 3);
  assert.equal(p.leading, 0);
  assert.equal(p.rows[0].text, '第一行\n2026-01-03 09:05 会上说的时间\n  2026-01-03 09:06:07');
  assert.equal(p.rows[1].text, '同一秒第二条\n小麦 2026-01-03 09:00:02');
  assert.deepEqual([p.rows[0].at, p.rows[0].account, p.rows[0].name], [bj(2026, 1, 3, 9, 0, 1), 'u100', '小麦']);
  assert.equal(p.rows[2].ct, 'IMAGE');
  assert.equal(p.from, bj(2026, 1, 3, 9, 0, 1));
});

test('GB18030 与 UTF-16 的导出也认得；不是导出的文件解析出 0 条', () => {
  const s = '小麦(u100)\t2026-02-01 08:00:00\n你好\n';
  const gb = Buffer.from([0xd0, 0xa1, 0xc2, 0xf3]); // 「小麦」的 GB18030 编码
  const buf = Buffer.concat([gb, Buffer.from('(u100)\t2026-02-01 08:00:00\n\xc4\xe3\xba\xc3\n', 'latin1')]);
  assert.equal(W.parse(buf).rows[0].name, '小麦');
  const u16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')]);
  assert.equal(W.parse(u16).rows[0].text, '你好');
  assert.equal(W.parse(Buffer.from('随便一段文字\n2026-01-01 10:00:00\n')).rows.length, 0);
});

test('对照：同一人同秒多条都保留，档案独有的不动，账号写法不同的学出对应，重放 id 不变', () => {
  const me = 'u100', peer = 'u200';
  const archive = [
    { id: '1', at: bj(2026, 8, 4, 10, 0, 0) + 120, a: peer }, { id: '2', at: bj(2026, 8, 4, 10, 0, 5) + 999, a: me, m: 1 },
    { id: '3', at: bj(2026, 8, 5, 11, 0, 0), a: peer }, { id: '4', at: bj(2026, 8, 6, 11, 0, 0), a: peer, ct: 'SYSTEM' },
  ];
  const txt = W.parse(txtOf([
    ['我', 'U100', bj(2026, 1, 3, 9, 0, 1), '早'], ['我', 'U100', bj(2026, 1, 3, 9, 0, 1), '早'], ['他', 'x-u200', bj(2026, 1, 3, 9, 0, 1), '早啊'],
    ['他', 'x-u200', bj(2026, 8, 4, 10, 0, 0), 'a'], ['我', 'U100', bj(2026, 8, 4, 10, 0, 5), 'b'], ['他', 'x-u200', bj(2026, 8, 5, 11, 0, 0), 'c'],
    ['他', 'x-u200', bj(2026, 12, 23, 9, 0, 0), '新的'],
  ])).rows;
  const isMine = a => a.toLowerCase() === me;
  const r = W.plan(archive, txt, { isMine, peer, convId: peer, names: { u200: '他' } });
  assert.equal(r.stats.matched, 3);
  assert.equal(r.stats.byAlias, 2); // x-u200 ↔ u200 由两处「这一秒只有一条」学出，并有档案里的显示名佐证
  assert.equal(r.stats.added, 4);
  assert.deepEqual([r.stats.before, r.stats.after, r.stats.inside], [3, 1, 0]);
  const early = r.rows.filter(x => x.at === bj(2026, 1, 3, 9, 0, 1));
  assert.equal(early.length, 3);
  assert.equal(new Set(early.map(x => x.id)).size, 3); // 同秒同人同字也各算一条
  assert.ok(early.filter(x => x.m).every(x => isMine(x.a)));
  assert.equal(early.find(x => !x.m).a, peer); // 对方写成档案里的账号写法，私聊统计才认得
  assert.deepEqual(W.plan(archive, txt, { isMine, peer, convId: peer, names: { u200: '他' } }).rows.map(x => x.id), r.rows.map(x => x.id));
});

test('读取时去重：档案后来取到了同一秒同一人的第 1 条，只抵掉第 1 条', () => {
  const at = bj(2026, 9, 1, 9, 0, 0);
  const imported = [{ id: 'xa', at, a: 'u1', s: 1 }, { id: 'xb', at, a: 'u1', k: 2 }, { id: 'xc', at, a: 'u2', s: 1 }];
  assert.deepEqual(W.dedupe([{ at: at + 300, a: 'U1' }], imported).map(r => r.id), ['xb', 'xc']);
});

function setup(t, { now = bj(2026, 12, 23, 12) } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-import-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settings = { ignoreKeywords: [], ignoreConversations: [{ id: 'u900' }] };
  const auth = { state: 'online', login: { ok: true, uid: 'u100' } };
  const service = { dir, settings: () => settings, auth: { status: () => auth }, now: () => now };
  const archive = service.archive = new WelinkArchive(service);
  const owner = 'u100', idx = archive.loadIndex(owner);
  const rows = [];
  for (let d = 0; d < 20; d++) {
    rows.push({ id: String(1000 + 2 * d), at: bj(2026, 8, 4 + d, 10), a: 'u200', t: '档案里的话', ct: 'TEXT_MSG' });
    rows.push({ id: String(1001 + 2 * d), at: bj(2026, 8, 4 + d, 10, 1), a: owner, t: '好的', ct: 'TEXT_MSG', m: 1 });
  }
  archive.append(owner, { id: 'u200' }, rows);
  idx.convs.u200 = { name: '星星', group: false, count: rows.length, backfill: 'done', oldestAt: rows[0].at };
  idx.convs.g1 = { name: '春天项目组', group: true, count: 0 };
  idx.convs.u900 = { name: '不看的人', group: false, count: 0 };
  idx.names = { u200: '星星' };
  archive.saveIndex(owner, idx);
  return { dir, service, archive, owner, settings, auth, now };
}
const ctx = owner => ({ isMine: a => a.toLowerCase() === owner, excluded: id => id === 'u900' });

function listed(t, { ocr = '张景', name = '张璟', tag = 'z00200200', writer = tag, ignore = '', verified = true } = {}) {
  const x = setup(t), { archive, owner } = x;
  const rows = [['我', owner, bj(2026, 3, 1, 9), '收到']];
  if (writer) rows.push([name, writer, bj(2026, 3, 1, 10), '周一开会']);
  const result = W.importOne({ archive, owner, buf: Buffer.from(txtOf(rows)), ...ctx(owner),
    target: { id: '200200', name: ocr, group: false, fromList: true }, own: true, verified,
    fileName: name + (tag ? '(' + tag + ')' : '') + '.txt', excluded: (_, m) => !!ignore && m.name === ignore });
  return { ...x, result, convs: archive.imports().loadIndex(owner).convs };
}
test('自动补齐：文件没编号、姓名错一字，需要本人和唯一同号同事同时发言', t => {
  const { result, convs } = listed(t, { tag: '', writer: 'z00200200' });
  assert.ok(result.ok); assert.equal(convs.z00200200.name, '张璟');
  assert.deepEqual(listed(t, { tag: '', writer: 'z00200200', ignore: '张景' }).convs, {});
});
test('自动补齐：同名错号即使文件标对也拒收，区分五种名单诊断且不泄露身份', () => {
  const target = { id: '200200', name: '张景', group: false, fromList: true };
  for (const [why, verified, fileName, accounts] of [
    ['list-sender-diff', true, '张景(z00200200).txt', ['z00300300']],
    ['list-sender-diff', true, '张景.txt', ['z00300300']],
    ['list-unverified', false, '张景.txt', ['z00200200']],
    ['list-tag-diff', true, '张景(z00200201).txt', ['z00200200']],
    ['list-multi-peer', true, '张景.txt', ['z00200200', 'z00300300', 'z00400400']],
    ['list-name-diff', true, '张璟.txt', ['z00200200']],
  ]) {
    const diag = {}, rows = accounts.map(account => ({ account, name: fileName.slice(0, 2) }));
    assert.equal(W.identify({ rows, target, verified, fileName, index: { convs: {} }, isMine: () => false, diag }), null);
    assert.equal(diag.subReason, why);
    for (const k of ['verified', 'hasTag', 'tagMatched', 'senderMatched', 'nameMatched']) assert.equal(typeof diag[k], 'boolean');
    assert.doesNotMatch(JSON.stringify(diag), /张|00200200|00300300/);
  }
});
test('名单识字错一字且编号已核对，显示导出原名，保留两种名字供忽略检查', t => {
  for (const opts of [{}, { ocr: '张 · 景' }]) {
    const { result, convs } = listed(t, opts);
    assert.equal(result.ok, true);
    const m = convs.z00200200;
    assert.equal(m.name, '张璟');
    assert.ok(m.names.includes(opts.ocr || '张景'));
  }
  for (const ignore of ['张景', '张璟']) assert.equal(listed(t, { ignore }).result.reason, 'ignored');
});
test('名单识字容错不接收完全不同姓名、无对方发言的错字、错号或未核对的文件', t => {
  for (const opts of [{ ocr: '月亮', name: '星星' }, { writer: '' }, { tag: 'z00200201' }, { verified: false }]) {
    const { result, convs } = listed(t, opts);
    assert.equal(result.reason, 'mismatch');
    assert.deepEqual(convs, {});
  }
});
test('名单识字核对后保留八位数字工号，完整字母号优先，连上消息服务后只算一人', async t => {
  for (const opts of [{ tag: '00200200', writer: '' }, { tag: '', writer: '00200200' }, { tag: '00200200', writer: 'z00200200' }]) {
    const { convs } = listed(t, { ...opts, ocr: '张璟' });
    assert.ok(convs[opts.writer || opts.tag]?.alts.includes('200200'));
  }
  const { archive, owner, settings, now, convs } = listed(t, { tag: '00200200', ocr: '张璟' });
  assert.equal(convs['00200200']?.name, '张璟');
  const idx = archive.loadIndex(owner), id = 'z00200200';
  idx.convs[id] = { name: '张璟', group: false, count: 2, backfill: 'done' };
  archive.append(owner, { id }, [{ id: '1', at: bj(2026, 3, 1, 9), a: owner, m: 1, t: '收到', ct: 'TEXT_MSG' },
    { id: '2', at: bj(2026, 3, 1, 10), a: id, t: '周一开会', ct: 'TEXT_MSG' }]);
  archive.saveIndex(owner, idx);
  const a = await require('../core/company-assistant/annual-badges').analyze(archive, owner, settings, { now });
  assert.deepEqual(a.people.filter(p => p.name === '张璟').map(p => p.n), [2]);
});

test('导入：认出私聊、原档案不改、重放不重复、没有本人发言 / 忽略名单 / 认不出的都不收，撤销只删导入', t => {
  const { archive, owner } = setup(t);
  const msgFile = archive.file(owner, 'u200'), idxFile = path.join(archive.root(owner), 'index.json');
  const before = [sha(msgFile), sha(idxFile)];
  const early = [];
  for (let d = 0; d < 30; d++) { early.push(['星星', 'u200', bj(2026, 1, 2 + d, 9), '一月的话']); early.push(['我', 'u100', bj(2026, 1, 2 + d, 9, 0, 30), '收到']); }
  const overlap = [['星星', 'u200', bj(2026, 8, 4, 10), '档案里的话'], ['我', 'u100', bj(2026, 8, 4, 10, 1), '好的']];
  const buf = Buffer.from(txtOf([...early, ...overlap]));
  const r = W.importOne({ archive, owner, buf, fileName: '星星.txt', ...ctx(owner) });
  assert.equal(r.ok, true);
  assert.equal(r.group, false);
  assert.equal(r.stats.added, 60);
  assert.equal(r.stats.matched, 2);
  assert.deepEqual([sha(msgFile), sha(idxFile)], before);
  assert.equal(archive.imports().read(owner, 'u200').length, 60);
  assert.equal(W.importOne({ archive, owner, buf, fileName: '星星.txt', ...ctx(owner) }).dup, true);
  // 同样内容另存一份（文件哈希不同）：按行 id 幂等，不重复
  const again = W.importOne({ archive, owner, buf: Buffer.concat([buf, Buffer.from('\r\n')]), fileName: '星星(1).txt', ...ctx(owner) });
  assert.equal(again.stats.added, 0);
  assert.equal(archive.imports().read(owner, 'u200').length, 60);
  assert.equal(W.importOne({ archive, owner, buf: Buffer.from(txtOf([['星星', 'u200', bj(2026, 1, 5), '只有对方']])), fileName: '星星.txt', ...ctx(owner) }).reason, 'no-self');
  assert.equal(W.importOne({ archive, owner, buf: Buffer.from(txtOf([['不看', 'u900', bj(2026, 1, 5), 'x'], ['我', 'u100', bj(2026, 1, 5, 9, 1), 'y']])), fileName: '不看的人.txt', ...ctx(owner) }).reason, 'ignored');
  assert.equal(fs.existsSync(archive.imports().file(owner, 'u900')), false);
  assert.equal(W.importOne({ archive, owner, buf: Buffer.from(txtOf([['路人', 'u777', bj(2026, 1, 5), 'x'], ['我', 'u100', bj(2026, 1, 5, 9, 1), 'y']])), fileName: '聊天记录.txt', ...ctx(owner) }).reason, 'unknown-conv');
  assert.equal(W.importOne({ archive, owner, buf: Buffer.from('not an export'), fileName: 'a.txt', ...ctx(owner) }).reason, 'not-export');
  archive.imports().clear(owner);
  assert.deepEqual([sha(msgFile), sha(idxFile)], before);
  assert.equal(archive.imports().read(owner, 'u200').length, 0);
});

test('群导出按文件名认成群，不会算进任何人的私聊；群里只有一位别人发言也不当私聊', t => {
  const { archive, owner } = setup(t);
  const buf = Buffer.from(txtOf([['星星', 'u200', bj(2026, 2, 1, 9), '群里说'], ['我', 'u100', bj(2026, 2, 1, 9, 1), '群里回']]));
  const r = W.importOne({ archive, owner, buf, fileName: '春天项目组_聊天记录.txt', ...ctx(owner) });
  assert.equal(r.ok, true);
  assert.equal(r.group, true);
  assert.equal(archive.imports().read(owner, 'u200').length, 0);
});

test('换了账号就不写；年度徽章把导出补的私聊算进来，并报出补了多少', async t => {
  const { archive, owner, settings, auth, now } = setup(t);
  const early = [];
  for (let d = 0; d < 30; d++) { early.push(['星星', 'u200', bj(2026, 1, 1 + d, 9), '一月的话']); early.push(['我', 'u100', bj(2026, 1, 1 + d, 9, 0, 30), '收到']); }
  early.push(['星星', 'u200', bj(2026, 8, 4, 10), '档案里的话']); // 与档案重合，不重复计
  const base = await analyze(archive, owner, settings, { now });
  assert.equal(base.people[0].n, 40);
  auth.login.uid = 'u999';
  assert.equal(W.importOne({ archive, owner, buf: Buffer.from(txtOf(early)), fileName: '星星.txt', ...ctx(owner) }).reason, 'account');
  auth.login.uid = owner;
  assert.equal(W.importOne({ archive, owner, buf: Buffer.from(txtOf(early)), fileName: '星星.txt', ...ctx(owner) }).stats.added, 60);
  const merged = await analyze(archive, owner, settings, { now });
  assert.equal(merged.people[0].n, 100);
  assert.equal(merged.first, '2026-01-01');
  assert.deepEqual(merged.scope.imported, { convs: 1, messages: 60, from: '2026-01-01' });
  assert.equal(merged.partial, false);
  // 只在导出里出现过的私聊（档案里没有这位）也统计；忽略名单里的照样不算
  const only = [['月亮', 'u300', bj(2026, 3, 1, 9), '三月'], ['我', 'u100', bj(2026, 3, 1, 9, 1), '回']];
  assert.equal(W.importOne({ archive, owner, buf: Buffer.from(txtOf(only)), fileName: '月亮.txt', ...ctx(owner) }).ok, true);
  const more = await analyze(archive, owner, settings, { now });
  assert.equal(more.people.length, 2);
  assert.equal(more.partial, true); // 只有导出、且没到年初：不能说补全
  // 一位是全年、一位只有后来的：范围从 1 月起，但要说清楚只有一位是全年（2026-12-24 用户问「会不会导漏了，统计不准」）
  assert.equal(merged.scope.part, null); assert.equal(more.scope.from, '2026-01-01'); assert.deepEqual(more.scope.part, { full: 1, share: 98, from: '2026-03-01' });
  assert.deepEqual(more.people.map(p => p.whole), [true, false]);
  assert.equal(more.report.monthsOf, 1); assert.equal(more.report.months[2], 0); assert.equal(more.report.total, 102); // 月份走势不掺只有近几个月的人，总数照算
  settings.ignoreConversations.push({ id: 'u300' });
  assert.equal((await analyze(archive, owner, settings, { now })).people.length, 1);
});

test('文档下 HistoryRecord* 目录里的 TXT 能找到，别的目录不碰', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-docs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [p, body] of [['HistoryRecord/a.txt', 'x'], ['HistoryRecord(2)/sub/b.txt', 'y'], ['HistoryRecord/c.bak', 'z'], ['Other/d.txt', 'w']]) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), body);
  }
  assert.deepEqual(W.findExports(dir).map(f => f.name).sort(), ['a.txt', 'b.txt']);
});

// ---- 抽核反例的回归（2026-12-23）：走真实调用链（importOne 落盘 → analyze 读回）----
test('同一人同一秒两条、档案只有第一条：补进第二条，读回 2 条；档案后来追上也不多算、不少算', async t => {
  const { archive, owner, settings, now } = setup(t);
  const at = bj(2026, 8, 10, 15, 0, 0);
  archive.append(owner, { id: 'u200' }, [{ id: '5001', at: at + 100, a: 'u200', t: '第一条', ct: 'TEXT_MSG' }]);
  const msgs = [['星星', 'u200', at, '第一条'], ['星星', 'u200', at, '第二条'], ['我', 'u100', at + 60000, '好']];
  const r = W.importOne({ archive, owner, buf: Buffer.from(txtOf(msgs)), fileName: '星星.txt', ...ctx(owner) });
  assert.equal(r.stats.added, 2); // 第二条 + 「好」（档案里没有）
  const count = async () => (await analyze(archive, owner, settings, { now })).people[0].n;
  const base = 41; // 夹具 40 条 + 上面追加的 1 条
  assert.equal(await count(), base + 2);
  // 档案后来自己取到了第二条：总数不变
  archive.cache.clear();
  archive.append(owner, { id: 'u200' }, [{ id: '5002', at: at + 300, a: 'u200', t: '第二条', ct: 'TEXT_MSG' }]);
  assert.equal(await count(), base + 2);
  // 同一份再导一遍：不重复
  assert.equal(W.importOne({ archive, owner, buf: Buffer.concat([Buffer.from(txtOf(msgs)), Buffer.from('\r\n')]), fileName: '星星.txt', ...ctx(owner) }).stats.added, 0);
  assert.equal(await count(), base + 2);
});

test('自动导出给了目标会话也要核对：别人的聊天、群混进私聊、文件名对不上都不写', t => {
  const { archive, owner } = setup(t);
  const target = { id: 'u200', group: false, name: '星星' };
  const write = (msgs, fileName) => W.importOne({ archive, owner, buf: Buffer.from(txtOf(msgs)), fileName, target, ...ctx(owner) });
  assert.equal(write([['甲', 'u501', bj(2026, 2, 1), 'x'], ['我', 'u100', bj(2026, 2, 1, 9, 1), 'y']], '星星.txt').reason, 'mismatch');
  assert.equal(write([['星星', 'u200', bj(2026, 2, 1), 'x'], ['乙', 'u502', bj(2026, 2, 1, 9, 1), 'z'], ['我', 'u100', bj(2026, 2, 1, 9, 2), 'y']], '星星.txt').reason, 'mismatch');
  assert.equal(write([['星星', 'u200', bj(2026, 2, 1), 'x'], ['我', 'u100', bj(2026, 2, 1, 9, 1), 'y']], '月亮.txt').reason, 'mismatch');
  assert.equal(write([['我', 'u100', bj(2026, 2, 1, 9, 1), '只有我说话']], '星星.txt').reason, 'mismatch');
  assert.equal(archive.imports().read(owner, 'u200').length, 0);
  assert.equal(write([['星星', 'U200', bj(2026, 2, 1), 'x'], ['我', 'u100', bj(2026, 2, 1, 9, 1), 'y']], '星星_聊天记录.txt').ok, true);
});

test('不存在的日期（2 月 29 日、4 月 31 日）不当消息头', () => {
  const p = W.parse(Buffer.from('星星(u200)\t2026-02-28 09:00:00\r\n正常\r\n星星(u200)\t2026-02-29 09:00:00\r\n错日期\r\n星星(u200)\t2026-04-31 09:00:00\r\n也错\r\n'));
  assert.equal(p.rows.length, 1);
  assert.match(p.rows[0].text, /错日期/);
});

test('只凭同秒学账号对应不够：本体不同、名字也对不上的不认作同一人', () => {
  const archive = [{ at: bj(2026, 8, 4, 10), a: 'u200' }, { at: bj(2026, 8, 5, 10), a: 'u200' }, { at: bj(2026, 8, 6, 10), a: 'u200' }];
  const txt = W.parse(txtOf([['路人', 'k777', bj(2026, 8, 4, 10), 'a'], ['路人', 'k777', bj(2026, 8, 5, 10), 'b'], ['路人', 'k777', bj(2026, 8, 6, 10), 'c']])).rows;
  assert.equal(W.plan(archive, txt, { names: { u200: '星星' } }).alias, 0);
  const same = W.parse(txtOf([['星星', 'k777', bj(2026, 8, 4, 10), 'a'], ['星星', 'k777', bj(2026, 8, 5, 10), 'b']])).rows;
  assert.equal(W.plan(archive, same, { names: { u200: '星星' } }).alias, 1);
});

test('同一个人两个工号：会话记一个、发言是另一个，认得出也导得进；多一位发言人、名字或内容对不上的不认', t => {
  const { archive, owner } = setup(t), mine = a => a === owner, old = 'a00123456', now2 = 'a00765432', idx = archive.loadIndex(owner), at = i => bj(2026, 9, 1 + i, 10);
  const rows = Array.from({ length: 6 }, (_, i) => ({ id: String(7000 + i), at: at(i), a: i % 2 ? owner : now2, t: '第' + i + '次对方案', ct: 'TEXT_MSG', ...(i % 2 ? { m: 1 } : {}) }));
  archive.append(owner, { id: old, name: '橙子', group: false }, rows); idx.convs[old] = { name: '橙子', group: false, count: 6, backfill: 'done' }; idx.names[old] = '橙子'; idx.names[now2] = '橙子'; archive.saveIndex(owner, idx);
  assert.equal(W.altId(archive.read(owner, old), old, mine), now2);
  assert.equal(W.altId([...rows, { a: 'a00999999', t: 'x' }], old, mine), '', '还有第三个人');
  assert.equal(W.altId(rows.map(r => ({ ...r, a: r.m ? owner : old })), old, mine), '', '本来就一个工号');
  assert.equal(W.altId([...rows, { a: old, t: '我也说过', at: at(9) }], old, mine), '', '会话那个工号自己也发过言');
  assert.equal(W.altId(rows.slice(0, 3), old, mine), '', '太少');
  assert.equal(W.altId(rows.map(r => ({ ...r, at: at(0) })), old, mine), '', '都在同一秒，写入时核对不了');
  const say = (name, id, f = x => x) => Buffer.from(txtOf([[name, id, bj(2026, 1, 5, 9), '年初的事'], ...rows.map((r, i) => r.m ? ['我', 'u100', at(i), r.t] : [name, id, at(i), f(r.t)])]));
  const put = (buf, file) => W.importOne({ archive, owner, buf, fileName: file, target: { id: old, group: false, name: '橙子' }, ...ctx(owner) });
  assert.equal(put(say('橙子', now2, x => x + '了'), '橙子(00765432).txt').reason, 'mismatch', '内容一处都对不上');
  assert.equal(put(say('柚子', now2), '柚子(00765432).txt').reason, 'mismatch', '名字不对');
  const r = put(say('橙子', now2), '橙子(00765432).txt'); assert.equal(r.ok, true, r.reason);
  const got = archive.imports().read(owner, old); assert.deepEqual([got.length, got[0].t, got[0].a], [1, '年初的事', now2], '只补年初那条，写进原来的会话，发言人和档案里一致');
});

test('本人 + 被忽略者的导出交给另一位允许的私聊：拒收、不落盘，年度统计仍是原来的条数；类型对不上也拒', async t => {
  const { archive, owner, settings, now } = setup(t);
  const before = (await analyze(archive, owner, settings, { now })).people[0].n;
  const msgs = [['不看的人', 'u900', bj(2026, 3, 1, 9), '不该进别人档案'], ['我', 'u100', bj(2026, 3, 1, 9, 1), '回']];
  const r = W.importOne({ archive, owner, buf: Buffer.from(txtOf(msgs)), fileName: '星星.txt', target: { id: 'u200', group: false, name: '星星' }, ...ctx(owner) });
  assert.deepEqual([r.ok, r.reason], [false, 'mismatch']);
  assert.equal(fs.existsSync(archive.imports().file(owner, 'u200')), false);
  assert.equal((await analyze(archive, owner, settings, { now })).people[0].n, before);
  // 档案记的是群，调度端却当私聊交过来：拒
  const g = W.importOne({ archive, owner, buf: Buffer.from(txtOf([['星星', 'u200', bj(2026, 3, 1, 9), 'x'], ['我', 'u100', bj(2026, 3, 1, 9, 1), 'y']])), fileName: '春天项目组.txt', target: { id: 'g1', group: false, name: '春天项目组' }, ...ctx(owner) });
  assert.equal(g.reason, 'mismatch');
});

test('两份交叠的导出先后导入、档案再追上其中几条：每条只算一次', async t => {
  const { archive, owner, settings, now } = setup(t);
  const base = (await analyze(archive, owner, settings, { now })).people[0].n;
  const day = d => [['星星', 'u200', bj(2026, 2, d, 9), '同一秒'], ['星星', 'u200', bj(2026, 2, d, 9), '同一秒'], ['我', 'u100', bj(2026, 2, d, 9, 1), '好']];
  const a = [1, 2, 3, 4].flatMap(day), b = [3, 4, 5, 6].flatMap(day);
  const go = (msgs, name) => W.importOne({ archive, owner, buf: Buffer.from(txtOf(msgs)), fileName: name, ...ctx(owner) });
  assert.equal(go(a, '星星.txt').stats.added, 12);
  assert.equal(go(b, '星星(1).txt').stats.added, 6); // 3、4 日已在第一份里
  const count = async () => (await analyze(archive, owner, settings, { now })).people[0].n;
  assert.equal(await count(), base + 18);
  archive.cache.clear();
  archive.append(owner, { id: 'u200' }, [{ id: '7001', at: bj(2026, 2, 5, 9) + 10, a: 'u200', t: '同一秒', ct: 'TEXT_MSG' }]);
  assert.equal(await count(), base + 18); // 档案追上 2/5 的第一条：抵掉一条，总数不变
});

// ---- Codex 第 1 轮审查反例的回归（2026-12-23）----
test('审查H1：只有两人发言的群导出，档案里没这个群也不当成私聊', t => {
  const { archive, owner } = setup(t);
  const msgs = [['星星', 'u200', bj(2026, 3, 1, 9), '群里说'], ['我', 'u100', bj(2026, 3, 1, 9, 1), '群里回']];
  const r = W.importOne({ archive, owner, buf: Buffer.from(txtOf(msgs)), fileName: '星星项目组.txt', ...ctx(owner) });
  assert.deepEqual([r.ok, r.reason], [false, 'unknown-conv']);
  const t2 = W.importOne({ archive, owner, buf: Buffer.from(txtOf(msgs)), fileName: '星星项目组.txt', target: { id: 'u200', group: false, name: '星星' }, ...ctx(owner) });
  assert.equal(t2.reason, 'mismatch');
});

test('审查H6：同秒按正文配对——不丢「第一条」、不重复「第二条」；档案的系统消息不顶掉导出的文字；交叠后档案追上仍算 3 条', async t => {
  const { archive, owner, settings, now } = setup(t);
  const at = bj(2026, 9, 1, 10);
  archive.append(owner, { id: 'u200' }, [{ id: '8001', at: at + 5, a: 'u200', t: '第二条', ct: 'TEXT_MSG' }, { id: '8002', at: at + 60000, a: 'u200', t: '[系统]', ct: 'SYSTEM_NOTICE' }]);
  const r = W.importOne({ archive, owner, buf: Buffer.from(txtOf([['星星', 'u200', at, '第一条'], ['星星', 'u200', at, '第二条'], ['星星', 'u200', at + 60000, '正常一句'], ['我', 'u100', at + 120000, '好']])), fileName: '星星.txt', ...ctx(owner) });
  const got = archive.imports().read(owner, 'u200').map(x => x.t).sort();
  assert.deepEqual(got, ['好', '正常一句', '第一条']);
  assert.equal(r.stats.matched, 1);
  // 同秒三条相同文字：先导两条，档案追上一条，再导一份三条的 → 总共 3 条
  const at2 = bj(2026, 10, 1, 10), same = n => Array.from({ length: n }, () => ['星星', 'u200', at2, '哈']);
  W.importOne({ archive, owner, buf: Buffer.from(txtOf([...same(2), ['我', 'u100', at2 + 1000, 'x']])), fileName: '星星.txt', ...ctx(owner) });
  archive.cache.clear(); archive.append(owner, { id: 'u200' }, [{ id: '8003', at: at2 + 7, a: 'u200', t: '哈', ct: 'TEXT_MSG' }]);
  W.importOne({ archive, owner, buf: Buffer.from(txtOf([...same(3), ['我', 'u100', at2 + 1000, 'x']])), fileName: '星星(1).txt', ...ctx(owner) });
  const rows = archive.read(owner, 'u200').filter(x => x.at >= at2 && x.at < at2 + 1000);
  const extra = W.dedupe(archive.read(owner, 'u200'), archive.imports().read(owner, 'u200')).filter(x => x.at >= at2 && x.at < at2 + 1000);
  assert.equal(rows.length + extra.length, 3);
});

test('审查H7：索引写失败时把这次追加的正文截掉，撤销入口仍在', t => {
  const { archive, owner } = setup(t);
  const store = archive.imports(), save = store.saveIndex;
  store.saveIndex = () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
  assert.throws(() => W.importOne({ archive, owner, buf: Buffer.from(txtOf([['星星', 'u200', bj(2026, 2, 1), 'x'], ['我', 'u100', bj(2026, 2, 1, 9, 1), 'y']])), fileName: '星星.txt', ...ctx(owner) }), /disk full/);
  store.saveIndex = save;
  assert.equal(store.read(owner, 'u200').length, 0);
});

test('审查H8：同号不同前缀不算同一人；已导入过的旧文件被当成别的会话交回来时拒收', t => {
  const { archive, owner } = setup(t);
  const idx = archive.loadIndex(owner); idx.convs.x00200002 = { name: '阿明', group: false }; idx.names.x00200002 = '阿明'; archive.saveIndex(owner, idx);
  const fake = [['阿明', 'y00200002', bj(2026, 2, 1), 'x'], ['我', 'u100', bj(2026, 2, 1, 9, 1), 'y']];
  assert.equal(W.importOne({ archive, owner, buf: Buffer.from(txtOf(fake)), fileName: '阿明.txt', target: { id: 'x00200002', group: false, name: '阿明' }, ...ctx(owner) }).reason, 'mismatch');
  const star = Buffer.from(txtOf([['星星', 'u200', bj(2026, 2, 1), 'x'], ['我', 'u100', bj(2026, 2, 1, 9, 1), 'y']]));
  assert.equal(W.importOne({ archive, owner, buf: star, fileName: '星星.txt', ...ctx(owner) }).ok, true);
  assert.equal(W.importOne({ archive, owner, buf: star, fileName: '星星.txt', target: { id: 'x00200002', group: false, name: '阿明' }, ...ctx(owner) }).reason, 'mismatch');
});

test('审查M1/M2/M3：大小写不同的导入并到同一人；上一年的导出不算补到年初；导入读不出来照实标没补全', async t => {
  const { archive, owner, settings, now } = setup(t);
  W.importOne({ archive, owner, buf: Buffer.from(txtOf([['月亮', 'U300', bj(2026, 1, 1, 9), 'a'], ['我', 'u100', bj(2026, 1, 1, 9, 1), 'b']])), fileName: '月亮.txt', ...ctx(owner) });
  W.importOne({ archive, owner, buf: Buffer.from(txtOf([['月亮', 'u300', bj(2026, 2, 1, 9), 'c'], ['我', 'u100', bj(2026, 2, 1, 9, 1), 'd']])), fileName: '月亮(1).txt', ...ctx(owner) });
  let r = await analyze(archive, owner, settings, { now });
  assert.equal(r.people.filter(p => p.name === '月亮').length, 1);
  assert.equal(r.people.find(p => p.name === '月亮').n, 4);
  // 上一年的旧文件
  W.importOne({ archive, owner, buf: Buffer.from(txtOf([['星星', 'u200', Date.UTC(2025, 5, 1) - 8 * 3600000, 'old'], ['我', 'u100', Date.UTC(2025, 5, 1, 1) - 8 * 3600000, 'old2']])), fileName: '星星.txt', ...ctx(owner) });
  assert.equal(W.reached(archive.imports().loadIndex(owner), 'u200', Date.UTC(2026, 0, 1) - 8 * 3600000), false);
  // 导入文件读不出来
  const f = archive.imports().file(owner, 'u300'); fs.rmSync(f); fs.mkdirSync(f);
  r = await analyze(archive, owner, settings, { now });
  assert.equal(r.partial, true);
});

test('Antigravity 审查H7：新用户还没长期档案、先导入了导出：能统计，不报没有档案', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-empty-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settings = { ignoreKeywords: [], ignoreConversations: [] }, now = bj(2026, 12, 23, 12);
  const service = { dir, settings: () => settings, auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'u100' } }) }, now: () => now };
  const archive = service.archive = new WelinkArchive(service);
  const r = W.importOne({ archive, owner: 'u100', buf: Buffer.from(txtOf([['星星', 'u200', bj(2026, 1, 3, 9), 'a'], ['我', 'u100', bj(2026, 1, 3, 9, 1), 'b']])), fileName: '星星.txt', ...ctx('u100') });
  assert.equal(r.ok, true);
  assert.equal(fs.existsSync(path.join(archive.root('u100'), 'index.json')), false); // 原档案仍不建
  const res = await analyze(archive, 'u100', settings, { now });
  assert.equal(res.people[0].n, 2);
  await assert.rejects(analyze(new WelinkArchive({ ...service, dir: path.join(dir, 'none') }), 'u100', settings, { now }));
});

test('核对2：追加写到一半失败也截回；导入文件有坏行照算能读的、但标没补全', async t => {
  const { archive, owner, settings, now } = setup(t);
  const store = archive.imports(), app = store.append;
  W.importOne({ archive, owner, buf: Buffer.from(txtOf([['星星', 'u200', bj(2026, 1, 1, 9), 'a'], ['我', 'u100', bj(2026, 1, 1, 9, 1), 'b']])), fileName: '星星.txt', ...ctx(owner) });
  const before = fs.readFileSync(store.file(owner, 'u200'), 'utf8');
  store.append = (o, c) => { fs.appendFileSync(store.file(o, c), '{"id":"half","at":1}\n'); throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
  assert.throws(() => W.importOne({ archive, owner, buf: Buffer.from(txtOf([['星星', 'u200', bj(2026, 2, 1, 9), 'c'], ['我', 'u100', bj(2026, 2, 1, 9, 1), 'd']])), fileName: '星星(1).txt', ...ctx(owner) }), /disk full/);
  store.append = app;
  assert.equal(fs.readFileSync(store.file(owner, 'u200'), 'utf8'), before);
  let r = await analyze(archive, owner, settings, { now });
  assert.equal(r.partial, false);
  fs.appendFileSync(store.file(owner, 'u200'), '{坏行\n');
  r = await analyze(archive, owner, settings, { now });
  assert.equal(r.people[0].n, 42);
  assert.equal(r.partial, true);
});

// ---- 独立调研复现的四处（2026-12-23）----
test('文件名结尾带日期、工号、序号也认得出是谁；名字本身不受影响', () => {
  for (const n of ['陈研发.txt', '陈研发(2).txt', '陈研发_2026-12-23.txt', '陈研发 20261223.txt', '陈研发(a00123456).txt', '陈研发（00123456）_2026-12-23 15-30.txt', '与陈研发的聊天记录.txt', '陈研发_20261223_153000(1).txt']) assert.equal(W.stem(n), '陈研发', n);
  assert.equal(W.stem('项目2组.txt'), '项目2组'); assert.equal(W.stem('5G专项.txt'), '5g专项');
});

const mineIs = a => a === 'u100';
test('自动导入沿用会话号，接收已核实的备用号、换号及本人单向记录，不串人', t => {
  const { archive, owner } = setup(t), id = 'a00123456', alt = 'b00765432';
  const target = { id, name: '橙子', group: false, alt };
  const write = (fileName, senders, verified = true, who = target) => W.importOne({
    archive, owner, target: who, own: true, verified, fileName, ...ctx(owner),
    buf: Buffer.from(txtOf([['我', owner, bj(2026, 1, 4), '出发'], ...senders.map(([n, a], i) => [n, a, bj(2026, 1, 4, 10, i), '讨论' + i])])),
  });
  for (const name of ['橙子(b00765432).txt', '橙子 Orange.txt', '橙子(765432).txt']) {
    const r = write(name, [['橙 子（团队）', alt]]);
    assert.equal(r.ok, true, name);
  }
  assert.equal(archive.imports().read(owner, id).length, 2);
  assert.equal(write('橙子.txt', [['橙子', id], ['橙子 Orange', 'c00654321'], ['系统消息', 'system']]).ok, true);
  assert.equal(write('橙子.txt', [], false).reason, 'mismatch');
  assert.equal(write('橙子.txt', []).ok, true);
  const before = archive.imports().read(owner, id).length;
  for (const [file, writers] of [
    ['橙子.txt', [['橙子', id], ['另一位', 'c00654321']]],
    ['橙子.txt', [['橙子', 'z00123456']]],
    ['橙子.txt', [['橙子', 'wx0123456']]],
    ['橙子(999900002222).txt', [['橙子', id]]],
    ['橙子(a00998877).txt', [['橙子', id]]],
  ]) assert.equal(write(file, writers).reason, 'mismatch');
  assert.equal(archive.imports().read(owner, id).length, before);
});
test('没有旧档案时，仅有按姓名打开的链接不能证明跨工号身份；标题工号和文件名共同核实才行', t => {
  const { archive, owner } = setup(t), target = { id: 'a00123456', name: '橙子', group: false };
  const buf = Buffer.from(txtOf([['我', owner, bj(2026, 2, 1), '收到'], ['橙子 Orange', 'b00765432', bj(2026, 2, 2), '讨论']]));
  const put = verified => W.importOne({ archive, owner, buf, target, own: true, verified, fileName: '橙子(b00765432).txt', ...ctx(owner) });
  assert.equal(put(false).reason, 'mismatch');
  assert.equal(put(true).stats.added, 2);
  assert.equal(archive.imports().read(owner, target.id).length, 2);
});
test('即使工号和标题对上，重叠五秒却零命中仍拒绝，零写入', t => {
  const { archive, owner } = setup(t), id = 'a00123456', alt = 'b00765432';
  const dates = [1, 2, 3, 4, 5].map(d => bj(2026, 9, d));
  archive.append(owner, { id }, dates.map((at, i) => ({ id: String(9000 + i), at, a: alt, t: '旧正文' + i, ct: 'TEXT' })));
  const diag = {}, r = W.importOne({ archive, owner, own: true, verified: true, diag, target: { id, alt, name: '橙子', group: false },
    buf: Buffer.from(txtOf([...dates.map(at => ['橙子', alt, at, '完全不同']), ['我', owner, bj(2026, 10, 1), '收到']])), fileName: '橙子.txt', ...ctx(owner) });
  assert.deepEqual([r.reason, diag.subReason, diag.hasOverlap, archive.imports().read(owner, id).length], ['mismatch', 'clash', true, 0]);
});
const talk = (name, acc) => [{ at: bj(2026, 3, 1), account: acc, name, text: '早' }, { at: bj(2026, 3, 1, 9, 1), account: 'u100', name: '小麦', text: '早' }];
test('两个字的群名是人名的一部分：私聊照样认得出；和群同名时仍不认', () => {
  const index = { convs: { g1: { name: '研发', group: true }, u200: { name: '陈研发', group: false } }, names: {} }, rows = talk('陈研发', 'u200');
  assert.equal(W.identify({ rows, fileName: '陈研发.txt', index, isMine: mineIs }).id, 'u200');
  assert.ok(W.identify({ rows, fileName: '陈研发.txt', index, isMine: mineIs, target: { id: 'u200', name: '陈研发', group: false } }));
  index.convs.g1.name = '陈研发';
  assert.equal(W.identify({ rows, fileName: '陈研发.txt', index, isMine: mineIs }), null);
  assert.equal(W.identify({ rows, fileName: '陈研发.txt', index, isMine: mineIs, target: { id: 'u200', name: '陈研发', group: false } }), null);
});

test('对方账号写法和档案不同：同一秒同正文够三处才认；只是同名不认', () => {
  const index = { convs: { u200: { name: '星星', group: false } }, names: {} }, target = { id: 'u200', name: '星星', group: false };
  const texts = ['方案我看过了', '下午三点对一下', '数据已经发你'], rows = texts.map((text, i) => ({ at: bj(2026, 9, 1 + i), account: 'x-u200b', name: '星星', text })).concat(talk('小麦', 'u100'));
  const arch = n => () => texts.slice(0, n).map((t, i) => ({ at: bj(2026, 9, 1 + i) + 300, a: 'u200', t }));
  const id = archived => W.identify({ rows, fileName: '星星.txt', index, isMine: mineIs, target, archived });
  assert.equal(id(arch(3)), target); assert.equal(id(arch(2)), null); assert.equal(id(() => []), null); assert.equal(id(null), null);
  assert.equal(W.identify({ rows: rows.concat({ at: bj(2026, 9, 9), account: 'u300', name: '星星', text: '第三个人' }), fileName: '星星.txt', index, isMine: mineIs, target, archived: arch(3) }), null);
});

test('三月才第一次聊：界面核对过从年初导出就算补到了；没核对过的不算；去年的文件不算', () => {
  const start = bj(2026, 1, 1, 0), conv = W.h16('u200'), f = o => ({ files: { a: { conv, from: bj(2026, 3, 9), to: bj(2026, 12, 1), ...o } } });
  assert.equal(W.reached(f({}), 'u200', start), false); assert.equal(W.reached(f({ since: start }), 'u200', start), true);
  assert.equal(W.reached(f({ since: bj(2026, 2, 1) }), 'u200', start), false); assert.equal(W.reached(f({ since: start, to: bj(2025, 12, 1) }), 'u200', start), false);
});

// ---- 修复核对的反例（2026-12-23）----
test('群名互相包含时认全名那个；群名自己带日期或序号，不会导成私聊，也不会串进别的群', () => {
  const g = (...names) => ({ convs: Object.fromEntries([...names.map((n, i) => ['g' + i, { name: n, group: true }]), ['u200', { name: '陈研发', group: false }]]), names: {} });
  const many = [...talk('甲甲', 'u7'), ...talk('乙乙', 'u8')], id = (fileName, index, rows = many, target = null) => W.identify({ rows, fileName, index, isMine: mineIs, target })?.id ?? null;
  assert.equal(id('核心研发.txt', g('研发', '核心研发')), 'g1'); assert.equal(id('研发.txt', g('研发', '核心研发')), 'g0');
  const one = talk('陈研发', 'u200'), dm = { id: 'u200', name: '陈研发', group: false };
  for (const n of ['陈研发_2026-01-01', '陈研发(3)']) { assert.equal(id(n + '.txt', g(n), one), null, n); assert.equal(id(n + '.txt', g(n), one, dm), null, n); assert.equal(id(n + '.txt', g(n)), 'g0', n); }
  assert.equal(id('项目组_2026-01-01.txt', g('项目组', '项目组_2026-01-01')), null); assert.equal(id('项目组_2026-01-01.txt', g('项目组')), 'g0');
  assert.equal(id('核心研发.txt', g('研发', '核心研发'), many, { id: 'g0', name: '研发', group: true }), null);
});

test('导出里的名字比档案多了工号：按档案名认私聊，不进两个字的群', () => {
  const index = { convs: { g1: { name: '研发', group: true }, u200: { name: '陈研发', group: false } }, names: {} };
  assert.deepEqual(W.identify({ rows: talk('陈研发 00123456', 'u200'), fileName: '陈研发.txt', index, isMine: mineIs }).id, 'u200');
});

test('一长串数字的文件名不会卡住；只有日期的文件名认不出是谁', () => {
  const t0 = Date.now(); for (const n of [48, 120, 5000]) W.stem('1'.repeat(n) + 'a.txt'), W.stem('a' + '1-'.repeat(n) + 'x.txt'), W.stem('(1)'.repeat(n) + '.txt'); assert.ok(Date.now() - t0 < 200);
  assert.equal(W.identify({ rows: talk('🙂', 'u200'), fileName: '2026-12-23.txt', index: { convs: { u200: { name: '🙂', group: false } }, names: {} }, isMine: mineIs, target: { id: 'u200', name: '🙂', group: false } }), null);
});

// ---- 归属改按内容定（2026-12-23 第 3 轮核对的反例）----
const gidx = (...names) => ({ convs: Object.fromEntries(names.map((n, i) => ['g' + i, { name: n, group: true }])), names: {} });
const crowd = Array.from({ length: 8 }, (_, i) => ({ at: bj(2026, 9, 1 + i), account: 'u' + (7 + i % 2), name: '甲乙'[i % 2], text: `第 ${i} 件事今天对一下` }));
const kept = (rows, n = rows.length) => rows.slice(0, n).map(r => ({ at: r.at + 200, a: 'other-' + r.account, t: r.text, ct: 'TEXT_MSG' }));
const other = Array.from({ length: 8 }, (_, i) => ({ at: bj(2026, 9, 1 + i, 15), a: 'u50', t: '完全另一件事', ct: 'TEXT_MSG' }));
const who = (fileName, index, archived = null, rows = crowd, target = null) => W.identify({ rows, fileName, index, isMine: mineIs, target, archived: archived && (id => archived[id] || []) })?.id ?? null;

test('文件名只是像：序号日期不同的群、名字被包含的群、带「和」字的群，都不会串', () => {
  for (const [file, group] of [['项目组(2)', '项目组(1)'], ['项目组_2026-06-01', '项目组_2026-01-01'], ['2026-12-23', '2026-01-01'], ['和无线组', '无线组'], ['核心研发', '研发'], ['项目组-保密', '项目组']]) assert.equal(who(file + '.txt', gidx(group)), null, file);
  assert.equal(who('陈研发.txt', gidx('研发'), null, talk('陈研', 'u200'), { id: 'g0', name: '研发', group: true }), null);
  assert.equal(who('项目组.txt', gidx('项目组')), 'g0'); assert.equal(who('项目组(1).txt', gidx('项目组')), 'g0'); assert.equal(who('与项目组的聊天记录_2026-12-23.txt', gidx('项目组')), 'g0');
});

test('内容说了算：对得上的才是，一处都对不上的排除；同名、互相包含时也分得清', () => {
  assert.equal(who('项目组(2).txt', gidx('项目组'), { g0: other }), null); // 另一个没入档的群「项目组(2)」
  assert.equal(who('项目组.txt', gidx('项目组'), { g0: other }), null);
  assert.equal(who('项目组(2).txt', gidx('项目组', '项目组(2)'), { g0: kept(crowd), g1: other }), 'g0'); // 系统给重名文件加的序号
  assert.equal(who('项目组(2).txt', gidx('项目组', '项目组(2)'), { g0: other, g1: kept(crowd) }), 'g1');
  assert.equal(who('项目组.txt', gidx('项目组', '项目组'), { g0: other, g1: kept(crowd) }), 'g1');
  assert.equal(who('核心研发.txt', gidx('研发'), { g0: other }), null);
  assert.equal(who('0823研发导出.txt', gidx('研发'), { g0: kept(crowd) }), 'g0');
  assert.equal(who('核心研发.txt', gidx('研发'), { g0: [...kept(crowd, 3), ...other] }), null); // 机器人往两个群发过同样的几条
});

test('只有两人说话的群：内容和私聊档案对不上就不当私聊；对得上时同名群也不碍事', () => {
  const rows = crowd.map(r => ({ ...r, account: 'u200', name: '陈研发' })), index = gidx('陈研发'); index.convs.u200 = { name: '陈研发', group: false };
  const dm = { id: 'u200', name: '陈研发', group: false }, only = { convs: { u200: dm }, names: {} };
  assert.equal(who('陈研发.txt', only, { u200: other }, rows), null); assert.equal(who('陈研发.txt', only, { u200: other }, rows, dm), null);
  assert.equal(who('陈研发.txt', index, { u200: kept(rows) }, rows), 'u200'); assert.equal(who('陈研发.txt', index, { u200: kept(rows) }, rows, dm), 'u200');
  assert.equal(who('陈研发.txt', index, { g0: kept(rows) }, rows), 'g0'); assert.equal(who('陈研发.txt', index, null, rows), null);
});

test('被忽略的群不在档案里：文件名原样也过忽略名单', t => {
  const { archive, owner } = setup(t), buf = Buffer.from(txtOf([['甲', 'u7', bj(2026, 2, 1), 'x'], ['我', 'u100', bj(2026, 2, 1, 9, 1), 'y']]));
  const r = W.importOne({ archive, owner, buf, fileName: '春天项目组(2).txt', isMine: ctx(owner).isMine, excluded: (id, m) => m.name === '春天项目组(2)' });
  assert.deepEqual([r.ok, r.reason], [false, 'ignored']);
});

test('有人只有近四个月：不算每个人都补到了年初', async t => {
  const { archive, owner, settings, now } = setup(t);
  assert.equal((await analyze(archive, owner, settings, { now })).scope.whole, false);
  assert.equal(W.importOne({ archive, owner, buf: Buffer.from(txtOf([['星星', 'u200', bj(2026, 1, 1, 9), 'a'], ['我', 'u100', bj(2026, 1, 1, 9, 1), 'b'], ['星星', 'u200', bj(2026, 8, 4, 10), '档案里的话']])), fileName: '星星.txt', ...ctx(owner) }).ok, true);
  assert.equal((await analyze(archive, owner, settings, { now })).scope.whole, true);
  archive.append(owner, { id: 'u300' }, [{ id: '9001', at: bj(2026, 8, 6), a: 'u300', t: '在吗', ct: 'TEXT_MSG' }]);
  const idx = archive.loadIndex(owner); idx.convs.u300 = { name: '月亮', group: false, count: 1, backfill: 'done' }; archive.saveIndex(owner, idx);
  const r = await analyze(archive, owner, settings, { now }); assert.equal(r.partial, false); assert.equal(r.scope.whole, false);
});

test('文件名带会话编号（WeLink 的真实写法）：按编号认，名字再像也不串', () => {
  const A = '900000000000000001', B = '9000000000000000002', index = { convs: { [A]: { name: '项目组', group: true }, [B]: { name: '项目组', group: true }, z00200002: { name: '陈研发', group: false } }, names: {} };
  const as = (file, target, archived, rows) => who(file, index, archived, rows, target);
  assert.equal(as(`项目组(${B}).txt`), B); assert.equal(as(`项目组(${A})(1).txt`), A); assert.equal(as(`改过的群名（${A}）.txt`), A);
  assert.equal(as('项目组(900000000000000009).txt', null, { [A]: kept(crowd) }), null); // 不在档案里的同名群
  assert.ok(as(`项目组(${A}).txt`, { id: A, name: '项目组', group: true })); assert.equal(as(`项目组(${B}).txt`, { id: A, name: '项目组', group: true }), null);
  const rows = talk('陈研发', 'z00200002'), dm = { id: 'z00200002', name: '陈研发', group: false };
  assert.equal(as('陈研发(z00200002).txt', null, null, rows), 'z00200002'); assert.equal(as('陈研发(Z00200002).txt', dm, null, rows), 'z00200002');
  assert.equal(as(`陈研发(${A}).txt`, dm, null, rows), null); assert.equal(as(`陈研发(900000000000000009).txt`, null, null, rows), null); // 两人说话的群
});

// ---- 第二家审查的反例（2026-12-24）----
test('同一秒说了两句一样的话、档案只存到一句：补一句，读出来是两句；档案后来追上不多算', async t => {
  const { archive, owner, settings, now } = setup(t), at = bj(2026, 9, 9, 9), msgs = [['星星', 'u200', at, '好'], ['星星', 'u200', at, '好'], ['我', 'u100', at + 60000, '收']];
  archive.append(owner, { id: 'u200' }, [{ id: '7001', at: at + 20, a: 'u200', t: '好', ct: 'TEXT_MSG' }]);
  const n = async () => (await analyze(archive, owner, settings, { now })).people[0].n, before = await n();
  assert.equal(W.importOne({ archive, owner, buf: Buffer.from(txtOf(msgs)), fileName: '星星.txt', ...ctx(owner) }).stats.added, 2);
  assert.equal(await n(), before + 2);
  archive.append(owner, { id: 'u200' }, [{ id: '7002', at: at + 40, a: 'u200', t: '好', ct: 'TEXT_MSG' }]);
  assert.equal(await n(), before + 2);
});

test('会话编号后面还带日期、序号：照样按编号认，没收录的群不会当成私聊', () => {
  const A = '900000000000000001', rows = talk('Alex', 'u200'), index = { convs: { [A]: { name: '项目组', group: true }, u200: { name: 'Alex', group: false } }, names: {} };
  for (const tail of ['_20261223', '_2026-12-23', '(1)', '_20261223_153000(2)', ' 2026-12-23 15-30']) {
    assert.equal(who(`Alex(900000000000000009)${tail}.txt`, index, null, rows), null, tail); assert.equal(who(`项目组(${A})${tail}.txt`, index), A, tail);
  }
  const dm = { convs: { z00200002: { name: '陈研发', group: false } }, names: {} };
  assert.equal(who('改过的名字(z00200002)_2026-12-23.txt', dm, null, talk('陈研发', 'z00200002')), 'z00200002');
});

test('档案和导出里名字不一样：忽略其中任何一个，导入的也不统计', async t => {
  const { archive, owner, settings, now } = setup(t);
  W.importOne({ archive, owner, buf: Buffer.from(txtOf([['星星机密', 'u200', bj(2026, 2, 1), 'x'], ['我', 'u100', bj(2026, 2, 1, 9, 1), 'y']])), fileName: '星星机密.txt', ...ctx(owner) });
  assert.equal((await analyze(archive, owner, settings, { now })).people.length, 1);
  assert.equal((await analyze(archive, owner, { ...settings, ignoreKeywords: ['机密'] }, { now })).empty, true);
});

test('只导入了一月初几句、后面大半年没有：不算补全', async t => {
  const { archive, owner, settings, now } = setup(t), idx = archive.loadIndex(owner);
  idx.createdAt = bj(2026, 11, 12); delete idx.convs.u200; archive.saveIndex(owner, idx);
  W.importOne({ archive, owner, buf: Buffer.from(txtOf([['月亮', 'u300', bj(2026, 1, 1), 'x'], ['我', 'u100', bj(2026, 1, 1, 9, 1), 'y']])), fileName: '月亮.txt', ...ctx(owner) });
  assert.equal((await analyze(archive, owner, settings, { now })).scope.whole, false);
});

test('群编号也有 6 位、9 位的：照样按编号认，不当成序号剥掉', () => {
  const index = { convs: { 123456: { name: '小组', group: true }, 123456789: { name: '老项目', group: true }, u200: { name: 'Alex', group: false } }, names: {} }, rows = talk('Alex', 'u200');
  assert.equal(who('Alex(123456789).txt', index, null, rows), '123456789'); assert.equal(who('Alex(123456).txt', index, null, rows), '123456');
  assert.equal(who('Alex(987654321).txt', index, null, rows), null); // 没收录的群
  assert.equal(who('Alex(20261223).txt', index, null, rows), 'u200'); assert.equal(who('Alex(20261223153000).txt', index, null, rows), 'u200'); assert.equal(who('Alex(00123456).txt', index, null, rows), 'u200');
});

test('同一位先后用两个名字导出过：忽略其中任何一个，两批都不统计', async t => {
  const { archive, owner, settings, now } = setup(t), put = (name, mo) => W.importOne({ archive, owner, buf: Buffer.from(txtOf([[name, 'u200', bj(2026, mo, 1), 'x' + mo], ['我', 'u100', bj(2026, mo, 1, 9, 1), 'y']])), fileName: name + '.txt', ...ctx(owner) });
  assert.equal(put('星星机密', 2).ok, true); assert.equal(put('星星', 3).ok, true);
  assert.equal((await analyze(archive, owner, { ...settings, ignoreKeywords: ['机密'] }, { now })).empty, true);
});

// ---- 独立高深度 Claude 审查回归 A1/A2（2026-12-27）----
test('审查回归A1：双工号同事导入后统计必须计入对方备用工号消息，且档案补齐同条时不重复计', async t => {
  const { archive, owner, settings, now } = setup(t), old = 'a00123456', alt = 'b00765432';
  const idx = archive.loadIndex(owner), at = i => bj(2026, 9, 1 + i, 10);
  const archRows = Array.from({ length: 6 }, (_, i) => ({ id: String(7100 + i), at: at(i), a: i % 2 ? owner : alt, t: '方案第' + i + '轮', ct: 'TEXT_MSG', ...(i % 2 ? { m: 1 } : {}) }));
  archive.append(owner, { id: old, name: '橙子', group: false }, archRows);
  idx.convs[old] = { name: '橙子', group: false, count: 6, backfill: 'done' }; idx.names[old] = '橙子'; idx.names[alt] = '橙子'; archive.saveIndex(owner, idx);
  const txtRows = [
    ['橙子', alt, bj(2026, 1, 5, 9), '年初第一句'],
    ['橙子', alt, bj(2026, 2, 6, 9), '二月讨论'],
    ['我', owner, bj(2026, 2, 6, 9, 1), '收到'],
    ...archRows.map((r, i) => r.m ? ['我', owner, at(i), r.t] : ['橙子', alt, at(i), r.t]),
  ];
  const r = W.importOne({ archive, owner, buf: Buffer.from(txtOf(txtRows)), fileName: '橙子(b00765432).txt', target: { id: old, group: false, name: '橙子', alt, alts: [alt] }, own: true, verified: true, ...ctx(owner) });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.stats.added, 3);
  const res1 = await analyze(archive, owner, settings, { now, only: old });
  assert.equal(res1.people.length, 1);
  // 档案 6 条（我 3 + 对方备用工号 3）+ 导入补进 3 条（对方 2 + 我 1）= 共 9 条，其中收到 5 条、发出 4 条
  assert.deepEqual([res1.people[0].n, res1.people[0].r, res1.people[0].m], [9, 5, 4]);
  // 档案后续同步补进二月那条（无论落主工号还是备用工号），总条数与收发数都不重复计
  archive.cache.clear();
  archive.append(owner, { id: old }, [{ id: '7200', at: bj(2026, 2, 6, 9) + 120, a: old, t: '二月讨论', ct: 'TEXT_MSG' }]);
  const res2 = await analyze(archive, owner, settings, { now, only: old });
  assert.deepEqual([res2.people[0].n, res2.people[0].r, res2.people[0].m], [9, 5, 4]);
});

test('审查回归A2：无 welink-cli 输 8 位数字工号自动升级真实账号；旧纯数字导入键在连上档案后与唯一同号同名合并、异名或外协不合并', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-a2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const owner = 'u100', settings = { ignoreKeywords: [], ignoreConversations: [] }, now = bj(2026, 12, 26, 12);
  const service = { dir, settings: () => settings, auth: { status: () => ({ state: 'online', login: { ok: true, uid: owner } }) }, now: () => now };
  const archive = service.archive = new WelinkArchive(service);
  // 1) 新导入：目标为纯数字 00123456，导出里发送方是 z00123456 → 自动以 z00123456 作键并记录 alts
  const msgs1 = [['小林', 'z00123456', bj(2026, 3, 1, 9), '先同步一下'], ['我', owner, bj(2026, 3, 1, 9, 1), '好的'], ['小林', 'z00123456', bj(2026, 9, 1, 9), '九月进度']];
  const r1 = W.importOne({ archive, owner, buf: Buffer.from(txtOf(msgs1)), fileName: '小林(z00123456).txt', target: { id: '00123456', name: '', group: false }, own: true, verified: true, peer: '123456', ...ctx(owner) });
  assert.equal(r1.ok, true, r1.reason);
  const impIdx = archive.imports().loadIndex(owner);
  assert.ok(impIdx.convs.z00123456 && !impIdx.convs['00123456'], '新导入应以带字母真实账号建键');
  assert.ok((impIdx.convs.z00123456.alts || []).includes('00123456'));
  // 连上 welink-cli 后档案出现 z00123456（含重叠的九月一条 + 新一条）：统计只有 1 位，不重算
  archive.append(owner, { id: 'z00123456', name: '小林', group: false }, [
    { id: '9001', at: bj(2026, 9, 1, 9) + 50, a: 'z00123456', t: '九月进度', ct: 'TEXT_MSG' },
    { id: '9002', at: bj(2026, 10, 1, 9), a: owner, m: 1, t: '十月收尾', ct: 'TEXT_MSG' },
  ]);
  const aIdx = archive.loadIndex(owner); aIdx.convs.z00123456 = { name: '小林', group: false, count: 2, backfill: 'done' }; aIdx.names.z00123456 = '小林'; archive.saveIndex(owner, aIdx);
  const res1 = await analyze(archive, owner, settings, { now });
  assert.equal(res1.people.length, 1);
  assert.equal(res1.people[0].n, 4);

  // 2) 旧数据兼容：imports 里已有纯数字键 00234567（同名「阿青」），档案出现唯一同号同名 l00234567 → 合并为 1 位且重叠去重；外协 wx0234567 不合
  const store = archive.imports(), oldIdx = store.loadIndex(owner);
  store.append(owner, '00234567', [
    { id: 'xlegacy1', at: bj(2026, 2, 1, 9), a: '00234567', t: '年初讨论', ct: 'TEXT', src: 'txt' },
    { id: 'xlegacy2', at: bj(2026, 9, 2, 9), a: '00234567', t: '重叠那句', ct: 'TEXT', src: 'txt' },
  ]);
  oldIdx.convs['00234567'] = { name: '阿青', names: ['阿青'], group: false, from: bj(2026, 2, 1, 9), to: bj(2026, 9, 2, 9), rows: 2, at: now };
  store.saveIndex(owner, oldIdx);
  archive.append(owner, { id: 'l00234567', name: '阿青', group: false }, [
    { id: '9101', at: bj(2026, 9, 2, 9) + 40, a: 'l00234567', t: '重叠那句', ct: 'TEXT_MSG' },
    { id: '9102', at: bj(2026, 11, 2, 9), a: owner, m: 1, t: '收到', ct: 'TEXT_MSG' },
  ]);
  archive.append(owner, { id: 'wx0234567', name: '阿青', group: false }, [{ id: '9201', at: bj(2026, 11, 3, 9), a: 'wx0234567', t: '外协同名', ct: 'TEXT_MSG' }]);
  const aIdx2 = archive.loadIndex(owner);
  aIdx2.convs.l00234567 = { name: '阿青', group: false, count: 2, backfill: 'done' }; aIdx2.names.l00234567 = '阿青';
  aIdx2.convs.wx0234567 = { name: '阿青', group: false, count: 1, backfill: 'done' }; aIdx2.names.wx0234567 = '阿青';
  archive.saveIndex(owner, aIdx2);
  const res2 = await analyze(archive, owner, settings, { now });
  const aqing = res2.people.filter(p => p.name === '阿青').map(p => p.n).sort((x, y) => x - y);
  assert.deepEqual(aqing, [1, 3], '纯数字键只与员工 l00234567 合并为 3 条（重叠不重算），不拆成 3 人也不并入外协');
});
