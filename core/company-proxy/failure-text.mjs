// Plain-words failure reasons for the company-model proxy, and the protocol-defined way to report a failure
// after a streaming response has already started (headers sent):
//   Anthropic Messages  -> event: error         data: { type: 'error', error: { type, message } }
//   OpenAI Responses    -> event: response.failed data: { type, response: { status: 'failed', error: { code, message } } }
//   Chat Completions    -> data: { error: { type, message } }   (what OpenAI-compatible SDKs read as a stream error)
// Messages name the step that failed (login, identity, signature, network to the upstream, upstream HTTP status,
// timeout, broken stream); they never carry upstream bodies, URLs, tokens or prompts.

const STEPS = [
  [/ACCESS_TOKEN|CREDENTIAL|LOGIN/, '读取登录信息（CodeAgent 登录可能过期，打开 CodeAgent 登录一下）'],
  [/IDENTITY/, '身份校验（向公司服务确认登录身份）'],
  [/SIGNATURE|SIGNER|KERNEL/, '请求签名（CodeAgent 签名模块）'],
  [/FIRST_FRAME_TIMEOUT/, '等公司模型开始回答（连着但一直没有内容回来，已自动重试过）'],
  [/STREAM_BROKEN_BEFORE_FIRST_FRAME|EMPTY_STREAM/, '接收公司模型的回答（还没回内容连接就断了或回了空内容，已自动重试过）'],
  [/TIMEOUT|DEADLINE/, '等待公司上游超时'],
  [/GENERATION_REQUEST_FAILED|L1_REQUEST_FAILED|DISPATCH/, '连接公司模型服务（网络或代理不通）'],
  [/MODEL_NOT_ALLOWED|MODEL_UNVERIFIED|MODEL_MAPPING/, '选择模型（这个模型不在公司可用清单里）'],
  [/^L1_(MESSAGE|TOOL|REQUEST|STOP|TEMPERATURE|MAX_TOKENS|THINKING|STREAM|INCLUDE|CODEX|REASONING)/, '整理请求（请求里有公司接口不支持的内容）'],
];

export function failureStep(code = '') {
  const text = String(code || '');
  for (const [pattern, step] of STEPS) if (pattern.test(text)) return step;
  return '';
}

// 401 = the company service did not accept the login; 403 = it knows who you are but refused this call
// (login revoked elsewhere, no permission for this model, or quota used up). Claude Code adds its own
// "Please run /login" to any 401/403; that would start an Anthropic login, which does not help here.
const HTTP_MEANING = status => status === 400 ? '请求格式不被接受' : status === 401 ? '公司服务不认这次登录'
  : status === 403 ? '公司服务拒绝了这次调用，常见是登录已在别处失效、账号没有这个模型的权限或额度用完'
  : status === 404 ? '接口地址不对' : status === 413 ? '请求太大，上下文太长，公司模型拒收' : status === 429 ? '限流' : status >= 500 ? '公司服务端出错' : '请求被拒绝';
// 413: the conversation has grown past what the company gateway accepts; resending the same request fails again,
// so the advice points at shrinking the context instead of retrying.
const HTTP_ADVICE = status => status === 413 ? '压缩上下文后继续，或新开会话接着聊。'
  : status === 401 ? '打开 CodeAgent 重新登录一下；不用在 Claude Code 里运行 /login。'
  : status === 403 ? '先在 CodeAgent 里用同一个模型发一句试试，不行就重新登录 CodeAgent；不用在 Claude Code 里运行 /login。' : '';

/** Before the stream: the provider threw. -> plain words with the step and a short code. */
export function preStreamMessage(error, { timedOut = false } = {}) {
  const code = typeof error?.code === 'string' && /^[A-Z0-9_]{2,80}$/.test(error.code) ? error.code : '';
  if (timedOut) return '公司模型这次没有回复：等待公司上游超时（请求超过了反代的等待时间）。可以直接重试。';
  const step = failureStep(code);
  return `公司模型这次没有回复：卡在「${step || '调用公司上游'}」这一步${code ? `（${code}）` : ''}。可以直接重试；反复出现请到 Token 页「部门 API」点任一工具的「设置」，在「公司模型」里看公司模型反代的状态。`;
}

