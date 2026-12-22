'use strict';
// 回归测试：回复提醒分三档（等你定 / 有结论 / 过程中），复用 core/answer-marker.js；
// 严格收敛「等你定」为三类（📌首段/待处理节明确选批、A/B/C或编号选项让用户选、进展卡待定），
// 客套式收尾提问归「有结论」；含 ≥20 正例 + ≥20 反例（取自仓库夹具、文档与真实规则）及旧会话数据兼容性测试。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isPinnedAnswer, hasPinnedLead, PIN } = require('../core/answer-marker');
const {
  replyTier,
  needsDecision,
  hasPin,
  noteReplyTier,
  clearReplyTier,
  replyAttention,
  quietUntil,
  hookTextTruncated,
  QUIET_UPGRADE_MS,
  HOOK_TEXT_CAP,
  BACKGROUND_STALE_MS,
} = require('../core/reply-attention');
const {
  applyReplyCompleted,
  clearSessionAttention,
  clearSessionCompletedUnread,
} = require('../core/session-attention-state');
const { restorePersistedAttention } = require('../core/renderer-reload-restore');
const { backgroundOf, timerOf, quotaOf } = require('../core/session-activity');
const { isUrgentNotice } = require('../core/notice-level');

test('hasPin 复用 core/answer-marker.js，且不破坏 isPinnedAnswer 原有严格口径', () => {
  assert.equal(isPinnedAnswer(`${PIN} 结论`), true);
  assert.equal(isPinnedAnswer(`> ${PIN} 引用`), false, 'isPinnedAnswer 仍严格拒绝引用前缀');
  assert.equal(hasPinnedLead(`> ${PIN} 结论`), true, 'hasPinnedLead 容忍引用前缀');
  assert.equal(hasPin(`\n\n## ${PIN} 标题结论`), true);
  assert.equal(hasPin(`- **${PIN} 列表结论**`), true);
  assert.equal(hasPin('1\n2\n3\n4\n5\n6\n📌 第六行不算开头'), false);
});

