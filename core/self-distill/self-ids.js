'use strict';
// 蒸馏自己 · 认本人（Issue #171 / #135 回归，2026-12-05；第 2 轮按审查收紧）。
// 底线：宁可认不出，也绝不把同事的话当成本人；已经认得出本人的用户，结果与改动前逐条一致（由服务层分两档保证：旧口径有命中就只用旧口径）。
// 只在旧口径 0 条时才用这里的扩展口径，全部只读本机已有数据、不新增 WeLink 请求、不让用户手填：
//   1) 当前登录账号 owner 的更多写法：大小写、前后空白、邮箱 / 域名后缀、域前缀、工号补零。前缀规则不放宽（沿用 welink-account.same）。
//   2) 本机记下的同一个人的「另一个账号」（命令行登录里与 owner 成对记下的 W3 账号、本人那份通讯录缓存里工号等于本人工号的账号）：
//      只按「去掉后缀 / 域前缀、大小写后完全相等」比，不做前缀放宽、不补零，也不拿它再去追第三种写法（不传递）。
//      和 owner 同号不同前缀、或更短前缀的工号写法一律不收：它们要么已被 owner 直接认出，要么就是别人（y00200002 / zwx… 不能借道认成本人）。
// 私聊自学（第 1 轮）已整段去掉：分不清本人与在多个私聊里发卡片 / 系统消息的机器人，风险收不住；认不出时走脱敏诊断行。
// 仍认不出时给一行脱敏统计：发送人账号的「形状」（如 L1+D8 = 1 个字母 + 8 位数字）各多少条，不写原值。
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const WA = require('../company-assistant/welink-account');

