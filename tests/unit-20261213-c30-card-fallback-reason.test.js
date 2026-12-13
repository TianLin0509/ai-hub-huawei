'use strict';
// C30（2026-12-13）：卡片改回终端时回落原因不丢，并落进 <数据目录>/logs/card-fallback.log。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SessionManager } = require('../core/session-manager');
const { recordCardFallback } = require('../core/card-fallback-log');

test('C30：原地改建终端时，会话记录里的回落原因带到新会话', async () => {
  const created = [];
  const self = {
    sessions: new Map(),
    _serveFallbackTransit: new Map([['S', { info: { id: 'S', kind: 'codeagent', purpose: 'company-assistant', codeagentServeFallbackReason: '卡片方式没准备好（镜像没建成），这个助理会话改用终端方式运行' } }]]),
    createSession: (kind, opts) => { created.push(opts); return { id: 'S', ...opts }; },
  };
  await SessionManager.prototype.replaceServeWithPty.call(self, 'S', 'codeagent', { cwd: 'C:/w', codeagentRunMode: 'pty' }, { allowMissing: true });
  assert.equal(created[0].codeagentServeFallbackReason, '卡片方式没准备好（镜像没建成），这个助理会话改用终端方式运行');
  // 没回落过的会话不凭空加原因
  created.length = 0;
  self._serveFallbackTransit.get('S').info = { id: 'S', kind: 'codeagent' };
  await SessionManager.prototype.replaceServeWithPty.call(self, 'S', 'codeagent', { cwd: 'C:/w' }, { allowMissing: true });
  assert.equal(created[0].codeagentServeFallbackReason, undefined);
});

// r1 的源码口径用例已由 r2 P1-2b（切回卡片不带旧原因）与 P1-2a（全链持久化）的行为用例替代（审查 r1 P2-1）。

