'use strict';

// 自有接口「测试连接」（2026-11-20 起；R45 拆出成独立函数，便于单测串起「补 /v1 → 选模型 → 对话测试」整条路径）。
// 第一步请求一次 /models（不发对话、不耗额度）；Key 留空时用已保存的那份；地址少了 /v1 时自动补上再试。
// 第二步用会话真实会走的协议、同一个地址 / Key / 模型发一句极短的话，「测试通过」才等于「对话能用」。
const companyApi = () => require('../../core/company-api-config');
const PREFERRED = 'deepseek-v4.1-flash';
const pickModel = models => (models.includes(PREFERRED) ? PREFERRED : models[0]);

async function probeOwnApi(request = {}, { raw, fetchImpl = globalThis.fetch, chatTimeoutMs } = {}) {
  const api = companyApi();
  const kind = api.baseKind(request.kind);
  require('../../core/company-ai-policy').assertKind(kind);
  const profile = request.profileId ? require('../../core/cli-api-profiles').profiles(raw, kind).find(p => p.id === request.profileId) : null;
  if (request.profileId && !profile) return { ok: false, error: '这个 API 账号已不存在，请重新打开设置再试。' };
  const stored = profile || api.connection(raw, kind);
  if (!String(request.apiKey || '').trim()) require('../../core/own-api-secrets').assertReadable(stored);
  const typedBase = api.baseUrl(request.baseURL);
  // 地址里同一级版本号写了两遍（…/v1/v1）：去掉一层再测（P24 真机：DeepSeek 这样填只回 404）。
  const dup = typedBase.match(/^(.*?)(\/v\d+)\2+$/i);
  const base = dup ? dup[1] + dup[2] : typedBase;
  // 已保存的 Key 只发往它保存时的地址（Codex 审查 P1）：地址改了就要重新粘贴 Key，免得把 Key 发到别处。
  const same = (a, b) => String(a || '').replace(/\/+$/, '') === String(b || '').replace(/\/+$/, '');
  const savedFits = stored.apiKey && stored.baseURL && same(stored.baseURL, base);
  if (!String(request.apiKey || '').trim() && stored.apiKey && !savedFits) return { ok: false, code: 'key_needed', error: '接口地址和保存时不一样了：已保存的 Key 只会发往原来的地址。请在「API Key」里重新粘贴 Key 再测试。' };
  const apiKey = String(request.apiKey || '').trim() || (savedFits ? stored.apiKey : '');
  // 自有接口不是网关：网关口径的人话里「网关」换成「接口」。
  const own = text => String(text || '').replace(/API 网关|网关/g, '接口');
  const gateway = require('../../core/api-gateway');
  let result = await gateway.probe({ baseURL: base, apiKey: apiKey || 'none', fetchImpl });
  let listBase = base;
  if (!result.ok && ['http_404', 'http_405', 'method_not_allowed', 'no_models'].includes(result.code) && !/\/v\d+$/.test(base)) {
    const retry = await gateway.probe({ baseURL: base + '/v1', apiKey: apiKey || 'none', fetchImpl });
    if (retry.ok || ![404, 405].includes(retry.status) && retry.code !== 'no_models') { result = retry; listBase = base + '/v1'; }
  }
  // 协议：表单里选的优先，没传就用保存过的（审查 P2）。
  const wireApi = (request.wireApi || stored.wireApi) === 'chat' ? 'chat' : 'responses';
  const chatProbe = model => require('../../core/own-api-chat-probe').probeChat({ kind, baseURL: listBase, apiKey, model, wireApi, fetchImpl,
    ...(chatTimeoutMs ? { timeoutMs: chatTimeoutMs } : {}) });
  const wanted = String(request.model || '').trim();
  const changeOf = finalBase => (finalBase === typedBase ? '' : dup && finalBase === base ? 'dedup-v1'
    : finalBase === base + '/v1' ? 'added-v1' : finalBase === base ? 'dedup-v1' : 'removed-v1');
  if (!result.ok) {
    // 连不上：自有接口多在公网上，不说公司内网 / VPN，也不让点弹窗里没有的「重试」。
    if (result.code === 'unreachable') {
      const why = /秒内没有响应/.test(result.message) ? (result.message.match(/\d+ 秒内没有响应/) || ['没有响应'])[0] : '连接被拒绝或找不到地址';
      return { ok: false, code: 'unreachable', error: `连不上这个接口：${why}。请核对接口地址；接口在公网上的，确认这台电脑能访问外网（公司网络可能要走代理）。改好后再点「测试连接」。` };
    }
    // 读不到模型列表（404 / 405 / 空表）：Anthropic 格式接口（如 DeepSeek /anthropic）本来就没有列表。
    // 填了模型就直接按会话真实协议发一句话判定；没填就请用户填模型名，同时提示核对地址。
    if (!['http_404', 'http_405', 'method_not_allowed', 'no_models'].includes(result.code)) return { ok: false, code: result.code, error: own(result.message) };
    const example = kind === 'claude' ? 'Anthropic 格式的地址填到 /v1 之前那一级，例如 https://api.deepseek.com/anthropic'
      : 'OpenAI 兼容接口的地址通常以 /v1 结尾，例如 https://api.deepseek.com/v1';
    const listWhy = result.code === 'no_models' ? '接口没返回任何模型' : `读模型列表返回 HTTP ${result.code === 'method_not_allowed' ? 405 : result.code.slice(5)}`;
    if (!wanted) {
      return { ok: false, code: 'model_needed', error: `${listWhy}：这个接口可能不提供模型列表，也可能地址不对。请在「模型」里填上要用的模型名再点「测试连接」，Hub 会直接发一句话验证；地址请核对（${example}）。` };
    }
    const chat = await chatProbe(wanted);
    const { baseURL: chatBase, ...view } = chat;
    const baseChange = changeOf(chatBase || base);
    const moved = baseChange ? { baseURL: chatBase || base, baseChange } : {};
    if (chat.code === 'route_missing') {
      return { ok: false, code: 'bad_path', error: `接口地址不对：${listWhy}，对话请求 ${chat.path} 也返回 HTTP ${chat.status}，说明这个地址下没有对话接口。${example}；改好后再点「测试连接」。` };
    }
    // 通过，或协议对不上（界面要给「改用 API 网关接入 / 改用 chat 协议」按钮）：照常回结果，模型表只有填的这个。
    if (chat.ok || chat.code === 'protocol_mismatch') {
      return { ok: true, noModelList: true, models: [wanted], nonChatModels: [], model: wanted, chat: view, ...moved, keyUsed: apiKey ? (String(request.apiKey || '').trim() ? 'typed' : 'saved') : 'none' };
    }
    return { ok: false, code: chat.code, error: String(chat.message || '').replace(/^对话测试没通过：/, '') };
  }
  // 模型框留空：自动填接口上的推荐模型并测对话（开箱即用）。
  let model = wanted || pickModel(result.models);
  let chat = await chatProbe(model);
  // 换了接口地址、框里还是旧接口的模型（新接口列表里没有）且测不通：改选新接口的模型重测（审查 P1-2）。
  // 手填的隐藏模型能测通就照用，不改。
  let replaced = '';
  if (wanted && !result.models.includes(wanted) && !chat.ok && !['protocol_mismatch', 'bad_key', 'forbidden', 'rate_limited', 'invalid_reply', 'timeout', 'unreachable'].includes(chat.code)) {
    replaced = wanted;
    model = pickModel(result.models);
    chat = await chatProbe(model);
  }
  // 最终地址：对话测试给出的（Claude 去掉多余 /v1）优先，其次是列模型时补的 /v1；和用户填的一样就不回传。
  const finalBase = chat.baseURL || listBase;
  const baseChange = changeOf(finalBase);
  const { baseURL: _chatBase, ...chatView } = chat;
  // models 只含对话模型；向量 / 重排 / 语音 / 生图 / 审核等按名字识别出的单独列出（界面默认隐藏，可手动勾回）。不截断。
  return { ok: true, models: result.models, nonChatModels: result.nonChatModels || [], model, chat: chatView, ...(replaced ? { replacedModel: replaced } : {}),
    ...(baseChange ? { baseURL: finalBase, baseChange } : {}), keyUsed: apiKey ? (String(request.apiKey || '').trim() ? 'typed' : 'saved') : 'none' };
}

module.exports = { probeOwnApi };
