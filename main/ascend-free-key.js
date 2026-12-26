'use strict';

// 一键领取 API 网关的免费 key（2026-12-08）：没有 CodeAgent 账号、也没人发 key 的同事，点一下就能用上网关的免费模型。
// 网关（New API）支持 W3 单点登录，登录后在控制台建一把 free 分组令牌即可；free 分组倍率 0.01，每日签到送额度。
// 这里在无头 Edge 里借本机的 W3 登录态把这几步自动做完：登录 → 找或建本机专用的 free 令牌 → 取完整 key → 顺手签到。
// key 只回到主进程，由调用方用 safeStorage 加密保存（core/api-gateway.js），不写日志、不出本机。
const crypto = require('node:crypto');
const os = require('node:os');
// 网关地址取自 core/api-gateway.js 的默认网关（已获准随包发布，内源用户装的包同样可用），登录页走 https。
const ORIGIN = (() => {
  try { return new URL(require('../core/api-gateway').DEFAULT_BASE_URL).origin.replace(/^http:/i, 'https:'); } catch { return ''; }
})();
const TOKEN_NAME = 'AI HUB-H';
const TOKEN_GROUP = 'free';
const BUDGET_MS = 90_000;
// 已经配了别的 key 时，免费 key 另存成这个名字的 API 源，不覆盖用户原来的 key。
const FREE_SOURCE_LABEL = '免费模型（W3 领取）';

// 令牌按电脑区分（「AI HUB-H · 6 位机器码」）：同一个人在两台电脑各领一次，互不作废对方的 key。
// 机器码是主机名 + Windows 用户名的哈希前 6 位，不含可读的机器或人员信息。
function machineTag(env = process.env) {
  let user = '';
  try { user = os.userInfo().username; } catch { user = env.USERNAME || ''; }
  return crypto.createHash('sha256').update(String(os.hostname()) + '|' + String(user)).digest('hex').slice(0, 6);
}
function tokenNameFor(tag) { return TOKEN_NAME + ' · ' + String(tag || '').replace(/[^a-z0-9]/gi, '').slice(0, 12); }

// 单点登录跳转只放行网关同一父域（末尾两级）下的 https 地址，父域从网关地址动态取，不写死公司域名。
function parentDomainOf(origin) {
  try {
    const parts = new URL(origin).hostname.toLowerCase().split('.');
    const last = parts.slice(-2);
    return parts.length >= 2 && last.every(Boolean) ? last.join('.') : '';
  } catch { return ''; }
}