// Credentials and personal fields an upstream error body may echo back. The detail is shown in the UI and also
// written to diagnostics/company-model-proxy.log (r38b review P1), so it is masked here, before either sees it.
// Separator between a field name and its value: `key: v`, `key=v`, JSON `"key":"v"`, escaped `\"key\":\"v\"`.
const SEP = String.raw`((?:\\*["'])?\s*[:=：]\s*(?:\\*["'])?)`;
// Cookie / Set-Cookie carry many name=value pairs (theme=light; SESSION=…; JSESSIONID=…): mask the whole header
// value up to the end of the line or a quote (r38b re-review P1, 2026-11-18). Authorization schemes such as Digest
// carry several comma-separated parts: mask up to the line end, a quote or `;`.
const COOKIE_HEADER = new RegExp(String.raw`(?<![A-Za-z0-9_-])(set-cookie|cookie)${SEP}[^\r\n"'\\]+`, 'gi');
const AUTH_HEADER = new RegExp(String.raw`(?<![A-Za-z0-9_-])(proxy-authorization|authorization)${SEP}[^\r\n;]+`, 'gi');
const FIELD_NAMES = [
  'x-api-key', String.raw`api[-_]?key`, 'apikey', String.raw`access[-_]?key`, String.raw`secret[-_]?key`, String.raw`private[-_]?key`,
  // Any token / session / ticket style name: access_token, x-csrf-token, SESSION, JSESSIONID, PHPSESSID, ticket, jwt.
  String.raw`[A-Za-z0-9_-]*(?:token(?!s)|session|sessid|ticket|csrf|xsrf|jwt|secret|credential|passw(?:or)?d)[A-Za-z0-9_-]*`,
  'pwd', 'sid', 'signature', 'sign', 'ak', 'sk',
  String.raw`employee(?:[-_]?(?:id|no|number))?`, String.raw`emp[-_]?no`, String.raw`staff[-_]?id`, String.raw`user[-_]?(?:id|name)`,
  'username', 'uid', 'account', '工号', '账号', '口令', '密码',
].join('|');
// A value right after an opening quote runs to the closing quote (a quoted password may contain spaces);
// otherwise it runs to the next space or delimiter, skipping a leading scheme word (Bearer / Basic / Token).
const SECRET_FIELDS = new RegExp(String.raw`(?<![A-Za-z0-9_])(${FIELD_NAMES})${SEP}(?:(?<=["'])[^"'\\\r\n]+|(?:(?:bearer|basic|token)\s+)?[^\s"',;&，；]{2,})`, 'gi');
export function redactSecrets(text) {
  return String(text || '')
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 <已隐去>')
    .replace(COOKIE_HEADER, '$1$2<已隐去>')
    .replace(AUTH_HEADER, '$1$2<已隐去>')
    .replace(SECRET_FIELDS, '$1$2<已隐去>')
    .replace(/\beyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{4,}){1,2}/g, '<令牌已隐去>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<邮箱>')
    // Long opaque strings (keys, tokens, signatures) and long digit runs (employee or phone numbers).
    .replace(/[A-Za-z0-9_+/=-]{24,}/g, m => (/\d/.test(m) && /[A-Za-z]/.test(m) ? '<已隐去>' : m))
    .replace(/(?<![A-Za-z0-9_])[A-Za-z]?\d{7,}(?![A-Za-z0-9_])/g, '<编号已隐去>');
}

// Only short plain text from an upstream error body, with credentials masked and anything URL- or host-like removed.
export function safeUpstreamDetail(text) {
  let message = '';
  try {
    const json = JSON.parse(text);
    // Company gateways answer in several shapes; take the first readable reason, then a bare code.
    const pick = [json?.error?.message, json?.message, json?.msg, json?.errorMessage, json?.error_msg, json?.errMsg,
      json?.detail, json?.error_description, json?.error, json?.data?.message, json?.data?.msg]
      .find(v => typeof v === 'string' && v.trim());
    const code = [json?.error?.code, json?.code, json?.errorCode, json?.error_code, json?.error?.type]
      .find(v => (typeof v === 'string' && v.trim()) || Number.isFinite(v));
    message = pick ? String(pick) : code !== undefined ? `错误码 ${code}` : '';
  } catch {
    // Not JSON: an HTML page here means a gateway or firewall answered, not the model service.
    if (/^\s*<(?:!doctype|html|head|body)/i.test(String(text || ''))) message = '上游回的是网页而不是接口错误，多半是网关或防火墙拦下了';
  }
  message = redactSecrets(message).replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '').replace(/\b[\w-]+(?:\.[\w-]+){2,}\b/g, '').replace(/\s+/g, ' ').trim();
  return message.slice(0, 160);
}

/** Before the stream: the upstream answered with an HTTP error. */
export function upstreamHttpMessage(status, detail = '') {
  const advice = HTTP_ADVICE(status);
  return `公司模型上游返回 HTTP ${status}（${HTTP_MEANING(status)}）${detail ? '：' + detail : ''}。${advice}`;
}

