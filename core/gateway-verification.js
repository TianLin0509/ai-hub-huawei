'use strict';

const gateway = require('./api-gateway');
const { authHeaders, redactAuth } = require('./gateway-auth');
const { validReply, invalidReply, readBounded } = require('./api-dialogue');

const fail = (code, error) => ({ ok: false, code, error });
const missing = r => [404, 405].includes(r.status) && ['http_404', 'method_not_allowed', 'http_405'].includes(r.code);
const cancelled = () => fail('cancelled', '已取消验证。');
function explain(result) {
  if (result.status === 401) return fail('bad_key', '接口没有接受这把钥匙。请重新粘贴，或按接口说明核对认证请求头。');
  if (result.status === 403) return fail('forbidden', '当前账号没有权限。请核对模型权限和请求头，或联系接口管理员。');
  if (result.status === 429) return fail('rate_limited', '请求太频繁，请稍等半分钟再试。');
  return fail(result.code, result.message);
}
function parseTarget(connection, requested) {
  const { baseURL } = connection;
  if (/\/responses$/i.test(baseURL)) throw new Error('这是 Responses 接口，请在 Codex 的自有接口设置中使用。');
  const endpoint = baseURL.match(/\/(chat\/completions|messages|models)$/i)?.[1]?.toLowerCase();
  const base = endpoint ? baseURL.slice(0, -endpoint.length - 1) : baseURL;
  const protocol = ['chat', 'anthropic'].includes(requested) ? requested
    : endpoint === 'messages' ? 'anthropic' : endpoint === 'chat/completions' ? 'chat' : connection.protocol;
  const bases = [base];
  if (!endpoint && !/\/v\d+(?:beta\d*)?$/i.test(base)) bases.push(base + '/v1');
  return { bases, protocol, auto: requested === 'auto' && (!endpoint || endpoint === 'models') };
}

async function testModel(conn, model, signal, fetchImpl) {
  const { protocol, baseURL, apiKey, headerAuth } = conn;
  const url = baseURL + (protocol === 'anthropic' ? '/messages' : '/chat/completions');
  const headers = { 'content-type': 'application/json', ...authHeaders(apiKey, headerAuth, protocol, conn.bearer) };
  const body = JSON.stringify({ model, stream: true, max_tokens: 1024, messages: [{ role: 'user', content: 'Reply only OK' }] });
  signal.throwIfAborted();
  const response = await fetchImpl(url, { method: 'POST', headers, body, redirect: 'error', signal });
  const text = await readBounded(response);
  if (!response.ok) {
    const reason = gateway.explainHttp(response.status, redactAuth(text, apiKey, headerAuth), { model });
    return { status: response.status, ...explain({ status: response.status, ...reason }) };
  }
  return validReply(text, protocol) ? { ok: true } : fail('invalid_reply', invalidReply(text));
}

// 仅处理用户主动的验证。授权目标固定，只在接口不存在时试同一前缀下的标准路径。
// 成功后交给主进程回调落盘，任何情况下都不将连接密钥作为结果返回给界面。
async function verify(scope, request, { safeStorage, signal, fetchImpl = globalThis.fetch, commit } = {}) {
  const conn = gateway.resolveConnection(scope, request, safeStorage);
  const model = String(request.model || '').trim();
  if (model && !gateway.cleanModels([model]).length) return fail('invalid_model', '模型名格式不对，请按接口说明复制完整的模型名。');
  const target = parseTarget(conn, request.protocol ?? (scope && !request.apiKey ? conn.protocol : 'auto'));
  if (!request.apiKey) {
    // 没有用户重新提交的钥匙时，只能访问已保存路径。
    target.bases = [conn.baseURL];
    target.auto = false;
  }
  const started = Date.now();
  let last;
  for (const baseURL of target.bases) {
    const current = { ...conn, protocol: target.protocol, baseURL };
    signal.throwIfAborted();
    const list = request.skipList === true && model ? { ok: false, code: 'no_models' }
      : await gateway.probe({ ...current, signal, fetchImpl });
    signal.throwIfAborted();
    // 有些网关在根目录的 /models 返回控制台首页，只在同一路径补一次 /v1。
    if (list.code === 'invalid_response' && target.bases[1] && baseURL === target.bases[0]) continue;
    if (!list.ok && !missing(list) && list.code !== 'no_models') return explain(list);
    const models = list.models || [];
    const selected = model || (models.includes(gateway.PREFERRED_MODEL) ? gateway.PREFERRED_MODEL : models[0]);
    if (!selected) {
      last = fail('model_needed', '接口没有提供模型列表。请填部门给的模型名，再验证。');
      if (missing(list)) continue;
      return last;
    }
    const protocols = target.auto ? [target.protocol, target.protocol === 'chat' ? 'anthropic' : 'chat'] : [target.protocol];
    for (const protocol of protocols) {
      const result = await testModel({ ...current, protocol }, selected, signal, fetchImpl);
      signal.throwIfAborted();
      if (result.ok) {
        const verified = { models: [...new Set([...models, selected])], nonChatModels: list.nonChatModels || [], model: selected, protocol };
        if (!commit) return { ok: true, ms: Date.now() - started, ...verified };
        // 未换钥匙的修改保留原有来源标记。禁止把界面传来的 verified 当成可信数据。
        return commit({ baseURL, apiKey: request.apiKey, headerAuth: current.headerAuth, model: selected, verified }, signal);
      }
      if (!missing(result)) return result;
      last = fail('endpoint_missing', '找不到对话接口，请核对地址、模型名和协议。');
    }
  }
  return last;
}

function createVerifier(safe) {
  const runs = new Map();
  const idOf = (event, request) => typeof request.requestId === 'string' && request.requestId.length > 0
    ? String(event?.sender?.id) + ':' + request.requestId : null;
  const cancel = (event, request = {}) => {
    const ac = runs.get(idOf(event, request));
    ac?.abort();
    return { ok: !!ac };
  };
  async function run(event, scope, request, commit) {
    const id = idOf(event, request);
    if (id && runs.has(id)) return fail('busy', '正在验证，请稍候。');
    const ac = new AbortController();
    if (id) runs.set(id, ac);
    const signal = AbortSignal.any([ac.signal, AbortSignal.timeout(60000)]);
    const abort = () => ac.abort();
    event?.sender?.once?.('destroyed', abort);
    try {
      return await verify(scope, request, { safeStorage: safe(), signal, commit });
    } catch (error) {
      if (ac.signal.aborted) return cancelled();
      if (signal.aborted) return fail('timeout', '验证超过 60 秒，请检查网络后重试。');
      if (/CERT|TLS|SELF_SIGNED/.test(error.cause?.code)) return fail('certificate', '接口证书不受信任，请联系管理员核对证书。');
      if (/^请|^(?:接口|网关|模型|请求头|这是 Responses|API key|X-Api-Key|系统密钥加密不可用)/.test(error.message)) return fail('invalid_input', error.message);
      return fail('unreachable', '无法连接这个接口。请检查网络和接口地址，确认未跳转到登录页。');
    } finally {
      event?.sender?.removeListener?.('destroyed', abort);
      if (id) runs.delete(id);
    }
  }
  return { run, cancel };
}
module.exports = { verify, createVerifier };