// 页面脚本：每轮轮询都会重跑，所以每一步都要可重入（先查后建，同名令牌只建一次）。
// 返回 { stage: 'login' | 'login-wait' } 表示还没好（runInEdge 过一会儿再跑），{ stage: 'done', ... } 表示有结论。
// mode = 'claim'：找或建 GROUP 分组令牌取 key，顺手签到；mode = 'account'：不碰令牌，只（按需）签到并读余额（每日自动签到、余额刷新用）。
const buildScript = ({ name = '', group = TOKEN_GROUP, mode = 'claim', checkin = true, origin = ORIGIN } = {}) => `(async () => {
  const NAME = ${JSON.stringify(name)}, GROUP = ${JSON.stringify(group)}, PARENT = ${JSON.stringify(parentDomainOf(origin))};
  const MODE = ${JSON.stringify(mode)}, CHECKIN = ${JSON.stringify(!!checkin)};
  const safeSso = raw => {
    try {
      const u = new URL(String(raw));
      if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return '';
      const h = u.hostname.toLowerCase();
      return PARENT && (h === PARENT || h.endsWith('.' + PARENT)) ? u.toString() : '';
    } catch (e) { return ''; }
  };
  const cut = ms => { const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal; };
  // 网络错误、超时记成 status 0，不抛出（后面按状态码分流，0 一律不当成「可以删令牌」）。
  const call = async (method, path, body, headers) => {
    let r;
    try {
      r = await fetch(path, { method, credentials: 'include', headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
        body: body ? JSON.stringify(body) : undefined, signal: cut(20000) });
    } catch (e) { return { status: 0, json: null }; }
    let json = null; try { json = await r.json(); } catch (e) {}
    return { status: r.status, json };
  };
  const refresh = await call('POST', '/api/user/auth/refresh');
  if (refresh.status === 429) return { stage: 'done', ok: false, code: 'rate_limited' };
  const auth = refresh.json && (refresh.json.data || refresh.json);
  if (refresh.status !== 200 || !auth || !auth.access_token || !auth.user || !auth.user.id) {
    // 还没登录：发起一次 W3 单点登录（同一个标签页只发一次，回跳后等前端换完会话）。
    if (sessionStorage.getItem('hubh-free-sso')) return { stage: 'login-wait' };
    sessionStorage.setItem('hubh-free-sso', '1');
    let status = null;
    try { status = (await call('GET', '/api/status')).json; status = status && (status.data || status); } catch (e) {}
    const providers = (status && status.custom_oauth_providers) || [];
    // 网关登录页上那个「W3」入口；只有一个第三方登录时就是它。
    const p = providers.find(x => /w3/i.test(String(x.name) + ' ' + String(x.slug))) || (providers.length === 1 ? providers[0] : null);
    if (!p || !p.authorization_endpoint) return { stage: 'done', ok: false, code: 'no_sso', why: 'provider', n: providers.length };
    // 与网关前端同一请求：{ provider, intent: 'login' }；新版直接给出完整跳转地址，旧版只给 state、由这里按 OAuth 惯例拼。
    const st = await call('POST', '/api/oauth/state', { provider: p.slug, intent: 'login' });
    if (st.status === 429) return { stage: 'done', ok: false, code: 'rate_limited' };
    const sd = st.json && st.json.success ? st.json.data : null;
    if (sd && typeof sd.authorization_url === 'string') {
      const go = safeSso(sd.authorization_url);
      if (!go) return { stage: 'done', ok: false, code: 'no_sso', why: 'bad_redirect' };
      setTimeout(() => { location.href = go; }, 50);
      return { stage: 'login' };
    }
    const state = typeof sd === 'string' ? sd : (sd && typeof sd.flow_token === 'string' ? sd.flow_token : '');
    if (!state) return { stage: 'done', ok: false, code: 'no_sso', why: 'state', http: st.status, message: String((st.json && st.json.message) || '').slice(0, 80) };
    if (!safeSso(p.authorization_endpoint)) return { stage: 'done', ok: false, code: 'no_sso', why: 'bad_redirect' };
    const u = new URL(p.authorization_endpoint);
    u.searchParams.set('client_id', p.client_id);
    u.searchParams.set('redirect_uri', location.origin + '/oauth/' + p.slug);
    u.searchParams.set('response_type', 'code');
    if (p.scopes) u.searchParams.set('scope', p.scopes);
    u.searchParams.set('state', state);
    const go = safeSso(u.toString());
    if (!go) return { stage: 'done', ok: false, code: 'no_sso', why: 'bad_redirect' };
    setTimeout(() => { location.href = go; }, 50);
    return { stage: 'login' };
  }
  const H = { Authorization: 'Bearer ' + auth.access_token, 'New-Api-User': String(auth.user.id) };
  const userGroup = String(auth.user.group || '');
  // 签到：先查今天签过没有，没签才签；任何一步失败都只记在结果里，不影响领 key。
  const doCheckin = async () => {
    try {
      const s = await call('GET', '/api/user/checkin', null, H);
      if (s.status === 429) return { done: false, code: 'rate_limited' };
      const info = s.json && s.json.data;
      if (!info) return { done: false, code: 'failed', http: s.status };
      if (!info.enabled) return { done: false, enabled: false };
      // 「今天」是网关自己的今天，不一定是用户的今天：把最近一条签到记录的日期和额度带回去，由主进程判断是哪一天的。
      if (info.stats && info.stats.checked_in_today) {
        const last = (Array.isArray(info.stats.records) ? info.stats.records : []).map(x => ({ date: String((x && x.checkin_date) || '').slice(0, 10), quota: Number(x && x.quota_awarded) || null }))
          .filter(x => /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(x.date)).sort((a, b) => (a.date < b.date ? 1 : -1))[0];
        return Object.assign({ done: true, already: true }, last || {});
      }
      const c = await call('POST', '/api/user/checkin', null, H);
      if (c.status === 429) return { done: false, code: 'rate_limited' };
      const ok = !!(c.json && c.json.success);
      const quota = Number(c.json && c.json.data && (c.json.data.quota_awarded || c.json.data.quota)) || null;
      // 网关对「今天已签过」也可能回 success:false + 提示语：按已签处理，不算失败。
      if (!ok && /已签到|already/i.test(String((c.json && c.json.message) || ''))) return { done: true, already: true };
      const date = String((c.json && c.json.data && c.json.data.checkin_date) || '').slice(0, 10);
      return ok ? Object.assign({ done: true, quota }, date ? { date } : {}) : { done: false, code: 'failed', http: c.status, message: String((c.json && c.json.message) || '').slice(0, 80) };
    } catch (e) { return { done: false, code: 'failed' }; }
  };
  if (MODE === 'account') {
    const checkin = CHECKIN ? await doCheckin() : null;
    if (checkin && checkin.code === 'rate_limited') return { stage: 'done', ok: false, code: 'rate_limited' };
    const self = await call('GET', '/api/user/self', null, H);
    if (self.status === 429) return { stage: 'done', ok: false, code: 'rate_limited' };
    const u = self.json && self.json.data;
    const account = u && typeof u === 'object' ? { quota: Number(u.quota) || 0, usedQuota: Number(u.used_quota) || 0, group: String(u.group || userGroup) } : null;
    if (!account && !checkin) return { stage: 'done', ok: false, code: 'failed', why: 'self', http: self.status };
    return { stage: 'done', ok: true, mode: 'account', account, checkin, userGroup };
  }
  const listOf = j => { const d = j && j.data; const items = d && (d.items || d); return Array.isArray(items) ? items : []; };
  const find = async () => listOf((await call('GET', '/api/token/search?keyword=' + encodeURIComponent(NAME), null, H)).json)
    .find(t => t && /^[0-9]+$/.test(String(t.id)) && t.name === NAME && t.group === GROUP && t.status === 1) || null;
  const reveal = async t => {
    const k = await call('POST', '/api/token/' + t.id + '/key', null, H);
    const raw = k.json && k.json.data && (typeof k.json.data === 'string' ? k.json.data : k.json.data.key);
    return { status: k.status, raw: typeof raw === 'string' && raw.length >= 16 ? raw : '', message: String((k.json && (k.json.message_key || k.json.message)) || '').slice(0, 80) };
  };
  let token = await find(), created = false, raw = '', revealed = null;
  if (token) {
    revealed = await reveal(token);
    if (revealed.status === 429) return { stage: 'done', ok: false, code: 'rate_limited' };
    raw = revealed.raw;
    // 本机自己的令牌明确取不回完整 key（200 但只给打码值，或 404）才删掉重建；
    // 401、5xx、网络错误都可能只是一时故障，绝不删，直接报失败，免得把这台电脑正在用的 key 作废。
    if (!raw) {
      if (revealed.status !== 200 && revealed.status !== 404) return { stage: 'done', ok: false, code: 'key_failed', http: revealed.status, why: 'existing', message: revealed.message };
      await call('DELETE', '/api/token/' + token.id + '/', null, H); token = null;
    }
  }
  if (!token) {
    const c = await call('POST', '/api/token/', { name: NAME, remain_quota: 0, expired_time: -1, unlimited_quota: true,
      model_limits_enabled: false, model_limits: '', allow_ips: '', group: GROUP }, H);
    if (c.status === 429) return { stage: 'done', ok: false, code: 'rate_limited' };
    if (c.status !== 200 || !(c.json && c.json.success)) return { stage: 'done', ok: false, code: 'create_failed', http: c.status, message: String((c.json && c.json.message) || '').slice(0, 160) };
    created = true;
    token = await find();
    if (!token) return { stage: 'done', ok: false, code: 'create_failed', message: 'token not found after create' };
    revealed = await reveal(token);
    if (revealed.status === 429) return { stage: 'done', ok: false, code: 'rate_limited' };
    raw = revealed.raw;
  }
  if (!raw) return { stage: 'done', ok: false, code: 'key_failed', http: revealed && revealed.status, why: created ? 'new' : 'existing', message: revealed && revealed.message };
  const checkin = CHECKIN ? await doCheckin() : null;
  return { stage: 'done', ok: true, key: raw.startsWith('sk-') ? raw : 'sk-' + raw, created, group: GROUP, userGroup, checkin };
})()`;
const buildClaimScript = (name, { origin = ORIGIN, group = TOKEN_GROUP } = {}) => buildScript({ name, group, mode: 'claim', origin });
const buildAccountScript = ({ origin = ORIGIN, checkin = true } = {}) => buildScript({ mode: 'account', checkin, origin });

