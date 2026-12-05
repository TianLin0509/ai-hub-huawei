'use strict';
// 失败分类：把接口 / 工具循环 / 旧路径抛出的各种错误归成几类，决定降级还是直停，并给一句人话。
// 规则（方案第四节 + 评审）：
//   auth     登录失效（401 / 403）→ 直停，不连环降级（卡片、终端用的是同一个 CodeAgent 登录，换档照样失败），提示重新登录或检查密钥
//   aborted  用户取消 → 直停
//   timeout / rate / proxy / stream / protocol / steps / forbidden / upstream → 可降到兜底链下一档
// 已经产生副作用的轮次（actions 非空）不降级——由兜底链统一处理（chain.js）。

const KIND = {
  TIMEOUT: 'timeout',       // 整次或首包超时
  RATE: 'rate',             // 429，或排队超过上限
  AUTH: 'auth',             // 401 / 403
  PROXY: 'proxy',           // 本机代理没起来、连不上、地址缺失
  STREAM: 'stream',         // 流中断（已重试仍断）
  PROTOCOL: 'protocol',     // 模型不出 tool_calls 却把调用写在正文里，或返回格式坏
  STEPS: 'steps',           // 工具循环超过步数上限
  FORBIDDEN: 'forbidden',   // 只读功能尝试调用副作用工具
  ACTION_LIMIT: 'action-limit', // 本轮有副作用的调用超过上限，已停下（不降级）
  UPSTREAM: 'upstream',     // 上游 5xx、400 等其他模型侧错误
  ABORTED: 'aborted',       // 用户取消
  OTHER: 'other',
};
const NO_FALLBACK = new Set([KIND.AUTH, KIND.ABORTED, KIND.ACTION_LIMIT]);

const TEXT = {
  timeout: '模型响应超时',
  rate: '模型服务繁忙（限流或排队过久）',
  proxy: '本机模型代理暂时连不上',
  stream: '回答中途断流',
  protocol: '模型没按工具格式回答',
  steps: '工具步骤超过上限仍没给出答复',
  forbidden: '只读功能尝试执行动作，已拦下',
  'action-limit': '这一轮要执行的动作超过上限，已停下',
  upstream: '模型服务返回错误',
  aborted: '已取消',
  other: '调用失败',
};
const authText = source => (source === 'gateway'
  ? '部门 API 网关密钥无效或已过期，请到「设置 → 自有 API → API 网关」检查密钥'
  : 'CodeAgent 登录已失效：请重新登录 CodeAgent；如果你用的是部门 API 密钥，请到「设置 → 自有 API → API 网关」配置密钥');

/**
 * @typedef {{kind:string, fallback:boolean, message:string, status?:number, code?:string, detail?:string}} Failure
 */

function make(kind, { status, code, detail, source } = {}) {
  const message = kind === KIND.AUTH ? authText(source) : TEXT[kind] || TEXT.other;
  return { kind, fallback: !NO_FALLBACK.has(kind), message, ...(status ? { status } : {}), ...(code ? { code } : {}), ...(detail ? { detail: String(detail).slice(0, 300) } : {}) };
}

// err 可以是：Error（带 status / code / name）、已经分好类的 Failure、HTTP 状态码数字。
function classify(err, { source } = {}) {
  if (err && typeof err === 'object' && err.kind && typeof err.fallback === 'boolean') return err;
  if (typeof err === 'number') return fromStatus(err, { source });
  const e = err || {};
  const status = Number(e.status || e.statusCode || 0) || 0;
  const code = String(e.code || e.cause?.code || '');
  const name = String(e.name || '');
  const msg = String(e.message || e || '');
  if (e.featureFailure) return make(e.featureFailure, { status, code, detail: msg, source });
  if (name === 'AbortError' && e.userAbort) return make(KIND.ABORTED, { detail: msg });
  if (code === 'USER_ABORT') return make(KIND.ABORTED, { detail: msg });
  if (status) return fromStatus(status, { source, code, detail: msg });
  if (code === 'TIMEOUT' || name === 'TimeoutError' || /timeout|timed out|超时/i.test(msg)) return make(KIND.TIMEOUT, { code, detail: msg });
  if (code === 'QUEUE_TIMEOUT') return make(KIND.RATE, { code, detail: msg });
  if (['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'PROXY_NOT_READY'].includes(code)
    || /fetch failed|反代还没准备好|代理.*(没|未)(准备好|启动)|ECONNREFUSED/i.test(msg)) return make(KIND.PROXY, { code, detail: msg });
  if (code === 'STREAM_BROKEN' || /terminated|premature close|stream (ended|interrupted)/i.test(msg)) return make(KIND.STREAM, { code, detail: msg });
  if (name === 'AbortError') return make(KIND.TIMEOUT, { detail: msg });
  return make(KIND.OTHER, { code, detail: msg });
}

function fromStatus(status, { source, code, detail } = {}) {
  if (status === 401 || status === 403) return make(KIND.AUTH, { status, code, detail, source });
  if (status === 429) return make(KIND.RATE, { status, code, detail });
  if (status === 408 || status === 504) return make(KIND.TIMEOUT, { status, code, detail });
  if (status === 502 || status === 503) return make(KIND.PROXY, { status, code, detail });
  return make(KIND.UPSTREAM, { status, code, detail });
}

// 抛一个已分类的错误（工具循环、客户端内部用）。
function fail(kind, detail, extra = {}) { return Object.assign(new Error(detail || TEXT[kind] || kind), { featureFailure: kind, ...extra }); }

module.exports = { KIND, classify, make, fail, authText };