test('「等你定」正反例基准集（28 正例 + 32 反例，来自仓库夹具、文档、客套收尾与重档复审反例）：误报 0、漏报 0', () => {
  // ===== 28 条正例（必须判为 decide） =====
  const positives = [
    // 类 ①a：📌 首段明确要用户选或批
    ['P01 📌首段明确拍板', '📌 **两套侧栏视觉方案已出 mock，等你拍板选哪一套？**\n\n详细对比见下方。'],
    ['P02 📌首段审批发版', '📌 **v5.6.388 发版检查全过，请你批准是否现在合入主干并推送？**'],
    ['P03 📌首段方案二选一', '📌 改完后有两条路径，按方案 A 还是方案 B 出报告，请你定夺。'],
    ['P04 📌首段删除确认', '📌 **目标目录里发现 12 份历史产物，是否删除旧目录还是保留备份？**'],
    ['P05 📌首段回一行拍板', '📌 **三项视觉口径已列清，请回一行定一下（1 按推荐，2 改文案）。**'],
    ['P06 📌首段切通道审批', '📌 准备把这批会话是否切换到新结构化通道，需要你决定。'],
    ['P07 📌首段外发审批', '📌 本次诊断摘要约 45 KB，请你审批是否允许外发。'],
    ['P08 📌首段放大拍板', '📌 **20 拍探路对齐通过，是否放大到 100 拍继续跑？**'],

    // 类 ①b：待处理 / 待拍板 / 要你定节里明确要用户选或批
    ['P09 待你拍板节（仓库 progress-view 风格）', '📌 第一阶段核对已完成。\n\n### 待你拍板\n- 是否把经典风顶栏新增「后台 N」胶囊？'],
    ['P10 要你定节（团队汇报模板）', '1. 结论：已完成 30 条样本校准。\n5. 要你定的：是否把旧版兼容开关保留到下个大版本？'],
    ['P11 待处理节多项确认', '📌 代码已就绪。\n\n**待处理事项：**\n- 确认本周评审范围是否纳入第三方接口？\n- 确认是否覆盖目标目录现有配置？'],
    ['P12 待确认节（单行冒号）', '📌 仿真脚本已写完。\n\n待确认：评审会要用的分档门限最终定 10ms 还是 20ms？'],
    ['P13 要上级定的节（非空事项）', '1. 结论：已修复 3 处异常。\n5. 要上级定的：请审批是否立刻触发测试机打包。'],
    ['P14 需要你决定节', '📌 调研报告见附件。\n\n需要你决定：\n- 保留旧路由还是整体迁移到新反代？'],
    ['P15 待拍板节（无📌也命中）', '两份性能对比已经放到产物目录。\n\n待拍板：是否批准先合并 m2 再合 m3？'],
    ['P16 拍板项小节', '📌 测试已全部跑通。\n\n## 拍板项\n1. 是否把默认思考档位切到中档？'],

    // 类 ②：带 A/B/C 或编号选项让用户选的（含 tests/unit-resume-claims-judge.test.js 真实夹具）
    ['P17 仓库夹具：斜杠编号选项+你回1或2', '1. 继续原方案（推荐）／2. 暂停观察／你回 1 或 2 即可。'],
    ['P18 仓库夹具：圆圈选项+建议选①', '① 先合入\n② 再观察一天\n建议选 ①'],
    ['P19 仓库夹具：方案一/二+推荐方案一', '方案一：保留\n方案二：删除\n推荐方案一'],
    ['P20 仓库夹具：方案一还是方案二等你一句话', '用方案一还是方案二，等你一句话'],
    ['P21 字母选项 A/B/C + 请选', '有三种展示方式，请选一个：\nA. 行尾写「等你定」\nB. 行尾只画橙点\nC. 顶栏单开胶囊'],
    ['P22 方案 A / 方案 B + 你定', '两种实现取舍如下，由你定：\n方案 A：复用现有通知通道（推荐）\n方案 B：新建独立弹窗'],
    ['P23 行内选 A 还是 B 问句', '整理完了两份配置，这次按方案 A 还是 B 出报告？'],
    ['P24 编号多问题（core/hub-rules-default.md 模板）', '以下 2 个问题需要你拍板，回一行即可（如「1 按推荐，2 不要」）：\n1. 经典风顶栏要不要加「后台 N」？推荐加\n2. 过点未续多久翻红？推荐 10 分钟'],
    ['P25 复审补例：📌首段请决定二选一', '📌 请决定是现在发布还是明天发布？'],
    ['P26 复审补例：独立请拍板行', '📌 已完成评估。\n\n请拍板：现在发布还是推迟一天？'],
    ['P27 复审补例：无标点列表字母选项', '📌 请在以下两个方案里选一个。\n- A 保留旧版\n- B 切换新版'],
    ['P28 复审补例：铃铛前缀待处理节+嵌套选项', '📌 评估完成。\n\n**🔔 待处理**\n- 发布时机：请选择一个。\n  - A 今天发（推荐）\n  - B 明天发'],
  ];

  // ===== 32 条反例（绝不能误判为 decide） =====
  const negatives = [
    // 重档复审补入反例（客套收尾配编号、过去态描述、普通引文、非选型动词）
    ['N27 复审反例：编号汇报+如有问题请回复', '📌 已修好登录问题。\n\n1. 修复了 token 刷新逻辑\n2. 补了单测\n\n如有问题请回复。'],
    ['N28 复审反例：已按你选的方案发布+编号', '📌 已按你选的方案发布。\n1. 已打包\n2. 已验证'],
    ['N29 复审反例：已按你选的方案完成+编号+客套', '📌 我已按你选的方案完成。\n1. 完成开发\n2. 通过回归\n需要我继续吗？'],
    ['N30 复审反例：已验证是否启用缓存不需调整', '📌 已验证是否启用缓存，不需要调整。'],
    ['N31 复审反例：普通引文里的选A还是B', '📌 检查完成。\n\n> 原问题：选 A 还是 B？'],
    ['N32 复审反例：你定义的接口+看你安排', '📌 已按你定义的接口改完。\n1. 补了参数校验\n2. 跑通了回归\n后续看你安排。'],
    // 公司模型常见客套式收尾提问（最高频误报源）
    ['N01 客套收尾：需要我继续吗', '📌 **已修复登录态丢失问题并通过单测。**\n\n改了 2 个文件，详细见 diff。需要我继续吗？'],
    ['N02 客套收尾：请确认是否需要调整', '📌 **重构已完成，33 条单测全部通过。**\n\n请确认是否需要调整。'],
    ['N03 客套收尾：如有需要请随时告诉我', '📌 **接口文档已同步更新到 docs/API.md。**\n\n如有其他需要请随时告诉我。'],
    ['N04 客套收尾：要不要我帮你顺手…', '📌 **日志清理脚本已提交。**\n\n要不要我帮你顺手把旧日志也归档一下？'],
    ['N05 客套收尾：请确认有无遗漏', '📌 **本周周报草稿已整理完毕。**\n\n以上是全部要点，请确认有无遗漏。'],
    ['N06 客套收尾：还有其他需要吗', '📌 **报错校准表已生成。**\n\n目前所有样本均已核对，还有其他需要吗？'],
    ['N07 客套收尾：请确认是否满意', '📌 **页面样式已按清爽风格微调完成。**\n\n请确认是否满意或是否需要进一步优化。'],
    ['N08 客套收尾出现在 📌 首段', '📌 **已改完样式并完成截图验证，请确认是否需要调整。**'],
    ['N09 客套收尾：需要我进一步排查吗', '📌 **已定位到 503 来自上游超时。**\n\n需要我进一步排查其他节点吗？'],
    ['N10 客套收尾：请查收确认没问题', '📌 **代码已合入测试分支，请确认没问题。**'],

    // 仓库文档/夹具真实普通回复（含 hub-rules-default.md 示范、answers-only、ui-overlay-scan 等）
    ['N11 hub-rules-default.md 完整咨询示范（含 1/2/3 与 ①/② 下一步）',
      '📌 **建议先不改原生 App，继续用网页版，先接推送服务。**\n\n1. **漏消息靠推送就能解决**：锁屏 10 分钟发 10 条全收到。\n2. **原生要维护两套代码**：每加功能改两遍。\n3. **体验差距主要在启动速度**：加缓存压到 1.5 秒。\n\n下一步：\n- ① 推荐：先接推送，约半天。\n- ② 可选：做启动缓存。\n\n**白话解读：** 漏消息问题不用换 App 就能解决。'],
    ['N12 e2e-20261216-ui-overlay-scan.js 真实夹具',
      '📌 **收到，我是小助理。**\n\n这条设定我已经记到长期记忆里了，以后每个会话都会沿用。有活儿直接说，代码、文件、命令都能上手。\n\n**白话解读：** 先自我介绍一句，顺手把称呼存进了记忆。'],
    ['N13 unit-resume-claims-judge.test.js：改了 3 个文件编号清单', '改了 3 个文件：\n1. a.js\n2. b.js\n3. c.js\n全部通过。'],
    ['N14 unit-resume-claims-judge.test.js：普通收尾', '测试全过，已提交 1e53b85d。'],
    ['N15 unit-answers-only.test.js：巡检正常', '📌 **巡检正常**：第 100 步已完成，等待下一轮。'],
    ['N16 unit-answers-only.test.js：普通过程汇报', '正在上传数据包到云端，完成后继续汇报。'],
    ['N17 交付汇报检查顺序（含编号步骤）', '📌 **功能已交付。**\n\n检查顺序：\n1. 打开侧栏查看报错行\n2. 悬停 0.3 秒确认原因\n3. 点击重连验证恢复'],

    // 否定句 / 「要你定：无」 / 正文非拍板处的普通「确认」字眼
    ['N18 团队 7 行汇报：要上级定的：无', '1. 结论：全量单测已通过。\n2. 改了什么：修了 2 处边界。\n5. 要上级定的：无。\n6. 分支：feat/test'],
    ['N19 待处理：暂无', '📌 报错表已更新。\n\n待处理：暂无。'],
    ['N20 否定句：没有新的事要你拍板', '📌 进度正常，目前没有新的事要你拍板，我继续跑下一批回归。'],
    ['N21 否定句：无需你确认', '📌 这次只改了单测，无需你确认，已自动跑完验证。'],
    ['N22 正文中段普通技术说明含「请确认」', '📌 **环境诊断完成。**\n\n排查日志发现脚本里有一句注释写着「运行前请确认 Node 版本为 22+」，其余一切正常。'],
    ['N23 代码围栏里出现拍板与选项字样', '📌 **已更新正则测试夹具。**\n\n```md\n待你拍板：\nA. 方案一\nB. 方案二\n请选一个\n```'],
    ['N24 工具引用行里出现确认字样', '> 工具 · 请确认输出目录\n一切正常，已完成打包。'],
    ['N25 纯静默暗号', '[[hub:no-update]]'],
    ['N26 转述他人聊天记录（reskin-ui-data.js 风格）', '📌 **今日摘要已整理。**\n\n群里提到的事项：\n- 会议时间定在明天上午 10:00\n- 周五前同步对比数据'],
  ];

  assert.ok(positives.length >= 20, `正例须 ≥20 条，当前 ${positives.length}`);
  assert.ok(negatives.length >= 20, `反例须 ≥20 条，当前 ${negatives.length}`);

  const falseNegatives = [];
  for (const [label, text] of positives) {
    if (replyTier(text).tier !== 'decide') falseNegatives.push(label);
  }
  const falsePositives = [];
  for (const [label, text] of negatives) {
    if (replyTier(text).tier === 'decide') falsePositives.push(label);
  }

  assert.equal(falseNegatives.length, 0, `漏报 ${falseNegatives.length} 条：${falseNegatives.join('、')}`);
  assert.equal(falsePositives.length, 0, `误报 ${falsePositives.length} 条：${falsePositives.join('、')}`);

  // 确认客套式收尾带 📌 归「有结论」（result），而不是静音（progress）
  assert.equal(replyTier(negatives[0][1]).tier, 'result', '客套收尾 + 📌 应归有结论');
  assert.equal(replyTier(negatives[1][1]).tier, 'result', '请确认是否需要调整 + 📌 应归有结论');
});

