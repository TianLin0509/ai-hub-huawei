'use strict';
// 2026-12-22 绿区真机：新版 Claude Code 对 --add-dir 的目录弹「Adding a new directory … trust?」（默认高亮 No），
// Hub 只预写了工作目录的信任，助理会话卡在这一框 6 分钟。修法：启动前把工作目录和附加目录一起预写信任（一次读写）。
// 旧代码：ensureClaudeProjectTrusted 只认单个目录（传数组直接失败），两条 Claude 终端启动路径都只信任 spawnCwd。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const trust = require('../core/claude-project-trust.js');

const temp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'adddir-trust-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const key = d => path.resolve(d).replace(/\\/g, '/');
function countingFs() {
  let writes = 0, reads = 0;
  return { impl: { ...fs, readFileSync: (...a) => { reads++; return fs.readFileSync(...a); }, writeFileSync: (...a) => { writes++; return fs.writeFileSync(...a); } }, get writes() { return writes; }, get reads() { return reads; } };
}

test('工作目录 + 附加目录：一次读、一次写，全部写成已信任；不动其他字段', t => {
  const root = temp(t), cfg = path.join(root, 'cfg'), cwd = path.join(root, 'work'), tr = path.join(root, 'data', 'transcripts'), briefs = path.join(root, 'data', 'orchestration', 'project-briefs');
  for (const d of [cfg, cwd, tr, briefs]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(cfg, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: { [key(tr)]: { allowedTools: ['Read'] } } }));
  const c = countingFs();
  const r = trust.ensureClaudeProjectTrusted([cwd, tr, briefs], { configDir: cfg, fsImpl: c.impl });
  assert.equal(r.ok, true); assert.equal(r.changed, true); assert.equal(r.projectKey, key(cwd));
  assert.equal(c.reads, 1, '状态文件只读一次'); assert.equal(c.writes, 1, '只写一次');
  const state = JSON.parse(fs.readFileSync(path.join(cfg, '.claude.json'), 'utf8'));
  for (const d of [cwd, tr, briefs]) assert.equal(state.projects[key(d)].hasTrustDialogAccepted, true, d);
  assert.deepEqual(state.projects[key(tr)].allowedTools, ['Read'], '已有项目字段保留');
  assert.equal(state.hasCompletedOnboarding, true);
  // 再来一次：全部已信任，不写
  const c2 = countingFs();
  assert.equal(trust.ensureClaudeProjectTrusted([cwd, tr, briefs], { configDir: cfg, fsImpl: c2.impl }).reason, 'already-trusted');
  assert.equal(c2.writes, 0);
});

test('单个目录的旧调用照旧；空项被忽略', t => {
  const root = temp(t), cfg = path.join(root, 'cfg'), cwd = path.join(root, 'work');
  fs.mkdirSync(cfg); fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cfg, '.claude.json'), '{}');
  assert.equal(trust.ensureClaudeProjectTrusted(cwd, { configDir: cfg }).ok, true);
  assert.equal(trust.ensureClaudeProjectTrusted([cwd, '', null], { configDir: cfg }).reason, 'already-trusted');
  const state = JSON.parse(fs.readFileSync(path.join(cfg, '.claude.json'), 'utf8'));
  assert.deepEqual(Object.keys(state.projects), [key(cwd)]);
});

test('Claude 与 DeepSeek（Claude 外壳）两条终端启动路径：附加目录与工作目录一起预写信任', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  const calls = src.match(/ensureClaudeProjectTrusted\(\[spawnCwd, \.\.\.claudeNativeAddDirs\(opts\.addDirs, \{ hubDirs: opts\.purpose !== 'teammate-visitor' \}\)\.map\(dir => path\.resolve\(spawnCwd, dir\)\)\]/g) || [];
  assert.equal(calls.length, 2);
  assert.doesNotMatch(src, /ensureClaudeProjectTrusted\(spawnCwd,/, '不再有只信任工作目录的启动调用');
});

test('状态文件读取出错（非「不存在」）：不写、不覆盖用户配置', t => {
  const root = temp(t), cfg = path.join(root, 'cfg'), cwd = path.join(root, 'work');
  fs.mkdirSync(cfg); fs.mkdirSync(cwd);
  const file = path.join(cfg, '.claude.json'); fs.writeFileSync(file, '{"keep":1}');
  let writes = 0;
  const impl = { ...fs, readFileSync: () => { const e = new Error('EIO'); e.code = 'EIO'; throw e; }, writeFileSync: (...a) => { writes++; return fs.writeFileSync(...a); } };
  const r = trust.ensureClaudeProjectTrusted([cwd], { configDir: cfg, fsImpl: impl });
  assert.equal(r.ok, false); assert.equal(r.reason, 'unreadable-state'); assert.equal(writes, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"keep":1}');
  // 文件确实不存在、且是 Hub 自己的独立配置目录：照旧新建
  const cfg2 = path.join(root, 'cfg2'); fs.mkdirSync(cfg2);
  assert.equal(trust.ensureClaudeProjectTrusted([cwd], { configDir: cfg2 }).ok, true);
});