// 页面结论 → 一句人话。code 给界面选按钮用。
const MESSAGES = Object.freeze({
  rate_limited: '网关这会儿限流（请求太频繁），请过 1 分钟再点一次。',
  no_sso: '网关的 W3 登录入口没找到，可能在维护。可以点「打开网站」手动登录后在「API 密钥」里复制 key 粘进来。',
  create_failed: '登录成功了，但网关没让建免费令牌。可以点「打开网站」在「API 密钥」里手动建一个 free 分组的 key 粘进来。',
  key_failed: '令牌建好了，但没取到完整 key。可以点「打开网站」在「API 密钥」里复制 key 粘进来。',
  needs_login: '还没登录 W3。点「登录 w3 并继续领取」或先在浏览器登录一次 W3，再回来点「重试」。',
  no_edge: '本机没有找到 Edge 浏览器，没法自动领取。可以点「打开网站」手动领取后粘贴 key。',
  unreachable: '连不上网关（只有公司内网能访问）。请确认已连公司网络后点「重试」。',
  busy: '后台浏览器正被别的功能（如门户待办、w3 登录）占用，这次没轮到。过半分钟点「重试」即可。',
  low_memory: '电脑可用内存太少，这次没开后台浏览器。关掉几个不用的程序后点「重试」。',
  failed: '没领到 key。可以点「重试」，或点「打开网站」手动领取后粘贴 key。',
});

