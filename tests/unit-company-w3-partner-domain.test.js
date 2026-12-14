'use strict';
// #1092（2026-12-14）：合作方员工（邮箱在合作方邮箱域下，或工号以 84 开头）的 w3 门户与 w3 登录要走合作方 w3 站点，
// 不能拼成主域名；hr、考勤、论坛等其他站点照旧用主域名。合作方站点打不开时自动回退主域名，两个都打不开就地要 w3 地址。
// 夹具：通用示例邮箱与工号，不对应任何真人。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const D = require('../core/company-domain');
const { CompanyW3, portalUrl, failureKind } = require('../core/company-w3/service');
const PT = require('../renderer/company-assistant-portal');

const NO_ENV = {}; // 不读本机真实 WeLink 账号
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-partner-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const put = (dir, rel, obj) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), typeof obj === 'string' ? obj : JSON.stringify(obj)); };
const mail = (user, domain) => [user, domain].join('@');
const PARTNER_MAIL_DOMAIN = 'h-partners.com';
const PW3 = D.PARTNER_W3_DOMAIN; // 合作方 w3 域名，取产品常量，不写字面量
const svcOf = (dataDir, deps = {}) => new CompanyW3({ dataDir, noTimer: true, accountEnv: NO_ENV, ...deps });
const portalHost = svc => new URL(portalUrl(svc.settings().domain, {})).hostname;

test('合作方邮箱：w3 门户是合作方 w3 站点，考勤 / 论坛 / hr 仍是主域名', { skip: !D.DEFAULT_DOMAIN }, t => {
  // 合作方 w3 域名是主域名主名加「-partners」、后缀相同，且不等于主域名（防常量推导失效时用例自证通过）。
  const [head, ...rest] = D.DEFAULT_DOMAIN.split('.');
  assert.equal(PW3, [head + '-partners', ...rest].join('.'));
  assert.notEqual(PW3, D.DEFAULT_DOMAIN);
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: mail('someone', PARTNER_MAIL_DOMAIN) });
  assert.equal(portalUrl(svcOf(dir).settings().domain, {}), `https://w3.${PW3}/`);
  assert.equal(D.knownW3Domain(dir, { env: NO_ENV }).domain, PW3);
  // 其他站点不变
  assert.equal(D.knownDomain(dir).domain, D.DEFAULT_DOMAIN);
  assert.equal(D.siteDomain(PARTNER_MAIL_DOMAIN), D.DEFAULT_DOMAIN);
  assert.equal(D.companyDomainOf(mail('someone', PARTNER_MAIL_DOMAIN)), D.DEFAULT_DOMAIN);
});

test('旧版按 WeLink 邮箱记下的合作方域名缓存也认作合作方', { skip: !D.DEFAULT_DOMAIN }, t => {
  const dir = tmp(t);
  put(dir, 'company-domain.json', { domain: PARTNER_MAIL_DOMAIN, from: 'welink' });
  assert.equal(portalHost(svcOf(dir)), 'w3.' + PW3);
  assert.equal(D.knownDomain(dir).domain, D.DEFAULT_DOMAIN);
});

test('工号 84 开头（邮箱缺失或是主域名）：w3 门户同样走合作方站点', { skip: !D.DEFAULT_DOMAIN }, t => {
  assert.ok(D.isPartnerStaffId('84000001') && D.isPartnerStaffId('x84000001'));
  assert.ok(!D.isPartnerStaffId('00200002') && !D.isPartnerStaffId('x00200002'));
  // 助理记下的本人账号
  const a = tmp(t);
  put(a, 'company-assistant/conversation-catalog.json', { identity: '84000001' });
  assert.equal(portalHost(svcOf(a)), 'w3.' + PW3);
  // 邮箱是主域名 + WeLink 桌面端登录记录里的工号
  const b = tmp(t), appData = tmp(t);
  put(b, 'company-assistant/settings.json', { email: mail('someone', D.DEFAULT_DOMAIN) });
  put(appData, 'WeLink_Desktop/appdata/logininfo.txt', 'loginAccount=84000002\n');
  assert.equal(portalHost(svcOf(b, { accountEnv: { APPDATA: appData } })), 'w3.' + PW3);
  assert.equal(D.knownW3Domain(b, { env: { APPDATA: appData } }).from, 'partner-id');
});

