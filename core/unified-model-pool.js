'use strict';

// 统一模型池只读聚合层 + 可选按「provider + modelId」自定义上下文窗口覆盖 + CodeAgent Credit 轻量只读摘要。
//
// 硬性底线：
// 1. 绝不写入或覆盖任何 CLI（Claude / Codex / DSH / CodeAgent / ACP 等）自己的独立配置文件；
// 2. 自定义上下文覆盖默认为空，仅保存在 Hub 自己的 config.json（models.contextOverrides），留空即还原系统内置默认值；
// 3. CodeAgent Credit 摘要只复用本机已有只读快照（codeagent-usage.json / quota-avoid.json），不新增轮询，不发起联网请求，
//    无读数或非公司环境静默返回 null。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MIN_CONTEXT_WINDOW = 4096;
const MAX_CONTEXT_WINDOW = 2000000;
const CONTEXT_OVERRIDE_ERROR = '上下文窗口需为 4,096 到 2,000,000 之间的整数（支持 128K、1M 等写法），留空可恢复默认。';
const INVALID_PROVIDER_ERROR = '模型来源标识无效。';
const INVALID_MODEL_ERROR = '模型标识无效。';
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CREDIT_STALE_MS = 6 * 3600 * 1000;
const STATS_STALE_MS = 3 * 3600 * 1000;

const PROVIDER_ALIASES = Object.freeze({
  dsh: 'deepseek-acp',
  'codeagent-lite': 'codeagent',
});

const GROUP_LABELS = Object.freeze({
  codeagent: 'CodeAgent',
  claude: 'Claude Code',
  codex: 'Codex',
  'deepseek-acp': 'DSH',
  deepseek: 'DeepSeek',
  'deepseek-claude': 'DeepSeek (Claude)',
  gemini: 'Antigravity',
  kimi: 'Kimi Code',
  qwen: 'Qwen Code',
  glm: 'ZCode',
  pi: 'Pi',
  opencode: 'opencode',
  hermes: 'Hermes',
});

// 渲染进程实时内存态覆盖表（由主进程广播更新；单测默认空对象，零磁盘副作用）。
let runtimeContextOverrides = Object.freeze({});

function safeObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function normalizeProvider(provider) {
  const raw = String(provider || '').trim().toLowerCase().replace(/-resume$/, '');
  const mapped = PROVIDER_ALIASES[raw] || raw;
  if (!mapped || mapped.length > 64 || FORBIDDEN_KEYS.has(mapped)) return '';
  if (!/^[a-z0-9][a-z0-9._:-]{0,63}$/.test(mapped)) return '';
  return mapped;
}

function normalizeModelId(modelId) {
  const id = String(modelId || '').trim();
  if (!id || id.length > 160 || FORBIDDEN_KEYS.has(id) || /[\u0000-\u001f\u007f]/.test(id)) return '';
  return id;
}

function isValidContextWindow(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_CONTEXT_WINDOW && value <= MAX_CONTEXT_WINDOW;
}

// 解析可选自定义上下文窗口：
// - null / undefined / '' / 'auto' / '自动' → null（清除覆盖，恢复内置默认）
// - 4,096 ～ 2,000,000 正整数（支持纯数字、千分位逗号、K/M 后缀）→ 整数
// - 其它值（含 0、负数、越界、小数导致非整数、垃圾字符串、非标量）→ 抛错
function parseContextWindowOverride(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'object') throw new Error(CONTEXT_OVERRIDE_ERROR);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || /^(?:auto|自动)$/i.test(trimmed)) return null;
    const compact = trimmed.replace(/,/g, '');
    const m = /^(\d+)(?:\.(\d+))?([km]?)$/i.exec(compact);
    if (!m) throw new Error(CONTEXT_OVERRIDE_ERROR);
    const unit = m[3].toLowerCase();
    const places = unit === 'm' ? 6 : unit === 'k' ? 3 : 0;
    const frac = m[2] || '';
    if (frac.length > places) throw new Error(CONTEXT_OVERRIDE_ERROR);
    const parsed = Number(m[1] + frac.padEnd(places, '0'));
    if (!isValidContextWindow(parsed)) throw new Error(CONTEXT_OVERRIDE_ERROR);
    return parsed;
  }
  if (typeof value === 'number') {
    if (!isValidContextWindow(value)) throw new Error(CONTEXT_OVERRIDE_ERROR);
    return value;
  }
  throw new Error(CONTEXT_OVERRIDE_ERROR);
}

function formatContextWindow(tokens) {
  const n = Number(tokens);
  if (!Number.isFinite(n) || n <= 0) return '未知';
  if (n >= 1000000 && n % 1000000 === 0) return `${n / 1000000}M`;
  if (n >= 1000000 && n % 100000 === 0) return `${(n / 1000000).toFixed(1)}M`;
  if (n >= 1000 && n % 1000 === 0) return `${n / 1000}K`;
  return Math.round(n).toLocaleString('en-US');
}

function normalizeContextOverrides(raw) {
  const src = safeObject(raw);
  const out = Object.create(null);
  if (!src) return {};
  for (const [rawProvider, models] of Object.entries(src)) {
    const provider = normalizeProvider(rawProvider);
    const modelMap = safeObject(models);
    if (!provider || !modelMap) continue;
    const cleanModels = Object.create(null);
    let count = 0;
    for (const [rawModel, rawWindow] of Object.entries(modelMap)) {
      const modelId = normalizeModelId(rawModel);
      if (!modelId || !isValidContextWindow(rawWindow)) continue;
      cleanModels[modelId] = rawWindow;
      count += 1;
    }
    if (count > 0) out[provider] = { ...cleanModels };
  }
  return { ...out };
}

function resolveModelContextOverride(overrides, provider, modelId) {
  const p = normalizeProvider(provider);
  const id = normalizeModelId(modelId);
  if (!p || !id) return null;
  const map = safeObject(overrides);
  if (!map) return null;
  const group = safeObject(map[p]);
  if (!group) return null;
  if (Object.hasOwn(group, id) && isValidContextWindow(group[id])) return group[id];
  const lower = id.toLowerCase();
  for (const [key, val] of Object.entries(group)) {
    if (key.toLowerCase() === lower && isValidContextWindow(val)) return val;
  }
  return null;
}

