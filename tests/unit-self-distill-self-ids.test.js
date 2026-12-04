'use strict';
// Issue #171 / #135 回归：长期档案近 100 天 7000 多条消息，一条也认不出本人。
// 覆盖：账号多种写法互认（大小写、邮箱 / 域名后缀、域前缀、补零）与不误认（不同前缀、不传递、空值与 'null'）、本机来源（命令行登录、本人那份通讯录）、
// 机器人与自私聊不误认、空发送人、混合档案、老用户结果与 03fdd81e3 逐条相同，以及脱敏统计不带原值。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const { execFileSync } = require('node:child_process');
const IDS = require('../core/self-distill/self-ids');
const { createSelfDistillService } = require('../main/self-distill-service');

const NOW = Date.UTC(2026, 11, 5, 6, 0), H = 3600000;
const LINES = ['行', '好嘞', '我看下', '仿真结果出来了吗', '这个调度方案再对一下', '这周把仿真的结果整理成一页发给大家'];
const made = [];
const tmp = p => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); made.push(d); return d; };
test.after(() => { for (const d of made) try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 清不掉留给系统 */ } });
const profile = (dataDir, identity) => { fs.mkdirSync(path.join(dataDir, 'profile'), { recursive: true }); fs.writeFileSync(path.join(dataDir, 'profile', 'profile.json'), JSON.stringify({ identity })); };
const cred = (home, j) => { fs.mkdirSync(path.join(home, '.welink-cli'), { recursive: true }); fs.writeFileSync(path.join(home, '.welink-cli', 'credentials.json'), JSON.stringify(j)); };
const namesFile = (dir, owner, entries) => fs.writeFileSync(path.join(dir, 'names-' + crypto.createHash('sha256').update(owner).digest('hex') + '.json'), JSON.stringify({ version: 1, entries }));

test('写法互认：大小写、邮箱后缀、域前缀、补零都算同一个人', () => {
  assert.ok(IDS.sameAccount('X00200002', 'x00200002'));
  assert.ok(IDS.sameAccount('x00200002@corp.example', 'x00200002'));
  assert.ok(IDS.sameAccount('CORP\\x00200002', 'x00200002'));
  assert.ok(IDS.sameAccount('CORP\\00200002', 'x00200002'));
  assert.ok(IDS.sameAccount('x200002', 'x00200002'));
  assert.ok(!IDS.sameAccount('200002', 'x00200002'), '补零只在同前缀之间做');
  assert.ok(IDS.sameAccount('x200002', 'x00200002') && IDS.sameAccount('200002', '00200002'));
  assert.ok(IDS.sameAccount(' zhangsan01 ', 'ZhangSan01@corp.example'));
});

test('写法互认不放宽：不同前缀、不同数字、空值都不算', () => {
  assert.ok(!IDS.sameAccount('y00200002', 'x00200002'));
  assert.ok(!IDS.sameAccount('wx00200002', '00200002'));
  assert.ok(!IDS.sameAccount('x00200003', 'x00200002'));
  assert.ok(!IDS.sameAccount('x2000020', 'x00200002'), '补零只补前面');
  assert.ok(!IDS.sameAccount('', 'x00200002'));
  assert.ok(!IDS.sameAccount(null, 'x00200002'));
  assert.ok(!IDS.isSelf('', { owner: 'x00200002', extra: [] }));
});

test('域名：一边没写域、或两边同域才按本体比；不同域的同名账号不是同一人', () => {
  assert.ok(IDS.sameAccount('zhangsan01@corp.example', 'zhangsan01'));
  assert.ok(IDS.sameAccount('zhangsan01@corp.example', 'ZhangSan01@Corp.Example'));
  assert.ok(!IDS.sameAccount('zhangsan01@partner.example', 'zhangsan01@corp.example'));
  assert.ok(!IDS.sameAccount('PARTNER\\x00200002', 'CORP\\x00200002'));
  assert.ok(!IDS.sameStrict('zsan0001@partner.example', 'zsan0001@corp.example'));
  assert.ok(!IDS.sameStrict('zsan0001@corp.example', 'zsan0001'), '另一个账号不做「一边没写域」的放宽');
  assert.ok(IDS.sameStrict('ZSAN0001@corp.example', 'zsan0001@corp.example'));
});

