'use strict';
// 方向 4 回归测试（#3600/#3374/#3541）：
// 1. 默认 filterMode='all' 全量收取零回归；老配置 ignoreConversations/ignoreKeywords 自动无缝承接为黑名单；
// 2. 白名单/黑名单精准过滤（按 ID、按名称关键词、手动录入 ID），并在简报生成前过滤，实测大幅削减送模消息量（>60%–80%）；
// 3. 温和轮询间隔下限（pollIntervalMinSec / phone.pollIntervalSec）与遇 429 限流自动逐级退避；
// 4. archive 长期档案在白名单模式下不受黑名单干扰、支持私聊大小写等价。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const D = require('../core/company-assistant/data');
const B = require('../core/company-assistant/brief');
const { CompanyAssistant, DEFAULT_SETTINGS } = require('../core/company-assistant/service');
const { WelinkGate, WELINK_RATE_LIMITED } = require('../core/company-assistant/welink-gate');
const { PhoneChannel, POLL_MS, PHONE_RATE_BACKOFF_MS, normalizePollIntervalSec } = require('../core/company-assistant/phone');
const { WelinkArchive } = require('../core/company-assistant/archive');
const AnnualScope = require('../core/company-assistant/annual-badges-scope');
const AnnualBadges = require('../core/company-assistant/annual-badges');

const NOW = Date.parse('2027-01-02T10:00:00+08:00');
const reply = (stdout, code = 0) => ({ code, stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout), stderr: '' });
const p2p = (account, name) => ({ group_id: '0', group_name: '', native_name: name, recent_conversation_type: 'CHAT_TYPE_P2P_MSG', staff_name: account, target_account: account });
const grp = (id, name) => ({ group_id: id, group_name: name, native_name: '', recent_conversation_type: 'CHAT_TYPE_GROUP_MSG', staff_name: '', target_account: '' });

function buildSyntheticFleet(groupCount = 55) {
  const convs = [
    p2p('lead_a', '直属主管'),
    p2p('peer_b', '协作同事'),
    grp('g-core-1', '核心架构攻关群'),
    grp('g-core-2', '版本发布对齐群'),
    grp('g-proj-3', '重点项目周会群'),
  ];
  for (let i = 1; i <= groupCount; i += 1) {
    const tag = i % 3 === 0 ? '闲聊兴趣群' : i % 3 === 1 ? '系统通知告警群' : '团建福利讨论群';
    convs.push(grp(`g-noise-${i}`, `${tag}${i}`));
  }
  const historyOf = id => {
    const base = 7100000000000000000n + BigInt(Math.abs([...String(id)].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) | 0, 7)));
    const rows = [];
    const count = id.startsWith('g-noise-') ? 4 : 2;
    for (let k = 1; k <= count; k += 1) {
      const content = id.startsWith('g-noise-')
        ? `【自动播报/闲聊第${k}条】与当前研发主线无关的群内刷屏内容，包含大量通知摘要与链接说明，用于模拟低信噪比会话占用上下文长度_${id}_${k}`
        : `@用户甲 请确认${id}的评审结论和排期节点（第${k}条）`;
      const atList = id.startsWith('g-noise-') ? [] : ['owner'];
      rows.push(`{"at":${atList.length > 0},"atAccountList":${JSON.stringify(atList)},"content":${JSON.stringify(content)},"contentType":"TEXT_MSG","msgId":${(base + BigInt(k)).toString()},"sender":${JSON.stringify('sender_' + k)},"serverSendTime":${NOW - k * 15 * 60000}}`);
    }
    return `{"respData":{"chatInfo":[${rows.join(',')}],"msgTotalCount":${rows.length}},"resultCode":"0","resultContext":"Operate Success"}`;
  };
  return { convs, historyOf };
}

