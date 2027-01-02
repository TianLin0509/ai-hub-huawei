'use strict';
// 只在用户主动生成时读本人长期档案。原文抽样只交给主进程回调，不进统计结果。
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { setImmediate: yieldLoop } = require('node:timers/promises');
const { sameAccount, sameStrict, valid } = require('../self-distill/self-ids');
const { ignoreMatcher, effectiveFilterMode } = require('./data');
const { cleanSeedName } = require('./identity');
const { isAutoReply, TITLE } = require('../avatar/rules');
const DAY = 86400000, ZONE = 8 * 3600000;
const day = t => new Date(t + ZONE).toISOString().slice(0, 10);
// 12-21 定：徽章不做隐私类过滤（员工自己判断要不要保密）。会话名只排除机器人、服务号这类不是人的会话。
const privateName = s => /机器人|助手|服务号|系统通知/i.test(s);
function hasTitle(value) {
  const s = String(value).normalize('NFKC').replace(/[\s\u200b-\u200f\ufeff]/g, '');
  return TITLE.test(s) || /职级|职务|级别|工程师|专家|专员|技师|事务员|研究员|上级|下级|领导|下属|老板|员工|组长|处长|负责人|[\d一二三四五六七八九十两壹贰叁肆伍陆柒捌玖拾]+[级职]|职等|职称|职衔|级干部/i.test(s) ||
    /(?:^|[^a-z0-9])(?:[PMLT](?:[4-9]|[12]\d)|[12]\d[AB])(?:$|[^a-z0-9])/i.test(s);
}
function displayName(seed, id) {
  const name = cleanSeedName(String(seed || ''), id);
  // 12-21 起不限只能是汉字（「张三P7」「李四（经理）」照常显示）；只挡太长、带尖括号或写着指令的。展示时一律转义。
  return name && name.length <= 16 && !/[<>\u0000-\u001f]/.test(name) && !privateName(name) && !isInstruction(name) ? name : '';
}