test('C30：回落原因落盘——只记显式字段、截断，满额轮换', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c30-fallback-log-'));
  try {
    assert.equal(recordCardFallback({ sessionId: '0123456789abcdef', purpose: 'company-assistant', phase: 'runtime', source: 'serve-fallback', guardReason: 'assistant-mirror', reason: 'x'.repeat(500), prompt: '不该记' }, { dataDir: dir, now: () => 'T' }), true);
    const file = path.join(dir, 'logs', 'card-fallback.log');
    const row = JSON.parse(fs.readFileSync(file, 'utf8').trim());
    assert.deepEqual(Object.keys(row).sort(), ['at', 'guardReason', 'phase', 'purpose', 'reason', 'sessionId', 'source']);
    assert.equal(row.sessionId, '01234567');
    assert.equal(row.reason.length, 300);
    // 满额：旧文件转成 .1，新的一条另起
    for (let i = 0; i < 5; i++) recordCardFallback({ sessionId: 'S' + i, reason: 'r' + i }, { dataDir: dir, maxBytes: 400, now: () => 'T' });
    assert.ok(fs.existsSync(file + '.1'));
    assert.ok(fs.statSync(file).size <= 400);
    // 写不进（数据目录是个文件）：不抛错
    const notDir = path.join(dir, 'plain-file'); fs.writeFileSync(notDir, '');
    assert.equal(recordCardFallback({ reason: 'r' }, { dataDir: notDir }), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- r2（审查 agy 12-13：P1-1 脱敏、P1-2 持久化断链与切回卡片残留） ----
test('C30 r2 P1-1：落盘前脱敏——用户路径、口令、密钥、内网网址不进 card-fallback.log', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c30-fallback-redact-'));
  try {
    // 假密钥分段拼接：公开版导出的泄露扫描按字面匹配，测试数据不能长得像真密钥。
    const FAKE_SK = 's' + 'k-ant-api03-abcdefghijklmnop', FAKE_GHP = 'gh' + 'p_1234567890abcdefABCD', FAKE_AWS = 'AK' + 'IAABCDEFGHIJKLMNOP';
    const secrets = ['alice_user', 'ey' + 'JhbGciOiJIUzI1NiJ9.payload', FAKE_SK, 'MySecretPass99', FAKE_GHP, 'api.internal.' + 'hua' + 'wei.com', FAKE_AWS, 'tok3nV4lue'];
    const winPath = ['C:', 'Us' + 'ers', 'alice_user', '.cac', 'x.json'].join(String.fromCharCode(92));
    const reason = '镜像没建成：EPERM ' + winPath + ' 和 C:/' + 'Us' + 'ers/alice_user/AppData；Authorization: Bearer ' + 'ey' + 'JhbGciOiJIUzI1NiJ9.payload'
      + '；key ' + FAKE_SK + ' password=MySecretPass99 ' + FAKE_GHP + ' https://api.internal.' + 'hua' + 'wei.com/v1?token=tok3nV4lue ' + FAKE_AWS;
    recordCardFallback({ sessionId: 'S', reason }, { dataDir: dir, now: () => 'T' });
    const text = fs.readFileSync(path.join(dir, 'logs', 'card-fallback.log'), 'utf8');
    for (const s of secrets) assert.equal(text.includes(s), false, '泄露：' + s);
    assert.match(text, /镜像没建成/, '人话原因保留');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('C30 r2 P1-2b：原地改建成卡片（serve）时不带旧回落原因', async () => {
  const created = [];
  const self = { sessions: new Map(), _serveFallbackTransit: new Map([['S', { info: { id: 'S', kind: 'codeagent', codeagentServeFallbackReason: '旧原因' } }]]),
    createSession: (kind, opts) => { created.push(opts); return { id: 'S', ...opts }; } };
  await SessionManager.prototype.replaceServeWithPty.call(self, 'S', 'codeagent', { cwd: 'C:/w', codeagentRunMode: 'serve' }, { allowMissing: true });
  assert.equal(created[0].codeagentServeFallbackReason, undefined);
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.match(src, /!require\('\.\/codeagent-run-mode'\)\.usesServeRuntime\(kind, opts\) && typeof opts\.codeagentServeFallbackReason === 'string'/, '建会话时卡片方式不用调用方带来的旧原因');
});

test('C30 r2 P1-2a：回落原因全链持久化——公开形状 → 落盘 → 会话文件 → 恢复，休眠恢复元数据带原因', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c30-fallback-persist-'));
  const prevData = process.env.CLAUDE_HUB_DATA_DIR, prevAi = process.env.AI_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = root; process.env.AI_HUB_DATA_DIR = root;
  try {
    const HUB = 'cccccccc-3333-4333-8333-000000000003';
    const reason = '卡片方式没准备好（镜像没建成），这个助理会话改用终端方式运行';
    const info = { id: HUB, kind: 'codeagent', cwd: root, title: 'AI Hub 助理', status: 'idle', purpose: 'hub-assistant', codeagentRunMode: 'pty', codeagentServeFallbackReason: reason };
    const pub = SessionManager.prototype._toPublic.call(Object.create(SessionManager.prototype), info);
    assert.equal(pub.codeagentServeFallbackReason, reason, '公开形状带原因');
    const servePub = SessionManager.prototype._toPublic.call(Object.create(SessionManager.prototype), { ...info, codeagentRunMode: 'serve' });
    assert.equal(servePub.codeagentServeFallbackReason, undefined, '卡片会话不带原因');

    const persistence = require('../main/ipc/persistence-handlers');
    let saved = null, lastSessions = [];
    persistence.handlePersistSessions([{ hubId: HUB, kind: 'codeagent', cwd: root, title: 'AI Hub 助理', purpose: 'hub-assistant' }], [], {
      sessionManager: { getSession: id => (id === HUB ? pub : undefined), _openOwners: () => ({ owner: () => null, editClosed: (_i, f) => f(), editSessions: (_i, f) => f() }) },
      getLiveSession: () => null,
      getLastPersistedSessions: () => lastSessions, setLastPersistedSessions: v => { lastSessions = v; },
      getLastPersistedSessionIds: () => new Set(), setLastPersistedSessionIds() {},
      getLastPersistedMeetingIds: () => new Set(), setLastPersistedMeetingIds() {},
      getImmersiveByMeeting: () => ({}), meetingManager: { getAllMeetings: () => [] }, meetingStore: {},
      sessionStore: { markDirty: (_id, value) => { saved = value; } }, stateStore: { save() {} },
    });
    assert.equal(saved?.codeagentServeFallbackReason, reason, '落盘行带原因（渲染层漏带时以主进程为准）');

    const store = require('../core/session-store');
    store.saveSessionFile(HUB, { ...saved, updatedAt: Date.now() });
    const loaded = store.loadSessionFile(HUB, { strict: true });
    assert.equal(loaded.codeagentServeFallbackReason, reason, '会话文件读回带原因');
    const meta = require('../core/session-capabilities').buildSessionResumeMeta({ id: HUB, kind: 'codeagent', purpose: 'hub-assistant', codeagentServeFallbackReason: reason });
    assert.equal(meta.codeagentServeFallbackReason, reason, '重启恢复的元数据带原因');
    const serveMeta = require('../core/session-capabilities').buildSessionResumeMeta({ id: HUB, kind: 'codeagent', codeagentRunMode: 'serve', codeagentServeFallbackReason: reason });
    assert.equal(serveMeta.codeagentServeFallbackReason, undefined);

    // 休眠恢复按终端、恢复建会话带原因：见同日 c30 助理卡片恢复用例（用到助理卡片模块，只在成员版）。
  } finally {
    if (prevData === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prevData;
    if (prevAi === undefined) delete process.env.AI_HUB_DATA_DIR; else process.env.AI_HUB_DATA_DIR = prevAi;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- r3（复审 agy 12-13：P1-1 冷却短路绕过脱敏、P1-2 漏脱写法、P1-3 渲染层旧 serve 竞态、P2-1 误伤正常文字） ----
const { sanitizeFallbackReason } = require('../core/card-fallback-log');
const HEX64 = '0123456789abcdef'.repeat(4);
const GHS = 'gh' + 's_1234567890abcdefghijklmnopqrstuvwxyz1234';
const BS = String.fromCharCode(92);

test('C30 r3 P1-2：漏脱写法——命令行 --token、带引号或非 Bearer 的 Authorization、ghs_/ghu_/ghr_', () => {
  const cases = [
    ['spawn failed: codeagent serve --port 12345 --token ' + HEX64, HEX64],
    ['{"Authorization": "myRawSecretValue123456"}', 'myRawSecretValue123456'],
    ['{"Authorization": "Token mySecretToken12345"}', 'mySecretToken12345'],
    ['Authorization: "Token mySecretToken12345"', 'mySecretToken12345'],
    ['Authorization: Digest secretDigestValue123', 'secretDigestValue123'],
    ['error using ' + GHS, GHS],
    ['x ' + 'gh' + 'u_abcdefghijklmnopqrstuvwxyz0123 y', 'gh' + 'u_abcdefghijklmnopqrstuvwxyz0123'],
    ['--token=' + HEX64 + ' --port 1', HEX64],
    ['auth failed: Basic ' + 'dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
  ];
  for (const [input, secret] of cases) assert.equal(sanitizeFallbackReason(input).includes(secret), false, '漏脱：' + input);
});

test('C30 r3 P2-1：正常说明文字不误伤——中文括号句号后的半句、guardBypass、Basic Authentication', () => {
  const keep = [
    ['连接失败（https://api.example.com/v1）请重试', '）请重试'],
    ['连接 https://api.example.com/v1。请稍后重试', '。请稍后重试'],
    ['卡片方式没准备好（读不了 ' + ['C:', 'Us' + 'ers', 'alice_user'].join(BS) + '）改用终端', '）改用终端'],
    ['guardBypass: true, reason: 守卫越过', 'guardBypass: true'],
    ['Basic Authentication failed while starting serve', 'Basic Authentication failed'],
    ['Basic configuration error in settings', 'Basic configuration error'],
    ['镜像没建成，这个助理会话改用终端方式运行', '镜像没建成，这个助理会话改用终端方式运行'],
    ['connect ECONNREFUSED 127.0.0.1:45678', 'connect ECONNREFUSED 127.0.0.1:45678'],
    ['HTTP 502 Bad Gateway', 'HTTP 502 Bad Gateway'],
    ['max_tokens: 4096', 'max_tokens: 4096'],
  ];
  for (const [input, part] of keep) assert.ok(sanitizeFallbackReason(input).includes(part), '误伤：' + input + ' → ' + sanitizeFallbackReason(input));
  const url = sanitizeFallbackReason('connect https://alice:' + 'Super' + 'Pass99' + '@' + 'proxy.example.com:8080/api failed');
  assert.equal(url.includes('SuperPass99'), false);
  assert.ok(url.includes('<网址> failed'), '带账号口令的网址整段换成一个 <网址>：' + url);
});

test('C30 r3 P1-1：会话公开形状与会话文件都兜底脱敏（冷却短路等任何入口的原始原因不落盘）', () => {
  const raw = '新建 CodeAgent 会话失败：401 Authorization: Bearer secret_cool_123 password=CoolPass99 ' + ['C:', 'Us' + 'ers', 'bob_user', '.cac', 'x'].join(BS);
  const pub = SessionManager.prototype._toPublic.call(Object.create(SessionManager.prototype), { id: 'S', kind: 'codeagent', status: 'idle', codeagentRunMode: 'pty', codeagentServeFallbackReason: raw });
  for (const s of ['secret_cool_123', 'CoolPass99', 'bob_user']) assert.equal(String(pub.codeagentServeFallbackReason).includes(s), false, '公开形状漏脱：' + s);
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.ok(src.includes("rawFallbackReason ? " + 'require(' + "'./card-fallback-log').sanitizeFallbackReason(rawFallbackReason) : ''"), '建会话：冷却短路的原因也脱敏');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c30-store-redact-'));
  const prevData = process.env.CLAUDE_HUB_DATA_DIR, prevAi = process.env.AI_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = root; process.env.AI_HUB_DATA_DIR = root;
  try {
    const HUB = 'eeeeeeee-5555-4555-8555-000000000005';
    const store = require('../core/session-store');
    store.saveSessionFile(HUB, { hubId: HUB, kind: 'codeagent', cwd: root, title: 'x', codeagentServeFallbackReason: raw, updatedAt: Date.now() });
    const loaded = store.loadSessionFile(HUB, { strict: true });
    const text = JSON.stringify(loaded);
    for (const s of ['secret_cool_123', 'CoolPass99', 'bob_user']) assert.equal(text.includes(s), false, '会话文件漏脱：' + s);
    assert.match(String(loaded.codeagentServeFallbackReason), /新建 CodeAgent 会话失败/);
  } finally {
    if (prevData === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prevData;
    if (prevAi === undefined) delete process.env.AI_HUB_DATA_DIR; else process.env.AI_HUB_DATA_DIR = prevAi;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('C30 r3 P1-3：渲染层带旧的 serve、主进程已是终端带原因——落盘以主进程为准，原因不丢、不写回 serve', () => {
  const persistence = require('../main/ipc/persistence-handlers');
  const HUB = 'ffffffff-6666-4666-8666-000000000006';
  const reason = '卡片方式没准备好（镜像没建成），这个助理会话改用终端方式运行';
  const authoritative = { id: HUB, kind: 'codeagent', purpose: 'hub-assistant', codeagentRunMode: 'pty', codeagentServeFallbackReason: reason };
  let saved = null, lastSessions = [];
  persistence.handlePersistSessions([{ hubId: HUB, kind: 'codeagent', purpose: 'hub-assistant', codeagentRunMode: 'serve', codeagentLiteFeature: true }], [], {
    sessionManager: { getSession: id => (id === HUB ? authoritative : undefined), _openOwners: () => ({ owner: () => null, editClosed: (_i, f) => f(), editSessions: (_i, f) => f() }) },
    getLiveSession: () => null,
    getLastPersistedSessions: () => lastSessions, setLastPersistedSessions: v => { lastSessions = v; },
    getLastPersistedSessionIds: () => new Set(), setLastPersistedSessionIds() {},
    getLastPersistedMeetingIds: () => new Set(), setLastPersistedMeetingIds() {},
    getImmersiveByMeeting: () => ({}), meetingManager: { getAllMeetings: () => [] }, meetingStore: {},
    sessionStore: { markDirty: (_id, value) => { saved = value; } }, stateStore: { save() {} },
  });
  assert.notEqual(saved.codeagentRunMode, 'serve', '不写回 serve');
  assert.equal(saved.codeagentLiteFeature, undefined);
  assert.equal(saved.codeagentServeFallbackReason, reason);
  const ph = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'persistence-handlers.js'), 'utf8');
  assert.match(ph, /'codeagentRunMode',\r?\n(?:\s*\/\/[^\n]*\n)?\s+'codeagentServeFallbackReason',/, '落盘字段名单带原因（渲染层漏带时继承上一次）');
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  for (const v of ['s', 'meta']) assert.ok(renderer.includes('...(' + v + ".codeagentServeFallbackReason && " + v + ".codeagentRunMode !== 'serve' ? { codeagentServeFallbackReason: " + v + '.codeagentServeFallbackReason } : {}),'), '渲染层落盘行带原因：' + v);
});

// ---- r4（复审 agy 12-13：P0 测试字面量命中邮箱规则、P1 带前缀的键名漏脱、P2 连字符正常文字误伤） ----
test('C30 r4 P1：键名带前缀（access_token、refresh_token、client_secret、db_password、my_api_key）也脱敏', () => {
  const cases = [
    ['access_token=abcDEF123456 next', 'abcDEF123456'],
    ['{"refresh_token": "rt_ZZ9988776655"}', 'rt_ZZ9988776655'],
    ['client_secret=cs-998877665544 x', 'cs-998877665544'],
    ['db_password: DbPass2026 ok', 'DbPass2026'],
    ['my_api_key=mk-11223344556677', 'mk-11223344556677'],
    ['X-Auth-Token: xat-5566778899aa', 'xat-5566778899aa'],
  ];
  for (const [input, secret] of cases) assert.equal(sanitizeFallbackReason(input).includes(secret), false, '漏脱：' + input + ' → ' + sanitizeFallbackReason(input));
});

test('C30 r4 P2：连字符写法的正常文字不误伤（refresh-token expired、per-token limit）', () => {
  for (const t of ['refresh-token expired, please login again', 'per-token limit reached', 'max_tokens: 4096', 'guardBypass: true', 'tokens: 12 used']) {
    assert.equal(sanitizeFallbackReason(t), t, '误伤：' + t + ' → ' + sanitizeFallbackReason(t));
  }
  assert.equal(sanitizeFallbackReason('serve --token ' + HEX64).includes(HEX64), false, '真的命令行令牌照样脱');
});

test('C30（334 泄露预检）：内网主机名按 core/company-domain.js 的公司 / 子公司域名脱敏，card-fallback-log.js 里不写域名字面量', () => {
  const { DEFAULT_DOMAIN, PARTNER_MAIL } = require('../core/company-domain');
  const domains = [DEFAULT_DOMAIN, ...PARTNER_MAIL];
  assert.ok(domains.length >= 3 && domains.every(Boolean));
  for (const d of domains) {
    assert.equal(sanitizeFallbackReason('getaddrinfo ENOTFOUND w3.' + d + '，请检查网络'), 'getaddrinfo ENOTFOUND <内网域名>，请检查网络', d);
    assert.equal(sanitizeFallbackReason('connect ' + ('git.sub.' + d).toUpperCase() + ' timeout'), 'connect <内网域名> timeout', '大小写、多级子域：' + d);
  }
  assert.equal(sanitizeFallbackReason('see example.com and docs.example.org'), 'see example.com and docs.example.org', '别的域名不误伤');
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'card-fallback-log.js'), 'utf8').toLowerCase();
  for (const d of domains) assert.equal(src.includes(d.split('.')[0].toLowerCase()), false, '源码里不写域名：' + d.split('.')[0].length + ' 字');
});