function makeAssistant(t, { settings = {}, convs, historyOf, rateLimitConvs = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-filter-'));
  const queried = [];
  let clock = NOW;
  const fleet = convs && historyOf ? { convs, historyOf } : buildSyntheticFleet(20);
  const a = new CompanyAssistant({
    dataDir: root,
    now: () => clock,
    sleep: async ms => { clock += ms; },
    noTools: true,
    noTimer: true,
    bus: { latest: () => [], publish: () => true },
    spawnRetryMs: 0,
    welinkRun: async args => {
      if (args[0] === 'auth') return reply('UID: owner\nToken: VALID');
      if (args[1] === 'query-recent-conversation') {
        if (rateLimitConvs) return { code: 1, stdout: '', stderr: 'HTTP 429 Too Many Requests' };
        return reply({ app_service_id: 'x', conversation_info: fleet.convs, error: { error_code: 'IM.0000', error_msg: 'success' } });
      }
      if (args[1] === 'query-history-message') {
        const conv = args[args.indexOf(args.includes('--group-id') ? '--group-id' : '--user-account') + 1];
        queried.push(conv);
        return reply(fleet.historyOf(conv));
      }
      if (args[0] === 'meeting') return reply({ code: 200, data: { total: 0, page: 1, size: 30 } });
      if (args[0] === 'mail') return reply({ code: 0, mails: [] });
      return reply('{}');
    },
  });
  a.cli = () => 'fixture-cli';
  const login = { ok: true, uid: 'owner' };
  a.auth.status = () => ({ state: 'online', login, lastCheckAt: NOW });
  a.auth.check = async () => ({ state: 'online', login });
  if (Object.keys(settings).length) a.write('settings.json', { email: 'fixture@example.invalid', myName: '用户甲', ...settings });
  t.after(() => {
    a.welinkGate?.flush?.();
    a.auth.close?.();
    a.digest?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { a, queried, fleet, clock: () => clock, setClock: v => { clock = v; } };
}

test('默认 all 模式与老配置无缝迁移：不漏消息、旧 ignoreConversations 自动承接为黑名单', async t => {
  assert.equal(DEFAULT_SETTINGS.filterMode, 'all');
  assert.deepEqual(DEFAULT_SETTINGS.allowConversations, []);
  assert.deepEqual(DEFAULT_SETTINGS.allowKeywords, []);
  assert.equal(DEFAULT_SETTINGS.pollIntervalMinSec, 3);
  assert.equal(D.effectiveFilterMode(DEFAULT_SETTINGS), 'all');
  assert.equal(D.ignoreMatcher(DEFAULT_SETTINGS), null);

  // 全新用户：全量收取，零漏收
  const f1 = makeAssistant(t, { settings: {} });
  assert.equal(f1.a.settings().filterMode, 'all');
  const range = { start: NOW - 6 * 3600000, end: NOW };
  const gotAll = await f1.a.collectQuery('messages', range);
  assert.equal(f1.queried.length, f1.fleet.convs.length, '默认 all 模式必须全量采集');
  assert.equal(gotAll.scope.filterMode, 'all');
  assert.equal(gotAll.scope.ignored, 0);

  // 老用户升级：settings.json 仅有 ignoreConversations/ignoreKeywords，没有 filterMode 字段
  const f2 = makeAssistant(t, {
    settings: {
      ignoreConversations: [{ id: 'g-noise-1', name: '系统通知告警群1', group: true }],
      ignoreKeywords: ['闲聊'],
    },
  });
  assert.equal(f2.a.settings().filterMode, 'blacklist', '旧配置含忽略项时自动承接为 blacklist');
  const gotLegacy = await f2.a.collectQuery('messages', range);
  assert.equal(f2.queried.includes('g-noise-1'), false, '黑名单 ID 不被查询');
  assert.equal(f2.queried.some(id => f2.fleet.convs.find(c => c.id === id)?.group_name?.includes('闲聊')), false, '黑名单关键词命中群不被查询');
  assert.ok(gotLegacy.messages['g-core-1']?.length, '工作群正常收取');

  // 显式切回 all 模式：保留原黑名单配置不丢失，同时恢复全量收取
  f2.a.setSettings({ filterMode: 'all' });
  assert.equal(f2.a.settings().filterMode, 'all');
  assert.equal(f2.a.settings().ignoreConversations.length, 1, '切回 all 时保留已存黑名单方便再切回');
  assert.equal(D.ignoreMatcher(f2.a.settings()), null, '显式 all 模式下不忽略任何会话');
  f2.queried.length = 0;
  const restored = await f2.a.collectQuery('messages', range);
  assert.equal(restored.messages['g-noise-1']?.length > 0, true, '切回 all 后原忽略群恢复采集');
});

test('白名单模式：精准按 ID + 名称关键词 + 手动录入 ID 采集，简报送模消息量压降 >80%', async t => {
  const fleet = buildSyntheticFleet(55); // 共 60 个会话（5 工作 + 55 噪音）
  const range = { start: NOW - 6 * 3600000, end: NOW };

  // 基线：all 模式通过 refresh 全量采集 60 个会话并构造简报原文
  const base = makeAssistant(t, { convs: fleet.convs, historyOf: fleet.historyOf, settings: {} });
  await base.a.refresh();
  const snapAll = base.a.snapshot();
  const fullInput = B.briefInputFile(snapAll, { day: D.dayKey(NOW), now: NOW, settings: base.a.settings() });
  const fullPrompt = B.briefPrompt(snapAll, { day: D.dayKey(NOW), now: NOW, settings: base.a.settings(), mode: 'interface' });
  assert.equal(Object.keys(snapAll.messages).length, 60);

  // 白名单模式：仅监控 2 个指定 ID + 关键词「周会」「架构」+ 1 个不在最近目录的手动录入 ID
  const white = makeAssistant(t, {
    convs: fleet.convs,
    historyOf: fleet.historyOf,
    settings: {
      filterMode: 'whitelist',
      allowConversations: [
        { id: 'lead_a', name: '直属主管', group: false },
        { id: 'g-core-2', name: '版本发布对齐群', group: true },
        { id: 'g-manual-999', name: '手动录入重点群', group: true },
      ],
      allowKeywords: ['架构', '周会'],
    },
  });
  const snapWhite = await white.a.collectQuery('messages', range);
  const expectedIds = ['g-core-1', 'g-core-2', 'g-manual-999', 'g-proj-3', 'lead_a'];
  assert.deepEqual([...white.queried].sort(), expectedIds, '仅采集白名单命中的 5 个会话（含手动录入 ID），其余 56 个会话 0 次查询');
  assert.deepEqual(Object.keys(snapWhite.messages).sort(), expectedIds);
  assert.equal(snapWhite.scope.filterMode, 'whitelist');
  assert.equal(snapWhite.scope.ignored, 56);

  // 简报原文和送模 Prompt 字符量对比（验证压降 60%–80%+）
  const whiteInput = B.briefInputFile(snapWhite, { day: D.dayKey(NOW), now: NOW, settings: white.a.settings() });
  const whitePrompt = B.briefPrompt(snapWhite, { day: D.dayKey(NOW), now: NOW, settings: white.a.settings(), mode: 'interface' });
  const reductionRatio = 1 - whiteInput.length / fullInput.length;
  assert.ok(reductionRatio >= 0.8, `白名单简报输入应压降 >=80%（实际 ${(reductionRatio * 100).toFixed(1)}%，${fullInput.length} → ${whiteInput.length} 字符）`);
  assert.ok(whitePrompt.length < fullPrompt.length * 0.4, `送模 Prompt 应大幅压缩（${fullPrompt.length} → ${whitePrompt.length} 字符）`);
  assert.doesNotMatch(whiteInput, /闲聊兴趣群|系统通知告警群|团建福利讨论群/, '无关群消息彻底不进入简报');
  assert.match(whiteInput, /核心架构攻关群/);
  assert.match(whiteInput, /手动录入重点群/);

  // 防御性校验：即使把未过滤的全量快照直接喂给 briefPrompt / briefInputFile，白名单设置也必须在进模型前拦截
  const defensiveInput = B.briefInputFile(snapAll, { day: D.dayKey(NOW), now: NOW, settings: white.a.settings() });
  assert.doesNotMatch(defensiveInput, /闲聊兴趣群|系统通知告警群|团建福利讨论群/, 'briefInputFile 必须在送模前过滤无关会话');

  // 白名单空名单校验：拒绝保存空白名单防止误漏全部消息
  assert.throws(
    () => white.a.setSettings({ filterMode: 'whitelist', allowConversations: [], allowKeywords: [] }),
    /白名单模式下请至少/,
  );
  assert.throws(
    () => white.a.setSettings({ filterMode: 'invalid-mode' }),
    /全部会话、白名单或黑名单/,
  );
});

test('设置页渲染脚本包含三态筛选模式、手动添加 ID 与轮询间隔下限控件', () => {
  const pageSrc = fs.readFileSync(path.join(__dirname, '../renderer/company-assistant-page.js'), 'utf8');
  for (const token of [
    'name="ca-filter-mode"',
    'value="all"',
    'value="blacklist"',
    'value="whitelist"',
    'data-f="filter-manual-id"',
    'data-x="filter-add-id"',
    'data-f="allowKeywords"',
    'data-f="ignoreKeywords"',
    'data-f="pollIntervalMinSec"',
    'data-f="phone-pollIntervalSec"',
  ]) {
    assert.ok(pageSrc.includes(token), `company-assistant-page.js 必须包含控件标记：${token}`);
  }
});

test('黑名单模式与长期档案 archive 兼容：白名单不受旧黑名单污染，私聊大小写等价', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-arch-filter-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let curSettings = {
    filterMode: 'whitelist',
    allowConversations: [{ id: 'U00123456', name: '核心联系人', group: false }, { id: 'g-ok', name: '项目群', group: true }],
    allowKeywords: [],
    ignoreConversations: [{ id: 'g-ok', name: '项目群', group: true }], // 切到白名单后，旧黑名单不应反向屏蔽白名单项
    ignoreKeywords: ['项目'],
  };
  const archive = new WelinkArchive({
    dir: root,
    settings: () => curSettings,
    auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'owner' } }) },
    now: () => NOW,
    changed() {},
  }, { run: async () => reply('{}') });

  const isIgnored = archive.ignored();
  assert.equal(isIgnored('g-ok', { name: '项目群', group: true }), false, '白名单项不被旧黑名单反向屏蔽');
  assert.equal(isIgnored('u00123456', { name: '核心联系人', group: false }), false, '白名单私聊账号大小写等价放行');
  assert.equal(isIgnored('g-other', { name: '闲聊群', group: true }), true, '非白名单群被过滤');

  curSettings = { filterMode: 'blacklist', ignoreConversations: [{ id: 'U00999999', name: '忽略人', group: false }], ignoreKeywords: ['闲聊'] };
  const isIgnoredBlack = archive.ignored();
  assert.equal(isIgnoredBlack('u00999999', { name: '忽略人', group: false }), true);
  assert.equal(isIgnoredBlack('g-x', { name: '午休闲聊', group: true }), true);
  assert.equal(isIgnoredBlack('g-ok', { name: '项目群', group: true }), false);
});

