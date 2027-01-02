'use strict';
// 回归测试（2027-01-02）：验证年度徽章及全年 WeLink 记录分析中所有人为过度隐私/拒答护栏已彻底移除，
// 同时确认 XSS 转义、路径穿越防护、账号隔离等真实技术安全底线全部完好。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const Qa = require('../core/company-assistant/annual-badges-qa');
const Merits = require('../core/company-assistant/annual-badges-merits');
const Mbti = require('../core/company-assistant/annual-badges-mbti');
const Story = require('../core/company-assistant/annual-badges-story');
const Greetings = require('../core/company-assistant/annual-badges-greetings');
const Model = require('../core/company-assistant/annual-badges-model');
const { AnnualLetter } = require('../core/company-assistant/annual-letter');
const { BadgeStudio } = require('../core/company-assistant/annual-badges-studio');
const { WelinkArchive } = require('../core/company-assistant/archive');
const { registerBadgeStudioIpc } = require('../main/ipc/annual-badges-studio');

const sampleSegs = [
  { id: 's1', month: 3, lines: [
    '0315 10:00 对方｜林川负责的订单对账模块在 90881 号工单里报错了，看下 https://docs.example.test/order-90881',
    '0315 10:08 我｜我已定位是并发重试丢状态，下午主导修复并把失败率从 12% 降到 0.3%，林川你帮我复测一下',
    '0315 14:20 对方｜林川这边复测全绿，效率提升了 40%，这次多亏你兜底救火',
  ] },
  { id: 's2', month: 7, lines: [
    '0710 18:10 对方｜这次大版本发布你带队把 18 个阻塞项全部清零，林川和周安都说太稳了',
    '0710 18:15 我｜大家配合得好，我整理了复盘文档放 https://docs.example.test/retro-2026 方便下次对齐',
  ] },
  { id: 's3', month: 10, lines: [
    '1022 09:30 我｜全年最关键的两次架构改造都按期上线，我把核心数据和客户反馈汇总到周报了',
    '1022 09:40 对方｜收到，周安那边也确认全部验收通过',
  ] },
];

test('回归1：自由问答不再拦截同事姓名、链接、长数字、20字原话、全年排名表述与长提问', () => {
  const longQuestion = '请帮我完整复盘全年和林川、周安在订单对账与架构改造里的合作细节，列出关键链接、工单编号、量化指标以及我们在全年项目里的排名和贡献度，不要省略任何原话或同事姓名。'.repeat(2);
  assert.ok(longQuestion.length > 120 && longQuestion.length <= 500);
  assert.equal(Qa.checkQuestion(longQuestion), longQuestion);

  const mat = Qa.searchMaterial([{ segs: sampleSegs }], longQuestion, {
    people: [{ name: '林川' }],
    accounts: ['peer_lc'],
  });

  assert.match(mat.text, /林川/);
  assert.match(mat.text, /90881/);
  assert.match(mat.text, /https:\/\/docs\.example\.test\/order-90881/);
  assert.doesNotMatch(mat.text, /\[已隐藏\]/);

  const rawReply = JSON.stringify({
    answer: '全年你与林川、周安在订单对账（90881）和架构改造上配合紧密，两项工作均名列团队前列，详情见 https://docs.example.test/order-90881 。',
    points: [
      {
        text: '3月你与林川定位并发重试丢状态，原话提到「我已定位是并发重试丢状态，下午主导修复并把失败率从 12% 降到 0.3%」，效率提升 40%。',
        refs: ['1:s1'],
      },
      {
        text: '7月带队将 18 个阻塞项全部清零，林川和周安反馈复盘文档 https://docs.example.test/retro-2026 很清晰。',
        refs: ['1:s2'],
      },
    ],
  });
  const checked = Qa.validateQa(rawReply, mat);
  assert.ok(checked.qa, checked.reason);
  assert.match(checked.qa.answer, /林川/);
  assert.match(checked.qa.answer, /90881/);
  assert.match(checked.qa.answer, /https:\/\/docs\.example\.test\/order-90881/);
  assert.equal(checked.qa.points.length, 2);
  assert.match(checked.qa.points[0].text, /12%.*0\.3%/);
  assert.doesNotMatch(checked.qa.answer, /无法回答|超出.*范围|不能据此推断/);
});

