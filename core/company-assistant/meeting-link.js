'use strict';
// 会前提醒「立即入会」（2026-12-09 用户定）：从日历日程、WeLink 会议记录里找 HiMeeting 入会链接，交给 WeLink 一键入会。
// 只认原样出现在记录里的链接（HiMeeting 邀请正文里的 joinwelink://…，或公司官方域名下的 https 入会页）；
// 会议号只用于显示，不拿它拼协议链接（协议的参数格式没有真机样本，拼错了点下去什么都不发生）。
// 打开前必须过 validateMeetingJoinUrl：页面给出的链接在主进程再校验一次，任何 file:// javascript: 外部 http(s) 或可疑自定义协议一律不交给系统。

const MAX_URL = 1024;
// 原文里允许出现的字符：字母数字和 URL 常用分隔符；引号、空格、尖括号、反斜杠、竖线、反引号、^ 等一律不行。
const SAFE_CHARS = /^[A-Za-z0-9._~:/?=&%#@+-]+$/;
// 解码后再查一遍：%22 %20 %0A 这类编码过的引号、空格、控制字符，以及 Electron/Chromium 参数注入常用的「--」。
const DANGER_DECODED = /[\s"'<>`\\|^\x00-\x1f\x7f]|--|\.\./;

function decodeAll(text) {
  let s = text;
  for (let i = 0; i < 3; i += 1) {
    let next;
    try { next = decodeURIComponent(s); } catch { return null; }
    if (next === s) return s;
    s = next;
  }
  return /%[0-9a-f]{2}/i.test(s) ? null : s; // 编码套了三层以上：不放行
}

function siteDomain(domain) {
  const d = String(domain || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  return /^(?=.{3,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(d) ? d : '';
}

// 返回 { ok, url, kind, reason }。domain 是公司域名（如 example.com），没有域名时 https 链接一律不放行。
function validateMeetingJoinUrl(url, domain = '') {
  const no = reason => ({ ok: false, reason });
  if (typeof url !== 'string') return no('入会链接不是文字');
  const raw = url.trim();
  if (!raw || raw.length > MAX_URL) return no('入会链接为空或过长');
  if (!SAFE_CHARS.test(raw)) return no('入会链接里有不允许的字符');
  const decoded = decodeAll(raw);
  if (decoded == null || DANGER_DECODED.test(decoded)) return no('入会链接里有不允许的参数');
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
  const scheme = m ? m[1].toLowerCase() : '';
  if (scheme === 'joinwelink') {
    // joinwelink://<主体>：主体非空，scheme 后必须紧跟 //。
    if (!/^joinwelink:\/\/[A-Za-z0-9]/i.test(raw)) return no('不是有效的 WeLink 入会链接');
    return { ok: true, url: 'joinwelink' + raw.slice(scheme.length), kind: 'joinwelink' };
  }
  if (scheme === 'https') {
    const site = siteDomain(domain);
    if (!site) return no('还不知道公司域名，不能确认这个 https 链接是公司官方入会地址');
    let u;
    try { u = new URL(raw); } catch { return no('不是有效的网址'); }
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return no('不是公司官方入会地址');
    const host = u.hostname.toLowerCase();
    if (host !== site && !host.endsWith('.' + site)) return no('不是公司官方会议域名');
    return { ok: true, url: u.href, kind: 'https' };
  }
  return no('只支持 WeLink 入会链接（joinwelink://）和公司官方会议网址');
}

const ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
const decodeEntities = s => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, e) => {
  if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : all; }
  return ENTITIES[e.toLowerCase()] ?? all;
});

// 把一条原始记录里的文字（location、body、description、onlineMeetingUrl…）收集起来：最多 4 层、20 万字，防止超大记录拖慢刷新。
function textOfRecord(record) {
  const parts = [];
  let budget = 200000;
  const walk = (v, depth) => {
    if (budget <= 0 || v == null) return;
    if (typeof v === 'string') { const s = v.slice(0, budget); budget -= s.length; parts.push(s); return; }
    if (depth >= 4 || typeof v !== 'object') return;
    for (const x of Array.isArray(v) ? v : Object.values(v)) walk(x, depth + 1);
  };
  walk(record, 0);
  return decodeEntities(parts.join('\n'));
}

const TRAIL = /[.,;:!?)\]}>，。；：！？）】」』]+$/u;
// 会议号：「会议号 / 会议ID / 会议 ID / Meeting ID」后面 9–12 位数字（可带空格或短横分组）。只显示，不用来拼链接。
const MEETING_NO = /(?:会议号|会议\s*ID|会议编号|Meeting\s*(?:ID|No\.?|Number))\s*[:：]?\s*(\d{3}(?:[ -]?\d{3}){2}(?:\d{1,3})?)/i;