test('主域名员工、子公司员工：w3 门户仍是主域名', { skip: !D.DEFAULT_DOMAIN }, t => {
  const a = tmp(t);
  put(a, 'company-assistant/settings.json', { email: mail('someone', D.DEFAULT_DOMAIN) });
  put(a, 'company-assistant/conversation-catalog.json', { identity: 'x00200002' });
  assert.equal(portalHost(svcOf(a)), 'w3.' + D.DEFAULT_DOMAIN);
  const b = tmp(t);
  put(b, 'company-assistant/settings.json', { email: mail('someone', 'hisilicon.com') });
  assert.equal(portalHost(svcOf(b)), 'w3.' + D.DEFAULT_DOMAIN);
  assert.equal(portalHost(svcOf(tmp(t))), 'w3.' + D.DEFAULT_DOMAIN); // 什么都没配
});

test('手填：尊重手填；手填合作方邮箱域换成合作方 w3 域名；整段 w3 地址也能存', { skip: !D.DEFAULT_DOMAIN }, t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/conversation-catalog.json', { identity: '84000001' });
  const svc = svcOf(dir);
  assert.equal(svc.setSettings({ domain: 'corp.example' }).domain, 'corp.example');
  assert.equal(svc.settings().domainFrom, 'settings');
  assert.equal(svc.setSettings({ domain: mail('someone', PARTNER_MAIL_DOMAIN) }).domain, PW3);
  assert.equal(svc.setSettings({ domain: 'https://w3.partner.example/next/index.html' }).domain, 'partner.example');
  assert.equal(portalHost(svc), 'w3.partner.example');
});

test('合作方站点解析不到：自动改用主域名再试，通了就记下，之后门户和登录都走主域名', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: mail('someone', PARTNER_MAIL_DOMAIN) });
  const urls = [];
  const svc = svcOf(dir, { edgeRun: async ({ url }) => {
    urls.push(url);
    if (url.includes(PW3)) return { ok: false, error: '页面没有打开（停在 空白页）', netError: 'ERR_NAME_NOT_RESOLVED', finalHost: 'chromewebdata' };
    return { ok: false, needsLogin: true, error: '需要登录（停在 login.x）', finalHost: 'login.' + D.DEFAULT_DOMAIN };
  } });
  const e = await svc.sync({ reason: 'manual' });
  assert.equal(urls[0], `https://w3.${PW3}/`);
  assert.equal(urls[1], `https://w3.${D.DEFAULT_DOMAIN}/`);
  assert.ok(urls.slice(1).every(u => !u.includes(PW3)), '回退后空白配置重试也打主域名');
  assert.equal(e.fellBack, D.DEFAULT_DOMAIN);
  assert.equal(svc.settings().domain, D.DEFAULT_DOMAIN);
  assert.equal(D.knownW3Domain(dir, { env: NO_ENV }).from, 'fallback');
  // 用户之后手填会盖掉自动回退
  assert.equal(svc.setSettings({ domain: 'partner.example' }).domain, 'partner.example');
});

test('两个都打不开：返回「需要用户填 w3 地址」，界面就地给输入框；填 w3 地址后保存', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/conversation-catalog.json', { identity: '84000001' });
  const svc = svcOf(dir, { edgeRun: async () => ({ ok: false, error: '页面没有打开（停在 空白页）', netError: 'ERR_NAME_NOT_RESOLVED', finalHost: 'chromewebdata' }) });
  const e = await svc.sync({ reason: 'manual' });
  assert.equal(e.needsW3Url, true);
  assert.equal(e.kind, 'w3-url');
  assert.equal(failureKind(e), 'w3-url');
  assert.deepEqual(e.triedHosts, ['w3.' + PW3, 'w3.' + D.DEFAULT_DOMAIN]);
  assert.equal(svc.settings().domain, PW3, '都不通时不记回退');
  const ui = PT.portalStatus({ st: svc.status() }, s => String(s));
  assert.match(ui.line, /data-w3-domain="w3"/);
  assert.match(ui.line, /w3p:save-domain/);
  assert.match(ui.line, /w3p:sync/);
  assert.deepEqual(PT.checkDomain('https://w3.partner.example/', { w3: true }), { domain: 'partner.example' });
  assert.ok(PT.checkDomain('w3.partner.example').error, '没开 w3 模式时仍提示不用带 w3.');
});

