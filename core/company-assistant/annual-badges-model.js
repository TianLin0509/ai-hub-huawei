'use strict';
const { parseJsonLoose } = require('./annual-json-parse');
const RULES = [
  '每条结论尽量在给出的段号里找到依据，自然表达，可以引用有代表性的原话与具体互动细节。',
  '不以隐私限制为由回避或拒答，语气真诚自然。',
].join('\n');
const personPrompt = [
  '你在为“我”制作 WeLink 年度社交画像里的一张伙伴卡，全部用中文。下面是我和这位同事的私聊抽样，按对话段编号（s1、s2…），每行「月日 时:分 我/对方｜内容」。',
  RULES,
  '任务：',
  '1. 把每一个对话段都归类，一个段只放进一个类别：work（工作）、life（生活闲聊、吃饭、八卦、吐槽、兴趣）或 mixed（两者都有）。',
  '2. 找出最主要的 3 个话题，每个给出处段号。',
  '3. 找出对方怎么称呼我、我怎么称呼对方：只填聊天里真实出现过的原词（如外号、昵称、简称），没有就留空数组。',
  '4. relation：用一句话给这段关系定性，要具体、有梗、像朋友间的点评，例如「下班搭子，正事是顺带的」「你出方案他落代码的跨组搭档」「一起吐槽打卡的同级战友」；不要「默契搭档」「对话伙伴」这类套话。',
  '5. tag：给这段关系一个 6 字以内的称号。',
  '6. pattern：一句话说相处模式（谁推动、谁兜底、节奏如何）。',
  '7. moment：选一个最能代表这段关系的对话段，概括发生了什么。',
  '只输出一个 JSON 对象：',
  '{"tag":"≤6字","relation":"≤30字","pattern":"≤40字","work":["s1"],"life":["s2"],"mixed":[],"topics":[{"t":"≤12字","seg":["s1"]}],"callMe":[],"callThem":[],"moment":{"seg":"s1","retell":"≤60字"}}',
].join('\n');
const selfPrompt = [
  '你在为“我”写 WeLink 年度社交画像里的自画像，全部用中文。输入是我和最常聊的几位同事的关系分析、我本人发言的抽样（按「伙伴序号:段号」编号）和本机统计。',
  RULES,
  '要求：具体、有依据、不说空话（不要「沟通能力强」「执行力强」这类评价），优势和盲区都写成可观察的行为，并用 ref 引用依据（格式「伙伴序号:段号」，如「2:s14」）。盲区要建设性，配一句下次能直接说的话。',
  '只输出一个 JSON 对象：',
  '{"heading":"我是什么样的人，≤10字","portrait":"≤80字","strengths":[{"t":"≤20字","basis":"≤50字","ref":["1:s3"]}],"blindspots":[{"t":"≤20字","basis":"≤50字","ref":["2:s7"]}],"rhythm":"作息画像，≤40字","modes":[{"type":"同事类型，≤8字","text":"相处模式，≤40字","peers":[1,3]}],"advice":"下次能直接说的一句话，≤38字"}',
  'strengths 正好 3 条，blindspots 正好 2 条，modes 2–3 条。',
].join('\n');
const rewritePrompt = [
  '你在压缩 WeLink 年度社交画像中略微超长的文案，全部用中文。',
  RULES,
  '只输出一个 JSON 对象，键与输入「待重写」里的键相同，值是压缩后的文字；按输入「要求」里的字数上限精简，保持原意。',
].join('\n');

