'use strict';
// 纯文字功能「接口优先」（2026-12-05）：输入由 Hub 在触发时一次拼好，先经本机公司模型接口单轮作答
// （core/feature-runtime 的 runInterface），不起 CodeAgent 会话或命令行进程；接口不可用时回到功能原来的路径。
//
// 什么时候直接走原路径：运行时模块还不存在、本功能的「方式」不是接口、内容超过接口单次上限。
// 接口失败怎么办：
//   - 用户取消：原样抛出，不换路重问；
//   - 登录失效（401 / 403）：直接报「重新登录」，不降级——原路径用的是同一个登录，换了照样失败；
//   - 其余（代理没起来、429、超时、流中断、空回答）：降到原路径，并给一行「已改用 X，原因 Y」。
// 纯文字功能没有副作用，降级重问不会重复执行任何动作。

const DEFAULT_MAX_CHARS = 60000; // 约 32k token 以内，64k 上下文的模型留足回答空间

function loadRuntime() {
  try { return require('./feature-runtime'); } catch { return null; }
}

// runtime：对象直接用；函数则每次调用时取（主进程注入 loadRuntime，地基模块晚到也能接上）；不传时按需加载。
// 传 null 表示本调用方没有接入接口（例如单测里构造的老对象），一律走原路径。
function pick(runtime) {
  if (typeof runtime === 'function') { try { return runtime() || null; } catch { return null; } }
  return runtime === undefined ? loadRuntime() : runtime;
}

function statusOf(error) {
  const n = Number(error?.status ?? error?.statusCode ?? error?.httpStatus);
  return Number.isFinite(n) ? n : 0;
}

/** 失败分类：aborted 取消 / auth 登录失效 / fallback 可降级。 */
function classify(error, signal) {
  if (signal?.aborted || error?.aborted || error?.name === 'AbortError' || error?.kind === 'aborted' || error?.code === 'ABORTED') return 'aborted';
  const kind = String(error?.kind || error?.code || '').toLowerCase();
  if (kind === 'auth' || kind === 'unauthorized' || kind === 'forbidden') return 'auth';
  const status = statusOf(error);
  if (status === 401 || status === 403) return 'auth';
  return 'fallback';
}

function reasonOf(error) {
  if (error && typeof error.fallback === 'boolean' && error.message && error.kind !== 'other') return String(error.message).slice(0, 60);
  const kind = String(error?.kind || error?.code || '').toLowerCase();
  const status = statusOf(error);
  if (status === 429 || kind === 'rate' || kind === 'rate-limit' || kind === '429') return '接口排队已满';
  if (error?.timedOut || kind === 'timeout') return '接口超时';
  if (kind === 'proxy' || kind === 'proxy-unavailable' || kind === 'econnrefused') return '本机模型代理不可用';
  if (kind === 'empty') return '接口没有返回正文';
  const msg = String(error?.message || error || '接口调用失败').replace(/\s+/g, ' ').trim();
  return msg.length > 60 ? msg.slice(0, 60) + '…' : msg;
}

function textOf(result) {
  if (typeof result === 'string') return result;
  if (!result || typeof result !== 'object') return '';
  if (typeof result.text === 'string') return result.text;
  if (typeof result.content === 'string') return result.content;
  const choice = result.choices?.[0]?.message?.content;
  return typeof choice === 'string' ? choice : '';
}

function modeOf(plan) { return typeof plan === 'string' ? plan : plan?.mode || ''; }

/** 本功能这次是否会走接口（只看设置与运行时，不发请求）。给「能不能用」探测用。 */
async function willUseInterface(feature, { runtime } = {}) {
  const rt = pick(runtime);
  if (!rt || typeof rt.runInterface !== 'function' || typeof rt.resolveRuntime !== 'function') return false;
  try { return modeOf(await rt.resolveRuntime(feature)) === 'interface'; } catch { return false; }
}

const recent = [];
function record(metric) {
  recent.push(metric); if (recent.length > 50) recent.shift();
  try { console.info(`[interface-first] ${metric.feature} ${metric.ok ? 'ok' : metric.kind} ${metric.ms}ms`
    + (metric.usage ? ` in=${metric.usage.prompt_tokens ?? metric.usage.input ?? '?'} out=${metric.usage.completion_tokens ?? metric.usage.output ?? '?'}` : '')); } catch { /* 日志不可写不影响作答 */ }
}

/**
 * 接口优先跑一次纯文字任务。
 * @param {object} o
 * @param {string} o.feature        功能编号（与「功能使用的 Agent」设置同名，如 text / forum / progress）
 * @param {string} [o.system]       系统提示（规则、输出格式）
 * @param {string} o.prompt         用户提问（Hub 已拼好的全部材料）
 * @param {number} [o.timeoutMs]
 * @param {AbortSignal} [o.signal]
 * @param {(note?:object)=>any} o.legacy  原路径；降级时收到 { text, reason, to }
 * @param {string} [o.legacyLabel]  原路径在提示里叫什么（如「CodeAgent 会话」）
 * @param {(note:object)=>void} [o.onFallback]
 * @param {(metric:object)=>void} [o.onMetric]
 * @param {(text:string, info:object)=>any} [o.wrap]  把接口回答包成与原路径相同的返回形状
 * @param {'high'|'normal'|'low'} [o.priority]  并发名额紧张时的先后（批量任务用 low）
 * @param {number} [o.maxChars]
 * @param {object|Function|null} [o.runtime] 运行时；函数则调用时取；null 表示不接接口；不传时按需加载 core/feature-runtime
 */