test('hookTextTruncated 识别 Stop hook 截断上限', () => {
  assert.equal(hookTextTruncated(''), true);
  assert.equal(hookTextTruncated('短回复'), false);
  assert.equal(hookTextTruncated('a'.repeat(HOOK_TEXT_CAP)), true);
  assert.equal(hookTextTruncated('中'.repeat(HOOK_TEXT_CAP - 1)), true);
});

test('未读期间档位只升不降，已读清档位但保留 replyEverPinned', () => {
  const t0 = 1_700_000_000_000;
  const s = { id: 's1', kind: 'codeagent', status: 'idle', unreadCount: 1, replyReady: true };

  noteReplyTier(s, '📌 第一轮有结论。', t0);
  assert.equal(s.replyEverPinned, true);
  assert.equal(s.replyTier, 'result');
  assert.equal(s.replyTierAt, t0);

  const kept = noteReplyTier(s, '后台仍在跑，稍等。', t0 + 10_000);
  assert.equal(kept.kept, true);
  assert.equal(s.replyTier, 'result');
  assert.equal(s.replyTierAt, t0);

  assert.equal(noteReplyTier(s, '[[hub:no-update]]', t0 + 20_000, { silent: true }), null);
  assert.equal(s.replyTier, 'result');

  noteReplyTier(s, '📌 **两套方案已就绪，等你拍板选 A 还是 B？**', t0 + 30_000);
  assert.equal(s.replyTier, 'decide');
  assert.equal(s.replyTierAt, t0 + 30_000);

  assert.equal(clearSessionCompletedUnread(s), true);
  assert.equal(s.replyTier, null);
  assert.equal(s.replyTierAt, null);
  assert.equal(s.replyEverPinned, true);

  const s2 = { id: 's2', kind: 'codeagent', status: 'idle' };
  noteReplyTier(s2, '📌 当场看完。', t0, { seen: true });
  assert.equal(s2.replyEverPinned, true);
  assert.equal(s2.replyTier, null);
});

