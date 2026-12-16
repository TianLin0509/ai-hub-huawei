// 网关模型「能不能原样直通 /v1/messages」的记忆（2026-12-16，Claude Code 在 HUB-H 里提速 ①）。
// 不另发探测请求：Claude 会话的第一条真实请求就是探测——直通成功记 ok；网关拒了就当场转 chat 重发这一条。
// 记 no 要同时满足（12-16 审查后收紧，免得一条请求把整个模型关 24 小时）：
//   - 网关的拒绝是「接口 / 模型不支持」这一类（nativeUnsupported：404 / 405 / 501，或 400 / 415 / 422 且报错文字说不支持、找不到接口）；
//     参数类 400（思考签名、某个工具参数、图片等）只回落这一条，不记；
//   - 转 chat 重发的回答完整读到结尾（server.mjs 在流结束时才调 markNo），chat 也失败或中途断的不记；
//   - 这个模型之前没直通成功过；成功过的只在接口类错误（404 / 405 / 501：网关撤了接口）时才记。
// 记 no 的模型 24 小时内直接转 chat，不再每次先试一遍直通；过期后再试一次（网关可能已经支持了）；能力表「再试原生」可当场清掉（forget）。
// 按「源 + 网关地址 + 模型」记：同一个模型名在不同网关上能力可能不同。存在 <数据目录>/company-model-proxy/gateway-native.json，
// 反代重启后接着用；文件坏了、写不了只影响记忆（多试一次直通、多一次回落），不影响回答。Hub 设置页只读这个文件显示状态（core/api-gateway.js）。
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';

export const NO_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 500;
// 「接口 / 协议 / 渠道不能走 messages」的报错文字（中英文网关常见写法）。12-16 复核：只认「不支持」这几个字太宽——
// 「Unsupported parameter: thinking.budget_tokens」「does not support tool_choice=required」是这一条的参数问题，不是接口问题。
// 所以先排除参数、工具、思考、上下文、图片、鉴权、额度类，再正向认「接口 / 协议 / 路由 / 渠道」不支持或找不到。
// 12-16 第三轮：再排除缓存提示（cache_control）、输出格式（output_config / json_schema / response_format）、内容块格式类；
// 「convert request failed」只是网关通用的转换失败，单独出现不算（说不清原因的只回落这一条，不记）。
const PARAM_TEXT = /\b(?:param(?:eter)?s?|fields?|arguments?|tool_choice|tools?|thinking|budget_tokens|max_tokens|temperature|top_[pk]|stop_sequences|signature|images?|media|context|too\s+long|token\s+limit|quota|insufficient|balance|api[\s_-]?key|unauthori[sz]ed|forbidden|rate\s+limit|cache_control|cache|output_config|output\s+format|json_schema|response_format|content(?:\s+block)?s?|block\s+type)\b|参数|字段|思考|工具|图片|上下文|额度|余额|密钥|缓存|输出格式|内容|[A-Za-z_]+\.\d+\./i;
const ENDPOINT_TEXT = /no\s+(?:such\s+)?route|unknown\s+(?:url|path|endpoint|route|api)|invalid\s+(?:url|path|endpoint)|(?:endpoint|route|path|url|api|interface|protocol|messages|anthropic)\b[^.]{0,40}(?:not\s+(?:be\s+)?supported|unsupported|not\s+found|not\s+implemented)|(?:not\s+(?:be\s+)?support(?:ed)?|unsupported)[^.]{0,40}\b(?:endpoint|route|path|url|api|interface|protocol|messages|anthropic)\b|no\s+(?:available\s+)?channel|(?:接口|协议|渠道|路由)[^。]{0,20}(?:不支持|不存在|未实现)|(?:不支持|未实现)[^。]{0,20}(?:接口|协议|渠道|路由)|没有可用(?:的)?渠道/i;
export const ENDPOINT_STATUS = new Set([404, 405, 501]);
export function nativeUnsupported(status, text = '') {
  const s = Number(status);
  if (ENDPOINT_STATUS.has(s)) return true;
  if (!(s === 400 || s === 415 || s === 422)) return false;
  const t = String(text || '').slice(0, 4096);
  return !PARAM_TEXT.test(t) && ENDPOINT_TEXT.test(t);
}

export function nativeProbeKey(sourceId, baseURL, model) {
  let host = '';
  try { host = new URL(String(baseURL || '')).host.toLowerCase(); } catch { host = ''; }
  return `${sourceId || 'default'}|${host}|${model}`;
}

export function createNativeProbe({ dataDir = '', now = () => Date.now(), log = () => {} } = {}) {
  const file = dataDir ? join(dataDir, 'company-model-proxy', 'gateway-native.json') : '';
  let map = {};
  if (file) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object') map = raw.entries;
    } catch { map = {}; }
  }
  const persist = () => {
    if (!file) return;
    try {
      const keys = Object.keys(map);
      if (keys.length > MAX_ENTRIES) for (const k of keys.sort((a, b) => (map[a].at || 0) - (map[b].at || 0)).slice(0, keys.length - MAX_ENTRIES)) delete map[k];
      mkdirSync(dirname(file), { recursive: true });
      const tmp = file + '.tmp';
      writeFileSync(tmp, JSON.stringify({ version: 1, entries: map }));
      renameSync(tmp, file);
    } catch (error) { log(`native probe memory not saved: ${error.message}`); }
  };
  const live = e => e && e.ok === false && now() - (e.at || 0) < NO_TTL_MS;
  return {
    // 该不该先试直通：记过 no 且没过期就不试
    shouldTry(key) { return !live(map[key]); },
    state(key) { const e = map[key]; if (!e) return 'unknown'; if (e.ok) return 'ok'; return live(e) ? 'no' : 'unknown'; },
    // 直通成功过（含 no 过期后又成功）：之后单次参数类拒绝不再记 no。
    everOk(key) { const e = map[key]; return !!(e && (e.ok === true || e.wasOk === true)); },
    markOk(key) { const e = map[key]; if (e && e.ok === true) return; map[key] = { ok: true, at: now() }; persist(); },
    // 调用方（server.mjs）已按 nativeUnsupported + 「chat 回答完整」+ everOk 判断过；这里只记。
    markNo(key, status) {
      const wasOk = this.everOk(key);
      map[key] = { ok: false, at: now(), status: Number(status) || 0, ...(wasOk ? { wasOk: true } : {}) };
      persist(); log(`native messages off for ${key} (HTTP ${status}), chat for ${NO_TTL_MS / 3600000}h`);
    },
    // 能力表「再试原生 / 恢复原生」：清掉这个模型的记忆（只清 no；ok 留着无妨）。
    forget(key) { if (map[key] && map[key].ok === false) { delete map[key]; persist(); log(`native messages memory cleared for ${key}`); return true; } return false; },
    snapshot() { return JSON.parse(JSON.stringify(map)); },
  };
}