test('本机来源：命令行登录与当前账号成对记下的 W3 账号算本人；只读账号字段，不碰令牌', () => {
  const home = tmp('sdid-home-');
  cred(home, { uid: 'x00200002', w3Account: 'zsan0001', token: 'secret' });
  assert.deepEqual(IDS.localSelfIds({ owner: 'x00200002', home }), { owner: 'x00200002', extra: ['zsan0001'] });
});

test('本机来源：命令行登录是别的账号（换号 / 共享电脑）→ 不带出', () => {
  const home = tmp('sdid-home-');
  cred(home, { uid: 'y00900009', w3Account: 'lisi9' });
  assert.deepEqual(IDS.localSelfIds({ owner: 'x00200002', home }), { owner: 'x00200002', extra: [] });
});

test('不传递：纯数字工号、更短前缀不并入，y00200002 / y200002 不会借道认成 x00200002 本人', () => {
  const home = tmp('sdid-home-');
  cred(home, { uid: 'x00200002', w3Account: '00200002' });
  const ids = IDS.localSelfIds({ owner: 'x00200002', home });
  assert.deepEqual(ids.extra, []);
  for (const other of ['y00200002', 'y200002', 'Y00200002@corp.example']) assert.ok(!IDS.isSelf(other, ids), other);
  assert.ok(IDS.isSelf('00200002', ids) && IDS.isSelf('X200002', ids), '本人的写法照认');
  // 合作方：lwx1234567 与 zwx1234567 不互认，更短的 wx1234567 也不并入
  const h2 = tmp('sdid-home-');
  cred(h2, { uid: 'lwx1234567', w3Account: 'wx1234567' });
  const ids2 = IDS.localSelfIds({ owner: 'lwx1234567', home: h2 });
  assert.deepEqual(ids2.extra, []);
  assert.ok(!IDS.isSelf('zwx1234567', ids2));
  assert.ok(!IDS.sameAccount('zwx1234567', 'lwx1234567'));
});

test("空值、'null'、个人资料里的回落邮箱都不进 ids；全零工号不算补零同号", () => {
  const home = tmp('sdid-home-');
  cred(home, { uid: 'x00200002', w3Account: 'null' });
  assert.deepEqual(IDS.localSelfIds({ owner: 'x00200002', home }).extra, []);
  cred(home, { uid: 'x00200002', w3Account: '' });
  assert.deepEqual(IDS.localSelfIds({ owner: 'x00200002', home }).extra, []);
  assert.deepEqual(IDS.localSelfIds({ owner: 'null', home }), { owner: '', extra: [] });
  assert.ok(!IDS.isSelf('null', { owner: 'null', extra: [] }));
  assert.ok(!IDS.sameAccount('x000000', 'x00000000'));
  const dataDir = tmp('sdid-data-');
  fs.mkdirSync(path.join(dataDir, 'profile'));
  fs.writeFileSync(path.join(dataDir, 'profile', 'profile.json'), JSON.stringify({ identity: { from: 'welink', uid: 'x00200002', email: 'someone.else@corp.example' } }));
  assert.deepEqual(IDS.localSelfIds({ owner: 'x00200002', dataDir, home: tmp('sdid-h-') }).extra, [], '不再读个人资料（邮箱可能是设置里的回落值）');
});