test('防漏策略：没用过 📌 的普通会话保持原有提醒；用过 📌 后过程静音 30 分钟且无后台时自动升有结论', () => {
  const t0 = 1_700_000_000_000;

  const plain = { id: 'plain', kind: 'codeagent', status: 'idle', unreadCount: 1, replyReady: true };
  noteReplyTier(plain, '已经把接口改好了，请查收。', t0);
  assert.equal(plain.replyEverPinned, undefined);
  assert.equal(replyAttention(plain, { now: t0 + 1000 }), null);

  noteReplyTier(plain, '以下两个方案等你拍板：\nA. 保留旧接口\nB. 直接替换', t0 + 2000);
  assert.equal(replyAttention(plain, { now: t0 + 3000 }), 'decide');

  const pinned = { id: 'pinned', kind: 'codeagent', status: 'idle', replyEverPinned: true, unreadCount: 1, replyReady: true };
  noteReplyTier(pinned, '正在核对，稍后回传。', t0);
  assert.equal(replyAttention(pinned, { now: t0 + 5 * 60_000 }), 'quiet');
  assert.equal(quietUntil(pinned), t0 + QUIET_UPGRADE_MS);
  assert.equal(replyAttention(pinned, { now: t0 + QUIET_UPGRADE_MS }), 'result');

  const withBg = {
    id: 'bg-session',
    kind: 'codeagent',
    codeagentRunMode: 'serve',
    runtimeBackend: 'acp',
    status: 'idle',
    replyEverPinned: true,
    unreadCount: 1,
    replyReady: true,
    nativeRuntime: {
      state: 'completed',
      connection: 'connected',
      background: { since: t0, tasks: [{ id: 'bg1', type: 'local_bash', description: 'npm test', startedAt: t0 }] },
    },
  };
  noteReplyTier(withBg, '后台单测已启动，跑完自动汇报。', t0);
  assert.equal(replyAttention(withBg, { now: t0 + 45 * 60_000 }), 'quiet', '后台还在跑，45 分钟仍静音');
  assert.equal(replyAttention(withBg, { now: t0 + BACKGROUND_STALE_MS + 60_000 }), 'result', '后台超 6 小时失效后升为有结论');
});