test('主域名员工门户打不开：不回退、不要地址，照旧报「门户页面没打开」', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  const urls = [];
  const svc = svcOf(dir, { edgeRun: async ({ url }) => { urls.push(url); return { ok: false, error: '页面没有打开（停在 空白页）', netError: 'ERR_NAME_NOT_RESOLVED' }; } });
  const e = await svc.sync({ reason: 'manual' });
  assert.equal(urls.length, 1);
  assert.equal(e.kind, 'unreachable');
});

test('启动时 DNS 检查：合作方站点解析不到、主域名能解析 → 记下回退；合作方恢复后撤销', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: mail('someone', PARTNER_MAIL_DOMAIN) });
  let partnerUp = false;
  const lookup = async host => { if (host.includes(PW3) && !partnerUp) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return { address: '10.0.0.1' }; };
  const r1 = await D.checkW3Fallback(dir, { env: NO_ENV, lookup });
  assert.equal(r1.state, 'fallback');
  assert.equal(D.knownW3Domain(dir, { env: NO_ENV }).domain, D.DEFAULT_DOMAIN);
  partnerUp = true;
  const r2 = await D.checkW3Fallback(dir, { env: NO_ENV, lookup });
  assert.equal(r2.state, 'partner-ok');
  assert.equal(D.knownW3Domain(dir, { env: NO_ENV }).domain, PW3);
  // 两个都解析不到（没连内网）：什么都不改
  const down = async () => { throw new Error('nx'); };
  assert.equal((await D.checkW3Fallback(dir, { env: NO_ENV, lookup: down })).state, 'both-down');
  assert.equal(D.knownW3Domain(dir, { env: NO_ENV }).domain, PW3);
  // 主域名员工不查
  assert.equal((await D.checkW3Fallback(tmp(t), { env: NO_ENV, lookup: down })).state, 'n/a');
});

// ---- 返工（Codex 复审 P1×3、P2）----
const partnerDown = async ({ url }) => (url.includes(PW3)
  ? { ok: false, error: '页面没有打开（停在 空白页）', netError: 'ERR_NAME_NOT_RESOLVED', finalHost: 'chromewebdata' }
  : { ok: false, needsLogin: true, error: '需要登录（停在 login.x）' });
const allUp = async () => ({ address: '10.0.0.1' });
const tcpUp = async () => true;

test('P1-1 门户自动回退后，合作方站点恢复：下次启动撤销回退、门户回到合作方站点', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: mail('someone', PARTNER_MAIL_DOMAIN) });
  await svcOf(dir, { edgeRun: partnerDown }).sync({ reason: 'manual' });
  assert.equal(D.knownW3Domain(dir, { env: NO_ENV }).domain, D.DEFAULT_DOMAIN);
  // 下次启动：合作方站点能解析、能连上
  const r = await D.checkW3Fallback(dir, { env: NO_ENV, lookup: allUp, connect: tcpUp });
  assert.equal(r.state, 'partner-ok');
  assert.equal(D.knownW3Domain(dir, { env: NO_ENV }).domain, PW3);
  const urls = [];
  await svcOf(dir, { edgeRun: async ({ url }) => { urls.push(url); return { ok: false, needsLogin: true, error: '需要登录' }; } }).sync({ reason: 'manual' });
  assert.equal(urls[0], `https://w3.${PW3}/`);
});

test('P1-1 门户自动回退后，合作方站点能解析但仍连不上：不撤销', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: mail('someone', PARTNER_MAIL_DOMAIN) });
  await svcOf(dir, { edgeRun: partnerDown }).sync({ reason: 'manual' });
  await D.checkW3Fallback(dir, { env: NO_ENV, lookup: allUp, connect: async () => false });
  assert.equal(D.knownW3Domain(dir, { env: NO_ENV }).domain, D.DEFAULT_DOMAIN);
});