async function interfaceFirst({ feature, system = '', prompt, timeoutMs = 120000, signal, legacy, legacyLabel = 'CodeAgent',
  onFallback, onMetric, wrap, priority = 'normal', maxChars = DEFAULT_MAX_CHARS, runtime } = {}) {
  if (typeof legacy !== 'function') throw new Error('interfaceFirst 需要原路径');
  const rt = pick(runtime);
  if (!rt || typeof rt.runInterface !== 'function') return legacy();
  let plan = null;
  try { plan = typeof rt.resolveRuntime === 'function' ? await rt.resolveRuntime(feature) : null; } catch { plan = null; }
  if (modeOf(plan) !== 'interface') return legacy();
  const fallback = reason => {
    const note = { feature, from: '接口', to: legacyLabel, reason, text: `已改用 ${legacyLabel}，原因：${reason}` };
    try { onFallback?.(note); } catch { /* 提示失败不影响作答 */ }
    try { rt.noteFallback?.(note); } catch { /* 运行时没有这个钩子 */ }
    // 记住降级（地基的「30 分钟内从降级后的那档起」与界面「改回」），免得每次先撞一遍失败
    try { if (plan?.chain?.[0]) rt.noteDowngrade?.(feature, plan.chain[0], 'interface', reason); } catch { /* 运行时没有这个钩子 */ }
    return legacy(note);
  };
  // 超限（发布前审查 ⑥）：手动指定了「接口」时不偷偷走旧路，报错让用户改方式或缩短内容；否则降到原路径。
  if (String(system).length + String(prompt || '').length > maxChars) {
    if (plan?.manual) throw Object.assign(new Error(`内容超过接口单次上限（约 ${maxChars} 字）：你在设置里指定了「接口」，没有自动改用 ${legacyLabel}；请缩短内容或在设置里改方式`), { kind: 'too-long', noFallback: true });
    return fallback('内容超过接口单次上限');
  }
  const started = Date.now();
  const metric = extra => { const m = { feature, mode: 'interface', ms: Date.now() - started, ...extra }; record(m); try { onMetric?.(m); } catch { /* 统计失败不影响作答 */ } };
  let result, failure = null;
  try {
    // 运行时契约：不抛异常，失败为 { ok:false, failure:{ kind, fallback, message } }；这里对抛出的错误同样按失败处理
    result = await rt.runInterface({ feature, system, messages: [{ role: 'user', content: String(prompt || '') }],
      ...(plan?.model ? { model: plan.model } : {}), ...(plan?.source ? { source: plan.source } : {}), timeoutMs, signal, priority });
    if (result && result.ok === false) failure = result.failure || { kind: 'other', fallback: true, message: '接口调用失败' };
    else if (!textOf(result).trim()) failure = { kind: 'empty', fallback: true, message: '接口没有返回正文' };
  } catch (error) {
    failure = toFailure(error, signal, rt);
  }
  if (failure) {
    const kind = signal?.aborted ? 'aborted' : classify(failure, signal);
    metric({ ok: false, kind: failure.kind || kind });
    if (kind === 'aborted') throw Object.assign(new Error('已取消'), { aborted: true, kind: 'aborted' });
    if (kind === 'auth') {
      throw Object.assign(new Error(failure.message && /登录|密钥|key/i.test(failure.message) ? failure.message : '公司模型登录已失效：请重新登录 CodeAgent（或检查部门 API 密钥）后重试'),
        { kind: 'auth', status: statusOf(failure) || 401, noFallback: true });
    }
    const reason = reasonOf(failure);
    // 用户在设置里手动指定了「接口」、或运行时判定不可降级（兜底链为空）：不自动换，只报原因
    if (plan?.manual || failure.fallback === false || (Array.isArray(plan?.chain) && !plan.chain.length)) {
      throw Object.assign(new Error(`接口没调通：${reason}`), { kind: failure.kind || 'other', noFallback: true });
    }
    return fallback(reason);
  }
  const text = textOf(result).trim();
  const info = { via: 'interface', source: result?.source || plan?.source || 'company', ...(plan?.gatewayId ? { gatewayId: plan.gatewayId } : {}), model: result?.model || plan?.model || '', usage: result?.usage || null, ms: Date.now() - started };
  metric({ ok: true, model: info.model, usage: info.usage });
  return wrap ? wrap(text, info) : text;
}

// 抛出的错误 → 失败对象：优先用运行时自带的分类（classifyFailure），没有就按状态码 / 名称粗分。
function toFailure(error, signal, rt) {
  if (signal?.aborted) return { kind: 'aborted', fallback: false, message: '已取消' };
  try { if (typeof rt?.classifyFailure === 'function') { const f = rt.classifyFailure(error); if (f && f.kind) return f; } } catch { /* 用下面的粗分 */ }
  const kind = classify(error, signal);
  return { kind: kind === 'fallback' ? String(error?.kind || 'other') : kind, fallback: kind === 'fallback', message: String(error?.message || error || ''), status: statusOf(error) || undefined, timedOut: !!error?.timedOut };
}

module.exports = { interfaceFirst, loadRuntime, willUseInterface, classify, reasonOf, textOf, recent: () => recent.slice(), DEFAULT_MAX_CHARS };