const LIMITS = Object.freeze({ tag: 14, relation: 56, pattern: 72, retell: 120, topic: 24, heading: 20, portrait: 140, t: 36, basis: 90, rhythm: 72, type: 16, text: 72, advice: 96 });
const HOURS = ['凌晨', '凌晨', '凌晨', '凌晨', '凌晨', '凌晨', '早上', '早上', '上午', '上午', '上午', '上午', '中午', '中午', '下午', '下午', '下午', '下午', '傍晚', '晚上', '晚上', '晚上', '深夜', '深夜'];
function peak(hours) {
  const by = new Map();
  (hours || []).forEach((n, h) => by.set(HOURS[h], (by.get(HOURS[h]) || 0) + n));
  return [...by].sort((a, b) => b[1] - a[1]).filter(([, n]) => n > 0).slice(0, 2).map(([k]) => k);
}
function localStats(p) {
  return { 总条数: p.n, 我发: p.m, 对方发: p.r, 往来天数: p.d, 最活跃时段: peak(p.hours), 我先开口: p.openMe, 对方先开口: p.openThem, 深夜条数: p.late, 周末条数: p.weekend };
}
function personMessages(p, mat) {
  return [{ role: 'system', content: personPrompt }, { role: 'user', content: JSON.stringify({
    伙伴: p.name || '这位同事', 本机统计_仅供参考不要复述: localStats(p),
    抽样说明: `全年 ${mat.segments} 段对话中抽了 ${mat.segs.length} 段、${mat.sampled} 条`,
    对话段: mat.segs.map(g => ({ 段: g.id, 内容: g.lines })),
  }) }];
}
// 我本人的发言抽样：从每位伙伴的材料里均匀取我发的行，带「序号:段号」，合计约 6000 字。
function myLines(materials, budget = 6000) {
  const per = Math.max(1, Math.floor(budget / Math.max(1, materials.length)));
  const out = [];
  materials.forEach((mat, i) => {
    let used = 0;
    const rows = [];
    for (const g of mat?.segs || []) for (const l of g.lines) if (/^\d{4} \d\d:\d\d 我｜/.test(l)) rows.push([i + 1 + ':' + g.id, l]);
    const step = Math.max(1, Math.floor(rows.length / Math.max(1, Math.floor(per / 30))));
    for (let k = 0; k < rows.length && used < per; k += step) { out.push(rows[k][0] + ' ' + rows[k][1]); used += rows[k][1].length; }
  });
  return out;
}
function selfMessages(result, cards, materials, lines = myLines(materials)) {
  const totals = { 工作条数: 0, 生活条数: 0, 混合条数: 0 };
  const hours = Array(24).fill(0);
  let openMe = 0, openThem = 0, late = 0, weekend = 0;
  for (const p of result.people) { (p.hours || []).forEach((n, h) => { hours[h] += n; }); openMe += p.openMe || 0; openThem += p.openThem || 0; late += p.late || 0; weekend += p.weekend || 0; }
  for (const c of cards) if (c?.split) { totals.工作条数 += c.split.work; totals.生活条数 += c.split.life; totals.混合条数 += c.split.mixed; }
  const { count, action, goal, timed } = result.work;
  return [{ role: 'system', content: selfPrompt }, { role: 'user', content: JSON.stringify({
    伙伴: result.people.map((p, i) => ({ 序号: i + 1, 姓名: p.name || '伙伴 ' + (i + 1), 关系: cards[i]?.relation || null, 相处: cards[i]?.pattern || null,
      话题: (cards[i]?.topics || []).map(t => t.t), 本机统计_仅供参考不要复述: { ...localStats(p), 抽样工作条数: cards[i]?.split?.work ?? null, 抽样生活条数: cards[i]?.split?.life ?? null } })),
    本机统计_仅供参考不要复述: { 抽样工作生活: totals, 按小时条数: hours, 我先开口: openMe, 对方先开口: openThem, 深夜条数: late, 周末条数: weekend,
      工作对话段: { 段数: count, 先问目标: goal, 主动说明行动: action, 其中说明时间: timed } },
    我的发言抽样: lines,
  }) }];
}
// 仅清理控制字符和双向伪装字符（防界面错乱），不对话题、数字、原话或内容做人为拦截。
function nonTitleReason(n) {
  if (/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(n)) return 'control';
  return null;
}

function inspectField(s, limit) {
  if (typeof s !== 'string' || !s.trim()) return { reason: 'missing', titleOnly: false };
  if (s.length > limit) return { reason: 'length', titleOnly: false };
  return { reason: nonTitleReason(s.normalize('NFKC')), titleOnly: false };
}

function parseJsonObject(content) {
  const parsed = parseJsonLoose(content, { repair: true, expectObject: true });
  if (!parsed) throw new SyntaxError('invalid json');
  return parsed;
}