// 上下文超过模型上限（Issue #44，2026-12-03）：Claude Code 见到 HTTP 413 只显示自己写死的「Request too large (max 32MB)」，
// 不看我们给的人话，也不把它当成「上下文太长」——自动压缩不补救，/compact 撞同一堵墙时也不会丢掉最早几轮重试。
// 它只认 400 + 含「prompt is too long」的报错（形如 prompt is too long: N tokens > M maximum），认出后 /compact 会截掉最早的几轮再试。
// 所以 Claude 会话（/v1/messages）遇到上游 413 或「超上下文」类报错，统一改成这一种，人话跟在后面。
const CONTEXT_OVERFLOW = /maximum context length|context[_ ]length[_ ]exceeded|上下文.{0,6}(超|过长|超出|超过|太长)|prompt is too long|too many (input )?tokens|input .*too long|exceeds? .*(context|max(imum)? (input|model) length)|max_model_len|对话太长|超出了.{0,40}上下文上限/i;
export function isContextOverflow(status, text = '') {
  // 413 也要看原文（复核 P2）：原文有超上下文特征、或上游没给正文才改写；「附件过大」这类真的体积超限保持原样。
  const body = String(text || '');
  if (![400, 413, 422].includes(status)) return false;
  return CONTEXT_OVERFLOW.test(body) || (status === 413 && !body.trim());
}
// 上游原话里带了数字就照协议格式写出来（vLLM：maximum context length is M tokens. However, you requested N tokens），
// Claude Code 按差值决定截掉多少轮；没有数字也能认，只是按它自己的默认比例截。
function overflowNumbers(text) {
  const s = String(text || '');
  const ptl = /prompt is too long[^0-9]*(\d+)\s*tokens?\s*>\s*(\d+)/i.exec(s);
  if (ptl) return { used: Number(ptl[1]), max: Number(ptl[2]) };
  const max = /maximum (?:context|input)? ?length (?:is |of )?(\d+)/i.exec(s);
  const used = /(?:requested|have|contains?|got|resulted in)\s+(\d+)\s*(?:input )?tokens?/i.exec(s);
  return max && used && Number(used[1]) > Number(max[1]) ? { used: Number(used[1]), max: Number(max[1]) } : null;
}
export function promptTooLongMessage(status, text = '') {
  const n = overflowNumbers(text);
  return `prompt is too long${n ? `: ${n.used} tokens > ${n.max} maximum` : ''}。上下文超过了模型一次能读的上限（上游 HTTP ${status}），`
    + '原样重发还会失败：请按两下 Esc 回退几轮、输入 /compact 压缩，或新开会话接着做。';
}
export function promptTooLongBody(status, text = '') {
  return JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: promptTooLongMessage(status, text) } });
}

