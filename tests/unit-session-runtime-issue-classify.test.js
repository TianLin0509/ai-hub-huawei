'use strict';
// 回归测试：侧栏红色只留真故障（HUB-H 按 CodeAgent / DSH / 公司模型网关 / Claude / Codex 真实报错校准）。
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  sessionRuntimeIssue,
  sessionRuntimeNotice,
  classifyRuntimeError,
  faultOf,
  selfHealOf,
  runtimeIssueRevision,
  QUOTA_WINDOW_FALLBACK_MS,
  TRANSIENT_HEAL_WINDOW_MS,
} = require('../core/session-runtime-issue');
const { parseResetAt } = require('../core/auto-resume/quota-reset');
const { createSidebarClassifier, sidebarItemClassification } = require('../core/session-sidebar-state');

function failedSession(message, extra = {}) {
  const now = extra.now || Date.UTC(2026, 11, 22, 2, 0, 0);
  return {
    id: extra.id || 's1',
    kind: extra.kind || 'codeagent',
    status: 'error',
    lastError: message,
    runtimeTruth: {
      state: 'failed',
      source: 'test',
      confidence: 'authoritative',
      observedAt: now - 10_000,
      completedAt: now - 10_000,
      evidence: message,
    },
    ...extra,
  };
}

test('真故障样本必须亮红（覆盖 CodeAgent / DSH / 公司模型网关 / Claude / Codex）', () => {
  const realFaults = [
    ['CodeAgent 部门管控外部模型', '部门已启用外部模型管控，外部模型不可用。请联系部门管理员关闭管控，或申请开通内部模型。 [SessionRequestError_002]', 'policy'],
    ['CodeAgent 账号暂无权限', '你的账号暂无 CodeAgent 权限，可先用免费模型。CodeAgent 原话：请申请开通 CodeAgent CLI 模型访问权限', 'no-access'],
    ['CodeAgent 非可信仓风控', '当前目录不在公司可信仓，CodeAgent 被风控', 'policy'],
    ['CodeAgent 模型配置有误', 'API Error: 模型 "deepseek-v4-flash-0731" 不存在或配置有误，请检查模型配置', 'model'],
    ['CodeAgent 账号无可用模型', 'CodeAgent 账号读不到任何可用模型', 'model'],
    ['CodeAgent 崩溃退出码', 'CodeAgent 程序自己崩溃了（退出码 -1073741819）', 'crash'],
    ['CodeAgent 后台中途退出', 'CodeAgent 后台服务中途退出，这一轮停在这里（ECONNRESET）', 'crash'],
    ['DSH 插件拦截', '这一轮被 DSH 的插件拦下了，没有调用模型；可以改一下再发', 'safety'],
    ['DSH 未知原因失败', 'DSH 这一轮没跑完，没有拿到具体原因；可以直接再发一次', 'other'],
    ['DSH 环境不配套', '找到了 DSH 桌面版，但桌面版不是终端版，请先安装 DSH CLI 终端运行环境', 'config'],
    ['DSH 停止结果未知', '已请求停止，15 秒内回合没有收尾，结果未知 (DSH_TURN_UNSETTLED)', 'crash'],
    ['网关 key 无效', 'API 网关：key 无效：网关不认这个 key（复制不完整、已过期或被禁用）。', 'config'],
    ['网关模型无权或不对分组开放', 'API 网关：「deepseek-v4.1-flash」不对你的 free 分组开放（网关说这个分组下没有可用渠道）', 'model'],
    ['网关免费 key 额度用完需人工签到', 'API 网关：这把 key 的额度用完了。free 分组可以在网关模型服务网页的个人资料里签到续上额度', 'plan'],
    ['网关不在内网', 'API 网关：连不上网关：电脑多半不在公司内网（例如在家没连 VPN），或网关地址不对。', 'config'],
    ['自有接口连接被拒', 'Error: connect ECONNREFUSED 127.0.0.1:8080', 'config'],
    ['本地反代钥匙失效', 'A valid local proxy key is required', 'config'],
    ['签名初始化失败', '首次签名初始化没完成：约 5 秒后 CodeAgent 就退出了（退出码 1），未生成签名日志', 'config'],
    ['公司上游 401 登录失效', '公司模型上游返回 HTTP 401（公司服务不认这次登录）。打开 CodeAgent 重新登录一下', 'auth'],
    ['公司上游 403 拒绝', '公司模型上游返回 HTTP 403（公司服务拒绝了这次调用，常见是登录已在别处失效、账号没有这个模型的权限或额度用完）。', 'auth'],
    ['公司上游 413 上下文超限', 'unexpected status 413 Payload Too Large: 公司模型上游返回 HTTP 413（请求太大，上下文太长，公司模型拒收）', 'context'],
    ['Claude Prompt is too long', 'Prompt is too long: 210000 tokens > 200000 maximum', 'context'],
    ['Claude 安全拦截', 'Our safeguards have flagged this conversation for a policy violation', 'safety'],
    ['Claude 登录过期', 'OAuth token has been revoked. Please run /login', 'auth'],
    ['账号欠费', 'Your credit balance is too low to access the API (billing)', 'billing'],
    ['百炼套餐未开通', '403 AccessDenied.Unpurchased: Access to model denied. Please make sure you are eligible', 'plan'],
    ['ACP 启动超时', 'CodeAgent 启动超时：60 秒没有响应（电脑很忙或程序卡住了）；点「重新启动」再试', 'crash'],
    ['进程 stdout 意外结束夹带断网', 'Claude stdout ended unexpectedly: ECONNRESET', 'crash'],
    ['证书被代理替换', '证书校验失败：SELF_SIGNED_CERT_IN_CHAIN', 'config'],
    ['未知自定义错误（宁可红）', 'Unexpected internal invariant mismatch xyz123', 'other'],
  ];

  for (const [label, msg, expectedKind] of realFaults) {
    const cls = classifyRuntimeError(msg);
    assert.equal(cls.category, 'fault', `${label} 必须是真故障，不能降为自愈：${msg}`);
    assert.equal(cls.fault.kind, expectedKind, `${label} 分类应为 ${expectedKind}`);
    const s = failedSession(msg);
    const issue = sessionRuntimeIssue(s);
    assert.ok(issue, `${label} 在侧栏必须亮红`);
    assert.equal(sidebarItemClassification(s).state, 'error', `${label} 侧栏状态应为 error`);
  }
});

