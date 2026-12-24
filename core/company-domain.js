'use strict';
// 公司域名（2026-11-08）：考勤、论坛等功能拼内网地址都要它。用户不该为此手动填写，按下面顺序自动找，找到一处就记下，
// 之后各功能共用（数据目录 company-domain.json）：
//   1. 之前自动找到并记下的；
//   2. 助理页设置里的本人邮箱；
//   3. 论坛设置里填过的域名；
//   4. 内置的默认公司域名（同一家公司大家都一样，开箱即用）；
//   5. 没有默认值的版本，现场问 WeLink 账号信息（助理服务的 accountEmail）。
// 不用 git 邮箱：很多人的 git 邮箱是学校或个人邮箱，会推错。
// 公共邮箱（gmail、outlook、qq 等）的域名不算公司域名。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { domainFromEmail, normalizeDomain } = require('./company-forum/sites');

const PUBLIC_MAIL = /^(gmail\.com|googlemail\.com|outlook\.com|hotmail\.com|live\.com|msn\.com|icloud\.com|me\.com|yahoo\.com|qq\.com|foxmail\.com|163\.com|126\.com|yeah\.net|sina\.com|sina\.cn|sohu\.com|aliyun\.com|139\.com|proton\.me|protonmail\.com|users\.noreply\.github\.com)$/i;
const CACHE = 'company-domain.json';
// 和 AgentCenter 技能安装用的同一个内网地址取域名（这个地址已在成员版放行清单里）。
const DEFAULT_DOMAIN = new URL('https://agent.huawei.com/').hostname.split('.').slice(-2).join('.');

// 合作方员工的邮箱域名（2026-11-20 反馈：5.6.65 两个考勤页都报 ERR_NAME_NOT_RESOLVED）：邮箱挂在合作方域名下，
// 但考勤、论坛、门户这些内网站点只在公司主域名下。公司电脑实测：hr.<合作方域名> 解析不到，hr.<主域名> 正常。
// 按邮箱推出这类域名时一律换成主域名；用户手填的也照此纠正（以前存下的错值不用再去设置里改）。
// 2026-11-24 反馈：子公司员工邮箱在 hisilicon.com 下，门户被拼成 w3.hisilicon.com 打不开；同样换成主域名。
const PARTNER_MAIL = new Set(['h-partners.com', 'hisilicon.com']);
function siteDomain(d) { const n = normalizeDomain(d); return n && DEFAULT_DOMAIN && PARTNER_MAIL.has(n) ? DEFAULT_DOMAIN : n; }

// 合法 JSON 但不是对象（如 null、数字）也按读不到处理，免得取字段时抛错。
function readJson(file, fallback) { try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return v && typeof v === 'object' ? v : fallback; } catch { return fallback; } }
function companyDomainOf(email) { const d = domainFromEmail(email); return d && !PUBLIC_MAIL.test(d) ? siteDomain(d) : ''; }

// 只读本机文件，不起进程，可在界面刷新时随便调。
function knownDomain(dataDir) {
  const cached = readJson(path.join(dataDir, CACHE), {});
  // 5.5.44 曾按 git 邮箱推过域名，可能推错，不再采信。
  if (siteDomain(cached.domain) && cached.from !== 'git') return { domain: siteDomain(cached.domain), from: cached.from || 'cache' };
  const email = readJson(path.join(dataDir, 'company-assistant', 'settings.json'), {}).email;
  if (companyDomainOf(email)) return { domain: companyDomainOf(email), from: 'assistant-email' };
  const forum = siteDomain(readJson(path.join(dataDir, 'company-forum', 'settings.json'), {}).domain);
  if (forum) return { domain: forum, from: 'forum-settings' };
  if (DEFAULT_DOMAIN) return { domain: DEFAULT_DOMAIN, from: 'default' };
  return { domain: '', from: '' };
}

