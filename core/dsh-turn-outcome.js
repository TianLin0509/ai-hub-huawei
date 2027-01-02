'use strict';
// DSH 一轮结束时怎么算、失败时给用户哪句话（2026-11-24 WeLink 反馈：DSH 经常弹「上一轮执行失败 · Codex turn failed」）。
//
// 以前 Hub 把 DSH 除「完成 / 中断」以外的结束都当失败，其中「某一步写到了单步输出上限」（max-tokens）并不是失败：
// 回答已经写出来了，只是那一步停在上限处；这种结束也不带原因，界面只好兜底成写死的 Codex 文案。
// 口径和提示闸门（core/notice-gate.js）一致：只有这一轮真没跑成、要用户再发一次的，才显示「上一轮执行失败」，并给一句人话。

// DSH 终端模式事件日志里 turn/end 的 reason.kind（@deepseek-ai/dsh-session TurnEndReasonMap）。
function dshTurnStatus(kind) {
  if (kind === 'completed' || kind === 'max-tokens') return 'completed';
  // forked 只出现在分叉出来的会话开头（源会话那一轮在分叉点还没结束），不是这里执行失败。
  if (kind === 'aborted' || kind === 'interrupted' || kind === 'forked') return 'interrupted';
  return 'failed';
}

// 卡片模式走 ACP，DSH 的结束原因被桥换成 stopReason（max-tokens → max_tokens，blocked → refusal）。
function dshStopStatus(stopReason) {
  if (stopReason === 'end_turn' || stopReason === 'max_tokens') return 'completed';
  if (stopReason === 'cancelled') return 'interrupted';
  return 'failed';
}

const BLOCKED_TEXT = '这一轮被 DSH 的插件拦下了，没有调用模型；可以改一下再发';
const UNKNOWN_TEXT = 'DSH 这一轮没跑完，没有拿到具体原因；可以直接再发一次';
const TRANSPORT = /\bterminated\b|premature close|\bECONN[A-Z]+\b|fetch failed|socket hang up|other side closed|\bnetwork\b|stream ended (?:before|without)/i;
const TIMEOUT = /\btime(?:d)?\s*out\b|timeout/i;

// 从「400: {"error":{"message":"…"}}」这类原文里取出服务端给的那句话。
function serverMessage(text) {
  const start = text.indexOf('{');
  if (start < 0) return {};
  try {
    const body = JSON.parse(text.slice(start));
    const type = body?.error?.type ?? body?.type;
    const m = body?.error?.message ?? body?.message ?? (typeof body?.error === 'string' ? body.error : '');
    return {type, message:typeof m === 'string' ? m : ''};
  } catch { return {}; }
}

// DSH 报的失败原文 → 一行人话。公司反代给的中文提示原样保留（它已经讲清了卡在哪一步），只去掉协议外壳和内部标记。
function dshFailureText(raw, { kind, card = false } = {}) {
  if (kind === 'blocked' || raw === 'refusal') return BLOCKED_TEXT;
  let text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text) return UNKNOWN_TEXT;
  // ACP can wrap HTTP errors in "turn failed: …". Preserve the status
  // before extracting the JSON message, which may only say "internal".
  const status = /^(?:(?:turn failed|session prompt failed|internal error|error):\s*)*(?:HTTP(?: status)?\s+)?([45]\d\d)\b\s*[:：]?\s*/i.exec(text);
  const {message:inner, type} = serverMessage(text);
  const category = card && !status && ['authentication_error','rate_limit_error','server_error'].includes(type) ? type : '';
  if (inner) text = inner.trim();
  else if (status) text = text.slice(status[0].length).trim() || text;
  text = text.replace(/\s*\[connection interrupted\]\s*/gi, ' ').trim();
  if (/\b(?:(?:input(?: tokens?)?|prompt) (?:is )?too long|too many input tokens|range of input length should be|context_length_exceeded|maximum context length)\b/i.test(text))
    return '上下文过长，请缩短消息或单独发送 /compact 压缩上下文后再试。';
  if (category) return category+'：'+text.slice(0,160);
  if (/[一-鿿]/.test(text)) {
    // Keep protocol context for the card even if the translated message
    // contains no recognizable English code. Terminal messages stay unchanged.
    const prefix=card && status && !/已暂停|被暂停|手动暂停/.test(text) && /^(401|429|5\d\d)$/.test(status[1]) ? 'HTTP '+status[1]+'：' : '';
    return prefix+text.slice(0,200);
  }
  if (TRANSPORT.test(text)) return '和模型服务的连接中途断了，可以直接再发一次';
  if (TIMEOUT.test(text)) return '模型服务长时间没有回应，可以直接再发一次';
  const code = status ? `（HTTP ${status[1]}）` : '';
  return `DSH 调用模型失败${code}：${text.slice(0, 160)}`;
}