test('会自愈样本不亮红，但保留 notice 与 AI 侧 includeSelfHeal 口径', () => {
  const now = Date.UTC(2026, 11, 22, 2, 0, 0);
  const selfHeals = [
    ['Claude 5h 额度', "You've hit your 5-hour limit · resets 11:30am (Asia/Shanghai). Please run /login", true],
    ['CodeAgent 4亿上限', 'API Error token消耗过快， 已达到4亿上限', true],
    ['网关 429 限流', 'API 网关：网关限流了：请求太密，请稍等半分钟再发。', false],
    ['HTTP 429', 'API Error: 429 Too Many Requests rate_limit_error', false],
    ['网关排队太久', '网关排队太久：「deepseek-v4.1」每次等 45 秒还没开始回答', false],
    ['网关 504 超时', 'API 网关：网关太久没开始回答（HTTP 504 Gateway Timeout）', false],
    ['公司上游 503', '公司模型上游返回 HTTP 503（公司服务端出错）', false],
    ['公司反代启动中', '公司模型反代还没准备好，请稍等几秒再新建会话', false],
    ['公司模型中途断流', '公司模型的回复中途失败：和公司上游的连接中途断开，这一轮没有完成，请重试。', false],
    ['DSH 连接中途断了', '和模型服务的连接中途断了，可以直接再发一次', false],
    ['DSH 服务端长时间无回应', '模型服务长时间没有回应，可以直接再发一次', false],
    ['网络 ECONNRESET', 'fetch failed: ECONNRESET socket hang up', false],
    ['服务端过载 529', 'HTTP 529 overloaded_error', false],
  ];

  for (const [label, msg, isQuota] of selfHeals) {
    const cls = classifyRuntimeError(msg);
    assert.equal(cls.category, 'self-heal', `${label} 应判为会自愈：${msg}`);
    assert.equal(Boolean(cls.selfHeal.quota), isQuota, `${label} quota 标记`);
    const s = failedSession(msg, { now });
    assert.equal(sessionRuntimeIssue(s, undefined, { now }), null, `${label} 侧栏不应亮红`);
    assert.notEqual(sidebarItemClassification(s, { now }).state, 'error', `${label} 侧栏状态不应为 error`);
    const notice = sessionRuntimeNotice(s, undefined, { now });
    assert.ok(notice && notice.selfHeal, `${label} 仍保留 notice 供悬停/等额度使用`);
    const forAi = sessionRuntimeIssue(s, undefined, { now, includeSelfHeal: true });
    assert.ok(forAi, `${label} AI 侧 includeSelfHeal=true 仍能看到`);
  }
});