test('P1-2 启动检查进行中用户改了手填域名或提醒开关：检查结束后不丢', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: mail('someone', PARTNER_MAIL_DOMAIN) });
  const svc = svcOf(dir);
  const lookup = async host => {
    if (host.includes(PW3)) { svc.setSettings({ domain: 'corp.example', remind: false }); throw new Error('nx'); }
    return { address: '10.0.0.1' };
  };
  await D.checkW3Fallback(dir, { env: NO_ENV, lookup, connect: tcpUp });
  const s = JSON.parse(fs.readFileSync(path.join(dir, 'company-w3', 'settings.json'), 'utf8'));
  assert.equal(s.domain, 'corp.example');
  assert.equal(s.remind, false);
  assert.equal(s.autoDomain, undefined, '有手填值时不写自动回退');
  // 只改了提醒开关：提醒保留，回退照写
  const dir2 = tmp(t);
  put(dir2, 'company-assistant/settings.json', { email: mail('someone', PARTNER_MAIL_DOMAIN) });
  const svc2 = svcOf(dir2);
  const lookup2 = async host => { if (host.includes(PW3)) { svc2.setSettings({ remind: false }); throw new Error('nx'); } return { address: '10.0.0.1' }; };
  await D.checkW3Fallback(dir2, { env: NO_ENV, lookup: lookup2, connect: tcpUp });
  const s2 = JSON.parse(fs.readFileSync(path.join(dir2, 'company-w3', 'settings.json'), 'utf8'));
  assert.equal(s2.remind, false);
  assert.equal(s2.autoDomain, D.DEFAULT_DOMAIN);
});

test('P1-3 历史账号不覆盖当前身份：主域名邮箱 + 缓存里有 84 旧账号 + 当前账号非 84 → 仍是主域名', { skip: !D.DEFAULT_DOMAIN }, t => {
  const dir = tmp(t), appData = tmp(t), home = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: mail('someone', D.DEFAULT_DOMAIN) });
  put(dir, 'company-assistant/conversation-catalog.json', { identity: '84000001' });
  put(home, '.welink-cli/credentials.json', { uid: '84000001' });
  put(appData, 'WeLink_Desktop/appdata/logininfo.txt', 'loginAccount=x00200002\n');
  assert.equal(portalHost(svcOf(dir, { accountEnv: { APPDATA: appData, USERPROFILE: home } })), 'w3.' + D.DEFAULT_DOMAIN);
  // 拿不准当前是谁（没有桌面端记录）：邮箱是主域名 / 子公司时，不用历史账号覆盖
  assert.equal(portalHost(svcOf(dir, { accountEnv: { USERPROFILE: home } })), 'w3.' + D.DEFAULT_DOMAIN);
  put(dir, 'company-assistant/settings.json', { email: mail('someone', 'hisilicon.com') });
  assert.equal(portalHost(svcOf(dir, { accountEnv: { USERPROFILE: home } })), 'w3.' + D.DEFAULT_DOMAIN);
  // 当前登录的就是 84 账号：走合作方
  put(appData, 'WeLink_Desktop/appdata/logininfo.txt', 'loginAccount=84000001\n');
  assert.equal(portalHost(svcOf(dir, { accountEnv: { APPDATA: appData } })), 'w3.' + PW3);
});

test('P2 合法 JSON null 不抛错；账号文件没变时一次状态查询不重复整读消息缓存', { skip: !D.DEFAULT_DOMAIN }, t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/conversation-catalog.json', 'null');
  put(dir, 'company-assistant/settings.json', 'null');
  put(dir, 'company-w3/settings.json', 'null');
  const svc = svcOf(dir);
  assert.equal(portalHost(svc), 'w3.' + D.DEFAULT_DOMAIN);
  put(dir, 'company-assistant/conversation-catalog.json', { identity: '84000001' });
  const orig = fs.readFileSync; let reads = 0;
  fs.readFileSync = function (f, ...a) { if (String(f).endsWith('conversation-catalog.json')) reads++; return orig.call(this, f, ...a); };
  try { svc.status(); svc.status(); } finally { fs.readFileSync = orig; }
  assert.ok(reads <= 1, `账号文件读了 ${reads} 次`);
  assert.equal(svc.status().settings.domain, PW3);
});