function interpret(run) {
  const v = run && run.value;
  if (run && run.ok && v && v.stage === 'done') {
    if (v.ok && typeof v.key === 'string' && /^sk-[A-Za-z0-9_-]{16,}$/.test(v.key)) {
      return { ok: true, key: v.key, created: !!v.created, group: v.group || TOKEN_GROUP, userGroup: v.userGroup || '', checkin: v.checkin || null };
    }
    if (v.ok && v.mode === 'account') return { ok: true, account: v.account || null, checkin: v.checkin || null, userGroup: v.userGroup || '' };
    const code = MESSAGES[v.code] ? v.code : 'failed';
    // detail 只带诊断用的形状信息（状态码、字段名），不含 key 或令牌。
    const detail = [v.why, v.http, v.shape, v.n, v.message].filter(x => x != null && x !== '').join(' ').slice(0, 160);
    return { ok: false, code, message: MESSAGES[code], ...(detail ? { detail } : {}) };
  }
  const error = String((run && run.error) || '');
  if (/没有找到 Edge|Edge 启动失败/.test(error)) return { ok: false, code: 'no_edge', message: MESSAGES.no_edge };
  // 后台浏览器被占：本机排队超时、w3 登录中心说「正被别的功能（如…）占用」或「正在登录 w3」（busy）。
  if ((run && run.busy) || /正被别的功能[\s\S]{0,30}占用|正在登录 w3/.test(error)) return { ok: false, code: 'busy', message: MESSAGES.busy };
  if (/可用内存(?:只剩|不足)/.test(error)) return { ok: false, code: 'low_memory', message: MESSAGES.low_memory };
  if (run && run.needsLogin) return { ok: false, code: 'needs_login', message: MESSAGES.needs_login };
  if ((run && run.netError) || /错误页|没有打开/.test(error)) return { ok: false, code: 'unreachable', message: MESSAGES.unreachable };
  return { ok: false, code: 'failed', message: MESSAGES.failed, detail: error.slice(0, 120) };
}