test('额度等待超过重置时间（+10 分钟宽限）或 5 小时无重置钟点窗口后，转回真故障亮红', () => {
  const start = Date.UTC(2026, 11, 22, 2, 0, 0); // 10:00 Asia/Shanghai
  const msgWithReset = "You've hit your 5-hour limit · resets 11:00am (Asia/Shanghai)";
  const resetAt = parseResetAt(msgWithReset, start);
  assert.ok(resetAt > start);

  const s1 = failedSession(msgWithReset, { now: start + 10_000 });
  s1.runtimeTruth.completedAt = start;
  assert.equal(sessionRuntimeIssue(s1, undefined, { now: resetAt - 60_000 }), null, '重置前不亮红');
  assert.equal(sessionRuntimeNotice(s1, undefined, { now: resetAt - 60_000 })?.resetAt, resetAt);
  assert.ok(sessionRuntimeIssue(s1, undefined, { now: resetAt + 11 * 60_000 }), '重置时间过宽限仍失败则转红');

  const s2 = failedSession('API Error token消耗过快， 已达到4亿上限', { now: start + 10_000 });
  s2.runtimeTruth.completedAt = start;
  assert.equal(sessionRuntimeIssue(s2, undefined, { now: start + 60_000 }), null, '5 小时内不亮红');
  assert.ok(sessionRuntimeIssue(s2, undefined, { now: start + QUOTA_WINDOW_FALLBACK_MS + 1000 }), '超 5 小时仍失败则转红');

  // 与 m3 对齐的 core/auto-resume/quota-reset.js 扩展格式：网关 reset_at、号池预计恢复时间、Retry-After
  const gwMsg = 'quota_exceeded, reset_at: 2026-12-22 12:30:00';
  const gwReset = parseResetAt(gwMsg, start);
  assert.ok(gwReset > start, '解析网关北京时间 reset_at');
  const s3 = failedSession(gwMsg, { now: start + 10_000 });
  s3.runtimeTruth.completedAt = start;
  assert.equal(sessionRuntimeNotice(s3, undefined, { now: start + 60_000 })?.resetAt, gwReset);
  assert.equal(sessionRuntimeIssue(s3, undefined, { now: gwReset - 60_000 }), null);
  assert.ok(sessionRuntimeIssue(s3, undefined, { now: gwReset + 11 * 60_000 }));

  const poolMsg = '额度上限（报错），预计 12-22 13:00 恢复';
  const poolReset = parseResetAt(poolMsg, start);
  assert.ok(poolReset > start, '解析号池预计恢复时间');
  const s4 = failedSession(poolMsg, { now: start + 10_000 });
  s4.runtimeTruth.completedAt = start;
  assert.equal(sessionRuntimeNotice(s4, undefined, { now: start + 60_000 })?.resetAt, poolReset);
  assert.equal(sessionRuntimeIssue(s4, undefined, { now: poolReset - 60_000 }), null);
  assert.ok(sessionRuntimeIssue(s4, undefined, { now: poolReset + 11 * 60_000 }));
});

