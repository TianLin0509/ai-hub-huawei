'use strict';
// 社区第二阶段基座（2026-11-29）：绿区匿名心跳 → 群机器人 → 收件机拉取合并；以及第一阶段真机联调带回的 3 处加固。
// 覆盖：信封编解码与防篡改/超长、机器人地址白名单（防 SSRF）、按安装编号分桶、收件配置 401 时借登录读、
// 上行节流/持久化/限流退避/关开关即停、收件机增量游标（BigInt 翻页/未登录不丢游标/暂停即停/过期消息过滤）、
// 「已连上内源但没读到榜单」文案、绿区 10 分钟内刷新免重复试收件机。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const schema = require('../core/community/schema');
const env = require('../core/community/pulse-envelope');
const { createWebhookUplink, BACKOFF_MIN_MS, BACKOFF_MAX_MS } = require('../core/community/webhook-uplink');
const C = require('../core/community/client');
const { createReceiverAddress, cacheFile } = require('../core/feedback-receiver-address');
const { createOpenxReceiverReader } = require('../main/openx-login-board');
const { viewModel } = require('../renderer/community-page');

const MIN = 60 * 1000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 10, 25, 2, 0, 0);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-uplink-'));
const iidOf = n => n.toString(16).padStart(32, '0');
const pulseOf = (n, extra = {}) => schema.sanitizePulse({ v: 1, iid: iidOf(n), ed: 'member', ver: '5.6.157', nick: 'u' + n, pet: 'cat', lv: 10, ach: 3, wxp: 100, wtok: 5000, streak: 2, act: 1, days7: 3, ...extra });
// 测试里的机器人主机：单测显式传入，不依赖真实配置。
const HOST = 'open.welink.examplecloud.test';
const hook = (tok, extra = '') => `https://${HOST}${env.WEBHOOK_PATH}?token=${tok}${extra}`;

// ---------------- 信封 ----------------
test('信封：编码只含白名单字段、≤2048 字节；解码严格清洗，非协议/篡改/超长一律 null', () => {
  const p = pulseOf(1);
  const text = env.encodePulseMessage({ ...p, name: '真名', employeeId: 'x123', ip: '10.0.0.1', prompt: '对话' });
  assert.ok(text.startsWith(env.PULSE_TAG + '\n'));
  assert.ok(Buffer.byteLength(text) <= env.MAX_MESSAGE_BYTES);
  assert.ok(!/真名|x123|10\.0\.0\.1|对话/.test(text), '白名单外字段不出现在消息里');
  assert.deepEqual(env.decodePulseMessage(text), p);
  // 回车换行、首尾空白也能读
  assert.deepEqual(env.decodePulseMessage('  ' + text.replace('\n', '\r\n') + '\n'), p);
  // 篡改：多塞字段被丢、数值被钳
  const forged = `${env.PULSE_TAG}\n${JSON.stringify({ ...p, lv: 99999, evil: '<script>', name: '张三' })}`;
  const d = env.decodePulseMessage(forged);
  assert.equal(d.lv, schema.MAX_LEVEL);
  assert.ok(!('evil' in d) && !('name' in d));
  // 非法
  assert.equal(env.decodePulseMessage('大家好'), null);
  assert.equal(env.decodePulseMessage(`#community-pulse v2\n${JSON.stringify(p)}`), null, '版本标记不对');
  assert.equal(env.decodePulseMessage(`${env.PULSE_TAG}\n{bad json`), null);
  assert.equal(env.decodePulseMessage(`${env.PULSE_TAG}\n${JSON.stringify({ ...p, iid: 'zz' })}`), null, '编号不合格');
  assert.equal(env.decodePulseMessage(`${env.PULSE_TAG}\n${JSON.stringify({ ...p, v: 2 })}`), null, '心跳版本不对');
  assert.equal(env.decodePulseMessage(`${env.PULSE_TAG}\n[1,2]`), null);
  assert.equal(env.decodePulseMessage(`${env.PULSE_TAG}\n${JSON.stringify({ ...p, pad: 'x'.repeat(3000) })}`), null, '超长整条丢弃');
  assert.equal(env.decodePulseMessage(null), null);
  assert.equal(env.decodePulseMessage({ text: 'x' }), null);
  assert.equal(env.encodePulseMessage({ iid: 'bad' }), '');
});

test('机器人请求体：官方字段 messageType/content.text/timeStamp/uuid', () => {
  const body = env.buildWebhookBody(pulseOf(2), { now: () => T0, uuid: () => 'u-1' });
  assert.deepEqual(Object.keys(body).sort(), ['content', 'messageType', 'timeStamp', 'uuid']);
  assert.equal(body.messageType, 'text');
  assert.equal(body.timeStamp, T0);
  assert.equal(body.uuid, 'u-1');
  assert.deepEqual(env.decodePulseMessage(body.content.text), pulseOf(2));
  assert.equal(env.buildWebhookBody({ iid: 'x' }), null);
});