test('通讯录：只读本人那份缓存，按本人条目的带字母工号找；纯数字工号、别人的缓存、同号不同前缀都不收', () => {
  const asDir = tmp('sdid-as-');
  namesFile(asDir, 'x00200002', { x00200002: { workId: 'x00200002' }, zhs88: { workId: 'X00200002' }, y00200002: { workId: 'x00200002' }, other9: { workId: 'y00300003' } });
  namesFile(asDir, 'someoneelse', { zz77: { workId: 'x00200002' } });
  assert.deepEqual(IDS.localSelfIds({ owner: 'x00200002', assistantDir: asDir, home: tmp('sdid-h-') }).extra, ['zhs88']);
  const as2 = tmp('sdid-as-');
  namesFile(as2, 'x00200002', { x00200002: { workId: '00200002' }, zhs88: { workId: '00200002' } });
  assert.deepEqual(IDS.localSelfIds({ owner: 'x00200002', assistantDir: as2, home: tmp('sdid-h-') }).extra, [], '纯数字工号会重号，不拿来找人');
});

test('另一个账号只按归一后相等比，不放宽前缀、不补零', () => {
  const ids = { owner: 'x00200002', extra: ['zs12345'] };
  assert.ok(IDS.isSelf('ZS12345', ids));
  assert.ok(!IDS.isSelf('ZS12345@corp.example', ids), '另一个账号的域要完全相同');
  for (const o of ['lzs12345', 's12345', 'zs012345', '12345']) assert.ok(!IDS.isSelf(o, ids), o);
});

test('脱敏统计：只写形状和条数，不出现账号原值', () => {
  assert.equal(IDS.shapeOf('x00200002'), 'L1+D8');
  assert.equal(IDS.shapeOf('zhangsan01'), 'L8+D2');
  assert.equal(IDS.shapeOf(''), 'empty');
  assert.equal(IDS.shapeOf('null'), 'empty');
  assert.equal(IDS.shapeOf('zs.li@corp.example'), 'L2.L2@L4.L7');
  const line = IDS.shapeLine([{ c: 'p1', g: 0, a: 'zhangsan01' }, { c: 'p1', g: 0, a: '' }, { c: 'g', g: 1, a: 'y00300003' }, { c: 'g', g: 1, a: 'y00300004' }], { owner: 'x00200002', extra: [] });
  for (const raw of ['zhangsan', 'y003', 'x002']) assert.ok(!line.includes(raw), raw);
  assert.match(line, /L1\+D8×2/);
  assert.match(line, /empty×1/);
  assert.match(line, /本人账号形状 L1\+D8/);
  assert.match(line, /私聊 1 个/);
});

// ---- 服务层：用构造的档案跑「取本人消息」一步（不调真实模型）----
function setup({ owner = 'x00200002', convs, selfAccounts, dataDir = tmp('sdid-svc-'), home = tmp('sdid-h-'), create = createSelfDistillService } = {}) {
  const index = {}, byConv = {};
  for (const [id, { group, rows }] of Object.entries(convs)) { index[id] = { group: !!group }; byConv[id] = rows; }
  const total = Object.values(byConv).reduce((n, l) => n + l.length, 0);
  const a = {
    dir: dataDir,
    auth: { status: () => ({ state: 'online', login: { ok: true, uid: owner } }) },
    snapshot: () => null,
    ...(selfAccounts ? { selfAccounts: () => selfAccounts } : {}),
    archive: {
      owner: () => owner,
      status: () => ({ available: true, enabled: true, messages: total, job: null }),
      loadIndex: () => ({ convs: index, names: {} }),
      read: (_o, c) => byConv[c].slice(),
      start: () => Promise.resolve({ ok: true }),
    },
  };
  const events = [], prompts = [];
  const svc = create({
    dataDir, home, now: () => NOW, getAssistant: () => a,
    sendToRenderer: (ch, ev) => { if (ch === 'self-distill:progress') events.push(ev); },
    resolveBackend: () => ({ kind: 'codeagent', model: 'fake-model' }),
    runModel: async p => { prompts.push(p); return JSON.stringify({ tone: ['先给判断再说理由'], examples: [{ cat: 'chat', text: '周末去哪玩' }] }); },
    logger: { warn() {} },
  });
  return { svc, events, prompts, dataDir };
}
const mk = (account, n, { mark = false, text = i => LINES[i % LINES.length], from = 0, ct = '' } = {}) =>
  Array.from({ length: n }, (_, i) => ({ id: account + (from + i), at: NOW - (from + i + 1) * H, a: account, t: text(i), ...(ct ? { ct } : {}), ...(mark ? { m: 1 } : {}) }));