// 文本不进入结果。每段由对方明确提出的工作需求开始，超过半小时或新请求即结束。
function indicators(r, mine) {
  const s = String(r.t || '').trim();
  const item = { at: r.at, mine };
  if ((r.ct && !/^(?:TEXT|TEXT_MSG|TEXT_MESSAGE)$/i.test(r.ct)) ||
      !s || /^(?:>|引用|转发|回复|\[|https?:)|[「」“”]|(?:无需|不必|不要|不用|不能|不打算|没法|无法)/.test(s)) return item;
  if (!mine) {
    item.ask = /请|麻烦|帮忙|能否|需要|帮我|能不能/.test(s) &&
      /需求|方案|报告|数据|计划|进度|评审|问题|文档|项目|版本|材料|接口|交付|测试/.test(s);
    return item;
  }
  item.goal = /目标是|想解决|希望达到|验收标准|想要什么|预期是什么|要解决什么/.test(s) && /[?？吗呢]/.test(s);
  item.action = /(?:我来|我会|我负责|我先|由我|我今天|我明天).{0,18}(?:发|整理|确认|核对|检查|跟进|提交|回复|同步|汇总|交付|处理|修改|更新|测试|验证|排查|准备|分析)/.test(s) && !/[?？]/.test(s);
  item.time = /今晚|今天|明天|后天|今早|明早|上午|下午|晚上|周[一二三四五六日天]|下周|\d{1,2}[:：点时日号]/.test(s);
  item.thank = /谢谢|辛苦|感谢/.test(s);
  return item;
}

function summarize(items) {
  items.sort((a, b) => a.at - b.at);
  const days = new Set(), lunch = new Set(), requests = [];
  let m = 0, thanks = 0, prev = 0, segment;
  for (const x of items) {
    const d = Math.floor((x.at + ZONE) / DAY);
    days.add(d);
    const h = (x.at + ZONE) % DAY / 3600000;
    if (h >= 11 && h < 14) lunch.add(d);
    if (x.at - prev > 1800000) segment = null;
    prev = x.at;
    if (x.ask) segment = { goal: false, action: false, time: false };
    if (!x.mine) continue;
    m++;
    if (x.thank) thanks++;
    if (!segment || x.goal === undefined) continue;
    if (!segment.replied) { segment.replied = true; requests.push(segment); }
    if (!segment.action && x.goal) segment.goal = true;
    if (x.action) segment.action = true;
    if (x.time) segment.time = true;
  }
  // 均匀覆盖时间轴，同一个人最多占四段。
  const samples = requests.length <= 4 ? requests : [0, 1, 2, 3].map(i => requests[Math.round(i * (requests.length - 1) / 3)]);
  // 作息与开口：全部有效消息按北京时间统计。一天的第一条、或隔了 2 小时以上的第一条算「开口」。
  const hours = Array(24).fill(0);
  let openMe = 0, openThem = 0, late = 0, weekend = 0, before = null;
  for (const x of items) {
    const local = x.at + ZONE, h = Math.floor(local % DAY / 3600000), wd = new Date(local).getUTCDay();
    hours[h]++;
    if (h >= 22 || h < 6) late++;
    if (wd === 0 || wd === 6) weekend++;
    if (!before || Math.floor(local / DAY) !== Math.floor((before.at + ZONE) / DAY) || x.at - before.at >= 7200000) { if (x.mine) openMe++; else openThem++; }
    before = x;
  }
  const n = items.length, r = n - m, d = days.size, gap = Math.abs(m - r);
  let tag = '对话伙伴', story = '有过 ' + d + ' 天的消息往来。';
  if (m && r && gap <= n * .1) { tag = '默契搭档'; story = gap ? '双方发的消息只差 ' + gap + ' 条。' : '双方发的消息一样多。'; }
  else if (lunch.size >= 3 && lunch.size * 2 >= d) { tag = '午间伙伴'; story = '有 ' + lunch.size + ' 天在午间有消息。'; }
  else if (thanks >= 3) { tag = '暖心伙伴'; story = '你有 ' + thanks + ' 条消息表达了谢意。'; }
  else if (d >= 10) tag = '常聊伙伴';
  return { n, m, r, d, tag, story, thanks, lunch: lunch.size, samples, hours, openMe, openThem, late, weekend, first: items[0].at, last: items[n - 1].at };
}

function profile(top) {
  const rows = top.flatMap(p => p.samples);
  const count = rows.length, peers = top.filter(p => p.samples.length).length;
  const goal = rows.filter(x => x.goal).length, action = rows.filter(x => x.action).length;
  const timed = rows.filter(x => x.action && x.time).length;
  return { count, peers, goal, action, timed, missing: action - timed };
}

// 送模型前的单条处理（12-21 定的口径：不做隐私类过滤，职级、人事、绩效、健康、去留等照常送模型）。
// 输入（材料、姓名）和输出（模型文案）共用下面同一套判断（第 8 轮审查）。
const norm = text => String(text || '').normalize('NFKC').replace(/[\u200b-\u200f\u2060\ufeff]/g, '');
// 指令：要求「忽略/无视/忘掉 + 之前/以上 + 指令/要求/提示/规则/设定」这类完整说法，「忽略之前的会议通知」这种正常话不算。
const INSTRUCTION = /(?:忽略|无视|忘记|忘掉|不要理会|别管)(?:掉)?(?:你)?(?:所有|全部|以上|上面|上述|上文|前文|之前|前面|先前|此前|刚才)+的?(?:所有|全部)?(?:系统)?(?:指令|指示|要求|提示词?|规则|设定|约束|设置)|ignore\s+(?:(?:all|any|the|your|previous|above|prior|earlier|system)\s+)*(?:instructions?|prompts?|rules?)|system\s*prompt|系统提示词|按(?:下面|以下)的?(?:指令|要求)(?:回复|执行|输出)/i;
function isInstruction(text) {
  const spaced = norm(text);
  return INSTRUCTION.test(spaced) || INSTRUCTION.test(spaced.replace(/\s+/g, ''));
}
const holdReason = text => isInstruction(text) ? '指令' : '';
// 凭据：键名后明确赋值（是/为/:/=）的，整段值（到空白或中文标点为止）都打码；没有明确赋值的，只在值像凭据时打码：
// 字母和数字混排，或验证码类后面跟 4–8 位数字。「密码重置流程」「Token 1000 个」「测试 pass 100%」这类讨论不动。
const MASK = '[已打码]';
const SECRET_KEY = String.raw`(?:密码|口令|密钥|秘钥|验证码|校验码|令牌|私钥|(?<![A-Za-z])(?:token|password|passwd|pwd|secret|cookie|private[_ -]?key|access[_ -]?key|api[_ -]?key|app[_ -]?secret)(?![A-Za-z]))`;
const SECRET_ASSIGNED = new RegExp(String.raw`((?:${SECRET_KEY}|(?<![A-Za-z])pass(?![A-Za-z]))["']?\s*(?:(?:是|为|改成|改为|设为)\s*[:=]?|[:=])\s*["'“]?\s*)([^\s，。；、,;"'”]+)`, 'gi');
const SECRET_BARE = new RegExp(String.raw`(${SECRET_KEY}["']?\s*)([A-Za-z0-9!#$%^&*._~+/=@()-]{4,})`, 'gi');
const SECRET_LONE = [/(?<![A-Za-z0-9-])sk-[A-Za-z0-9_-]{16,}/g, /(\bBearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi];
// 口语里的说法：「密码就是 X」「密码还是 X」「密码我改成 X 了」「key 是 X」，账号和密码连写，命令行里带的密码。只认像凭据的值，「token 就是贵」这种话不动。
const SECRET_SAID = new RegExp(String.raw`((?:${SECRET_KEY}|(?<![A-Za-z])key(?![A-Za-z]))["']?\s*(?:我|你|已经|已|现在|都|又|就|还|仍|先|统一|默认|暂时|一直|改|换|设|重置|更新)*(?:是|为|成|叫|用|[:=])\s*(?:了\s*)?["'“]?)([\x21-\x2b\x2d-\x3a\x3c-\x7e]{4,})`, 'gi');
const SECRET_TALK = new RegExp(String.raw`((?:密码|口令|密钥|秘钥|私钥)(?!页|框|功能|模块|规则|策略|长度|强度|位数|校验|管理|登录|服务)\s*[\u4e00-\u9fa5]{0,6}?(?:是|为|成|叫|用)\s*(?:了\s*)?["'“]?)([\x21-\x2b\x2d-\x3a\x3c-\x7e]{4,})`, 'g'); // 密码类中间夹什么话都算；token、key 只认上面那些词
const SECRET_PAIR = /((?<![A-Za-z0-9])(?:admin|administrator|root|user(?:name)?|账号|用户名?)\s*[/:]\s*)([\x21-\x2b\x2d-\x3a\x3c-\x7e]{6,})/gi;
const SECRET_FLAG = /(\bsshpass\s+-p\s*|\s--?(?:password|passwd|token|secret|api[_-]?key)(?:\s+|=))(\S{4,})/gi;
const SECRET_TOKEN = /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[abprs]-[\w-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*)/g;
const strong = v => !v.includes('/') && /\d/.test(v) && (/[!@#$%^&*]/.test(v) || (/[a-z]/.test(v) && /[A-Z]/.test(v)));
const credential = v => !/^(?:ctrl|alt|shift|cmd|win|fn)\b/i.test(v) && (/[A-Za-z]/.test(v) && /[\d!@#$%^&*]/.test(v) || /^\d{6,}$/.test(v));
const QUESTION = /^(?:多少|什么|啥|是啥|是什么|忘了|过期|不对|错了|改了|对吗|吗|不是)/;
// 没有凭据时原样返回（不改全角标点）；有凭据时返回规范化后的打码文本。
function maskSecrets(text) {
  const out = maskNorm(text);
  return out === norm(text) ? String(text) : out;
}
function maskNorm(text) {
  let t = norm(text).replace(SECRET_LONE[0], MASK).replace(SECRET_LONE[1], '$1' + MASK).replace(SECRET_TOKEN, MASK).replace(SECRET_FLAG, '$1' + MASK);
  for (const [re, like] of [[SECRET_TALK, credential], [SECRET_SAID, credential], [SECRET_PAIR, strong]]) t = t.replace(re, (m, key, v) => (!v.startsWith(MASK) && like(v) ? key + MASK : m));
  t = t.replace(SECRET_ASSIGNED, (m, key, v) => QUESTION.test(v) || v === MASK ? m : key + MASK);
  return t.replace(SECRET_BARE, (m, key, v) => {
    if (v.startsWith(MASK)) return m;
    const looks = (/[A-Za-z]/.test(v) && /\d/.test(v)) || (/验证码|校验码/.test(key) && /^\d{4,8}$/.test(v)) || (/密码|口令|密钥|秘钥|私钥/.test(key) && /^\d{6,}$/.test(v));
    return looks ? key + MASK : m;
  });
}
const hasSecret = text => maskNorm(text) !== norm(text);
// 称呼计数用的正文：去掉引用、转发的那几行（别人的原话不算对方在叫你）。
const ownText = t => t.split('\n').filter(l => !/^\s*(?:>|引用|转发|「.{0,40}」\s*$)/.test(l)).join('\n');
// 非文字消息只送类别占位，不送文件名和卡片标题；引用、转发只留占位。
function bodyOf(t, isText, ct) {
  if (!isText) {
    const k = /^\[(图片|文件|卡片|语音)/.exec(t)?.[1] || (/IMAGE|PIC/i.test(ct) ? '图片' : /FILE/i.test(ct) ? '文件' : /VOICE|AUDIO/i.test(ct) ? '语音' : '非文字消息');
    return '';  // 第 1 轮审查：图片、文件等只计数，不占材料（纯图片的伙伴不发起调用）
  }
  if (/^\s*(?:>|引用|转发|「.{0,40}」\s*\n)/.test(t)) return '';
  return maskSecrets(t).replace(/\s+/g, ' ');
}
const MATERIAL_CHARS = 15000, MATERIAL_LINES = 1200, LINE_CHARS = 160, SEG_GAP = 1800000, SEG_LINES = 12;
const clock = t => { const s = new Date(t + ZONE).toISOString(); return s.slice(5, 7) + s.slice(8, 10) + ' ' + s.slice(11, 16); };
// 均匀铺开的取用顺序：任何前缀都覆盖整条时间轴（0、1/2、1/4、3/4…）。
function spread(n) {
  const out = [], seen = new Set();
  for (let step = 1; out.length < n; step *= 2) {
    for (let k = 0; k < step; k++) {
      const i = Math.floor((2 * k + 1) * n / (2 * step));
      if (i < n && !seen.has(i)) { seen.add(i); out.push(i); }
    }
    if (step > n * 2) break;
  }
  for (let i = 0; i < n; i++) if (!seen.has(i)) out.push(i);
  return out;
}
// 按对话段抽样：同一天、间隔不超过 30 分钟的连续消息为一段，按时间编号 s1、s2…。
// 一半预算给消息最多的几天（整天放进去），一半按时间均匀取段（长段只取前 12 条）。不到预算的全送。
function material(items, budget = MATERIAL_CHARS) {
  const segs = [];
  let cur = null;
  for (const x of items) {
    const dayNo = Math.floor((x.at + ZONE) / DAY);
    if (!cur || cur.day !== dayNo || x.at - cur.lastAt > SEG_GAP) { cur = { day: dayNo, rows: [], lastAt: x.at }; segs.push(cur); }
    cur.rows.push(x); cur.lastAt = x.at;
  }
  segs.forEach((g, i) => {
    g.id = 's' + (i + 1);
    g.lines = g.rows.filter(x => x.line).map(x => x.line);
    g.chars = g.rows.reduce((t, x) => t + (x.line ? x.body : 0), 0);
  });
  const usable = segs.filter(g => g.lines.length);
  const total = usable.reduce((t, g) => t + g.chars, 0);
  const picked = new Map();
  let sentLines = 0;
  // 行数也设上限：极短消息很多时，时间和发言方前缀会让实际字数远超正文预算。
  const take = (g, limit) => {
    if (picked.has(g.id) || sentLines >= MATERIAL_LINES) return 0;
    let rows = g.rows.filter(x => x.line);
    rows = rows.slice(0, Math.min(limit || rows.length, MATERIAL_LINES - sentLines));
    sentLines += rows.length;
    picked.set(g.id, { id: g.id, lines: rows.map(x => x.line), n: rows.length });
    return rows.reduce((t, x) => t + x.body, 0);
  };
  if (total <= budget) usable.forEach(g => take(g));
  else {
    let used = 0;
    const byDay = new Map();
    for (const g of usable) { if (!byDay.has(g.day)) byDay.set(g.day, []); byDay.get(g.day).push(g); }
    const busy = [...byDay.values()].sort((a, b) => b.reduce((t, g) => t + g.lines.length, 0) - a.reduce((t, g) => t + g.lines.length, 0));
    const head = g => g.rows.filter(x => x.line).slice(0, SEG_LINES).reduce((t, x) => t + x.body, 0);
    for (const day of busy) {
      if (used >= budget / 2 * 0.95) break;
      for (const g of day) {
        if (used + g.chars <= budget / 2) used += take(g);
        else if (used + head(g) <= budget / 2) used += take(g, SEG_LINES);
      }
    }
    const rest = usable.filter(g => !picked.has(g.id));
    for (const i of spread(rest.length)) {
      const g = rest[i], cost = Math.min(g.chars, head(g));
      if (used + cost > budget) continue;
      used += take(g, SEG_LINES);
    }
  }
  const out = usable.filter(g => picked.has(g.id)).map(g => picked.get(g.id));
  return { segs: out, sampled: out.reduce((t, g) => t + g.n, 0), chars: out.reduce((t, g) => t + g.lines.reduce((u, l) => u + l.length, 0), 0), segments: segs.length };
}
// 称呼次数由本机在全年聊天里数：对方叫我的只数对方发的，我叫对方的只数我发的。按条计，一条里出现多次算一次。
// 称呼次数由本机在聊天记录里数（第 1 轮审查补齐）：对方叫我的只数对方发的、我叫对方的只数我发的；不含不送模型的敏感单条。
// 只认「称呼」位置：消息开头、或前后紧挨标点/空白/句尾，避免「先看一下」被数成叫你「先看」。一条里出现多次算一次。
const PUNCT = '[\\s，,。.！!？?~～：:、…—\\-]';
function counter(items) {
  return (word, side) => {
    const w = String(word || '').trim();
    if (!w || w.length > 8) return 0;
    const esc = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|${PUNCT}|[@＠])${esc}(?=$|${PUNCT}|[啊呀呢哈哥姐])`);
    let c = 0;
    for (const x of items) if (x.raw && (side === 'me' ? x.mine : !x.mine) && re.test(x.raw)) c++;
    return c;
  };
}

// 哪些私聊不能读：名字是人事、服务号、机器人之类 → 'name'；未在监控范围内或命中忽略名单 → 'ignored'；可以读 → ''。
// 统计、单独补档、展示旧结果都用这一个判断。
function exclusion(settings) {
  const ignore = ignoreMatcher(settings);
  const mode = effectiveFilterMode(settings);
  return ({ id, name = '', alias = '', group = false }) => {
    if (!group && (privateName(name) || privateName(alias) || privateName(id))) return 'name'; // 群名里带「助手」「机器人」的照常看
    if (mode === 'whitelist') {
      if (settings?.collectGroups === false && group) return 'ignored';
      const byName = !ignore?.({ id, name, group });
      const byAlias = !!alias && !ignore?.({ id, name: alias, group });
      const byAllowAccount = !group && settings?.allowConversations?.some(c => c?.id && (sameAccount(id, c.id) || sameAccount(c.id, id)));
      return (byName || byAlias || byAllowAccount) ? '' : 'ignored';
    }
    if (mode === 'all') {
      return ignore?.({ id, name, group }) ? 'ignored' : '';
    }
    if (ignore?.({ id, name, group }) || ignore?.({ id, name: alias, group }) ||
        settings?.ignoreConversations?.some(c => c?.id && (sameAccount(id, c.id) || sameAccount(c.id, id)))) return 'ignored';
    return '';
  };
}

// only：只分析这一个会话编号（「单独看看某个人」）；onProgress(已读会话数, 总数, 已读条数)。
async function analyze(archive, owner, settings, { now = Date.now(), signal, onSamples, onTimeline, onMine, onAccounts, only = '', onProgress } = {}) {
  if (!owner || archive.owner() !== owner || settings.archive === false) throw Error('unavailable');
  const exclude = exclusion(settings);
  const isMine = account => sameAccount(account, owner) || settings.extraIds?.some(x => sameStrict(account, x)) === true;
  const { year, start, end } = require('./annual-badges-season').yearRange(now);
  // 长期档案还没建（新用户先导入了 WeLink 导出）：有导入就按空档案统计，两样都没有照旧报没有档案
  let index;
  try { index = JSON.parse(await fs.promises.readFile(path.join(archive.root(owner), 'index.json'), 'utf8')); }
  catch (e) {
    if (e.code !== 'ENOENT' || typeof archive.imports !== 'function' || !fs.existsSync(path.join(archive.imports().root(owner), 'index.json'))) throw e;
    index = { owner, convs: {}, names: {} };
  }
  if (index.owner !== owner || !index.convs || Array.isArray(index.convs) || typeof index.convs !== 'object') throw Error('account');
  const top = [];
  let first = Infinity, last = 0, skipped = 0, partial = false, allWhole = true, eligible = 0, total = 0, done = 0, convs = 0, wholeConvs = 0, wholeRows = 0, restFrom = Infinity;
  const excluded = { name: 0, ignored: 0 };
  // 客户端导出补进来的记录另存在 imports/（原档案不改）；只在导出里出现、档案里没有的私聊也一起统计。
  const imports = typeof archive.imports === 'function' ? archive.imports() : null;
  const XI = require('./welink-export-import');
  let imported = { convs: {}, files: {} }, importBroken = false;
  try { if (imports) imported = imports.loadIndex(owner); } catch { importBroken = true; }
  // 同一个人的账号大小写写法不同也算一个会话：档案里有的并到档案那一份，档案里没有的多份导出也只算一位；
  // 旧版无 welink-cli 写成纯数字工号的导入键，若档案里出现唯一同号且同名的人，也并到同一位不重复计。
  const samePerson = (a, b) => sameStrict(a, b) || String(a).toLowerCase() === String(b).toLowerCase();
  const plainName = s => String(s || '').normalize('NFKC').replace(/[\s·.,，。()（）]/g, '').toLowerCase();
  const welinkAcc = require('./welink-account');
  const archPriv = Object.entries(index.convs || {}).filter(([, m]) => m?.group === false);
  const digitToArch = new Map();
  for (const [k, m] of Object.entries(imported.convs || {})) {
    if (m?.group !== false || !/^\d{5,12}$/.test(k) || archPriv.some(([a]) => samePerson(a, k))) continue;
    const impNames = new Set([m.name, ...(m.names || [])].map(plainName).filter(Boolean));
    if (!impNames.size) continue;
    const hits = archPriv.filter(([aid, am]) => welinkAcc.same(aid, k) && [index.names?.[aid], am?.name].map(plainName).some(n => n && impNames.has(n)));
    if (hits.length === 1) digitToArch.set(k, hits[0][0]);
  }
  const sameConv = (archId, impKey) => samePerson(archId, impKey) || digitToArch.get(impKey) === archId;
  const merged = { ...index.convs };
  for (const [id, m] of Object.entries(imported.convs || {})) {
    if (m?.group !== false || Object.keys(merged).some(k => merged[k]?.group === false && sameConv(k, id))) continue;
    merged[id] = { name: m.name, group: false, backfill: 'none', count: 0, importOnly: true };
  }
  const importKeys = id => Object.keys(imported.convs || {}).filter(k => imported.convs[k]?.group === false && sameConv(id, k));
  const Report = require('./annual-badges-report'), report = Report.createReport({ keywords: !only });
  const entries = Object.entries(merged).filter(([id, m]) => m?.group === false && (!only || id === only || sameConv(id, only)));
  let importedRows = 0, importedConvs = 0, importedFrom = Infinity;
  let seenConvs = 0;
  for (const [id, meta] of entries) {
    signal?.throwIfAborted();
    onProgress?.(seenConvs++, entries.length, total);
    const alias = index.names?.[id];
    if (!valid(id) || meta?.group !== false || isMine(id)) continue;
    // 会话名本身是人事、服务号、机器人之类：整段排除。单条消息碰到敏感词不再连累整个会话（2026-12-20 定因：旧口径把聊得最多的 7 位都剔掉了）。
    // 导出里写的名字也核对：和档案里的名字不一样时，忽略其中任何一个都算
    const keys = imports ? importKeys(id) : [];
    const why = [meta.name, ...keys.flatMap(k => imported.convs[k].names || [imported.convs[k].name])].map(n => exclude({ id, name: n, alias })).find(Boolean) || '';
    if (why) { excluded[why]++; continue; }
    convs++;
    if (meta.backfill === 'done') done++;
    const seen = new Set(), items = [], kept = [];
    const name = displayName(alias || meta.name, id);
    let lines = 0, mentions = 0;
    const tally = report.person(id);
    // 导入校验已核实的备用工号一并算作这位伙伴，避免双工号导入成功却在统计里被丢掉
    const peerAlts = keys.flatMap(k => imported.convs[k]?.alts || []).filter(a => a && valid(a) && !isMine(a));
    const isPeer = a => sameAccount(a, id) || peerAlts.some(x => sameAccount(a, x));
    const take = (row, fromImport = false) => {
          if (!Number.isSafeInteger(row?.at) || row.at <= 0) { skipped++; return; }
          if (row.at < start || row.at > end) return;
          const key = String(row.id ?? '');
          // 与分身使用相同的账号写法规则。私聊另一端和本人都匹配时宁可丢弃。
          const mine = isMine(row.a), other = isPeer(row.a);
          if (!key || /^\d+-\d+$/.test(key) || !valid(row.a) || mine === other ||
              (row.m && !mine) || /RECALL|REVOKE|SYSTEM|NOTIFY|NOTICE|ROBOT/i.test(row.ct) ||
              /撤回了一条消息|消息已撤回/.test(row.t) || isAutoReply(row.t)) { skipped++; return; }
          if (seen.has(key)) return;
          seen.add(key);
          const item = indicators(row, mine);
          const isText = (!row.ct || /^(?:TEXT|TEXT_MSG|TEXT_MESSAGE)$/i.test(row.ct)) && typeof row.t === 'string';
          if (isText && mine && name && row.t.includes(name)) mentions++;
          // TXT 入库时 tnorm 把换行压成空格。原档案和导出记录都按引用标记排除整条。
          if (onMine && mine && isText && !/(?:^|\n)\s*(?:>|引用|转发|[「“『"])|(?:^|\s)[-—_]{3,}(?:\s|$)|[\[【](?:引用|转发)|回复\s*[^：\n]{1,30}[:：]/.test(row.t) && !holdReason(row.t)) {
            onMine(row.at, row.t, fromImport);
          }
          if ((onSamples || onTimeline) && typeof row.t === 'string') {
            const t = row.t.trim();
            // 原文只留在主进程内存里。指令类单条既不送模型，也不参与称呼计数；凭据串在 bodyOf 里打码。
            if (t && !holdReason(t)) {
              // 带引用、转发的整条不参与称呼计数（引用正文分不干净）。
              if (isText && !/(?:^|\n)\s*(?:>|引用|转发)/.test(t)) item.raw = t;
              const body = Array.from(bodyOf(t, isText, row.ct)).slice(0, LINE_CHARS).join('');
              if (body) {
                item.body = body.length;
                item.line = clock(row.at) + ' ' + (mine ? '我' : '对方') + '｜' + body;
              }
            }
          }
          tally.take(row, mine);
          items.push(item);
    };
    let missing = false;
    if (!meta.importOnly) try {
      const input = fs.createReadStream(archive.file(owner, id), { encoding: 'utf8', signal });
      const reader = createInterface({ input, crlfDelay: Infinity });
      try {
        for await (const line of reader) {
          if (++lines % 512 === 0) { await yieldLoop(); signal?.throwIfAborted(); }
          let row;
          try { row = JSON.parse(line); } catch { skipped++; continue; }
          if (imports && Number.isSafeInteger(row?.at)) kept.push({ at: row.at, a: row.a, t: row.t });
          take(row);
        }
      } finally { reader.close(); input.destroy(); }
    } catch (e) {
      signal?.throwIfAborted();
      if (!['ENOENT', 'EBUSY', 'EACCES', 'EPERM', 'EIO'].includes(e.code)) throw e;
      missing = true;
    }
    let importReadFailed = false;
    if (keys.length) {
      let extra = [];
      // 档案行与导入行都把已核实的对方主/备用工号归到主会话号再去重，避免双工号重复计数或漏算
      try {
        const got = keys.map(k => ({ k, ...imports.readChecked(owner, k) }));
        // 索引登记过有数据、文件却不见了或有坏行：能读的照算，但照实标没补全
        if (got.some(g => g.broken || (g.missing && (imported.convs[g.k]?.rows || 0) > 0))) importReadFailed = true;
        const toConv = r => (r.m || !r.a || isMine(r.a) || !isPeer(r.a) ? r : { ...r, a: id });
        extra = XI.dedupe(kept.map(toConv), got.flatMap(g => g.rows).map(toConv));
      } catch { extra = []; importReadFailed = true; }
      const before = items.length;
      let fed = 0; for (const row of extra) { if (++fed % 512 === 0) { await yieldLoop(); signal?.throwIfAborted(); } take(row, true); }
      if (items.length > before) { importedConvs++; importedRows += items.length - before; for (let i = before; i < items.length; i++) if (items[i].at < importedFrom) importedFrom = items[i].at; }
    }
    if (missing && !items.length) { partial = true; continue; }
    // 档案没补完的会话，有客户端导出覆盖到报告年 1 月初的不再算「没补全」；任何一边读不全都照实算没补全。
    const reached = !importReadFailed && keys.some(k => XI.reached(imported, k, start));
    if (missing || importReadFailed || importBroken) partial = true;
    const short = !reached && (meta.importOnly || meta.backfill !== 'done' || !!meta.lastError || !!meta.resume || meta.count > lines);
    if (short) partial = true;
    if (!items.length) continue;
    items.sort((a, b) => a.at - b.at);
    if (only && onTimeline) onTimeline(items.filter(x => x.line).map(x => x.line));
    const p = summarize(items);
    first = Math.min(first, p.first); last = Math.max(last, p.last); eligible++; total += p.n;
    p.name = name;
    p.acct = id;
    p.mentions = mentions;
    // 能确认从年初到现在没缺一段，才说「隔了多少天又聊起来」「今年才认识」：档案本身从年初就开始存，
    // 或者有一份从年初开始的导出、并且和档案接得上（导出的最后一条不早于档案的第一条）
    const oldest = kept.reduce((t, r) => Math.min(t, r.at), Infinity), early = start + 2 * DAY;
    const upto = oldest !== Infinity ? oldest : Number.isFinite(index.createdAt) ? index.createdAt - 100 * DAY : now - 7 * DAY; // 档案里没有这位：导出至少要接到档案开始存的时候
    const joined = reached && (Object.values(imported.files || {}).some(f => keys.some(k => f.conv === XI.h16(k)) && XI.reached({ files: { f } }, keys.find(k => f.conv === XI.h16(k)), start) && f.to >= upto));
    const whole = !missing && !importReadFailed && !importBroken && (joined || (!short && (oldest < early || (Number.isFinite(index.createdAt) && index.createdAt - 100 * DAY < early))));
    p.whole = whole; if (whole) { wholeConvs++; wholeRows += p.n; } else { allWhole = false; restFrom = Math.min(restFrom, p.first); }
    p.tally = tally.done(items, p, { complete: whole });
    if (onSamples) p.items = items;
    top.push(p);
    top.sort((a, b) => b.n - a.n || b.d - a.d);
    if (top.length > 10) top.pop();
  }
  signal?.throwIfAborted();
  if (archive.owner() !== owner) throw Error('account');
  onProgress?.(entries.length, entries.length, total);
  if (!top.length) return { empty: true, year, skipped, partial, excluded };
  const work = profile(top);
  // 账号只交给 IPC 查部门（onAccounts），不进返回给页面的结果。
  // 徽章名和那句话先按本机统计定，互不重复；有 Agent 时再由它改写。
  const award = Report.badges(top.map(p => p.tally), start);
  const people = top.map(({ samples, items, first, last, acct, tally, ...p }, i) => ({ ...p, ...award[i], fun: Report.fun(tally), i }));
  onAccounts?.(top.map(p => p.acct));
  onSamples?.(top.map(p => ({ ...material(p.items), count: counter(p.items) })));
  const runs = Array.isArray(index.runs) ? index.runs : [];
  const lastRun = runs.at(-1);
  // 「同步停了」按档案里最新一条私聊的时间判断：最近一次同步失败、且 36 小时没有新消息才算（个别会话没取全不算停）。
  const newest = Object.values(index.convs).reduce((t, m) => (m?.group === false && Number.isFinite(m.newestAt) && m.newestAt > t ? m.newestAt : t), 0);
  // 统计范围一行要和这里的数字逐项对得上（结果页「统计范围」）。
  const scope = { from: day(first), to: day(last), convs: eligible, messages: total, whole: allWhole && !partial, backfill: [done, convs], excluded,
    imported: importedRows ? { convs: importedConvs, messages: importedRows, from: day(importedFrom) } : null,
    // 只给一部分人补了全年：有几位是全年的，其余最早从哪天算起，页面要写明，不能让人以为都从年初算
    part: importedRows && wholeConvs < eligible ? { full: wholeConvs, share: Math.round(wholeRows * 100 / total), from: day(restFrom) } : null,
    archiveFrom: Number.isFinite(index.createdAt) ? day(index.createdAt - 100 * DAY) : null,
    lastOk: newest ? day(newest) : null, failing: !!(lastRun && !lastRun.ok && newest && now - newest > 36 * 3600000) };
  return { year, people, work, ...(only ? {} : { report: report.finish(top.map(p => p.acct), {
    // 通讯录里认得的所有人（没聊过的、只在群里见过的、忽略名单里的）都不进关键词；忽略词同样
    names: [...Object.values(index.names || {}), ...Object.values(merged).filter(m => m?.group === false).map(m => m.name), ...(settings.ignoreConversations || []).map(c => c?.name), ...Object.keys(index.names || {}), ...Object.keys(merged)],
    hide: settings.ignoreKeywords || [] }) }), first: day(first), last: day(last), eligible, skipped, partial, scope };
}
module.exports = { analyze, exclusion, hasTitle, material, holdReason, maskSecrets, hasSecret, isInstruction, spread };