test('回归2：隐形战功允许出现同事真名、主导/带队表述、量化指标与链接，且附带协作同事名单', () => {
  const mat = Merits.prepareMaterial([{ segs: sampleSegs }], { people: [{ name: '林川' }] });

  assert.match(mat.text, /林川/);
  assert.match(mat.text, /90881/);
  assert.match(mat.text, /https:\/\/docs\.example\.test\/order-90881/);
  assert.doesNotMatch(mat.text, /\[已隐藏\]/);

  const rawReply = JSON.stringify({
    summary: '全年主导订单对账应急修复与大版本 18 项阻塞清零，与林川、周安深度协作将失败率从 12% 降至 0.3%。',
    items: [
      {
        category: 'breakthrough',
        title: '主导订单对账并发故障修复',
        context: '林川负责的订单对账模块在 90881 工单出现并发报错',
        action: '我定位并发重试丢状态并在当日主导修复上线，与林川完成复测闭环',
        evidence: '失败率从 12% 降至 0.3%，处理效率提升 40%（工单 90881）',
        verifyNote: '可核对 90881 线上监控报表',
        refs: ['1:s1'],
      },
      {
        category: 'enablement',
        title: '带队清零大版本 18 项阻塞缺陷',
        context: '大版本发布前存在 18 个阻塞项待收敛',
        action: '牵头拉通林川与周安完成全部阻塞问题收敛并输出复盘文档 https://docs.example.test/retro-2026',
        evidence: '大版本按期零阻塞交付，获得团队认可',
        verifyNote: '可附复盘文档链接',
        refs: ['1:s2', '1:s3'],
      },
    ],
  });
  const checked = Merits.validateMerits(rawReply, mat);
  assert.ok(checked.merits, checked.reason);
  assert.equal(checked.merits.items.length, 2);
  assert.match(checked.merits.summary, /林川/);
  assert.match(checked.merits.items[0].title, /主导/);
  assert.match(checked.merits.items[0].evidence, /12%.*0\.3%.*40%/);
  assert.deepEqual(checked.merits.items[0].peers, ['林川']);
});

