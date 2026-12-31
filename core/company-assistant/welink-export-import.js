'use strict';
// WeLink 客户端导出的聊天记录（TXT）补进本机长期档案（2026-12-23）。
// 为什么要有：welink-cli 只能取到服务器保留期以内的记录，年度徽章要从 1 月 1 日算起；客户端「聊天记录 → 高级搜索 → 导出 → TXT」能导出更早的本人记录。
// 依据：2026-12-23 公司真机本人导出的结构核对：
//   消息头＝「显示名(账号)<TAB>YYYY-MM-DD HH:MM:SS」，正文从下一行起到下一条消息头为止，文件没有标题行，按时间升序；
//   同一人同一秒会发多条，只按秒或「秒+账号」去重都会丢消息，所以每条带上「这一秒这个人的第几条」；
//   档案里有、导出里没有的（系统消息、个别文字图片）必须保留。
// 原档案（msgs/*.jsonl 与 index.json）一律不改：导入的行另存 imports/ 下，读取时合并、按「同秒同发送方」去掉档案里已有的。
// 撤销＝删掉 imports/ 目录。只在本机处理，不上传、不调模型。
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { scrub } = require('./archive');

const h16 = s => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
const TEXT_MAX = 4000;
const MAX_BYTES = 200 * 1024 * 1024; // 单个导出文件上限：防误选超大文件把内存吃满
const ZONE = 8 * 3600000; // 导出里的时间是北京时间

// 时间串（宽松认日期分隔符）：真机只见过一种写法，但回传时没记分隔符，几种都认。
const STAMP = /((?:19|20)\d{2})\s*[-./年]\s*(\d{1,2})\s*[-./月]\s*(\d{1,2})日?[ \tT\u3000]+([01]?\d|2[0-3])[:：]([0-5]\d)[:：]([0-5]\d)\s*$/;
// 一行只有满足全部条件才是消息头：发送者以「)」结尾、紧跟 TAB、时间带秒且行尾没有别的字。
// 正文里也会出现像时间的行（只到分钟、前面有空格等），这些都算正文。
function header(line) {
  const m = STAMP.exec(line);
  if (!m) return null;
  const prefix = line.slice(0, m.index);
  if (!/[)）]\t$/.test(prefix)) return null;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const at = Date.UTC(y, mo - 1, d, h, mi, s) - ZONE;
  // 2 月 30 日之类会被 Date.UTC 滚到下个月：回读核对，对不上就不是消息头
  const back = new Date(at + ZONE);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  const who = prefix.replace(/\t$/, '').trim();
  const acc = /[(（]([^()（）]*)[)）]$/u.exec(who);
  return { at, name: (acc ? who.slice(0, acc.index) : who).trim(), account: acc ? acc[1].trim() : '' };
}

function decode(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^\uFEFF/, ''); }
  catch { return new TextDecoder('gb18030').decode(buf); }
}

// 正文首行是这些占位写法时记成对应类型（导出里非文字消息的写法未逐一核对，认不出的按文字记，不影响条数统计）。
const KIND = [[/^\[(?:图片|image)\]/i, 'IMAGE'], [/^\[(?:文件|file)\]/i, 'FILE'], [/^\[(?:语音|voice)\]/i, 'VOICE'], [/^\[(?:视频|video)\]/i, 'VIDEO'], [/^\[(?:表情|sticker)\]/i, 'STICKER'], [/^\[(?:卡片|链接|card)\]/i, 'CARD']];
const kindOf = text => (KIND.find(([re]) => re.test(text)) || [0, 'TEXT'])[1];

// 解析一份导出：返回按出现顺序的消息（时间到秒）与文件级统计。不认识的格式返回 rows=[]，由调用方报「不是 WeLink 导出的聊天记录」。
function parse(input) {
  const text = Buffer.isBuffer(input) ? decode(input) : String(input || '').replace(/^\uFEFF/, '');
  const lines = text.split(/\r\n|\n|\r/);
  const rows = []; let cur = null, leading = 0, disorder = 0;
  const flush = () => { if (cur) { cur.text = cur.body.join('\n').replace(/\s+$/, ''); delete cur.body; rows.push(cur); } };
  for (const line of lines) {
    const h = header(line);
    if (h) {
      flush();
      if (rows.length && h.at < rows[rows.length - 1].at) disorder += 1;
      cur = { ...h, body: [] };
    } else if (cur) { if (line.trim() || cur.body.length) cur.body.push(line); }
    else if (line.trim()) leading += 1;
  }
  flush();
  for (const r of rows) r.ct = kindOf(r.text);
  let from = 0, to = 0;
  for (const r of rows) { if (!from || r.at < from) from = r.at; if (r.at > to) to = r.at; }
  return { rows, leading, disorder, from, to };
}

const norm = a => String(a || '').trim().toLowerCase();
const sec = at => Math.floor(at / 1000) * 1000;
const DAY = 86400000;
const SYS = /SYSTEM|NOTI|RECALL|REVOKE/i;
// 比较用的正文：去掉回车、合并空白，和存档时一样先打码、截断。
const tnorm = t => scrub(String(t || '').replace(/\r/g, '')).replace(/\s+/g, ' ').trim().slice(0, TEXT_MAX);
const sameName = (x, y) => { const n = v => String(v || '').normalize('NFKC').replace(/\s/g, '').toLowerCase(); return !!n(x) && n(x) === n(y); };

