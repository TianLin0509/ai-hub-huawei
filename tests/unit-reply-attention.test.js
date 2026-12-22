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

test('F2 与 F3 实测泛化回归：编号追问后置提示、带推荐标记的备选方案、正文阻塞缺信息、结构化 JSON/日志防误报（每项正反例 ≥3 条）', () => {
  const mustDecide = [
    // F2-a：编号追问 + 后置回复提示（多种换说法）
    ['F2a-P1 后置告诉我', '📌 **定位到两处待确认环境差异。**\n\n1. 旧目录里的历史备份还要保留吗？\n2. 目标盘空间是否允许放宽到 20GB？\n把这两项告诉我，我再执行清理脚本。'],
    ['F2a-P2 后置发我+括号补充', '📌 **上线前有两点需要核对。**\n\n1. 灰度比例先开一成还是两成？（默认一成较稳）\n2. 通知渠道是否同步发到值班群？\n确认上面两条后发我，我马上安排。'],
    ['F2a-P3 前置先确认+编号问句', '📌 **部署脚本已生成。**\n\n先确认一下下面两点：\n1. 新老配置是否并行保留一周？\n2. 夜间定时任务要不要暂停？'],
    ['F2a-P4 后置逐条回复我', '📌 **排查完毕，执行前差两个口径。**\n\n1. 超时报错是否计入重试配额？\n2. 失败快照需要保留几天？\n麻烦回复我上面两个问题。'],
    ['F2a-P5 复审r2：前置告诉我', '📌 **执行前缺两项输入。**\n\n麻烦把下面两项告诉我：\n1. 目标分支是哪个？\n2. 发布窗口几点？'],
    ['F2a-P6 复审r2：都无法自行决定/都未定', '📌 **还有两项未拍板。**\n\n下面两个问题我都无法自行决定，请你回答：\n1. 是否保留旧目录？\n2. 是否自动清理缓存？'],
    ['F2a-P7 复审r2：以下两点都未定', '📌 **配置核对暂停。**\n\n以下两点都未定，需要你回答：\n1. 重试上限设 3 次还是 5 次？\n2. 告警阈值要不要放宽？'],

    // F2-b：非被动清单的多选备选方案标「推荐」（多种换说法）
    ['F2b-P1 行内推荐①', '📌 **已整理两种兼容方案。**\n\n建议路径（推荐①）：① 在现有入口加兼容开关；② 或由上层代理做转发。'],
    ['F2b-P2 两种方式+加粗推荐', '📌 **故障已复现，有两种修复方式：**\n\n1. **推荐**：只回退异常提交并补单测\n2. 重构整条事件分发链'],
    ['F2b-P3 圆圈备选+推荐标签', '📌 **数据迁移给出两条路径：**\n\n- ① **推荐**：直接复用现有索引表\n- ② 备选：重建分库并全量回填'],
    ['F2b-P4 推荐方案字母', '📌 **并发限流提供三种方案（推荐方案 B）：**\n\nA. 固定时间窗\nB. 滑动令牌桶\nC. 动态背压队列'],

    // F2-c：正文明确卡住等待用户提供缺失信息/授权才能继续（多种换说法）
    ['F2c-P1 缺少配置+现在做不了', '📌 **连接初始化失败。**\n\n工具尚未完成认证配置（需要你提供网关地址和项目标识），目前没法继续执行拉取，提供后我马上接着跑。'],
    ['F2c-P2 无权限+待你授权后继续', '📌 **构建产物已就绪。**\n\n当前环境暂无发布仓库写权限，暂时无法推送，需要你授权后我再继续提交。'],
    ['F2c-P3 把参数发我才能判断', '📌 **日志样本已解析完成。**\n\n把目标分支名和发布窗口发我，我才能判断要合到哪一班车。'],
    ['F2c-P4 烦请告知+卡在这里', '📌 **脚本参数校验未通过。**\n\n现在卡在缺少上游接口地址，烦请你告知测试环境入口，告知后我立刻重跑验证。'],
    ['F2c-P5 复审中危1：无「你」的请提供+无法继续', '📌 **环境检查中断。**\n\n当前缺少网关地址，无法继续执行，请提供网关地址和项目标识。'],
    ['F2c-P6 复审r2：同行分号带如果有问题不丢弃主请求', '📌 **初始化中断。**\n\n当前缺少网关地址，无法继续执行，请提供网关地址；如果有问题我再排查。'],
    ['F2c-P7 复审r2：若再拖会错过班车+请你授权', '📌 **合车前需要放行。**\n\n若再拖会错过班车，目前无法继续推进，请你授权。'],

    // F3 正例：真实同行多选项（斜杠/分号/冒号分隔，含方括号中文标签前缀）仍准确命中 decide
    ['F3-P1 斜杠分隔数字选项+回编号', '📌 两条路线已备好：1. 先发灰度包／2. 直接全量发／你回 1 或 2 即可。'],
    ['F3-P2 分号分隔字母选项+请选', '📌 风格口径请选一个：A: 经典双行；B: 清爽单行；C: 仅显示计数。'],
    ['F3-P3 冒号加圆圈同行选项+建议选', '📌 两种重试策略供定夺：① 指数退避；② 固定 30 秒间隔，建议选 ①。'],
    ['F3-P4 方括号中文前缀同行选项', '[待定] 请选其一：A: 保留旧缓存；B: 重建新索引'],
  ];

  const mustNotDecide = [
    // F2-a 反例：FAQ 问答、已完成核对、仅一条客套问句、复审中危3已排除
    ['F2a-N1 编号 FAQ 自问自答', '📌 **常见问题说明如下。**\n\n1. 为什么启动变慢？因为首次建索引需要扫描缓存。\n2. 怎么清理旧日志？运行维护脚本即可。\n以上供参考。'],
    ['F2a-N2 过去态已确认无需回答', '📌 **两项检查均已完结。**\n\n已确认以上问题，无需回答：\n1. 端口是否冲突？\n2. 证书是否过期？'],
    ['F2a-N3 客套收尾配编号清单', '📌 **修复已完成。**\n\n1. 调整了重试退避间隔\n2. 补齐了超时日志\n如需进一步优化请告知，随时告诉我。'],
    ['F2a-N4 复审中危3：以上问题均已排除', '📌 **巡检核对结束。**\n\n1. 端口是否冲突？\n2. 证书是否过期？\n以上问题均已排除。'],

    // F2-b 反例：被动清单下一步、顺序步骤、已拍板采用、复审中危2用法说明与同行下一步
    ['F2b-N1 下一步建议含推荐', '📌 **核心功能已跑通。**\n\n**下一步建议（按推荐顺序）：**\n1. 推荐：先在测试机跑一轮冒烟\n2. 观察半小时无报错再合车'],
    ['F2b-N2 顺序步骤1先2再', '📌 **环境恢复做法如下：**\n\n两种工具配合方式：\n1. 推荐：先用诊断脚本导出快照\n2. 然后重启后台监听进程'],
    ['F2b-N3 已采用某方案陈述', '📌 **本次重构已落地。**\n\n已采用方案一（推荐），未引入额外依赖：\n1. 方案一（推荐）：复用本地缓存\n2. 方案二：外接独立存储'],
    ['F2b-N4 复审中危2：启动方式用法说明', '📌 **本地运行指南。**\n\n启动方式有两种：\n1. 命令行启动（推荐）\n2. 双击桌面图标'],
    ['F2b-N5 复审中危2：本次采用了第一种', '📌 **架构选型结论。**\n\n对比了两种方案，本次采用了第一种：\n1. 方案一（推荐）：单库读写\n2. 方案二：分片落盘'],
    ['F2b-N6 复审中危2：同行下一步建议①②', '📌 **本轮改动已合入。**\n\n下一步建议 ① 补充单测；② 观察一天日志。'],

    // F2-c 反例：普通使用说明、已提供、否定不需要提供、复审中危1条件客套与远距非相邻
    ['F2c-N1 普通接入说明无阻塞', '📌 **接入文档已更新。**\n\n首次部署时需要你提供应用密钥，配置完成后后台服务会自动定时同步。'],
    ['F2c-N2 否定无需提供', '📌 **环境检测全部通过。**\n\n本轮直接复用已有配置，不需要你提供额外凭据，目前正常推进中。'],
    ['F2c-N3 过去态已按你提供的完成', '📌 **构建已顺利完成。**\n\n已按你提供的参数打包并核验哈希，现在一切正常。'],
    ['F2c-N4 复审中危1：如果之后仍出现条件客套', '📌 修复已完成。\n\n如果之后仍出现，请把日志发我，我再看。'],
    ['F2c-N4b 复审r3：如果仍然出现条件客套', '📌 修复已完成。\n\n如果仍然出现，请把日志发我，我再看。'],
    ['F2c-N4c 复审r3：如果还是不行条件客套', '📌 修复已完成。\n\n如果还是不行，请把日志发我，我再看。'],
    ['F2c-N5 复审中危1：前文无法复现与文末隔段发日志', '📌 **排查完毕。**\n\n该偶发超时目前无法复现。\n已补充埋点记录耗时。\n其余指标全部正常。\n顺手把归档日志发我一份备份即可。'],
    ['F2c-N6 复审r2：空行隔段的无法复现与顺手发日志', '📌 **排查完毕。**\n\n该偶发超时目前无法复现。\n\n顺手把归档日志发我一份备份即可。'],

    // F3 反例：未围栏 JSON 行、日志键值行、Markdown 表格行（邻近出现「要你定」字样也不得误判）
    ['F3-N1 未围栏单行 JSON 含要你定', '📌 **已汇总接口巡检原始输出。**\n\n{"ver":"1.2.3","A":"ok","B":"ok","stage":"1.init","next":"2.done","note":"要你定字段已校验通过"}\n以上为只读采集结果。'],
    ['F3-N2 未围栏键值日志邻近规则词', '📌 **日志抽样完成。**\n\n规则文档提到要你定三类口径，以下是实际解析行：\nhost=node1, ver=1.2.3, A:pass, B:pass, retry=0, cost=12ms'],
    ['F3-N3 表格行含编号与规则说明', '📌 **口径对照表如下。**\n\n| 编号 | 规则说明 | 备注 |\n| --- | --- | --- |\n| 1. 项A / 2. 项B | 用于解释要你定触发条件 | 仅作文档说明 |'],
  ];

  const fn = [];
  for (const [label, text] of mustDecide) {
    if (replyTier(text).tier !== 'decide') fn.push(label);
  }
  const fp = [];
  for (const [label, text] of mustNotDecide) {
    if (replyTier(text).tier === 'decide') fp.push(label);
  }
  assert.equal(fn.length, 0, `F2/F3 泛化正例漏报 ${fn.length} 条：${fn.join('、')}`);
  assert.equal(fp.length, 0, `F2/F3 泛化反例误报 ${fp.length} 条：${fp.join('、')}`);

  // 性能守卫：2 万字超长单行（含问号后大量空格与无汉字 A:x 串）不回溯卡顿
  const tPerf = Date.now();
  replyTier('1. 超时吗？' + ' '.repeat(20000) + 'X');
  replyTier('A:' + 'x'.repeat(20000) + ';B:' + 'y'.repeat(500));
  assert.ok(Date.now() - tPerf < 200, `超长单行正则耗时过长：${Date.now() - tPerf}ms`);
});