test('温和轮询间隔下限与 429 自动退避（WelinkGate / PhoneChannel / CompanyAssistant）', async t => {
  // 1) WelinkGate 最小请求间隔下限可配置（3s–30s）
  let gateClock = NOW;
  const gate = new WelinkGate({ now: () => gateClock, sleep: async ms => { gateClock += ms; }, minIntervalMs: 10000 });
  t.after(() => gate.flush());
  const timestamps = [];
  await gate.run(['im', 'query-recent-conversation'], async () => { timestamps.push(gateClock); return reply({ code: '0' }); });
  await gate.run(['im', 'query-recent-conversation'], async () => { timestamps.push(gateClock); return reply({ code: '0' }); });
  assert.ok(timestamps[1] - timestamps[0] >= 10000, `两次请求间隔应 >=10s（实际 ${timestamps[1] - timestamps[0]}ms）`);

  // 2) PhoneChannel 群轮询间隔下限（#3541）+ 429 自动逐级退避
  assert.equal(normalizePollIntervalSec(0), 0);
  assert.equal(normalizePollIntervalSec(2), 6);
  assert.equal(normalizePollIntervalSec(600), 300);
  assert.equal(normalizePollIntervalSec(30), 30);

  let phoneClock = NOW;
  let force429 = false;
  const files = {};
  const pollHits = [];
  const fakeA = {
    now: () => phoneClock,
    snapshot: () => ({ login: { ok: true, uid: 'me01' } }),
    settings: () => ({ phone: { enabled: true, groupId: 'g-phone', since: 0, pollIntervalSec: 30 } }),
    read: (n, fb) => files[n] ?? fb,
    write: (n, v) => { files[n] = v; },
    changed() {},
    ask: () => ({ id: '1' }),
    welink: async args => {
      if (args[1] === 'query-history-message') {
        pollHits.push(phoneClock);
        if (force429) throw Object.assign(new Error('WeLink 限流'), { code: WELINK_RATE_LIMITED });
        return reply({ chatInfo: [] });
      }
      return reply({});
    },
  };
  const phone = new PhoneChannel(fakeA, { noTimer: true });
  // 以 6 秒步长推进 120 秒：配置 30 秒下限时最多发出 4–5 次查询（而非默认的 20 次）
  for (let elapsed = 0; elapsed < 120000; elapsed += POLL_MS) {
    phoneClock += POLL_MS;
    await phone.poll();
  }
  assert.ok(pollHits.length <= 5, `设 30s 下限时 2 分钟内最多查 5 次（实际 ${pollHits.length} 次）`);
  for (let i = 1; i < pollHits.length; i += 1) {
    assert.ok(pollHits[i] - pollHits[i - 1] >= 29500, '相邻两次手机群轮询间隔不得小于设定的 30 秒下限');
  }

  // 触发连续 429：校验退避按 60s → 120s → 240s 逐级拉长，成功后归零
  force429 = true;
  phoneClock += 35000;
  await phone.poll();
  assert.equal(phone.rateLimitStreak, 1);
  assert.equal(phone.backoffUntil, phoneClock + PHONE_RATE_BACKOFF_MS[0]);

  phoneClock = phone.backoffUntil + 1000;
  await phone.poll();
  assert.equal(phone.rateLimitStreak, 2);
  assert.equal(phone.backoffUntil, phoneClock + PHONE_RATE_BACKOFF_MS[1]);

  force429 = false;
  phoneClock = phone.backoffUntil + 1000;
  await phone.poll();
  assert.equal(phone.rateLimitStreak, 0, '限流恢复成功后退避计数归零');

  // 3) CompanyAssistant 429 后台自动退避 & pollIntervalMinSec 设置生效
  const fRate = makeAssistant(t, { rateLimitConvs: true });
  const saved = fRate.a.setSettings({ pollIntervalMinSec: 8, phone: { pollIntervalSec: 45 } });
  assert.equal(saved.pollIntervalMinSec, 8);
  assert.equal(saved.phone.pollIntervalSec, 45);
  assert.equal(fRate.a.welinkGate.minIntervalMs, 8000);
  await fRate.a.refresh();
  assert.equal(fRate.a.refreshRateLimitStreak, 1);
  assert.ok(fRate.a.refreshBackoffUntil > fRate.clock(), '收集遇 429 后应进入后台退避期');
});