// 把导出的消息和档案逐条对上，返回要补的行和对照统计。
// archiveRows：该会话档案原有的行（{ id, at, a, t, ct }）；txt：parse() 的 rows。
// isMine(account)：是不是本人。peer：私聊对方账号（群聊为空）。names：档案里的「账号 → 显示名」。
// 对照规则（同一秒内）：先按「发送方 + 正文」配对；剩下的再按发送方配对，但不配档案里的系统消息（导出里没有系统消息）；
// 发送方账号写法不同的，用两边「这一秒都只有一条」的位置学出对应，且须档案里的显示名和导出里的一致才认；
// 这一秒档案还有没配上的行、而导出这条的账号写法在本会话档案里从没出现过：算作已有（宁可少补，不重复计数）。
function plan(archiveRows, txt, { isMine = () => false, peer = '', convId = '', names = {} } = {}) {
  const bySec = new Map();
  for (const r of archiveRows) {
    if (!Number.isFinite(r.at)) continue;
    const k = sec(r.at); if (!bySec.has(k)) bySec.set(k, []);
    bySec.get(k).push({ a: norm(r.a), t: tnorm(r.t), sys: SYS.test(r.ct || ''), used: false });
  }
  const txtBySec = new Map();
  for (const r of txt) { const k = sec(r.at); txtBySec.set(k, (txtBySec.get(k) || 0) + 1); }
  const votes = new Map();
  for (const r of txt) {
    const k = sec(r.at), list = bySec.get(k);
    if (!list || list.length !== 1 || txtBySec.get(k) !== 1) continue;
    const a = list[0].a, b = norm(r.account);
    if (!a || !b) continue;
    const v = votes.get(a) || new Map(); v.set(b, (v.get(b) || 0) + 1); votes.set(a, v);
  }
  const txtName = new Map(); for (const r of txt) { const b = norm(r.account); if (b && r.name && !txtName.has(b)) txtName.set(b, r.name); }
  const nameOf = a => names[a] ?? names[Object.keys(names).find(k => norm(k) === a)];
  const alias = new Map(); // 导出账号 → 档案账号
  for (const [a, v] of votes) {
    const total = [...v.values()].reduce((s, n) => s + n, 0), [b, n] = [...v].sort((x, y) => y[1] - x[1])[0];
    if (b !== a && n >= 2 && n >= total * 0.8 && sameName(nameOf(a), txtName.get(b)) && !alias.has(b)) alias.set(b, a);
  }
  const known = new Set(archiveRows.map(r => norm(r.a)).filter(Boolean));
  // 每条的身份：发送方（换成档案写法）+ 正文 + 「同一秒同人同字的第几条」，在配对之前就定好，两份交叠的导出给出同一个 id
  const occ = new Map();
  const items = txt.map(r => {
    const acc = norm(r.account), a = alias.get(acc) || acc, t = tnorm(r.text);
    const key = `${sec(r.at)}|${a}|${h16(t)}`, n = 1 + (occ.get(key) || 0); occ.set(key, n);
    return { r, acc, a, t, key, n, done: false };
  });
  const stats = { file: txt.length, matched: 0, byAlias: 0, ambiguous: 0, added: 0, before: 0, after: 0, inside: 0 };
  const take = (it, x, kind) => { x.used = true; it.done = true; stats.matched += 1; if (kind) stats[kind] += 1; else if (it.a !== it.acc) stats.byAlias += 1; };
  for (const it of items) { // 第一轮：发送方 + 正文
    if (!it.a) continue;
    const x = (bySec.get(sec(it.r.at)) || []).find(y => !y.used && y.a === it.a && y.t === it.t);
    if (x) take(it, x);
  }
  for (const it of items) { // 第二轮：只看发送方，不配系统消息
    if (it.done) continue;
    const list = bySec.get(sec(it.r.at)) || [];
    if (!it.a) { const x = list.find(y => !y.used && !y.sys); if (x) take(it, x, 'ambiguous'); continue; }
    const x = list.find(y => !y.used && !y.sys && y.a === it.a);
    if (x) { take(it, x); continue; }
    const spare = list.find(y => !y.used && !y.sys);
    if (spare && !known.has(it.a)) take(it, spare, 'ambiguous');
  }
  let from = Infinity, to = -Infinity;
  for (const r of archiveRows) if (Number.isFinite(r.at)) { if (r.at < from) from = r.at; if (r.at > to) to = r.at; }
  const out = [];
  for (const it of items) {
    if (it.done) continue;
    const r = it.r, account = alias.get(it.acc) || r.account;
    const mine = !!account && isMine(account);
    // 私聊里不是本人就是对方（调用前已核对过只有这两人）；发送方认不出的记成系统行，不进私聊统计。
    const a = peer && !mine && account && norm(account) === norm(peer) ? peer : account;
    const row = { id: 'x' + h16(`${convId}|${it.key}|${it.n}`), at: r.at, a, t: it.t, ct: a ? r.ct : 'SYSTEM', src: 'txt', ...(it.n > 1 ? { k: it.n } : {}) }; // k：同一秒同人同字的第几条
    if (mine) row.m = 1;
    if (r.name && !mine) row.n = r.name.slice(0, 40);
    out.push(row); stats.added += 1;
    if (r.at < from) stats.before += 1; else if (r.at > to) stats.after += 1; else stats.inside += 1;
  }
  return { rows: out, stats, alias: alias.size };
}

// 读取时去重：档案后来自己取到了同一条（同一秒、同一发送方、同样正文）就抵掉导入的那条。
// 导入的是第 k 条，档案里有 k 条以上才抵：导入时档案已有第 1 条、只补了第 2 条的，不能再拿第 1 条把它抵掉。
function dedupe(archiveRows, imported) {
  if (!imported.length) return imported;
  const have = new Map();
  for (const r of archiveRows) { const k = sec(r.at) + '|' + norm(r.a) + '|' + tnorm(r.t); have.set(k, (have.get(k) || 0) + 1); }
  return imported.filter(r => {
    const k = sec(r.at) + '|' + norm(r.a) + '|' + tnorm(r.t);
    return (have.get(k) || 0) < (r.k || 1);
  });
}

// 这个会话的导出有没有覆盖报告年 1 月初：要有一份导出从 1 月 2 日以前开始、且延续到今年（上一年的旧文件不算）；
// 或者自动导出时界面上核对过开始日期就是年初（since）：三月才第一次聊的人，第一条本来就在三月，不能反复重导。
function reached(idx, convId, start) {
  const key = h16(convId);
  return Object.values(idx?.files || {}).some(f => f.conv === key && (f.from < start + 2 * DAY || (f.since > 0 && f.since < start + DAY)) && f.to >= start);
}