test('机器人地址白名单：只认 https + 精确主机 + 精确路径 + 非空 token，防 SSRF；去重后最多 15 个', () => {
  const o = { allowedHost: HOST };
  assert.equal(env.cleanWebhookUrl(hook('abc'), o), hook('abc'));
  assert.equal(env.cleanWebhookUrl(hook('abc', '&channel=standard'), o), hook('abc', '&channel=standard'));
  for (const bad of [
    `http://${HOST}${env.WEBHOOK_PATH}?token=a`,                       // 不是 https
    `https://${HOST}.evil.test${env.WEBHOOK_PATH}?token=a`,            // 后缀拼接
    `https://evil.test${env.WEBHOOK_PATH}?token=a&h=${HOST}`,          // 主机不对
    `https://x.${HOST}${env.WEBHOOK_PATH}?token=a`,                    // 子域也不认
    `https://u:p@${HOST}${env.WEBHOOK_PATH}?token=a`,                  // 带账号
    `https://${HOST}:8443${env.WEBHOOK_PATH}?token=a`,                 // 非默认端口
    `https://${HOST}${env.WEBHOOK_PATH}?token=a#x`,                    // 带锚点
    `https://${HOST}${env.WEBHOOK_PATH}/../admin?token=a`,             // 路径不精确（规范化后也不对）
    `https://${HOST}/api/werobot/v1/webhook/send2?token=a`,
    `https://${HOST}${env.WEBHOOK_PATH}`,                              // 没 token
    `https://${HOST}${env.WEBHOOK_PATH}?token=`,                       // 空 token
    `https://127.0.0.1${env.WEBHOOK_PATH}?token=a`,
    'javascript:alert(1)', 42, null, {},
  ]) assert.equal(env.cleanWebhookUrl(bad, o), '', String(bad));
  assert.equal(env.cleanWebhookUrl(hook('a'), { allowedHost: '' }), '', '没有白名单主机一律不认');
  const many = Array.from({ length: 30 }, (_, i) => hook('t' + (i % 20)));
  const clean = env.cleanPulseWebhooks([...many, 'bad'], o);
  assert.equal(clean.length, env.MAX_WEBHOOKS);
  assert.equal(new Set(clean).size, clean.length);
  assert.deepEqual(env.cleanPulseWebhooks('x', o), []);
  // 默认主机由内源站点主域推出（代码里不写公司名）：形如 open.welink.<主域首段>cloud.com
  assert.match(env.defaultWebhookHost(), /^open\.welink\.[a-z0-9-]+cloud\.com$/);
});

test('分桶：同一安装编号总是同一个机器人；3000 台分到 5 个机器人大致均匀', () => {
  const urls = [1, 2, 3, 4, 5].map(i => hook('k' + i));
  assert.equal(env.pickWebhook(urls, iidOf(7)), env.pickWebhook(urls, iidOf(7)));
  assert.equal(env.pickWebhook([], iidOf(7)), '');
  const counts = new Map();
  for (let i = 0; i < 3000; i++) { const u = env.pickWebhook(urls, require('node:crypto').randomBytes(16).toString('hex')); counts.set(u, (counts.get(u) || 0) + 1); }
  assert.equal(counts.size, 5);
  for (const n of counts.values()) assert.ok(n > 450 && n < 750, `每个机器人 ${n} 台，应接近 600`);
});

// ---------------- 收件配置：401 时借登录读 ----------------
const CFG = { api: 'https://openx.example.invalid/api/', projectId: 1, fileSite: 'https://openx.example.invalid/', boardReleaseId: 0 };
const auth401 = async () => ({ status: 200, ok: true, text: async () => JSON.stringify({ code: 401, message: '登陆状态过期或未登陆' }) });

test('收件配置：匿名读内源全 401 → 后台借登录读 feedback-receiver.json，写缓存（含 boardReleaseId 与 pulseWebhooks），不拖住本轮', async t => {
  const dir = tmp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const realHook = `https://${env.defaultWebhookHost()}${env.WEBHOOK_PATH}?token=t1`;
  let clock = T0, calls = 0, release = null;
  const gate = new Promise(r => { release = r; });
  const readViaLogin = async () => { calls += 1; await gate; return { ok: true, json: { urls: ['http://10.1.2.3:18767', 'http://8.8.8.8:1'], boardReleaseId: 4321, pulseWebhooks: [realHook, 'https://evil.test/x?token=1'] } }; };
  const a = createReceiverAddress({ dataDir: dir, fetchImpl: auth401, config: CFG, now: () => clock, readViaLogin });
  const r1 = await a.resolve();
  assert.equal(r1.openxReachable, true);
  assert.match(r1.reason, /要求登录/);
  assert.deepEqual(r1.urls, [], '本轮照旧用缓存（还没有），不等借登录');
  assert.equal(calls, 1);
  release();
  assert.deepEqual(await a._loginPending(), { ok: true });
  const cache = JSON.parse(fs.readFileSync(cacheFile(dir), 'utf8'));
  assert.deepEqual(cache.urls, ['http://10.1.2.3:18767'], '公网地址被清洗掉');
  assert.equal(cache.boardReleaseId, 4321);
  assert.deepEqual(cache.pulseWebhooks, [realHook], '白名单外的机器人地址被丢掉');
  const r2 = await a.resolve();
  assert.equal(r2.via, 'login');
  assert.deepEqual(r2.pulseWebhooks, [realHook]);
  // 缓存 12 小时内刷新过：强制重查也不再借登录
  clock += 2 * HOUR;
  await a.resolve({ force: true });
  assert.equal(a._loginPending(), null);
  assert.equal(calls, 1);
});

