'use strict';
// #525 #168 #103：Hub 开的 Codex 会话（公司模型代理、API 网关、订阅号运行目录）记录不在 ~/.codex，Token 开销账本要统计到。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scanAll } = require('../core/token-usage/scanner');

const T = '2026-11-08T04:00:00.000Z', AT = Date.parse(T);
const put = (p, lines) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, lines.map(x => JSON.stringify(x)).join('\n') + '\n'); };
const tc = (total, input, cached, output) => ({ type: 'event_msg', timestamp: T, payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total }, last_token_usage: { total_tokens: input + output, input_tokens: input, cached_input_tokens: cached, output_tokens: output } } } });
const rollout = (model, ...calls) => [{ type: 'turn_context', timestamp: T, payload: { model } }, ...calls];

test('公司代理、API 网关、订阅号运行目录里的 Codex 用量计入账本，同一次调用跨目录只算一次', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'token-usage-hubcodex-'));
  const homeDir = path.join(root, 'home'), hub = path.join(root, 'hub');
  const day = 'sessions/2026/11/08';
  put(path.join(hub, 'codex-company-proxy', day, 'a.jsonl'), rollout('glm-5', tc(110, 100, 60, 10)));
  put(path.join(hub, 'codex-api-gateway-src2', day, 'b.jsonl'), rollout('qwen', tc(220, 200, 0, 20)));
  const rt = path.join(hub, 'codex-account-runtime', 'sess-1');
  fs.mkdirSync(rt, { recursive: true });
  fs.writeFileSync(path.join(rt, '.hub-codex-account-runtime.json'), JSON.stringify({ profile: 'second' }));
  put(path.join(rt, day, 'c.jsonl'), rollout('gpt-5', tc(330, 300, 100, 30)));
  // 同一次调用被恢复/分支重放进 ~/.codex-profiles/second：不重复计
  put(path.join(homeDir, '.codex-profiles', 'second', day, 'c-copy.jsonl'), rollout('gpt-5', tc(330, 300, 100, 30)));
  // API 账号：按连接版本分目录，同一账号多个版本合在一起
  put(path.join(hub, 'cli-api-profiles', 'codex', 'acc1', 'rev-a', day, 'd.jsonl'), rollout('ds', tc(40, 30, 0, 10)));
  put(path.join(hub, 'cli-api-profiles', 'codex', 'acc1', 'rev-b', day, 'e.jsonl'), rollout('ds', tc(95, 50, 0, 5)));
  // 名字不带 codex 的目录不扫
  put(path.join(hub, 'other', day, 'x.jsonl'), rollout('gpt-5', tc(999, 900, 0, 99)));

  const r = await scanAll({ homeDir, dataDir: hub, sinceMs: AT - 1000 });
  const rows = Object.values(r.days).flat().filter(x => x[0] === 'codex');
  const byAccount = {};
  for (const [, , account, ...v] of rows) byAccount[account] = (byAccount[account] || 0) + v.reduce((a, b) => a + b, 0);
  assert.deepEqual(byAccount, { '公司模型': 110, 'API 网关·src2': 220, second: 330, 'API·acc1': 95 });
  fs.rmSync(root, { recursive: true, force: true });
});

test('升级后补一次 90 天重扫：已做过 DSH 迁移的账本，也把历史 Codex 用量按日取大补回，只做一次', async () => {
  const { TokenUsageService } = require('../core/token-usage/service');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-ledger-codex-backfill-'));
  const NOW = new Date(2026, 11, 8, 13).getTime();
  const file = path.join(dir, 'token-usage-ledger.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ version: 1, syncedAt: NOW - 3600000, migrations: ['dsh-event-rows'], days: {
      '2026-10-20': [['claude', 'opus', 'default', 50, 0, 0, 0]],
      '2026-11-30': [['dsh', 'flash', '', 77, 0, 0, 0]] } }));
    const scans = [];
    const scan = async o => { scans.push(o); return { files: 1, errors: 0, days: {
      '2026-10-20': [['claude', 'opus', 'default', 50, 0, 0, 0], ['codex', 'gpt-5', 'second', 900, 0, 0, 0]],   // 40 多天前的 Codex，4 天重扫补不到
      '2026-11-30': [['dsh', 'flash', '', 10, 0, 0, 0]] } }; };                                                // DSH 已迁移过：不再被新结果改小
    const service = new TokenUsageService({ dataDir: dir, homeDir: dir, now: () => NOW, logger: { warn() {} }, runScan: scan });
    service.tick();
    assert.equal(service.state().migrating, true);
    await service.running;
    assert.ok(scans[0].sinceMs < NOW - 80 * 86400000, '按 90 天重扫');
    const days = service.state().days;
    assert.deepEqual(days['2026-10-20'].find(r => r[0] === 'codex').slice(3), [900, 0, 0, 0], '历史 Codex 回填');
    assert.deepEqual(days['2026-11-30'].find(r => r[0] === 'dsh').slice(3), [77, 0, 0, 0], '取大合并，已记的不倒退');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).migrations, ['dsh-event-rows', 'hub-codex-homes']);
    const again = new TokenUsageService({ dataDir: dir, homeDir: dir, now: () => NOW, logger: { warn() {} }, runScan: async () => { throw Error('不该再扫'); } });
    again.tick(); assert.equal(again.running, null, '只迁移一次');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