test('P1-5 回归：私聊 ID 大小写归一，历史目录白名单群进入后台刷新且不产生重复条目', async t => {
  // 1) data.ignoreMatcher 私聊大小写归一、群聊精确匹配
  const blackMatch = D.ignoreMatcher({
    filterMode: 'blacklist',
    ignoreConversations: [
      { id: 'U00123456', name: '张三', group: false },
      { id: 'G-EXACT-1', name: '精确群', group: true },
    ],
  });
  assert.equal(blackMatch({ id: 'u00123456', name: '张三', group: false }), true, '黑名单私聊 ID 必须大小写等价命中');
  assert.equal(blackMatch({ id: 'g-exact-1', name: '小写群', group: true }), false, '群聊 ID 保持精确匹配');
  assert.equal(blackMatch({ id: 'G-EXACT-1', name: '精确群', group: true }), true);

  const whiteMatch = D.ignoreMatcher({
    filterMode: 'whitelist',
    allowConversations: [{ id: 'U00123456', name: '核心同事', group: false }],
  });
  assert.equal(whiteMatch({ id: 'u00123456', name: '核心同事', group: false }), false, '白名单私聊 ID 必须大小写等价放行');
  assert.equal(whiteMatch({ id: 'u00999999', name: '其他同事', group: false }), true);

  // 2) 历史 90 天目录（conversation-catalog.json）里的白名单群与私聊，在后台 refresh() 中也必须进入 recentIds 被采集，且大小写私聊不重复拉取
  const fleet = {
    convs: [
      p2p('u00777888', '大小写同事'),
      grp('g-other-recent', '普通最近群'),
    ],
    historyOf: id => {
      if (id === 'g-empty-manual') {
        return '{"respData":{"chatInfo":[],"msgTotalCount":0},"resultCode":"0","resultContext":"Operate Success"}';
      }
      const msg = `{"at":false,"atAccountList":[],"content":"历史白名单群最新消息_${id}","contentType":"TEXT_MSG","msgId":7200000000000000001,"sender":"s1","serverSendTime":${NOW - 10 * 60000}}`;
      return `{"respData":{"chatInfo":[${msg}],"msgTotalCount":1},"resultCode":"0","resultContext":"Operate Success"}`;
    },
  };
  const f = makeAssistant(t, {
    convs: fleet.convs,
    historyOf: fleet.historyOf,
    settings: {
      filterMode: 'whitelist',
      allowConversations: [
        { id: 'g-hist-vip', name: '历史白名单群', group: true },
        { id: 'U00777888', name: '大小写同事', group: false },
        { id: 'g-empty-manual', name: '空消息手录群', group: true },
      ],
    },
  });
  // 预置 90 天历史目录：g-hist-vip 不在当前 query-recent-conversation，但在 remembered 目录里
  f.a.write('conversation-catalog.json', {
    identity: 'owner',
    conversations: [
      { id: 'g-hist-vip', name: '历史白名单群', group: true, seenAt: NOW - 10 * 86400000 },
    ],
  });

  await f.a.refresh();
  assert.ok(f.queried.includes('g-hist-vip'), '历史目录中的白名单群必须进入 recentIds 并被后台 refresh 采集');
  assert.equal(f.queried.filter(id => id.toLowerCase() === 'u00777888').length, 1, '大小写差异的私聊白名单不得重复构造两条会话采集');
  assert.equal(f.queried.includes('g-other-recent'), false, '非白名单最近群不得被采集');
  const snap = f.a.snapshot();
  assert.ok(snap.messages['g-hist-vip']?.length > 0, '历史白名单群消息必须出现在快照中');
  const savedCatalog = f.a.read('conversation-catalog.json', {});
  assert.equal(savedCatalog.conversations.some(c => c.id === 'g-empty-manual'), false, '零消息的手动录入 ID 不应污染长期历史目录');
});