test('收件配置：借登录失败后 1 小时冷却；内源连不上（离线）根本不借', async t => {
  const dir = tmp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = T0, calls = 0;
  const a = createReceiverAddress({ dataDir: dir, fetchImpl: auth401, config: CFG, now: () => clock, readViaLogin: async () => { calls += 1; return { ok: false, error: '没口令' }; } });
  await a.resolve(); await a._loginPending();
  assert.equal(calls, 1);
  clock += 30 * MIN; await a.resolve({ force: true });
  assert.equal(calls, 1, '冷却中');
  clock += 31 * MIN; await a.resolve({ force: true }); await a._loginPending();
  assert.equal(calls, 2);
  const off = createReceiverAddress({ dataDir: tmp(), config: CFG, now: () => clock, fetchImpl: async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } }); },
    readViaLogin: async () => { calls += 100; return { ok: false }; } });
  const r = await off.resolve();
  assert.equal(r.openxReachable, false);
  assert.equal(off._loginPending(), null);
  assert.equal(calls, 2);
});

test('借登录读收件配置（主进程）：带口令查列表 → 详情 → 附件（附件匿名 401 再带口令）；失败冷却、并发共用一次', async () => {
  const site = 'https://openx.example.invalid/';
  const seen = [];
  const cred = {
    fetchJson: async (_f, url) => {
      seen.push(url);
      if (/by_project_id/.test(url)) return { ok: true, data: { records: [{ id: 3, version: 'v1' }, { id: 9, version: 'feedback-receiver', releaseTime: '2026-11-28' }] } };
      if (/by_id\?id=9/.test(url)) return { ok: true, data: { binaryPackages: [{ originalFileName: 'evil.json', url: site + 'e' }, { originalFileName: 'feedback-receiver.json', url: site + 'files/fr.json' }] } };
      return { ok: false, reason: 'x' };
    },
    getToken: async () => 'tok',
  };
  const fileCalls = [];
  const fetchImpl = async (url, init) => {
    fileCalls.push({ url, auth: (init.headers || {}).Authorization || '' });
    if (!(init.headers || {}).Authorization) return { status: 401, ok: false, text: async () => '{"code":401}' };
    return { status: 200, ok: true, text: async () => JSON.stringify({ urls: ['http://10.0.0.9:18767'], boardReleaseId: 5 }) };
  };
  let clock = T0;
  const read = createOpenxReceiverReader({ env: { AI_HUB_OPENX_LOGIN_BOARD: '1' }, apiUrl: CFG.api, projectId: 1, fileSite: site, credential: cred, fetchImpl, now: () => clock, logger: {} });
  const [r, r2] = await Promise.all([read(), read()]);
  assert.deepEqual(r, { ok: true, json: { urls: ['http://10.0.0.9:18767'], boardReleaseId: 5 } });
  assert.equal(r2, r, '并发共用一次');
  assert.equal(seen.filter(u => /by_project_id/.test(u)).length, 1);
  assert.deepEqual(fileCalls.map(c => c.auth), ['', 'Bearer tok'], '附件先匿名，被要求登录再带口令');
  assert.ok(fileCalls.every(c => c.url === site + 'files/fr.json'));
  // 失败：10 分钟冷却
  const bad = createOpenxReceiverReader({ env: { AI_HUB_OPENX_LOGIN_BOARD: '1' }, apiUrl: CFG.api, projectId: 1, fileSite: site, now: () => clock, logger: {},
    credential: { fetchJson: async () => ({ ok: false, noToken: true }), getToken: async () => null }, fetchImpl });
  assert.equal((await bad()).ok, false);
  assert.match((await bad()).error, /冷却/);
  // 关掉借登录：直接不读
  const offR = createOpenxReceiverReader({ env: { AI_HUB_OPENX_LOGIN_BOARD: '0' }, credential: cred, fetchImpl });
  assert.equal((await offR()).ok, false);
  // 附件不在内源站点：不取
  const evil = createOpenxReceiverReader({ env: { AI_HUB_OPENX_LOGIN_BOARD: '1' }, apiUrl: CFG.api, projectId: 1, fileSite: site, logger: {}, fetchImpl,
    credential: { ...cred, fetchJson: async (_f, url) => (/by_project_id/.test(url) ? { ok: true, data: { records: [{ id: 9, version: 'feedback-receiver' }] } } : { ok: true, data: { binaryPackages: [{ originalFileName: 'feedback-receiver.json', url: 'https://evil.test/fr.json' }] } }) } });
  assert.equal((await evil()).ok, false);
});

// ---------------- 绿区上行器 ----------------
function hookServer() {
  const calls = [];
  let reply = () => ({ status: 200, body: { code: '0', message: 'ok' } });
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const r = reply(url, init);
    if (r.hang) return new Promise((_res, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted'))));
    if (r.throw) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ETIMEDOUT' } });
    return { status: r.status, ok: r.status >= 200 && r.status < 300, text: async () => JSON.stringify(r.body || {}) };
  };
  return { calls, fetchImpl, setReply: f => { reply = f; } };
}

test('上行：首次错峰、之后按间隔；上次发出时间落盘，重启不重复轰炸', async t => {
  const dir = tmp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'community', 'webhook-uplink.json');
  const srv = hookServer();
  let clock = T0;
  const mk = () => createWebhookUplink({ stateFile, fetchImpl: srv.fetchImpl, now: () => clock, firstDelayMs: 10 * MIN, periodMs: 2 * HOUR, logger: {} });
  const hooks = [hook('a'), hook('b')];
  let u = mk();
  assert.equal((await u.maybeSend(pulseOf(1), hooks)).reason, 'not-due', '刚开机不发');
  clock += 10 * MIN;
  assert.deepEqual(await u.maybeSend(pulseOf(1), hooks), { sent: true });
  assert.equal(srv.calls.length, 1);
  assert.equal(srv.calls[0].url, env.pickWebhook(hooks, iidOf(1)));
  assert.deepEqual(env.decodePulseMessage(srv.calls[0].body.content.text), pulseOf(1));
  assert.equal(u.hasSent(), true);
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['backoffUntil', 'lastSentAt'], '只记时间，不记任何内容');
  clock += 30 * MIN;
  assert.equal((await u.maybeSend(pulseOf(1), hooks)).reason, 'not-due');
  // 频繁重启：每次新实例都读到上次发出时间，间隔不到就不发
  for (let i = 0; i < 5; i++) { clock += 5 * MIN; u = mk(); await u.maybeSend(pulseOf(1), hooks); }
  assert.equal(srv.calls.length, 1, '重启 5 次也没多发');
  clock = T0 + 10 * MIN + 2 * HOUR + 1; u = mk();
  assert.equal((await u.maybeSend(pulseOf(1), hooks)).reason, 'not-due', '重启后先等本次的随机首发时刻');
  clock += 10 * MIN;
  assert.deepEqual(await u.maybeSend(pulseOf(1), hooks), { sent: true });
  assert.equal(srv.calls.length, 2);
  // 没配置机器人：什么都不做
  assert.equal((await u.maybeSend(pulseOf(1), [])).reason, 'no-webhooks');
});