const collected = events => events.filter(e => e.step === 'collect' && e.n != null).pop()?.n;

test('档案里本人发送人是 W3 拼音账号、登录是工号：命令行登录记着这对账号 → 认出（混合群聊 + 私聊），别人一条不算', async () => {
  const home = tmp('sdid-h-');
  cred(home, { uid: 'x00200002', w3Account: 'zsan0001' });
  const { svc, events, prompts } = setup({ home, convs: {
    p1: { rows: [...mk('p1', 10), ...mk('zsan0001', 12)] },
    p2: { rows: [...mk('p2', 8), ...mk('zsan0001', 9, { from: 50 })] },
    g1: { group: true, rows: [...mk('u7', 20, { text: i => '别人的原话' + i }), ...mk('zsan0001', 6, { from: 100 })] },
  } });
  svc.run({}); await svc.lastJob;
  assert.equal(collected(events), 27);
  assert.ok(!prompts.join('\n').includes('别人的原话'));
});

test('本人账号写成邮箱 / 带域名：按写法互认直接认出', async () => {
  const { svc, events } = setup({ convs: { g1: { group: true, rows: [...mk('X00200002@corp.example', 15), ...mk('CORP\\x00200002', 7, { from: 40 }), ...mk('u9', 10)] } } });
  svc.run({}); await svc.lastJob;
  assert.equal(collected(events), 22);
});

test('≥2 个私聊里都发卡片 / 文字的机器人：不被认成本人（已去掉私聊自学），走诊断行', async () => {
  const { svc, events, prompts } = setup({ convs: {
    p1: { rows: [...mk('p1', 10), ...mk('robot1', 30, { ct: 'CARD_MSG', text: () => '' })] },
    p2: { rows: [...mk('p2', 8), ...mk('robot1', 30, { from: 70, ct: 'CARD_MSG', text: () => '' })] },
    p3: { rows: [...mk('p3', 8), ...mk('robot1', 30, { from: 140, ct: 'TEXT_MSG' })] },
  } });
  svc.run({}); await svc.lastJob;
  const e = events.find(x => x.step === 'empty');
  assert.ok(e && e.diag, '0 条并给诊断行');
  assert.equal(prompts.length, 0);
});

test('自己和自己的私聊（文件助手）：不把本人剔除', async () => {
  const { svc, events } = setup({ convs: { x00200002: { rows: mk('x00200002', 21) }, p1: { rows: [...mk('p1', 5), ...mk('x00200002', 4, { from: 30 })] } } });
  svc.run({}); await svc.lastJob;
  assert.equal(collected(events), 25);
});

test('同事 y00200002 / y200002 的消息不会因为本人是 x00200002 被算进来', async () => {
  const home = tmp('sdid-h-');
  cred(home, { uid: 'x00200002', w3Account: '00200002' });
  const { svc, events } = setup({ home, convs: { g1: { group: true, rows: [...mk('y00200002', 15), ...mk('y200002', 10, { from: 30 }), ...mk('x00200002', 21, { from: 60 })] } } });
  svc.run({}); await svc.lastJob;
  assert.equal(collected(events), 21);
});

test('发送人全是空值（取数没带发送人）：仍 0 条，提示里带脱敏统计 empty，不含任何账号原值', async () => {
  const { svc, events, prompts } = setup({ convs: {
    p1: { rows: mk('', 30) },
    g1: { group: true, rows: mk('y00300003', 12) },
  } });
  svc.run({}); await svc.lastJob;
  const e = events.find(x => x.step === 'empty');
  assert.ok(e);
  assert.equal(prompts.length, 0);
  assert.match(e.diag, /empty×30/);
  assert.match(e.diag, /L1\+D8×12/);
  assert.ok(!/y003|x002|00300003|00200002/.test(JSON.stringify(e)), '统计不带账号原值');
  assert.equal(svc.status().empty.diag, e.diag);
});

