'use strict';
// 会议实时英译中字幕（2026-11-29）：录制中，英文发言约 2 秒后在悬浮字幕条上出中文。
// 一句话的流程：会议页按停顿切出短句（renderer/meeting-caption-splitter.js）→ 本地识别进程插队识别（meeting-asr.js caption）
// → 判断是不是英文 → 先推英文原句 → 经本机公司模型代理流式翻译 → 推中文（或跳过）。
// 翻译走会议 AI 同一条路线：会议 AI 用部门 API 网关，翻译也走网关；用 CodeAgent（公司模型），翻译也走公司模型。两条都是本机代理的
// /v1/chat/completions，只是 key 的后缀不同（company-model-proxy.js sessionKey）。每句一次无状态请求，不起 Agent 会话。
// 隐私：音频不出本机，只有英文句子的文字发给本机代理；不落盘字幕；日志只记时延和错误码，不记原文。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { toBytes } = require('./meeting-media-io');

const TIMEOUT_MS = 6000;          // 一句翻译最多等 6 秒，超时就只显示英文
const PER_MINUTE = 20;            // 自限速：每分钟最多 20 次翻译请求
const CONTEXT = 2;                // 带前 2 句英文做上下文
const FAIL_TO_ERROR = 3;          // 连续失败 3 句，状态改成 error（字幕条显示「字幕暂停 + 原因」，下一句照常换模型再试）
// 失败只在接口内换备选模型，不降到卡片或终端（每句 4–7 秒，字幕已失去意义）。
// 登录失效（401/403）换模型、换方式都一样失败：直接暂停翻译，显示原因，等用户重新登录后关掉再开。
const AUTH_CODES = new Set(['HTTP_401', 'HTTP_403']);
// 只在录制中工作：暂停即收（会议页暂停时也会关开关）。
const ACTIVE = new Set(['recording']);
// 同一路线里的备选快模型（黄区实测关思考后单句 0.5–1.2 秒）：当前模型超时或报错，下一句换下一个。
const FAST = { gateway: [/^qwen3\.8-27b$/i, /^deepseek-v4\.1-flash/i], company: [/^deepseek-v4\.1-flash/i] };
const KEEP = ['MIMO', 'SRS', 'RRM', 'PMI', 'BLER', 'MCS', 'OLLA', 'HARQ', 'NACK', 'CSI-RS', 'PDCCH', 'KPI', 'gNB', 'UE', 'SINR', 'CQI', 'rank'];
const SYSTEM = `你是会议实时字幕翻译。把用户给的一句英文发言翻成简洁通顺的中文字幕。
只输出一行中文字幕本身，不加解释、引号、前缀或原文。
这些缩写保留原样不译：${KEEP.join('、')}。人名、产品名、代码名保留英文。听写可能有错字，按上下文理解后翻译。`;

// 语种：识别结果的语种标签（如 <|en|>）含 en，且拉丁字母数至少是汉字数的 2 倍。旧引擎没有语种标签（空串）时只看字符比例。
function isEnglish(text, lang = '') {
  const s = String(text || ''), latin = (s.match(/[A-Za-z]/g) || []).length, han = (s.match(/[㐀-鿿]/g) || []).length;
  const tag = String(lang || '').toLowerCase();
  if (tag && !/(^|[^a-z])en([^a-z]|$)/.test(tag)) return false;
  return latin >= 3 && latin >= 2 * han;
}

