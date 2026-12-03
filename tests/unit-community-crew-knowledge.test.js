'use strict';
// 社区·我的团队 PR A（本机资料一键查、多项目授权、历史会话放开、引用来源回放与常用口径）单元测试（2026-12-03）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const seal = require('../core/community-crew/seal');
const { createCrewService, crewOutboundGuard } = require('../core/community-crew/service');
const { createLocalKnowledge, extractSearchKeywords, isPrivateSessionRow } = require('../core/community-crew/local-knowledge');
const { createCrewTaskRunner } = require('../main/community-crew-task-runner');
const { buildThreads, renderTaskTodoCardHtml } = require('../renderer/community-crew');

const noopTimers = { setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };

async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('等待条件超时');
}

function makeNet(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-pra-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function makeNode(name, extra = {}) {
    const dataDir = path.join(root, 'data-' + name);
    fs.mkdirSync(dataDir, { recursive: true });
    const svc = createCrewService({
      dataDir,
      transport: 'http',
      httpHost: '127.0.0.1',
      httpPort: 0,
      ipCandidates: () => ['127.0.0.1'],
      profile: () => ({ nick: name, pet: '01-cat', petName: name + '宠' }),
      timers: noopTimers,
      legacyShareTools: { detectLegacyShare: async () => ({ exists: false }), removeLegacyShare: async () => ({ ok: true }) },
      logger: { warn() {} },
      ...extra,
    });
    t.after(() => svc.stop());
    return { name, dataDir, svc, h: svc.handlers, id: () => svc._state().me.id };
  }
  return { root, makeNode };
}

test('PR A：关键词抽取与私密会话硬排除（WeLink/公司助理/dataDir/.ssh 必拦，正常项目放行）', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-lk-unit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'hub-data');
  const projDir = path.join(root, 'ran-scheduler');
  fs.mkdirSync(path.join(dataDir, 'company-assistant'), { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });

  const kw = extractSearchKeywords('请问上周那个 scheduler_core 丢包阈值是怎么调的，能帮我看下吗？');
  assert.ok(kw.includes('scheduler_core'), '应优先抽出英文标识符');
  assert.ok(kw.some(w => /丢包|阈值/.test(w)), '应抽出中文高信号名词');
  assert.ok(!kw.includes('请问'), '口语停用词不应进入检索词');

  assert.equal(isPrivateSessionRow({ title: 'WeLink 群消息整理', cwd: projDir }, dataDir), true);
  assert.equal(isPrivateSessionRow({ title: '日常研发', purpose: 'company-assistant', cwd: projDir }, dataDir), true);
  assert.equal(isPrivateSessionRow({ title: '普通标题', cwd: path.join(dataDir, 'company-assistant') }, dataDir), true);
  assert.equal(isPrivateSessionRow({ title: '密钥操作', cwd: path.join(root, '.ssh') }, dataDir), true);
  assert.equal(isPrivateSessionRow({ title: '排查 scheduler 丢包', cwd: projDir }, dataDir), false);
});

