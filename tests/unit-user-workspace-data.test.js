'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path'), os = require('node:os'), fs = require('node:fs');
const cat = require('../core/app-update/version-catalog');
const { discoverCompletionArtifacts } = require('../core/completion-artifacts');
const { syncProjectMcp, PROJECT_MCP_MARK } = require('../core/project-mcp-neutral');
const { isPrivateSessionRow } = require('../core/community-crew/local-knowledge');

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-work-files-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const data = path.join(tmp, '.ai-hub-community');
  const work = path.join(data, 'workspaces', 'user');
  fs.mkdirSync(work, { recursive: true });
  return { data, work };
}
test('回退备份跳过工作文件，还原旧清单也不覆盖或删除用户文件', t => {
  const { data, work } = fixture(t);
  const file = path.join(work, '计划.txt'), project = path.join(work, '项目.json');
  fs.writeFileSync(file, '旧计划');
  fs.writeFileSync(path.join(data, 'config.json'), '{}');
  const b = cat.backupForRollback(data, { from: '5.6.389', to: '5.6.388' });
  const manifest = path.join(b.dir, 'backup.json');
  const doc = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const rel = 'workspaces/user/计划.txt';
  const included = doc.list.some(f => f.rel === rel);
  if (!included) {
    fs.mkdirSync(path.dirname(path.join(b.dir, 'files', rel)), { recursive: true });
    fs.copyFileSync(file, path.join(b.dir, 'files', rel));
    doc.list.push({ rel, bytes: fs.statSync(file).size });
  }
  doc.absent = ['workspaces/user/项目.json'];
  fs.writeFileSync(manifest, JSON.stringify(doc));
  fs.writeFileSync(file, '最新计划');
  fs.writeFileSync(project, '{}');
  cat.scheduleRestore(data, b.dir);
  assert.equal(cat.applyPendingRestore(data).ok, true);
  assert.equal(fs.readFileSync(file, 'utf8'), '最新计划');
  assert.ok(fs.existsSync(project));
  assert.equal(included, false);
});
test('默认工作区交付卡可识别报告，凭据、相似目录和 Hub 自身数据继续拦截', t => {
  const { data, work } = fixture(t);
  for (const [dir, name, count] of [[work, '报告.html', 1], [work, 'token.txt', 0],
    [path.join(work, '.claude'), '配置.txt', 0], [path.join(data, 'workspaces', 'user2'), '报告.html', 0],
    [path.join(data, 'transcripts'), '会话.md', 0]]) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'report');
    assert.equal(discoverCompletionArtifacts('已生成 ' + file, dir).length, count, file);
  }
});
test('工作区项目的 .mcp.json 不受内部工具增删影响', t => {
  const { data, work } = fixture(t);
  const file = path.join(work, '.mcp.json'), config = path.join(data, 'tools.json');
  fs.writeFileSync(config, '{"mcpServers":{"example":{"command":"example"}}}');
  syncProjectMcp(work, config, data);
  assert.ok(!fs.existsSync(file));
  fs.writeFileSync(file, 'user');
  fs.writeFileSync(path.join(work, PROJECT_MCP_MARK), 'old');
  syncProjectMcp(work, null, data);
  assert.equal(fs.readFileSync(file, 'utf8'), 'user');
});
test('普通工作区会话可查，私密目录仍过滤', t => {
  const { data, work } = fixture(t);
  assert.equal(isPrivateSessionRow({ cwd: work }, data), false);
  for (const dir of [path.join(work, 'secrets'), path.join(data, 'workspaces', 'user2'), data]) {
    assert.equal(isPrivateSessionRow({ cwd: dir }, data), true);
  }
});
