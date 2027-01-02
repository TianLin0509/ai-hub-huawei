'use strict';
// 年度徽章二期全面升级自动化单测（2027-01-02）：
// 覆盖 RB-6 容错 JSON 解析、RB-1 SQLite FTS5 全文索引与优雅降级、活跃群聊接入、
// 王牌 #1 群聊+私聊融合述职证据包与 Markdown 导出、王牌 #2 多轮全年记忆搜索与原文下钻、
// UI-1 默认模型记忆胶囊、UI-2/UI-3 局部增量刷新与翻牌、UI-4 行内编辑与单卡独立重生成、
// RB-2 逐卡断点续跑、RB-3 限流退避不连坐整批、RB-4 坏缓存备份与 .bak 恢复、以及 #3547 / #3576。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const JsonParse = require('../core/company-assistant/annual-json-parse');
const { AnnualBadgeIndex } = require('../core/company-assistant/annual-badges-index');
const Report = require('../core/company-assistant/annual-badges-report');
const Model = require('../core/company-assistant/annual-badges-model');
const { BadgeStudio } = require('../core/company-assistant/annual-badges-studio');
const { WelinkArchive } = require('../core/company-assistant/archive');
const { registerBadgeStudioIpc, saveMarkdown } = require('../main/ipc/annual-badges-studio');
const { createAgent } = require('../core/company-assistant/annual-badges-agent');

const OWNER = 'u1001001';
const NOW = Date.UTC(2027, 0, 2, 12, 0, 0) - 8 * 3600000; // 2027-01-02 回顾 2026 全年
const CHOICE = { mode: 'company', source: 'company', model: 'offline-fast' };

async function waitUntil(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await delay(5);
  }
  assert.fail('等待异步任务超时');
}