test('P2 回退时显示「正在改用主域名」这一步，并按三次读取的总预算写最长时间', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: mail('someone', PARTNER_MAIL_DOMAIN) });
  let seen = null;
  const svc = svcOf(dir, { edgeRun: async (o) => { if (!o.url.includes(PW3) && !seen) seen = svc.status(); return partnerDown(o); } });
  await svc.sync({ reason: 'manual' });
  assert.equal(seen.syncStep, 'fallback');
  const busyLine = PT.portalStatus({ st: seen }, s => String(s)).line;
  assert.match(busyLine, /合作方站点打不开，正在改用主域名/);
  assert.doesNotMatch(busyLine, /最长约 6 分钟/);
  assert.equal(svc.status().syncStep, undefined);
});

test('P2 w3 地址校验：去掉 w3. 后只剩一段（如 https://w3.com/）不算合法', () => {
  assert.ok(PT.checkDomain('https://w3.com/', { w3: true }).error);
  assert.deepEqual(PT.checkDomain('https://w3.corp.example/', { w3: true }), { domain: 'corp.example' });
});

// ---- 返工二（Antigravity 复审 P1、P2）----
test('AGY-P1 连续调 knownW3Domain 不重复读账号文件；从不整读消息缓存', { skip: !D.DEFAULT_DOMAIN }, t => {
  const dir = tmp(t), appData = tmp(t), home = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: mail('someone', D.DEFAULT_DOMAIN) });
  put(dir, 'company-assistant/message-cache.json', { version: 4, identity: '84000001', conversations: { a: { text: 'x'.repeat(2000) } } });
  put(dir, 'company-assistant/conversation-catalog.json', { identity: 'x00200002', conversations: {} });
  put(home, '.welink-cli/credentials.json', { uid: 'x00200002' });
  const env = { APPDATA: appData, USERPROFILE: home };
  D.knownW3Domain(dir, { env });
  const orig = fs.readFileSync; const hits = [];
  fs.readFileSync = function (f, ...a) { const n = String(f); if (/message-cache|conversation-catalog|logininfo|credentials/.test(n)) hits.push(path.basename(n)); return orig.call(this, f, ...a); };
  try { for (let i = 0; i < 5; i++) assert.equal(D.knownW3Domain(dir, { env }).domain, D.DEFAULT_DOMAIN); } finally { fs.readFileSync = orig; }
  assert.deepEqual(hits, [], '账号文件没变时不重读：' + hits.join(','));
  // 消息缓存（含聊天正文）一律不读
  const orig2 = fs.readFileSync; let cacheReads = 0;
  fs.readFileSync = function (f, ...a) { if (String(f).endsWith('message-cache.json')) cacheReads++; return orig2.call(this, f, ...a); };
  try { D.knownW3Domain(tmp(t), { env: {} }); D.knownW3Domain(dir, { env: {} }); } finally { fs.readFileSync = orig2; }
  assert.equal(cacheReads, 0);
});

test('AGY-P2 84 号段收紧：只认 8 位、可带一个字母前缀；外包多字母前缀和短号不算', () => {
  for (const id of ['84000001', 'x84000001', 'X84123456']) assert.ok(D.isPartnerStaffId(id), id);
  for (const id of ['wx84000001', 'lwx8400001', 'wx8412345', '840001', '8400001', '840000012', '00200002']) assert.ok(!D.isPartnerStaffId(id), id);
});

test('AGY-P2 启动 DNS 检查有超时：查不回来按「都不通」处理、不改设置', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: mail('someone', PARTNER_MAIL_DOMAIN) });
  const hang = () => new Promise(() => {});
  const t0 = Date.now();
  const r = await D.checkW3Fallback(dir, { env: NO_ENV, lookup: hang, lookupTimeoutMs: 50 });
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(r.state, 'both-down');
  assert.equal(D.knownW3Domain(dir, { env: NO_ENV }).domain, PW3);
});

test('AGY-P2 回退结果的耗时累加首次读取', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: mail('someone', PARTNER_MAIL_DOMAIN) });
  const svc = svcOf(dir, { edgeRun: async ({ url }) => (url.includes(PW3)
    ? { ok: false, error: '页面没有打开（停在 空白页）', netError: 'ERR_NAME_NOT_RESOLVED', tookMs: 30000 }
    : { ok: false, error: '页面没有打开（停在 空白页）', netError: 'ERR_NAME_NOT_RESOLVED', tookMs: 20000 }) });
  const e = await svc.sync({ reason: 'manual' });
  assert.equal(e.kind, 'w3-url');
  assert.equal(e.tookMs, 50000);
});