// 会议 AI 实际走的线路 → 字幕走哪条：{ ok, gateway } 或 { ok:false, reason }。翻译跟随会议助理的线路（不另猜）：
// - 外壳是 api-gateway（部门 API key）→ 网关；CodeAgent / CodeAgent-Lite → 公司模型；
// - Claude / Codex / DSH：看这条引擎的真实来源——会议页手选和自动推荐来自 meetingTerminals 给每个模型标的 via（main.js），
//   全局选择来自 choice.source。gateway → 网关，company → 公司模型；自有接口、自有 API、本机订阅或来源不明 → 不开，给一行原因。
function routeSource(picked) {
  if (!picked) return { ok: false, reason: '当前会议 AI 没有可用模型' };
  const harness = String(picked.harness || '');
  if (harness === 'api-gateway') return { ok: true, gateway: true };
  if (['codeagent', 'codeagent-lite'].includes(harness)) return { ok: true, gateway: false };
  const via = String(picked.via || picked.choice?.source || '');
  if (via === 'gateway') return { ok: true, gateway: true };
  if (via === 'company') return { ok: true, gateway: false };
  return { ok: false, reason: `会议 AI 用的是「${picked.label || harness}」，字幕翻译只支持部门 API 网关或公司模型，请在「更多 › 会议 AI」换一个` };
}
// 网关上的 GLM 关思考不生效（黄区实测），200 个字的输出上限会全耗在思考里：会议模型是 GLM 时快模型排前面，GLM 放最后兜底。
const SLOW_ON_GATEWAY = /glm/i;
// 这场会议的会议 AI → 翻译路线。返回 { ok, gateway, key, baseURL, models, label } 或 { ok:false, reason }。
function routeFor(picked, { dataDir, proxy = require('../company-model-proxy'), gateway = require('../api-gateway') } = {}) {
  const src = routeSource(picked);
  if (!src.ok) return src;
  const viaGateway = src.gateway;
  if (viaGateway && !gateway.configured(dataDir)) return { ok: false, reason: '部门 API 网关还没配置 key，请到「设置 → 自有 API → API 网关」保存后再开字幕' };
  let route;
  try { route = proxy.dshRoute({ dataDir, sessionId: 'meeting-caption', model: picked.model || '', account: picked.choice?.account || '', gateway: viaGateway }); }
  catch (e) { return { ok: false, reason: e.message || '本机公司模型代理还没准备好，请稍等几秒再开' }; }
  const all = viaGateway ? gateway.allModels(dataDir) : proxy.companyModelIds(dataDir);
  const fast = [];
  for (const re of FAST[viaGateway ? 'gateway' : 'company']) { const hit = all.find(id => re.test(id)); if (hit && !fast.includes(hit)) fast.push(hit); }
  // 公司模型路线：会议模型不是快模型（GLM 等）时快模型排前（黄区真机 11-29 各 33 句：GLM-5.2-WX 单句 p90 3.96 s，
  // deepseek-v4.1-flash p90 3.00 s；加识别约 1 s，GLM 说完到出中文 p90 约 5 s，超过 4 s 门槛）。会议模型本来就是快模型则不变。
  const isFast = id => FAST[viaGateway ? 'gateway' : 'company'].some(re => re.test(id));
  const fastFirst = fast.length && (viaGateway ? SLOW_ON_GATEWAY.test(route.model) : !isFast(route.model));
  const models = fastFirst ? [...fast, route.model] : [route.model, ...fast.filter(id => id !== route.model)];
  return { ok: true, gateway: viaGateway, key: route.key, baseURL: route.baseURL, models, label: viaGateway ? '部门 API 网关' : '公司模型' };
}

function prompt(en, history, terms) {
  const lines = [];
  if (history.length) lines.push('上文（只帮助理解，不要翻译）：', ...history.map(h => '- ' + h));
  if (terms.length) lines.push('本场术语：' + terms.slice(0, 60).join('、'));
  lines.push('翻译这句：' + en);
  return lines.join('\n');
}