function makeEnv(t, { sqlite, retryDelayMs = 0, chat } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-phase2-'));
  const settings = { ignoreKeywords: [], ignoreConversations: [{ id: 'ignored_g', name: '屏蔽群' }], collectGroups: true };
  const auth = { state: 'online', login: { ok: true, uid: OWNER } };
  const clock = { now: NOW };
  const service = {
    dir,
    now: () => clock.now,
    settings: () => settings,
    auth: { status: () => auth, check: async () => auth },
  };
  const archive = service.archive = new WelinkArchive(service);
  archive.syncOne = async () => ({ ok: true });
  const idx = archive.loadIndex(OWNER);
  idx.names[OWNER] = '我本人';
  idx.names.peer_lc = '林川';
  idx.names.peer_za = '周安';
  archive.saveIndex(OWNER, idx);

  const addMsgs = (convId, convName, rows, { group = false, fromImport = false } = {}) => {
    const normalized = rows.map((r, i) => ({
      id: r.id || `${convId}_${fromImport ? 'imp' : 'arch'}_${i}`,
      at: r.at,
      a: r.a,
      m: r.a === OWNER ? 1 : 0,
      n: r.n || '',
      ct: r.ct || 'TEXT_MSG',
      t: r.t,
    }));
    if (fromImport) {
      const impStore = archive.imports();
      const imp = impStore.loadIndex(OWNER);
      impStore.append(OWNER, convId, normalized);
      imp.convs[convId] = {
        name: convName,
        names: [convName],
        group,
        rows: (imp.convs[convId]?.rows || 0) + normalized.length,
        from: Math.min(imp.convs[convId]?.from || Infinity, normalized[0].at),
        to: Math.max(imp.convs[convId]?.to || 0, normalized.at(-1).at),
      };
      impStore.saveIndex(OWNER, imp);
    } else {
      archive.append(OWNER, { id: convId, name: convName, group }, normalized);
      const cur = archive.loadIndex(OWNER);
      cur.convs[convId] = {
        name: convName,
        group,
        count: (cur.convs[convId]?.count || 0) + normalized.length,
        oldestAt: Math.min(cur.convs[convId]?.oldestAt || Infinity, normalized[0].at),
        newestAt: Math.max(cur.convs[convId]?.newestAt || 0, normalized.at(-1).at),
        backfill: 'done',
      };
      archive.saveIndex(OWNER, cur);
    }
  };

  const calls = [];
  const deps = {
    listModelChoices: () => ({ groups: [{ choices: [{ ...CHOICE, available: true }] }] }),
    personal: async opts => {
      calls.push(opts);
      opts.check?.();
      if (state.chat) return state.chat(opts);
      return { content: '{}' };
    },
    runtime: () => ({ runInterface: async () => ({ ok: true, text: '{}' }) }),
  };

  const state = { dir, service, archive, settings, auth, clock, calls, chat, addMsgs };
  const studio = state.studio = new BadgeStudio({
    service,
    dataDir: dir,
    now: () => clock.now,
    env: {},
    watchMs: 10,
    sqlite,
    retryDelayMs,
    resolveAgent: () => ({ label: '离线测试' }),
    createAgent: o => createAgent({ ...o, deps }),
  });

  let ipcHandler;
  registerBadgeStudioIpc({ handle: (_, fn) => { ipcHandler = fn; } }, service, {
    studio,
    fromMainWindowFrame: e => e?.main !== false,
    sendToRenderer: () => {},
  });
  const who = studio.state().who;
  state.who = who;
  state.ipc = (action, extra = {}, event = { main: true }) => ipcHandler(event, { action, who, choice: CHOICE, ...extra });
  state.idle = () => waitUntil(() => !studio.running && !studio.jobs.some(j => ['queued', 'running'].includes(j.state)));

  t.after(() => {
    studio.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return state;
}

// =========================================================================
// 1. RB-6 统一容错 JSON 解析器
// =========================================================================
test('RB-6：统一容错 JSON 解析器支持 <think>、代码围栏、尾随逗号、字符串裸换行与截断自动闭合', () => {
  const withThinkAndComma = `<think>先分析一下这段聊天
包含 "引号" 和 {大括号}</think>
以下是整理好的 JSON：
\`\`\`json
{
  "answer": "第一行结论
第二行补充细节",
  "points": [
    {"text": "排查并发锁超时", "refs": ["1:s1",],},
  ],
}
\`\`\``;
  const parsed = JsonParse.parseJsonLoose(withThinkAndComma);
  assert.ok(parsed);
  assert.equal(parsed.answer, '第一行结论\n第二行补充细节');
  assert.deepEqual(parsed.points, [{ text: '排查并发锁超时', refs: ['1:s1'] }]);

  // 截断 JSON 自动闭合修复
  const truncated = '{"summary":"全年完成核心架构迁移","items":[{"category":"breakthrough","title":"解决高并发抖动","action":"我重构了连接池","evidence":"P99下降40%","refs":["1:s1"]},{"category":"enablement","title":"跨组联调未写完';
  const repaired = JsonParse.parseJsonLoose(truncated);
  assert.ok(repaired);
  assert.equal(repaired.summary, '全年完成核心架构迁移');
  assert.equal(repaired.items[0].title, '解决高并发抖动');

  // 极端截断抽取字段
  assert.equal(JsonParse.extractJsonField('{"answer":"核心结论\\n第二段内容', 'answer'), '核心结论\n第二段内容');
});

// =========================================================================
// 2. RB-1 SQLite FTS5 全文索引 + 群聊接入 + 缓存复用 + 优雅降级
// =========================================================================
test('RB-1：SQLite FTS5 增量索引毫秒级召回私聊与活跃群聊、支持筛选/缓存复用，缺 sqlite 时优雅降级', async t => {
  const env = makeEnv(t);
  const tMar = Date.UTC(2026, 2, 15, 2, 0);
  const tJul = Date.UTC(2026, 6, 10, 6, 0);

  // 私聊
  env.addMsgs('peer_lc', '林川', [
    { at: tMar, a: 'peer_lc', t: '网关灰度放量时出现偶发超时，单号 90881' },
    { at: tMar + 60000, a: OWNER, t: '我来排查网关灰度超时，先看下监控和连接池配置，密码是 Abc12345 别漏' },
    { at: tMar + 120000, a: 'peer_lc', t: '太快了，连接池调完立刻恢复正常' },
  ]);

  // 活跃项目群（本人发言 >= 5 条，默认自动纳入！）
  const grpRows = [];
  for (let i = 0; i < 6; i++) {
    grpRows.push({
      at: tJul + i * 60000,
      a: i < 5 ? OWNER : 'peer_za',
      n: i < 5 ? '我本人' : '周安',
      t: i === 2 ? '我完成了调度引擎内存泄漏定位并提交了热修补丁 https://docs.example.test/patch-77' : `调度引擎专项推进第 ${i + 1} 步方案对齐`,
    });
  }
  env.addMsgs('8800112233', '核心调度攻关群', grpRows, { group: true });

  // 屏蔽群（在 ignoreConversations 中，绝不召回）
  env.addMsgs('ignored_g', '屏蔽群', [
    { at: tJul, a: OWNER, t: '屏蔽群里的网关灰度秘密信息' },
  ], { group: true });

  const idx = env.studio.badgeIndex;
  assert.equal(idx.isSupported(), true);

  const s1 = idx.sync({ archive: env.archive, owner: OWNER, settings: env.settings, year: 2026 });
  assert.equal(s1.ok, true);
  assert.equal(s1.syncedConvs, 2); // 林川 + 核心调度攻关群（屏蔽群被跳过）

  // 第二次无变更增量同步应 0 重扫
  const s2 = idx.sync({ archive: env.archive, owner: OWNER, settings: env.settings, year: 2026 });
  assert.equal(s2.syncedConvs, 0);

  // 全部范围（私聊+活跃群）召回群聊中的「内存泄漏」
  const hitAll = idx.searchQa({ owner: OWNER, year: 2026, settings: env.settings, question: '内存泄漏热修补丁' });
  assert.equal(hitAll.hitSegs, 1);
  assert.equal(hitAll.hitGroups, 1);
  assert.match(hitAll.text, /核心调度攻关群/);
  assert.match(hitAll.text, /https:\/\/docs\.example\.test\/patch-77/);
  assert.doesNotMatch(hitAll.text, /Abc12345|屏蔽群/);

  // 仅私聊范围不返回群聊
  const hitPriv = idx.searchQa({ owner: OWNER, year: 2026, settings: env.settings, question: '内存泄漏热修补丁', scope: 'private' });
  assert.equal(hitPriv.hitSegs, 0);

  // 仅群聊范围 + 月份过滤
  const hitGrp = idx.searchQa({ owner: OWNER, year: 2026, settings: env.settings, question: '调度引擎', scope: 'group', month: 7 });
  assert.equal(hitGrp.hitSegs, 1);
  const hitWrongMonth = idx.searchQa({ owner: OWNER, year: 2026, settings: env.settings, question: '调度引擎', scope: 'group', month: 3 });
  assert.equal(hitWrongMonth.hitSegs, 0);

  // 凭据在索引与召回文本中均已打码
  const hitSecret = idx.searchQa({ owner: OWNER, year: 2026, settings: env.settings, question: '连接池配置' });
  assert.equal(hitSecret.hitSegs, 1);
  assert.doesNotMatch(hitSecret.text, /Abc12345/);
  assert.match(hitSecret.text, /\[已打码\]/);

  // previewQa 与 runQa 缓存复用验证：spy searchQa 仅调 1 次
  let searchCount = 0;
  const origSearch = idx.searchQa.bind(idx);
  idx.searchQa = (...a) => { searchCount++; return origSearch(...a); };
  env.chat = async () => ({ content: JSON.stringify({ answer: '7月你在核心调度攻关群完成了内存泄漏热修。', points: [{ text: '提交热修补丁', refs: ['2:s1'] }] }) });
  const prev = await env.ipc('qa-preview', { question: '内存泄漏热修' });
  assert.equal(prev.hitSegs, 1);
  assert.equal(prev.hitGroups, 1);
  const asked = await env.ipc('qa-ask', { question: '内存泄漏热修' });
  assert.equal(asked.ok, true);
  await env.idle();
  assert.equal(searchCount, 1, 'previewQa 与 runQa 复用同一次检索缓存');
  idx.searchQa = origSearch;

  // 优雅降级验证：当环境不支持 node:sqlite 时不崩溃且正常检索私聊
  const fallbackEnv = makeEnv(t, { sqlite: null });
  fallbackEnv.addMsgs('peer_lc', '林川', [
    { at: tMar, a: OWNER, t: '我排查了蓝牙固件升级异常并整理了修复清单' },
  ]);
  assert.equal(fallbackEnv.studio.badgeIndex.isSupported(), false);
  const fbPrev = await fallbackEnv.ipc('qa-preview', { question: '蓝牙固件升级' });
  assert.equal(fbPrev.ok, true);
  assert.equal(fbPrev.hitSegs, 1);
});

// =========================================================================
// 3. 王牌 #1 · 群聊+私聊融合述职证据包 + Markdown 导出 + 依据原文下钻
// =========================================================================
test('王牌#1：群聊+私聊融合述职证据包支持选群、STAR 结构、安全导出 .md 与依据原文下钻', async t => {
  const env = makeEnv(t);
  const tApr = Date.UTC(2026, 3, 12, 3, 0);
  const tSep = Date.UTC(2026, 8, 20, 5, 0);

  env.addMsgs('peer_lc', '林川', [
    { at: tApr - 120000, a: 'peer_lc', t: '开场寒暄：今天上线前再对一遍单号 88120' },
    { at: tApr, a: OWNER, t: '我定位了订单对账延迟根因并完成重构优化，耗时从 800ms 降到 90ms' },
    { at: tApr + 60000, a: 'peer_lc', t: '复测通过，林川这边确认数据全部准确' },
  ]);
  env.addMsgs('9900112233', '双十一稳定性保障群', Array.from({ length: 6 }, (_, i) => ({
    at: tSep + i * 60000,
    a: i < 5 ? OWNER : 'peer_za',
    n: i < 5 ? '我本人' : '周安',
    t: i === 2
      ? '我牵头组织了跨组压测演练与降级预案，确保核心链路零故障，方案见 https://docs.example.test/drill'
      : `保障群同步第 ${i + 1} 项压测指标核对与上线准备`,
  })), { group: true });

  // 1. 拉取活跃群聊清单
  const gRes = await env.ipc('merits-groups');
  assert.equal(gRes.ok, true);
  assert.equal(gRes.groups.length, 1);
  assert.equal(gRes.groups[0].id, '9900112233');
  assert.equal(gRes.groups[0].defaultSelected, true);

  // 2. 启动融合述职整理（私聊 + 选定群）
  env.chat = async opts => {
    const promptText = opts.messages[1].content;
    assert.match(promptText, /林川/);
    assert.match(promptText, /双十一稳定性保障群/);
    return {
      content: JSON.stringify({
        summary: '全年主导订单对账性能优化与双十一跨组稳定性保障，与林川、周安高效协同落地。',
        items: [
          {
            category: 'breakthrough',
            title: '攻克订单对账延迟瓶颈',
            context: '4月线上对账接口延迟偏高（单号 88120）',
            action: '我独立定位根因并重构核心处理链路，协同林川完成回归验证',
            evidence: '耗时从 800ms 降至 90ms，数据准确率 100%',
            verifyNote: '可补充 4 月监控截图',
            refs: ['1:s1'],
          },
          {
            category: 'enablement',
            title: '牵头双十一跨组稳定性压测保障',
            context: '9月在双十一稳定性保障群筹备大促全链路保障',
            action: '我牵头制定降级预案并拉通周安等完成多轮压测演练',
            evidence: '核心链路零故障，沉淀预案文档 https://docs.example.test/drill',
            verifyNote: '可补充大促峰值 QPS',
            refs: ['2:s1'],
          },
        ],
      }),
    };
  };

  const started = await env.ipc('merits-start', { groups: ['9900112233'] });
  assert.equal(started.ok, true);
  await env.idle();
  const merits = env.studio.state().merits;
  assert.ok(merits);
  assert.equal(merits.groupCount, 1);
  assert.deepEqual(merits.groupNames, ['双十一稳定性保障群']);
  assert.equal(merits.items.length, 2);
  assert.ok(merits.refMap['2:s1']?.ck, '落盘仅存隔离哈希坐标，不泄露明文群号');
  assert.doesNotMatch(JSON.stringify(merits), /peer_lc|9900112233/);

  // 3. 依据点击下钻查看前后原始聊天上下文
  const ctx = await env.ipc('context-around', { kind: 'merits', id: merits.id, at: merits.at, ref: '2:s1', before: 4, after: 4 });
  assert.equal(ctx.ok, true);
  assert.equal(ctx.isGroup, true);
  assert.equal(ctx.convName, '双十一稳定性保障群');
  assert.ok(ctx.rows.length >= 4);
  assert.ok(ctx.rows[ctx.anchorIndex].isAnchor);
  assert.match(ctx.rows[ctx.anchorIndex].text, /跨组压测演练/);

  // 非主窗口或非法 ref / 换号均拒绝下钻
  assert.equal((await env.ipc('context-around', { kind: 'merits', id: merits.id, at: merits.at, ref: '2:s1' }, { main: false })).ok, false);
  assert.equal((await env.ipc('context-around', { kind: 'merits', id: merits.id, at: merits.at, ref: '../etc/passwd' })).ok, false);

  // 4. 安全导出 Markdown (.md)
  const outMd = path.join(env.dir, 'report-2026.md');
  const MeritsUi = require('../renderer/annual-badges-merits');
  const mdText = MeritsUi.markdown(merits, 2026);
  assert.match(mdText, /# 2026 年度述职草稿/);
  assert.match(mdText, /双十一稳定性保障群/);
  const saveRes = await saveMarkdown({ main: true }, { name: '2026述职', markdown: mdText }, async () => ({ filePath: outMd }), () => true);
  assert.equal(saveRes.ok, true);
  assert.equal(fs.readFileSync(outMd, 'utf8'), mdText);
  // 校验过期时拒绝保存
  const staleRes = await saveMarkdown({ main: true }, { name: 'x', markdown: mdText }, () => assert.fail('不应弹框'), () => false);
  assert.equal(staleRes.ok, false);
});

// =========================================================================
// 4. 王牌 #2 · 无话题限制多轮全年记忆搜索 + 原文下钻 + 群聊单卡 AI 分析
// =========================================================================
test('王牌#2：多轮追问携带前序上下文、依据下钻原文，且放开单群 AI 总结分析', async t => {
  const env = makeEnv(t);
  const tMay = Date.UTC(2026, 4, 8, 4, 0);
  env.addMsgs('peer_lc', '林川', [
    { at: tMay, a: 'peer_lc', t: '这次内存告警排查辛苦了，最后定位到缓存淘汰策略有问题' },
    { at: tMay + 60000, a: OWNER, t: '我把 LRU 上限改成了动态水位，内存降了 35%，顺便写了监控告警脚本' },
  ]);
  env.addMsgs('7788990011', '架构演进项目群', Array.from({ length: 6 }, (_, i) => ({
    at: tMay + 3600000 + i * 60000,
    a: i % 2 === 0 ? OWNER : 'peer_za',
    n: i % 2 === 0 ? '我本人' : '周安',
    t: `我们在架构演进项目群讨论第 ${i + 1} 轮微服务拆分与灰度验收`,
  })), { group: true });

  // 第一轮提问
  env.chat = async () => ({
    content: JSON.stringify({
      answer: '5月你帮林川排查了内存告警。\n最终通过动态水位将内存降低 35%。',
      points: [{ text: '改 LRU 动态水位并写告警脚本', refs: ['1:s1'] }],
    }),
  });
  const r1 = await env.ipc('qa-ask', { question: '今年和林川排查内存告警怎么解决的？' });
  assert.equal(r1.ok, true);
  await env.idle();
  const q1 = env.studio.state().qa[0];
  assert.ok(q1.threadId);
  assert.match(q1.answer, /\n/); // 保留换行

  // 第二轮同 threadId 连续追问（代词追问「那他后面还有反馈吗」）
  let secondMessages = null;
  env.chat = async opts => {
    secondMessages = opts.messages;
    return {
      content: JSON.stringify({
        answer: '结合上一轮的内存排查，你还补充了监控告警脚本防止复发。',
        points: [{ text: '补充了监控告警脚本', refs: ['1:s1'] }],
      }),
    };
  };
  const r2 = await env.ipc('qa-ask', { question: '那后面还补充了什么防复发措施？', threadId: q1.threadId });
  assert.equal(r2.ok, true);
  await env.idle();
  assert.ok(secondMessages.length >= 4, '多轮追问应携带前序 user/assistant 对话上下文');
  assert.match(secondMessages[1].content, /内存告警/);
  assert.match(secondMessages[2].content, /35%/);

  // 点击问答依据下钻原始上下文
  const qCtx = await env.ipc('context-around', { kind: 'qa', id: q1.id, at: q1.at, ref: '1:s1' });
  assert.equal(qCtx.ok, true);
  assert.equal(qCtx.convName, '林川');
  assert.equal(qCtx.rows.length, 2);

  // 放开单群 AI 分析（显式传 choice 时对群聊生成 AI 洞察）
  env.chat = async () => ({
    content: JSON.stringify({
      tag: '架构主力',
      relation: '你在架构演进项目群持续推动微服务拆分与灰度验收',
      pattern: '你主导方案节奏，周安协同评审落地',
      work: ['s1'], life: [], mixed: [],
      topics: [{ t: '微服务拆分', seg: ['s1'] }],
      callMe: [], callThem: [],
      moment: { seg: 's1', retell: '连续六轮高效对齐架构演进方案' },
    }),
  });
  const gJob = await env.ipc('start', { kind: 'person', group: true, account: '7788990011', name: '架构演进项目群', model: true, aiGroup: true });
  assert.equal(gJob.ok, true);
  await env.idle();
  const groupRes = env.studio.state().people.find(p => p.group && p.account === '7788990011');
  assert.ok(groupRes);
  assert.equal(groupRes.result.people[0].tag, '架构主力');
  assert.match(groupRes.result.people[0].relation, /架构演进项目群/);
  assert.equal(groupRes.result.group.n, 6);
});

// =========================================================================
// 5. RB-2 逐卡原子落盘断点续跑 + RB-3 单卡限流退避不连坐整批 + UI-4 编辑与单卡重刷
// =========================================================================
test('RB-2/RB-3/UI-4：逐卡落盘断点续跑、单卡限流退避不连坐整批、行内编辑与单卡独立重生成', async t => {
  const env = makeEnv(t, { retryDelayMs: 0 });
  const baseAt = Date.UTC(2026, 5, 1, 4, 0);
  // 构造 4 位私聊伙伴
  for (let i = 0; i < 4; i++) {
    env.addMsgs('peer_' + i, '搭档' + i, Array.from({ length: 12 - i }, (_, k) => ({
      at: baseAt + k * 60000,
      a: k % 2 === 0 ? OWNER : 'peer_' + i,
      t: `和搭档${i}核对第 ${k + 1} 轮交付方案与回归测试数据`,
    })));
  }

  const cardFor = name => ({
    tag: name + '徽章',
    relation: `和${name}并肩攻坚的硬核搭档`,
    pattern: '你推进节奏，对方兜底验证',
    work: ['s1'], life: [], mixed: [],
    topics: [{ t: '交付核对', seg: ['s1'] }],
    callMe: [], callThem: [],
    moment: { seg: 's1', retell: '高密度协同核对全部测试项' },
  });
  const selfJson = {
    heading: '稳健推进者',
    portrait: '遇事沉着拆解并推动闭环',
    strengths: ['先定目标', '高效排查', '及时同步'].map(x => ({ t: x, basis: '多次主导核对', ref: ['1:s1'] })),
    blindspots: ['偶有硬扛', '少留余量'].map(x => ({ t: x, basis: '推进密集', ref: ['1:s1'] })),
    rhythm: '白天专注推进',
    modes: [],
    advice: '同步进展时顺带标出时间点',
  };

  // --- A. RB-2 逐卡落盘 + 断点续跑 ---
  let seenPeople = 0;
  let cancelJobId = '';
  env.chat = async opts => {
    const sys = opts.messages[0].content;
    if (/自画像/.test(sys)) return { content: JSON.stringify(selfJson) };
    const u = JSON.parse(opts.messages[1].content);
    seenPeople++;
    if (seenPeople <= 2) return { content: JSON.stringify(cardFor(u.伙伴)) };
    // 第 3 位模拟中途取消，验证前 2 位已原子落盘
    if (cancelJobId) env.studio.cancel(cancelJobId);
    opts.signal.throwIfAborted();
    return { content: JSON.stringify(cardFor(u.伙伴)) };
  };
  const j1 = await env.ipc('start', { kind: 'top', model: true, showDept: false });
  cancelJobId = j1.job.id;
  await env.idle();
  // 校验已有部分卡片原子落盘且标 partial=true
  const partialTop = env.studio.load(OWNER).top;
  assert.ok(partialTop, '前 2 张完成的卡片应已逐卡原子落盘');
  assert.equal(partialTop.partial, true);
  const doneBefore = partialTop.result.people.filter(p => p.relation && !p.local).length;
  assert.ok(doneBefore >= 1 && doneBefore < 4, `已完成卡片数应介于 1..3，实际 ${doneBefore}`);

  // 发起断点续跑：应跳过已完成的卡片，只补跑剩余卡片 + 自画像！
  const resumedCalls = [];
  env.chat = async opts => {
    const sys = opts.messages[0].content;
    if (/自画像/.test(sys)) { resumedCalls.push('self'); return { content: JSON.stringify(selfJson) }; }
    const u = JSON.parse(opts.messages[1].content);
    resumedCalls.push(u.伙伴);
    return { content: JSON.stringify(cardFor(u.伙伴)) };
  };
  const j2 = await env.ipc('start', { kind: 'top', model: true, resume: true, showDept: false });
  assert.equal(j2.ok, true);
  await env.idle();
  const fullTop = env.studio.state().top;
  assert.ok(!fullTop.partial);
  assert.equal(fullTop.result.people.filter(p => p.relation && !p.local).length, 4);
  assert.equal(resumedCalls.filter(x => x !== 'self').length, 4 - doneBefore, '续跑只调用未完成卡片，零重复消耗');

  // --- B. RB-3 单卡限流先退避重试 1 次；仍限流仅标该卡待重试，绝不连坐整批 ---
  const rateCounts = new Map();
  const rateErr = () => Object.assign(new Error('429 rate limit'), { status: 429 });
  const r2 = await Model.enrich(
    { people: [{ name: '甲', n: 10 }, { name: '乙', n: 9 }, { name: '丙', n: 8 }], work: { count: 1, action: 1, goal: 1, timed: 1 } },
    [0, 1, 2].map(() => ({ segs: [{ id: 's1', lines: ['0501 10:00 我｜推进方案'], n: 2 }], sampled: 2 })),
    {
      signal: new AbortController().signal,
      check() {},
      progress() {},
      retryDelayMs: 0,
      chat: async opts => {
        if (/自画像/.test(opts.messages[0].content)) return { content: JSON.stringify(selfJson) };
        const u = JSON.parse(opts.messages[1].content);
        const c = (rateCounts.get(u.伙伴) || 0) + 1;
        rateCounts.set(u.伙伴, c);
        if (u.伙伴 === '甲' && c === 1) throw rateErr(); // 甲首次限流，重试第 2 次成功
        if (u.伙伴 === '乙') throw rateErr(); // 乙连续两次限流，仅乙待重试
        return { content: JSON.stringify(cardFor(u.伙伴)) }; // 丙不受连坐正常完成
      },
    },
  );
  assert.equal(rateCounts.get('甲'), 2, '甲限流后应自动退避重试 1 次并成功');
  assert.equal(rateCounts.get('乙'), 2, '乙重试 1 次仍限流后标待重试');
  assert.equal(r2.people[0].tag, '甲徽章');
  assert.equal(r2.people[1].local, true);
  assert.equal(r2.people[1].retryable, true);
  assert.equal(r2.people[1].retryReason, 'rate');
  assert.equal(r2.people[2].tag, '丙徽章', '丙绝不因乙限流被连坐中止');
  assert.equal(r2.retryableCount, 1);

  // --- C. UI-4 行内编辑 + 单卡独立重生成（只调 1 次模型） ---
  const beforeAt = fullTop.at;
  const ed = await env.ipc('edit-item', {
    kind: 'top-person',
    index: 1,
    patch: { tag: '手改徽章', story: '手改关系点评文案', pattern: '手改相处模式', moment: '手改高光瞬间' },
  });
  assert.equal(ed.ok, true);
  assert.ok(ed.at > beforeAt);
  const editedTop = env.studio.state().top;
  assert.equal(editedTop.result.people[1].tag, '手改徽章');
  assert.equal(editedTop.result.people[1].story, '手改关系点评文案');

  // 单卡独立重生成第 1 张卡（仅发起 1 次模型调用，保留其他 3 张卡和自画像不变）
  let regenCalls = 0;
  env.chat = async () => {
    regenCalls++;
    return { content: JSON.stringify({ ...cardFor('搭档1'), tag: '单卡新徽章', relation: '单卡重刷出的最新评价' }) };
  };
  const rg = await env.ipc('regenerate-card', { index: 1 });
  assert.equal(rg.ok, true);
  await env.idle();
  assert.equal(regenCalls, 1, '单卡重生成只应调用 1 次模型');
  const afterRegen = env.studio.state().top;
  assert.equal(afterRegen.result.people[1].tag, '单卡新徽章');
  assert.equal(afterRegen.result.people[0].tag, '搭档0徽章'); // 其余卡不动
  assert.equal(afterRegen.result.self.heading, '稳健推进者'); // 自画像不动
});

// =========================================================================
// 6. RB-4 坏缓存先备份再恢复，永不静默清空
// =========================================================================
test('RB-4：缓存 JSON 损坏时先备份 .corrupt-<ts>.json 并自动从 .bak 恢复；无 .bak 也不静默覆盖', t => {
  const env = makeEnv(t);
  const s = env.studio.load(OWNER);
  s.top = { at: 1001, agent: '测试', accounts: ['peer_lc'], scope: 'abc', result: { year: 2026, people: [{ name: '林川', tag: '珍贵成果', n: 10 }] } };
  env.studio.save();
  // 第二次保存自动生成 .bak
  s.top.at = 1002;
  env.studio.save();

  const mainFile = env.studio.file(OWNER, 2026);
  const bakFile = env.studio.bakFile(OWNER, 2026);
  assert.ok(fs.existsSync(bakFile), '第二次保存应已生成 .bak 快照');

  // 破坏主文件
  fs.writeFileSync(mainFile, '{"broken": true, bad_json!!!', 'utf8');
  env.studio.store = null;
  const loaded = env.studio.load(OWNER);
  assert.equal(loaded.top?.result?.people?.[0]?.tag, '珍贵成果', '应自动从 .bak 恢复用户成果');
  const notice1 = env.studio.state().recoveryNotice;
  assert.equal(notice1.recovered, true);
  assert.match(notice1.backupFile, /\.corrupt-\d+\.json$/);
  const corruptPath1 = path.join(path.dirname(mainFile), notice1.backupFile);
  assert.equal(fs.readFileSync(corruptPath1, 'utf8'), '{"broken": true, bad_json!!!');

  // 无 .bak 时同样先备份且绝不静默覆盖
  fs.rmSync(bakFile, { force: true });
  fs.writeFileSync(mainFile, 'CORRUPT_NO_BAK', 'utf8');
  env.clock.now += 1000;
  env.studio.store = null;
  const loaded2 = env.studio.load(OWNER);
  assert.equal(loaded2.top, null);
  const notice2 = env.studio.state().recoveryNotice;
  assert.equal(notice2.recovered, false);
  const corruptPath2 = path.join(path.dirname(mainFile), notice2.backupFile);
  assert.equal(fs.readFileSync(corruptPath2, 'utf8'), 'CORRUPT_NO_BAK');
});

// =========================================================================
// 7. #3547 词云过滤系统占位符 & #3576 本机缓存统计与隔离清理
// =========================================================================
test('#3547：高频词与词云彻底过滤 [卡片消息]/[图片]/[文件]/[语音]/[表情]/[链接]/[视频]/[合并转发]', () => {
  const rep = Report.createReport({ keywords: true });
  const p = rep.person('peer_lc');
  const baseAt = Date.UTC(2026, 3, 1, 4, 0);
  const placeholders = [
    '[卡片消息]', '[图片]', '[文件]', '[语音]', '[表情]', '[链接]', '[视频]', '[合并转发]',
    '[卡片消息] 并发调度架构优化方案', '[合并转发] 并发调度架构优化复盘',
  ];
  const items = [];
  for (let i = 0; i < 12; i++) {
    for (const msg of placeholders) {
      const at = baseAt + items.length * 1000;
      p.take({ at, a: OWNER, ct: 'TEXT_MSG', t: msg }, true);
      items.push({ at, mine: true });
    }
  }
  p.done(items, { n: items.length, m: items.length, r: 0, d: 1, first: items[0].at, last: items.at(-1).at, openMe: 1, openThem: 0, late: 0, weekend: 0, lunch: 0 });
  const finished = rep.finish(['peer_lc']);
  const words = finished.keywords.map(k => k.w);
  for (const banned of ['卡片消息', '卡片', '图片', '文件', '语音', '表情', '链接', '视频', '合并转发']) {
    assert.ok(!words.includes(banned), `不应包含占位词 ${banned}，实际词云：${words.join(',')}`);
  }
  assert.ok(words.some(w => /调度|并发|架构|优化/.test(w)), '正常技术热词应保留');
});

test('#3576：本机缓存体积统计与一键清理仅清当前账号导入/索引/临时文件，保留原归档及其他账号', async t => {
  const env = makeEnv(t);
  const tMay = Date.UTC(2026, 4, 2, 4, 0);
  // 当前账号原归档 + 导入缓存 + 导出临时箱 + SQLite 索引
  env.addMsgs('peer_lc', '林川', [{ at: tMay, a: OWNER, t: '原始长期档案里的关键工作记录' }]);
  env.addMsgs('peer_za', '周安', [{ at: tMay, a: OWNER, t: '导入缓存里的工作记录' }], { fromImport: true });
  const inboxDir = env.studio.exportInbox(OWNER);
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.writeFileSync(path.join(inboxDir, 'temp-export.txt'), 'x'.repeat(4096), 'utf8');
  env.studio.badgeIndex.sync({ archive: env.archive, owner: OWNER, settings: env.settings, year: 2026 });

  // 另一个账号的缓存（严禁误删！）
  const otherImpDir = env.studio.importDir('other_account_999');
  fs.mkdirSync(otherImpDir, { recursive: true });
  const otherSentinel = path.join(otherImpDir, 'keep.txt');
  fs.writeFileSync(otherSentinel, 'OTHER_ACCOUNT_DATA', 'utf8');

  const before = await env.ipc('cache-stats');
  assert.equal(before.ok, true);
  assert.ok(before.importsBytes > 0);
  assert.ok(before.inboxBytes >= 4096);
  assert.ok(before.indexBytes > 0);
  assert.ok(before.cleanableBytes > 4096);

  const cleaned = await env.ipc('cache-clean');
  assert.equal(cleaned.ok, true);
  assert.ok(cleaned.freedBytes > 4096);
  assert.equal(fs.existsSync(env.studio.importDir(OWNER)), false);
  assert.equal(fs.existsSync(inboxDir), false);
  // 原长期档案与另一账号数据 100% 完好
  assert.ok(fs.existsSync(env.archive.file(OWNER, 'peer_lc')), '原长期档案绝不可被误删');
  assert.equal(fs.readFileSync(otherSentinel, 'utf8'), 'OTHER_ACCOUNT_DATA', '其他账号缓存绝不可被误删');
});

// =========================================================================
// 8. UI-1 记住默认模型胶囊一键直达 + UI-2/UI-3 局部翻牌更新
// =========================================================================
test('UI-1/UI-2/UI-3：记住默认模型后一键直达跳过弹窗、主动点胶囊可切模，进度心跳局部翻牌不重画整页', async t => {
  const { fixture } = require('./e2e-annual-badges-story-cdp');
  const tick = () => new Promise(r => setImmediate(r));
  const f = fixture();
  const events = {}, nodes = {}, prompts = [];
  const memStore = new Map();
  f.choice = { mode: 'company', source: 'company', model: 'fast-m1' };

  let pickOverride = null;
  t.mock.method(require('../renderer/annual-badges-modal'), 'createBadgeModal', () => ({
    pick: async opts => {
      prompts.push(opts);
      if (pickOverride) return pickOverride(opts);
      return f.choice;
    },
    confirm: async () => true,
    close() {},
  }));
  const file = require.resolve('../renderer/annual-badges-page');
  delete require.cache[file];

  const makeEl = () => ({
    style: { setProperty() {} }, dataset: {}, value: '', innerHTML: '', className: '',
    setAttribute() {}, focus() {}, contains() { return false; },
    replaceChildren() { this.innerHTML = ''; },
    addEventListener(type, fn) { events[type] = fn; },
    querySelector: sel => nodes[sel] || null,
    querySelectorAll: () => [],
  });
  for (const name of ['main', 'right', 'year', 'season', 'qa', 'greetings', 'context', 'share', 'import', 'cli-strip', 'menu']) {
    nodes['[data-ab-' + name + ']'] = makeEl();
  }
  const document = { body: { classList: new Set(), append() {} }, getElementById: () => null, createElement: makeEl, addEventListener() {} };
  document.body.classList.remove = document.body.classList.delete;
  const window = {
    addEventListener() {},
    removeEventListener() {},
    localStorage: {
      getItem: k => (memStore.has(k) ? memStore.get(k) : null),
      setItem: (k, v) => { if (v) memStore.set(k, String(v)); else memStore.delete(k); },
    },
  };
  const page = require(file).createAnnualBadgesPage({ document, window, ipcRenderer: f.ipcRenderer, showMessage: m => f.messages.push(m) });
  t.after(() => { page.close(); delete require.cache[file]; });

  const click = async (ab, data = {}) => {
    events.click({ target: { closest: () => ({ dataset: { ab, ...data } }) } });
    await tick();
  };

  await page.open();
  // 首次顶部胶囊显示「选默认模型」
  assert.match(nodes['[data-ab-right]'].innerHTML, /data-ab="model-switch"[^>]*>选默认模型/);

  // 主动点击模型胶囊选定默认模型
  await click('model-switch');
  assert.equal(prompts.length, 1);
  assert.match(nodes['[data-ab-right]'].innerHTML, /模型：fast-m1/);

  // 之后点「写十佳故事」应直接执行，不再弹出选模型框！
  f.calls.length = 0;
  await click('start-top');
  assert.equal(prompts.length, 1, '已记住默认模型后点击生成不再重复弹窗');
  assert.equal(f.calls.find(c => c.action === 'start')?.choice?.model, 'fast-m1');

  // UI-2/UI-3：验证运行页局部更新不会重设 main.innerHTML，并翻牌更新槽位
  const job = {
    id: 'job-flip', kind: 'top', state: 'running', step: 'model', model: true, done: 1, total: 11, startedAt: Date.now() - 2000, now: Date.now(),
    people: [{ i: 0, name: '小木船', n: 100, tag: '', relation: '', state: 'running', chars: 20 }],
    log: [{ text: '开始分析' }],
  };
  f.st.top = null;
  f.st.jobs = [job];
  f.refresh(); await tick();
  assert.match(nodes['[data-ab-main]'].innerHTML, /data-ab-progress-job="job-flip"/);
  assert.match(nodes['[data-ab-main]'].innerHTML, /18%/);

  // 模拟真实 DOM 中已挂载该进度节点与槽位节点，再推送翻牌心跳
  const slot0 = makeEl();
  const nowEl = makeEl();
  const timeEl = makeEl();
  const titleEl = makeEl();
  const stepEls = [makeEl(), makeEl(), makeEl()];
  const hostEl = makeEl();
  hostEl.querySelector = sel => {
    if (sel === '.ab-run-now') return nowEl;
    if (sel === '.ab-run-time') return timeEl;
    if (sel === 'h2') return titleEl;
    if (sel === '.ab-slots') return { querySelector: s => (s === '[data-slot-i="0"]' ? slot0 : null) };
    return null;
  };
  hostEl.querySelectorAll = sel => (sel === '.ab-steps li' ? stepEls : []);
  nodes['[data-ab-main]'].querySelector = sel => (sel === '[data-ab-progress-job="job-flip"]' ? hostEl : null);
  const initialMainHtml = nodes['[data-ab-main]'].innerHTML;

  job.done = 2;
  job.agent = 'A&B网关';
  job.people[0] = { i: 0, name: '小木船', n: 100, tag: '破局战友', relation: '总在关键节点兜底的好搭档', state: 'done', chars: 120 };
  f.refresh(); await tick();

  assert.equal(nodes['[data-ab-main]'].innerHTML, initialMainHtml, '心跳局部刷新不应推倒重写 main.innerHTML');
  assert.match(slot0.className, /done flipped/);
  assert.match(slot0.innerHTML, /破局战友/);
  assert.match(slot0.innerHTML, /总在关键节点兜底的好搭档/);
  assert.match(nowEl.textContent, /2 \/ 11/);
  assert.match(timeEl.innerHTML, /data-ab-elapsed="\d+"/);

  // A-4 回归：textContent 不应把 & 双重转义为 &amp;
  job.total = 0;
  f.refresh(); await tick();
  assert.equal(nowEl.textContent, '正在连接 A&B网关');
});

// =========================================================================
// 10. 审查回归 A-2 / A-9 / A-10：长中文 FTS5 召回、JSON 内嵌代码块解析、坏索引自愈
// =========================================================================
test('审查回归 A-2/A-9/A-10：较长中文提问 FTS5 正常召回、JSON 字符串内嵌代码块不误切、损坏 SQLite 索引可无 EBUSY 自愈', async t => {
  // A-9：合法 JSON 的字符串字段里嵌套 ```js ... ``` 代码块时必须完整解析外层对象
  const embeddedCode = '{"answer":"定位到连接池泄漏，修复片段如下：\\n```js\\nconst max = 32;\\n```\\n上线后恢复。","points":[{"text":"调整连接池上限","refs":["1:s1"]}]}';
  const parsed = JsonParse.parseJsonLoose(embeddedCode);
  assert.ok(parsed);
  assert.match(parsed.answer, /const max = 32/);
  assert.equal(parsed.points.length, 1);
  assert.match(JsonParse.extractJsonField(embeddedCode, 'answer'), /定位到连接池泄漏/);

  // A-2：>35 字具体中文提问 + 短英文词（P99 / OOM）必须命中（旧代码 4-gram 占满 24 槽必然 0 命中）
  const env = makeEnv(t);
  const tAug = Date.UTC(2026, 7, 12, 4, 0);
  env.addMsgs('peer_lc', '林川', [
    { at: tAug, a: OWNER, t: '我排查了支付网关 OOM 告警，顺手把 P99 延迟从 420ms 压到了 85ms' },
    { at: tAug + 60000, a: 'peer_lc', t: '这次稳定性治理效果非常明显' },
  ]);
  const idx = env.studio.badgeIndex;
  assert.equal(idx.sync({ archive: env.archive, owner: OWNER, settings: env.settings, year: 2026 }).ok, true);
  const longQ = '请问今年我们在日常线上系统稳定性治理过程中排查处理过的关于支付网关异常崩溃和 P99 延迟优化有哪些具体细节？';
  const hit = idx.searchQa({ owner: OWNER, year: 2026, settings: env.settings, question: longQ });
  assert.equal(hit.hitSegs, 1, '长中文提问不应被 4-gram 挤出 FTS5 有效 2/3-gram 词项');
  assert.match(hit.text, /420ms/);

  // A-10：把 SQLite 索引文件破坏为乱码，Windows 下应先关句柄再删文件并成功重建，不报 EBUSY
  const dbFile = idx.dbPath(OWNER, 2026);
  assert.equal(fs.existsSync(dbFile), true);
  fs.writeFileSync(dbFile, 'NOT-A-VALID-SQLITE-DATABASE-FILE-CORRUPT-BYTES');
  const resync = idx.sync({ archive: env.archive, owner: OWNER, settings: env.settings, year: 2026 });
  assert.equal(resync.ok, true, '损坏 SQLite 索引必须关闭失败句柄并自动重建成功');
  const hitAfter = idx.searchQa({ owner: OWNER, year: 2026, settings: env.settings, question: '支付网关 OOM' });
  assert.equal(hitAfter.hitSegs, 1);
});

// =========================================================================
// 11. 审查回归 A-1 / A-8：collectGroups 关闭全链路隔离 + 旧问答追问与忽略范围过滤
// =========================================================================
test('审查回归 A-1/A-8：关闭群聊收集后立即隐藏含群结果并阻断降级原文下钻；旧问答追问保留上下文且不泄露忽略对象', async t => {
  const env = makeEnv(t);
  const tMay = Date.UTC(2026, 4, 18, 4, 0);
  env.addMsgs('peer_lc', '林川', [
    { at: tMay, a: OWNER, t: '我重构了告警分流模块并把误报率降低了 40%，单号 7001' },
    { at: tMay + 60000, a: 'peer_lc', t: '收到，告警分流效果很稳' },
  ]);
  env.addMsgs('9911223344', '核心交付群', Array.from({ length: 6 }, (_, i) => ({
    at: tMay + 3600000 + i * 60000,
    a: i < 5 ? OWNER : 'peer_za',
    n: i < 5 ? '我本人' : '周安',
    t: i === 2 ? '我牵头在核心交付群落地了自动回滚灰度方案，零故障上线' : `核心交付群同步第 ${i + 1} 轮上线核对`,
  })), { group: true });

  env.chat = async () => ({
    content: JSON.stringify({
      summary: '推进告警分流重构与核心交付群自动回滚落地。',
      items: [
        { category: 'breakthrough', title: '告警分流重构', context: '误报偏高', action: '重构分流', evidence: '误报降 40%', verifyNote: '看监控', refs: ['1:s1'] },
        { category: 'enablement', title: '落地自动回滚', context: '交付保障', action: '牵头方案', evidence: '零故障上线', verifyNote: '看灰度单', refs: ['2:s1'] },
      ],
    }),
  });
  await env.ipc('merits-start', { groups: ['9911223344'] });
  await env.idle();
  const meritsBefore = env.studio.state().merits;
  assert.ok(meritsBefore?.groupCount === 1);

  env.chat = async () => ({
    content: JSON.stringify({ answer: '你在核心交付群落地了自动回滚灰度方案。', points: [{ text: '自动回滚灰度方案', refs: ['2:s1'] }] }),
  });
  await env.ipc('qa-ask', { question: '自动回滚灰度方案' });
  await env.idle();
  const qaGroup = env.studio.state().qa[0];
  assert.equal(qaGroup.hitGroups, 1);

  // 关闭群聊收集（collectGroups: false）
  env.settings.collectGroups = false;
  assert.deepEqual((await env.ipc('merits-groups')).groups, [], '关闭群聊收集后群清单应为空');
  assert.equal(env.studio.state().merits, null, '关闭群聊收集后含群述职应立即隐藏');
  assert.equal(env.studio.state().qa.length, 0, '关闭群聊收集后含群问答应立即隐藏');
  // 即使强制降级（无 sqlite）也不得绕过下钻群聊原文
  const origIdx = env.studio.badgeIndex;
  env.studio.badgeIndex = { isSupported: () => false, closeAll() {}, dropOwner() {} };
  const blockedCtx = await env.ipc('context-around', { kind: 'merits', id: meritsBefore.id, at: meritsBefore.at, ref: '2:s1' });
  assert.equal(blockedCtx.ok, false, '无 SQLite 降级下也不得泄露已关闭收集的群聊原文');
  env.studio.badgeIndex = origIdx;

  // 重新开启群聊收集，验证在途任务中途关闭 collectGroups 立即中止
  env.settings.collectGroups = true;
  let abortedMidflight = false;
  env.chat = async ({ signal }) => {
    env.settings.collectGroups = false;
    await new Promise((resolve, reject) => {
      const tm = setTimeout(resolve, 1500);
      signal.addEventListener('abort', () => { clearTimeout(tm); abortedMidflight = true; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
    });
    return { content: '{}' };
  };
  await env.ipc('qa-ask', { question: '自动回滚灰度方案' });
  await env.idle();
  assert.equal(abortedMidflight, true, '在途问答期间关闭群聊收集应主动中止任务');

  // A-8：验证无 threadId 的旧问答追问能匹配 id 携带历史，且加入忽略名单后不再把旧范围回答注入历史
  env.settings.collectGroups = true;
  const s = env.studio.load(OWNER);
  const oldScope = s.qa[0].scope;
  s.qa.unshift({
    id: 'qa:legacy-1', at: Date.now() + 1000, question: '告警分流是谁重构的？', answer: '是你和林川一起重构的告警分流。',
    agent: 'mock', scope: oldScope, usedImports: false, hitSegs: 1, hitPeers: 1, points: [], caveat: 'ok',
  });
  env.studio.save();

  let capturedMsgs = null;
  env.chat = async opts => {
    capturedMsgs = opts.messages;
    return { content: JSON.stringify({ answer: '效果是误报率降低 40%。', points: [] }) };
  };
  await env.ipc('qa-ask', { question: '那效果怎么样？', threadId: 'qa:legacy-1' });
  await env.idle();
  assert.ok(capturedMsgs.some(m => /告警分流是谁重构的/.test(m.content)), '无 threadId 的旧问答按 id 追问应携带上下文');

  // 将林川加入忽略名单后，旧 scope 的历史回答绝不能作为 history 传给模型
  env.settings.ignoreConversations = ['林川'];
  env.addMsgs('peer_za', '周安', [
    { at: tMay + 7200000, a: OWNER, t: '我和周安复盘了发布流水线耗时优化' },
  ]);
  let msgsAfterIgnore = null;
  env.chat = async opts => {
    msgsAfterIgnore = opts.messages;
    return { content: JSON.stringify({ answer: '你和周安复盘了发布流水线。', points: [] }) };
  };
  await env.ipc('qa-ask', { question: '发布流水线复盘', threadId: 'qa:legacy-1' });
  await env.idle();
  assert.ok(!msgsAfterIgnore.some(m => /林川/.test(m.content)), '忽略名单变化后旧范围回答不得通过 threadId 历史泄露');
});

// =========================================================================
// 12. 审查回归 A-6 / A-7(后端) / A-11：partial 续跑保护、.bak 口径与限流真正串行
// =========================================================================
test('审查回归 A-6/A-7/A-11：partial 榜单单卡重生成不误删续跑态、.bak 不计入可清理、限流后真正串行', async t => {
  // A-11：验证限流后后续卡片并发度严格降为 1（真正串行，非 setImmediate 提前放锁）
  const Model = require('../core/company-assistant/annual-badges-model');
  const people = Array.from({ length: 4 }, (_, i) => ({ name: '搭档' + i, n: 10, m: 5, r: 5, days: 3, openMe: 2, openThem: 2, tag: '旧', story: '旧' }));
  const materials = people.map((_, i) => ({
    count: () => 0,
    sampled: 1,
    segs: [{ id: 's1', lines: [`0501 10:00 我｜和搭档${i}排查核心网关问题`], n: 1 }],
  }));
  let callIdx = 0, activeCalls = 0, maxAfterThrottle = 0, throttledSeen = false;
  await Model.enrich({ people }, materials, {
    signal: new AbortController().signal,
    check: () => {},
    progress: () => {},
    self: false, retryDelayMs: 25,
    chat: async () => {
      const my = ++callIdx;
      activeCalls++;
      if (my >= 3 && activeCalls > maxAfterThrottle) maxAfterThrottle = activeCalls;
      try {
        if (my === 1) {
          await new Promise(r => setTimeout(r, 5));
          throttledSeen = true;
          throw Object.assign(new Error('429 too many requests'), { status: 429 });
        }
        await new Promise(r => setTimeout(r, my === 2 ? 15 : 30));
        return { content: JSON.stringify({ tag: '战友', relation: '一起排查核心网关问题并落地', pattern: '高效配合', work: ['s1'], life: [], mixed: [], topics: [{ t: '网关', seg: ['s1'] }], callMe: [], callThem: [], moment: { seg: 's1', retell: '排查网关' } }) };
      } finally {
        activeCalls--;
      }
    },
  });
  assert.equal(throttledSeen, true);
  assert.equal(callIdx, 5, '4 张卡含 1 次退避重试应共发起 5 次调用');
  assert.equal(maxAfterThrottle, 1, '触发限流后后续卡片与退避重试均必须真正串行执行，并发度不超过 1');

  // A-6：partial 十佳（还有无 relation 的未完成卡且缺 self）重生成其中 1 张后，必须保留 partial: true
  const env = makeEnv(t, { retryDelayMs: 0 });
  const baseAt = Date.UTC(2026, 5, 1, 4, 0);
  for (let i = 0; i < 3; i++) {
    env.addMsgs('peer_' + i, '伙伴' + i, Array.from({ length: 8 - i }, (_, k) => ({
      at: baseAt + k * 60000, a: k % 2 === 0 ? OWNER : 'peer_' + i, t: `和伙伴${i}核对第 ${k + 1} 轮上线方案`,
    })));
  }
  await env.ipc('start', { kind: 'top', model: false });
  await env.idle();
  const stObj = env.studio.load(OWNER);
  stObj.top.partial = true;
  stObj.top.agent = 'mock';
  stObj.top.result.people[0] = { ...stObj.top.result.people[0], tag: '旧卡0', story: '旧卡0', relation: '旧关系0', edited: true };
  // 第 1、2 张无 relation 且缺 self（模拟首次十佳中途中断后的逐卡断点态）
  delete stObj.top.result.people[1].relation;
  delete stObj.top.result.people[2].relation;
  delete stObj.top.result.self;
  env.studio.save();
  // 第二次 save 产生 .json.bak
  env.studio.save();

  // A-7：.json.bak 不应计入 cleanableBytes；driving 导出期间拒绝清理
  const stats = await env.ipc('cache-stats');
  assert.equal(stats.ok, true);
  assert.equal(stats.backupBytes, 0, '.json.bak 保护快照不得计入可清理 backupBytes');
  assert.ok(stats.resultsBytes > 0);
  env.studio.driving = true;
  const blockedClean = await env.ipc('cache-clean');
  assert.equal(blockedClean.ok, false, '自动导出驱动运行中不得执行缓存清理');
  env.studio.driving = false;

  // 重生成第 0 张卡：清除 edited，但因第 1、2 张仍未完成且缺 self，partial 必须保留！
  env.chat = async () => ({
    content: JSON.stringify({ tag: '新卡0', relation: '重新生成的协作点评', pattern: '节奏一致', work: ['s1'], life: [], mixed: [], topics: [{ t: '上线', seg: ['s1'] }], callMe: [], callThem: [], moment: { seg: 's1', retell: '核对上线方案' } }),
  });
  const reg = await env.ipc('regenerate-card', { index: 0 });
  assert.equal(reg.ok, true);
  await env.idle();
  const topAfter = env.studio.state().top;
  assert.equal(topAfter.result.people[0].tag, '新卡0');
  assert.equal(topAfter.result.people[0].edited, undefined, '单卡重生成后应清除旧 edited 标记');
  assert.equal(topAfter.partial, true, '其余卡片未完成时单卡重生成不得误删 partial 续跑态');
});

// =========================================================================
// 13. 审查回归 A-3 / A-5 / A-7(UI) / A-12 / A-13：前端状态机、模型失效回退与编辑态保护
// =========================================================================
test('审查回归 A-3/A-5/A-7/A-12/A-13：述职群加载退出、模型失效回退、无 top 显示恢复提示、单卡重生成防跨号、编辑态不被心跳冲毁', async t => {
  const { fixture } = require('./e2e-annual-badges-story-cdp');
  const tick = () => new Promise(r => setImmediate(r));
  const f = fixture();
  const events = {}, nodes = {}, prompts = [];
  const memStore = new Map();
  f.choice = { mode: 'company', source: 'company', model: 'fresh-m2' };

  let pickOverride = null;
  t.mock.method(require('../renderer/annual-badges-modal'), 'createBadgeModal', () => ({
    pick: async opts => {
      prompts.push(opts);
      if (pickOverride) return pickOverride(opts);
      return f.choice;
    },
    confirm: async () => true,
    close() {},
  }));
  const file = require.resolve('../renderer/annual-badges-page');
  delete require.cache[file];

  let hasEditForm = false;
  let meritsStatusHostEl = null;
  const makeEl = () => ({
    style: { setProperty() {} }, dataset: {}, value: '', innerHTML: '', className: '',
    setAttribute() {}, focus() {}, contains() { return false; },
    replaceChildren() { this.innerHTML = ''; },
    addEventListener(type, fn) { events[type] = fn; },
    querySelector: sel => {
      if (sel === '.ab-edit-form' && hasEditForm) return {};
      if (sel === '.ab-merits-status-host') return meritsStatusHostEl;
      return nodes[sel] || null;
    },
    querySelectorAll: () => [],
  });
  for (const name of ['main', 'right', 'year', 'season', 'qa', 'greetings', 'context', 'share', 'import', 'cli-strip', 'menu']) {
    nodes['[data-ab-' + name + ']'] = makeEl();
  }
  const document = { body: { classList: new Set(), append() {} }, getElementById: () => null, createElement: makeEl, addEventListener() {} };
  document.body.classList.remove = document.body.classList.delete;
  const window = {
    addEventListener() {}, removeEventListener() {},
    localStorage: {
      getItem: k => (memStore.has(k) ? memStore.get(k) : null),
      setItem: (k, v) => { if (v) memStore.set(k, String(v)); else memStore.delete(k); },
    },
  };
  const origInvoke = f.ipcRenderer.invoke;
  let failOnceOnStale = false;
  f.ipcRenderer.invoke = async (ch, req) => {
    if (req?.action === 'merits-groups') return { ok: true, groups: [] };
    if (req?.action === 'merits-start' && failOnceOnStale && req.choice?.model === 'stale-m0') {
      failOnceOnStale = false;
      return { ok: false, error: '所选模型已停用，请重新选择' };
    }
    return origInvoke(ch, req);
  };

  const page = require(file).createAnnualBadgesPage({ document, window, ipcRenderer: f.ipcRenderer, showMessage: m => f.messages.push(m) });
  t.after(() => { page.close(); delete require.cache[file]; });
  const click = async (ab, data = {}) => {
    events.click({ target: { closest: () => ({ dataset: { ab, ...data } }) } });
    await tick();
  };

  // A-7(UI)：st.top 为 null 且存在坏缓存恢复提示时，封面页必须展示 recoveryBar
  f.st.top = null;
  f.st.recoveryNotice = { recovered: false, backupFile: 'x.corrupt-1.json', message: '检测到本机缓存损坏，已备份至 x.corrupt-1.json', at: Date.now() };
  await page.open();
  assert.match(nodes['[data-ab-main]'].innerHTML, /ab-recovery-bar/);
  assert.match(nodes['[data-ab-main]'].innerHTML, /x\.corrupt-1\.json/);
  f.st.recoveryNotice = null;

  // A-3：切到述职视图，即使存在 .ab-merits-status-host 且群清单为空，加载结束后不得卡在「正在读取…」
  meritsStatusHostEl = makeEl();
  await click('tab', { tab: 'self' });
  await click('merits-view', { view: 'merits' });
  await tick();
  assert.doesNotMatch(nodes['[data-ab-main]'].innerHTML, /正在读取本机活跃项目群/, '群清单加载完成后必须更新视图退出加载态');

  // A-5：保存的失效模型在 merits-start 遇「模型已停用」时自动清除并弹选模框回退重试
  memStore.set('hubAnnualBadges.modelChoice', JSON.stringify({ mode: 'company', source: 'company', model: 'stale-m0' }));
  failOnceOnStale = true;
  prompts.length = 0;
  f.calls.length = 0;
  await click('merits-start');
  assert.equal(prompts.length, 1, '失效模型应自动弹出选模框回退');
  assert.equal(f.calls.filter(c => c.action === 'merits-start').at(-1)?.choice?.model, 'fresh-m2');

  // A-13：进入十佳伙伴卡行内编辑态后，被动刷新不得重写 main.innerHTML 毁掉输入框
  f.st.top = {
    at: 20260102, agent: 'mock', accounts: ['p0'],
    result: { year: 2026, first: '2026-01-01', last: '2026-12-31', people: [{ i: 0, name: '林川', n: 50, m: 25, r: 25, openMe: 5, openThem: 5, tag: '旧标签', story: '旧点评', relation: '旧点评' }] },
  };
  f.refresh(); await tick();
  await click('tab', { tab: 'top' });
  await click('pick', { i: '0' });
  await click('person-edit', { key: 'top:0' });
  assert.match(nodes['[data-ab-main]'].innerHTML, /data-person-edit="top:0"/);
  hasEditForm = true;
  const sentinel = nodes['[data-ab-main]'].innerHTML + '<!--user-typing-->';
  nodes['[data-ab-main]'].innerHTML = sentinel;
  f.st.cover = { ...(f.st.cover || {}), messages: 999 };
  f.refresh(); await tick();
  assert.equal(nodes['[data-ab-main]'].innerHTML, sentinel, '行内编辑态下后台同步刷新不得销毁编辑表单');
  hasEditForm = false;

  // A-5 补充：默认记住「古法撰写」时，点单条战功重写必须弹出 AI 选模框（不能直接发 local）
  f.st.merits = {
    id: 'merits:2026', at: 20260101, agent: 'mock', scopeFrom: '2026-01-01', scopeTo: '2026-12-31',
    peerCount: 2, msgCount: 100, summary: '年度总述', caveat: '说明',
    items: [{ category: 'breakthrough', title: '攻克难题', context: '背景', action: '行动', evidence: '成果', verifyNote: '核对', refs: ['1:s1'], months: [4], peers: ['林川'] }],
  };
  f.refresh(); await tick();
  await click('tab', { tab: 'self' });
  await click('merits-view', { view: 'merits' });
  memStore.set('hubAnnualBadges.modelChoice', JSON.stringify({ mode: 'local', label: '古法撰写' }));
  prompts.length = 0;
  f.calls.length = 0;
  await click('merits-regen', { id: 'merits:2026', at: '20260101', i: '0' });
  assert.equal(prompts.length, 1, '默认古法时单条战功重写必须弹出 AI 选模框');
  assert.equal(f.calls.find(c => c.action === 'merits-regen-item')?.choice?.model, 'fresh-m2');

  // A-12：regen-top-card 选模弹窗期间切换账号，确认后不得向新账号提交重生成
  await click('tab', { tab: 'top' });
  await click('pick', { i: '0' });
  memStore.clear();
  let finishPick;
  pickOverride = () => new Promise(r => { finishPick = r; });
  const prevWho = f.st.who;
  const origCallsLen = f.calls.length;
  events.click({ target: { closest: () => ({ dataset: { ab: 'regen-top-card', i: '0' } }) } });
  await tick();
  assert.equal(typeof finishPick, 'function');
  f.st.who = 'other-owner-hash';
  f.refresh(); await tick();
  finishPick({ mode: 'company', source: 'company', model: 'fresh-m2' });
  await tick(); await tick();
  assert.equal(f.calls.slice(origCallsLen).some(c => c.action === 'regenerate-card'), false, '选模期间换号后不得向新账号发送 regenerate-card');
  pickOverride = null;
  f.st.who = prevWho;
});

// =========================================================================
// 13. 干净上下文 Neon XHigh 复审 P1-1 ~ P1-4 回归
// =========================================================================
test('复审回归 P1-1/P1-2/P1-3/P1-4：撤销导入同步清 topCheckpoint、无 SQLite 降级严守月/人/历史筛选、meritGroups 随 scope 失效、allowLocal=false 隐藏古法且不误清默认模型', async t => {
  // P1-1：importUndo 必须清除带 imported 标记的 topCheckpoint，防止续跑复活已撤销导入数据
  const env = makeEnv(t);
  const tMay = Date.UTC(2026, 4, 2, 4, 0);
  env.addMsgs('peer_lc', '林川', [{ at: tMay, a: OWNER, t: '导入缓存里的工作记录排查' }], { fromImport: true });
  const s = env.studio.load(OWNER);
  s.topCheckpoint = { at: Date.now(), scope: 's1', partial: true, result: { scope: { imported: true }, people: [{ i: 0, name: '林川', relation: '战友' }] } };
  env.studio.save();
  env.studio.importUndo(env.studio.state().who);
  assert.equal(env.studio.load(OWNER).topCheckpoint, undefined, 'importUndo 必须清理含导入数据的 topCheckpoint');

  // P1-2：无 SQLite 降级路径 searchMaterial 必须严格尊重 month / peer / history 过滤
  const QaMod = require('../core/company-assistant/annual-badges-qa');
  const samples = [
    { segs: [{ id: 's1', lines: ['0310 10:00 我｜推进网关压测方案落地并压低延迟'] }, { id: 's2', lines: ['0715 10:00 我｜七月推进网关压测二期复盘'] }] },
    { segs: [{ id: 's1', lines: ['0312 11:00 我｜周安一起推进网关压测脚本重构'] }] },
  ];
  const people = [{ name: '林川' }, { name: '周安' }];
  const accounts = ['p_lc', 'p_za'];
  const onlyMar = QaMod.searchMaterial(samples, '压测', { people, accounts, month: 3 });
  assert.doesNotMatch(onlyMar.text, /七月推进/, 'month=3 时不得漏入 7 月私聊');
  const onlyZa = QaMod.searchMaterial(samples, '压测', { people, accounts, peer: '周安' });
  assert.match(onlyZa.text, /周安/);
  assert.doesNotMatch(onlyZa.text, /林川|压低延迟/, 'peer=周安 时不得漏入林川私聊');
  const withHist = QaMod.searchMaterial(samples, '后来怎么样', { people, accounts, history: [{ q: '网关压测延迟' }] });
  assert.ok(withHist.hitSegs >= 1, 'history 追问词应辅助降级检索命中');

  // P1-3 & P1-4：源码级核验 meritGroups 绑定 historyScope、allowLocal 透传至 modal 隐藏古法且 isModelStaleError 不误伤通用错误
  const repoRoot = path.resolve(__dirname, '..');
  const pageSrc = fs.readFileSync(path.join(repoRoot, 'renderer', 'annual-badges-page.js'), 'utf8');
  assert.match(pageSrc, /meritGroups && \(!st\.ready \|\| meritGroups\.scope !== st\.imports\?\.historyScope/);
  assert.match(pageSrc, /pickModel\(kind,\s*opener,\s*options,\s*\{\s*allowLocal\s*\}\)/);
  assert.match(pageSrc, /modal\.pick\(\{[^}]*allowLocal[^}]*\}\)/);
  const staleMatch = /const isModelStaleError = err => (\/[^/]+\/)\.test/.exec(pageSrc);
  assert.ok(staleMatch);
  const staleRe = new RegExp(staleMatch[1].slice(1, -1));
  assert.equal(staleRe.test('所选模型没能完成回答，请重试'), false, '普通模型生成失败不得误清默认模型');
  assert.equal(staleRe.test('所选模型或来源已经变化，请重新选择。'), true, '模型来源变化应触发回退');

  const modalSrc = fs.readFileSync(path.join(repoRoot, 'renderer', 'annual-badges-modal.js'), 'utf8');
  assert.match(modalSrc, /picking && allowLocal !== false/);
});