test('上行：正式节奏默认值——首次 5–45 分钟、之后 2–3 小时 ±15 分钟', async () => {
  const srv = hookServer();
  let clock = T0;
  for (const r of [0, 0.5, 0.999]) {
    const u = createWebhookUplink({ fetchImpl: srv.fetchImpl, now: () => clock, random: () => r, logger: {} });
    const due = u.status().dueAt - clock;
    assert.ok(due >= 5 * MIN && due <= 45 * MIN, `首次 ${due / MIN} 分钟`);
  }
  const u = createWebhookUplink({ fetchImpl: srv.fetchImpl, now: () => clock, random: () => 0.999, logger: {} });
  clock += 46 * MIN;
  assert.equal((await u.maybeSend(pulseOf(1), [hook('a')])).sent, true);
  const gap = u.status().dueAt - clock;
  assert.ok(gap >= 105 * MIN && gap <= 195 * MIN, `间隔 ${gap / MIN} 分钟`);
});

test('上行：429 / 限流码 / 网络失败静默退避（15 分钟起翻倍，最长 6 小时），成功后清零', async () => {
  const srv = hookServer();
  let clock = T0;
  const u = createWebhookUplink({ fetchImpl: srv.fetchImpl, now: () => clock, firstDelayMs: 1, periodMs: 2 * HOUR, logger: {} });
  clock += 1;
  srv.setReply(() => ({ status: 429 }));
  let r = await u.maybeSend(pulseOf(1), [hook('a')]);
  assert.equal(r.reason, 'limited');
  assert.equal(r.retryInMs, BACKOFF_MIN_MS);
  clock += 10 * MIN;
  assert.equal((await u.maybeSend(pulseOf(1), [hook('a')])).reason, 'backoff');
  clock += 6 * MIN;
  srv.setReply(() => ({ status: 200, body: { code: '48503', message: 'x' } }));
  r = await u.maybeSend(pulseOf(1), [hook('a')]);
  assert.equal(r.reason, 'limited');
  assert.equal(r.retryInMs, 2 * BACKOFF_MIN_MS);
  srv.setReply(() => ({ throw: true }));
  for (let i = 0; i < 8; i++) { clock += BACKOFF_MAX_MS; r = await u.maybeSend(pulseOf(1), [hook('a')]); }
  assert.equal(r.reason, 'failed');
  assert.equal(r.retryInMs, BACKOFF_MAX_MS, '封顶 6 小时');
  srv.setReply(() => ({ status: 200, body: { message: '请求过于频繁' } }));
  clock += BACKOFF_MAX_MS;
  assert.equal((await u.maybeSend(pulseOf(1), [hook('a')])).reason, 'limited', '频控提示文字也算限流');
  srv.setReply(() => ({ status: 200, body: { code: '0' } }));
  clock += BACKOFF_MAX_MS;
  assert.equal((await u.maybeSend(pulseOf(1), [hook('a')])).sent, true);
  assert.equal(u.status().fails, 0);
  assert.equal(u.status().backoffUntil, 0);
});

test('上行：关开关立即中止在途请求、不改节流状态；开关关着不发', async () => {
  const srv = hookServer();
  let clock = T0, allowed = true;
  const u = createWebhookUplink({ fetchImpl: srv.fetchImpl, now: () => clock, firstDelayMs: 1, isAllowed: () => allowed, logger: {} });
  clock += 1;
  srv.setReply(() => ({ hang: true }));
  const p = u.maybeSend(pulseOf(1), [hook('a')]);
  await new Promise(r => setImmediate(r));
  allowed = false; u.abort();
  assert.deepEqual(await p, { sent: false, reason: 'aborted' });
  assert.equal(u.status().backoffUntil, 0, '中止不算失败、不退避');
  assert.equal((await u.maybeSend(pulseOf(1), [hook('a')])).reason, 'disabled');
});