// ---- 存取：archive/<owner>/imports/ ----
class ImportStore {
  constructor(archive) { this.archive = archive; }
  root(owner) { return path.join(this.archive.root(owner), 'imports'); }
  file(owner, convId) { return path.join(this.root(owner), h16(convId) + '.jsonl'); }
  loadIndex(owner) {
    try {
      const v = JSON.parse(fs.readFileSync(path.join(this.root(owner), 'index.json'), 'utf8'));
      if (v.owner !== owner) throw new Error('导入记录的账号不匹配');
      return v;
    } catch (e) {
      if (e.code === 'ENOENT') return { version: 1, owner, convs: {}, files: {} };
      throw e;
    }
  }
  saveIndex(owner, idx) {
    const dir = this.root(owner); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'index.json'), tmp = file + '.' + randomUUID() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(idx), 'utf8'); fs.renameSync(tmp, file);
  }
  read(owner, convId) { return this.readChecked(owner, convId).rows; }
  // 统计用：索引里登记过有数据的会话，文件不见了或有坏行都要报出来（broken），能读的照样给。
  readChecked(owner, convId) {
    let text = '';
    try { text = fs.readFileSync(this.file(owner, convId), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { rows: [], missing: true, broken: false }; throw e; }
    const rows = []; let broken = false;
    for (const line of text.split('\n')) { if (!line) continue; try { rows.push(JSON.parse(line)); } catch { broken = true; } }
    return { rows, missing: false, broken };
  }
  // 写入一个会话的导入行：按 id 幂等（同一文件重放、两份导出重叠都不重复）。
  append(owner, convId, rows) {
    const have = new Set(this.read(owner, convId).map(r => r.id)), fresh = rows.filter(r => !have.has(r.id));
    if (!fresh.length) return 0;
    fs.mkdirSync(this.root(owner), { recursive: true });
    fs.appendFileSync(this.file(owner, convId), fresh.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    return fresh.length;
  }
  // 撤销：删掉这个账号的全部导入（原档案不受影响）。
  clear(owner) { fs.rmSync(this.root(owner), { recursive: true, force: true }); }
}

// 文件名的「会话名部分」：去掉扩展名、WeLink 或系统加的序号和日期、「与…的聊天记录」一类套话、标点空白。
// 结尾的「(2)」「(工号)」「2026-12-23」「20261223_1530」多半不是名字，可能叠着出现：一次去一个，最多四个
const TAIL = [/[(（][a-z]{0,3}\d{1,22}[)）]$/, /(?:19|20)\d{2}[-_.年]\d{1,2}[-_.月]\d{1,2}日?(?:[_\-\s]+\d{1,2}[-_.:时]\d{1,2}(?:[-_.:分]\d{1,2}秒?)?)?$/, /\d{6,14}(?:[_\-\s]+\d{2,6})?$/];
const bare = s => String(s || '').slice(-200).replace(/\.[^.]+$/, '').normalize('NFKC').toLowerCase();
const unwrap = t => t.replace(/[_\-\s]+$/, '').replace(/^(?:与|和)(.+?)的?聊天(?:记录|信息)?$/, '$1').replace(/的?聊天(?:记录|信息)$/, '');
// 一个文件名可能指的会话名：whole 是原样（只去套话），all 再加上从结尾一次去一个序号或日期后的每一种写法，last 是去到最后的
function forms(s) {
  let t = bare(s); const whole = new Set([key(t), key(unwrap(t))]), all = new Set(whole);
  for (let n = 0; n < 12; n++) { const cut = t.replace(/[_\-\s]+$/, ''), re = TAIL.find(x => x.test(cut)); if (!re) break; t = cut.replace(re, ''); all.add(key(t)); all.add(key(unwrap(t))); }
  all.delete(''); whole.delete('');
  return { whole, all, last: key(unwrap(t)), display: unwrap(t).trim() };
}
const stem = s => forms(s).last;
// WeLink 导出的文件名是「会话名(编号)」，群就是群编号（真机核对过）；后面可能还有系统给重名文件加的「(1)」。
// 编号后面可能还叠着日期、序号：长数字编号在哪儿都认（取最后一个），账号从结尾往前剥着找。
// 群编号有长有短（6 位、9 位、18–19 位）：9 位以上又不像日期的一律当编号；更短的数字可能是工号、时间，档案里真有这个编号才算。
const ID = /^(?!20\d{10}(?:\d\d)?$)\d{9,}$/;
// 导出文件名「群名(群号)」末尾的群号；先去掉系统给重名文件加的「(1)」
const groupNo = s => /[(（](\d{5,40})[)）]$/.exec(String(s).replace(/\.[^.]+$/, '').replace(/\s*\(\d{1,3}\)$/, '').trim())?.[1] || '';
function tagOf(s, known = () => false) {
  let t = bare(s); const long = [...t.matchAll(/[(（](\d{15,40})[)）]/g)].at(-1); if (long) return long[1];
  for (let n = 0; n < 8; n++) {
    t = t.replace(/[_\-\s]+$/, '');
    const m = /[(（]([a-z0-9_.-]{5,40})[)）]$/.exec(t); if (m && (ID.test(m[1]) || known(m[1]) || !/^[\d_.-]+$/.test(m[1]))) return m[1];
    const re = TAIL.find(x => x.test(t)); if (!re) return '';
    t = t.replace(re, '');
  }
  return '';
}
const key = s => String(s || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
// 数字补零、W3 前缀沿用账号模块。两个不同字母前缀、员工和外协不因尾号相同而合并。
const samePeer = (a, b) => {
  const { sameAccount } = require('../self-distill/self-ids');
  if (!a || !b) return false;
  if (norm(a) === norm(b) || sameAccount(a, b) || sameAccount(b, a)) return true;
  // 标题和文件名可能只写去零后的工号。只允许一侧为短纯数字，另一侧是标准员工号。
  const short = v => /^\d{5,7}$/.test(v), employee = v => /^[a-z]\d{8}$/i.test(v);
  return ((short(a) && employee(b)) || (short(b) && employee(a))) && !!digits(a) && digits(a) === digits(b);
};
// 只清理可识别的显示名后缀，不能把「小林项目组」截成「小林」。
function personName(s) {
  const v = String(s || '').normalize('NFKC').trim().replace(/(?:\s*\([^()]*\))+\s*$/, '').replace(/\s+[a-z]{0,3}\d{5,10}$/i, '');
  const m = /^([\p{Script=Han}\s·]+?)\s*[a-z][a-z .'-]*$/iu.exec(v);
  return key(m?.[1] || v);
}
const samePersonName = (a, b) => !!personName(a) && personName(a) === personName(b);
// 只容忍一次同位置的错字，不能靠几个同字把不同姓名认成一人。
function oneNameError(ocr, actual) {
  const a = [...personName(ocr)], b = [...personName(actual)];
  return a.length >= 2 && a.length === b.length && a.filter((c, i) => c !== b[i]).length === 1;
}
// 只有固定的非人员账号和提示名同时对上才按系统行处理。叫「机器人」的普通账号仍算发言人。
const notice = r => /^(?:system|notification|robot|bot)$/i.test(r.account) && /^(?:系统(?:消息|通知|提示)?|机器人|WeLink助手|system|robot|bot)$/i.test(r.name);

// 私聊对方的账号写法和档案不同（主副号、前缀不同）时，能不能确认是同一位：导出里除本人外只有这一位，
// 且和档案重叠的时段里，至少 3 个不同时刻、同一秒、对方发的正文逐字相同。只靠名字一样不算。
function sameByContent(rows, archived, isMine) {
  const theirs = new Set(archived.filter(r => r.a && !r.m && !isMine(r.a) && tnorm(r.t).length >= 2).map(r => Math.floor(r.at / 1000) + '|' + tnorm(r.t))), hit = new Set();
  for (const r of rows) if (r.account && !isMine(r.account)) { const s = Math.floor(r.at / 1000); if (theirs.has(s + '|' + tnorm(r.text))) hit.add(s); }
  return hit.size >= 3;
}

// 导出和某个会话的档案是不是同一段聊天：两边都有的时段里，档案有文字的秒数 n、其中同一秒正文逐字相同的 hit。
// 账号写法两边可能不同，所以不比账号。n=0 是没有重叠，比不出来。
function overlap(rows, archived) {
  let from = Infinity, to = -Infinity; const said = new Set(), all = new Set(), hit = new Set();
  for (const r of rows) { const s = Math.floor(r.at / 1000); if (s < from) from = s; if (s > to) to = s; said.add(s + '|' + tnorm(r.text)); }
  for (const r of archived) {
    const s = Math.floor(r.at / 1000), t = tnorm(r.t);
    if (!(s >= from && s <= to) || !r.a || t.length < 2 || !/TEXT/i.test(r.ct || 'TEXT')) continue;
    all.add(s); if (said.has(s + '|' + t)) hit.add(s);
  }
  return { n: all.size, hit: hit.size };
}
const proven = p => p.hit >= 3 && p.hit * 2 >= p.n; // 机器人会往几个群同时发同一句，所以还要过半
const clash = (p, min) => p.n >= min && !p.hit;

// 认出一份导出属于哪个会话。文件名里带着会话编号的直接按编号认。没有编号（改过名）的，文件名只用来列候选，正常名字也会互相包含、自带序号日期，所以凡是和档案有重叠的都按内容定：
// 内容对得上的候选正好一个 → 就是它；内容完全对不上的 → 排除；没有重叠可比时，只认文件名等于会话名的，「包含」不算。
// 又像群又像私聊、同时像几个群、都认不出的，返回 null，不导入。
// 给了 target（自动导出时调度端知道导的是谁）也要核对：会话类型和档案一致；文件名对得上会话名；
// 私聊逐一核对发言账号。驱动只有读到标题工号才提供 verified，纯姓名直达不算。
function identify({ rows, fileName = '', index, isMine, target = null, archived = null, verified = false, diag = {} }) {
  const others = new Map();
  for (const r of rows) { const a = norm(r.account); if (a && !isMine(r.account) && !(target && !target.group && notice(r))) others.set(a, { account: r.account, name: r.name }); }
  diag.othersCount = others.size;
  const reject = sub => { diag.subReason = sub; return null; };
  const f = forms(fileName), raw = key(bare(fileName)), named = n => f.all.has(key(n));
  const seen = new Map(), proof = id => { if (!seen.has(id)) seen.set(id, archived && id ? overlap(rows, archived(id) || []) : { n: 0, hit: 0 }); return seen.get(id); };
  const like = Object.entries(index?.convs || {}).filter(([, m]) => m?.group && key(m.name).length >= 2 && (named(m.name) || raw.includes(key(m.name))));
  const exact = like.filter(([, m]) => named(m.name));
  // 去掉结尾序号日期才对上的名字更弱：只要有重叠而一处都对不上就排除
  const wrong = (id, name) => clash(proof(id), f.whole.has(key(name)) ? 5 : 1);
  const ids = Object.keys(index?.convs || {}), tag = tagOf(fileName, x => ids.some(id => norm(id) === x)), tagged = tag && ids.find(id => norm(id) === tag);
  if (tag && target?.group && norm(target.id) !== tag && (tagged || ID.test(tag))) return reject('tag-diff');
  if (!target && tagged && index.convs[tagged].group) return { id: tagged, group: true, name: index.convs[tagged].name || '' };
  if (!target && !tagged && ID.test(tag)) return null; // 是群编号，但档案里没有这个群
  if (target) {
    const known = index?.convs?.[target.id];
    if (known && typeof known.group === 'boolean' && known.group !== !!target.group) return null;
    const name = target.name || index?.names?.[target.id] || known?.name || '', sure = proven(proof(target.id));
    if (target.group) {
      const no = groupNo(fileName); if (no) return no === String(target.id) ? target : null; // 群号不管长短，写着别的号就不是这个群
      if (norm(target.id) === tag) return target;
      if (key(name).length < 2 || !(named(name) || raw.includes(key(name)))) return null;
      return sure || (named(name) && !wrong(target.id, name) && !exact.some(([id]) => id !== target.id)) ? target : null;
    }
    const p = proof(target.id), peers = [target.id, target.alt, ...(target.alts || [])].filter(Boolean);
    diag.hasOverlap = p.n > 0; diag.hasAlt = peers.length > 1;
    if (clash(p, 5)) return reject('clash');
    // 列表中外协带 wx，TXT 有时只保留七位数字。不能把八位员工号当作外协。
    const listWx = target.fromList && /^wx/i.test(target.id);
    const matches = a => peers.some(id => samePeer(a, id)) || (listWx && !!fullWx(target.id, a));
    const number = (tagged || matches(tag) || /\d{5,}$/.test(tag)) ? tag : groupNo(fileName);
    const marked = !!number && matches(number);
    const knownSender = [...others.keys()].find(matches);
    const namedPeer = n => named(n) || samePersonName(f.last, n) || samePersonName(bare(fileName), n);
    if (target.fromList) {
      Object.assign(diag, { verified: verified === true, hasTag: !!number, tagMatched: marked,
        senderMatched: !!knownSender, nameMatched: !!namedPeer(name) });
      if (!diag.verified) return reject('list-unverified');
      if (number && !marked) return reject('list-tag-diff');
      if (others.size > 2) return reject('list-multi-peer');
      // 文件编号正确也不能替正文中另一位同名同事作证。
      if (others.size && !knownSender) return reject('list-sender-diff');
    }
    if (target.fromList && !listWx && [number, ...others.keys()].some(a => /^\d{7}$/.test(a))) return reject('account-diff');
    const foreign = a => ids.some(id => !matches(id) && samePeer(id, a));
    if ((tagged && index.convs[tagged].group) || (ID.test(number) && !marked)) return reject('tag-diff');
    if (exact.some(([id]) => proven(proof(id))) || (exact.length && !sure && !verified && !marked)) return reject('group');
    const fileMatches = namedPeer(name) || [...others.values()].some(o => namedPeer(o.name));
    if (!marked && !fileMatches) return reject(target.fromList ? 'list-name-diff' : 'name-diff');
    if (target.fromList && !diag.nameMatched) {
      const sender = others.get(knownSender);
      if (others.size !== 1 || !sender || foreign(knownSender) || exact.length ||
          !rows.some(r => r.account && isMine(r.account)) || !oneNameError(name, sender.name) ||
          !namedPeer(sender.name)) return reject('list-name-diff');
      // 继续走下面的前缀、员工 / 外协核对。落盘仍保留原识别名供忽略名单检查。
    }
    // 只有本人说话时，必须同时有标题工号、本人发言、文件名佐证。重名群只认编号。
    if (!others.size) return verified && (marked || (!number && namedPeer(name) && !exact.length)) && rows.some(r => r.account && isMine(r.account)) ? target : reject('no-peer');
    if (others.size > 2 && ![...others.keys()].every(matches)) return reject('multiple');
    if (target.fromList) {
      // 名单只有缩写工号，正文中的完整账号和文件编号必须相容。
      if ([...others.keys()].some(a => {
        if (!matches(a)) return /^[a-z]?wx/i.test(a) !== listWx;
        if (listWx) {
          const full = fullWx(target.id, a) || a;
          return (marked && !samePeer(fullWx(target.id, number) || number, full)) ||
            !samePeer(fullWx(target.id, knownSender) || knownSender, full);
        }
        // 名单省去字母，不能用它把文件里不同前缀的完整工号绕成同一个人。
        return (marked && !samePeer(number, a)) || !samePeer(knownSender, a);
      })) return reject('account-diff');
    }
    if (number && !marked && (foreign(number) || ![...others.keys()].some(a => samePeer(a, number)))) return reject('tag-diff');
    for (const [a, o] of others) {
      if (matches(a)) continue;
      // 第三个写法不能属于已知的另一个人，也不能是异前缀同号。
      if (foreign(a) || peers.some(id => digits(a) && digits(a).replace(/^wx/, '') === digits(id).replace(/^wx/, ''))) return reject('account-diff');
      const sameName = samePersonName(o.name, name);
      if (p.n && sameName && archived && sameByContent(rows.filter(r => norm(r.account) === a), archived(target.id), isMine)) continue;
      // 未知工号只在读到目标标题工号且有独立佐证时放行。双发言账号还要与已核实的那位同名。
      if (!verified || !/^[a-z]{0,4}\d{5,12}$/.test(a) || (p.n && (!knownSender || !sure))) return reject(p.n ? 'content' : 'no-overlap');
      if (knownSender) {
        if (!samePersonName(o.name, others.get(knownSender).name) || !sameName) return reject('multiple');
      } else if (others.size !== 1 || (!sameName && name && !samePeer(name, target.id)) ||
        (!marked && !(sameName && namedPeer(name) && !exact.length))) return reject('name-diff');
    }
    return target;
  }
  const group = ([id, m]) => ({ id, group: true, name: m.name || '' });
  const sure = like.filter(([id]) => proven(proof(id)));
  if (sure.length) return sure.length === 1 ? group(sure[0]) : null;
  // 除本人外只有一位、文件名正好是这位的名字（导出里的写法或档案里的写法）：像私聊
  const solo = others.size === 1 ? [...others.values()][0] : null;
  const privates = solo ? ids.filter(id => index.convs[id]?.group === false) : [];
  // 导出里的账号写法和档案里不同（x00… / 00…）：名字也一样、而且只有一位，才算档案里的这位；只看工号会认错同号的人
  const near = privates.filter(id => require('./welink-account').same(id, solo.account) && key(solo.name) && [index.names?.[id], index.convs[id].name].some(n => key(n) === key(solo.name)));
  const known = privates.find(id => norm(id) === norm(solo.account)) || (near.length === 1 ? near[0] : '');
  const chat = !!solo && (norm(solo.account) === tag || named(solo.name) || (!!known && (named(index.names?.[known]) || named(index.convs[known]?.name)))) ? { id: known || solo.account, group: false, name: solo.name } : null;
  if (chat && proven(proof(known))) return chat;
  if (chat && clash(proof(known), 5)) return null; // 和这位的私聊档案一处都对不上：是只有两人说话的群
  const left = exact.filter(([id, m]) => !wrong(id, m.name));
  if (exact.length) return left.length === 1 && !chat && (exact.length === 1 || f.whole.has(key(left[0][1].name))) ? group(left[0]) : null;
  return chat;
}

// 账号末尾的数字，去掉前面的 0：WeLink 会话列表里只显示这一段
// 员工 00123456 和外协 WX0123456 去掉前面的 0 是同一串数字，却是两个人：外协的留着 wx 前缀
const digits = id => { const m = /(wx)?(\d{5,})$/i.exec(String(id || '')); return m ? (m[1] ? 'wx' : '') + m[2].replace(/^0+/, '') : ''; };
const fits = (want, id) => digits(id) === want || (/^\d{5,7}$/.test(id) && 'wx' + digits(id) === want); // 外协导出文件里只写了 7 位数字的也算；8 位的是员工
// 只还原已核实的外协目标，不把员工号或另一个前缀的完整工号当成它。
function fullWx(want, account) {
  if (!/^(?:[a-z]?wx)?\d{7}$/i.test(account) || !fits(want, account)) return '';
  return /^\d/.test(account) ? 'wx' + account : norm(account);
}
// 同一个人有两个工号的：会话按一个记，发言和 WeLink 标题却是另一个。只认这段私聊里除本人外唯一的那位发言人：会话那个工号自己也发过言、有第三个人、不像工号的都不算，返回 ''
// 要有 3 个不同秒、写了字的发言，和写入前按内容核对（sameByContent）同一口径，免得导出来又写不进去
function altId(rows, id, isMine) {
  const seen = new Map(), at = new Set();
  for (const r of rows) if (r.a && !r.m && !isMine(r.a)) { seen.set(norm(r.a), String(r.a)); if (tnorm(r.t).length >= 2) at.add(Math.floor(r.at / 1000)); }
  const a = seen.size === 1 && at.size >= 3 ? [...seen.values()][0] : '';
  return /^[A-Za-z]{0,4}\d{5,12}$/.test(a) && digits(a) !== digits(id) ? a : '';
}
// 换号后两个账号在同一份私聊档案里都发过言，必须有通讯录同名及足够的发言佐证。
function alternateIds(rows, conv, isMine, index) {
  const candidates = new Map();
  for (const r of rows) {
    if (!r.a || r.m || isMine(r.a) || samePeer(r.a, conv.id) || SYS.test(r.ct || '')) continue;
    const a = norm(r.a);
    if (!candidates.has(a)) candidates.set(a, []);
    candidates.get(a).push(r);
  }
  if (candidates.size > 2) return [];
  const sole = altId(rows, conv.id, isMine), out = [];
  for (const group of candidates.values()) {
    const a = altId(group, conv.id, isMine);
    if (a && (a === sole || samePersonName(index.names?.[a], conv.name))) out.push(a);
  }
  return out;
}
module.exports = { altId, alternateIds, adopt: (...a) => adopt(...a), digits, fits, parse, header, plan, dedupe, identify, reached, stem, ImportStore, decode, MAX_BYTES, h16 };

// ---- 导入一份导出 ----
// 导出里得有本人的发言（换过号、别人的导出不收）；忽略名单里的会话一条不存（导出里的名字、档案名、通讯录名都核对）。
// 返回 { ok, reason?, conv?, stats? }；reason：not-export 不是聊天记录导出 / no-self 没有本人发言 / unknown-conv 认不出是哪个会话 /
// mismatch 和要导的会话对不上 / ignored 在忽略名单 / too-big 文件过大 / account 账号变了
function importOne({ archive, owner, buf, fileName = '', category = '', target = null, isMine, excluded = () => false, now = Date.now(), since = 0, peer: want = '', self = '', own = false, historyOwner = false, verified = false, diag = {} }) {
  if (!buf || buf.length > MAX_BYTES) return { ok: false, reason: 'too-big' };
  const store = archive.imports(), sha = createHash('sha256').update(buf).digest('hex');
  const idx = store.loadIndex(owner);
  // 已导入过的同一份文件：手动选、自动认领时直接算完成；自动导出给了目标时仍要先核对目标（防止拿到别人的旧文件当成功）
  if (idx.files?.[sha] && !category && !target && !want) return { ok: true, dup: true, conv: idx.files[sha].conv, stats: idx.files[sha] };
  const parsed = parse(buf);
  diag.rows = parsed.rows.length;
  if (!parsed.rows.length) return { ok: false, reason: 'not-export' };
  if (self) for (const r of parsed.rows) if (norm(r.account) === norm(self)) r.account = owner;
  // 手选的记录始终要求本人发言。本人客户端刚导出的实名群号可认领只看没发言的群。
  const groupFile = category === 'fixed' || category === 'discussion';
  const numbered = groupFile && /^\d{5,20}$/.test(groupNo(fileName));
  if (!parsed.rows.some(r => r.account && isMine(r.account)) && !(historyOwner && numbered && !target) && !(own && target?.group && groupNo(fileName) === String(target.id))) return { ok: false, reason: 'no-self' };
  const aIdx = archive.loadIndex(owner);
  // 整目录导出的群可能不在近期档案里。只认明确分类和完整群号，不根据发言人数猜群。
  if (groupFile && !target && !numbered) return { ok: false, reason: 'unknown-conv' };
  // 只有本人发言的私聊，只有本次直接导出的联系人目录和完整的账号能确定收件人。
  if (category === 'person' && historyOwner && !target && parsed.rows.every(r => !r.account || isMine(r.account) || notice(r))) {
    const account = tagOf(fileName);
    if (/^(?:[a-z]\d{8}|[a-z]{2,4}\d{6,8})$/i.test(account) && !isMine(account) &&
        ![aIdx, idx].some(v => v.convs[account]?.group === true)) {
      const name = fileName.replace(/\s*[(（][a-z0-9]+[)）](?:\(\d{1,3}\))?\.txt$/i, '').trim().slice(0, 100);
      if (name) target = { id: account, name, group: false };
    }
  }
  if (groupFile && !target) {
    const id = groupNo(fileName);
    if (id) {
      if (isMine(id) || [aIdx, idx].some(v => v.convs[id]?.group === false)) return { ok: false, reason: 'mismatch' };
      const name = fileName.replace(/\.txt$/i, '').replace(/\s*\(\d{1,3}\)$/, '').trim().replace(/[(（]\d+[)）]$/, '').trim().slice(0, 100);
      target = { id, name: aIdx.convs[id]?.name || name || id, group: true };
    }
  }
  let conv = identify({ rows: parsed.rows, fileName, index: aIdx, isMine, target, verified: (own && verified) || (historyOwner && category === 'person' && !!target), diag, archived: id => archive.read(owner, id) });
  if (!conv) return { ok: false, reason: target ? 'mismatch' : 'unknown-conv' };
  if ((category && groupFile !== !!conv.group) || (category && !conv.group && !require('./identity').safeAccount(conv.id))) return { ok: false, reason: 'mismatch' };
  if (category === 'person') {
    const explicit = tagOf(fileName) || groupNo(fileName);
    // 只允许七位文件名补回正文中已查实的 wx 前缀，八位员工号和不同前缀仍拒绝。
    const shortWx = /^\d{7}$/.test(explicit) && /^[a-z]?wx\d{7}$/i.test(conv.id) && fits(digits(conv.id), explicit);
    if (explicit && /^[a-z]{0,4}\d{5,12}$/i.test(explicit) && !shortWx && !samePeer(explicit, conv.id)) return { ok: false, reason: 'mismatch' };
  }
  if (target?.fromList && /^wx/i.test(conv.id)) {
    const tag = fullWx(conv.id, tagOf(fileName) || groupNo(fileName));
    const writers = new Set(parsed.rows.filter(r => r.account && !isMine(r.account) && !notice(r))
      .map(r => fullWx(conv.id, r.account)).filter(Boolean));
    const full = tag || (writers.size === 1 && [...writers][0]);
    if (full && full !== conv.id) conv = { ...conv, id: full, alts: [conv.id] };
  }
  if (target?.fromList && /^\d+$/.test(conv.id)) {
    // 单向记录没有对方发言，优先保留文件名里已核对的完整员工号，方便以后归并。
    const tag = tagOf(fileName) || groupNo(fileName);
    if (/^[a-z]?\d{8}$/i.test(tag) && samePeer(tag, conv.id) && tag !== conv.id) conv = { ...conv, id: tag, alts: [conv.id] };
  }
  // 档案里没有此人且输入了纯数字工号时，若导出里对方有唯一匹配的带字母真实账号，用真实账号作会话键，避免日后连上 welink-cli 重复建人
  if (!conv.group && !aIdx.convs[conv.id] && /^\d{5,12}$/.test(conv.id)) {
    const rawWriters = [...new Set(parsed.rows.filter(r => r.account && !isMine(r.account) && !(target && notice(r))).map(r => r.account))];
    const matched = [...new Set(rawWriters.filter(a => samePeer(a, conv.id) && /^[a-z]{1,4}\d{5,12}$/i.test(a)).map(norm))];
    if (matched.length === 1) {
      const realAcc = rawWriters.find(a => norm(a) === matched[0]);
      conv = { ...conv, id: realAcc, alts: [...new Set([conv.id, ...(conv.alts || [])])] };
    } else if (target?.fromList && rawWriters.length === 1 && /^\d{8}$/.test(rawWriters[0]) &&
      rawWriters[0] !== conv.id && samePeer(rawWriters[0], conv.id)) {
      conv = { ...conv, id: rawWriters[0], alts: [conv.id] };
    }
  }
  if (want && (conv.group || ![conv.id, conv.alt, ...(conv.alts || [])].some(id => id && fits(want, id)))) { diag.subReason = 'want-digits'; return { ok: false, reason: 'mismatch' }; }
  if (target && idx.files?.[sha] && idx.files[sha].conv !== h16(conv.id)) { diag.subReason = 'file-owner'; return { ok: false, reason: 'mismatch' }; }
  if (!conv.group) conv = { ...conv, id: archive.keyOf(aIdx, conv.id) };
  if (category) {
    const previous = idx.convs[conv.id];
    if ((previous && (previous.group !== !!conv.group || (previous.category && previous.category !== category))) ||
        (aIdx.convs[conv.id] && aIdx.convs[conv.id].group !== !!conv.group) ||
        (idx.files?.[sha] && idx.files[sha].conv !== h16(conv.id))) return { ok: false, reason: 'mismatch' };
  }
  // 对方账号写法不同、但已确认是同一位的，统一成档案里的写法再对照
  const writers = new Map(), asPeer = new Map();
  if (!conv.group) for (const r of parsed.rows) if (r.account && !isMine(r.account)) {
    if (target && notice(r)) { r.account = ''; continue; }
    writers.set(r.account, r.name);
    if (!asPeer.has(r.account)) asPeer.set(r.account, [conv.alt, ...(conv.alts || [])].find(id => samePeer(id, r.account)) || conv.id);
    r.account = asPeer.get(r.account);
  }
  const peerName = writers.values().next().value || '';
  // 文件名原样也过一遍忽略名单：被忽略的群不在档案里，名字又和别的群很像时，不能借别的群进来
  const listName = target?.fromList && !conv.group ? peerName || forms(fileName).display : '';
  const names = [listName, conv.name, aIdx.convs[conv.id]?.name, aIdx.names?.[conv.id], peerName, String(fileName).replace(/\.[^.]+$/, '')].filter(Boolean);
  if (excluded(conv.id, { name: names[0] || '', group: !!conv.group }) || names.some(n => excluded(conv.id, { name: n, group: !!conv.group })) || [...writers].some(([id, name]) => excluded(id, { name: name || names[0] || '', group: false }))) return { ok: false, reason: 'ignored' };
  if (archive.owner() !== owner) return { ok: false, reason: 'account' };
  if (category && idx.files?.[sha]) {
    const existing = idx.convs[conv.id];
    if (!existing) return { ok: false, reason: 'mismatch' };
    const mark = idx.files[sha];
    if (!existing.category || (since > 0 && (!mark.since || since < mark.since))) {
      existing.category = category;
      if (since > 0) mark.since = Math.min(mark.since || since, since);
      store.saveIndex(owner, idx);
    }
    return { ok: true, dup: true, group: !!conv.group, conv: idx.files[sha].conv, stats: idx.files[sha] };
  }
  const { rows, stats } = plan(archive.read(owner, conv.id), parsed.rows, { isMine, peer: conv.group ? '' : conv.id, convId: conv.id, names: aIdx.names || {} });
  // 先记下导入文件原来的长度：索引写失败就把这次追加的行截掉，不留没登记的正文
  const file = store.file(owner, conv.id);
  let size = 0; try { size = fs.statSync(file).size; } catch (e) { if (e.code !== 'ENOENT') throw e; size = -1; }
  const undo = () => { try { if (size < 0) fs.rmSync(file, { force: true }); else fs.truncateSync(file, size); } catch { /* 撤销仍能删整个目录 */ } };
  let added = 0;
  try { added = store.append(owner, conv.id, rows); } catch (e) { undo(); throw e; } // 追加写到一半失败（磁盘满）也截回去
  const m = idx.convs[conv.id] || { name: names[0] || '', group: !!conv.group };
  if (category) m.category = category;
  m.names = [...new Set([...(m.names || [m.name]), ...names].filter(Boolean))].slice(-50); // 用过的名字都留着：忽略其中任何一个都算
  const peerAlts = conv.group ? [] : [...new Set([conv.alt, ...(conv.alts || []), ...writers.keys()].filter(a => a && !isMine(a) && norm(a) !== norm(conv.id)).map(norm))];
  if (peerAlts.length) m.alts = [...new Set([...(m.alts || []), ...peerAlts])].slice(-10);
  m.name = names[0] || m.name; m.from = Math.min(m.from || Infinity, parsed.from); m.to = Math.max(m.to || 0, parsed.to);
  m.rows = (m.rows || 0) + added; m.at = now;
  idx.convs[conv.id] = m;
  const ck = h16(conv.id);
  (idx.files ||= {})[sha] = { at: now, conv: ck, from: parsed.from, to: parsed.to, n: parsed.rows.length, matched: stats.matched, ambiguous: stats.ambiguous, added, ...(since ? { since } : {}) };
  try { store.saveIndex(owner, idx); }
  catch (e) {
    if (added) undo();
    throw e;
  }
  return { ok: true, conv: ck, group: !!conv.group, stats: { ...stats, added, from: parsed.from, to: parsed.to } };
}

// 同一个人换了账号写法（from → to）：导入的记录整份搬过去。旧写法下有自己的长期档案、或新写法下已经有导入的，不动（新写法下只点过「允许」不算有导入）。搬了返回 true。
function adopt(archive, from, to) {
  const store = archive.imports(), a = store.root(from), b = store.root(to);
  if (!fs.existsSync(path.join(a, 'index.json')) || fs.existsSync(path.join(b, 'index.json')) || fs.existsSync(path.join(archive.root(from), 'index.json'))) return false;
  const idx = store.loadIndex(from), convOf = Object.fromEntries(Object.keys(idx.convs || {}).map(k => [h16(k) + '.jsonl', k])), tmp = b + '.tmp'; fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp, { recursive: true });
  for (const n of fs.readdirSync(a)) {
    const text = fs.readFileSync(path.join(a, n), 'utf8');
    if (n.endsWith('.jsonl')) fs.writeFileSync(path.join(tmp, n), text.split('\n').map(l => {
      let r = null; try { r = l && JSON.parse(l); } catch { /* 坏行原样留着，读的时候照样报 */ }
      if (!r || norm(r.a) !== norm(from)) return l;
      // 编号里含发送方（见 plan）：一起换，之后再导同一段不会重复
      return JSON.stringify({ ...r, a: to, id: 'x' + h16(`${convOf[n]}|${sec(r.at)}|${norm(to)}|${h16(r.t)}|${r.k || 1}`) });
    }).join('\n'));
    else fs.writeFileSync(path.join(tmp, n), n === 'index.json' ? JSON.stringify({ ...idx, owner: to }) : text);
  }
  if (fs.existsSync(b)) { for (const n of fs.readdirSync(b)) fs.copyFileSync(path.join(b, n), path.join(tmp, n)); fs.rmSync(b, { recursive: true, force: true }); }
  fs.renameSync(tmp, b); fs.rmSync(a, { recursive: true, force: true }); return true;
}

// 找本人「文档」下 WeLink 默认导出目录（HistoryRecord、HistoryRecord(2)…）里的 TXT，最多两层。
function findExports(documents, { maxFiles = 2000 } = {}) {
  const out = [];
  let tops = [];
  try { tops = fs.readdirSync(documents, { withFileTypes: true }).filter(d => d.isDirectory() && /^HistoryRecord(?:\s*[(（]\d+[)）])?$/i.test(d.name)); } catch { return out; }
  const walk = (dir, depth) => {
    let list = []; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of list) {
      if (out.length >= maxFiles) return;
      const p = path.join(dir, d.name);
      if (d.isDirectory() && depth < 2) walk(p, depth + 1);
      else if (d.isFile() && /\.txt$/i.test(d.name)) { try { const st = fs.statSync(p); out.push({ path: p, name: d.name, category: require('./welink-history').category(p), size: st.size, mtimeMs: st.mtimeMs }); } catch { /* 刚被删 */ } }
    }
  };
  for (const t of tops) walk(path.join(documents, t.name), 1);
  return out;
}

module.exports.importOne = importOne;
module.exports.findExports = findExports;