const EMP = /^([a-z]{0,3})(\d{5,10})$/;
const ACCOUNT = /^[A-Za-z]{0,3}\d{5,10}$|^[A-Za-z][\w.-]{1,39}$/;
const clean = v => String(v ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().toLowerCase();
// 空、'null' / 'undefined' / 'none'、超长、不像账号的都不算。
const valid = v => { const s = clean(v); return !!s && s.length <= 128 && !/^(?:null|none|undefined|nan)$/.test(s); };
const validAccount = v => valid(v) && ACCOUNT.test(String(v).trim()) && !/^(?:null|none|undefined)$/i.test(String(v).trim());
// 拆成 { pfx: 域\ 前缀, base: 账号本体, sfx: @ 后缀 }。审查（Claude）：两边都去域名会把 zhangsan01@partner.example 与
// zhangsan01@corp.example 判成一人——只有一边没写域、或两边域相同时，才按本体比。
function parts(v) {
  if (!valid(v)) return null;
  const s = clean(v);
  const bs = s.lastIndexOf('\\'), pfx = bs >= 0 ? s.slice(0, bs) : '', rest = bs >= 0 ? s.slice(bs + 1) : s;
  const at = rest.indexOf('@'), base = at > 0 ? rest.slice(0, at) : rest, sfx = at > 0 ? rest.slice(at + 1) : '';
  return valid(base) ? { pfx, base, sfx } : null;
}
const domainOk = (x, y) => (!x.pfx || !y.pfx || x.pfx === y.pfx) && (!x.sfx || !y.sfx || x.sfx === y.sfx)
  && !((x.pfx && !x.sfx && !y.pfx && y.sfx) || (y.pfx && !y.sfx && !x.pfx && x.sfx)); // 复审 P2：一边只有域前缀、另一边只有 @后缀，不互认
// 兼容旧调用：一个账号的几种写法（原样、去域前缀、去后缀）。
function forms(v) { const p = parts(v); return p ? [...new Set([clean(v), p.base])] : []; }
// 补零：数字部分去掉前导零后相同（且不是全零）、位数不同，按长的那个补齐后交给 same()（前缀规则不放宽）。
function padSame(a, b) {
  const ma = EMP.exec(a), mb = EMP.exec(b);
  if (!ma || !mb || ma[1] !== mb[1] || ma[2].length === mb[2].length) return false; // 复审 P2：补零只在同前缀之间做，不既去前缀又补零
  const da = ma[2].replace(/^0+/, ''), db = mb[2].replace(/^0+/, '');
  if (!da || da !== db) return false;
  const len = Math.max(ma[2].length, mb[2].length);
  return WA.same(ma[1] + ma[2].padStart(len, '0'), mb[1] + mb[2].padStart(len, '0'));
}
// 与当前登录账号比：本体按 same()（含同号带 / 不带一个字母前缀）或补零比，域按 domainOk（一边没写域可放行）。只用于 owner 本身。
// owner 本身是纯数字时不做前缀放宽（00200002 不追 x00200002 / y00200002，分不清是谁），只认纯数字的同号（含补零）。
function sameAccount(a, owner) {
  const x = parts(a), y = parts(owner);
  if (!x || !y || !domainOk(x, y)) return false;
  if (/^\d+$/.test(y.base) && !/^\d+$/.test(x.base)) return false;
  return WA.same(x.base, y.base) || padSame(x.base, y.base);
}
// 与「另一个账号」比（复审 P1）：本体完全相等、两边的域也完全相同（都没写也算），不做「一边没写域」的放宽。
function sameStrict(a, b) {
  const x = parts(a), y = parts(b);
  return !!x && !!y && x.pfx === y.pfx && x.sfx === y.sfx && x.base === y.base;
}
// 工号是否就是 owner 本人的：本体完全相同，或工号形态下同前缀、同号（补零后相等，不全零）。
function ownWork(work, owner) {
  const w = clean(work), o = parts(owner)?.base || '';
  if (!w || !o) return false;
  if (w === o) return true;
  const mw = EMP.exec(w), mo = EMP.exec(o);
  return !!mw && !!mo && mw[1] === mo[1] && !!mw[2].replace(/^0+/, '') && mw[2].replace(/^0+/, '') === mo[2].replace(/^0+/, '');
}
// ids = { owner, extra: [] }
const isSelf = (account, ids) => valid(account) && (sameAccount(account, ids.owner) || (ids.extra || []).some(x => sameStrict(account, x)));
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
// 工号形状且与 owner 同号（或补零同号）的写法：不并入 extra（防传递）。
const sameNumber = (a, b) => {
  const ma = EMP.exec(clean(a)), mb = EMP.exec(clean(b));
  return !!ma && !!mb && !!ma[2].replace(/^0+/, '') && ma[2].replace(/^0+/, '') === mb[2].replace(/^0+/, '');
};

// 本机已有的、同一个人的其他账号（不含 owner 本身的写法变体）。返回 { owner, extra }，只在内存里用。
//   assistantDir：助理目录（names-<sha256(owner)>.json）；home：用户目录（.welink-cli/credentials.json）。
function localSelfIds({ owner, assistantDir = '', home = process.env.USERPROFILE || process.env.HOME || '' } = {}) {
  const me = String(owner || '').trim();
  if (!validAccount(me)) return { owner: valid(me) ? me : '', extra: [] };
  const extra = [];
  const add = v => {
    if (!validAccount(v)) return;
    const s = String(v).trim();
    if (sameAccount(s, me) || sameNumber(s, me)) return; // owner 自己的写法、或同号不同前缀（可能是别人）都不收
    if (!extra.some(x => sameStrict(x, s))) extra.push(s);
  };
  // WeLink 命令行登录记下的两个账号字段（uid、w3Account）：其中一个就是当前账号时，另一个是同一个人的另一种账号。只读这两个字段。
  const cred = home && !require('../company-assistant/welink-home').offLimits(home) ? readJson(path.join(home, '.welink-cli', 'credentials.json')) : null;
  if (cred && typeof cred === 'object') {
    const pair = [cred.uid, cred.w3Account].filter(validAccount);
    if (pair.length === 2 && pair.some(v => sameStrict(v, me))) pair.forEach(add); // 复审：配对只认与当前账号写法完全一致的
  }
  // 本人那份通讯录姓名缓存（按当前账号哈希命名，不扫别人的）：本人条目的工号作基准，工号与之完全相同的其他账号才算本人。
  if (assistantDir) {
    const file = path.join(assistantDir, 'names-' + createHash('sha256').update(me).digest('hex') + '.json');
    const entries = readJson(file)?.entries;
    if (entries && typeof entries === 'object') {
      // 复审 P0：本人条目按写法完全一致挑（不用带前缀放宽的 sameAccount，免得 '00200002' 这类纯数字条目被当成本人），
      // 且它的工号必须就是 owner 本人的（本体相同或同前缀同号），否则整份缓存不用。
      const mine = Object.entries(entries).filter(([acc]) => sameStrict(acc, me)).map(([, e]) => e && typeof e.workId === 'string' ? clean(e.workId) : '').filter(valid);
      const work = [...new Set(mine)];
      // 纯数字工号在不同前缀的人之间会重号（x00200002 与 y00200002 都可能记成 00200002），拿它找人会串，只认带字母的工号。
      if (work.length === 1 && !/^\d+$/.test(work[0]) && ownWork(work[0], me)) {
        for (const [acc, e] of Object.entries(entries)) if (e && typeof e.workId === 'string' && clean(e.workId) === work[0]) add(acc);
      }
    }
  }
  return { owner: me, extra };
}

// 账号的「形状」：字母段记 L<个数>、数字段记 D<个数>，@ . _ - \ 原样，其他字符记 ?；空值记 empty。不含原值、不含中文（英文界面同样可读）。
function shapeOf(v) {
  const s = String(v ?? '').trim();
  if (!s || /^(?:null|none|undefined)$/i.test(s)) return 'empty';
  if (s.length > 64) return 'long';
  return s.replace(/[A-Za-z]+|\d+|[^A-Za-z\d@._\\-]+/g, m => /^[A-Za-z]/.test(m) ? `L${m.length}` : /^\d/.test(m) ? `D${m.length}` : '?')
    .replace(/(\d)(?=[LD]\d)/g, '$1+');
}
// 轻量统计：逐条累加，不保留原值。
function shapeCounter() {
  const count = new Map(), privs = new Set();
  return {
    add(r) { const k = shapeOf(r.a); count.set(k, (count.get(k) || 0) + 1); if (!r.g && r.c) privs.add(String(r.c)); },
    line(ids) {
      const top = [...count.entries()].sort((x, y) => y[1] - x[1]);
      const head = top.slice(0, 5).map(([k, n]) => `${k}×${n}`), rest = top.slice(5).reduce((n, [, c]) => n + c, 0);
      const all = [ids.owner, ...(ids.extra || [])].filter(Boolean);
      const mine = [...new Set(all.map(shapeOf))].join(', ') || 'empty';
      return `发送人账号形状 ${head.join(', ')}${rest ? `, +${top.length - 5}×${rest}` : ''}；本人账号形状 ${mine}；私聊 ${privs.size} 个`;
    },
  };
}
function shapeLine(rows, ids) { const s = shapeCounter(); for (const r of rows) s.add(r); return s.line(ids); }

// 私聊非对方发言统计（Issue #529，2026-12-08；r3 按审查只做诊断）：私聊会话号就是对方账号（data.conversations：target_account），
// 私聊里「不是对方、发了文字」的账号做脱敏统计，写进 0 条时的诊断行（只给形状、是否与本人同号），不含原值。
// 只做诊断，不参与认本人：转发原文的作者、同号不同前缀的同事、共享电脑换号后的前一个人都可能出现在这里，拿它认本人会违反「宁可认不出」。
// E3（#529 复发，2026-12-10）：仍不自动认；candidates() 把覆盖私聊最多的几个账号（工号形状、≥2 个私聊）连同 2 句本机样本交给界面，
// 由本人点「是我」确认后才写进本人额外账号。样本只在内存、只给本机界面，不写审计和日志。
// 卡片、文件、图片等非文字消息不计；与任一私聊对方是同一账号（含写法互认）的不计。
const NON_TEXT = /^\[(?:卡片|文件|图片|语音|非文字消息)\]/;
function privateSenders({ cap = 2000 } = {}) {
  const by = new Map(), peers = [];
  const peerKeys = new Set();
  return {
    add({ c, g, a, t, ct }) {
      if (g || !c) return;
      const peer = String(c);
      if (!peerKeys.has(clean(peer))) { peerKeys.add(clean(peer)); peers.push(peer); }
      const text = String(t ?? '').trim();
      if (!valid(a) || !text || NON_TEXT.test(text) || (ct && !/TEXT/i.test(String(ct)))) return;
      const k = clean(a);
      let e = by.get(k);
      if (!e) { if (by.size >= cap) return; e = { raw: String(a).trim(), convs: new Set(), samples: [] }; by.set(k, e); }
      e.convs.add(peer);
      if (e.samples.length < 2 && text.length >= 2 && !e.samples.includes(text.slice(0, 40))) e.samples.push(text.slice(0, 40));
    },
    total: () => peers.length,
    // 候选：不是任何私聊的对方、工号形状（一个字母可有可无 + 8 位数字，能写进「本人额外账号」）、见于 ≥2 个私聊，按覆盖私聊数排，最多 3 个。
    candidates(ids) {
      const isPeer = a => peers.some(p => WA.same(a, p) || sameAccount(a, p));
      const mine = a => !!ids && isSelf(a, ids);
      return [...by.values()].filter(e => /^[A-Za-z]?\d{8}$/.test(e.raw) && e.convs.size >= 2 && !isPeer(e.raw) && !mine(e.raw))
        .sort((x, y) => y.convs.size - x.convs.size).slice(0, 3)
        .map(e => ({ account: e.raw, convs: e.convs.size, samples: e.samples.slice() }));
    },
    line(ids) {
      const isPeer = a => peers.some(p => WA.same(a, p) || sameAccount(a, p));
      const list = [...by.values()].filter(e => !isPeer(e.raw)).sort((x, y) => y.convs.size - x.convs.size);
      const top = list[0];
      if (!top) return '私聊里没有非对方的文字发言';
      const num = v => { const m = EMP.exec(parts(v)?.base || ''); return m ? m[2].replace(/^0+/, '') : ''; };
      const n = num(top.raw), sameNum = !!n && [ids?.owner, ...(ids?.extra || [])].some(x => num(x) === n);
      return `私聊非对方发言账号 ${list.length} 个，最多见于 ${top.convs.size} 个私聊（形状 ${shapeOf(top.raw)}${sameNum ? '，数字部分与本人账号相同' : ''}）`;
    },
  };
}

module.exports = { forms, valid, sameAccount, sameStrict, isSelf, localSelfIds, shapeOf, shapeCounter, shapeLine, privateSenders };
