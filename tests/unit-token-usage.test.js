'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scanAll } = require('../core/token-usage/scanner');
const { TokenUsageService, mergeDays, migrateDays, lastSlot, nextSlot } = require('../core/token-usage/service');
const { aggregate, formatTokens, tokenPageHtml } = require('../renderer/account-token-view');

const esc = s => String(s).replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
const T = '2026-11-08T04:00:00.000Z', AT = Date.parse(T);
const put = (p, lines) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, lines.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join('\n') + '\n'); };
const total = (days, provider) => Object.values(days).flat().filter(r => r[0] === provider).reduce((s, r) => s + r[3] + r[4] + r[5] + r[6], 0);

test('CodeAgent 个人号和号池分账号统计；同一回复只算一次；Claude、Codex、DSH 各归各的', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'token-usage-test-'));
  const homeDir = path.join(root, 'home'), dataDir = path.join(root, 'hub'), codeAgentDir = path.join(root, 'custom-cac');
  const msg = (id, output, model = 'GLM-5.2') => ({ type: 'assistant', timestamp: T, message: { id, model, usage: { input_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, output_tokens: output } } });
  put(path.join(codeAgentDir, 'projects', 'p', 'a.jsonl'), [msg('m1', 5), msg('m1', 20), 'not json', { type: 'assistant', timestamp: T, message: { id: 'x', model: '<synthetic>', usage: { output_tokens: 999 } } }]);
  put(path.join(dataDir, 'codeagent-pool', 'accounts', 'p1', 'projects', 'p', 'b.jsonl'), [msg('m2', 9)]);
  put(path.join(homeDir, '.claude', 'projects', 'p', 'c.jsonl'), [msg('m3', 7, 'internal-model')]);
  const tc = (sum, input, cached, output) => ({ timestamp: T, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: sum }, last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output } } } });
  put(path.join(homeDir, '.codex', 'sessions', 'a.jsonl'), [{ type: 'turn_context', payload: { model: 'm' } }, tc(110, 100, 60, 10), tc(110, 100, 60, 10)]);
  put(path.join(dataDir, 'acp', 'h1', 'home', '.dsh', 'hub-events', 'e.jsonl'), [{ model: 'deepseek-flash', events: [{ seq: 1, time: AT, data: { usage: { inputTokens: 5, cacheReadTokens: 6, outputTokens: 1 } } }, { seq: 1, time: AT, data: { usage: { inputTokens: 5, cacheReadTokens: 6, outputTokens: 1 } } }] }]);
  try {
    const r = await scanAll({ homeDir, dataDir, codeAgentDir, sinceMs: AT - 86400000 });
    const rows = Object.values(r.days).flat();
    assert.deepEqual(rows.find(x => x[2] === 'personal').slice(0, 7), ['codeagent', 'GLM-5.2', 'personal', 1, 100, 10, 20], 'm1 只算一次且取最大输出');
    assert.equal(rows.find(x => x[2] === 'p1')[0], 'codeagent');
    assert.equal(total(r.days, 'codeagent'), 131 + 120);
    assert.equal(total(r.days, 'claude'), 118, '按启动的工具归类，不看模型名');
    assert.equal(total(r.days, 'codex'), 110);
    assert.equal(total(r.days, 'dsh'), 12);
    assert.equal(r.errors, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('账本：重算变少时不倒退；每天 12:30、23:30 补一次；失败不丢结果', async () => {
  assert.deepEqual(mergeDays({ a: [['x', 'm', '', 10, 0, 0, 0]] }, { a: [['x', 'm', '', 3, 0, 0, 0]], b: [['x', 'm', '', 1, 0, 0, 0]] }), { a: [['x', 'm', '', 10, 0, 0, 0]], b: [['x', 'm', '', 1, 0, 0, 0]] });
  const at = (h, m) => new Date(2026, 10, 8, h, m).getTime();
  assert.equal(lastSlot(at(13, 0)), at(12, 30));
  assert.equal(nextSlot(at(13, 0)), at(23, 30));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-ledger-'));
  try {
    let now = at(13, 0); const scans = [];
    const service = new TokenUsageService({ dataDir: dir, homeDir: dir, codeAgentDir: () => 'X', now: () => now, runScan: async o => { scans.push(o); return { days: { '2026-11-08': [['codeagent', 'm', 'a', 1, 2, 3, 4]] }, files: 1, errors: 0 }; }, logger: { warn() {} } });
    service.tick(); await service.running;
    assert.equal(scans[0].codeAgentDir, 'X');
    service.tick(); assert.equal(service.running, null, '这个时段已统计过，不重复跑');
    assert.ok(scans[0].sinceMs < at(0, 0) - 80 * 86400000, '第一次回溯约 90 天');
    now = at(23, 40); service.tick(); await service.running;
    assert.ok(scans[1].sinceMs > at(0, 0) - 5 * 86400000, '之后只重算最近几天');
    const reloaded = new TokenUsageService({ dataDir: dir, homeDir: dir, now: () => now, runScan: async () => { throw Error('磁盘读不了'); }, logger: { warn() {} } });
    await reloaded.sync('manual');
    assert.match(reloaded.state().error, /磁盘读不了/);
    assert.equal(reloaded.state().days['2026-11-08'].length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('页面：两种口径、时间窗、账号显示名、空账本提示', () => {
  const now = new Date(2026, 10, 8, 13).getTime();
  const data = { now, syncedAt: now, days: { '2026-11-08': [['codeagent', 'GLM', 'personal', 1, 1e8, 0, 9], ['dsh', 'flash', '', 10, 0, 0, 0]], '2026-10-01': [['codex', 'gpt', 'x', 9999, 0, 0, 0]] } };
  assert.equal(aggregate(data, 'total', now).totals.today, 1e8 + 20);
  assert.equal(aggregate(data, 'net', now).totals.today, 20);
  assert.equal(aggregate(data, 'total', now).providers.codex.month, 0, '30 天窗外不算');
  assert.equal(formatTokens(31e6), '3,100 万');
  const html = tokenPageHtml(data, { accountName: (_p, id) => id === 'personal' ? '我的账号' : id }, esc);
  for (const text of ['CodeAgent', 'DSH', '我的账号', '立即统计', '不含缓存读取', '不上传']) assert.ok(html.includes(text), text);
  assert.match(tokenPageHtml({ now, days: {}, syncedAt: 0, running: true, stage: 'Codex' }, {}, esc), /正在后台统计 Codex/);
});

// #168：新召集的 DSH 会话接上时历史是空的，之后每轮只写 event 行——以前只读 bound 快照，一条都统计不到。
// 样例按真实日志格式（DSH 0.2.x · dsh-cli-observer 写出的行）。
test('DSH：统计逐条追加的 event 行；重新接上会话重放的历史不重复计；stream 行的 usage 帧不计（删掉 stream 行总量不变）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'token-usage-dsh-'));
  const homeDir = path.join(root, 'home'), dataDir = path.join(root, 'hub');
  const sid = '47713078-31b6-4374-a17c-653322bf8aa7';
  const source = { kind: 'model', provider: 'bailian-tpp', model: 'deepseek-v4.1-flash' };
  const assistant = (seq, input, cached, output) => ({ seq, time: AT + seq, type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], source }, usage: { inputTokens: input, outputTokens: output, totalTokens: input + output + cached, cacheReadTokens: cached } } });
  const compaction = { seq: 9, time: AT + 9, type: 'compaction/summary', data: { model: 'deepseek-v4.1-flash', usage: { inputTokens: 1257, outputTokens: 4949, totalTokens: 110654, cacheReadTokens: 104448 } } };
  const streamUsage = { type: 'stream', sessionId: sid, frame: { type: 'chunk', attemptId: sid + ':2', chunk: { type: 'usage', usage: { inputTokens: 100, outputTokens: 10, totalTokens: 170, cacheReadTokens: 60 } } } };
  const first = [{ type: 'ready' }, { type: 'bound', sessionId: sid, cwd: root, model: 'deepseek-v4.1-flash', events: [] },
    { type: 'event', sessionId: sid, event: { seq: 1, time: AT, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } } },
    streamUsage, { type: 'event', sessionId: sid, event: assistant(2, 100, 60, 10) },
    { type: 'event', sessionId: sid, event: compaction }, { type: 'status', sessionId: sid, status: 'idle' }];
  // 重新接上同一会话：新日志开头的 bound 快照重放了 seq 2 与 9，再追加一轮 seq 12
  const resumed = [{ type: 'ready' }, { type: 'bound', sessionId: sid, cwd: root, model: 'deepseek-v4.1-flash', events: [assistant(2, 100, 60, 10), compaction] },
    { type: 'event', sessionId: sid, event: assistant(12, 200, 50, 20) }];
  const dir = path.join(dataDir, 'acp', 'abc', 'home', '.dsh', 'hub-events');
  put(path.join(dir, 'a.jsonl'), first);
  put(path.join(dir, 'b.jsonl'), resumed);
  const expected = (100 + 60 + 10) + (1257 + 104448 + 4949) + (200 + 50 + 20);
  try {
    const r = await scanAll({ homeDir, dataDir, sinceMs: AT - 86400000 });
    assert.equal(total(r.days, 'dsh'), expected);
    const models = Object.values(r.days).flat().filter(x => x[0] === 'dsh').map(x => x[1]);
    assert.deepEqual([...new Set(models)], ['deepseek-v4.1-flash']);
    // 第 1 轮日志瘦身只删 stream 行：删掉后统计不变
    put(path.join(dir, 'a.jsonl'), first.filter(x => x.type !== 'stream'));
    const r2 = await scanAll({ homeDir, dataDir, sinceMs: AT - 86400000 });
    assert.equal(total(r2.days, 'dsh'), expected);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// 口径迁移 dsh-event-rows（#168 修复后）：账本版本号保持 1（旧版程序能照常读），迁移完成记在 migrations 字段。
const NOW = new Date(2026, 11, 6, 13).getTime();
function oldLedger(dir, extra = {}) {
  fs.writeFileSync(path.join(dir, 'token-usage-ledger.json'), JSON.stringify({ version: 1, syncedAt: NOW - 3600000, days: {
    '2026-10-25': [['dsh', 'flash', '', 100, 0, 0, 0], ['claude', 'opus', 'default', 50, 0, 0, 0]],   // DSH 被旧扫描器重复计偏大
    '2026-11-20': [['dsh', 'flash', '', 77, 0, 0, 0]],                                                 // 原始日志已清理，新扫描为 0
    '2026-11-30': [['codex', 'gpt', 'x', 70, 0, 0, 0]],
    '2026-07-01': [['claude', 'opus', 'default', 9, 0, 0, 0]] }, ...extra }));                         // 90 天窗外
}
const migratedScan = (errors = 0) => async () => ({ files: 1, errors, days: {
  '2026-10-25': [['dsh', 'flash', '', 60, 0, 0, 0], ['claude', 'opus', 'default', 40, 0, 0, 0]],      // DSH 变小、Claude 日志被清理也变小
  '2026-11-20': [['claude', 'opus', 'default', 1, 0, 0, 0]],
  '2026-11-30': [['codex', 'gpt', 'x', 70, 0, 0, 0], ['dsh', 'flash', '', 30, 0, 0, 0]] } });            // 以前漏计的 DSH 回填
const ledgerFile = dir => JSON.parse(fs.readFileSync(path.join(dir, 'token-usage-ledger.json'), 'utf8'));

test('账本迁移：后台重扫 90 天，DSH 新结果更小也覆盖、为 0 时保留旧值，别的工具不倒退，窗口外旧天保留，只迁移一次', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-ledger-migrate-'));
  try {
    oldLedger(dir);
    const scans = [];
    const scan = migratedScan();
    const service = new TokenUsageService({ dataDir: dir, homeDir: dir, now: () => NOW, logger: { warn() {} }, runScan: async o => { scans.push(o); return scan(); } });
    assert.equal(service.state().days['2026-11-30'].length, 1, '迁移前旧数字照常显示');
    service.tick();
    assert.equal(service.state().migrating, true, '统计页据此显示「正在重新统计」');
    await service.running;
    assert.ok(scans[0].sinceMs < NOW - 80 * 86400000, '迁移按 90 天重扫');
    const days = service.state().days;
    assert.deepEqual(days['2026-10-25'].find(r => r[0] === 'dsh').slice(3), [60, 0, 0, 0], 'DSH 新结果更小也覆盖');
    assert.deepEqual(days['2026-10-25'].find(r => r[0] === 'claude').slice(3), [50, 0, 0, 0], '别的工具不倒退');
    assert.deepEqual(days['2026-11-20'].find(r => r[0] === 'dsh').slice(3), [77, 0, 0, 0], 'DSH 新结果为 0（日志已清理）保留旧值');
    assert.deepEqual(days['2026-11-30'].find(r => r[0] === 'dsh').slice(3), [30, 0, 0, 0], '漏计的天回填');
    const saved = ledgerFile(dir);
    assert.equal(saved.version, 1, '版本号不变，旧版程序照常读');
    assert.deepEqual(saved.migrations, ['dsh-event-rows', 'hub-codex-homes']);
    assert.ok(saved.days['2026-07-01'], '窗口外旧天保留');
    service.tick(); assert.equal(service.running, null, '同一时段不再重扫');
    const again = new TokenUsageService({ dataDir: dir, homeDir: dir, now: () => NOW, logger: { warn() {} }, runScan: async () => { throw Error('不该再扫'); } });
    again.tick(); assert.equal(again.running, null, '重新加载后也不再迁移');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('迁移时有读不了的文件：不覆盖 DSH、不记完成，等下一个统计整点再试（不每 10 分钟重扫）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-ledger-migrate-err-'));
  try {
    oldLedger(dir, { syncedAt: NOW });
    let now = NOW, errors = 1; const scans = [];
    const service = new TokenUsageService({ dataDir: dir, homeDir: dir, now: () => now, logger: { warn() {} },
      runScan: async o => { scans.push(o); return migratedScan(errors)(); } });
    service.tick(); await service.running;
    assert.equal(scans.length, 1);
    assert.deepEqual(service.state().days['2026-10-25'].find(r => r[0] === 'dsh').slice(3), [100, 0, 0, 0], '有错误时 DSH 不被改小');
    assert.equal(ledgerFile(dir).migrations, undefined, '不记迁移完成');
    now = NOW + 10 * 60 * 1000; service.tick();
    assert.equal(service.running, null, '10 分钟后不重扫');
    errors = 0; now = new Date(2026, 11, 6, 23, 31).getTime(); service.tick(); await service.running;
    assert.equal(scans.length, 2, '到下一个统计整点再试');
    assert.deepEqual(ledgerFile(dir).migrations, ['dsh-event-rows', 'hub-codex-homes']);
    assert.deepEqual(service.state().days['2026-10-25'].find(r => r[0] === 'dsh').slice(3), [60, 0, 0, 0]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('迁移扫描整个失败：旧账本原样保留，等下一个统计整点再试', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-ledger-migrate-fail-'));
  try {
    oldLedger(dir, { syncedAt: NOW });
    let now = NOW, fail = true; const scans = [];
    const service = new TokenUsageService({ dataDir: dir, homeDir: dir, now: () => now, logger: { warn() {} },
      runScan: async o => { scans.push(o); if (fail) throw Error('读不了'); return migratedScan()(); } });
    service.tick(); await service.running;
    assert.equal(ledgerFile(dir).migrations, undefined);
    assert.equal(service.state().days['2026-11-30'].length, 1);
    now = NOW + 20 * 60 * 1000; service.tick(); assert.equal(service.running, null, '不每 10 分钟重试');
    fail = false; now = new Date(2026, 11, 6, 23, 31).getTime(); service.tick(); await service.running;
    assert.equal(scans.length, 2);
    assert.deepEqual(ledgerFile(dir).migrations, ['dsh-event-rows', 'hub-codex-homes']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('版本回退：迁移后的账本，上一版（v5.6.235）的账本服务照常读出全部天数、不清空', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-ledger-rollback-'));
  try {
    oldLedger(dir);
    const service = new TokenUsageService({ dataDir: dir, homeDir: dir, now: () => NOW, logger: { warn() {} }, runScan: migratedScan() });
    service.tick(); await service.running;
    const migrated = ledgerFile(dir);
    // 上一版的 service.js 原文（基线 f17ba8d78）放到临时目录里加载，用它读迁移后的账本
    let oldSrc = null;
    try { oldSrc = require('node:child_process').execFileSync('git', ['show', 'f17ba8d78:core/token-usage/service.js'], { cwd: path.join(__dirname, '..'), encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch {}
    if (!oldSrc) {
      // 没有 git 历史的副本（公开版、远端快照）：用上一版 load() 的判定原文
      const v = migrated; assert.ok(v?.version === 1 && v.days, '上一版 load() 认这个账本');
      return;
    }
    const oldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-service-old-'));
    try {
      fs.writeFileSync(path.join(oldDir, 'service.js'), oldSrc);
      const { TokenUsageService: OldService } = require(path.join(oldDir, 'service.js'));
      const old = new OldService({ dataDir: dir, homeDir: dir, now: () => NOW, logger: { warn() {} }, runScan: async () => ({ days: {}, files: 0, errors: 0 }) });
      assert.deepEqual(Object.keys(old.ledger.days).sort(), Object.keys(migrated.days).sort(), '旧版读到全部天数');
      assert.equal(old.ledger.syncedAt, migrated.syncedAt);
    } finally { fs.rmSync(oldDir, { recursive: true, force: true }); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('页面：迁移中显示「正在重新统计」', () => {
  const { tokenPageHtml: html } = require('../renderer/account-token-view');
  const out = html({ now: Date.now(), syncedAt: Date.now(), running: true, migrating: true, stage: 'DSH', days: {} }, {}, esc);
  assert.match(out, /重新统计近 90 天/);
});

test('DSH：没有缓存命中（不带 cacheReadTokens）的请求也计入；事件没写模型时用本文件 bound 行的模型', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'token-usage-dsh-nocache-'));
  try {
    const dataDir = path.join(root, 'hub'), sid = 's-nocache';
    put(path.join(dataDir, 'acp', 'h', 'home', '.dsh', 'hub-events', 'x.jsonl'), [
      { type: 'bound', sessionId: sid, model: 'deepseek-v4.1-pro', events: [] },
      { type: 'event', sessionId: sid, event: { seq: 3, time: AT, type: 'assistant/message', data: { message: { role: 'assistant', content: [] }, usage: { inputTokens: 500, outputTokens: 40, totalTokens: 540 } } } }]);
    const r = await scanAll({ homeDir: path.join(root, 'home'), dataDir, sinceMs: AT - 86400000 });
    const rows = Object.values(r.days).flat().filter(x => x[0] === 'dsh');
    assert.equal(total(r.days, 'dsh'), 540);
    assert.deepEqual(rows.map(x => x[1]), ['deepseek-v4.1-pro']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('包4#11 关闭态与回归：新装无账本时 start() 0 定时器 0 首扫，首次打开 Token 页触发 sync 后激活定时；已有账本照旧定时', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-usage-optin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const origSetTimeout = global.setTimeout;
  const origSetInterval = global.setInterval;
  let timeouts = 0, intervals = 0;
  global.setTimeout = (...a) => { timeouts += 1; return origSetTimeout(...a); };
  global.setInterval = (...a) => { intervals += 1; return origSetInterval(...a); };
  t.after(() => { global.setTimeout = origSetTimeout; global.setInterval = origSetInterval; });

  let scans = 0;
  const fresh = new TokenUsageService({
    dataDir: dir, homeDir: dir, now: () => NOW,
    runScan: async () => { scans += 1; return { days: { '2026-12-06': [['codeagent', 'm', 'personal', 10, 0, 0, 5]] }, files: 1, errors: 0 }; },
    logger: { warn() {} },
  });
  t.after(() => fresh.dispose());

  // 1) 新装无账本：start() 不挂定时、不排 3 分钟首扫
  fresh.start();
  assert.equal(timeouts, 0, '新装不排 3 分钟首扫 setTimeout');
  assert.equal(intervals, 0, '新装未打开 Token 页前不挂 10 分钟定时');
  assert.equal(fresh.timers.length, 0);
  assert.equal(scans, 0);

  // 2) 用户首次打开 Token 页触发 token-usage:sync：立即首扫并激活 10 分钟定时检查
  await fresh.sync('manual');
  assert.equal(scans, 1);
  assert.equal(intervals, 1, '首扫后激活定时巡检');
  assert.equal(fresh.timers.length, 1);
  fresh.dispose();

  // 3) 已有账本（老用户或已首扫）：重启后 start() 照常挂起定时检查
  timeouts = 0; intervals = 0;
  const existing = new TokenUsageService({
    dataDir: dir, homeDir: dir, now: () => NOW,
    runScan: async () => ({ days: {}, files: 0, errors: 0 }),
    logger: { warn() {} },
  });
  t.after(() => existing.dispose());
  existing.start();
  assert.equal(timeouts, 1);
  assert.equal(intervals, 1);
  assert.equal(existing.timers.length, 2);
});