function gitGlobalEmail() {
  try {
    const r = spawnSync('git', ['config', '--global', 'user.email'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    return r.status === 0 ? String(r.stdout || '').trim() : '';
  } catch { return ''; }
}

let pending = null;
// 本机文件找不到时再问 WeLink、git；找到就记下。同一时间只跑一次。
function resolveDomain(dataDir, { lookupEmail, gitEmail = null } = {}) {
  const known = knownDomain(dataDir);
  if (known.domain) return Promise.resolve(known);
  if (pending) return pending;
  pending = (async () => {
    const sources = [['welink', lookupEmail], ['git', gitEmail]];
    for (const [from, fn] of sources) {
      if (typeof fn !== 'function') continue;
      let email = '';
      try { const r = await fn(); email = typeof r === 'string' ? r : r?.email || ''; } catch { email = ''; }
      const domain = companyDomainOf(email);
      if (domain) {
        try { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(path.join(dataDir, CACHE), JSON.stringify({ domain, from, at: new Date().toISOString() }, null, 1)); } catch { /* 下次再找 */ }
        return { domain, from };
      }
    }
    return { domain: '', from: '' };
  })().finally(() => { pending = null; });
  return pending;
}

// w3 门户与 w3 登录单独取域名（#1092，2026-12-14）：合作方员工（邮箱在 h-partners.com 下，或工号以 84 开头）登录 w3 用的是
// 合作方站点 w3.<合作方 w3 域名>，拼成主域名登不上；考勤、论坛、hr 等其他站点照旧走 siteDomain（主域名）。
// 子公司（hisilicon.com）员工照旧走主域名。
const PARTNER_W3_MAIL = new Set(['h-partners.com']);
// 合作方 w3 域名由主域名推导：主名后加「-partners」，后缀不变（源码里不写合作方地址字面量）。
const PARTNER_W3_DOMAIN = DEFAULT_DOMAIN ? DEFAULT_DOMAIN.replace(/^([^.]+)\./, '$1-partners.') : '';
// 工号：8 位数字、以 84 开头，可带一个字母前缀（W3 账号写法，如 x8400xxxx）。复审收紧：wx/lwx 这类多字母前缀的外包号、
// 位数不对的短号不算（它们的数字段碰巧以 84 开头不代表是合作方 w3 账号）。依据：提单人「工号 84 开头」的描述 + 公司工号 8 位的惯例；
// 没有真实合作方样本核对，拿不准的是带字母前缀的写法是否也存在。
const PARTNER_STAFF_ID = /^[a-z]?84\d{6}$/i;
function isPartnerStaffId(id) { return PARTNER_STAFF_ID.test(String(id || '').trim()); }
const isPartnerW3 = d => { const n = normalizeDomain(d); return !!n && (PARTNER_W3_MAIL.has(n) || n === PARTNER_W3_DOMAIN); };
// 纯函数：给定手填域名、邮箱、工号，算出 w3 用哪个域名。
function w3Domain({ domain = '', email = '', staffId = '' } = {}) {
  if (isPartnerW3(domain) || isPartnerW3(domainFromEmail(email)) || isPartnerStaffId(staffId)) return PARTNER_W3_DOMAIN;
  return siteDomain(domain) || companyDomainOf(email) || '';
}
// 本人工号（复审 P1-3：只认当前身份，不拿历史账号覆盖）：只读本机文件、不起进程，只取账号这一个字段、不保存其他内容。
//   current  WeLink 桌面端当前登录的账号（logininfo.txt，读不到时取最近用过的 UserData 目录）——每次登录改写，最能代表现在是谁；
//   fallback welink-cli 凭证里的账号、助理记下的本人账号——可能是换号前的旧账号，只在邮箱给不出结论时参考。
// 按文件修改时间缓存（复审 P2）：界面每 20 秒查一次状态，文件没变就不重读（消息缓存可能很大）。
const staffMemo = new Map();
function statKey(file) { try { const st = fs.statSync(file); return `${st.mtimeMs}:${st.size}`; } catch { return '-'; } }
function memoRead(key, files, read) {
  const sig = files.map(statKey).join('|');
  const hit = staffMemo.get(key);
  if (hit && hit.sig === sig) return hit.value;
  const value = read();
  staffMemo.set(key, { sig, value });
  return value;
}
function headIdentity(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const m = /"identity"\s*:\s*"([^"\\]{1,40})"/.exec(buf.subarray(0, n).toString('utf8'));
    return m ? m[1].trim() : '';
  } catch { return ''; } finally { if (fd !== null) try { fs.closeSync(fd); } catch { /* 已关 */ } }
}
function knownStaffIds(dataDir, { env = process.env } = {}) {
  const WA = (() => { try { return require('./company-assistant/welink-account'); } catch { return null; } })();
  const home = env.USERPROFILE || env.HOME || '';
  const desk = require('./welink-desktop-dir').welinkDesktopDir(env);
  // 只有 logininfo.txt 算「当前身份」（第三轮复审 P1-1）：UserData 下按账号命名的目录可能是换号前留下的，降为历史参考。
  const client = !WA || !desk ? null : memoRead('client:' + desk, [path.join(desk, 'appdata', 'logininfo.txt'), path.join(desk, 'UserData')],
    () => { const c = WA.clientAccount({ env }); return c ? { account: String(c.account || '').trim(), via: c.via } : null; });
  const current = client && client.via === 'logininfo' ? client.account : '';
  const pastDesk = client && client.via !== 'logininfo' ? client.account : '';
  const cli = !WA || !home ? '' : memoRead('cli:' + home, [path.join(home, '.welink-cli', 'credentials.json')], () => String(WA.cliAccount({ env })?.account || '').trim());
  // 助理记下的本人账号：读会话目录（conversation-catalog.json）开头 4 KB 里的 identity 字段（写入时它是第一个键），
  // 不整读、不解析整份文件；消息缓存（含聊天正文）一律不读（复审 P1）。
  const catFile = path.join(dataDir, 'company-assistant', 'conversation-catalog.json');
  const cached = memoRead('cat:' + catFile, [catFile], () => headIdentity(catFile));
  return { current, fallback: [pastDesk, cli, cached].filter(Boolean) };
}
// w3 门户 / w3 登录用的域名。顺序：w3 设置里手填的（合作方邮箱域换成合作方 w3 域名）→ 上次自动回退记下的 →
// 邮箱是合作方 → 当前登录的工号（84 开头走合作方，否则不走）→ 拿不准当前是谁时：邮箱是公司邮箱（主域名 / 子公司）就听邮箱，
// 没有公司邮箱才参考命令行凭证、助理记下的账号 → 和其他站点一样的公司域名。
function knownW3Domain(dataDir, { env = process.env, ignoreAuto = false } = {}) {
  const w3 = readJson(path.join(dataDir, 'company-w3', 'settings.json'), {});
  if (normalizeDomain(w3.domain)) return { domain: w3Domain({ domain: w3.domain }), from: 'settings' };
  if (!ignoreAuto && normalizeDomain(w3.autoDomain)) return { domain: normalizeDomain(w3.autoDomain), from: w3.autoFrom || 'fallback' };
  // 第三轮复审 P1-1：助理设置里的有效公司邮箱、WeLink 桌面端 logininfo.txt 当前登录的账号算「当前身份」；
  // 旧的公司域名缓存（company-domain.json）、历史账号目录、命令行凭证、会话目录里的账号只在没有公司邮箱时才参考。
  const email = readJson(path.join(dataDir, 'company-assistant', 'settings.json'), {}).email;
  if (isPartnerW3(domainFromEmail(email))) return { domain: PARTNER_W3_DOMAIN, from: 'partner-email' };
  const ids = knownStaffIds(dataDir, { env });
  // 判定为非合作方时用的主域名（第四轮复审 P1）：有效公司邮箱直接取邮箱的公司域名（子公司已映射到主域名）；
  // 没有公司邮箱时取其他站点用的公司域名，但旧缓存里的合作方 w3 域名不算，换成主域名。
  const mainW3 = () => {
    const own = companyDomainOf(email);
    if (own) return { domain: own, from: 'assistant-email' };
    const k = knownDomain(dataDir);
    return isPartnerW3(k.domain) ? { domain: DEFAULT_DOMAIN, from: 'default' } : k;
  };
  if (ids.current) return isPartnerStaffId(ids.current) ? { domain: PARTNER_W3_DOMAIN, from: 'partner-id' } : mainW3();
  if (companyDomainOf(email)) return mainW3();
  const cached = readJson(path.join(dataDir, CACHE), {});
  if (cached.from !== 'git' && isPartnerW3(cached.domain)) return { domain: PARTNER_W3_DOMAIN, from: 'partner-email' };
  if (ids.fallback.some(isPartnerStaffId)) return { domain: PARTNER_W3_DOMAIN, from: 'partner-id' };
  return knownDomain(dataDir);
}