// 进度：runInEdge 的阶段 → 界面上的一句话。
const STAGES = Object.freeze({
  'launching-edge': '正在启动后台浏览器…',
  navigating: '正在打开模型网关…',
  'checking-login': '正在用 W3 登录并领取免费 key…',
});

// 后台浏览器全局只有 1 个名额（core/child-lifecycle.js），默认排队 10 分钟；新人点着按钮等不了那么久，最多等 45 秒就给终态和「重试」。
const EDGE_WAIT_MS = 45_000;
// 拿到名额后内存紧张时也只再等 15 秒（默认 2 分钟），两段加起来仍在一分钟内给终态。
const EDGE_MEM_WAIT_MS = 15_000;

// 无头 Edge 同一时间只开一个：领 free、领 default、签到/查余额排队依次跑；同一件事重复点直接等这一趟的结果。
const inflight = new Map();
let edgeQueue = Promise.resolve();
function serial(key, task) {
  if (inflight.has(key)) return inflight.get(key);
  const p = edgeQueue.then(task, task).finally(() => { inflight.delete(key); });
  edgeQueue = p.catch(() => {});
  inflight.set(key, p);
  return p;
}

// 两趟兜底：先复制本机 Edge 的登录态（最常见、最快，网关会话 cookie 在时不发起单点登录）；没登上再用 W3 登录中心兜底。
// 每趟最多发起 1 次单点登录（/api/oauth/state），一次调用最多 2 次，远低于网关 5–6 次的限流线。
async function runPasses({ script, runInEdge, onStage, signal, env, logger, budgetMs, feature }) {
  const run = runInEdge || require('./w3-login-route').centerRunInEdge(feature);
  const started = Date.now();
  const stage = (key) => { if (typeof onStage === 'function') { try { onStage({ stage: key, text: STAGES[key] || '', elapsedMs: Date.now() - started }); } catch { /* 进度失败不影响领取 */ } } };
  let last = null;
  for (const copyLoginState of [true, false]) {
    const left = budgetMs - (Date.now() - started);
    if (left < 5000) break;
    let r;
    try {
      r = await run({ url: ORIGIN + '/', readyUrl: new RegExp('^' + ORIGIN.replace(/\./g, '\\.') + '/', 'i'), script,
        accept: v => !!(v && v.stage === 'done'), signal, timeoutMs: Math.min(left, 60_000), loginGraceMs: 25_000, edgeWaitMs: EDGE_WAIT_MS, edgeMemWaitMs: EDGE_MEM_WAIT_MS,
        tag: 'hub-edge-ascend-free', logger, env, copyLoginState, onStage: stage });
    } catch (error) { r = { ok: false, error: String((error && error.message) || error) }; }
    last = interpret(r);
    const canTryCenterWithoutEdge = !runInEdge && copyLoginState === true && last.code === 'no_edge' && require('./w3-login-route').centerEnabled();
    if (!canTryCenterWithoutEdge && (last.ok || ['rate_limited', 'no_edge', 'unreachable', 'create_failed', 'key_failed', 'busy', 'low_memory'].includes(last.code))) break;
    if (signal && signal.aborted) break;
  }
  return { ...(last || { ok: false, code: 'failed', message: MESSAGES.failed }), tookMs: Date.now() - started };
}