// ---------------- 发送端接线：隔离时上行、文案、10 分钟免重复试收件机 ----------------
const BOARD = { boards: { level: [{ rank: 1, nick: 'x', lv: 3 }] }, online: 7, at: T0 };
function greenClient({ hooks = [hook('a')], uplink = null, bbOk = true, urls = ['http://10.9.9.9:18767'], enabled = () => true, clock } = {}) {
  const calls = { receiver: 0, bb: 0, up: [] };
  const fake = uplink || { sent: false, maybeSend: async (p, h) => { calls.up.push({ p, h }); fake.sent = true; return { sent: true }; }, abort: () => { calls.aborted = (calls.aborted || 0) + 1; }, hasSent: () => fake.sent };
  const client = C.createCommunityClient({
    now: () => clock.t, isEnabled: enabled, buildPayload: () => pulseOf(1), timeoutMs: 30,
    receiverAddress: { resolve: async () => ({ urls, boardReleaseId: 11, openxReachable: true, pulseWebhooks: hooks }) },
    fetchImpl: async () => { calls.receiver += 1; throw Object.assign(new Error('fetch failed'), { cause: { code: 'ETIMEDOUT' } }); },
    readBlackboard: async () => { calls.bb += 1; return bbOk ? { ok: true, board: BOARD } : { ok: false }; },
    webhookUplink: fake,
  });
  return { client, calls, fake };
}

test('发送端：连不到收件机 → 读黑板点亮榜单 + 经机器人上报；上报过后文案换成「将定时汇总」', async () => {
  const clock = { t: T0 };
  const { client, calls } = greenClient({ clock });
  const r = await client.pulse();
  assert.equal(r.state, 'ok');
  assert.equal(r.boardReadOnly, true);
  assert.deepEqual(r.uplink, { sent: true });
  assert.equal(calls.up.length, 1);
  assert.deepEqual(calls.up[0].h, [hook('a')]);
  assert.equal(client.status().note, C.STATE_TEXT.boardUplink);
  const b = await client.getBoard({ cachedOnly: true });
  assert.equal(b.uplinked, true);
  assert.equal(b.note, C.STATE_TEXT.boardUplink);
  assert.equal(viewModel(b).line, C.STATE_TEXT.boardUplink);
  // 没有收件地址但内源通畅：同样上报
  const g2 = greenClient({ clock, urls: [] });
  await g2.client.pulse();
  assert.equal(g2.calls.up.length, 1);
});

test('发送端：没下发机器人 → 不上报，文案保持原「只读」；关开关 / 刹车时中止上行器', async () => {
  const clock = { t: T0 };
  const { client, calls } = greenClient({ clock, hooks: [] });
  const r = await client.pulse();
  assert.equal(r.state, 'ok');
  assert.equal(r.uplink, undefined);
  assert.equal(calls.up.length, 0);
  assert.equal(client.status().note, C.STATE_TEXT.boardReadOnly);
  const b = await client.getBoard({ cachedOnly: true });
  assert.equal(b.uplinked, undefined);
  assert.equal(viewModel(b).line, C.STATE_TEXT.boardReadOnly);
  client.setEnabled(false);
  assert.ok(calls.aborted >= 1, '关开关同时中止上行器');
  let on = false;
  const off = greenClient({ clock, enabled: () => on });
  await off.client.pulse();
  assert.equal(off.calls.up.length, 0, '开关关着不上报');
});

test('发送端：没有收件地址、内源连得上、黑板没读到且没旧榜单 → offline + 登录引导（不再误报「仅在公司内网」）', async () => {
  const clock = { t: T0 };
  const { client } = greenClient({ clock, urls: [], bbOk: false, hooks: [] });
  const b = await client.getBoard({ force: true });
  assert.equal(b.state, 'offline');
  assert.equal(b.openxNoBoard, true);
  assert.equal(b.note, C.STATE_TEXT.openxNoBoard);
  const vm = viewModel(b);
  assert.equal(vm.showData, false);
  assert.equal(vm.line, C.STATE_TEXT.openxNoBoard);
  const p = await client.pulse();
  assert.equal(p.state, 'offline');
  assert.equal(p.openxNoBoard, true);
  // 英文词典有这两句
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'core', 'i18n', 'locales', 'en', 'community.json'), 'utf8'));
  assert.ok(en[C.STATE_TEXT.openxNoBoard]);
  assert.ok(en[C.STATE_TEXT.boardUplink]);
  // 内源也连不上：仍是「仅在公司内网可用」
  const out = C.createCommunityClient({ now: () => clock.t, buildPayload: () => pulseOf(1), receiverAddress: { resolve: async () => ({ urls: [], openxReachable: false }) } });
  assert.equal((await out.getBoard()).state, 'outside');
});

test('发送端：10 分钟内判定过隔离且黑板读到 → 自动刷新直接读黑板；手动刷新（force）、过了 10 分钟、每小时心跳照样先试收件机', async () => {
  const clock = { t: T0 };
  const OLD = { ...BOARD, at: T0 - 30 * MIN };   // 让 10 分钟榜单缓存已过期，才会真的去取
  let rc = 0, bc = 0, bbOk = true;
  const client = C.createCommunityClient({ now: () => clock.t, buildPayload: () => pulseOf(1), timeoutMs: 30,
    receiverAddress: { resolve: async () => ({ urls: ['http://10.9.9.9:1'], openxReachable: true }) },
    fetchImpl: async () => { rc += 1; throw new Error('fetch failed'); },
    readBlackboard: async () => { bc += 1; return bbOk ? { ok: true, board: OLD } : { ok: false }; } });
  await client.pulse();
  assert.deepEqual([rc, bc], [1, 1]);
  clock.t += 3 * MIN;
  const b = await client.getBoard();
  assert.equal(b.boardReadOnly, true);
  assert.deepEqual([rc, bc], [1, 2], '自动刷新没再试收件机');
  await client.getBoard({ force: true });
  assert.deepEqual([rc, bc], [2, 3], '手动刷新先试一次收件机');
  await client.pulse();
  assert.equal(rc, 3, '心跳照样先试收件机');
  clock.t += C.ISOLATED_SKIP_MS + 1;
  await client.getBoard();
  assert.equal(rc, 4, '超过 10 分钟重新试收件机');
  // 窗口内黑板这次读不到：照常回落去试收件机，且不重复读黑板
  await client.pulse();
  const [r0, b0] = [rc, bc];
  bbOk = false; clock.t += MIN;
  const s = await client.getBoard();
  assert.deepEqual([rc - r0, bc - b0], [1, 1]);
  assert.equal(s.stale, true);
});