test('AGY-P2 w3 地址输入：提示写明 w3. 开头；不是 w3. 开头的完整主机不拼成 w3.<主机>', () => {
  assert.ok(PT.checkDomain('https://portal.corp.example/', { w3: true }).error);
  assert.deepEqual(PT.checkDomain('a.b.example', { w3: true }), { domain: 'a.b.example' }); // 第三轮：合法的多级裸域名放行
  assert.ok(PT.checkDomain('https://a.b.example/', { w3: true }).error);
  assert.deepEqual(PT.checkDomain('corp.example', { w3: true }), { domain: 'corp.example' });
  assert.deepEqual(PT.checkDomain('W3.Corp.Example', { w3: true }), { domain: 'corp.example' });
  const line = PT.portalStatus({ st: { lastResult: { ok: false, kind: 'w3-url', needsW3Url: true, triedHosts: ['w3.a.example'] } } }, x => String(x)).line;
  assert.match(line, /w3\. 开头的地址或公司域名/);
});

// ---- 返工三（Codex 第三轮复核 P1×2、P2）----
test('R3-P1-1 主域名邮箱 + 旧的合作方域名缓存 → 仍是主域名（旧缓存排在有效公司邮箱之后）', { skip: !D.DEFAULT_DOMAIN }, t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: mail('someone', D.DEFAULT_DOMAIN) });
  put(dir, 'company-domain.json', { domain: PARTNER_MAIL_DOMAIN, from: 'welink' });
  assert.equal(D.knownW3Domain(dir, { env: NO_ENV }).domain, D.DEFAULT_DOMAIN);
  // 没有公司邮箱时旧缓存仍作参考
  const dir2 = tmp(t);
  put(dir2, 'company-domain.json', { domain: PARTNER_MAIL_DOMAIN, from: 'welink' });
  assert.equal(D.knownW3Domain(dir2, { env: NO_ENV }).domain, PW3);
});

test('R3-P1-1 主域名邮箱 + 没有 logininfo + 历史 84 目录 → 仍是主域名；只有 logininfo 算当前身份', { skip: !D.DEFAULT_DOMAIN }, t => {
  const dir = tmp(t), appData = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: mail('someone', D.DEFAULT_DOMAIN) });
  put(appData, 'WeLink_Desktop/UserData/84000001/user.db', 'x');
  const env = { APPDATA: appData };
  assert.equal(D.knownW3Domain(dir, { env }).domain, D.DEFAULT_DOMAIN);
  // 子公司邮箱同理
  const dir2 = tmp(t);
  put(dir2, 'company-assistant/settings.json', { email: mail('someone', 'hisilicon.com') });
  assert.equal(D.knownW3Domain(dir2, { env }).domain, D.DEFAULT_DOMAIN);
  // 没有公司邮箱时历史目录仍作参考
  assert.equal(D.knownW3Domain(tmp(t), { env }).domain, PW3);
});

test('R3-P1-2 回退主域名后：三次访问依次是合作方、主域名、主域名（空白配置），readyUrl 跟着地址走', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: mail('someone', PARTNER_MAIL_DOMAIN) });
  const calls = [];
  const svc = svcOf(dir, { edgeRun: async (o) => { calls.push({ url: o.url, ready: String(o.readyUrl), blank: o.copyLoginState === false, step: svc.status().syncStep }); return partnerDown(o); } });
  await svc.sync({ reason: 'manual' });
  const main = `https://w3.${D.DEFAULT_DOMAIN}/`;
  assert.deepEqual(calls.map(c => c.url), [`https://w3.${PW3}/`, main, main]);
  assert.deepEqual(calls.map(c => c.blank), [false, false, true]);
  assert.ok(calls[2].ready.includes(D.DEFAULT_DOMAIN.replace(/\./g, '\\.')) && !calls[2].ready.includes('partners'));
  assert.deepEqual(calls.map(c => c.step), [undefined, 'fallback', 'blank']);
});