test('Hub 重启核对、ACP 重启恢复提示、终端通道切走、回合后预期断开均不亮红；待核对与意外退出照常红', () => {
  // 1. Hub 重启后核对（回合中途断开也不亮红）
  const restartMid = {
    id: 'r1', kind: 'codeagent', runtimeBackend: 'acp', status: 'idle',
    nativeRuntime: { state: 'unknown', lastKnownState: 'running', connection: 'disconnected', reason: 'Hub 已重新启动，等待核对原生 Harness 会话' },
  };
  assert.equal(sessionRuntimeIssue(restartMid), null, 'Hub 重启核对不亮红');
  assert.ok(sessionRuntimeNotice(restartMid)?.selfHeal);

  // 2. 已核对旧提交（回合结束后空闲退出）
  const reconciled = {
    id: 'r2', kind: 'claude', runtimeBackend: 'claude-stream-json', status: 'idle',
    nativeRuntime: { state: 'completed', connection: 'disconnected', reason: '已核对旧提交，不会自动重发' },
  };
  assert.equal(sessionRuntimeIssue(reconciled), null, '已核对旧提交不亮红');

  // 3. ACP 重启恢复提示（不亮红）
  const acpNote = {
    id: 'r3', kind: 'codeagent', runtimeBackend: 'acp', status: 'idle',
    nativeRuntime: { state: 'idle', connection: 'connected', submission: { status: 'unknown', error: '上次对话意外中断，直接发新消息即可继续（不会重发旧话）' } },
  };
  assert.equal(sessionRuntimeIssue(acpNote), null, 'ACP 重启恢复提示不亮红');

  // 4. 真实提交 / 停止待核对仍亮红
  const unknownSubmit = {
    id: 'r4', kind: 'codex', runtimeBackend: 'codex-app-server', status: 'idle',
    nativeRuntime: { state: 'unknown', connection: 'connected', submission: { status: 'unknown', error: '消息是否送达待核对' } },
  };
  assert.equal(sessionRuntimeIssue(unknownSubmit)?.label, '状态待核对', '真实提交不明照常亮红');

  const ptyChannel = {
    id: 'r5', kind: 'codeagent', channelPrimary: 'structured', channel: 'pty-attached', runtimeBackend: 'acp', status: 'idle',
    nativeRuntime: { state: 'running', connection: 'disconnected', reason: '已切到终端' },
  };
  assert.equal(sessionRuntimeIssue(ptyChannel), null, '切到终端通道不报 native 断连');

  // 6. Claude quotaWait armed 不亮红，stale 转红
  const qArmed = {
    id: 'q1', kind: 'claude', runtimeBackend: 'claude-stream-json', status: 'error',
    nativeRuntime: { state: 'failed', connection: 'connected', reason: 'quota limit', quotaWait: { status: 'armed', resetsAt: Date.now() + 3600_000, windowLabel: '5 小时' } },
  };
  assert.equal(sessionRuntimeIssue(qArmed), null, 'quotaWait armed 不亮红');
  const qStale = {
    id: 'q2', kind: 'claude', runtimeBackend: 'claude-stream-json', status: 'error',
    nativeRuntime: { state: 'failed', connection: 'connected', reason: '额度等待已结束', quotaWait: { status: 'stale', resetsAt: Date.now() - 3600_000 } },
  };
  assert.ok(sessionRuntimeIssue(qStale), 'quotaWait stale 亮红');
});

