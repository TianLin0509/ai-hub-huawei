'use strict';
// 社区心跳的字段白名单与清洗（2026-11-24）：发送端构建和收件机接收共用这一份，任何不在白名单里的字段一律丢弃。
// 心跳只有这些：版本、桌宠种类、等级、成就数、本周经验、本周 Token（按千取整）、工作日连胜、近 7 天活跃天数、
// 过去一小时是否亲自用过（0/1）、自选或自动生成的昵称。不含姓名、工号、机器名、路径、对话与分功能用量（部门与按小时的使用时段见下方 2026-12-10 一段）。
// 新人一道题（2026-12-09 用户批准）另加四个：选了哪一项、安装日（只到天）、第一个成功动作在安装后多久（分档）、
// 干活 / 办公 / 尝鲜三大类用没用过（按位，不计次数）。都是固定词或小整数，不带任何内容。
// 全站动态（2026-12-10 用户批准）另加四个：hrs 今天哪几个整点小时用过（24 位按位）、yh 前一天的同一份（补关机前那段）、
// trn 今天 HUB-H 会话里 AI 答完轮数的分档（0–4）、hd 前两项所属的日期（北京时间，收件机按它记账，防跨零点串天）、dpt 域账号里的部门原文（≤80 字，只进全站汇总，不进榜单、不和昵称一起出现；可在隐私里关）。
const MAX_LEVEL = 60;
const NICK_MAX = 12;
const EDITIONS = ['public', 'member'];
// 所在网络区域（2026-11-29）：只是黄区 / 绿区 / 蓝区三个固定词之一，识别不出就不带（汇总时算「其他」）。
const ZONES = Object.freeze(['yellow', 'green', 'blue']);
// 实时工作状态（2026-12-08 活人广场；2026-12-09 v2 扩充生活续命态）：固定场景枚举，不含任何会议标题、项目名或对话内容；用户可在广场一键隐藏或手动切换。
const LIVE_STATUSES = Object.freeze([
  'working', 'coding', 'meeting', 'ppt', 'writing', 'research', 'discuss', 'focus',
  'coffee', 'lunch', 'stretch', 'recharge', 'offwork', 'idle', 'sleep',
]);
// 轻问候手势（2026-12-08）：只收固定枚举，结构上绝不携带自由文本。
const GREET_KINDS = Object.freeze(['wave', 'coffee', 'night']);
// 新人一道题的四个字段（core/onboarding.js pulseFields）：in 选项、iday 安装日、fs 第一个成功动作分档、fam 三大类按位。
const INTENTS = Object.freeze(['agent', 'office', 'full']);
const FIRST_SUCCESS = Object.freeze(['d0', 'w1', 'late', 'no']);
const DAY_RE = /^20\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
// 格式对、而且是日历上真有的一天（2026-02-31 这种不收）。
const realDay = value => { if (!DAY_RE.test(value)) return false; const [y, m, d] = value.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1, d)); return t.getUTCMonth() === m - 1 && t.getUTCDate() === d; };
const PEER_TOKEN_RE = /^[0-9a-f]{16}$/;
const MAX_PENDING_GREETS = 5;
const LIMITS = Object.freeze({ lv: [1, MAX_LEVEL], ach: [0, 500], wxp: [0, 1e6], wtok: [0, 1e10], streak: [0, 3660], days7: [0, 7], act: [0, 1] });
const ID_RE = /^[0-9a-f]{32}$/;
const PET_RE = /^[a-z][a-z0-9-]{0,23}$/;
const VER_RE = /^\d{1,4}(\.\d{1,5}){0,3}([-+][0-9A-Za-z.-]{1,16})?$/;
const MAX_BODY_BYTES = 2048;
// 全站动态的四个字段（2026-12-10）。
const HRS_MAX = 0xffffff;
const TRN_MAX = 4;
const ARP_MAX = 999;
const DPT_MAX = 80;
const isIntIn = (v, lo, hi) => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
const MAX_SMALL_BODY_BYTES = 512;
// 「后台」自检的失败原因计数（2026-11-26 经确认开启上报）：{ d: 当天日期, c: { '入口:原因': 次数 } }。
// 只有入口名和原因类别这两个固定词，加次数；不带会话编号、报错原文、用户信息。最多 24 项、每项 ≤1000。
const DG_KEY_RE = /^[a-z][a-z-]{0,15}:[a-z][a-z-]{0,19}$/;
const DG_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DG_MAX_KEYS = 24;
const NK_RE = /^[a-z0-9]{12}$/;
const NK_MAX = 5;

// 只认字符串和数字：对象、数组一律当空值。对象可以自带坏掉的 toString（JSON 里写 {"toString":null}），
// 直接 String()/Number() 会抛错（审查 P1，2026-11-24）。
const str = v => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');

function clampInt(value, [lo, hi]) {
  const n = Math.floor(typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN);
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
}

// 控制字符、零宽字符与文字方向控制符（按码位拼出，源码里不放这些不可见字符）。
const STRIP_RE = new RegExp('[' + [[0x00, 0x1f], [0x7f, 0x9f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x2069], [0xfeff, 0xfeff]]
  .map(([a, b]) => String.fromCharCode(a) + '-' + String.fromCharCode(b)).join('') + ']', 'g');

// 去掉控制字符、零宽与方向控制字符，压掉多余空白，最多 12 个字（按字符算，不按字节）。
function cleanNick(value) {
  const text = str(value)
    .replace(STRIP_RE, '')
    .replace(/\s+/g, ' ').trim();
  return [...text].slice(0, NICK_MAX).join('').trim();
}