test('PR A：createLocalKnowledge 检索回退、超时保护、凭据/黑名单词与本机记忆过滤', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-lk-q-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'hub-data');
  const projDir = path.join(root, 'proj-alpha');
  const memDir = path.join(dataDir, 'memory', 'proj-alpha');
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(memDir, { recursive: true });

  const dreamMd = path.join(memDir, 'DREAM_INDEX.md');
  fs.writeFileSync(dreamMd, [
    'scheduler_core 队列阈值在 v2.3 调整为 64，解决高峰丢包。',
    '这段包含密钥：password=SuperSecret99，绝不能被送进模型。',
    '涉及代号红莲的保密方案，绝不能送进模型。',
  ].join('\n\n'));

  const queriesSeen = [];
  const lk = createLocalKnowledge({
    dataDir,
    guardText: crewOutboundGuard,
    hitBlocked: (txt, terms) => (terms || []).some(w => txt.includes(w)),
    searchSessions: async ({ query }) => {
      queriesSeen.push(query);
      // 模拟组合两词搜无结果、退回单词命中
      if (query.includes(' ')) return { results: [] };
      return {
        results: [
          { hubSessionId: 's-priv', title: 'WeLink 私聊摘要', cwd: projDir, answerExcerpt: '绝密私聊内容' },
          { hubSessionId: 's-sec', title: '线上排查', cwd: projDir, answerExcerpt: '临时密码：AdminPass888，scheduler_core 配置' },
          {
            hubSessionId: 's-ok', title: '排查 scheduler_core 丢包', cwd: projDir, projectLabel: 'proj-alpha',
            questionExcerpt: 'scheduler_core 高峰丢包怎么处理',
            answerExcerpt: '把重试队列阈值从 32 调到 64 即可恢复',
          },
        ],
      };
    },
    listMemoryFiles: async () => ({
      projects: [{ id: 'p1', cwd: projDir, label: 'proj-alpha' }],
      files: [{ path: dreamMd, label: 'DREAM_INDEX.md', group: 'Hub 梦境', projectIds: ['p1'] }],
    }),
    logger: { warn() {} },
  });

  const res = await lk.queryAll('请问 scheduler_core 队列丢包怎么调？', {
    blockedTerms: ['代号红莲'],
    includeHistory: true,
    includeMemory: true,
  });
  assert.ok(queriesSeen.length >= 2, '组合词未命中时应自动回退单词查询');
  assert.match(res.text, /把重试队列阈值从 32 调到 64/);
  assert.match(res.text, /v2\.3 调整为 64/);
  assert.ok(!res.text.includes('绝密私聊'), 'WeLink 私聊必须被硬排除');
  assert.ok(!res.text.includes('AdminPass888'), '含密码的历史摘录必须被过滤');
  assert.ok(!res.text.includes('SuperSecret99'), '含密码的记忆段落必须被过滤');
  assert.ok(!res.text.includes('代号红莲'), '命中黑名单词的记忆段落必须被过滤');
  assert.ok(res.sources.some(s => s.kind === 'history' && s.label.includes('scheduler_core')));
  assert.ok(res.sources.some(s => s.kind === 'memory' && s.label === 'DREAM_INDEX.md'));
});