test('发送端：没有收件地址、内源通、黑板读不到但有旧榜单 → 心跳状态是 offline + 隔离提示，不落到「仅在公司内网」', async () => {
  const clock = { t: T0 };
  let bbOk = true;
  const client = C.createCommunityClient({ now: () => clock.t, buildPayload: () => pulseOf(1),
    receiverAddress: { resolve: async () => ({ urls: [], openxReachable: true }) },
    readBlackboard: async () => (bbOk ? { ok: true, board: BOARD } : { ok: false }) });
  await client.pulse();
  bbOk = false;
  const p = await client.pulse();
  assert.equal(p.state, 'offline');
  assert.equal(p.openxNoBoard, undefined);
  assert.equal(client.status().note, C.STATE_TEXT.isolated);
});

test('远程刹车：黑板带 pause:true → 绿区立即刹车、中止上行、之后心跳不再发；黑板读写保留 pause 字段', async () => {
  const ob = require('../core/community/openx-board');
  const desc = ob.serializeBoard({ ...BOARD, pause: true });
  assert.equal(ob.parseBoardDescription(desc).board.pause, true);
  assert.equal(ob.parseBoardDescription(ob.serializeBoard(BOARD)).board.pause, undefined, '默认不写，保持兼容');
  assert.equal(ob.sanitizeBoardSnapshot({ ...BOARD, pause: 'yes' }).pause, undefined, '只认 true');
  const clock = { t: T0 };
  let aborted = 0, sent = 0;
  const client = C.createCommunityClient({ now: () => clock.t, buildPayload: () => pulseOf(1), timeoutMs: 30,
    receiverAddress: { resolve: async () => ({ urls: ['http://10.9.9.9:1'], openxReachable: true, pulseWebhooks: [hook('a')] }) },
    fetchImpl: async () => { throw new Error('fetch failed'); },
    readBlackboard: async () => ({ ok: true, board: { ...ob.parseBoardDescription(desc).board } }),
    webhookUplink: { maybeSend: async () => { sent += 1; return { sent: true }; }, abort: () => { aborted += 1; }, hasSent: () => false } });
  const r = await client.pulse();
  assert.equal(r.state, 'paused');
  assert.ok(aborted >= 1, '刹车同时中止上行器');
  assert.equal(sent, 0);
  assert.equal((await client.pulse()).state, 'paused');
  assert.equal((await client.getBoard({ force: true })).state, 'paused');
});

test('黑板发布器：暂停收集时先中止再发一次 pause:true，恢复时发正常黑板清掉 pause', async () => {
  const { createBoardPublisher } = require('../main/community-board-publisher');
  const ob = require('../core/community/openx-board');
  let paused = false;
  const host = { isHost: () => true, store: { readSettings: () => ({ paused }), board: () => ({ ...BOARD }) } };
  const descs = [];
  const runInEdge = async ({ script }) => {
    const m = /const cfg = (\{.*?\});\n/s.exec(script);
    descs.push(JSON.parse(m[1]).description);
    return { ok: true, value: { ok: true, verified: true } };
  };
  const pub = createBoardPublisher({ host, openx: { boardReleaseId: 5, projectId: 1, projectPage: 'https://openx.example.invalid/p' }, runInEdge, findEdgeFn: () => true, logger: {} });
  paused = true;
  const r = await pub.publishPause();
  assert.equal(r.ok, true);
  assert.equal(ob.parseBoardDescription(descs[0]).board.pause, true);
  assert.equal((await pub.publishOnce()).reason, '社区收集已暂停', '暂停后定时发布照常跳过');
  paused = false;
  await pub.publishResume();
  assert.equal(ob.parseBoardDescription(descs[1]).board.pause, undefined);
});

test('上行：HTTP 200 但正文是网页 / 空 / 空对象 / code:200 / 超大 → 都判失败并退避；只有 code 0 算发出', async () => {
  const srv = hookServer();
  let clock = T0;
  const u = createWebhookUplink({ fetchImpl: srv.fetchImpl, now: () => clock, firstDelayMs: 1, logger: {} });
  clock += 1;
  for (const reply of [
    () => ({ status: 200, body: {} }),
    () => ({ status: 200, body: { code: 200 } }),
    () => ({ status: 200, body: { code: '0', pad: 'x'.repeat(20000) } }),
  ]) {
    srv.setReply(reply);
    const r = await u.maybeSend(pulseOf(1), [hook('a')]);
    assert.equal(r.sent, false, JSON.stringify(reply()).slice(0, 40));
    assert.equal(r.reason, 'failed');
    clock += BACKOFF_MAX_MS + 1;
  }
  for (const text of ['<html>login</html>', '']) {
    const u2 = createWebhookUplink({ fetchImpl: async () => ({ status: 200, ok: true, text: async () => text }), now: () => clock, firstDelayMs: 1, logger: {} });
    clock += 1;
    const r = await u2.maybeSend(pulseOf(1), [hook('a')]);
    assert.equal(r.reason, 'failed');
    assert.ok(u2.status().backoffUntil > clock);
  }
  srv.setReply(() => ({ status: 200, body: { code: 0 } }));
  assert.equal((await u.maybeSend(pulseOf(1), [hook('a')])).sent, true, '数字 0 也算成功码');
});