test('重档复审回归：复合鉴权/磁盘/命令故障不被限流吞掉，全部自愈路径超期准确翻红，空原因断连保持报红', async () => {
  const { upstreamHttpMessage } = await import('../core/company-proxy/failure-text.mjs');
  const start = Date.UTC(2026, 11, 22, 4, 0, 0);

  // 1. 真实公司反代包装的复合故障：即使带 rate limit / quota_exceeded / HTTP 500 也必须按真故障报红
  const mustBeFault = [
    ['401 + rate limit', upstreamHttpMessage(401, 'invalid_token: rate limit exceeded')],
    ['403 + quota_exceeded', upstreamHttpMessage(403, 'quota_exceeded')],
    ['500 + ENOSPC', upstreamHttpMessage(500, 'ENOSPC: no space left on device')],
    ['500 + spawn ENOENT', upstreamHttpMessage(500, 'spawn codeagent ENOENT')],
    ['500 + command denied', upstreamHttpMessage(500, 'command denied')],
  ];
  for (const [label, msg] of mustBeFault) {
    const cls = classifyRuntimeError(msg);
    assert.equal(cls.category, 'fault', `${label} 必须判真故障而非自愈：${msg}`);
    const s = failedSession(msg, { now: start });
    assert.ok(sessionRuntimeIssue(s, undefined, { now: start }), `${label} 必须亮红`);
  }
  // 纯额度提示末尾附带泛化 /login 建议仍归自愈，不误伤
  assert.equal(classifyRuntimeError("You've hit your 5-hour limit · resets 5pm · run /login").category, 'self-heal');

  // 2. quotaWait armed 超期（resetsAt + 10m）后翻红
  const qArmedExp = {
    id: 'q-armed-exp', kind: 'claude', runtimeBackend: 'claude-stream-json', status: 'error',
    nativeRuntime: {
      state: 'failed', connection: 'connected', reason: 'quota limit',
      quotaWait: { status: 'armed', resetsAt: start + 3600_000, armedAt: start, windowLabel: '5 小时' },
    },
  };
  assert.equal(sessionRuntimeIssue(qArmedExp, undefined, { now: start + 1800_000 }), null, 'quotaWait 重置前不红');
  assert.ok(sessionRuntimeIssue(qArmedExp, undefined, { now: start + 3600_000 + 10 * 60_000 }), 'quotaWait 过宽限后翻红');

  // 3. 429 + Retry-After: 60 在 60s+600s 边界准确翻红，且分类缓存同步失效
  const classify = createSidebarClassifier();
  const s429 = failedSession('HTTP 429 Too Many Requests, Retry-After: 60', { now: start });
  s429.runtimeTruth.completedAt = start;
  assert.notEqual(classify(s429, { now: start + 659_999 }).state, 'error', '429 到期前 1ms 不红');
  assert.equal(classify(s429, { now: start + 660_000 }).state, 'error', '429 到期精确翻红');

  // 4. 503 / 529 overloaded / ECONNRESET 超过 15 分钟自愈窗口后翻红
  for (const transientMsg of ['HTTP 503 Service Unavailable', 'API Error: 529 overloaded_error', 'fetch failed: ECONNRESET']) {
    const st = failedSession(transientMsg, { now: start });
    st.runtimeTruth.completedAt = start;
    assert.equal(sessionRuntimeIssue(st, undefined, { now: start + 60_000 }), null, `${transientMsg} 1m 内自愈`);
    assert.ok(sessionRuntimeIssue(st, undefined, { now: start + TRANSIENT_HEAL_WINDOW_MS }), `${transientMsg} 15m 后翻红`);
  }

  // 5. 旧会话仅有 status='error' 和额度文本（无 runtimeTruth）：不随当前时间滑动，超 5h 或无时间戳即翻红
  const legacyTimed = { id: 'leg-timed', kind: 'codeagent', status: 'error', lastError: 'API Error token消耗过快， 已达到4亿上限', updatedAt: start };
  assert.equal(sessionRuntimeIssue(legacyTimed, undefined, { now: start + 60_000 }), null);
  assert.ok(sessionRuntimeIssue(legacyTimed, undefined, { now: start + QUOTA_WINDOW_FALLBACK_MS }), '旧会话按固定 updatedAt 超 5h 翻红');
  const legacyNoTime = { id: 'leg-notime', kind: 'codeagent', status: 'error', lastError: 'API Error token消耗过快， 已达到4亿上限' };
  assert.ok(sessionRuntimeIssue(legacyNoTime, undefined, { now: start + 60_000 }), '无任何稳定时间戳的旧错误会话宁报红不静默');
  // 复审 r2：无时间锚点时，即使报错里带 Retry-After 或 resets 5pm 相对钟点，也绝不用当前时间现算导致永久滑动不翻红
  for (const relMsg of [
    'HTTP 429 Too Many Requests, Retry-After: 60',
    'You hit your 5-hour limit resets 5pm',
  ]) {
    const legacyRel = { id: 'leg-rel', kind: 'codeagent', status: 'error', lastError: relMsg };
    assert.ok(sessionRuntimeIssue(legacyRel, undefined, { now: start }), `无锚点相对期限首次即翻红：${relMsg}`);
    assert.ok(sessionRuntimeIssue(legacyRel, undefined, { now: start + 24 * 3600_000 }), `无锚点 24h 后仍翻红不滑动：${relMsg}`);
  }

  // 6. ACP 断连为额度限制时复用到期翻红；空断开原因保持基线报红
  const acpQuotaDisc = {
    id: 'acp-q', kind: 'codeagent', runtimeBackend: 'acp', status: 'idle',
    nativeRuntime: { state: 'running', connection: 'disconnected', reason: 'quota_exceeded', disconnectedAt: start },
  };
  assert.equal(sessionRuntimeIssue(acpQuotaDisc, undefined, { now: start + 60_000 }), null);
  assert.ok(sessionRuntimeIssue(acpQuotaDisc, undefined, { now: start + QUOTA_WINDOW_FALLBACK_MS }), 'ACP 额度断连超期翻红');

  const emptyReasonDisc = {
    id: 'empty-disc', kind: 'codeagent', runtimeBackend: 'acp', status: 'idle',
    nativeRuntime: { state: 'completed', connection: 'disconnected', reason: '' },
  };
  assert.equal(sessionRuntimeIssue(emptyReasonDisc)?.message, '连接已断开，状态待核对', '空原因断连保持基线报红');

  // 7. 显式传入 truth=null 不抛异常
  assert.equal(sessionRuntimeIssue({ id: 'ok', status: 'idle' }, null), null);
  assert.equal(sessionRuntimeNotice({ id: 'ok', status: 'idle' }, null), null);
  assert.ok(runtimeIssueRevision(start + QUOTA_WINDOW_FALLBACK_MS + 1000) >= 0);
});