test('P1-6 回归：annual-badges-scope 同步 filterMode，切回全量不幽灵拦截，白名单关键词+空 alias 不误杀', t => {
  const f = makeAssistant(t, {
    settings: {
      archive: true,
      filterMode: 'all',
      ignoreConversations: [{ id: 'u_peer', name: '协作同事', group: false }],
      ignoreKeywords: ['核心'],
      allowConversations: [],
      allowKeywords: [],
    },
  });

  // 1) filterMode='all' 且保留历史 ignoreConversations/ignoreKeywords：绝不能倒挂成黑名单幽灵拦截
  const scAll = AnnualScope.snapshot(f.a, 'owner');
  assert.ok(scAll, 'all 模式下年度徽章 scope 必须正常生成');
  assert.equal(scAll.settings.filterMode, 'all');
  assert.deepEqual(scAll.settings.ignoreConversations, []);
  assert.deepEqual(scAll.settings.ignoreKeywords, []);
  const exAll = AnnualBadges.exclusion(scAll.settings);
  assert.equal(exAll({ id: 'u_peer', name: '核心协作同事', alias: '', group: false }), '', '切回 all 模式后旧黑名单绝不能幽灵拦截');

  // 2) filterMode='whitelist' + allowKeywords + 空 alias='' + 残留历史 ignoreConversations：正确放行并过滤非白名单
  f.a.setSettings({
    filterMode: 'whitelist',
    allowKeywords: ['核心'],
    allowConversations: [{ id: 'U_VIP', name: '重点同事', group: false }],
  });
  const scWhite = AnnualScope.snapshot(f.a, 'owner');
  assert.ok(scWhite);
  assert.equal(scWhite.settings.filterMode, 'whitelist');
  assert.deepEqual(scWhite.settings.allowKeywords, ['核心']);
  assert.deepEqual(scWhite.settings.ignoreConversations, []);
  const exWhite = AnnualBadges.exclusion(scWhite.settings);
  assert.equal(exWhite({ id: 'u_peer', name: '核心成员', alias: '', group: false }), '', '白名单关键词命中且 alias 为空时必须放行，且不受历史黑名单干扰');
  assert.equal(exWhite({ id: 'u_alias', name: '普通名字', alias: '核心接口人', group: false }), '', 'alias 命中白名单关键词也应放行');
  assert.equal(exWhite({ id: 'u_vip', name: '李四', alias: '', group: false }), '', '白名单私聊 ID 大小写等价放行');
  assert.equal(exWhite({ id: 'u_noise', name: '闲聊同事', alias: '', group: false }), 'ignored', '未命中白名单的私聊应被过滤');
  assert.equal(exWhite({ id: 'u_bot', name: '核心系统通知', alias: '', group: false }), 'name', '服务号/机器人仍保持 name 排除');

  // 3) 损坏 settings.json（非法 filterMode）仍 fail-closed 返回 null
  f.a.write('settings.json', { archive: true, filterMode: 'bogus_mode', allowKeywords: ['核心'] });
  assert.equal(AnnualScope.snapshot(f.a, 'owner'), null, '非法 filterMode 必须 fail-closed 拒绝放开读取范围');
});