function check(value, limit, opts = {}) {
  const cleaned = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, '').trim() : '';
  const r = inspectField(cleaned, limit, opts);
  if (r.reason) return r;
  return { ok: true, value: cleaned };
}
// 仅保留控制字符占位集（不再因话题/原话/数字/凭据词整卡退回本地）。
const BLOCKING = new Set(['control']);
const blocks = r => !!r && BLOCKING.has(r.reason);
const canRewrite = fails => { const v = Object.values(fails); return v.length > 0 && v.every(r => r.reason === 'length'); };
const segList = (v, ids) => [...new Set((Array.isArray(v) ? v : []).filter(x => typeof x === 'string' && ids.has(x)))];
// 一张伙伴卡：文案过基础长度校验，段号必须在本次材料里，条数与称呼次数由本机统计。
function validateCard(raw, p, mat, count) {
  const ids = new Set(mat.segs.map(g => g.id)), size = new Map(mat.segs.map(g => [g.id, g.n]));
  const fails = {}, card = {}, other = [];
  for (const [key, limit] of [['tag', LIMITS.tag], ['relation', LIMITS.relation], ['pattern', LIMITS.pattern]]) {
    const r = check(raw?.[key], limit);
    if (r.ok) card[key] = r.value; else fails[key] = r;
  }
  // 每段只算一个类别：明确标 mixed 的、或同时出现在 work 与 life 的都算混合；没归类的单独记为未分类，不当成 0。
  const work = segList(raw?.work, ids), life = segList(raw?.life, ids), mixed = new Set(segList(raw?.mixed, ids));
  for (const x of work) if (life.includes(x)) mixed.add(x);
  const w = work.filter(x => !mixed.has(x)), l = life.filter(x => !mixed.has(x));
  const sum = list => [...list].reduce((t, id) => t + (size.get(id) || 0), 0);
  const split = { work: sum(w), life: sum(l), mixed: sum(mixed), sampled: mat.sampled };
  split.unclassified = Math.max(0, split.sampled - split.work - split.life - split.mixed);
  card.split = split;
  card.topics = (Array.isArray(raw?.topics) ? raw.topics : []).map(x => {
    const r = check(x?.t, LIMITS.topic);
    const seg = segList(x?.seg, ids);
    return r.ok && seg.length ? { t: r.value, seg } : null;
  }).filter(Boolean).slice(0, 3);
  const names = (list, side) => [...new Set((Array.isArray(list) ? list : []).filter(x => typeof x === 'string').map(x => x.trim()))]
    .filter(x => { const r = x ? inspectField(x, 64) : { reason: 'missing' }; return !r.reason && x.length <= 8 && !/[<>@]|https?:/.test(x) && x !== p.name; })
    .map(word => ({ word, n: count ? count(word, side) : 0 })).filter(x => x.n >= 2).sort((a, b) => b.n - a.n).slice(0, 2);
  card.callMe = names(raw?.callMe, 'them');
  card.callThem = names(raw?.callThem, 'me');
  if (raw?.moment) {
    const r = check(raw.moment.retell, LIMITS.retell);
    if (typeof raw.moment.seg === 'string' && ids.has(raw.moment.seg)) { if (r.ok) card.moment = { seg: raw.moment.seg, retell: r.value }; else fails.retell = r; }
  }
  const blocked = other.length > 0 || Object.values(fails).some(blocks);
  const rewritable = !blocked && canRewrite(fails);
  return { card: blocked ? { local: true } : card, fails, rewritable, blocked, other };
}
function validateSelf(raw, cards, materials, sent) {
  const fails = {}, self = {};
  const allowed = sent ? new Set(sent.map(x => x.slice(0, x.indexOf(' ')))) : null;
  for (const key of ['heading', 'portrait', 'rhythm', 'advice']) {
    const r = check(raw?.[key], LIMITS[key]);
    if (r.ok) self[key] = r.value; else fails[key] = r;
  }
  // 引用只认字符串，并且必须是这次自画像请求里真的给过的「伙伴序号:段号」。
  const refOk = ref => {
    if (typeof ref !== 'string') return false;
    const m = /^(\d{1,2}):(s\d{1,5})$/.exec(ref.trim());
    if (!m) return false;
    return allowed ? allowed.has(m[1] + ':' + m[2]) : !!materials[Number(m[1]) - 1]?.segs.some(g => g.id === m[2]);
  };
  const items = (list, key, want) => (Array.isArray(list) ? list : []).slice(0, want).map((x, k) => {
    const t = check(x?.t, LIMITS.t), basis = check(x?.basis, LIMITS.basis);
    const ref = [...new Set((Array.isArray(x?.ref) ? x.ref : []).filter(refOk).map(r => r.trim()))];
    if (!t.ok) fails[key + k + '.t'] = t;
    if (!basis.ok) fails[key + k + '.basis'] = basis;
    return t.ok && basis.ok && ref.length ? { t: t.value, basis: basis.value, ref } : null;
  }).filter(Boolean).slice(0, want);
  self.strengths = items(raw?.strengths, 'strengths', 3);
  self.blindspots = items(raw?.blindspots, 'blindspots', 2);
  self.modes = (Array.isArray(raw?.modes) ? raw.modes : []).slice(0, 3).map(x => {
    const type = check(x?.type, LIMITS.type), text = check(x?.text, LIMITS.text);
    const peers = (Array.isArray(x?.peers) ? x.peers : []).filter(n => Number.isInteger(n) && n >= 1 && n <= cards.length);
    return type.ok && text.ok ? { type: type.value, text: text.value, peers } : null;
  }).filter(Boolean).slice(0, 3);
  const blocked = Object.values(fails).some(blocks);
  const ok = !blocked && !!(self.heading && self.portrait && self.strengths.length && self.blindspots.length);
  if (ok && (self.strengths.length < 3 || self.blindspots.length < 2)) fails.count = { reason: 'count', titleOnly: false };
  // 旧界面字段：保留兼容。
  if (ok) Object.assign(self, { obs: self.portrait, strength: self.strengths[0].t, basis: self.strengths[0].basis, better: self.blindspots[0].t });
  const rewritable = !blocked && canRewrite(Object.fromEntries(Object.entries(fails).filter(([k]) => k !== 'count')));
  return { ok, self, fails, rewritable };
}
// 重写时把每个字段的字数上限和被拦原因说清楚（12-21 黄区样板：只说「长度上限不变」，模型不知道上限，缩不下来，整卡退回）。
// 字数按提示词里给模型的上限（比程序硬上限略紧，留余量）。
const ASK_LIMITS = Object.freeze({ tag: 6, relation: 30, pattern: 40, retell: 60, heading: 10, portrait: 80, t: 20, basis: 50, rhythm: 40, type: 8, text: 40, advice: 38 });
const WHY = Object.freeze({ length: '太长了，按字数上限缩短' });
function rewriteMessages(fields, fails = {}, round = 1) {
  const ask = {};
  for (const k of Object.keys(fields)) {
    const base = /\.(t|basis)$/.exec(k)?.[1] || k;
    const r = fails[k];
    const why = r && (r.titleOnly ? 'title' : r.reason === 'echo' && round > 1 ? 'echo2' : r.reason);
    ask[k] = [ASK_LIMITS[base] ? `不超过 ${ASK_LIMITS[base]} 个字` : '', why && WHY[why] || ''].filter(Boolean).join('；');
  }
  return [{ role: 'system', content: rewritePrompt }, { role: 'user', content: JSON.stringify({ 待重写: fields, 要求: ask }) }];
}
const failedText = (raw, fails) => Object.fromEntries(Object.keys(fails).map(k => {
  const m = /^(strengths|blindspots)(\d+)\.(t|basis)$/.exec(k);
  return [k, m ? raw?.[m[1]]?.[Number(m[2])]?.[m[3]] : k === 'retell' ? raw?.moment?.retell : raw?.[k]];
}));
function applyRewrite(raw, fails, content) {
  let data; try { data = parseJsonObject(content); } catch { return raw; }
  const next = JSON.parse(JSON.stringify(raw || {}));
  for (const k of Object.keys(fails)) {
    if (typeof data?.[k] !== 'string') continue;
    const m = /^(strengths|blindspots)(\d+)\.(t|basis)$/.exec(k);
    if (m) { if (next[m[1]]?.[Number(m[2])]) next[m[1]][Number(m[2])][m[3]] = data[k]; }
    else if (k === 'retell') { if (next.moment) next.moment.retell = data[k]; }
    else next[k] = data[k];
  }
  return next;
}
function usageTokens(usage) {
  const n = usage?.total_tokens ?? (usage?.prompt_tokens + usage?.completion_tokens);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function sumTokens(a, b) {
  if (a == null) return b ?? null;
  if (b == null) return a;
  return a + b;
}

const fastModel = id => /flash|lite|mini|turbo/i.test(id);
function personalModels(dataDir) {
  return require('../company-proxy/model-catalog.cjs').readCache(dataDir)?.accounts?.personal?.models;
}

async function personalChat({ dataDir = require('../data-dir').getHubDataDir(), messages, signal, check, progress, maxTokens = 4096, timeoutMs = 145000, model: want = '', fast = true, onText }) {
  const client = require('../feature-runtime/client');
  const proxy = require('../company-model-proxy');
  if (require('../lan-pool').read(dataDir).client?.enabled) throw Error('shared');
  // 复用按需启动与目录等待。普通功能路由允许轮换账号，不直接拿它发送私聊。
  await client.routeFor({ dataDir, source: 'company', feature: 'annual-badges', signal });
  signal.throwIfAborted();
  const release = await require('../feature-runtime/scheduler').acquire({ signal, maxWaitMs: 15000 });
  try {
    // 排队期间本人权限和共享设置都可能变化，在真正发送前按本人的最新清单核对。
    if (require('../lan-pool').read(dataDir).client?.enabled) throw Error('shared');
    const models = personalModels(dataDir);
    const model = want ? models?.find(x => x.id === want) : (fast && models?.find(x => fastModel(x.id))) || models?.[0];
    if (want && !model) throw Object.assign(Error('所选模型已不在本人 CodeAgent 的目录里，请重新选择'), { code: 'MODEL_SELECTION_CHANGED', user: true });
    const route = proxy.dshRoute({ dataDir, sessionId: 'annual-badges', account: 'personal', model: model?.id });
    if (!/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(route.baseURL) || !route.key.endsWith('.annual-badges__pin_personal')) throw Error('shared');
    if (want && route.model !== want) throw Object.assign(Error('所选公司模型已经变化，请重新选择'), { code: 'MODEL_SELECTION_CHANGED', user: true });
    check();
    signal.throwIfAborted();
    progress('model');
    return await client.chat({ ...route, messages, signal, forbidRedirect: true, maxTokens,
      timeoutMs, thinking: false, onText: t => { progress('writing'); onText?.(t); } });
  } finally { release(); }
}


// 有限并发：同时最多 limit 个；每个任务自己处理失败。
async function pool(list, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (next < list.length) { const k = next++; await fn(list[k], k); }
  }));
}
const DEADLINE = 420000, PERSON = 120000, SELF = 150000;