// 部门原文：去控制字符、压空白，最多 80 个字（按字符算）。
function cleanDept(value) {
  const text = str(value).replace(STRIP_RE, '').replace(/\s+/g, ' ').trim();
  return [...text].slice(0, DPT_MAX).join('').trim();
}
// 前一天的作息位：{ d: 真实日期, h: 1..2^24-1 }，不合格整条丢掉。
function cleanYh(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const d = str(value.d);
  return realDay(d) && isIntIn(value.h, 1, HRS_MAX) ? { d, h: value.h } : null;
}

function cleanDiag(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const d = str(value.d);
  if (!DG_DAY_RE.test(d) || !value.c || typeof value.c !== 'object' || Array.isArray(value.c)) return null;
  const c = {};
  let n = 0;
  for (const [k, v] of Object.entries(value.c)) {
    if (n >= DG_MAX_KEYS) break;
    if (!DG_KEY_RE.test(k)) continue;
    const x = clampInt(v, [0, 1000]);
    if (x > 0) { c[k] = x; n += 1; }
  }
  return n ? { d, c } : null;
}

function cleanGreets(value) {
  if (!Array.isArray(value) || !value.length) return null;
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (out.length >= MAX_PENDING_GREETS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const to = str(item.to).toLowerCase();
    const k = str(item.k);
    if (!PEER_TOKEN_RE.test(to) || !GREET_KINDS.includes(k)) continue;
    if (seen.has(to)) continue;
    seen.add(to);
    out.push({ to, k });
  }
  return out.length ? out : null;
}

// 接收端用：不合格返回 null（编号不对就整条丢弃），其余字段钳制到合理范围。
function sanitizePulse(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const iid = str(body.iid).toLowerCase();
  if (!ID_RE.test(iid)) return null;
  const out = {
    v: 1, iid,
    ed: EDITIONS.includes(body.ed) ? body.ed : 'member',
    ver: VER_RE.test(str(body.ver)) ? str(body.ver) : '',
    nick: cleanNick(body.nick),
    pet: PET_RE.test(str(body.pet)) ? str(body.pet) : '',
  };
  if (ZONES.includes(str(body.zone))) out.zone = str(body.zone);
  const st = str(body.st);
  if (LIVE_STATUSES.includes(st)) out.st = st;
  for (const [k, range] of Object.entries(LIMITS)) out[k] = clampInt(body[k], range);
  out.wtok = Math.round(out.wtok / 1000) * 1000;
  const dg = cleanDiag(body.dg);
  if (dg) out.dg = dg;
  const gr = cleanGreets(body.gr);
  if (gr) out.gr = gr;
  if (INTENTS.includes(str(body.in))) out.in = str(body.in);
  if (realDay(str(body.iday))) out.iday = str(body.iday);
  if (FIRST_SUCCESS.includes(str(body.fs))) out.fs = str(body.fs);
  // 只收真正的整数 0–7：空串、布尔、数字字符串一律丢掉（Number('') 是 0、Number(true) 是 1，审查 P2-6）。
  if (typeof body.fam === 'number' && Number.isInteger(body.fam) && body.fam >= 0 && body.fam <= 7) out.fam = body.fam;
  // 全站动态：同样只收真正的整数；hrs 为 0（今天还没用）不带。
  if (isIntIn(body.hrs, 1, HRS_MAX)) out.hrs = body.hrs;
  const yh = cleanYh(body.yh);
  if (yh) out.yh = yh;
  if (isIntIn(body.trn, 0, TRN_MAX)) out.trn = body.trn;
  // 「等你回复」提醒准不准（2026-12-12 少打扰）：近 7 天有结果的提醒几条（arp）、其中本人随后回了或标了处理的几条（arr）。
  // 只有这两个整数，不带会话、对方和内容；两个都对得上才收（arr 不能比 arp 大）。
  if (isIntIn(body.arp, 1, ARP_MAX) && isIntIn(body.arr, 0, body.arp)) { out.arp = body.arp; out.arr = body.arr; }
  if (realDay(str(body.hd))) out.hd = str(body.hd);
  const dpt = cleanDept(body.dpt);
  if (dpt) out.dpt = dpt;
  // 大厅公告的已读编号（2026-11-28）：只有编号，最多 5 个，给收件机数「已读多少台」。
  const nk = Array.isArray(body.nk) ? [...new Set(body.nk.filter(x => typeof x === 'string' && NK_RE.test(x)))].slice(0, NK_MAX) : [];
  if (nk.length) out.nk = nk;
  return out;
}

function sanitizeStatusUpdate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const iid = str(body.iid).toLowerCase();
  const st = str(body.st);
  if (!ID_RE.test(iid)) return null;
  // 空串表示用户关闭「展示实时状态」（清空收件机上已存状态）
  if (st !== '' && !LIVE_STATUSES.includes(st)) return null;
  return { v: 1, iid, st };
}

function sanitizeGreetRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const fromIid = str(body.fromIid).toLowerCase();
  const toToken = str(body.toToken).toLowerCase();
  const kind = str(body.kind);
  if (!ID_RE.test(fromIid) || !PEER_TOKEN_RE.test(toToken) || !GREET_KINDS.includes(kind)) return null;
  return { v: 1, fromIid, toToken, kind };
}

module.exports = {
  MAX_LEVEL, NICK_MAX, LIMITS, EDITIONS, ZONES, LIVE_STATUSES, GREET_KINDS, INTENTS, FIRST_SUCCESS,
  MAX_BODY_BYTES, MAX_SMALL_BODY_BYTES, MAX_PENDING_GREETS, ID_RE, PET_RE, VER_RE, PEER_TOKEN_RE, DG_MAX_KEYS,
  HRS_MAX, TRN_MAX, DPT_MAX, cleanDept, cleanYh,
  cleanNick, cleanDiag, cleanGreets, sanitizePulse, sanitizeStatusUpdate, sanitizeGreetRequest, clampInt,
};
