'use strict';
// 发版冒烟「群聊加千问收一轮」（12-12 总负责人 #796）：在发版冒烟清单里；没装 / 没 key 记跳过并写原因，装了有线路就不能跳过。
// KQ_DIAG 取自 322 候选包黄区实测真实输出（e2e/runs/20261212-y-322qwen-r2-b31488a50-out.txt）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REAL_DIAG = 'KQ_DIAG {"kimi":{"state":"ready","routes":["company:API 网关"],"models":5,"defaultRoute":"hub-company"},"qwen":{"state":"ready","routes":["company:API 网关"],"models":5,"defaultRoute":"hub-company"},"companyCli":true,"dsh":{"backend":"proxy","upstream":"gateway"},"piRoutes":["company:gateway"],"kimiDefaultNoDataDir":null,"codeagent":{"ok":true,"models":null,"error":null}}';

test('发版冒烟清单里有「群聊加千问收一轮」，脚本存在、单条不超过 7 分钟', () => {
  const { PATHS } = require('../scripts/release-smoke');
  const item = PATHS.find(p => p.id === 'group-qwen');
  assert.ok(item, '缺 group-qwen');
  assert.ok(fs.existsSync(path.join(__dirname, '..', item.script)));
  assert.ok(item.timeoutMs <= 7 * 60 * 1000);
});

test('千问装了、有线路（322 黄区真实诊断）：不跳过——答不上就是失败', () => {
  const { skipReason } = require('./e2e-release-smoke-qwen-group-cdp');
  assert.equal(skipReason('…\n' + REAL_DIAG + '\n  ✗ 第 1 轮 qwen：本轮结算\n'), null);
});

test('本机没装千问 / 没有线路：跳过并写明原因；没拿到诊断（Hub 没起来）不算跳过', () => {
  const { skipReason } = require('./e2e-release-smoke-qwen-group-cdp');
  assert.match(skipReason(REAL_DIAG.replace('"qwen":{"state":"ready"', '"qwen":{"state":"none"')), /没装千问.*none/);
  assert.match(skipReason(REAL_DIAG.replace('"qwen":{"state":"ready","routes":["company:API 网关"]', '"qwen":{"state":"ready","routes":[]')), /没有可用的模型线路/);
  assert.equal(skipReason('Hub 启动失败'), null);
});

// agy 审查 P1-2：有网关钥匙或 CodeAgent 账号却没线路 = 网关或公司反代坏了，必须判失败、不能当「没 key」跳过。
test('有网关钥匙 / CodeAgent 账号、或网关接入检查失败，线路为空也不跳过；只有 none、no-node 算没装', () => {
  const { skipReason } = require('./e2e-release-smoke-qwen-group-cdp');
  const noRoutes = REAL_DIAG.replace('"qwen":{"state":"ready","routes":["company:API 网关"]', '"qwen":{"state":"ready","routes":[]');
  assert.equal(skipReason(noRoutes, { hasGatewayKey: true }), null, '有网关钥匙却没线路：网关坏了');
  assert.equal(skipReason(noRoutes, { hasCompanyAccount: true }), null, '有 CodeAgent 账号却没线路：公司反代坏了');
  assert.equal(skipReason('  ✗ API 网关已接上（模型 x）{}\n' + noRoutes), null, '网关接入检查失败');
  assert.equal(skipReason('  ✗ 读不到网关钥匙文件 "EACCES"\n' + noRoutes), null, '钥匙文件读不出');
  assert.match(skipReason(REAL_DIAG.replace('"qwen":{"state":"ready"', '"qwen":{"state":"no-node"')), /没装千问.*no-node/);
  assert.equal(skipReason(REAL_DIAG.replace('"qwen":{"state":"ready"', '"qwen":{"state":"broken"')), null, '别的异常状态按失败报');
});

// agy 审查 P2-1：等输出管道读完（close）再判，并接住起不来子进程（error）。
test('包装脚本按 close 判定、有 error 监听', () => {
  const src = fs.readFileSync(path.join(__dirname, 'e2e-release-smoke-qwen-group-cdp.js'), 'utf8');
  assert.match(src, /child\.on\('close'/);
  assert.match(src, /child\.on\('error'/);
  assert.doesNotMatch(src, /child\.on\('exit'/);
});

// agy 审查 P1-3：--skip-install 时用本机真实装好的工具目录，不覆盖成测试目录里的空目录。
test('--skip-install 时工具目录用外层指定的或本机已装的那份；测补装时才用空目录', () => {
  const os = require('node:os');
  const { toolsDirFor } = require('./e2e-gc-kimi-qwen-real-cdp');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kq-tools-'));
  try {
    const empty = path.join(tmp, 'empty');
    assert.equal(toolsDirFor(false, { AI_HUB_CLI_TOOLS_DIR: 'X:/real' }, empty), empty, '测补装：空目录造出没装');
    assert.equal(toolsDirFor(true, { AI_HUB_CLI_TOOLS_DIR: 'X:/real' }, empty), 'X:/real', '外层指定的工具目录原样透传');
    // 没指定：按 Hub 找已装组件的目录（数据目录 tools/），挑有 installed.json 的
    const data = path.join(tmp, 'hub-data');
    fs.mkdirSync(path.join(data, 'tools'), { recursive: true });
    fs.writeFileSync(path.join(data, 'tools', 'installed.json'), JSON.stringify({ qwen: { version: '0.29.6' } }));
    assert.equal(path.resolve(toolsDirFor(true, { CLAUDE_HUB_DATA_DIR: data }, empty)), path.resolve(data, 'tools'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// agy 审查 P2-2：发版冒烟给了产物目录就写那里，不往仓库 output/ 写。
test('群聊冒烟的产物目录优先用 HUB_E2E_ARTIFACT_DIR', () => {
  const src = fs.readFileSync(path.join(__dirname, 'e2e-gc-kimi-qwen-real-cdp.js'), 'utf8');
  assert.match(src, /const OUT_DIR = process\.env\.HUB_E2E_ARTIFACT_DIR \|\|/);
});