// 领 key：group 默认 free（0.01 倍率，签到可无限用）；'default'（1 倍率，用赠送/签到额度调主力、生图、语音、向量模型）另起一把同名加后缀的令牌。
const GROUPS = Object.freeze(['free', 'default']);
function claimFreeKey({ runInEdge = null, onStage = null, signal = null, env = process.env, logger = console, budgetMs = BUDGET_MS, tag = null, group = TOKEN_GROUP } = {}) {
  if (!GROUPS.includes(group)) return Promise.resolve({ ok: false, code: 'failed', message: MESSAGES.failed, tookMs: 0 });
  if (!ORIGIN) return Promise.resolve({ ok: false, code: 'failed', message: MESSAGES.failed, tookMs: 0 });
  const base = tokenNameFor(tag || machineTag(env));
  const script = buildClaimScript(group === TOKEN_GROUP ? base : base + ' · ' + group, { group });
  return serial('claim:' + group, async () => {
    const result = await runPasses({ script, runInEdge, onStage, signal, env, logger, budgetMs, feature: 'ascend-free-key' });
    // 签上的是网关的前一天：界面不能说成今天已签到。
    if (result.checkin && result.checkin.done && !require('../core/checkin-day').isToday(result.checkin, Date.now())) result.checkin = { ...result.checkin, notToday: true };
    logger.info?.(`[ascend-free-key] ${result.ok ? '已领到 ' + group + ' 分组 key' : '没领到：' + result.code}（${result.tookMs} ms）`);
    return result;
  });
}

// 签到 + 读余额（每日自动签到、Token 页「立即签到」「刷新余额」共用）：不建令牌、不取 key。
// 返回 { ok, account: { quota, usedQuota, group }, checkin: { done, already, quota, code } }；额度单位见 QUOTA_PER_USD。
function accountCheckin({ checkin = true, runInEdge = null, onStage = null, signal = null, env = process.env, logger = console, budgetMs = BUDGET_MS } = {}) {
  if (!ORIGIN) return Promise.resolve({ ok: false, code: 'failed', message: MESSAGES.failed, tookMs: 0 });
  return serial(checkin ? 'account:checkin' : 'account:read', async () => {
    const result = await runPasses({ script: buildAccountScript({ checkin }), runInEdge, onStage, signal, env, logger, budgetMs, feature: 'ascend-checkin' });
    logger.info?.(`[ascend-free-key] ${checkin ? '签到' : '读余额'}${result.ok ? '完成' : '没成：' + result.code}（${result.tookMs} ms）`);
    // 兜底文案是领 key 用的（「没领到 key…」），签到/读余额失败时换成对应的话。
    if (!result.ok && result.code === 'failed') return { ...result, message: checkin ? '签到没有完成，请稍后点「立即签到」重试。' : '余额没有读到，请稍后点「刷新余额」重试。' };
    return result;
  });
}
// New API 的额度单位：500000 = 1 美元（站点 /api/status 的 quota_per_unit）。
const QUOTA_PER_USD = 500_000;
const quotaToUsd = q => (Number.isFinite(Number(q)) ? Math.round(Number(q) / QUOTA_PER_USD * 100) / 100 : null);

module.exports = { claimFreeKey, accountCheckin, quotaToUsd, QUOTA_PER_USD, GROUPS, interpret, buildClaimScript, buildAccountScript, parentDomainOf, machineTag, tokenNameFor, MESSAGES, STAGES, ORIGIN, TOKEN_NAME, TOKEN_GROUP, FREE_SOURCE_LABEL };
