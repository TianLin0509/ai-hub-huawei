'use strict';
// C16（2026-12-11，提速线 m12 发现；r2 按 m6 复审 P1-1 / P2-1 / P2-2）：
// 终端方式 CodeAgent 会话新建时按 full 带插件启动，但会话记录里的 mcpProfile 落回 Claude 的缺省 none；
// 休眠唤醒、关闭重开、原地重拉、拉分支都按记录重建，于是恢复后变成不带插件（多出 --strict-mcp-config）。
// r2：① 新会话落盘与启动同口径；② 已经落盘 none 的老普通会话在恢复/重拉/分支边界自愈回 full；③ 只读类与显式选择不动。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const load = Module._load;
Module._load = function (id, ...args) { return id === 'node-pty' ? {} : load.call(this, id, ...args); };
const { _private } = require('../core/session-manager');
Module._load = load;
const config = require('../core/hub-config');
const { carriedMcpProfile } = require('../core/claude-mcp-profile');
const { planSessionFork } = require('../core/session-fork-plan');
const { VISITOR_PURPOSE } = require('../core/teammates/visitor-guard');

const READ_ONLY_PURPOSES = ['company-assistant', 'company-forum', 'company-ai', 'avatar-agent'];
const rec = _private.recordedClaudeMcpProfile;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c16-mcp-'));
  const cfg = path.join(root, 'cac');
  fs.mkdirSync(cfg, { recursive: true });
  const before = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = root;
  config.clearConfigCache();
  t.mock.method(require('../core/codeagent-capabilities'), 'readHelp', () => 'Usage: codeagent\n --mcp-config <file>\n --strict-mcp-config\n --resume <id>\n --settings <file>\n');
  t.after(() => {
    if (before === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = before;
    config.clearConfigCache();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const launch = (opts = {}) => _private.buildCodeAgentPtyLaunch('c16', 'codeagent', opts, root, { HOME: root, USERPROFILE: root }, { command: 'never-run', configDir: cfg });
  return { launch };
}
const strict = cmd => /--strict-mcp-config/.test(String(cmd));
const NATIVE = '11111111-1111-4111-8111-111111111111';

test('新会话：不传档位按 full 启动，落盘也是 full，按落盘重建（恢复）MCP 参数与新建一致', t => {
  const f = fixture(t);
  const fresh = f.launch({});
  assert.equal(strict(fresh.cmd), false, '新建带插件');
  const recorded = rec('codeagent', {});
  assert.equal(recorded, 'full');
  const restored = f.launch({ mcpProfile: carriedMcpProfile('codeagent', { kind: 'codeagent', mcpProfile: recorded }), resumeCCSessionId: NATIVE });
  assert.equal(strict(restored.cmd), false, '恢复后仍带插件');
});

test('老会话（317 及以前落盘 none）：休眠唤醒 / 重启恢复按记录带回时自愈为 full', t => {
  const f = fixture(t);
  const old = { id: 'old1', kind: 'codeagent', mcpProfile: 'none' }; // 旧版普通终端会话的真实落盘形状
  const carried = carriedMcpProfile(old.kind, old);
  assert.equal(carried, undefined, '不再把 none 带回');
  const restored = f.launch({ ...(carried ? { mcpProfile: carried } : {}), resumeCCSessionId: NATIVE });
  assert.equal(strict(restored.cmd), false, '唤醒后带插件');
  assert.equal(rec('codeagent', { ...(carried ? { mcpProfile: carried } : {}) }), 'full', '重建后重新落盘为 full（自愈）');
});

test('老会话原地重拉：按 full 重建，并把会话记录改回 full', () => {
  const s = { info: { id: 'old2', kind: 'codeagent', mcpProfile: 'none' } };
  assert.equal(_private.carriedCodeAgentMcp(s), undefined);
  assert.equal(s.info.mcpProfile, 'full', '会话记录自愈');
  const ro = { info: { id: 'ro', kind: 'codeagent', mcpProfile: 'none', purpose: 'company-assistant' } };
  assert.equal(_private.carriedCodeAgentMcp(ro), 'none');
  assert.equal(ro.info.mcpProfile, 'none', '只读类不动');
});

test('老会话拉分支：不把旧 none 传给分支；只读类、显式选择的照传', () => {
  const fork = source => { const r = planSessionFork({ source: { cwd: os.tmpdir(), title: 't', ccSessionId: NATIVE, ...source } }); assert.equal(r.ok, true, JSON.stringify(r)); return r.opts; };
  assert.equal(fork({ id: 'a', kind: 'codeagent', mcpProfile: 'none' }).mcpProfile, undefined);
  assert.equal(fork({ id: 'b', kind: 'codeagent', mcpProfile: 'none', purpose: 'company-assistant' }).mcpProfile, 'none');
  assert.equal(fork({ id: 'c', kind: 'codeagent', mcpProfile: 'lean' }).mcpProfile, 'lean');
  assert.equal(fork({ id: 'd', kind: 'claude', mcpProfile: 'none' }).mcpProfile, 'none', 'Claude 不受影响');
});

test('只读与受限类恢复后仍是 none：5 种只读用途、来访只读、拍图助理、autonomous、显式选择', () => {
  for (const purpose of READ_ONLY_PURPOSES) {
    assert.equal(rec('codeagent', { purpose }), 'none', purpose);
    assert.equal(carriedMcpProfile('codeagent', { kind: 'codeagent', mcpProfile: 'none', purpose }), 'none', purpose);
  }
  assert.equal(rec('codeagent', { purpose: VISITOR_PURPOSE }), 'none', '来访只读');
  assert.equal(carriedMcpProfile('codeagent', { mcpProfile: 'none', purpose: VISITOR_PURPOSE }), 'none');
  assert.equal(rec('codeagent', { purpose: VISITOR_PURPOSE, visitorAccess: 'full' }), 'full', '来访放开');
  assert.equal(carriedMcpProfile('codeagent', { mcpProfile: 'none', purpose: 'hub-photo-assistant' }), 'none', '拍图助理');
  assert.equal(carriedMcpProfile('codeagent', { mcpProfile: 'none', autonomous: true }), 'none', 'autonomous');
  assert.equal(carriedMcpProfile('codeagent', { mcpProfile: 'none', mcpProfileExplicit: true }), 'none', '显式选择');
  assert.equal(carriedMcpProfile('codeagent-resume', { mcpProfile: 'none' }), undefined);
  assert.equal(rec('codeagent', { mcpProfile: 'lean' }), 'lean');
  assert.equal(rec('codeagent', { mcpProfile: 'none' }), 'none');
});

test('对抗输入：只读类显式传 full / lean，落盘仍按实际启动记 none（与 buildCodeAgentPtyLaunch 同序）', t => {
  const f = fixture(t);
  for (const opts of [{ purpose: VISITOR_PURPOSE, mcpProfile: 'full' }, { purpose: 'company-forum', mcpProfile: 'full' }, { purpose: 'company-assistant', mcpProfile: 'lean' }]) {
    assert.equal(rec('codeagent', opts), 'none', JSON.stringify(opts));
  }
  assert.equal(strict(f.launch({ purpose: 'company-forum', mcpProfile: 'full' }).cmd), true, '启动处确实按 none');
});

test('恢复、重启、分支、重拉的边界都改用 carriedMcpProfile（不再直接带回 meta.mcpProfile）', () => {
  const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  assert.match(read('main/ipc/resume-session-handlers.js'), /carriedMcpProfile\(meta\.kind, meta\)/);
  const sh = read('main/ipc/session-handlers.js');
  assert.equal((sh.match(/carriedMcpProfile\(old\.kind, old\)/g) || []).length >= 2, true, '原地重拉与重启两处');
  assert.doesNotMatch(sh, /mcpProfile: old\.mcpProfile[,\s]/);
  assert.match(read('core/session-fork-plan.js'), /carriedMcpProfile\(source\.kind, source\)/);
  assert.match(read('core/session-manager.js'), /mcpProfile: carriedCodeAgentMcp\(s\)/);
  // Claude 照旧
  assert.equal(rec('claude', { meetingId: 'g1' }), 'full');
  assert.equal(rec('claude', {}), 'none');
});