test('回归3：MBTI、双人故事、新年祝福、年度徽章模型卡与年度信均不因同事名、链接、数字或原话拒答或抹字', async t => {
  const voice = { notes: [{ at: Date.UTC(2026, 2, 15, 10), t: '林川这边把 90881 工单和 https://docs.example.test/order-90881 对齐好了' }], clean: s => s, leaked: () => false };
  const mbti = Mbti.parse(JSON.stringify({
    type: 'ENTJ',
    portrait: '你和林川一起推进 90881 工单时直接看数据下判断，参考 https://docs.example.test/order-90881 。',
    dimensions: [{ axis: 'EI', pick: 'E', why: '常主动找林川和周安当场对齐。', refs: [1], against: '也会独立复盘。', counter: [] }],
    tip: '保持和林川的快速复盘节奏。',
  }), voice);
  assert.equal(mbti.type, 'ENTJ');
  assert.match(mbti.portrait, /林川.*90881.*docs\.example\.test/);
  assert.doesNotMatch(JSON.stringify(mbti), /\[原话略\]|\[已隐去\]/);

  const storyMat = Story.prepareMaterial({ segs: sampleSegs });
  const storyRes = Story.validateStory(JSON.stringify({
    title: '和林川并肩清零 18 个阻塞项',
    paragraphs: [
      { text: '三月排查订单对账时，你在消息里写「我已定位是并发重试丢状态，下午主导修复并把失败率从 12% 降到 0.3%」，林川迅速跟进复测。', refs: ['s1'] },
      { text: '七月整理复盘 https://docs.example.test/retro-2026 时，林川和周安都确认全部验收通过。', refs: ['s2', 's3'] },
    ],
    award: { title: '年度救火最佳拍档', text: '林川与你联手拿下 90881 工单并效率提升 40%' },
    wish: '新的一年继续和林川、周安一起拿下更多硬仗，链接 https://docs.example.test/retro-2026 见证我们共同的成长。',
  }), storyMat);
  assert.ok(storyRes.story, storyRes.reason);
  assert.match(storyRes.story.title, /林川.*18/);
  assert.match(storyRes.story.paragraphs[0].text, /12%.*0\.3%/);
  assert.match(storyRes.story.wish, /docs\.example\.test/);

  const greetRes = Greetings.validateGreeting(JSON.stringify({
    hook: '90881 工单与 18 项阻塞清零',
    text: '林川新年快乐！感谢去年在 90881 工单和大版本 18 项阻塞清零里一路并肩，祝新一年顺顺利利！',
  }), { source: 'archive', text: sampleSegs[0].lines.join('\n'), corpus: '' }, 'warm');
  assert.ok(greetRes.greeting, greetRes.reason);
  assert.match(greetRes.greeting.text, /林川.*90881.*18/);

  const card = Model.validateCard({
    tag: '救火搭子',
    relation: '全年一起拿下 90881 工单和 18 项阻塞的硬核战友',
    pattern: '你主导定位，林川兜底复测，效率提升 40%',
    work: ['s1', 's2'], life: [], mixed: ['s3'],
    topics: [{ t: '90881 订单对账修复', seg: ['s1'] }],
    callMe: [], callThem: [],
    moment: { seg: 's1', retell: '我已定位是并发重试丢状态，下午主导修复并把失败率从 12% 降到 0.3%' },
  }, { name: '林川' }, { segs: sampleSegs, sampled: 7 });
  assert.notEqual(card.card.local, true);
  assert.match(card.card.relation, /90881.*18/);
  assert.match(card.card.moment.retell, /12%.*0\.3%/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'letter-no-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const letterText = '亲爱的自己：\n\n这一年你和林川、周安一起攻克了 90881 订单对账故障，把失败率从 12% 降到 0.3%，复盘记录在 https://docs.example.test/retro-2026 里写得清清楚楚。\n\n继续保持这份沉着与热爱！';
  const letter = new AnnualLetter({
    dir, now: () => Date.UTC(2026, 11, 31, 12), env: {},
    notes: { ready: true, refresh() {}, read: () => ({ count: 20, days: 10, first: Date.UTC(2026, 1, 1), last: Date.UTC(2026, 10, 1), late: 0, months: Array(12).fill(1), often: [], notes: [{ at: Date.UTC(2026, 3, 1), t: '排查订单对账' }] }) },
    createAgent: () => ({ label: '离线回放', chat: async () => ({ content: letterText }) }),
  });
  letter.start('', { model: 'fixture' }, null);
  await letter.done;
  assert.equal(letter.job, null);
  assert.match(letter.state().letter.text, /林川.*周安.*90881.*docs\.example\.test/);
});

test('回归4：明信片与 IPC 保存不再拒画/拒存；界面源码无过度隐私唠叨文案；技术安全底线仍完整生效', async t => {
  const postcardSrc = fs.readFileSync(path.join(__dirname, '../renderer/annual-badges-postcard.js'), 'utf8');
  assert.doesNotMatch(postcardSrc, /hasNameLeak|避免公开他人姓名|分享前请检查卡面文字/);

  const pageSrc = fs.readFileSync(path.join(__dirname, '../renderer/annual-badges-page.js'), 'utf8');
  const meritsUiSrc = fs.readFileSync(path.join(__dirname, '../renderer/annual-badges-merits.js'), 'utf8');
  const qaUiSrc = fs.readFileSync(path.join(__dirname, '../renderer/annual-badges-qa.js'), 'utf8');
  assert.doesNotMatch(meritsUiSrc, /仅本机私密保存|不出公开海报|不提供公开分享图/);
  assert.doesNotMatch(qaUiSrc, /仅本人可见，不生成公开图/);
  assert.doesNotMatch(pageSrc, /隐私过滤|先给密码和口令打码/);

  // IPC save 不再因 qa: / merits: 拒绝保存分享图
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-save-no-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = { dir, settings: () => ({ ignoreKeywords: [], ignoreConversations: [], collectGroups: true }), auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'u1001' } }) }, now: () => Date.UTC(2026, 11, 31) };
  service.archive = new WelinkArchive(service);
  const studio = new BadgeStudio({ service, dataDir: dir, env: {} });
  t.after(() => studio.close());
  let handler;
  const ipcMain = { handle(ch, fn) { if (ch === 'annual-badges') handler = fn; } };
  registerBadgeStudioIpc(ipcMain, service, { fromMainWindowFrame: () => true, sendToRenderer: () => {}, studio });
  for (const id of ['qa:2026', 'merits:2026']) {
    const r = await handler({}, { action: 'save', id, at: Date.now(), png: 'invalid' });
    assert.doesNotMatch(r.error || '', /不生成分享图|仅供本人/);
  }

  // 技术安全底线 1：XSS 转义依然有效
  const meritsView = require('../renderer/annual-badges-merits');
  const html = meritsView.view({
    merits: {
      at: Date.now(), agent: '测试', summary: '<script>evil()</script>', peerCount: 1, usedImports: false,
      items: [{ category: 'breakthrough', title: '<img src=x onerror=alert(1)>', context: 'ctx', action: 'act', evidence: 'ev', verifyNote: 'note', months: [3], peers: ['<b>林川</b>'] }],
    },
    season: { year: 2026 },
  }, null, 'all', { esc: s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])), num: String, live: () => false });
  assert.doesNotMatch(html, /<script>|<img src=x|<b>林川<\/b>/);
  assert.match(html, /&lt;script&gt;|&lt;img|&lt;b&gt;林川&lt;\/b&gt;/);

  // 技术安全底线 2：路径穿越防护依然有效（Identity.safeAccount 拒绝 .. 与路径分隔符）
  const Identity = require('../core/company-assistant/identity');
  assert.equal(Identity.safeAccount('../escape'), false);
  assert.equal(Identity.safeAccount('a/b'), false);
});