// 错误帧的状态码：与功能运行时同一套认法（core/feature-runtime/client.js errorFrameStatus）；模块不在时按字段与类型粗认。
function frameStatus(err = {}) {
  try { return require('../feature-runtime/client').errorFrameStatus(err); } catch { /* 旧包没有运行时 */ }
  for (const v of [err.status, err.code, err.http_status, err.statusCode]) { const n = Number(v); if (Number.isInteger(n) && n >= 400 && n < 600) return n; }
  const tag = `${err.type || ''} ${typeof err.code === 'string' ? err.code : ''}`.toLowerCase();
  return /authentication|unauthori[sz]ed|invalid_api_key|login_needed|token_expired/.test(tag) ? 401 : /permission|forbidden/.test(tag) ? 403 : 0;
}
// 流式读 OpenAI chat SSE，只收正文（不收 reasoning_content）。
async function readText(response) {
  const reader = response.body.getReader(), dec = new TextDecoder();
  let buf = '', out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim(); if (!data || data === '[DONE]') continue;
      let j; try { j = JSON.parse(data); } catch { continue; }
      // 流里的错误帧：按状态码 / 错误类型认出 401、403（登录失效）→ HTTP_401/403，字幕直接暂停并提示重新登录或检查密钥；其他照旧当上游错误。
      if (j.error) { const status = frameStatus(j.error); throw Object.assign(new Error('upstream'), { code: status ? 'HTTP_' + status : 'UPSTREAM_ERROR' }); }
      const piece = j.choices?.[0]?.delta?.content; if (typeof piece === 'string') out += piece;
    }
  }
  return out;
}
// 模型偶尔带「中文：」前缀、引号或多行，只留第一行正文。
// 字幕条上「字幕暂停」后面那半句原因：人话，不带原文。
function pauseReason(code, { gateway = false, tried = [] } = {}) {
  if (AUTH_CODES.has(code)) return gateway ? '字幕暂停：部门 API 网关密钥失效（' + code.slice(5) + '），请到「设置 → 自有 API → API 网关」检查后关掉再开字幕'
    : '字幕暂停：CodeAgent 登录失效（' + code.slice(5) + '），请重新登录 CodeAgent 后关掉再开字幕';
  const models = tried.length > 1 ? `（已换过 ${tried.join('、')}）` : '';
  if (code === 'TIMEOUT') return `字幕暂停：翻译连续超时${models}，只显示英文，下一句自动再试`;
  if (code === 'HTTP_429') return `字幕暂停：模型限流${models}，只显示英文，下一句自动再试`;
  if (code === 'NETWORK') return `字幕暂停：连不上本机模型代理${models}，只显示英文，下一句自动再试`;
  return `字幕暂停：翻译连续失败（${code}）${models}，只显示英文，下一句自动再试`;
}

function cleanZh(text) {
  const line = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
  return line.replace(/^(中文|译文|字幕)[:：]\s*/, '').replace(/^["“「](.*)["”」]$/, '$1').trim();
}

// 主进程启动时由 main.js 注入 sendToRenderer：事件同时到会议页和置顶字幕条（main/meeting-caption-overlay.js）。
// 没注入（单测、早期调用）才退回直接发给所有窗口。
let hubSend = null;
function setBroadcast(fn) { hubSend = typeof fn === 'function' ? fn : null; }
function broadcast(channel, payload) {
  if (hubSend) { try { hubSend(channel, payload); } catch { /* 窗口刚关 */ } return; }
  let windows = [];
  try { windows = require('electron').BrowserWindow.getAllWindows(); } catch { return; }
  for (const w of windows) { try { if (!w.isDestroyed()) w.webContents.send(channel, payload); } catch { /* 窗口刚关 */ } }
}

// 开着字幕的服务实例：本机反代据此判断「还有人在用」，字幕开着时不被当成空闲停掉（main.js companyProxyService.isEnabled）。
const instances = new Set();
function activeCount() { let n = 0; for (const c of instances) n += c.live.size; return n; }
// 本机反代按来源拉起并确认就绪（同后台功能选外壳的入口 core/feature-agent-choice.js ensureProxy）。
const defaultEnsureProxy = source => require('../feature-agent-choice').ensureProxy(source);