// 仅修改 config.json 的 models.contextOverrides 字段，原样保留其余字段，绝不触碰外部 CLI 配置。
function withModelContextOverrideInJson(rawJson, { provider, modelId, contextWindow } = {}) {
  const p = normalizeProvider(provider);
  if (!p) throw new Error(INVALID_PROVIDER_ERROR);
  const id = normalizeModelId(modelId);
  if (!id) throw new Error(INVALID_MODEL_ERROR);
  const parsed = parseContextWindowOverride(contextWindow);

  const source = safeObject(rawJson) ? rawJson : {};
  const existingModels = safeObject(source.models) ? source.models : {};
  const current = normalizeContextOverrides(existingModels.contextOverrides);
  const group = { ...(current[p] || {}) };

  // 先清除大小写相同的旧键，避免大小写并存产生歧义。
  const lower = id.toLowerCase();
  for (const key of Object.keys(group)) {
    if (key.toLowerCase() === lower) delete group[key];
  }
  if (parsed !== null) group[id] = parsed;

  const nextOverrides = { ...current };
  if (Object.keys(group).length > 0) nextOverrides[p] = group;
  else delete nextOverrides[p];

  const nextModels = { ...existingModels };
  if (Object.keys(nextOverrides).length > 0) nextModels.contextOverrides = nextOverrides;
  else delete nextModels.contextOverrides;

  const nextRoot = { ...source };
  if (Object.keys(nextModels).length > 0) nextRoot.models = nextModels;
  else delete nextRoot.models;
  return nextRoot;
}

function mergeContextOverridesPatch(currentRaw, patchRaw) {
  const patch = safeObject(patchRaw);
  if (!patch) throw new Error(CONTEXT_OVERRIDE_ERROR);
  let doc = { models: { contextOverrides: normalizeContextOverrides(currentRaw) } };
  for (const [provider, models] of Object.entries(patch)) {
    if (models === null) {
      const p = normalizeProvider(provider);
      if (!p) throw new Error(INVALID_PROVIDER_ERROR);
      if (doc.models?.contextOverrides) delete doc.models.contextOverrides[p];
      continue;
    }
    const modelMap = safeObject(models);
    if (!modelMap) throw new Error(CONTEXT_OVERRIDE_ERROR);
    for (const [modelId, value] of Object.entries(modelMap)) {
      doc = withModelContextOverrideInJson(doc, { provider, modelId, contextWindow: value });
    }
  }
  return normalizeContextOverrides(doc.models?.contextOverrides);
}

function resolveEffectiveContextWindow({ provider, modelId, builtinWindow = null, overrides = null, sessionOverride = null } = {}) {
  const builtin = Number.isFinite(Number(builtinWindow)) && Number(builtinWindow) > 0 ? Math.round(Number(builtinWindow)) : null;
  const map = overrides || runtimeContextOverrides;
  const overrideWindow = resolveModelContextOverride(map, provider, modelId);
  if (overrideWindow) {
    return { contextWindow: overrideWindow, source: 'override', builtinWindow: builtin, overrideWindow };
  }
  const sessWin = isValidContextWindow(sessionOverride) ? sessionOverride : null;
  if (sessWin) {
    return { contextWindow: sessWin, source: 'session-override', builtinWindow: builtin, overrideWindow: null };
  }
  if (builtin) {
    return { contextWindow: builtin, source: 'builtin', builtinWindow: builtin, overrideWindow: null };
  }
  return { contextWindow: null, source: 'unknown', builtinWindow: null, overrideWindow: null };
}

function setRuntimeContextOverrides(raw) {
  runtimeContextOverrides = Object.freeze(normalizeContextOverrides(raw));
  return runtimeContextOverrides;
}

function getRuntimeContextOverrides() {
  return runtimeContextOverrides;
}

function sessionProviderAndModel(session) {
  if (!session || typeof session !== 'object') return { provider: '', modelId: '' };
  const provider = normalizeProvider(session.kind);
  const current = session.currentModel;
  const modelId = normalizeModelId(
    typeof current === 'string'
      ? current
      : (current?.id || session.codeagentActualModel || session.model || '')
  );
  return { provider, modelId };
}

// 会话进度条与指标行共用计算：
// - 命中 (provider, modelId) 自定义覆盖时：
//   * 存在 contextUsed（含显式 0）：按 used / overrideWindow * 100 重算；
//   * 无 contextUsed（如 Codex/Gemini PTY 仅报 contextPct）但有有限 rawPct：
//     若存在内置窗口 builtinCandidate 则按比例折算，否则保留原 rawPct（不让上下文环消失）。
// - 未命中覆盖（默认或清空还原后）：100% 沿用会话原本的 contextPct 与内置上限，零行为漂移。
function resolveSessionContextMetrics(session, overrides = null) {
  if (!session || typeof session !== 'object') {
    return { used: null, percent: null, window: null, builtinWindow: null, overrideWindow: null, overridden: false };
  }
  const hasUsed = session.contextUsed !== null && session.contextUsed !== undefined && session.contextUsed !== ''
    && Number.isFinite(Number(session.contextUsed)) && Number(session.contextUsed) >= 0;
  const used = hasUsed ? Number(session.contextUsed) : null;
  const builtinCandidate = Number(session.contextEffectiveMax) > 0
    ? Number(session.contextEffectiveMax)
    : (Number(session.contextMax) > 0 ? Number(session.contextMax) : null);
  const rawPctVal = session.contextPct == null || session.contextPct === '' ? NaN : Number(session.contextPct);
  const rawPct = Number.isFinite(rawPctVal) ? Math.max(0, Math.min(100, rawPctVal)) : null;

  const { provider, modelId } = sessionProviderAndModel(session);
  const map = overrides !== null && overrides !== undefined ? overrides : runtimeContextOverrides;
  let overrideWindow = resolveModelContextOverride(map, provider, modelId);
  if (!overrideWindow && (session.companyGatewayId || session.companyUpstream === 'gateway')) {
    const gwSource = `api-source:${String(session.companyGatewayId || 'default').trim()}`;
    overrideWindow = resolveModelContextOverride(map, gwSource, modelId);
  }

  if (overrideWindow) {
    let percent = null;
    if (used !== null) {
      percent = used === 0 ? 0 : Math.min(100, (used / overrideWindow) * 100);
    } else if (rawPct !== null) {
      percent = builtinCandidate
        ? Math.max(0, Math.min(100, (rawPct / 100) * builtinCandidate / overrideWindow * 100))
        : rawPct;
    }
    return {
      used,
      percent,
      window: overrideWindow,
      builtinWindow: builtinCandidate,
      overrideWindow,
      overridden: true,
    };
  }

  return {
    used,
    percent: rawPct,
    window: builtinCandidate,
    builtinWindow: builtinCandidate,
    overrideWindow: null,
    overridden: false,
  };
}