// Stored errors may still contain provider diagnostics. Only fixed messages
// may enter the reply body. Do not change the error used for runtime decisions.
function cardFailure(error, partial, exited, route) {
  // With no partial answer the existing exit notice is itself the reply.
  if(exited) return partial ? 'DSH 后端已退出，这一轮没有完成。请先核对结果，再决定是否重发。' : '';
  const text=String(error || '');
  if (/上下文.{0,6}(?:太长|超|过长)|请求太大|HTTP 413\b|context_length_exceeded|maximum context length|input too long/i.test(text))
    return '上下文过长，请缩短消息或单独发送 /compact 压缩上下文后再试。';
  if (/内容审核|content_filter|content exists risk/i.test(text))
    return '回复被内容审核拦下，请换个说法再试。';
  if (/已暂停|被暂停|手动暂停/.test(text))
    return '账号已暂停，请先恢复账号，或新建会话换一个账号。';
  if (/本会话固定用的.{1,40}已不在号池里/.test(text))
    return '这个会话固定用的账号已不在号池里，请新建会话重新选择账号。';
  if (/没有 .{1,60} 的权限，本会话固定用它/.test(text))
    return '当前账号没有此模型的权限，请新建会话选择有权限的账号。';
  if (/^服务端限流，服务端要求等待 [0-9]+ 秒，超过自动重试上限，请稍后再试。$/.test(text)) return text;
  const own=route==='own', company=route==='company';
  if (/invalid[_ ]api[_ ]key|authentication_error|HTTP 401\b|密钥无效/i.test(text))
    return own ? '自有接口认证失败，请检查接口密钥。' : company ? '公司模型认证失败，请检查登录状态。' : '模型认证失败，请检查密钥或登录状态。';
  if (/HTTP 40[13]\b|登录.{0,8}(?:失效|过期)|没有.{0,8}权限/i.test(text))
    return '模型服务拒绝了请求，请检查登录状态、模型权限和账号额度。';
  if (/exceeded your current quota|in good standing|insufficient[_ ](?:quota|balance)|quota (?:exceeded|(?:has been )?exhausted)|额度(?:已)?(?:用尽|耗尽|用完|不足)|余额不足/i.test(text))
    return '模型额度已用尽，请检查账号额度或更换模型后再试。';
  if (/HTTP 429\b|rate[_ ]limit|too many requests|限流|请求过于频繁/i.test(text))
    return own ? '自有接口请求过于频繁，请稍等再试。' : company ? '公司模型请求过于频繁，请稍等再试。' : '模型请求过于频繁，请稍等再试。';
  if (/HTTP 5\d\d\b|server_error|internal server error|服务方故障/i.test(text))
    return own ? '自有接口服务方出现故障，请稍后再试。' : company ? '公司模型服务暂时故障，请稍后再试。' : '模型服务方出现故障，请稍后再试。';
  if (text===BLOCKED_TEXT) return text;
  if (partial){
    if (TRANSPORT.test(text) || /中途(?:超时)?断开|连接中途断了|没有正常结束/.test(text))
      return '和模型服务的连接中途断了，请先核对结果，再决定是否重发。';
    return '请先核对结果，再决定是否重发。';
  }
  if (text===UNKNOWN_TEXT) return text;
  if (text==='模型服务长时间没有回应，可以直接再发一次') return text;
  if (TRANSPORT.test(text) || /连接中途断了|中途断开|连接失败|连不上|网络或代理不通/.test(text))
    return '连接模型服务失败，请检查网络和服务地址后再试。';
  return '模型请求失败，请稍后重试或查看输入框旁的详情。';
}

// ACP locally numbers chunks without a native messageId as message:<n>.
// Hub command receipts (including goal completion) are not journal boundaries.
function forkAnswerId(turn) {
  if (turn?.status !== 'completed') return null;
  const prefix = turn.id + ':message:';
  const answer = turn.items?.findLast(item => item.type === 'agentMessage' &&
    !item.live && !item.hubFailureNotice && item.text?.trim() &&
    item.id?.startsWith(prefix) && !/^message:\d+$/.test(item.id.slice(prefix.length)));
  return answer?.id.slice(prefix.length) || null;
}

module.exports = { forkAnswerId, dshTurnStatus, dshStopStatus, dshFailureText, cardFailure, BLOCKED_TEXT, UNKNOWN_TEXT };
