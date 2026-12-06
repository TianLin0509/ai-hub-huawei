'use strict';
// 从中文原话里换算提醒时间（北京时间）：模型没把时间填进提醒参数时，Hub 自己按原话补上。
// 认得：今天/明天/明早/后天/大后天/周X/下周X + 上午/下午/晚上 + 九点/9点/十点半/三点一刻/9:30/四十五分；
// 以及「半小时后」「10 分钟后」「两个小时后」。只有日子没有钟点（「明天提醒我」）等说不清的，返回 null，不猜。
const ZONE_MS = 8 * 3600000;
const DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function cnNum(s) {
  s = String(s || '');
  if (/^\d+$/.test(s)) return Number(s);
  if (!s || /[^零〇一二两三四五六七八九十]/.test(s)) return NaN;
  if (!s.includes('十')) return s.length === 1 ? DIGIT[s] : NaN;
  const [a, b] = s.split('十');
  return (a ? DIGIT[a] : 1) * 10 + (b ? DIGIT[b] : 0);
}
const NUM = '[0-9]+|[零〇一二两三四五六七八九十]+';
const pad = n => String(n).padStart(2, '0');
// 北京时间的「墙上时间」→ ISO（带 +08:00）。
function iso(wall) {
  const d = new Date(wall);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:00+08:00`;
}

// 原则：这是 Hub 自己兜底换算，宁可不换算（返回 null，交回模型或请用户填），也不能算错。
function parseTimeCN(text, now) {
  const s = String(text || '').replace(/\s+/g, '');
  if (!s || !Number.isFinite(now)) return null;
  // 拿不准的写法一律不换算：小数（1.5小时后、9.30）、数字日期（2026-12-10、12/10）、说了日期或月份（12月8日、8号、月底、下个月）。
  if (/\d[.．]\d|\d{4}[-/年]|\d{1,2}[/-]\d{1,2}/.test(s)) return null;
  if (/[0-9零〇一二两三四五六七八九十]\s*[月号]|[0-9一二三四五六七八九十]日|月底|月初|年底|下个?月/.test(s)) return null;
  // 相对时长：半小时后、10分钟后、两个小时后、一个半小时后。复合时长（两小时30分钟后）不换算。
  if (new RegExp(`(?:${NUM})?个?半?(?:小时|钟头)(?:${NUM})?(?:分钟?|分)(?:之|以)?后`).test(s)) return null;
  let m = s.match(new RegExp(`(${NUM})?个?(半)?(小时|钟头|分钟)(?:之|以)?后`));
  if (/(?:^|[^0-9零〇一二两三四五六七八九十个])半小时(?:之|以)?后/.test(s)) return iso(now + ZONE_MS + 30 * 60000);
  if (m && (m[1] || m[2])) {
    const n = (m[1] ? cnNum(m[1]) : 0) + (m[2] ? 0.5 : 0);
    if (!Number.isFinite(n) || n <= 0) return null;
    return iso(now + ZONE_MS + n * (m[3] === '分钟' ? 60000 : 3600000));
  }
  // 钟点：9点、九点半、十点一刻、九点零五分、9:30（冒号后必须两位数字）、下午3点45分。一句话里有两个以上钟点不换算。
  const MIN = '[0-9]{1,2}|[一二两三四五六七八九十]+';
  const clock = new RegExp(`(${NUM})(?:点|时)(?:(半)|(一刻)|(三刻)|零?(${MIN})分?)?|([0-9]{1,2})[:：]([0-9]{2})(?![0-9])`, 'g');
  const all = [...s.matchAll(clock)];
  if (all.length !== 1) return null;
  m = all[0];
  const colon = m[6] != null;
  let hour = colon ? Number(m[6]) : cnNum(m[1]);
  const minute = colon ? Number(m[7]) : m[2] ? 30 : m[3] ? 15 : m[4] ? 45 : m[5] ? cnNum(m[5]) : 0;
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || hour > 24 || minute > 59) return null;
  if (hour === 24 && minute > 0) return null; // 24 点只认整点
  // 时段词只认紧挨在钟点前面的（「明早9点提醒我晚上的会」是早上 9 点，不是晚上）。
  const period = (s.slice(0, m.index).match(/(早上|早晨|上午|中午|下午|傍晚|晚上|夜里|凌晨|半夜|今早|明早|今晚|明晚|早|晚)$/) || [])[1] || '';
  // 「一点」「两点」常常不是钟点（多喝一点水、早一点提醒我）：前面没有时段词（单字「早」「晚」也不算）就不换算。
  if (!colon && ['一', '两'].includes(m[1]) && s[m.index + m[1].length] === '点' && (!period || period === '早' || period === '晚')) return null;
  const evening = ['傍晚', '晚上', '夜里', '今晚', '明晚', '晚'].includes(period);
  if (period === '凌晨' || period === '半夜') {
    if (hour === 12 || hour > 6) return null; // 凌晨 12 点、半夜 9 点之类说不清
  } else if (period === '夜里' && hour >= 1 && hour <= 5) {
    // 夜里 1–5 点就是凌晨，不加 12
  } else if ((evening || period === '下午') && hour >= 1 && hour <= 11) hour += 12;
  else if (evening && (hour === 12 || hour === 0)) hour = 24; // 晚上 12 点、今晚 0 点 = 次日 00:00；「下午 12 点」仍是中午
  else if (period === '中午' && hour >= 1 && hour <= 2) hour += 12;
  const wallNow = now + ZONE_MS, today = Math.floor(wallNow / 86400000) * 86400000;
  let day = null;
  if (/大后天/.test(s)) day = 3;
  else if (/后天/.test(s)) day = 2;
  else if (/明[天早晚儿日]/.test(s)) day = 1;
  else if (/今[天早晚儿日]/.test(s)) day = 0;
  const wk = s.match(/(下下?|这|本)?(?:周|星期|礼拜)([一二三四五六日天])/);
  if (day == null && wk) {
    const want = '一二三四五六'.indexOf(wk[2]) + 1 || 7; // 周一=1 … 周日=7
    const cur = ((new Date(today).getUTCDay() + 6) % 7) + 1;
    let diff = want - cur;
    const passed = diff < 0 || (diff === 0 && today + hour * 3600000 + minute * 60000 <= wallNow);
    // 「这周一」「本周一」已经过去：说错了或指别的，不猜。
    if ((wk[1] === '这' || wk[1] === '本') && passed) return null;
    if (wk[1] === '下') diff += 7; else if (wk[1] === '下下') diff += 14; else if (passed) diff += 7;
    day = diff;
  }
  const at = today + (day ?? 0) * 86400000 + hour * 3600000 + minute * 60000;
  // 已经过去的时刻不猜（没说哪天时可能是明天，也可能是说错了）。
  if (at <= wallNow) return null;
  return iso(at);
}

module.exports = { parseTimeCN, cnNum };