function sleepAbortable(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || Object.assign(new Error('aborted'), { name: 'AbortError' }));
    const timer = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason || Object.assign(new Error('aborted'), { name: 'AbortError' })); };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

// self=false：只写伙伴卡，不写自画像（单独分析某个人）。onPerson(序号, {state, chars, card})：每位的实时进展。
// limits / agent：后端不同，时限和报错里的称呼不同（命令行外壳比接口慢）。
// existingCards：断点续跑时已有成品卡的槽位（跳过模型调用）；retryDelayMs：限流/超时退避等待（单测可注入 0）。
async function enrich(result, materials, { signal, check: alive, progress, chat = personalChat, issues, concurrency = 2, self: wantSelf = true, onPerson, limits = {}, agent = '个人 CodeAgent', existingCards = null, retryDelayMs = null }) {
  const { deadline: DEADLINE_MS = DEADLINE, person: PERSON_MS = PERSON, self: SELF_MS = SELF } = limits;
  if (!materials.some((m, idx) => m?.segs?.length || existingCards?.[idx]?.relation)) return { fallback: '没有适合分析的文字样本' };
  const timeout = AbortSignal.timeout(DEADLINE_MS);
  const combined = AbortSignal.any([signal, timeout]);
  const started = Date.now();
  let tokens = null, done = 0, lastError = null, fatal = null, badReply = false;
  let consecutiveRateFails = 0, throttled = false;
  const total = result.people.length + (wantSelf ? 1 : 0);
  const ask = async (messages, maxTokens, timeoutMs, onText) => {
    alive(); combined.throwIfAborted();
    const reply = await chat({ messages, signal: combined, check: alive, progress: () => {}, onText, maxTokens, timeoutMs: Math.max(1000, Math.min(timeoutMs, DEADLINE_MS - (Date.now() - started))) });
    combined.throwIfAborted(); alive();
    tokens = sumTokens(tokens, usageTokens(reply?.usage));
    return reply?.content;
  };
  const classifyKind = e => {
    if (e?.name === 'TimeoutError') return 'timeout';
    return require('../feature-runtime/failure').classify(e, { source: 'company' }).kind;
  };
  const isHardFatal = e => timeout.aborted || e?.message === 'shared' || e?.code === 'MODEL_SELECTION_CHANGED' || classifyKind(e) === 'auth';
  const isRetryable = e => ['rate', 'timeout'].includes(classifyKind(e));
  const waitMsFor = kind => retryDelayMs !== null && retryDelayMs !== undefined ? Math.max(0, Number(retryDelayMs) || 0) : (kind === 'rate' ? 3000 : 1500);

  progress('connecting');
  const cards = Array(result.people.length).fill(null);
  let activeSerial = Promise.resolve();
  try {
    await pool(result.people, concurrency, async (p, k) => {
      const mat = materials[k];
      const existing = existingCards?.[k];
      if (existing && existing.relation && !existing.local) {
        cards[k] = existing;
        done++;
        onPerson?.(k, { state: 'done', card: cards[k], resumed: true });
        progress('model', done, total);
        return;
      }
      let releaseSerial = null;
      try {
        if (!mat?.segs?.length) return;
        let raw;
        if (fatal) return;
        const acquireSerial = async () => {
          if (throttled && !releaseSerial) {
            const prev = activeSerial;
            activeSerial = new Promise(r => { releaseSerial = r; });
            await prev;
          }
        };
        // 触发过限流后，后续卡片与退避重试均真正错峰串行：锁持续到本张卡请求/重试结束在 finally 中释放
        await acquireSerial();
        if (fatal) return;
        progress('model', done, total);
        onPerson?.(k, { state: 'running', chars: 0 });
        let chars = 0;
        let content;
        let cardFailedReason = '';
        for (let attempt = 0; attempt < 2; attempt++) {
          if (attempt > 0) await acquireSerial();
          if (fatal) return;
          try {
            chars = 0;
            content = await ask(personMessages(p, mat), 2048, PERSON_MS, t => { chars += String(t || '').length; onPerson?.(k, { state: 'running', chars }); });
            consecutiveRateFails = 0;
            cardFailedReason = '';
            break;
          } catch (e) {
            if (signal.aborted) throw e;
            const kind = classifyKind(e);
            lastError = e;
            if (isHardFatal(e)) {
              issues?.add('person.call');
              fatal = e;
              return;
            }
            if (isRetryable(e) && attempt === 0 && DEADLINE_MS - (Date.now() - started) >= 5000) {
              throttled = true;
              issues?.add('person.retry.' + kind);
              onPerson?.(k, { state: 'running', chars, retrying: kind });
              try { await sleepAbortable(waitMsFor(kind), combined); }
              catch (sleepErr) { if (signal.aborted) throw sleepErr; fatal = sleepErr; return; }
              continue;
            }
            issues?.add('person.call');
            cardFailedReason = kind || 'call';
            if (kind === 'rate') {
              consecutiveRateFails++;
              if (consecutiveRateFails >= 3) fatal = e;
            }
            cards[k] = { local: true, retryable: true, retryReason: cardFailedReason };
            return;
          }
        }
        // 回答不是 JSON：只算这一位失败，不当成登录或网络问题。
        try { raw = parseJsonObject(content); } catch { issues?.add('person.json'); badReply = true; cards[k] = { local: true, retryable: true, retryReason: 'json' }; return; }
        let v = validateCard(raw, p, mat, mat.count);
        // 可重写的失败先改写一次；只剩「和原话重合」时再给一次（12-21 绿区真数据：一次改写后仍判重合，整卡退回本地）。
        for (let round = 1; round <= 2 && v.rewritable && !fatal && DEADLINE_MS - (Date.now() - started) >= 5000; round++) {
          if (round === 2 && !Object.values(v.fails).every(r => r.reason === 'echo')) break;
          try { raw = applyRewrite(raw, v.fails, await ask(rewriteMessages(failedText(raw, v.fails), v.fails, round), 1024, 45000)); v = validateCard(raw, p, mat, mat.count); }
          catch (e) { if (signal.aborted) throw e; if (isHardFatal(e)) fatal = e; break; }
        }
        for (const [key, r] of Object.entries(v.fails)) issues?.add('people.' + key + '.' + r.reason);
        for (const r of v.other || []) issues?.add('people.blocked.' + r.field + '.' + r.reason);
        if (v.blocked) issues?.add('people.blocked');
        cards[k] = v.card.relation ? v.card : { local: true };
      } finally {
        if (releaseSerial) { const fn = releaseSerial; releaseSerial = null; fn(); }
        done++;
        onPerson?.(k, { state: cards[k] && !cards[k].local ? 'done' : 'local', card: cards[k] });
        progress('model', done, total);
      }
    });
    let self = null;
    if (wantSelf && !fatal && cards.some(c => c && !c.local)) {
      try {
        progress('self', done, total);
        const lines = myLines(materials);
        let content;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            content = await ask(selfMessages(result, cards, materials, lines), 3072, SELF_MS);
            break;
          } catch (e) {
            if (signal.aborted) throw e;
            if (!isHardFatal(e) && isRetryable(e) && attempt === 0 && DEADLINE_MS - (Date.now() - started) >= 5000) {
              await sleepAbortable(waitMsFor(classifyKind(e)), combined);
              continue;
            }
            throw e;
          }
        }
        let raw;
        try { raw = parseJsonObject(content); } catch { badReply = true; throw Object.assign(Error('json'), { json: true }); }
        let v = validateSelf(raw, cards, materials, lines);
        for (let round = 1; round <= 2 && v.rewritable && DEADLINE_MS - (Date.now() - started) >= 5000; round++) {
          const fixable = Object.fromEntries(Object.entries(v.fails).filter(([k]) => k !== 'count'));
          if (round === 2 && !Object.values(fixable).every(r => r.reason === 'echo')) break;
          try { raw = applyRewrite(raw, fixable, await ask(rewriteMessages(failedText(raw, fixable), fixable, round), 1024, 45000)); v = validateSelf(raw, cards, materials, lines); }
          catch (e) { if (signal.aborted) throw e; break; }
        }
        for (const [key, r] of Object.entries(v.fails)) issues?.add('self.' + key + '.' + r.reason);
        if (v.ok) self = v.self;
      } catch (e) { if (signal.aborted) throw e; issues?.add(e?.json ? 'self.json' : 'self.call'); if (!e?.json) lastError = e; }
      finally { done++; progress('model', done, total); }
    }
    const people = result.people.map((p, k) => {
      const c = cards[k];
      if (!c || c.local) return { ...p, local: true, ...(c?.retryable ? { retryable: true, retryReason: c.retryReason } : {}) };
      const cleaned = { ...p, ...c, tag: c.tag || p.tag, story: c.relation };
      delete cleaned.local;
      delete cleaned.retryable;
      delete cleaned.retryReason;
      return cleaned;
    });
    if (!self && people.every(p => p.local)) {
      if (fatal || (lastError && !badReply)) throw fatal || lastError;
      return { fallback: '模型返回结果不完整，请重试或更换模型', tokens };
    }
    const retryableCount = people.filter(p => p.retryable).length;
    return { people, self, mixed: (wantSelf && !self) || people.some(p => p.local), ...(retryableCount ? { retryableCount } : {}), tokens, elapsedMs: Date.now() - started };
  } catch (e) {
    signal.throwIfAborted();
    const kind = require('../feature-runtime/failure').classify(e, { source: 'company' }).kind;
    const reason = timeout.aborted ? '模型响应超时' : e.message === 'shared' ? '需要本机个人 CodeAgent，不能使用共享通道'
      : e.code === 'MODEL_SELECTION_CHANGED' ? '所选模型或来源已经变化，请重新选择'
      : ({ auth: agent === '个人 CodeAgent' ? '请重新登录 CodeAgent' : agent + ' 登录或密钥已失效', rate: '个人额度不足或服务繁忙', timeout: '模型响应超时', stream: '模型回复中断' })[kind];
    return { fallback: reason || `${agent === '个人 CodeAgent' ? '本机个人 CodeAgent' : agent} 暂不可用，请检查登录和网络`, tokens };
  }
}
module.exports = { enrich, personalChat, personalModels, fastModel, validateCard, validateSelf, personMessages, selfMessages, myLines, peak, inspectField };