test('补修回归：「需要你定 / 请你定 / 你定」、待处理节内两级字母加空格选项与单条改进建议防误报（正例 14 条、反例 22 条）', () => {
  const pos = [
    ['Y1 📌首段结尾需要你定', '📌 **两套缓存索引差异已经查清，我建议切换到统一新格式，需要你定。**\n\n详细对比见下表。'],
    ['Y2 白话解读里请你定', '📌 **三组压测结果已出。**\n\n详细耗时见表格。\n\n**白话解读：** 两组长窗口提前分叉，要不要花两小时继续追根因，请你定，我推荐先查。'],
    ['Y3 句末逗号前你定', '📌 **本轮改动已整理完毕。**\n\n今晚先灰度还是明天全量，你定，我随时待命。'],
    ['Y4 待处理节内两级字母加空格选项', '📌 **阶段复盘已完成。**\n\n**🔔 待处理**\n- 两张长单提前分叉，要不要继续定位原因：\n  - A 在集群并行二分排查（推荐）\n  - B 先搁置，等提速版本落地后再排'],
    ['Y5 复审中危1：待处理节首行以审查/验证/分支开头不被截断', '📌 **复盘整理完毕。**\n\n**待处理**\n1. 审查意见要不要采纳？'],
    ['Y6 复审中危1：📌首段下接分支编号行不被截断', '📌 **清理方案已列好。**\n1. 分支是否删除，请你拍板'],
    ['Y7 复审中危2：要不要现在合入请你定', '📌 **合并前差口径确认。**\n\n要不要现在合入请你定。'],
    ['Y8a 复审中危2：后续方向请你定', '📌 **原型已验证。**\n\n后续方向请你定。'],
    ['Y8b 复审中危2：无线侧门限请你定', '📌 **参数范围已测完。**\n\n无线侧门限请你定。'],
    ['Y8c 复审中危2：依赖版本请你定', '📌 **兼容矩阵已整理。**\n\n依赖版本请你定。'],
    ['Y8d 复审中危2：新会话的默认模型请你定', '📌 **三档速度对比完毕。**\n\n新会话的默认模型请你定。'],
    ['Y9 复审中危3：请你定后紧跟左括号说明', '📌 **灰度方案已就绪。**\n\n这件事请你定（我倾向先灰度）。'],
    ['Y10 复审中危4：分支处理有两个方案带推荐不回归', '📌 **历史分支整理完毕。**\n\n分支处理有两个方案：\n- 方案A 保留旧分支（推荐）\n- 方案B 直接删除'],
    ['Y11 复审中危2：是不是今晚发需要你定', '📌 **冒烟已通过。**\n\n是不是今晚发需要你定。'],
  ];

  const neg = [
    ['YN1 你定的', '📌 **参数已同步。**\n\n你定的门限已经写入默认配置并跑通回归。'],
    ['YN2 按你定', '📌 **任务已派发。**\n\n按你定，本次只跑核心回归集合，不扩全量。'],
    ['YN3 你定过', '📌 **沿用既有口径。**\n\n这项打包规则之前你定过，直接复用无需重问。'],
    ['YN4 不需要你定', '📌 **小修已完成。**\n\n这次仅调整了一处日志格式，不需要你定，我已自动合入。'],
    ['YN5 已由你定', '📌 **准备发版。**\n\n展示文案已由你定，所有冒烟项均通过。'],
    ['YN6 你定义', '📌 **接口改造完成。**\n\n响应结构严格按你定义的字段顺序输出，单测全绿。'],
    ['YN7 我帮你定', '📌 **计划已排好。**\n\n我帮你定在凌晨低峰期跑批，跑完自动落盘。'],
    ['YN8 普通正文里的字母加空格清单不放宽', '📌 **本次共排查两个子模块。**\n\n模块划分如下：\n  - A 负责数据采集与缓存\n  - B 负责日志归档与告警'],
    ['YN9 单条改进建议列表不判等你定', '📌 **本版风险评估完成，可以正常发布。**\n\n可以做的改进（不影响这次发版）：\n1. **推荐**：下一版加上版本自动对齐，工作量约半天，可以照搬现有脚本的做法。\n2. 发版后先小范围观察两天，没问题再扩大。'],
    ['YN10 引号提及功能标签不判等你定', '📌 **「等你定」识别与折叠规则已合入，测试全部通过。**\n\n日志里抽查了静音开关，开了静音时「等你定」和「请你定」均不响。'],
    ['YN11 未来承诺报给你定不判等你定', '📌 **数据采集已启动。**\n\n取回后先整理建模方案，报给你定，不直接动主干代码。'],
    ['YN12 条件承诺带数据找你定不判等你定', '📌 **参数校验已通过。**\n\n如果实测后确实跑不动，我再带偏差数据找你定改法。'],
    ['YN13 后续再请你定不判等你定', '📌 **提速原型已跑通。**\n\n明天上午出完三组基准数后，我再请你定正式档配置。'],
    ['YN14 空拍板节不串读后续编号分支段', '📌 **本轮冒烟完成。**\n\n**请你定**：\n无\n6. **分支与提交**\n  - A 主线分支提交已完成\n  - B 测试分支已清理'],
    ['YN15 复审中危5：加粗功能名接名词不误报', '📌 **侧栏改造已落地。**\n\n侧栏新增了**等你定**分档，同时保留了原有静音开关。'],
    ['YN16 复审中危5：顿号列举分档名不误报', '📌 **三档口径已整理成表。**\n\n回复分三档（有结论、过程中、等你定）。'],
    ['YN17 无需你定不误报', '📌 **自动构建已落盘。**\n\n本轮按默认配置直接生成，**无需你定**，产物路径见下。'],
    ['YN18 复审r2：目前没有事项需要你定不误报', '📌 **全量复核已完成。**\n\n目前没有事项需要你定，后续按计划推进。'],
    ['YN19 复审r2：后续我会请你定不误报', '📌 **对比实验已启动。**\n\n等基准跑完出数据，后续我会请你定是否切主线。'],
    ['YN20 复审r2：无其他事项需要你定与无须你定不误报', '📌 **巡检已收尾。**\n\n无其他事项需要你定，常规归档无须你定。'],
    ['YN21 复审r2：不必单独请你定不误报', '📌 **日志清理规则已生效。**\n\n低风险归档已自动执行，不必单独请你定。'],
    ['YN22 复审r2：出数后我带数据请你定不误报', '📌 **长窗任务已提交。**\n\n出数后我带数据请你定下一步门限。'],
  ];

  const fn = pos.filter(([, text]) => replyTier(text).tier !== 'decide').map(([k]) => k);
  const fp = neg.filter(([, text]) => replyTier(text).tier === 'decide').map(([k]) => k);
  assert.equal(fn.length, 0, `补修正例漏报：${fn.join('、')}`);
  assert.equal(fp.length, 0, `补修反例误报：${fp.join('、')}`);
});