test('反例（Claude 实测）：已认出 21 条的用户，个人资料带裸工号、群里有 y00200002 的 10 条 → 仍是 21 条', async () => {
  const dataDir = tmp('sdid-svc-');
  profile(dataDir, { from: 'welink', uid: 'x00200002', workId: '00200002' });
  const { svc, events, prompts } = setup({ dataDir, selfAccounts: ['x00200002'], convs: { p1: { rows: mk('x00200002', 21) }, g1: { group: true, rows: mk('y00200002', 10, { from: 40, text: i => '同号同事的原话' + i }) } } });
  svc.run({}); await svc.lastJob;
  assert.equal(collected(events), 21);
  assert.ok(!prompts.join('\n').includes('同号同事的原话'));
});

test('反例（Claude 实测）：个人资料带邮箱、群里有外域同名账号的 9 条 → 仍是 21 条，别人原话不进提示词', async () => {
  const dataDir = tmp('sdid-svc-');
  profile(dataDir, { from: 'welink', uid: 'x00200002', email: 'zhangsan01@corp.example' });
  const { svc, events, prompts } = setup({ dataDir, selfAccounts: ['x00200002'], convs: { p1: { rows: mk('x00200002', 21) }, g1: { group: true, rows: mk('zhangsan01@partner.example', 9, { from: 40, text: i => '外域同名的原话' + i }) } } });
  svc.run({}); await svc.lastJob;
  assert.equal(collected(events), 21);
  assert.ok(!prompts.join('\n').includes('外域同名的原话'));
});

test('复审 P0：通讯录里没有本人条目、只有纯数字条目时，不借它的工号把别人认成本人', () => {
  const asDir = tmp('sdid-as-');
  namesFile(asDir, 'x00200002', { '00200002': { workId: 'y00200002' }, lisi01: { workId: 'y00200002' } });
  const ids = IDS.localSelfIds({ owner: 'x00200002', assistantDir: asDir, home: tmp('sdid-h-') });
  assert.deepEqual(ids.extra, []);
  assert.ok(!IDS.isSelf('lisi01', ids));
  // 本人条目写法一致、但工号不是本人的（别的前缀）→ 整份缓存不用
  const as2 = tmp('sdid-as-');
  namesFile(as2, 'x00200002', { x00200002: { workId: 'y00200002' }, lisi01: { workId: 'y00200002' } });
  assert.deepEqual(IDS.localSelfIds({ owner: 'x00200002', assistantDir: as2, home: tmp('sdid-h-') }).extra, []);
});

test('复审 P1：另一个账号要求两边域完全相同，外域同名不算本人', () => {
  const home = tmp('sdid-home-');
  cred(home, { uid: 'x00200002', w3Account: 'zhangsan01' });
  const ids = IDS.localSelfIds({ owner: 'x00200002', home });
  assert.deepEqual(ids.extra, ['zhangsan01']);
  assert.ok(IDS.isSelf('zhangsan01', ids) && IDS.isSelf('ZhangSan01', ids));
  for (const o of ['zhangsan01@partner.example', 'PARTNER\\zhangsan01', 'zhangsan01@corp.example']) assert.ok(!IDS.isSelf(o, ids), o);
});

test('复审 P2：当前账号是纯数字时不做前缀放宽', () => {
  const ids = { owner: '00200002', extra: [] };
  for (const o of ['x00200002', 'y00200002', 'y200002']) assert.ok(!IDS.isSelf(o, ids), o);
  assert.ok(IDS.isSelf('200002', ids) && IDS.isSelf('00200002@corp.example', ids));
});