test('用户开了静音（notifyMode=off）时，等你定回复不标 1 级紧急、绝不绕过静音', () => {
  // 默认回复完成提醒按 2 级（非 isUrgentNotice），在 notifyMode === 'off' 时由现有主进程与桌宠路由一律静音
  const decidePayload = { sessionId: 's1', kind: 'codeagent', title: '【等你定】评审', body: '选 A 还是 B？', noticeLevel: 2 };
  assert.equal(isUrgentNotice(decidePayload), false, '等你定回复不得提升为绕过静音的 1 级紧急提醒');
});

test('旧会话数据兼容：缺少 replyTier/replyTierAt/replyEverPinned/background/scheduledWakeup 等新字段时行为与旧版完全一致', () => {
  // 1. 旧版落盘会话对象（完全不含新字段）
  const legacySession = {
    id: 'legacy-1',
    kind: 'codeagent',
    status: 'idle',
    unreadCount: 2,
    attentionState: 'reply-ready',
    replyReady: true,
    replyReadyText: '旧版已答完的回复',
    lastCompletedAt: 1_700_000_000_000,
    nativeRuntime: { state: 'completed', connection: 'connected' },
  };
  assert.equal(replyAttention(legacySession), null, '旧会话无新字段时返回 null，沿用原有提醒口径');
  assert.equal(quietUntil(legacySession), 0);
  assert.equal(backgroundOf(legacySession, { state: 'completed' }), null);
  assert.equal(timerOf(legacySession), null);
  assert.equal(quotaOf(legacySession, { state: 'completed' }), null);

  // 2. 重载恢复旧版 meta（无新字段）不注入垃圾值、照常恢复旧未读与 replyReady
  const liveAfterReload = { id: 'legacy-2', kind: 'codeagent', status: 'idle', unreadCount: 0 };
  const legacyMeta = {
    unreadCount: 1,
    attentionState: 'reply-ready',
    replyReady: true,
    replyReadyText: '旧版未读',
    lastCompletedAt: 1_700_000_000_000,
  };
  assert.equal(restorePersistedAttention(liveAfterReload, legacyMeta), true);
  assert.equal(liveAfterReload.unreadCount, 1);
  assert.equal(liveAfterReload.replyReady, true);
  assert.equal(liveAfterReload.replyTier, undefined);
  assert.equal(liveAfterReload.replyEverPinned, undefined);

  // 3. session-store 落盘再读回旧结构，不抛错且补齐安全默认值
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-legacy-store-'));
  const prevDataDir = process.env.CLAUDE_HUB_DATA_DIR;
  try {
    process.env.CLAUDE_HUB_DATA_DIR = tmpDir;
    delete require.cache[require.resolve('../core/session-store')];
    const store = require('../core/session-store');
    store.saveSessionFile('legacy-3', {
      title: '旧会话',
      kind: 'codeagent',
      unreadCount: 1,
      attentionState: 'reply-ready',
      replyReady: true,
      replyReadyText: '旧内容',
    });
    const loaded = store.loadSessionFile('legacy-3');
    assert.equal(loaded.unreadCount, 1);
    assert.equal(loaded.replyReady, true);
    assert.equal(loaded.replyTier, null);
    assert.equal(loaded.replyTierAt, null);
    assert.equal(loaded.replyEverPinned, false);
    assert.equal(replyAttention(loaded), null, '旧会话经 store 读写后仍走原口径');
  } finally {
    if (prevDataDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = prevDataDir;
    delete require.cache[require.resolve('../core/session-store')];
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  // 4. 类别 ③：进展卡 window.__progressBadgeFor(id).cls === 'decide' 仍直接算 decide
  const prevWindow = globalThis.window;
  try {
    globalThis.window = {
      __progressBadgeFor: id => (id === 'lead-1' ? { cls: 'decide', label: '待定' } : null),
    };
    assert.equal(replyAttention({ id: 'lead-1', kind: 'codeagent', status: 'idle' }), 'decide');
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }

  // 5. clearSessionAttention({ clearUnread: true }) 对旧会话和带档位会话都安全
  const withTier = { id: 's-clear', kind: 'codeagent', status: 'idle', replyEverPinned: true };
  applyReplyCompleted(withTier, { completedAt: 123500, text: '回复', seenByUser: false });
  noteReplyTier(withTier, '📌 **等你拍板选 A 还是 B？**', 123500);
  assert.equal(clearSessionAttention(withTier, { clearUnread: true }), true);
  assert.equal(withTier.replyTier, null);
  assert.equal(withTier.replyEverPinned, true);
});

test('重档复审回归：主进程缺字段落盘不覆盖提醒档位、有未读重载不丢档位、空未读 clearSessionCompletedUnread 不虚报', () => {
  // 1. session-store 主进程缺字段写盘保留已存 replyTier/replyEverPinned；显式 null 才清档位
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tier-persist-'));
  const prevDataDir = process.env.CLAUDE_HUB_DATA_DIR;
  try {
    process.env.CLAUDE_HUB_DATA_DIR = tmpDir;
    delete require.cache[require.resolve('../core/session-store')];
    const store = require('../core/session-store');
    store.saveSessionFile('s-persist', {
      title: '测试会话', kind: 'codeagent', unreadCount: 1,
      attentionState: 'reply-ready', replyReady: true,
      replyTier: 'decide', replyTierAt: 1_700_000_000_000, replyEverPinned: true,
    });
    // 模拟主进程 sessionManager.getSession() 回写：对象里不含 replyTier/replyTierAt/replyEverPinned 三字段
    store.saveSessionFile('s-persist', {
      title: '测试会话（主进程更新标题）', kind: 'codeagent', unreadCount: 1,
      attentionState: 'reply-ready', replyReady: true,
    });
    const afterMainSave = store.loadSessionFile('s-persist');
    assert.equal(afterMainSave.replyTier, 'decide', '主进程缺字段写盘不得冲掉 decide');
    assert.equal(afterMainSave.replyTierAt, 1_700_000_000_000);
    assert.equal(afterMainSave.replyEverPinned, true, '主进程缺字段写盘不得冲掉 replyEverPinned');

    // 显式传 undefined 同样视为未提供，不得冲掉已有档位
    store.saveSessionFile('s-persist', {
      title: '测试会话（undefined 边界）', kind: 'codeagent', unreadCount: 1,
      attentionState: 'reply-ready', replyReady: true,
      replyTier: undefined, replyTierAt: undefined,
    });
    const afterUndefined = store.loadSessionFile('s-persist');
    assert.equal(afterUndefined.replyTier, 'decide', '显式 undefined 不得冲掉 decide');
    assert.equal(afterUndefined.replyTierAt, 1_700_000_000_000);

    // 界面侧显式已读清零（显式传 null）才清空 replyTier，但 replyEverPinned 仍单向保留
    store.saveSessionFile('s-persist', {
      title: '测试会话', kind: 'codeagent', unreadCount: 0,
      attentionState: 'none', replyReady: false,
      replyTier: null, replyTierAt: null, replyEverPinned: false,
    });
    const afterClear = store.loadSessionFile('s-persist');
    assert.equal(afterClear.replyTier, null);
    assert.equal(afterClear.replyTierAt, null);
    assert.equal(afterClear.replyEverPinned, true, 'replyEverPinned 单向累积不回退');
  } finally {
    if (prevDataDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = prevDataDir;
    delete require.cache[require.resolve('../core/session-store')];
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  // 2. 重载恢复：attentionState 已清但仍有 unreadCount=2 时，replyTier 不丢失
  const reloaded = { id: 's-reload', kind: 'codeagent', status: 'idle', unreadCount: 0 };
  const persistedMeta = {
    unreadCount: 2, attentionState: 'none', replyReady: false, needsUserInput: false,
    replyTier: 'decide', replyTierAt: 1_700_000_000_500, replyEverPinned: true,
    lastCompletedAt: 1_700_000_000_500,
  };
  assert.equal(restorePersistedAttention(reloaded, persistedMeta), true);
  assert.equal(reloaded.unreadCount, 2);
  assert.equal(reloaded.replyTier, 'decide', '仍有未读计数时重载必须接回 replyTier');
  assert.equal(reloaded.replyTierAt, 1_700_000_000_500);
  assert.equal(reloaded.replyEverPinned, true);

  // 3. clearSessionCompletedUnread：无未读计数且非 reply-ready 时清掉残留档位但返回 false，不虚报已清数
  const staleTierOnly = { id: 's-stale', unreadCount: 0, attentionState: 'none', replyReady: false, replyTier: 'result', replyTierAt: 100 };
  assert.equal(clearSessionCompletedUnread(staleTierOnly), false);
  assert.equal(staleTierOnly.replyTier, null);
});

test('重档复审回归（真实 renderer 函数）：长回复超过 1200 字时两种到达顺序都能补判「等你定」，单后台 shell 维持基线且受 6h 上限约束', () => {
  const vm = require('node:vm');
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  const extractFn = (name) => {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `renderer.js 应包含 ${name}`);
    let parenDepth = 0;
    let bodyStart = -1;
    for (let i = src.indexOf('(', start); i < src.length; i += 1) {
      if (src[i] === '(') parenDepth += 1;
      else if (src[i] === ')') {
        parenDepth -= 1;
        if (parenDepth === 0) { bodyStart = src.indexOf('{', i); break; }
      }
    }
    assert.ok(bodyStart >= 0, `${name} 缺少函数体`);
    let depth = 0;
    for (let i = bodyStart; i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') {
        depth -= 1;
        if (depth === 0) return src.slice(start, i + 1);
      }
    }
    throw new Error(`无法提取 ${name}`);
  };
  const slice = [
    extractFn('stampClaudeBackgroundTasks'),
    extractFn('activeClaudeBackgroundTasks'),
    extractFn('claudeBackgroundKeepsRunning'),
    extractFn('onReplyCompleteFromTranscriptEvent'),
    extractFn('onReplyCompleteFromHook'),
  ].join('\n\n');

  const sessions = new Map();
  const observed = [];
  const ctx = {
    sessions,
    activeSessionId: 'other-session',
    document: { hasFocus: () => false },
    _lastWindowFocusAt: 0,
    BACKGROUND_STALE_MS,
    RUNTIME_COMPLETED: 'completed',
    RUNTIME_RUNNING: 'running',
    RUNTIME_WAITING: 'waiting',
    CONFIDENCE_AUTHORITATIVE: 'authoritative',
    CONFIDENCE_STRONG: 'strong',
    isClaudeRuntimeSession: () => true,
    isTranscriptCliKind: () => false,
    isKimiCliKind: () => false,
    isStructuredBackend: () => false,
    buildReplyReadyPreview: (t, fb) => String(t || fb).slice(0, 120),
    cardWorkingLabel: () => 'Claude',
    normalizeEventTime: (v, fb) => Number(v) || fb,
    hasPin,
    noteReplyTier,
    hookTextTruncated,
    applyReplyCompleted,
    sessionHasCompletedUnread: require('../core/session-attention-state').sessionHasCompletedUnread,
    disarmPtyBurstFallback: () => {},
    clearSessionConnectionIssue: () => {},
    recordSessionArtifacts: () => {},
    observeSessionRuntime: (_s, obs) => { observed.push(obs); },
    _updateStreamingIndicator: () => {},
    updateFloatingBarState: () => {},
    scheduleSessionListRender: () => {},
    schedulePersist: () => {},
    readTerminalPreview: () => {},
    isWaitingForUser: () => ({ waiting: false, text: '', reason: null }),
    extractTailLines: () => [],
    terminalActivityMonitor: null,
    ptyTurnClosedAuthoritatively: () => false,
    scheduleClaudeStopHookResolution: () => {},
    Date,
    Map,
    Number,
    String,
    Array,
    Math,
  };
  vm.runInNewContext(slice, ctx);

  const longFull = `📌 评估完成。\n\n${'详细分析正文。'.repeat(260)}\n\n**🔔 待处理**\n- 发布时机：请选择一个。\n  - A 今天发（推荐）\n  - B 明天发`;
  const truncatedHook = Array.from(longFull).slice(0, 1200).join('');
  assert.equal(hookTextTruncated(truncatedHook), true);
  assert.equal(replyTier(truncatedHook, { truncated: true }).tier, 'result', '截断文本仅能先判有结论');
  assert.equal(replyTier(longFull, { truncated: false }).tier, 'decide', '完整正文尾部含待处理拍板');

  // 顺序 A：Stop hook 先到（截断），完整 transcript 后到 → 自动升成 decide 且未读数保持 1
  const t0 = Date.now();
  const sA = { id: 'sA', kind: 'claude', status: 'running', unreadCount: 0 };
  sessions.set('sA', sA);
  ctx.onReplyCompleteFromHook('sA', t0, { lastAssistantMessage: truncatedHook, backgroundTasks: [] });
  assert.equal(sA.replyTier, 'result');
  assert.equal(sA.unreadCount, 1);
  ctx.onReplyCompleteFromTranscriptEvent({ hubSessionId: 'sA', kind: 'claude', text: longFull, completedAt: t0 + 500, turnId: 't1' });
  assert.equal(sA.replyTier, 'decide', '顺序 A：完整 transcript 到达后自动补判 decide');
  assert.equal(sA.unreadCount, 1, '顺序 A：不得重复累加未读数');

  // 顺序 B：完整 transcript 先到，Stop hook 后到（截断） → 直接命中 decide 且未读数为 1
  const sB = { id: 'sB', kind: 'claude', status: 'running', unreadCount: 0 };
  sessions.set('sB', sB);
  ctx.onReplyCompleteFromTranscriptEvent({ hubSessionId: 'sB', kind: 'claude', text: longFull, completedAt: t0, turnId: 't2' });
  ctx.onReplyCompleteFromHook('sB', t0 + 400, { lastAssistantMessage: truncatedHook, backgroundTasks: [] });
  assert.equal(sB.replyTier, 'decide', '顺序 B：Stop hook 复用已到完整正文直接判 decide');
  assert.equal(sB.unreadCount, 1, '顺序 B：未读数为 1');

  // 已读保护：用户正在看时（seenByUser=true），后到 transcript 不得复活已读档位
  ctx.activeSessionId = 'sC';
  ctx.document = { hasFocus: () => true };
  const sC = { id: 'sC', kind: 'claude', status: 'running', unreadCount: 0 };
  sessions.set('sC', sC);
  ctx.onReplyCompleteFromHook('sC', t0, { lastAssistantMessage: truncatedHook, backgroundTasks: [] });
  assert.equal(sC.replyTier, null);
  ctx.onReplyCompleteFromTranscriptEvent({ hubSessionId: 'sC', kind: 'claude', text: longFull, completedAt: t0 + 300, turnId: 't3' });
  assert.equal(sC.replyTier, null, '已读回复不得被后到 transcript 复活');

  // 后台任务基线口径 + 6h 过期：单个 shell 不挡收尾；双 shell 或 subagent 6h 内挡收尾、超 6h 释放
  assert.equal(ctx.claudeBackgroundKeepsRunning([{ id: 'sh1', type: 'shell', status: 'running', description: 'npm test', startedAt: t0 }], t0 + 1000), false, '单个后台 shell 保持基线不挡收尾');
  assert.equal(ctx.claudeBackgroundKeepsRunning([{ id: 'ag1', type: 'local_agent', status: 'running', description: '子任务', startedAt: t0 }], t0 + 1000), true, '非 shell 后台任务 6h 内挡收尾');
  assert.equal(ctx.claudeBackgroundKeepsRunning([{ id: 'ag1', type: 'local_agent', status: 'running', description: '子任务', startedAt: t0 }], t0 + BACKGROUND_STALE_MS + 1000), false, '超 6h 自动过期不再永久粘连运行中');

  // 复审 r2：跨回合清空 _claudeBackgroundTasks 后再收到同 id 缺 startedAt 的任务，仍按首次观察时间在 6h 准确过期
  const firstSeenMap = new Map();
  const round1 = ctx.stampClaudeBackgroundTasks([{ id: 'ag-cross', type: 'local_agent', status: 'running', description: '长任务' }], [], t0, firstSeenMap);
  assert.equal(round1[0].startedAt, t0);
  // 模拟第 5h59m 用户提交新问题清空了 _claudeBackgroundTasks，随后 Stop 再次带回同 id 缺 startedAt 的任务
  const round2 = ctx.stampClaudeBackgroundTasks([{ id: 'ag-cross', type: 'local_agent', status: 'running', description: '长任务' }], [], t0 + BACKGROUND_STALE_MS - 60_000, firstSeenMap);
  assert.equal(round2[0].startedAt, t0, '跨回合仍沿用首次观察时间，不重置 6h 计时');
  assert.equal(ctx.claudeBackgroundKeepsRunning(round2, t0 + BACKGROUND_STALE_MS + 1000), false, '首次观察后 6h1s 准确释放');
  // 任务显式终态后释放 firstSeenMap 记录
  ctx.stampClaudeBackgroundTasks([{ id: 'ag-cross', type: 'local_agent', status: 'completed', description: '长任务' }], round2, t0 + BACKGROUND_STALE_MS + 2000, firstSeenMap);
  assert.equal(firstSeenMap.has('ag-cross'), false, '任务明确结束后清理首次观察缓存');
});