test('上行：持久化时间在未来（时钟回拨 / 文件被改）不会锁死——上次发出时间归零、退避钳到 6 小时', async t => {
  const dir = tmp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'webhook-uplink.json');
  fs.writeFileSync(stateFile, JSON.stringify({ lastSentAt: T0 + 365 * DAY, backoffUntil: T0 + 30 * DAY }));
  const srv = hookServer();
  let clock = T0;
  const u = createWebhookUplink({ stateFile, fetchImpl: srv.fetchImpl, now: () => clock, firstDelayMs: 10 * MIN, logger: {} });
  assert.equal(u.hasSent(), false, '未来的发出时间不算发过');
  assert.equal(u.status().lastSentAt, 0);
  assert.equal(u.status().backoffUntil, T0 + BACKOFF_MAX_MS);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), { lastSentAt: 0, backoffUntil: T0 + BACKOFF_MAX_MS });
  clock += BACKOFF_MAX_MS;
  assert.equal((await u.maybeSend(pulseOf(1), [hook('a')])).sent, true);
});

test('信封：默认 uuid 是 32 位无连字符十六进制', () => {
  const a = env.buildWebhookBody(pulseOf(1)).uuid, b = env.buildWebhookBody(pulseOf(1)).uuid;
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.notEqual(a, b);
});

test('有上限读正文：content-length 超限提前拒收；流式按 UTF-8 字节累加超限即取消；无流回退 text() 也按字节算', async () => {
  const { readLimitedText } = require('../core/community/read-limited');
  let cancelled = 0;
  const hdr = { headers: { get: k => (k === 'content-length' ? '999999' : null) }, body: { cancel: async () => { cancelled += 1; } }, text: async () => 'x' };
  await assert.rejects(readLimitedText(hdr, 100), e => e.code === 'BODY_TOO_LARGE');
  assert.equal(cancelled, 1);
  const chunks = [Buffer.from('中'.repeat(20)), Buffer.from('中'.repeat(20))];   // 每块 60 字节
  let rc = 0;
  const stream = { headers: { get: () => null }, body: { getReader: () => ({ read: async () => (chunks.length ? { done: false, value: chunks.shift() } : { done: true }), cancel: async () => { rc += 1; } }) } };
  await assert.rejects(readLimitedText(stream, 100), e => e.code === 'BODY_TOO_LARGE');
  assert.equal(rc, 1, '超限立即取消读取');
  const okStream = { headers: { get: () => null }, body: { getReader: () => { const c = [Buffer.from('中文'), Buffer.from('ab')]; return { read: async () => (c.length ? { done: false, value: c.shift() } : { done: true }) }; } } };
  assert.equal(await readLimitedText(okStream, 100), '中文ab');
  await assert.rejects(readLimitedText({ text: async () => '中'.repeat(40) }, 100), e => e.code === 'BODY_TOO_LARGE', '40 个汉字 = 120 字节');
  assert.equal(await readLimitedText({ text: async () => '中'.repeat(30) }, 100), '中'.repeat(30));
});

test('收件配置：HTTP 401 网页（非 JSON）也算「内源连得上、要登录」并触发借登录；没口令时冷却 1→2→4…→24 小时翻倍、成功后重置', async t => {
  const dir = tmp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const html401 = async () => ({ status: 401, ok: false, text: async () => '<html>SSO</html>' });
  let clock = T0, calls = 0, mode = 'notoken';
  const a = createReceiverAddress({ dataDir: dir, fetchImpl: html401, config: CFG, now: () => clock,
    readViaLogin: async () => { calls += 1; return mode === 'ok' ? { ok: true, json: { urls: ['http://10.1.2.3:18767'] } } : { ok: false, noToken: true }; } });
  const r = await a.resolve();
  assert.equal(r.openxReachable, true);
  assert.equal(r.authRequired, true);
  await a._loginPending();
  assert.equal(calls, 1);
  const waits = [];
  for (let i = 0; i < 6; i++) {
    let w = 0;
    while (calls === i + 1 && w < 48) { clock += HOUR; w += 1; await a.resolve({ force: true }); await a._loginPending(); }
    waits.push(w);
  }
  assert.deepEqual(waits, [1, 2, 4, 8, 16, 24], '没口令后的冷却（小时）：1→2→4→8→16→24 封顶');
  mode = 'ok';
  let guard = 0;
  while (!a.readCache().urls.length && guard++ < 48) { clock += HOUR; await a.resolve({ force: true }); await a._loginPending(); }
  assert.deepEqual(a.readCache().urls, ['http://10.1.2.3:18767']);
});