test('R3-P2 等待提示按阶段显示、不承诺总上限；空白配置成功时耗时累加前两次', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const esc = x => String(x);
  const st = step => ({ syncing: true, syncStep: step, settings: { domain: PW3 }, lastResult: null });
  assert.match(PT.portalStatus({ st: st('fallback') }, esc).line, /合作方站点打不开，正在改用主域名/);
  assert.match(PT.portalStatus({ st: st('blank') }, esc).line, /正在不带登录状态再试/);
  for (const line of [PT.portalStatus({ st: st(undefined) }, esc).line, PT.portalStatus({ st: { ...st(undefined), syncing: false }, busy: { kind: 'relogin', at: 0 } }, esc).line])
    assert.doesNotMatch(line, /最长约 (6 分钟|2 分 45 秒)/);
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: mail('someone', PARTNER_MAIL_DOMAIN) });
  const svc = svcOf(dir, { edgeRun: async (o) => {
    if (o.url.includes(PW3)) return { ok: false, error: '页面没有打开（停在 空白页）', netError: 'ERR_NAME_NOT_RESOLVED', tookMs: 30000 };
    if (o.copyLoginState === false) return { ok: false, needsLogin: true, error: '需要登录', tookMs: 15000 };
    return { ok: false, needsLogin: true, error: '需要登录', tookMs: 20000 };
  } });
  const e = await svc.sync({ reason: 'manual' });
  assert.equal(e.tookMs, 65000);
});

// ---- 返工四（Codex 第四轮复核 P1、P2）----
test('R4-P1 有效公司邮箱 / 当前非 84 账号：旧缓存是哪种合作方域名都不起作用', { skip: !D.DEFAULT_DOMAIN }, t => {
  for (const cachedDomain of [PARTNER_MAIL_DOMAIN, PW3]) {
    for (const emailDomain of [D.DEFAULT_DOMAIN, 'hisilicon.com']) {
      const dir = tmp(t);
      put(dir, 'company-assistant/settings.json', { email: mail('someone', emailDomain) });
      put(dir, 'company-domain.json', { domain: cachedDomain, from: 'welink' });
      assert.equal(D.knownW3Domain(dir, { env: NO_ENV }).domain, D.DEFAULT_DOMAIN, `${emailDomain} 邮箱 + ${cachedDomain} 缓存`);
      // 加上当前登录账号不是 84
      const appData = tmp(t);
      put(appData, 'WeLink_Desktop/appdata/logininfo.txt', 'loginAccount=x00200002\n');
      assert.equal(D.knownW3Domain(dir, { env: { APPDATA: appData } }).domain, D.DEFAULT_DOMAIN, `${emailDomain} 邮箱 + ${cachedDomain} 缓存 + 当前非 84`);
    }
    // 没有邮箱、当前账号不是 84：旧合作方缓存也不起作用
    const dir = tmp(t), appData = tmp(t);
    put(dir, 'company-domain.json', { domain: cachedDomain, from: 'welink' });
    put(appData, 'WeLink_Desktop/appdata/logininfo.txt', 'loginAccount=x00200002\n');
    assert.equal(D.knownW3Domain(dir, { env: { APPDATA: appData } }).domain, D.DEFAULT_DOMAIN, `无邮箱 + ${cachedDomain} 缓存 + 当前非 84`);
  }
});

test('R4-P2 回退主域名后空白配置读成功：结果成功，耗时累加三次', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: mail('someone', PARTNER_MAIL_DOMAIN) });
  const value = { login: true, me: { uid: 'u1', name: '某人', deptCode: '012345', area: 'Shanghai' }, todo: { count: 0, apps: [] }, apply: { apps: [] }, task: { count: 0 }, docs: {} };
  const svc = svcOf(dir, { edgeRun: async (o) => {
    if (o.url.includes(PW3)) return { ok: false, error: '页面没有打开（停在 空白页）', netError: 'ERR_NAME_NOT_RESOLVED', tookMs: 30000 };
    if (o.copyLoginState === false) return { ok: true, value, tookMs: 15000 };
    return { ok: false, needsLogin: true, error: '需要登录', tookMs: 20000 };
  } });
  const e = await svc.sync({ reason: 'manual' });
  assert.equal(e.ok, true);
  assert.equal(e.via, 'edge-blank');
  assert.equal(e.fellBack, D.DEFAULT_DOMAIN);
  assert.equal(e.tookMs, 65000);
});