test('复审 P2：英文界面下诊断行整句译成英文，形状原样保留', () => {
  const i18n = require('../core/i18n');
  i18n.loadDictionaries(); i18n.setLanguage('en');
  try {
    const line = '诊断（只含账号形状、不含账号本身；仍认不出请把这一行发给维护者）：' + IDS.shapeLine([{ c: 'p1', g: 0, a: '' }, { c: 'g', g: 1, a: 'y00300003' }], { owner: 'x00200002', extra: [] });
    const en = i18n.translate(line);
    assert.equal(i18n.hasCjk(en), false, en);
    assert.match(en, /sender account shapes empty×1, L1\+D8×1; your account shapes L1\+D8; 1 private chats/);
  } finally { i18n.setLanguage('zh'); }
});

test('AG 复审 P1：命令行登录记的是同号另一写法（00200002 / wx…）时不配对，同事 lisi99 不进本人清单', () => {
  for (const [owner, uid] of [['x00200002', '00200002'], ['lwx1234567', 'wx1234567'], ['wx1234567', 'lwx1234567']]) {
    const home = tmp('sdid-home-');
    cred(home, { uid, w3Account: 'lisi99' });
    const ids = IDS.localSelfIds({ owner, home });
    assert.deepEqual(ids.extra, [], owner + ' / ' + uid);
    assert.ok(!IDS.isSelf('lisi99', ids));
  }
});

test('AG 复审 P2：一边只有域前缀、另一边只有 @后缀不互认；补零不跨前缀', () => {
  assert.ok(!IDS.sameAccount('CORP\\zhangsan01', 'zhangsan01@partner.example'));
  assert.ok(!IDS.sameAccount('zhangsan01@partner.example', 'CORP\\zhangsan01'));
  assert.ok(IDS.sameAccount('CORP\\zhangsan01@corp.example', 'zhangsan01@corp.example'));
  assert.ok(!IDS.sameAccount('200002', 'x00200002'));
  assert.ok(!IDS.sameAccount('x200002', '00200002'));
});

// 老用户回归：同一份夹具分别在 03fdd81e3 的旧服务和新服务上跑，送进模型的内容与条数逐条相同。
function oldService() {
  let src;
  try { src = execFileSync('git', ['show', '03fdd81e3:main/self-distill-service.js'], { cwd: path.join(__dirname, '..'), encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
  const file = path.join(__dirname, '..', 'main', '__old-self-distill-service.js'); // 只当模块名用，不写盘
  const m = new Module(file, module); m.filename = file; m.paths = Module._nodeModulePaths(path.dirname(file));
  m._compile(src, file);
  return m.exports.createSelfDistillService;
}
test('老用户回归：登录 UID 与档案写法一致（带个人资料；档案里同时有邮箱写法、W3 账号、机器人、同号同事、外域同名）时，结果与 03fdd81e3 逐条相同', async t => {
  const create = oldService();
  if (!create) { t.skip('没有 git 历史（公开版）'); return; }
  const home = tmp('sdid-h-');
  cred(home, { uid: 'x00200002', w3Account: 'zsan0001' });
  const convs = () => ({
    p1: { rows: [...mk('p1', 10), ...mk('x00200002', 21), ...mk('robot1', 3, { ct: 'CARD_MSG', text: () => '' })] },
    p2: { rows: [...mk('p2', 8), ...mk('robot1', 3, { from: 70 }), ...mk('00200002', 5, { from: 90 })] },
    g1: { group: true, rows: [...mk('zsan0001', 9, { from: 120 }), ...mk('x00200002@corp.example', 4, { from: 140 }), ...mk('u9', 6, { from: 160, mark: true }), ...mk('y00200002', 7, { from: 180 }), ...mk('zhangsan01@partner.example', 5, { from: 200 })] },
  });
  const dataDir = tmp('sdid-svc-');
  profile(dataDir, { from: 'welink', uid: 'x00200002', workId: '00200002', email: 'zhangsan01@corp.example' });
  const run = async c => { const s = setup({ home, dataDir, create: c, convs: convs(), selfAccounts: ['x00200002'] }); s.svc.run({}); await s.svc.lastJob; return { n: collected(s.events), prompts: s.prompts }; };
  const before = await run(create), after = await run(createSelfDistillService);
  assert.equal(before.n, 32);
  assert.deepEqual(after, before);
});