test('PR A：多项目目录授权、历史会话默认关+按开关/按成员放开、一键查本机起草、零泄露来源回放、存入常用口径与转本地只读调研', async t => {
  const { root, makeNode } = makeNet(t);
  const proj1 = path.join(root, 'proj-net');
  const proj2 = path.join(root, 'proj-sched');
  fs.mkdirSync(proj1, { recursive: true });
  fs.mkdirSync(proj2, { recursive: true });
  fs.writeFileSync(path.join(proj1, 'net.md'), '心跳端口默认 18768，支持高位端口自动回退。');
  fs.writeFileSync(path.join(proj2, 'sched.md'), '调度批次上限为 128，见 scheduler.js。');

  const promptsOnB = [];
  const createdSessions = [];
  const transcriptTap = new EventEmitter();
  const sessionManager = new EventEmitter();
  const liveSessions = new Map();
  sessionManager.getSession = id => liveSessions.get(id) || null;
  sessionManager.getAllSessions = () => [...liveSessions.values()];

  const bDataDir = path.join(root, 'data-乙');
  fs.mkdirSync(bDataDir, { recursive: true });
  const taskRunner = createCrewTaskRunner({
    dataDir: bDataDir,
    policyCheck: () => {},
    createSession: async req => {
      createdSessions.push(req);
      const id = 'res-sid-' + createdSessions.length;
      liveSessions.set(id, { id, kind: req.kind, cwd: req.opts.cwd, title: req.opts.title });
      return { ok: true, id };
    },
    sendPrompt: async () => ({ ok: true }),
    sessionManager,
    transcriptTap,
    timers: noopTimers,
    logger: { warn() {} },
  });

  let historyQueries = 0;
  const lk = createLocalKnowledge({
    dataDir: bDataDir,
    guardText: crewOutboundGuard,
    hitBlocked: (txt, terms) => (terms || []).some(w => txt.includes(w)),
    searchSessions: async ({ query }) => {
      historyQueries++;
      return {
        results: [{
          hubSessionId: 'hist-1',
          title: '历史排查记录：缓存雪崩',
          cwd: proj2,
          projectLabel: 'proj-sched',
          answerExcerpt: `历史结论（${query}）：启用随机抖动 15% 后雪崩消除。`,
        }],
      };
    },
    logger: { warn() {} },
  });

  const A = makeNode('甲');
  const B = makeNode('乙', {
    localKnowledge: lk,
    taskRunner,
    runModel: async prompt => {
      promptsOnB.push(prompt);
      if (prompt.includes('常用口径') && prompt.includes('发版窗口')) return '按常用口径：每周四 20:00 封版。';
      if (prompt.includes('随机抖动 15%')) return '按历史排查记录：启用随机抖动 15% 后雪崩已消除。';
      if (prompt.includes('18768') || prompt.includes('128')) return '端口默认 18768，调度批次上限为 128。';
      return '资料里没有，已转给乙本人。';
    },
  });

  await Promise.all([A.svc.ready(), B.svc.ready()]);
  const { crew } = await A.h['new-crew']({ name: '知识互通组' });
  const inv = await A.h.invite({ crewId: crew.id, forName: '乙' });
  await B.h.join({ text: inv.message });
  await until(() => A.svc.snapshot().crews[0].members.some(m => m.id === B.id() && m.online));
  await B.svc.pollOnce();
  await A.svc.pollOnce();

  // 1) 多项目目录授权 + 拒绝高危目录
  assert.equal(B.svc.snapshot().answerIncludeHistory, false, '历史会话自动代答默认必须关闭（1A）');
  await assert.rejects(() => B.h['set-settings']({ addAnswerDir: os.homedir() }), /私密目录|专门的资料/);
  await B.h['set-settings']({ addAnswerDir: proj1 });
  await B.h['set-settings']({ addAnswerDir: proj2 });
  assert.deepEqual(B.svc.snapshot().answerDirs, [proj1, proj2]);
  assert.equal(B.svc.snapshot().answerDir, proj1);

  // 2) 自动代答命中多目录，且历史会话默认不触发；本地保存 sources 但 feed.bin / card.bin 绝不泄露 sources 或路径！
  const q1 = await A.h.ask({ crewId: crew.id, to: B.id(), text: '默认端口和调度批次上限分别是多少？' });
  await until(async () => {
    await B.svc.pollOnce().catch(() => {});
    return B.svc.snapshot().crews[0].items.some(i => i.id === q1.id && i.status === 'auto');
  });
  assert.equal(historyQueries, 0, '未开启历史会话代答时绝不可触发历史会话检索');
  const q1OnB = B.svc.snapshot().crews[0].items.find(i => i.id === q1.id);
  assert.ok(Array.isArray(q1OnB.sources) && q1OnB.sources.length >= 2);
  assert.ok(q1OnB.sources.some(s => s.kind === 'dir' && s.dir === proj1));
  assert.ok(q1OnB.sources.some(s => s.kind === 'dir' && s.dir === proj2));

  // 严检零泄露：解密乙的 feed.bin 和 card.bin，确认不含 sources 与本机目录路径
  const crewKey = A.svc._state().crews[0].key;
  const bFeed = seal.openJson(crewKey, fs.readFileSync(path.join(B.dataDir, 'community', 'crew', 'mailbox', 'crews', crew.id, B.id(), 'feed.bin')));
  const bCard = seal.openJson(crewKey, fs.readFileSync(path.join(B.dataDir, 'community', 'crew', 'mailbox', 'crews', crew.id, B.id(), 'card.bin')));
  assert.ok(!JSON.stringify(bFeed).includes('proj-sched'), 'feed.bin 绝不可泄露本机项目目录名');
  assert.ok(!JSON.stringify(bFeed).includes('"sources"'), 'feed.bin 绝不可泄露 sources 字段');
  assert.ok(!JSON.stringify(bCard).includes('proj-sched'), 'card.bin 绝不可泄露本机项目目录名');

  // 3) 全局关闭状态下，对指定铁搭档「甲」单独放开历史会话（memberHistory: allow）→ 自动代答直接查历史会话！
  await B.h['set-settings']({ memberHistory: { [A.id()]: 'allow' } });
  const q2 = await A.h.ask({ crewId: crew.id, to: B.id(), text: '之前缓存雪崩是怎么解决的？' });
  await until(async () => {
    await B.svc.pollOnce().catch(() => {});
    return B.svc.snapshot().crews[0].items.some(i => i.id === q2.id && i.status === 'auto');
  });
  assert.ok(historyQueries >= 1);
  const q2OnB = B.svc.snapshot().crews[0].items.find(i => i.id === q2.id);
  assert.match(q2OnB.reply.text, /随机抖动 15%/);
  assert.ok(q2OnB.sources.some(s => s.kind === 'history' && s.label.includes('缓存雪崩')));

  // 4) 切回需人工确认 + 关闭历史代答 → 点击「🔍 一键查本机起草」仍可为本人查历史会话填草稿，且绝不自动外发！
  await B.h['set-settings']({ memberRules: { [A.id()]: 'draft' }, memberHistory: { [A.id()]: '' }, answerIncludeHistory: false });
  const q3 = await A.h.ask({ crewId: crew.id, to: B.id(), text: '缓存雪崩那次的方案再帮我核对下' });
  await until(async () => {
    await B.svc.pollOnce().catch(() => {});
    return B.svc.snapshot().crews[0].items.some(i => i.id === q3.id && i.status === 'wait');
  });
  const feedLenBeforeLookup = B.svc.snapshot().crews[0].items.filter(i => i.type === 'answer').length;
  const looked = await B.h['lookup-draft']({ crewId: crew.id, id: q3.id, includeHistory: true });
  assert.equal(looked.ok, true);
  assert.match(looked.draft, /随机抖动 15%/);
  assert.ok(looked.sources.some(s => s.kind === 'history'));
  assert.equal(B.svc.snapshot().crews[0].items.find(i => i.id === q3.id).status, 'wait', '一键查本机只填草稿绝不自动发出');
  assert.equal(B.svc.snapshot().crews[0].items.filter(i => i.type === 'answer').length, feedLenBeforeLookup);

  // 5) 存入常用口径：拒存密钥，正常口径落盘并在下次自动代答优先命中！
  assert.throws(() => B.h['save-faq']({ question: '测试密码', answer: 'password=Leak123456' }), /安全检查/);
  const faqSaved = await B.h['save-faq']({ crewId: crew.id, itemId: q1.id, question: '每周发版窗口是几点？', answer: '每周四 20:00 封版。' });
  assert.equal(faqSaved.ok, true);
  assert.equal(B.svc.snapshot().faqInfo.count, 1);
  await B.h['set-settings']({ memberRules: { [A.id()]: '' } });
  const q4 = await A.h.ask({ crewId: crew.id, to: B.id(), text: '请问这周发版窗口是几点？' });
  await until(async () => {
    await B.svc.pollOnce().catch(() => {});
    return B.svc.snapshot().crews[0].items.some(i => i.id === q4.id && i.status === 'auto');
  });
  const q4OnB = B.svc.snapshot().crews[0].items.find(i => i.id === q4.id);
  assert.match(q4OnB.reply.text, /每周四 20:00/);
  assert.ok(q4OnB.sources.some(s => s.kind === 'faq'));

  // 6) 「拉只读会话深查」（ask-to-task）：以 plan 权限启动，不写进 card.bin rx.tasks；审阅回传后直接回复原 ask 线程！
  const resTask = await B.h['ask-to-task']({ crewId: crew.id, id: q3.id, cwd: proj2, mode: 'readonly' });
  assert.equal(resTask.ok, true);
  assert.equal(createdSessions[0].opts.permissionMode, 'plan');
  const bCardAfterResearch = seal.openJson(crewKey, fs.readFileSync(path.join(B.dataDir, 'community', 'crew', 'mailbox', 'crews', crew.id, B.id(), 'card.bin')));
  assert.ok(!(bCardAfterResearch.rx[A.id()].tasks && bCardAfterResearch.rx[A.id()].tasks[resTask.taskId]), '本地深查任务绝不可暴露进对端 rx.tasks');

  transcriptTap.emit('turn-complete', { hubSessionId: resTask.sessionId, turnId: 'r1', text: '【交付结论】\n已核对源码：重试抖动设为 15%。' });
  await B.h['task-send-result']({ crewId: crew.id, id: resTask.taskId });
  assert.equal(B.svc.snapshot().crews[0].items.find(i => i.id === q3.id).status, 'sent');
  await until(async () => {
    await A.svc.pollOnce().catch(() => {});
    return A.svc.snapshot().crews[0].items.some(i => i.type === 'answer' && i.ref === q3.id && /15%/.test(i.text));
  });
  assert.ok(!A.svc.snapshot().crews[0].items.some(i => i.type === 'task-result' && i.ref === resTask.taskId), '本地深查回传应走普通 answer 而非孤立 task-result');

  // 7) B3：对已自动代答的提问点「一键查本机起草」只写 draftSources，绝不篡改已发出的 answer.sources / ask.sources
  assert.ok(!q2OnB.sources.some(s => s.kind === 'dir'), 'S4：零关键词命中的目录不应误标进回放来源');
  const q1AutoSourcesBefore = JSON.parse(JSON.stringify(q1OnB.sources));
  const q1FirstAnsBefore = B.svc.snapshot().crews[0].items.find(i => i.type === 'answer' && i.ref === q1.id);
  const lookedOnAuto = await B.h['lookup-draft']({ crewId: crew.id, id: q1.id, includeHistory: true });
  assert.equal(lookedOnAuto.ok, true);
  assert.ok(lookedOnAuto.sources.some(s => s.kind === 'history'));
  const q1AfterLookup = B.svc.snapshot().crews[0].items.find(i => i.id === q1.id);
  assert.deepEqual(q1AfterLookup.sources, q1AutoSourcesBefore, 'lookupDraft 绝不能篡改已发送自动代答的 item.sources');
  assert.ok(Array.isArray(q1AfterLookup.draftSources) && q1AfterLookup.draftSources.some(s => s.kind === 'history'));
  const q1FirstAnsAfterLookup = B.svc.snapshot().crews[0].items.find(i => i.id === q1FirstAnsBefore.id);
  assert.deepEqual(q1FirstAnsAfterLookup.sources, q1AutoSourcesBefore);

  // 补充寄出后：新 answer 继承 draftSources，旧 answer 保持原 sources，draftSources 清除
  await B.h['answer-draft']({ crewId: crew.id, id: q1.id, text: '本人补充：结合历史排查补充说明。' });
  const q1AfterAddon = B.svc.snapshot().crews[0].items.find(i => i.id === q1.id);
  assert.equal(q1AfterAddon.draftSources, undefined);
  assert.deepEqual(q1AfterAddon.sources, q1AutoSourcesBefore);
  const threads = buildThreads(B.svc.snapshot().crews[0].items, B.id());
  const q1Thread = threads.find(th => th.id === q1.id);
  assert.equal(q1Thread.entries[0].answers.length, 2);
  assert.ok(q1Thread.entries[0].answers[0].sources.some(s => s.kind === 'dir'), '第一条代答保留原目录来源');
  assert.ok(!q1Thread.entries[0].answers[0].sources.some(s => s.kind === 'history'), '第一条代答绝不串台成历史来源');
  assert.ok(q1Thread.entries[0].answers[1].sources.some(s => s.kind === 'history'), '第二条本人补充携带 draftSources');

  // 8) S1：保存含 Markdown 二级标题（## ）的口径正文不会被拆碎条目
  await B.h['save-faq']({ question: '多段口径测试', answer: '## 结论\n优先走主通道\n## 细节\n失败回退备用端口' });
  assert.equal(B.svc.snapshot().faqInfo.count, 2, '含二级标题的回答应完整记为 1 条口径');
});