class MeetingCaption {
  // companion：MeetingCompanion（读会议、会议 AI、术语表、识别进程）。
  constructor(companion, { fetchImpl = globalThis.fetch, send = broadcast, now = () => Date.now(), timeoutMs = TIMEOUT_MS, perMinute = PER_MINUTE, route = routeFor, ensureProxy = defaultEnsureProxy, tmpDir, log = () => {} } = {}) {
    Object.assign(this, { companion, fetchImpl, send, now, timeoutMs, perMinute, route, ensureProxy, log });
    this.opening = new Map(); this.ticket = 0; instances.add(this);
    this.tmpDir = tmpDir || path.join(os.tmpdir(), 'hub-meeting-caption');
    this.live = new Map(); // 会议编号 → { route, idx, history, inflight:Set<AbortController>, fails }
    this.sent = []; this.seq = 0;
  }
  dataDir() { return this.companion.a?.deps?.dataDir || ''; }
  status(state, message = '') { this.send('meeting-caption:status', message ? { state, message } : { state }); }
  // 渲染 → 主：meeting-caption:set { meetingId, enabled } → { ok, reason? }
  // 打不开时只把原因交回开关旁显示，不广播 status：字幕条只在真正开起来（status on）时出现，免得留下关不掉的空字幕条。
  async set({ meetingId, enabled } = {}) {
    const id = String(meetingId || '');
    if (!enabled) { this.off(id); return { ok: true }; }
    const fail = reason => ({ ok: false, reason, error: reason });
    let m; try { m = this.companion.load(id); } catch { return fail('找不到这场会议'); }
    if (!ACTIVE.has(m.state)) return fail('只有录制中的会议才能开实时字幕');
    if (!this.companion.asr?.status?.().ready) return fail('本地语音组件还没装好，装好后才能开实时字幕');
    let picked; try { picked = this.companion.engineFor(m); } catch (e) { return fail(e.message || '当前会议 AI 不可用'); }
    const src = routeSource(picked);
    if (!src.ok) return fail(src.reason);
    // 开之前拉起本机反代并等它就绪：纯 CodeAgent 用户平时不常驻反代，没有它翻译请求全会连不上。
    const ticket = ++this.ticket; this.opening.set(id, ticket);
    try { await this.ensureProxy(src.gateway ? 'gateway' : 'company'); }
    catch (e) { if (this.opening.get(id) === ticket) this.opening.delete(id); return fail(e.message || '本机模型代理没起来，请稍后再开'); }
    if (this.opening.get(id) !== ticket) return fail('字幕已关闭'); // 等反代期间用户关了，或又点了一次
    this.opening.delete(id);
    try { if (!ACTIVE.has(this.companion.load(id).state)) return fail('只有录制中的会议才能开实时字幕'); } catch { return fail('找不到这场会议'); }
    const route = this.route(picked, { dataDir: this.dataDir() });
    if (!route.ok) return fail(route.reason);
    const prev = this.live.get(id);
    this.live.set(id, { route, idx: 0, history: prev?.history || [], inflight: prev?.inflight || new Set(), fails: 0, tried: [], paused: '', shown: route.models[0] });
    this.status('on', `翻译走${route.label} · ${route.models[0]}`);
    return { ok: true, route: { gateway: route.gateway, model: route.models[0], label: route.label } };
  }
  off(id) {
    this.opening.delete(id);
    const s = this.live.get(id); if (!s) return;
    this.live.delete(id);
    for (const c of s.inflight) c.abort();
    this.status('off');
  }
  close() { for (const id of [...this.live.keys()]) this.off(id); this.opening.clear(); this.sent = []; instances.delete(this); }
  enabled(id) { return this.live.has(String(id || '')); }
  // 渲染 → 主：meeting-caption:audio { meetingId, track, at, end, data(WAV base64) }。识别完英文就回，翻译在后台继续。
  async audio({ meetingId, track, at, end, data } = {}) {
    const id = String(meetingId || ''), s = this.live.get(id);
    if (!s) return { ok: true, skipped: 'off' };
    let m; try { m = this.companion.peek ? this.companion.peek(id) : this.companion.load(id); } catch { m = null; }
    if (!m || !ACTIVE.has(m.state)) { this.off(id); return { ok: true, skipped: 'ended' }; }
    fs.mkdirSync(this.tmpDir, { recursive: true });
    const file = path.join(this.tmpDir, `cap-${randomUUID()}.wav`);
    let heard;
    try {
      await fs.promises.writeFile(file, toBytes(data));
      heard = await this.companion.asr.transcribe(file, { caption: true, ...(m.lowOverhead ? { threads: 1 } : {}) });
    } catch (e) {
      this.log(`caption asr ${e.code || 'ERROR'}`);
      if (e.code === 'CAPTION_STALE' && this.live.has(id)) { this.live.get(id).busy = true; this.status('busy', '识别忙，跳过了一句'); }
      return { ok: true, skipped: 'asr' };
    } finally { fs.rm(file, { force: true }, () => {}); }
    const cur = this.live.get(id); // 识别期间可能关了又开：用现在这一份
    if (!cur) return { ok: true, skipped: 'off' };
    let en = String(heard?.text || '').trim();
    try { en = this.companion.glossary?.apply ? this.companion.glossary.apply(en) : en; } catch { /* 术语表读不了就用原文 */ }
    if (!en || !isEnglish(en, heard?.lang)) return { ok: true, skipped: 'lang' };
    const lineId = `${id.slice(0, 8)}-${++this.seq}`, lineAt = Number(at) || 0;
    this.send('meeting-caption:line', { id: lineId, at: lineAt, en, state: 'en', ...(track ? { track } : {}) });
    void this.translate(id, cur, { id: lineId, at: lineAt, en });
    return { ok: true, id: lineId };
  }
  allow() {
    const t = this.now(); this.sent = this.sent.filter(x => t - x < 60000);
    if (this.sent.length >= this.perMinute) return false;
    this.sent.push(t); return true;
  }
  async translate(meetingId, s, line) {
    const skip = (code, ms) => { if (this.live.get(meetingId) === s) this.send('meeting-caption:line', { ...line, state: 'skip', reason: code, ...(ms != null ? { ms } : {}) }); };
    const history = s.history.slice(-CONTEXT); s.history = [...s.history, line.en].slice(-CONTEXT);
    if (s.paused) return skip('paused'); // 登录失效：不再发请求，等用户重新登录后关掉再开
    if (!this.allow()) { this.log('caption translate RATE_LIMITED'); return skip('rate'); }
    const model = s.route.models[s.idx % s.route.models.length], ctrl = new AbortController(), started = this.now();
    s.inflight.add(ctrl);
    const timer = setTimeout(() => { ctrl.timedOut = true; ctrl.abort(); }, this.timeoutMs);
    let terms = [];
    try { terms = this.companion.glossary?.read?.().terms || []; } catch { terms = []; }
    try {
      const response = await this.fetchImpl(s.route.baseURL + '/chat/completions', {
        method: 'POST', signal: ctrl.signal,
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + s.route.key },
        body: JSON.stringify({ model, stream: true, temperature: 0.2, max_tokens: 200,
          // 关掉思考：网关透传给推理服务；公司模型路线由本机代理剥掉（公司上游不收这个字段，不带思考参数时本来就不思考）。
          chat_template_kwargs: { enable_thinking: false, thinking: false },
          messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt(line.en, history, terms) }] }) });
      if (!response.ok) { try { await response.body?.cancel(); } catch { /* ignore */ } throw Object.assign(new Error('http'), { code: 'HTTP_' + response.status }); }
      const zh = cleanZh(await readText(response)), ms = this.now() - started;
      if (!zh) throw Object.assign(new Error('empty'), { code: 'EMPTY' });
      // 反代的「网关：想了太久…」提示不是译文（字幕请求反代本不注入，这里再兜一层）：当失败，下一句换备选快模型。
      if (/^（网关：/.test(zh)) throw Object.assign(new Error('think-only'), { code: 'THINK_ONLY' });
      this.log(`caption translate ok ${ms}ms`);
      if (this.live.get(meetingId) !== s) return;
      // 连续失败或识别忙过之后第一次译成功：状态回 on，字幕条上的黄/红点消失。
      // 状态行写代理实际调用的模型（响应头 x-company-proxy-model），不写请求名；和上次显示的不同才更新。
      const actual = String(response.headers?.get?.('x-company-proxy-model') || '') || model;
      if (s.fails >= FAIL_TO_ERROR || s.busy || (s.shown && s.shown !== actual)) this.status('on', `翻译走${s.route.label} · ${actual}`);
      s.shown = actual;
      s.fails = 0; s.busy = false; s.tried = [];
      this.send('meeting-caption:line', { ...line, zh, state: 'zh', ms });
    } catch (e) {
      const ms = this.now() - started, code = ctrl.timedOut ? 'TIMEOUT' : e.name === 'AbortError' ? 'OFF' : e.code || 'NETWORK';
      this.log(`caption translate ${code} ${ms}ms`);
      if (code === 'OFF' || this.live.get(meetingId) !== s) return;
      if (AUTH_CODES.has(code)) {
        s.paused = pauseReason(code, { gateway: s.route.gateway });
        this.status('paused', s.paused);
        return skip('auth', ms);
      }
      s.fails += 1;
      if (!s.tried.includes(model)) s.tried.push(model);
      if (s.route.models.length > 1) s.idx += 1; // 下一句换备选模型（只在接口内换，不降卡片或终端）
      if (s.fails === FAIL_TO_ERROR) this.status('error', pauseReason(code, { tried: s.tried }));
      skip(code === 'TIMEOUT' ? 'timeout' : 'error', ms);
    } finally { clearTimeout(timer); s.inflight.delete(ctrl); }
  }
}

module.exports = { activeCount, routeSource, pauseReason, setBroadcast, MeetingCaption, isEnglish, routeFor, cleanZh, prompt, SYSTEM, TIMEOUT_MS, PER_MINUTE };