// 从记录里找入会链接与会议号：返回 { joinUrl?, meetingNo? }（都可能缺）。
// joinwelink:// 只做格式校验；https 候选要等到知道公司域名时（提醒、打开）再校验，所以这里只收主机名带 welink / meeting 的。
function extractJoinInfo(record) {
  const text = typeof record === 'string' ? decodeEntities(record) : textOfRecord(record);
  if (!text) return {};
  const out = {};
  for (const hit of text.match(/joinwelink:\/\/[^\s"'<>\\`]+/gi) || []) {
    const v = validateMeetingJoinUrl(hit.replace(TRAIL, ''));
    if (v.ok) { out.joinUrl = v.url; break; }
  }
  // https 候选：这里还不知道公司域名，先收最多 3 条形式合格的（主机名带 welink / meeting，无账号密码、默认端口、无危险字符），
  // 由 joinFor 按公司域名挑第一条合法的——前面混进一条外部会议链接也不会挡住后面的公司链接。
  if (!out.joinUrl) {
    const list = [];
    for (const hit of text.match(/https:\/\/[^\s"'<>\\`]+/gi) || []) {
      const url = hit.replace(TRAIL, '');
      let u;
      try { u = new URL(url); } catch { continue; }
      if (!/welink|meeting/i.test(u.hostname) || u.username || u.password || (u.port && u.port !== '443') || url.length > MAX_URL || !SAFE_CHARS.test(url)) continue;
      const decoded = decodeAll(url);
      if (decoded == null || DANGER_DECODED.test(decoded) || list.includes(url)) continue;
      list.push(url);
      if (list.length >= 3) break;
    }
    if (list.length) out.joinUrls = list;
  }
  const no = MEETING_NO.exec(text);
  if (no) out.meetingNo = no[1].replace(/[ -]/g, '');
  return out;
}

// 给提醒卡、今天栏用：链接按公司域名校验过才给出 joinUrl；会议号照常显示。
function joinFor(meeting, domain = '') {
  if (!meeting || typeof meeting !== 'object') return {};
  const out = {};
  // joinwelink:// 优先，其次按公司域名挑第一条合法的 https 候选。
  for (const url of [meeting.joinUrl, ...(Array.isArray(meeting.joinUrls) ? meeting.joinUrls.slice(0, 3) : [])].filter(Boolean)) {
    const v = validateMeetingJoinUrl(url, domain);
    if (v.ok) { out.joinUrl = v.url; break; }
  }
  if (meeting.meetingNo && /^\d{9,12}$/.test(String(meeting.meetingNo))) out.meetingNo = String(meeting.meetingNo);
  return out;
}

// 公司域名口径与 open-meeting 一致：主进程注册 IPC 时设好取法（本机已知域名优先，含默认域名兜底），没设时退回设置里的邮箱域名。
let domainResolver = null;
function configureDomain(fn) { domainResolver = typeof fn === 'function' ? fn : null; }
function companyDomain(settings = {}) {
  try { const d = domainResolver ? siteDomain(domainResolver()) : ''; if (d) return d; } catch { /* 退回邮箱 */ }
  try { return require('../company-domain').companyDomainOf(settings?.email || '') || ''; } catch { return ''; }
}

const showMeetingNo = no => String(no || '').replace(/^(\d{3})(\d{3})(\d+)$/, '$1 $2 $3');

module.exports = { validateMeetingJoinUrl, extractJoinInfo, joinFor, showMeetingNo, siteDomain, configureDomain, companyDomain };