test('PR A 回归（B1/B2/S5）：无 purpose 搜索行经 resolveSessionMeta 拦截、降级重试、编码路径与哈希梦境防饿死', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-lk-reg-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'AIHub-data');
  const normalProj = path.join(root, 'ran-normal');
  const privProj = path.join(dataDir, 'company-assistant');
  fs.mkdirSync(normalProj, { recursive: true });
  fs.mkdirSync(privProj, { recursive: true });

  // 构造 30 个 Claude 原生记忆排在前面 + 1 个编码私密 Claude 记忆 + 1 个私密哈希 Hub 梦境 + 1 个孤儿梦境 + 1 个正常哈希 Hub 梦境
  const files = [];
  for (let i = 0; i < 30; i++) {
    const dir = path.join(root, 'claude-projects', `proj-${i}`, 'memory');
    fs.mkdirSync(dir, { recursive: true });
    const fp = path.join(dir, 'MEMORY.md');
    fs.writeFileSync(fp, `普通无关记忆条目 #${i}`);
    files.push({ path: fp, label: 'MEMORY.md', group: 'Claude 原生记忆', projectIds: [] });
  }
  const encodedPrivDir = path.join(root, 'claude-projects', 'D--AIHub-data-company-assistant', 'memory');
  fs.mkdirSync(encodedPrivDir, { recursive: true });
  const encodedPrivMd = path.join(encodedPrivDir, 'MEMORY.md');
  fs.writeFileSync(encodedPrivMd, 'quantum_sync 绝密公司助理纪要内容');
  files.push({ path: encodedPrivMd, label: 'MEMORY.md', group: 'Claude 原生记忆', projectIds: [] });

  const privDreamDir = path.join(dataDir, 'memory', 'aaaaaaaaaaaaaaaaaaaaaaaa', 'versions', 'v1');
  const orphanDreamDir = path.join(dataDir, 'memory', 'bbbbbbbbbbbbbbbbbbbbbbbb', 'versions', 'v1');
  const normalDreamDir = path.join(dataDir, 'memory', 'cccccccccccccccccccccccc', 'versions', 'v1');
  fs.mkdirSync(privDreamDir, { recursive: true });
  fs.mkdirSync(orphanDreamDir, { recursive: true });
  fs.mkdirSync(normalDreamDir, { recursive: true });
  const privDreamMd = path.join(privDreamDir, 'DREAM_INDEX.md');
  const orphanDreamMd = path.join(orphanDreamDir, 'DREAM_INDEX.md');
  const normalDreamMd = path.join(normalDreamDir, 'DREAM_INDEX.md');
  fs.writeFileSync(privDreamMd, 'quantum_sync 绝密哈希梦境内容');
  fs.writeFileSync(orphanDreamMd, 'quantum_sync 孤儿梦境绝不可泄露');
  fs.writeFileSync(normalDreamMd, 'quantum_sync 正常项目梦境结论：帧同步阈值 42ms。');
  files.push(
    { path: privDreamMd, label: 'DREAM_INDEX.md', group: 'Hub 梦境', projectIds: ['p-priv'] },
    { path: orphanDreamMd, label: 'DREAM_INDEX.md', group: 'Hub 梦境', projectIds: ['p-missing'] },
    { path: normalDreamMd, label: 'DREAM_INDEX.md', group: 'Hub 梦境', projectIds: ['p-norm'] },
  );

  const metaMap = {
    'sid-priv-auto': { purpose: 'company-assistant', cwd: normalProj, title: '重命名后的普通标题' },
    'sid-hub-assist': { purpose: 'hub-assistant', cwd: normalProj, title: '普通标题2' },
    'sid-hidden': { purpose: '', cwd: normalProj, title: '普通标题3', hiddenFromSidebar: true },
    'sid-ok': { purpose: '', cwd: normalProj, title: 'quantum_sync 排查记录' },
  };
  const queries = [];
  const lk = createLocalKnowledge({
    dataDir,
    guardText: crewOutboundGuard,
    hitBlocked: () => false,
    resolveSessionMeta: id => {
      if (id === 'sid-corrupt') throw new Error('corrupt session file');
      return metaMap[id] || null;
    },
    searchSessions: async ({ query }) => {
      queries.push(query);
      // S5：首轮组合词仅命中私密/自动派发/损坏会话（且行内不含 purpose，贴合真实 session-search-query），次轮降级词命中正常会话
      if (query.includes(' ')) {
        return {
          results: [
            { hubSessionId: 'sid-priv-auto', title: '重命名后的普通标题', cwd: normalProj, answerExcerpt: 'quantum_sync 内部秘密1' },
            { hubSessionId: 'sid-hub-assist', title: '普通标题2', cwd: normalProj, answerExcerpt: 'quantum_sync 内部秘密2' },
            { hubSessionId: 'sid-hidden', title: '普通标题3', cwd: normalProj, answerExcerpt: 'quantum_sync 内部秘密3' },
            { hubSessionId: 'sid-corrupt', title: '普通标题4', cwd: normalProj, answerExcerpt: 'quantum_sync 损坏会话秘密' },
          ],
        };
      }
      return {
        results: [
          { hubSessionId: 'sid-ok', title: 'quantum_sync 排查记录', cwd: normalProj, answerExcerpt: 'quantum_sync 历史结论：改用环形缓冲。' },
        ],
      };
    },
    listMemoryFiles: async () => ({
      projects: [
        { id: 'p-priv', cwd: privProj, label: 'company-assistant' },
        { id: 'p-norm', cwd: normalProj, label: 'ran-normal' },
      ],
      files,
    }),
    logger: { warn() {} },
  });

  const res = await lk.queryAll('请问 quantum_sync 帧同步抖动怎么调？', { includeHistory: true, includeMemory: true });
  assert.ok(queries.length >= 2, 'S5：首轮全部被隐私拦截后应继续尝试降级关键词');
  assert.match(res.text, /改用环形缓冲/, '正常历史会话应命中');
  assert.match(res.text, /帧同步阈值 42ms/, 'B2：排在 30 个 Claude 记忆之后的正常 Hub 梦境绝不能被饿死');
  assert.ok(!res.text.includes('内部秘密'), 'B1：无 purpose 搜索行必须经 resolveSessionMeta 拦住所有私密/自动/隐藏会话');
  assert.ok(!res.text.includes('损坏会话秘密'), 'B1：元数据损坏时应 fail-closed');
  assert.ok(!res.text.includes('绝密公司助理纪要'), 'B2：连字符编码的 Claude 私密路径必须被拦');
  assert.ok(!res.text.includes('绝密哈希梦境'), 'B2：关联私密项目的哈希 Hub 梦境必须被拦');
  assert.ok(!res.text.includes('孤儿梦境'), 'B2：无有效关联项目的哈希 Hub 梦境应 fail-closed');
});

