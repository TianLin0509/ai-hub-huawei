'use strict';
// 2026-12-17 终端方式起 Claude 慢：PTY 继承 ConPTY 光标时，ConPTY 一起来就发光标位置查询 ESC[6n，收到应答前整个 PTY 卡住，
// Claude 要等渲染端终端接上替它答。绿区 352 实测点新建后 3.7 s 才创建 claude.exe（卡片 0.5 s），终端就绪 4.7 s vs 裸跑 1.0 s；
// 本机探针（probe/20261217-conpty-cursor-probe.js）：继承且不应答 12 s 仍卡住，立刻应答或不继承都约 0.3 s。
// 锁住：真实建会话路径里 Claude 终端（新建、带 id、claude-resume、带 effort/model/权限）不继承；PowerShell 等其他终端维持原样；
// 环境开关 AI_HUB_CLAUDE_PTY_INHERIT_CURSOR=1 逐字回到旧做法。在改动前的代码上第一条会失败（Claude 终端 inheritCursor=true）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CAPTURE = path.join(__dirname, 'fixtures', 'channel-switch-off-capture.js');
function capture(extraEnv = {}, cases = null) {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-inherit-out-')), 'snapshot.json');
  const r = spawnSync(process.execPath, [CAPTURE, ROOT, out], { cwd: ROOT, windowsHide: true, encoding: 'utf8', timeout: 120000,
    env: { ...process.env, CAPTURE_PTY_INHERIT: '1', CAPTURE_EXTRA_ENV: JSON.stringify(extraEnv), ...(cases ? { CAPTURE_CASES: JSON.stringify(cases) } : {}) } });
  assert.equal(r.status, 0, 'capture failed: ' + String(r.stderr || '').slice(-2000));
  const snap = JSON.parse(fs.readFileSync(out, 'utf8'));
  fs.rmSync(path.dirname(out), { recursive: true, force: true });
  return snap;
}
const ptyByKind = snap => snap.flatMap(c => c.spawns.filter(s => s.mode === 'pty').map(s => ({ kind: c.kind, opts: c.opts.join(','), inherit: s.inheritCursor })));
const isClaude = k => /^claude/.test(k);

test('Claude 终端不继承 ConPTY 光标；PowerShell 终端维持原样', () => {
  const rows = ptyByKind(capture());
  const claude = rows.filter(r => isClaude(r.kind));
  assert.ok(claude.length >= 4, '采集到的 Claude 终端用例太少：' + JSON.stringify(rows));
  for (const r of claude) assert.equal(r.inherit, false, `${r.kind} ${r.opts}`);
  const ps = rows.find(r => r.kind === 'powershell');
  assert.ok(ps, '缺 PowerShell 用例');
  assert.equal(ps.inherit, true, 'PowerShell 终端不在本次改动范围');
});

test('开关 AI_HUB_CLAUDE_PTY_INHERIT_CURSOR=1：Claude 终端回到继承', () => {
  const rows = ptyByKind(capture({ AI_HUB_CLAUDE_PTY_INHERIT_CURSOR: '1' })).filter(r => isClaude(r.kind));
  assert.ok(rows.length >= 4);
  for (const r of rows) assert.equal(r.inherit, true, `${r.kind} ${r.opts}`);
});

// deepseek-claude 要有 Token Plan Key 才会起终端；只在采集子进程里放一个假 Key（不发请求）
const DS_ENV = { AI_HUB_TOKEN_PLAN_KEY: 'sk-test-capture' };
const EXTRA_CASES = [
  ['deepseek-claude', {}],
  ['claude', { noInheritCursor: true }],
];

test('跑在 Claude Code 上的 DeepSeek 终端同样不继承；带 noInheritCursor 的 Claude 终端也不继承', () => {
  const rows = ptyByKind(capture(DS_ENV, EXTRA_CASES));
  const ds = rows.filter(r => r.kind === 'deepseek-claude');
  assert.ok(ds.length >= 1, '缺 deepseek-claude 终端用例：' + JSON.stringify(rows));
  for (const r of rows) assert.equal(r.inherit, false, `${r.kind} ${r.opts}`);
});

test('开关为 1 时：noInheritCursor 仍然生效（不继承），普通 deepseek-claude 回到继承', () => {
  const rows = ptyByKind(capture({ ...DS_ENV, AI_HUB_CLAUDE_PTY_INHERIT_CURSOR: '1' }, EXTRA_CASES));
  const ni = rows.find(r => /noInheritCursor=true/.test(r.opts));
  assert.ok(ni, '缺 noInheritCursor 用例：' + JSON.stringify(rows));
  assert.equal(ni.inherit, false);
  const ds = rows.find(r => r.kind === 'deepseek-claude');
  assert.ok(ds);
  assert.equal(ds.inherit, true);
});

test('判定函数：有 Claude 启动命令才关，开关为 1 时不关', () => {
  const { claudePtyInheritOff } = require('../core/session-manager')._private;
  assert.equal(claudePtyInheritOff({ cmd: ' claude\r\n' }, {}), true);
  assert.equal(claudePtyInheritOff(null, {}), false);
  assert.equal(claudePtyInheritOff({ cmd: ' claude\r\n' }, { AI_HUB_CLAUDE_PTY_INHERIT_CURSOR: '1' }), false);
});