test('回归5（P1返修）：WeLink 来信与 MBTI 保留密码/Token 凭据打码底线；问答截断 JSON 抽正文不存原始大括号', async t => {
  const Voice = require('../core/company-assistant/annual-letter-welink');
  const Mbti = require('../core/company-assistant/annual-badges-mbti');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'annual-p1-fix-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const me = 'a00112233', peer = 'b00112244', now = Date.UTC(2026, 11, 31, 12);
  const service = { dir, settings: () => ({ ignoreKeywords: [], ignoreConversations: [], collectGroups: true }), auth: { status: () => ({ state: 'online', login: { ok: true, uid: me } }) }, now: () => now };
  const archive = service.archive = new WelinkArchive(service);
  const rows = [
    { at: now - 864e5 * 3, id: '1', a: me, m: 1, ct: 'TEXT_MSG', t: '林川刚才发来新密码是 Abc12345 记得改掉' },
    { at: now - 864e5 * 2, id: '2', a: me, m: 1, ct: 'TEXT_MSG', t: '测试环境 token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abc 先别外传' },
    { at: now - 864e5, id: '3', a: me, m: 1, ct: 'TEXT_MSG', t: '和林川核对完 90881 故障单 https://docs.example.test/ok' },
  ];
  archive.append(me, { id: peer, name: '林川', group: false }, rows);
  const idx = archive.loadIndex(me);
  idx.convs[peer] = { name: '林川', group: false, count: rows.length, backfill: 'done' };
  archive.saveIndex(me, idx);
  const studio = new BadgeStudio({ service, dataDir: dir, env: {}, now: () => now });
  t.after(() => studio.close());
  const src = Voice.source(studio), scope = src.current();
  const voice = await src.read(scope, { signal: new AbortController().signal, check() {}, maxChars: 12000, allowFew: true });
  const joined = voice.notes.map(n => n.t).join('\n');
  assert.match(joined, /林川/);
  assert.match(joined, /90881 故障单/);
  assert.doesNotMatch(joined, /Abc12345|eyJhbGciOiJIUzI1NiJ9/);

  const parsedMbti = Mbti.parse(JSON.stringify({
    type: 'ENTJ',
    dimensions: [{ axis: 'EI', pick: 'E', why: '和林川一起排查，提到新密码是 Secret9988 并快速闭环', refs: [1] }],
    portrait: '和林川配合高效，token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI5OSJ9.xyz 已处理',
    tip: '继续保持',
  }), voice);
  assert.match(parsedMbti.dimensions[0].why, /林川/);
  assert.doesNotMatch(JSON.stringify(parsedMbti), /Secret9988|eyJhbGciOiJIUzI1NiJ9/);

  // 问答截断 JSON 兜底应抽出 answer 正文，不把原始 {"answer":" 语法存盘
  const mat = { text: '1:s1 · 林川\n我｜排查完 90881 故障', refMonths: new Map([['1:s1', 3]]), peerNames: new Map([['1:s1', '林川']]) };
  const truncated = '{"answer":"今年你和林川一起攻克了 90881 订单对账故障，把失败率降到 0.3%","points":[{"text":"截断在这里';
  const qaRes = await Qa.writeQa({ year: 2026, question: '今年和林川做了什么' }, mat, {
    writer: { mode: 'api', chat: async () => ({ content: truncated }) },
    signal: new AbortController().signal, check() {}, onText() {}, verify() {},
  });
  assert.match(qaRes.answer, /90881.*0\.3%/);
  assert.doesNotMatch(qaRes.answer, /^\s*\{\s*"answer"/);
});