test('PR A 回归（B4/S3/S6）：多目录独立保底配额不饿死、超 10 目录明确报错、超时草稿提示与本地调研卡片文案', async t => {
  const { root, makeNode } = makeNet(t);
  const bigDir = path.join(root, 'big-repo');
  const secondDir = path.join(root, 'second-repo');
  fs.mkdirSync(bigDir, { recursive: true });
  fs.mkdirSync(secondDir, { recursive: true });
  for (let i = 0; i < 410; i++) {
    fs.writeFileSync(path.join(bigDir, `doc-${String(i).padStart(3, '0')}.md`), `大仓库普通文档 ${i}`);
  }
  fs.writeFileSync(path.join(secondDir, 'target.md'), 'beta_gate 超时阈值固定为 750ms。');

  const node = makeNode('丙', {
    runModel: async () => { const err = new Error('所选模型回答超时'); err.timedOut = true; throw err; },
  });
  await node.svc.ready();

  // B4a：第 1 个目录超过 400 文件时，第 2 个目录仍完整索引
  await node.h['set-settings']({ answerDirs: [bigDir, secondDir] });
  const infoRes = await node.h['material-info']();
  assert.equal(infoRes.ok, true);
  const stat2 = infoRes.info.dirs.find(d => d.path === secondDir);
  assert.ok(stat2 && stat2.count === 1, '第 1 个大目录绝不能饿死第 2 个已授权目录');

  // B4b：第 11 个唯一目录明确抛错，重复添加已有目录不误报
  const extraDirs = [bigDir, secondDir];
  for (let i = 3; i <= 11; i++) {
    const d = path.join(root, `extra-dir-${i}`);
    fs.mkdirSync(d, { recursive: true });
    extraDirs.push(d);
  }
  await node.h['set-settings']({ answerDirs: extraDirs.slice(0, 10) });
  assert.equal(node.svc.snapshot().answerDirs.length, 10);
  await node.h['set-settings']({ addAnswerDir: secondDir }); // 重复已有目录不报错
  await assert.rejects(() => node.h['set-settings']({ addAnswerDir: extraDirs[10] }), /最多同时授权 10 个资料目录/);

  // S6：lookupDraft 模型超时时给出超时原因提示而非「未配置模型」
  const { crew } = await node.h['new-crew']({ name: '超时文案组' });
  const logItems = node.svc._state().crews[0];
  assert.ok(logItems);
  const A = makeNode('丁');
  await A.svc.ready();
  const inv = await node.h.invite({ crewId: crew.id, forName: '丁' });
  await A.h.join({ text: inv.message });
  await until(() => node.svc.snapshot().crews[0].members.some(m => m.id === A.id() && m.online));
  await node.h['set-settings']({ answerDirs: [secondDir], memberRules: { [A.id()]: 'draft' } });
  const q = await A.h.ask({ crewId: crew.id, to: node.id(), text: '请问 beta_gate 超时阈值是多少？' });
  await until(async () => {
    await node.svc.pollOnce().catch(() => {});
    return node.svc.snapshot().crews[0].items.some(i => i.id === q.id && i.status === 'wait');
  });
  const looked = await node.h['lookup-draft']({ crewId: crew.id, id: q.id, includeHistory: false });
  assert.equal(looked.ok, true);
  assert.match(looked.draft, /起草模型本次超时/);
  assert.match(looked.draft, /750ms/);

  // S3：localResearch 卡片文案与外部委托清晰区分
  const reviewHtml = renderTaskTodoCardHtml({
    id: 'lr1', at: Date.now(), from: 'u1', status: 'review', localResearch: true,
    task: { title: '查资料：端口配置', mode: 'readonly' }, draft: '端口 18768',
  }, { fromNick: '甲', draftVal: '端口 18768' });
  assert.match(reviewHtml, /本地调研待审阅/);
  assert.match(reviewHtml, /确认回复原线程/);
  assert.match(reviewHtml, /取消调研/);
  assert.ok(!reviewHtml.includes('改为婉拒'));
});