/** After the stream started: why it broke, in plain words. */
export function midStreamMessage(error, { timedOut = false, who = '' } = {}) {
  const from = who || '公司模型', side = who ? '接口' : '上游';
  if (timedOut) return who ? `${who}的回复中途超时断开，这一轮没有完成，请重试。` : '公司模型的回复中途超时断开（超过了反代的等待时间），这一轮没有完成，请重试。';
  const kind = midStreamKind(error);
  const why = kind === 'disconnected' ? (who ? '和接口的连接中途断开' : '和公司上游的连接中途断开')
    : { truncated: `${side}的流没有正常结束`, 'bad-json': `${side}发来了无法解析的内容`, 'bad-tool': `${side}返回的工具调用不完整`,
      'upstream-error': `${side}在流里报了错${error?.detail ? `（${error.detail}）` : ''}`, 'model-mismatch': `${side}回答里的模型名和请求的不一致`,
      'model-unseen': `${side}的回答没有写明是哪个模型`, 'content-filter': `回答被${side}的内容审核拦下`,
      'bad-finish': `${side}用不认识的原因结束了回答`, 'bad-content': `${side}发来了不支持的内容` }[kind];
  // 这几种原样重试多半还会失败，不能只说「请重试」（#3185）。
  const next = kind === 'content-filter' ? '请换个说法再试' : ['upstream-error', 'model-mismatch', 'model-unseen', 'bad-finish', 'bad-content'].includes(kind) ? '请重试；还不行就换个模型' : '请重试';
  return `${from}的回复中途失败：${why}，这一轮没有完成，${next}。`;
}
// 中途失败的类别，也写进反代日志。认不出的才算「连接中途断开」：以前上游报错、模型名对不上也被说成断线（#3185）。
export function midStreamKind(error) {
  if (error?.upstreamError) return 'upstream-error';
  const raw = String(error?.message || error?.code || '');
  if (/model identity was not observed/i.test(raw)) return 'model-unseen';
  if (/model identity/i.test(raw)) return 'model-mismatch';
  if (error?.finish === 'content_filter' || /finish reason: content_filter/i.test(raw)) return 'content-filter';
  if (/Unsupported upstream finish reason/i.test(raw)) return 'bad-finish';
  if (/Unsupported upstream content/i.test(raw)) return 'bad-content';
  if (/DONE|finish_reason|Truncated|ended/i.test(raw)) return 'truncated';
  if (/JSON/i.test(raw)) return 'bad-json';
  if (/tool/i.test(raw)) return 'bad-tool';
  if (/stream error/i.test(raw)) return 'upstream-error';
  return 'disconnected';
}
// 日志用：类别 + 系统错误码（只留大写字母、数字和下划线，不带原文）。
export function midStreamLogLine(error) {
  const code = String(error?.cause?.code || error?.code || '');
  return `kind=${midStreamKind(error)}${/^[A-Z][A-Z0-9_]{2,40}$/.test(code) ? ` code=${code}` : ''}`;
}
// 流内报错会直接显示给用户，也可能被一键反馈带走：再遮掉多字母工号、两段域名、主机:端口、本机路径和「password is …」。
const maskLocal = text => String(text || '')
  .replace(/[A-Za-z]:\\[^\s，。；]+|\/(?:home|Users)\/[^\s，。；]+/g, '<路径>')
  .replace(/\b[\w-]+(?:\.[\w-]+)*\.(?:com|cn|net|org|io|local|internal)(?::\d+)?\b/gi, '<地址>')
  .replace(/\b(?=[A-Za-z][\w.-]*:\d{2,5}\b)(?:localhost|[\w]*[-.\d][\w.-]*):\d{2,5}\b/g, '<地址>')   // 「code:429」「status:401」要留着：按它们判断限流、登录
  .replace(/(?<![A-Za-z0-9])[A-Za-z]{1,4}\d{6,}(?![A-Za-z0-9])/g, '<编号已隐去>')
  .replace(/\bsk-[\w-]{6,}/gi, '<已隐去>')
  .replace(/(password|passwd|secret|token|key|密码|口令)(\s+is\s+|\s*是\s*)(?!(?:invalid|expired|revoked|missing|required|not|too|empty|incorrect|wrong|disabled|无效|过期|空|错)(?![\w-]))[^\s，。；,;]+/gi, '$1$2<已隐去>');
// 上游在流里发来的报错：带标记和去敏后的简短原因。
export function upstreamStreamError(raw) {
  return Object.assign(new Error('Upstream stream error'), { status: 502, code: 'unsupported_protocol', upstreamError: true,
    detail: maskLocal(safeUpstreamDetail(JSON.stringify({ error: typeof raw === 'object' ? raw : { message: String(raw) } }))) });
}

export function anthropicErrorEvent(message, type = 'api_error') {
  return `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type, message } })}\n\n`;
}
// 中途断流、超时是短暂失败：给 DSH 的错误帧末尾带一个英文标记，DSH 自带的重试按它认出「连接中断 / 超时」，
// 在同一轮里重跑这一步（它只认英文关键词：connection → TRANSPORT，timeout → TIMEOUT）。其他中途失败不带标记、不重试。
export function midStreamRetryTag(error, { timedOut = false } = {}) {
  if (timedOut) return 'timeout';
  const raw = String(error?.message || error?.code || '');
  if (/JSON/i.test(raw) || /tool/i.test(raw) || /stream error|Upstream stream error/i.test(raw)) return '';
  return 'connection interrupted';
}
export function chatErrorFrame(message, type = 'upstream_error', { retryTag = '' } = {}) {
  return `data: ${JSON.stringify({ error: { type, message: retryTag ? `${message} [${retryTag}]` : message } })}\n\n`;
}
export function responsesFailedEvent(message, response = {}, sequence = undefined) {
  const body = { type: 'response.failed', ...(sequence === undefined ? {} : { sequence_number: sequence }),
    response: { ...response, status: 'failed', error: { code: 'server_error', message } } };
  return `event: response.failed\ndata: ${JSON.stringify(body)}\n\n`;
}
/** The protocol-defined error frame for a path, used once the response has started. */
export function errorFrameFor(pathname, message, { retryTag = '' } = {}) {
  if (pathname === '/v1/messages') return anthropicErrorEvent(message);
  if (pathname === '/v1/responses') return responsesFailedEvent(message, { object: 'response' });
  return chatErrorFrame(message, 'upstream_error', { retryTag });
}