test('借登录读附件：带口令只发往内源站点同源；子域或带账号/锚点的地址拒绝带 Bearer', async () => {
  const site = 'https://openx.example.invalid/';
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push({ url, auth: (init.headers || {}).Authorization || '' }); return { status: 401, ok: false, text: async () => '{"code":401}' }; };
  const mk = fileUrl => createOpenxReceiverReader({ env: { AI_HUB_OPENX_LOGIN_BOARD: '1' }, apiUrl: CFG.api, projectId: 1, fileSite: site, fetchImpl, logger: {},
    credential: { getToken: async () => 'tok', fetchJson: async (_f, url) => (/by_project_id/.test(url) ? { ok: true, data: { records: [{ id: 9, version: 'feedback-receiver' }] } } : { ok: true, data: { binaryPackages: [{ originalFileName: 'feedback-receiver.json', url: fileUrl }] } }) } });
  assert.equal((await mk('https://files.openx.example.invalid/fr.json')()).ok, false);
  assert.deepEqual(sent.map(s => s.auth), [''], '子域只匿名取一次，不带口令');
  sent.length = 0;
  await mk('https://u:p@openx.example.invalid/fr.json')();
  await mk('https://openx.example.invalid/fr.json#x')();
  assert.deepEqual(sent, [], '带账号 / 锚点的地址连匿名都不取');
  await mk('https://openx.example.invalid/fr.json')();
  assert.deepEqual(sent.map(s => s.auth), ['', 'Bearer tok'], '同源才带口令重试');
});

// ---------------- 第二轮复审（Codex R03 / R04 / R07）----------------
test('黑板发布器 R03：旧发布卡住期间连续「暂停 → 恢复」，放行后最终黑板一定是正常榜（没有 pause）', async () => {
  const { createBoardPublisher } = require('../main/community-board-publisher');
  const ob = require('../core/community/openx-board');
  let paused = false, release = null, calls = 0;
  const gate = new Promise(r => { release = r; });
  const host = { isHost: () => true, store: { readSettings: () => ({ paused }), board: () => ({ ...BOARD }) } };
  const descs = [];
  const runInEdge = async ({ script }) => {
    calls += 1;
    if (calls === 1) await gate;                    // 第一趟（普通定时发布）卡住
    descs.push(JSON.parse(/const cfg = (\{.*?\});\n/s.exec(script)[1]).description);
    return { ok: true, value: { ok: true, verified: true } };
  };
  const pub = createBoardPublisher({ host, openx: { boardReleaseId: 5, projectId: 1, projectPage: 'https://openx.example.invalid/p' }, runInEdge, findEdgeFn: () => true, logger: {} });
  const old = pub.publishOnce({ force: true });
  await new Promise(r => setImmediate(r));
  paused = true; const p1 = pub.publishPause();
  paused = false; const p2 = pub.publishResume();
  assert.equal(p1, p2, '同一条串行循环');
  release();
  await old; const last = await p2;
  assert.equal(last.ok, true);
  const final = ob.parseBoardDescription(descs[descs.length - 1]).board;
  assert.equal(final.pause, undefined, '最终黑板不带 pause');
  assert.ok(!descs.slice(1).some(d => ob.parseBoardDescription(d).board.pause), '已经恢复了就不会再写 pause');
});

test('黑板发布器 R04（生产口令分支）：取口令卡住时 stop()，放行后一个请求都不发；超时会真正中止在途请求', async () => {
  const { createBoardPublisher } = require('../main/community-board-publisher');
  let paused = false, release = null, fetches = 0;
  const gate = new Promise(r => { release = r; });
  const host = { isHost: () => true, store: { readSettings: () => ({ paused }), board: () => ({ ...BOARD }) } };
  const credential = { getToken: () => gate, failure: () => ({ reason: '' }) };
  const fetchImpl = async () => { fetches += 1; return { status: 200, ok: true, json: async () => ({ code: '0', data: {} }), text: async () => '{}' }; };
  const pub = createBoardPublisher({ host, openx: { boardReleaseId: 5, projectId: 1, projectPage: 'https://openx.example.invalid/p' }, credential, fetchImpl, logger: {} });
  const p = pub.publishOnce({ force: true });
  const pp = pub.publishPause();
  await new Promise(r => setImmediate(r));
  pub.stop();
  release('tok');
  const [r1, r2] = await Promise.all([p, pp]);
  assert.equal(fetches, 0, 'stop 之后一个请求都没发');
  assert.equal(r1.ok, false);
  assert.equal(r2.ok, false);
  // 超时：fetch 一直不回，到点中止（拿到的 signal 被 abort）
  let seenSignal = null;
  const hang = (_u, init) => { seenSignal = init.signal; return new Promise((_r, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted')))); };
  const pub2 = createBoardPublisher({ host, openx: { boardReleaseId: 5, projectId: 1, projectPage: 'https://openx.example.invalid/p' },
    credential: { getToken: async () => 'tok', failure: () => ({ reason: '' }) }, fetchImpl: hang, timeoutMs: 30, logger: {} });
  const r3 = await pub2.publishOnce({ force: true });
  assert.equal(r3.ok, false);
  assert.ok(seenSignal && seenSignal.aborted, '超时真正中止了在途请求');
});

test('上行 R07：启动时系统时钟在 2100 年、运行中校回 2026 年，首发不会被锁在未来', async () => {
  const srv = hookServer();
  let clock = Date.UTC(2100, 0, 1), mono = 1000;
  const u = createWebhookUplink({ fetchImpl: srv.fetchImpl, now: () => clock, monotonicNow: () => mono, firstDelayMs: 10 * MIN, logger: {} });
  clock = T0;                                       // 进程不重启，系统校时
  mono += 5 * MIN; clock += 5 * MIN;
  assert.equal((await u.maybeSend(pulseOf(1), [hook('a')])).reason, 'not-due');
  mono += 5 * MIN; clock += 5 * MIN;
  assert.deepEqual(await u.maybeSend(pulseOf(1), [hook('a')]), { sent: true }, '按单调时钟等满 10 分钟就发');
});