// ---------------------------------------------------------------- CodeAgent Credit 轻量只读摘要（#3549）
function toNum(value) {
  if (value == null || value === '') return null;
  const n = Number(String(value).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

function clampPct(value) {
  return Math.max(0, Math.min(100, value));
}

function readTimestamp(value) {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function formatShortNumber(value) {
  if (!Number.isFinite(value)) return '';
  return Number(value).toLocaleString('en-US', { maximumFractionDigits: 1 });
}

function formatClock(ms, now) {
  if (!(ms > 0)) return '';
  const d = new Date(ms + 8 * 3600000).toISOString();
  const today = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
  return d.slice(0, 10) === today ? d.slice(11, 16) : d.slice(5, 16).replace('T', ' ');
}

function formatDurationShort(minutes) {
  const m = Math.max(1, Math.ceil(minutes));
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return h > 0 ? `${h}时${rem ? rem + '分' : ''}` : `${rem}分`;
}

function parseIdlePeriod(credit, creditAt, statsBucket, statsAt, now) {
  const statsHasPeriod = !!(statsBucket && /(?:忙时|闲时)/.test(statsBucket));
  // 屏幕 Stats 比 /model 菜单读数更新且明确带忙闲桶名时，优先信 Stats（避免昨日闲时倒计时压过今日忙时读数）。
  if (statsHasPeriod && statsAt > 0 && statsAt > creditAt) {
    if (/闲时/.test(statsBucket)) return { periodState: 'idle', periodLabel: '闲时', idleCountdownText: '' };
    return { periodState: 'busy', periodLabel: '忙时', idleCountdownText: '' };
  }

  const creditExpired = creditAt > 0 && (now - creditAt > CREDIT_STALE_MS);
  if (credit && !creditExpired) {
    const discount = credit.idleDiscount ? String(credit.idleDiscount).replace(/\s*折$/, '折') : '';
    let until = toNum(credit.idleDiscountUntil) || 0;
    if (!until && credit.idleDiscountIn && creditAt) {
      try {
        const mins = require('./codeagent-usage-menu').durationMinutes(credit.idleDiscountIn);
        if (mins !== null) until = creditAt + mins * 60000;
      } catch { /* ignore */ }
    }
    const untilFresh = until > 0 && (now - until <= CREDIT_STALE_MS);
    if (credit.idleDiscountActive || (until > 0 && now >= until && untilFresh)) {
      return {
        periodState: 'idle',
        periodLabel: discount ? `闲时${discount}` : '闲时',
        idleCountdownText: discount ? `闲时 ${discount}进行中` : '闲时优惠进行中',
      };
    }
    if (until > now) {
      const leftMin = (until - now) / 60000;
      return {
        periodState: 'busy',
        periodLabel: '忙时',
        idleCountdownText: `距闲时${discount || '优惠'}还有 ${formatDurationShort(leftMin)}`,
      };
    }
  }
  if (statsBucket && /闲时/.test(statsBucket)) {
    return { periodState: 'idle', periodLabel: '闲时', idleCountdownText: '' };
  }
  if (statsBucket && /忙时/.test(statsBucket)) {
    return { periodState: 'busy', periodLabel: '忙时', idleCountdownText: '' };
  }
  return { periodState: 'normal', periodLabel: '', idleCountdownText: '' };
}

function readJsonSilent(file, fsModule = fs) {
  try {
    return JSON.parse(fsModule.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function extractBucketMetric(usageBucket, usageAt, statsReading, statsAt, bucketNames) {
  const usedPct = toNum(usageBucket?.pct);
  const statsPct = statsReading && bucketNames.includes(statsReading.bucket) ? toNum(statsReading.pct) : null;
  if (statsPct !== null && (usedPct === null || statsAt >= usageAt)) {
    return {
      remainingPct: clampPct(statsPct),
      remaining: toNum(statsReading.remaining),
      total: toNum(statsReading.total),
      at: statsAt,
      source: 'stats',
    };
  }
  if (usedPct === null) return null;
  const total = toNum(usageBucket.total);
  const used = toNum(usageBucket.used);
  const remaining = total !== null && used !== null ? Math.max(0, total - used) : null;
  return {
    remainingPct: clampPct(Math.round((100 - usedPct) * 10) / 10),
    remaining,
    total,
    at: usageAt,
    source: 'usage',
  };
}

// 纯只读汇总本机已缓存的 CodeAgent Credit 额度与忙闲状态；读不到任何有效读数时返回 null（静默隐藏）。
function summarizeCodeAgentCredit({
  dataDir = '',
  usage = null,
  creditReadings = null,
  activeAvoid = null,
  accountKey = '',
  now = Date.now(),
  fsModule = fs,
} = {}) {
  let usageMap = safeObject(usage);
  let statsMap = safeObject(creditReadings);
  let avoidMap = safeObject(activeAvoid);

  if (dataDir && !usageMap) {
    const raw = readJsonSilent(path.join(dataDir, 'codeagent-pool', 'codeagent-usage.json'), fsModule);
    usageMap = safeObject(raw?.accounts) || {};
  }
  if (dataDir && (!statsMap || !avoidMap)) {
    const rawState = readJsonSilent(path.join(dataDir, 'codeagent-pool', 'quota-avoid.json'), fsModule);
    if (!statsMap) statsMap = safeObject(rawState?.credit) || {};
    if (!avoidMap) {
      const accounts = safeObject(rawState?.accounts) || {};
      const live = {};
      for (const [k, entry] of Object.entries(accounts)) {
        if (entry && (entry.until == null ? entry.source === 'manual' : Number(entry.until) > now)) live[k] = entry;
      }
      avoidMap = live;
    }
  }
  usageMap ||= {};
  statsMap ||= {};
  avoidMap ||= {};

  const keys = [...new Set([...Object.keys(usageMap), ...Object.keys(statsMap)])];
  if (!keys.length) return null;

  const candidates = [];
  for (const key of keys) {
    if (accountKey && key !== accountKey) continue;
    const u = safeObject(usageMap[key]);
    const s = safeObject(statsMap[key]);
    const credit = safeObject(u?.credit);
    const usageAt = readTimestamp(u?.creditAt ?? u?.at);
    const statsAt = readTimestamp(s?.observedAt ?? s?.at);

    const busyDay = extractBucketMetric(credit?.busyDay, usageAt, s, statsAt, ['busyDay', '今日忙时', '忙时']);
    const idleDay = extractBucketMetric(credit?.idleDay, usageAt, s, statsAt, ['idleDay', '闲时']);
    const monthly = extractBucketMetric(credit?.monthly, usageAt, s, statsAt, ['monthly', '月度']);

    // Stats 面板若返回「当前额度」（未映射到三档之一），也要保留作为有效读数。
    const genericStats = !busyDay && !idleDay && !monthly && s && toNum(s.pct) !== null
      ? {
          remainingPct: clampPct(toNum(s.pct)),
          remaining: toNum(s.remaining),
          total: toNum(s.total),
          at: statsAt,
          source: 'stats',
          bucket: String(s.bucket || '当前额度'),
        }
      : null;

    if (!busyDay && !idleDay && !monthly && !genericStats) continue;

    const period = parseIdlePeriod(credit, usageAt, s?.bucket || '', statsAt, now);
    const primary = period.periodState === 'idle'
      ? (idleDay || busyDay || monthly || genericStats)
      : period.periodState === 'busy'
        ? (busyDay || monthly || idleDay || genericStats)
        : (busyDay || monthly || idleDay || genericStats);
    const primaryBucketLabel = primary === busyDay ? '今日忙时'
      : primary === idleDay ? '闲时'
        : primary === monthly ? '月度'
          : (genericStats?.bucket || '当前额度');
    // stale 与 observedAt 严格按主指标自身时间戳判断，不借用其他桶的新时间戳掩盖过期读数。
    const primaryAt = primary.at || 0;
    const observedAt = primaryAt || Math.max(usageAt, statsAt);
    const staleLimit = primary.source === 'stats' ? STATS_STALE_MS : CREDIT_STALE_MS;
    const stale = primaryAt > 0
      ? (now - primaryAt > staleLimit)
      : (observedAt > 0 ? (now - observedAt > staleLimit) : false);
    const paused = !!avoidMap[key];
    const pctRounded = primary.remainingPct > 0 && primary.remainingPct < 1 ? 1 : Math.floor(primary.remainingPct);
    const level = paused || pctRounded < 10 ? 'danger' : pctRounded < 20 ? 'warn' : 'ok';

    candidates.push({
      accountKey: key,
      accountLabel: u?.label || (key === 'personal' ? '个人账号' : key),
      remainingPct: pctRounded,
      exactRemainingPct: primary.remainingPct,
      remaining: primary.remaining,
      total: primary.total,
      bucketLabel: primaryBucketLabel,
      periodState: period.periodState,
      periodLabel: period.periodLabel,
      idleCountdownText: period.idleCountdownText,
      paused,
      stale,
      level,
      observedAt,
      buckets: {
        busyDay,
        idleDay,
        monthly,
        ...(genericStats ? { current: genericStats } : {}),
      },
    });
  }

  if (!candidates.length) return null;
  // 优先选请求账号，否则选最新读数（同时间个人账号优先）。
  candidates.sort((a, b) => (b.observedAt - a.observedAt) || (a.accountKey === 'personal' ? -1 : b.accountKey === 'personal' ? 1 : 0));
  const best = candidates[0];

  const pctText = best.remainingPct === 0 ? '已用尽' : `${best.remainingPct}%`;
  const tagParts = [`Credit ${pctText}`];
  if (best.periodLabel) tagParts.push(best.periodLabel);
  if (best.paused) tagParts.push('避让中');
  const shortText = tagParts.join(' · ');

  const tipLines = [`CodeAgent Credit（${best.accountLabel}）`];
  const bucketRows = [
    ['今日忙时', best.buckets.busyDay],
    ['闲时', best.buckets.idleDay],
    ['月度', best.buckets.monthly],
    ...(best.buckets.current ? [[best.buckets.current.bucket, best.buckets.current]] : []),
  ].filter(([, b]) => !!b);
  for (const [label, b] of bucketRows) {
    const qty = b.remaining !== null
      ? `剩 ${formatShortNumber(b.remaining)}${b.total !== null ? ' / ' + formatShortNumber(b.total) : ''} · `
      : '';
    tipLines.push(`${label}：${qty}剩 ${Math.round(b.remainingPct)}%`);
  }
  if (best.idleCountdownText) tipLines.push(best.idleCountdownText);
  if (best.paused) tipLines.push('当前账号处于额度避让状态');
  if (best.observedAt) tipLines.push(`最近读取：${formatClock(best.observedAt, now)}${best.stale ? '（读数较旧）' : ''}`);

  return {
    visible: true,
    accountCount: candidates.length,
    ...best,
    shortText,
    tooltip: tipLines.join('\n'),
  };
}

// ---------------------------------------------------------------- 统一模型池只读聚合（#3594）
function defaultBuiltinContextWindow(provider, modelId) {
  const p = normalizeProvider(provider);
  const id = String(modelId || '').trim().toLowerCase();
  if (!id) return null;
  if (p === 'claude') {
    if (/\[1m\]|(?:^|[-_\s])1m\b/.test(id)) return 1000000;
    if (/^(?:claude-|opus|sonnet|haiku|fable)/.test(id)) return 200000;
    return null;
  }
  if (p === 'deepseek' || p === 'deepseek-claude') {
    if (/^deepseek-(?:flash|v4-pro|v4-flash|v4\.1-flash)/.test(id)) return 1000000;
    return null;
  }
  if (p === 'codex') {
    try {
      const w = require('./codex-context-window').defaultCodexContextWindow(modelId);
      return Number.isInteger(w) && w > 0 ? w : null;
    } catch { return null; }
  }
  return null;
}

function readCodeAgentPoolSnapshotReadOnly({ config, dataDir, homeDir, explicitHome = false, env, fsModule, codeagentStatus, codeagentUsage, codeagentCredit, now }) {
  const models = [];
  const seen = new Set();
  const addModel = (entry) => {
    const id = normalizeModelId(entry?.id || entry?.modelId || entry?.name);
    if (!id) return;
    const providerKey = String(entry?.provider || '').toLowerCase();
    const key = `${id.toLowerCase()}\u0000${providerKey}`;
    if (seen.has(key)) return;
    seen.add(key);
    const cw = Number(entry?.contextWindow);
    models.push({
      modelId: id,
      label: String(entry?.label || id),
      sourceType: entry?.source === 'settings' ? 'local-cli' : 'codeagent-pool',
      sourceLabel: entry?.source === 'settings' ? 'CLI 自配' : 'CodeAgent 账号',
      status: entry?.unavailable ? 'unavailable' : 'available',
      statusLabel: entry?.unavailable ? '暂不可用' : '可用',
      statusNote: entry?.unavailableReason || '',
      builtinContextWindow: Number.isFinite(cw) && cw > 0 ? Math.round(cw) : null,
      subProvider: entry?.provider || '',
    });
  };

  // 使用仓库统一入口解析个人 CodeAgent 目录（默认 ~/.cac，支持环境变量与 providers.codeagent.configDir）。
  // 当调用方显式传 homeDir（隔离测试）时隔离 env 并跳过宿主进程继承判定，不触碰宿主真实目录。
  const effectiveHome = homeDir || os.homedir();
  const envWithHome = explicitHome
    ? { ...(env || {}), USERPROFILE: effectiveHome, HOME: effectiveHome }
    : (env || process.env);
  let personalCfgDir = path.join(effectiveHome, '.cac');
  try {
    const resolved = require('./codeagent-config').resolveCodeAgentConfigDir(
      envWithHome,
      config?.providers?.codeagent || {},
      explicitHome ? { decision: null } : undefined
    );
    if (resolved && resolved.configDir) personalCfgDir = resolved.configDir;
  } catch { /* fallback to ~/.cac */ }

  if (dataDir) {
    try {
      const caModels = require('./codeagent-models');
      const list = caModels.modelOptions(dataDir, { configDir: personalCfgDir, includeUnavailable: true });
      for (const item of Array.isArray(list) ? list : []) addModel(item);
    } catch { /* 只读兜底：读取不到跳过 */ }
  }
  // 额外检查 company-proxy/model-catalog.json（反代拉到的只读缓存），仅在还没有任何模型时补充
  if (!models.length && dataDir) {
    try {
      const catalog = require('./company-proxy/model-catalog.cjs');
      if (catalog.hasCatalog(dataDir)) {
        for (const m of catalog.modelsFor(dataDir)) {
          addModel({ id: m.id, label: m.label || m.id, contextWindow: m.contextWindow || m.input || null });
        }
      }
    } catch { /* ignore */ }
  }

  const credit = summarizeCodeAgentCredit({
    dataDir,
    usage: codeagentUsage,
    creditReadings: codeagentCredit,
    now,
    fsModule,
  });

  // 账号只读状态：复用 codeagent-pool.readCredentials + accountState（不解密、不返回任何令牌）。
  let readyAccounts = 0;
  let totalAccounts = 0;
  if (safeObject(codeagentStatus)) {
    const all = [
      ...(codeagentStatus.personal ? [codeagentStatus.personal] : []),
      ...(Array.isArray(codeagentStatus.accounts) ? codeagentStatus.accounts : []),
    ];
    totalAccounts = all.length;
    readyAccounts = all.filter(a => a && a.state === 'ready' && !a.avoid).length;
  } else {
    const caPool = require('./codeagent-pool');
    const personalCreds = caPool.readCredentials(personalCfgDir, fsModule);
    const personalState = caPool.accountState(personalCreds, now);
    const hasPersonalCreds = personalCreds.present === true;
    let poolCount = 0;
    let poolReady = 0;
    if (dataDir) {
      const reg = readJsonSilent(path.join(dataDir, 'codeagent-pool', 'pool.json'), fsModule);
      const list = Array.isArray(reg?.accounts) ? reg.accounts : [];
      poolCount = list.length;
      for (const acc of list) {
        try {
          const dir = caPool.accountDir(dataDir, acc.id);
          const creds = caPool.readCredentials(dir, fsModule);
          if (caPool.accountState(creds, now) === 'ready') poolReady += 1;
        } catch { /* ignore invalid entry */ }
      }
    }
    totalAccounts = poolCount + (hasPersonalCreds ? 1 : 0);
    readyAccounts = poolReady + (personalState === 'ready' ? 1 : 0);
  }

  return { models, credit, readyAccounts, totalAccounts };
}

function readCompanyToolModels({ kind, config, dataDir }) {
  const proxy = require('./company-model-proxy');
  const gw = require('./api-gateway');
  const backend = kind === 'deepseek-acp' ? config.dshBackend : config[kind + 'Backend'];
  const upstream = kind === 'deepseek-acp' ? config.dshUpstream : config[kind + 'Upstream'];
  const apiBase = kind === 'deepseek-acp' ? config.dshApiBaseUrl : config[kind + 'ApiBaseUrl'];
  const apiModel = kind === 'deepseek-acp' ? config.dshApiModel : config[kind + 'ApiModel'];

  if (backend === 'proxy' && upstream === 'gateway') {
    const ids = proxy.gatewayShownIds(dataDir);
    return {
      sourceType: 'gateway',
      sourceLabel: 'API 网关',
      status: gw.configured(dataDir) ? 'ready' : 'unconfigured',
      statusLabel: gw.configured(dataDir) ? '可用' : '待配置 Key',
      models: ids.map(id => ({
        modelId: id,
        label: id,
        sourceType: 'gateway',
        sourceLabel: 'API 网关',
        status: 'available',
        statusLabel: '可用',
        builtinContextWindow: (() => { try { return gw.contextOf(dataDir, id) || null; } catch { return null; } })(),
      })),
    };
  }
  if (backend === 'proxy') {
    const list = proxy.companyModels(dataDir);
    return {
      sourceType: 'company-proxy',
      sourceLabel: '公司模型',
      status: list.length ? 'ready' : 'configured',
      statusLabel: '可用',
      models: list.map(m => ({
        modelId: m.id,
        label: m.label || m.id,
        sourceType: 'company-proxy',
        sourceLabel: '公司模型',
        status: 'available',
        statusLabel: '可用',
        builtinContextWindow: m.contextWindow || m.input || null,
      })),
    };
  }
  if (backend === 'api' || apiBase || apiModel) {
    const ownList = kind === 'codex' && Array.isArray(config.codexApiModels) && config.codexApiModels.length
      ? config.codexApiModels
      : (apiModel ? [apiModel] : []);
    return {
      sourceType: 'own-api',
      sourceLabel: '自有接口',
      status: apiBase ? 'configured' : 'unconfigured',
      statusLabel: apiBase ? '已配置' : '待完善',
      models: ownList.map(id => ({
        modelId: id,
        label: id,
        sourceType: 'own-api',
        sourceLabel: '自有接口',
        status: 'available',
        statusLabel: '可用',
        builtinContextWindow: null,
      })),
    };
  }
  // 沿用本机 CLI 配置
  const staticList = kind === 'deepseek-acp'
    ? []
    : (require('./model-options').MODEL_OPTIONS_BY_KIND[kind] || []);
  return {
    sourceType: 'local-cli',
    sourceLabel: '本机 CLI 配置',
    status: 'configured',
    statusLabel: '沿用本机配置',
    models: staticList.slice(0, 12).map(m => ({
      modelId: m.id,
      label: m.label || m.id,
      sourceType: 'local-cli',
      sourceLabel: '本机 CLI 配置',
      status: 'available',
      statusLabel: '可用',
      builtinContextWindow: defaultBuiltinContextWindow(kind, m.id),
    })),
  };
}

function readNamedApiSourcesReadOnly({ dataDir }) {
  if (!dataDir) return [];
  try {
    const sources = require('./api-sources').list(dataDir);
    const gw = require('./api-gateway');
    const out = [];
    for (const s of Array.isArray(sources) ? sources : []) {
      if (!s || !s.keySet) continue;
      const scope = gw.scope(dataDir, s.id);
      const shown = gw.shownModels(scope);
      const all = shown.length ? shown : gw.allModels(scope);
      if (!all.length) continue;
      out.push({
        id: `api-source:${s.id}`,
        provider: `api-source:${s.id}`,
        kind: '',
        label: s.label || 'API 网关',
        sourceType: 'gateway',
        sourceLabel: s.anthropicOnly ? 'Anthropic 源' : 'API 源',
        status: s.enabled !== false ? 'ready' : 'paused',
        statusLabel: s.enabled !== false ? '已启用' : '已停用',
        canSetDefault: false,
        defaultModel: s.model || '',
        models: all.map(id => ({
          modelId: id,
          label: id,
          sourceType: 'gateway',
          sourceLabel: s.label || 'API 网关',
          status: s.enabled !== false ? 'available' : 'unavailable',
          statusLabel: s.enabled !== false ? '可用' : '已停用',
          builtinContextWindow: (() => { try { return gw.contextOf(scope, id) || null; } catch { return null; } })(),
        })),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function decorateGroupModels(group, { overrides, defaultModel, agentWindow }) {
  const provider = normalizeProvider(group.provider || group.id);
  const defLower = String(defaultModel || '').trim().toLowerCase();
  const seen = new Set();
  const decorated = [];
  for (const m of Array.isArray(group.models) ? group.models : []) {
    const modelId = normalizeModelId(m.modelId || m.id);
    if (!modelId) continue;
    const dedupeKey = `${modelId.toLowerCase()}\u0000${String(m.subProvider || '').toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const builtin = Number.isFinite(Number(m.builtinContextWindow)) && Number(m.builtinContextWindow) > 0
      ? Math.round(Number(m.builtinContextWindow))
      : null;
    const override = resolveModelContextOverride(overrides, provider, modelId);
    const effective = override || builtin || null;
    decorated.push({
      provider,
      modelId,
      label: String(m.label || modelId),
      sourceType: m.sourceType || group.sourceType || 'local-cli',
      sourceLabel: m.sourceLabel || group.sourceLabel || '',
      status: m.status || 'available',
      statusLabel: m.statusLabel || '可用',
      statusNote: m.statusNote || '',
      isDefault: !!defLower && modelId.toLowerCase() === defLower,
      canSetDefault: group.canSetDefault !== false && m.status !== 'unavailable' && m.status !== 'upgrade-required',
      builtinContextWindow: builtin,
      overrideContextWindow: override,
      effectiveContextWindow: effective,
      hasOverride: override !== null,
      agentContextWindow: agentWindow || null,
    });
  }
  return {
    ...group,
    id: group.id || provider,
    provider,
    defaultModel: defaultModel || '',
    modelCount: decorated.length,
    overriddenCount: decorated.filter(m => m.hasOverride).length,
    models: decorated,
  };
}

function collectUnifiedModelPool({
  config = {},
  dataDir = '',
  homeDir = '',
  env = process.env,
  fsModule = fs,
  now = Date.now(),
  isCompany = undefined,
  runtimeCatalogs = {},
  codeagentStatus = null,
  codeagentUsage = null,
  codeagentCredit = null,
} = {}) {
  const explicitHome = typeof homeDir === 'string' && !!homeDir.trim();
  const resolvedHomeDir = explicitHome ? homeDir : os.homedir();
  const company = typeof isCompany === 'boolean'
    ? isCompany
    : (() => { try { return require('./distribution').target === 'company'; } catch { return false; } })();

  const overrides = normalizeContextOverrides(config.modelContextOverrides);
  const defaultModels = require('./default-model-preference');
  const modelOptions = require('./model-options');
  const agentWindows = safeObject(config.agentContextWindows) || {};
  const groups = [];

  // 1. CodeAgent（有本地缓存/号池/公司版环境时展示；公开无痕环境下若全空则静默不占位）
  const ca = readCodeAgentPoolSnapshotReadOnly({
    config,
    dataDir,
    homeDir: resolvedHomeDir,
    explicitHome,
    env,
    fsModule,
    codeagentStatus,
    codeagentUsage,
    codeagentCredit,
    now,
  });
  if (company || ca.models.length > 0 || ca.credit || ca.totalAccounts > 0) {
    const caDef = defaultModels.resolveDefaultModel('codeagent', config, ca.models.map(m => m.modelId));
    groups.push(decorateGroupModels({
      id: 'codeagent',
      provider: 'codeagent',
      kind: 'codeagent',
      label: GROUP_LABELS.codeagent,
      sourceType: 'codeagent-pool',
      sourceLabel: ca.totalAccounts > 1 ? `个人 + 号池（${ca.totalAccounts} 个号）` : '本机 CodeAgent 配置',
      status: ca.models.length > 0 || ca.readyAccounts > 0 ? 'ready' : 'configured',
      statusLabel: ca.readyAccounts > 0 ? '可用' : ca.models.length > 0 ? '已读取目录' : '沿用本机配置',
      canSetDefault: true,
      credit: ca.credit,
      models: ca.models,
    }, { overrides, defaultModel: caDef, agentWindow: null }));
  }

  // 2. Claude Code / Codex / DSH
  if (company) {
    for (const kind of ['claude', 'codex', 'deepseek-acp']) {
      const info = readCompanyToolModels({ kind, config, dataDir });
      const agentKey = kind === 'deepseek-acp' ? 'dsh' : kind;
      // 公司版这三组的默认模型与线路归「连接管理 / 启动中心」统一管辖（providers.<kind>.model / acp.companyApi.model / 网关默认），
      // 不走 models.defaults；模型池严格只读展示当前生效模型并关闭「设为默认」避免假成功。
      const configuredModel = kind === 'deepseek-acp'
        ? (config.dshApiModel || '')
        : (config[kind + 'ApiModel'] || '');
      const activeDefault = configuredModel
        || (info.sourceType === 'gateway' ? (() => { try { return require('./api-gateway').read(dataDir).model || ''; } catch { return ''; } })() : '')
        || (info.sourceType === 'company-proxy' ? (() => { try { return require('./company-model-proxy').DEFAULT_MODEL || ''; } catch { return ''; } })() : '')
        || (info.models[0]?.modelId || '');
      groups.push(decorateGroupModels({
        id: kind,
        provider: kind,
        kind,
        label: GROUP_LABELS[kind] || kind,
        sourceType: info.sourceType,
        sourceLabel: info.sourceLabel,
        status: info.status,
        statusLabel: info.statusLabel,
        canSetDefault: false,
        credit: null,
        models: info.models,
      }, { overrides, defaultModel: activeDefault, agentWindow: agentWindows[agentKey] || null }));
    }
  } else {
    // 非公司/个人版：纯只读读取 Claude / Codex 本地缓存与各内置目录，绝不修改任何 CLI 配置。
    // Claude Code
    const claudeSnap = (() => {
      if (Array.isArray(runtimeCatalogs?.claude) && runtimeCatalogs.claude.length) {
        return { models: runtimeCatalogs.claude, source: 'runtime' };
      }
      try {
        return require('./claude-model-catalog').buildClaudeModelSnapshot({ homeDir: resolvedHomeDir, fsModule, autoRefresh: false });
      } catch {
        return { models: modelOptions.MODEL_OPTIONS_BY_KIND.claude || [], source: 'static-fallback' };
      }
    })();
    const claudeIsApi = config.claudeBackend === 'api';
    const claudeModels = claudeIsApi && config.claudeApiModel
      ? [{
          modelId: config.claudeApiModel,
          label: config.claudeApiModel,
          sourceType: 'own-api',
          sourceLabel: '自定义 API',
          status: config.claudeApiKey ? 'available' : 'unavailable',
          statusLabel: config.claudeApiKey ? '可用' : '缺少 Key',
          builtinContextWindow: defaultBuiltinContextWindow('claude', config.claudeApiModel),
        }]
      : (claudeSnap.models || []).map(m => ({
          modelId: m.id,
          label: m.label || m.id,
          sourceType: 'subscription',
          sourceLabel: claudeSnap.source === 'claude-cli-cache' ? 'CLI 账号缓存' : claudeSnap.source === 'official-catalog' ? '官方目录缓存' : '本机订阅',
          status: m.disabled ? 'upgrade-required' : 'available',
          statusLabel: m.disabled && m.upgradeTo ? `需 ${m.upgradeTo}+` : '可用',
          builtinContextWindow: defaultBuiltinContextWindow('claude', m.id),
        }));
    groups.push(decorateGroupModels({
      id: 'claude',
      provider: 'claude',
      kind: 'claude',
      label: GROUP_LABELS.claude,
      sourceType: claudeIsApi ? 'own-api' : 'subscription',
      sourceLabel: claudeIsApi ? '自定义 API' : '本机订阅',
      status: 'ready',
      statusLabel: claudeIsApi ? '已配置' : '沿用本机配置',
      canSetDefault: true,
      credit: null,
      models: claudeModels,
    }, {
      overrides,
      defaultModel: defaultModels.resolveDefaultModel('claude', config, claudeModels.map(m => m.modelId)),
      agentWindow: agentWindows.claude || null,
    }));

    // Codex
    const codexCatalog = require('./codex-model-catalog');
    const codexConfigDir = env?.CODEX_HOME || path.join(resolvedHomeDir, '.codex');
    const codexCache = codexCatalog.readModelsCacheSnapshot(codexConfigDir, fsModule);
    const codexFromCache = codexCatalog.buildCodexModelOptions(codexCache.models);
    const codexIsApi = config.codexBackend === 'api';
    const codexRawList = codexIsApi && config.codexApiModel
      ? [{ id: config.codexApiModel, label: config.codexApiModel, source: 'own-api' }]
      : (Array.isArray(runtimeCatalogs?.codex) && runtimeCatalogs.codex.length
        ? runtimeCatalogs.codex
        : (codexFromCache.length ? codexFromCache : modelOptions.MODEL_OPTIONS_BY_KIND.codex || []));
    const codexModels = codexRawList.map(m => {
      const tuning = codexCatalog.describeCodexModelTuning(m.id, { models: codexCache.models, fsModule });
      const cw = tuning.maxContextWindow || tuning.contextWindow || defaultBuiltinContextWindow('codex', m.id);
      return {
        modelId: m.id,
        label: m.label || m.id,
        sourceType: codexIsApi ? 'own-api' : 'subscription',
        sourceLabel: codexIsApi ? '自定义 API' : (codexFromCache.length ? 'CLI 本地缓存' : '本机订阅'),
        status: 'available',
        statusLabel: '可用',
        builtinContextWindow: cw,
      };
    });
    groups.push(decorateGroupModels({
      id: 'codex',
      provider: 'codex',
      kind: 'codex',
      label: GROUP_LABELS.codex,
      sourceType: codexIsApi ? 'own-api' : 'subscription',
      sourceLabel: codexIsApi ? '自定义 API' : '本机订阅',
      status: 'ready',
      statusLabel: codexIsApi ? '已配置' : '沿用本机配置',
      canSetDefault: true,
      credit: null,
      models: codexModels,
    }, {
      overrides,
      defaultModel: defaultModels.resolveDefaultModel('codex', config, codexModels.map(m => m.modelId)),
      agentWindow: agentWindows.codex || null,
    }));

    // 其余已内置目录工具：DSH、DeepSeek、Antigravity、Kimi、Qwen
    const extraKinds = [
      { kind: 'deepseek-acp', sourceType: 'token-plan', sourceLabel: '本机 CLI 配置', agentKey: 'dsh' },
      { kind: 'deepseek', sourceType: 'own-api', sourceLabel: config.deepseekApiKey ? 'DeepSeek API（已配 Key）' : 'DeepSeek API（未配 Key）', status: config.deepseekApiKey ? 'ready' : 'unconfigured', statusLabel: config.deepseekApiKey ? '可用' : '未配置' },
      { kind: 'gemini', sourceType: 'subscription', sourceLabel: '本机订阅' },
      { kind: 'kimi', sourceType: 'subscription', sourceLabel: '本机订阅' },
      { kind: 'qwen', sourceType: 'token-plan', sourceLabel: '本机 CLI 配置', agentKey: 'qwen' },
    ];
    for (const item of extraKinds) {
      const list = Array.isArray(runtimeCatalogs?.[item.kind]) && runtimeCatalogs[item.kind].length
        ? runtimeCatalogs[item.kind]
        : (modelOptions.MODEL_OPTIONS_BY_KIND[item.kind] || []);
      if (!list.length) continue;
      const mapped = list.map(m => ({
        modelId: m.id,
        label: m.label || m.id,
        sourceType: item.sourceType,
        sourceLabel: item.sourceLabel,
        status: 'available',
        statusLabel: '可用',
        builtinContextWindow: Number(m.contextWindow) > 0 ? Math.round(Number(m.contextWindow)) : defaultBuiltinContextWindow(item.kind, m.id),
      }));
      groups.push(decorateGroupModels({
        id: item.kind,
        provider: item.kind,
        kind: item.kind,
        label: GROUP_LABELS[item.kind] || item.kind,
        sourceType: item.sourceType,
        sourceLabel: item.sourceLabel,
        status: item.status || 'configured',
        statusLabel: item.statusLabel || '沿用本机配置',
        canSetDefault: true,
        credit: null,
        models: mapped,
      }, {
        overrides,
        defaultModel: defaultModels.resolveDefaultModel(item.kind, config, mapped.map(m => m.modelId)),
        agentWindow: item.agentKey ? (agentWindows[item.agentKey] || null) : null,
      }));
    }
  }

  // 3. 已配置的命名 API 源 / 部门 API 网关（只读展示，不写任何源配置）
  for (const srcGroup of readNamedApiSourcesReadOnly({ dataDir })) {
    groups.push(decorateGroupModels(srcGroup, { overrides, defaultModel: srcGroup.defaultModel, agentWindow: null }));
  }

  const totalModels = groups.reduce((acc, g) => acc + g.modelCount, 0);
  const overriddenCount = Object.values(overrides).reduce((acc, m) => acc + Object.keys(m).length, 0);
  const readyGroups = groups.filter(g => g.status === 'ready' || g.status === 'configured').length;

  return {
    ok: true,
    generatedAt: now,
    readOnlyCliConfig: true,
    summary: {
      totalGroups: groups.length,
      readyGroups,
      totalModels,
      overriddenCount,
    },
    groups,
    overrides,
    codeagentCredit: ca.credit,
  };
}

module.exports = {
  MIN_CONTEXT_WINDOW,
  MAX_CONTEXT_WINDOW,
  CONTEXT_OVERRIDE_ERROR,
  INVALID_PROVIDER_ERROR,
  INVALID_MODEL_ERROR,
  GROUP_LABELS,
  normalizeProvider,
  normalizeModelId,
  isValidContextWindow,
  parseContextWindowOverride,
  formatContextWindow,
  normalizeContextOverrides,
  resolveModelContextOverride,
  withModelContextOverrideInJson,
  mergeContextOverridesPatch,
  resolveEffectiveContextWindow,
  setRuntimeContextOverrides,
  getRuntimeContextOverrides,
  sessionProviderAndModel,
  resolveSessionContextMetrics,
  summarizeCodeAgentCredit,
  collectUnifiedModelPool,
};