// 启动时查一次合作方 w3 站点（复审 P1-1/P1-2）。#3131 起，凡是自动推出、又不是主域名的都查：子公司多数没有自己的 w3 站点，
// 换算表（PARTNER_MAIL）不可能列全，没列到的后缀会拼出不存在的 w3.<后缀>。下面的「合作方站点」同指这类站点。
//   - 合作方站点解析不到、主域名门户能解析 → 记下自动回退（dns-fallback），登录中心、门户都跟着走主域名；
//   - 已有自动回退（启动 DNS 回退 dns-fallback，或门户取数时打不开记下的 fallback），合作方站点又能解析
//     → 撤掉回退，回到合作方站点；门户记下的 fallback 多是「解析得到但连不上」，所以还要 443 端口连得上才撤；
//   - 两个都解析不到（多半没连内网）不改任何东西；手填了域名的一律不动。
// 只改 autoDomain / autoFrom 两个字段，写前重读最新设置，检查期间用户保存的手填域名、开关都不丢。
// 返回 { domain, from, changed, state: 'partner-ok'|'fallback'|'both-down'|'n/a' }。
function tcpReachable(host, port = 443, timeoutMs = 5000) {
  return new Promise(resolve => {
    const sock = require('net').connect({ host, port });
    const done = ok => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}
const AUTO_FROM = new Set(['fallback', 'dns-fallback']);
function updateAuto(dataDir, auto) {
  const file = path.join(dataDir, 'company-w3', 'settings.json');
  const s = readJson(file, {});
  if (normalizeDomain(s.domain)) return false; // 手填了：不动
  if (auto) {
    if (s.autoDomain === auto.domain && s.autoFrom === auto.from) return false;
    s.autoDomain = auto.domain; s.autoFrom = auto.from;
  } else {
    if (!s.autoDomain && !s.autoFrom) return false;
    if (s.autoFrom && !AUTO_FROM.has(s.autoFrom)) return false;
    delete s.autoDomain; delete s.autoFrom;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  require('./atomic-write').writeFileAtomic(fs, file, JSON.stringify(s, null, 1));
  return true;
}
// 手填的、本来就是主域名的不查。
const canFallBack = d => !!DEFAULT_DOMAIN && !!d.domain && d.from !== 'settings' && d.domain !== DEFAULT_DOMAIN;
async function checkW3Fallback(dataDir, { env = process.env, lookup = require('dns').promises.lookup, connect = tcpReachable, lookupTimeoutMs = 5000 } = {}) {
  const derived = knownW3Domain(dataDir, { env, ignoreAuto: true });
  if (!canFallBack(derived)) return { ...knownW3Domain(dataDir, { env }), changed: false, state: 'n/a' };
  // DNS 查询带超时（复审 P2）：查不回来按解析不到处理。
  const resolves = async host => {
    let timer = null;
    try { return await Promise.race([Promise.resolve(lookup(host)).then(() => true, () => false), new Promise(settle => { timer = setTimeout(() => settle(false), lookupTimeoutMs); })]); }
    finally { clearTimeout(timer); }
  };
  const partnerHost = 'w3.' + derived.domain;
  if (await resolves(partnerHost)) {
    const before = readJson(path.join(dataDir, 'company-w3', 'settings.json'), {});
    if (before.autoFrom === 'fallback' && !(await Promise.resolve(connect(partnerHost, 443)).catch(() => false))) return { ...knownW3Domain(dataDir, { env }), changed: false, state: 'fallback' };
    const changed = updateAuto(dataDir, null);
    return { ...knownW3Domain(dataDir, { env }), changed, state: 'partner-ok' };
  }
  if (await resolves('w3.' + DEFAULT_DOMAIN)) {
    const changed = updateAuto(dataDir, { domain: DEFAULT_DOMAIN, from: 'dns-fallback' });
    return { ...knownW3Domain(dataDir, { env }), changed, state: 'fallback' };
  }
  return { ...knownW3Domain(dataDir, { env }), changed: false, state: 'both-down' };
}

// #2728：启动时还没采到合作方邮箱（判为 n/a），运行中才采到的，之前不再检查，登录窗停在解析不到的合作方站点上。
// 打开门户前补查：按「推出的 w3 域名 + 依据」记下查过的，身份或邮箱变了再查一次；没连内网（both-down）不记，下次再查。
const ensured = new Map();
function ensureW3Domain(dataDir, opts = {}) {
  const d = knownW3Domain(dataDir, { env: opts.env || process.env, ignoreAuto: true });
  if (!canFallBack(d)) return Promise.resolve(null);
  const sig = `${d.domain}|${d.from}`, hit = ensured.get(dataDir);
  if (hit && hit.sig === sig) return hit.done ? Promise.resolve(null) : hit.p;
  const entry = { sig, done: false };
  entry.p = checkW3Fallback(dataDir, opts).then(r => { entry.done = r.state !== 'both-down'; if (!entry.done && ensured.get(dataDir) === entry) ensured.delete(dataDir); return r; },
    e => { if (ensured.get(dataDir) === entry) ensured.delete(dataDir); throw e; });
  ensured.set(dataDir, entry);
  return entry.p;
}
// #2728：登录窗打开合作方 w3 站点报「解析不到」时，按同一套检查决定是否回退主域名（记成可撤销的 dns-fallback）；返回是否已回退。
async function fallbackOnUnresolved(dataDir, host, opts = {}) {
  const d = knownW3Domain(dataDir, { env: opts.env || process.env, ignoreAuto: true });
  if (!canFallBack(d) || String(host || '').toLowerCase() !== 'w3.' + d.domain) return false;
  return (await checkW3Fallback(dataDir, opts)).state === 'fallback';
}

module.exports = { checkW3Fallback, ensureW3Domain, fallbackOnUnresolved, knownDomain, resolveDomain, companyDomainOf, siteDomain, gitGlobalEmail, PUBLIC_MAIL, PARTNER_MAIL, DEFAULT_DOMAIN,
  PARTNER_W3_DOMAIN, PARTNER_W3_MAIL, isPartnerStaffId, w3Domain, knownW3Domain, knownStaffIds };
