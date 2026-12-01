'use strict';
// 新装的 CLI 跟随「Hub 工作文件根目录」放到 D 盘等（2026-12-01）：先查根目录在不在，旧装、新装两处都认。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const roots = require('../core/work-file-root');
const registry = require('../core/cli-tools/registry');

test.afterEach(() => roots.configure());

function sandbox(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tools-root-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const data = path.join(tmp, 'data');
  fs.mkdirSync(data, { recursive: true });
  return { tmp, data, env: { CLAUDE_HUB_DATA_DIR: data } };
}
// 在某个 tools 根下放一份「已装好」的 git。
function fakeInstall(toolsDir, version) {
  const bin = path.join(toolsDir, 'git', version, 'bin', 'git.exe');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '');
  const installed = registry.readInstalled(toolsDir);
  registry.writeInstalled(toolsDir, { tools: { ...installed.tools, git: { version, dir: `git/${version}`, bin: 'bin/git.exe' } } });
}

test('没设根目录：装在数据目录 tools，查找也只看那里（默认用户行为不变）', t => {
  const { data, env } = sandbox(t);
  roots.configure();
  assert.equal(registry.toolsRoot(env), path.join(data, 'tools'));
  assert.deepEqual(registry.toolsRoots(env), [path.resolve(data, 'tools')]);
  fakeInstall(path.join(data, 'tools'), '2.40');
  assert.equal(registry.managed('git', env).version, '2.40');
});

test('设了根目录且盘在：新装去根目录；设之前装在 C 盘的照样认，新装好的优先', t => {
  const { tmp, data, env } = sandbox(t);
  const root = path.join(tmp, 'D');
  fs.mkdirSync(root);
  roots.configure(root);
  assert.equal(registry.toolsRoot(env), path.join(root, 'tools'));
  fakeInstall(path.join(data, 'tools'), '2.40');
  assert.equal(registry.managed('git', env).version, '2.40', '旧装的仍能找到');
  assert.ok(registry.managed('git', env).dir.startsWith(path.join(data, 'tools')));
  fakeInstall(path.join(root, 'tools'), '2.45');
  assert.equal(registry.managed('git', env).version, '2.45', '新装的优先');
  assert.ok(registry.managed('git', env).bin.startsWith(path.join(root, 'tools')));
});

test('根目录所在盘不在了（拔掉、断开）：新装回到数据目录，旧装照常可用', t => {
  const { tmp, data, env } = sandbox(t);
  const root = path.join(tmp, 'D');
  fs.mkdirSync(root);
  roots.configure(root);
  fakeInstall(path.join(data, 'tools'), '2.40');
  fakeInstall(path.join(root, 'tools'), '2.45');
  fs.renameSync(root, root + '-offline');
  assert.equal(registry.toolsRoot(env), path.join(data, 'tools'), '不往不存在的盘装');
  assert.equal(registry.managed('git', env).version, '2.40', '回落到数据目录里那份');
});

test('根目录路径太深：新装仍放原位置（DSH 路径要留在 260 字符内），已装在那里的照样认', t => {
  const { tmp, data, env } = sandbox(t);
  const deep = path.join(tmp, 'a'.repeat(40), 'b'.repeat(40));
  fs.mkdirSync(deep, { recursive: true });
  roots.configure(deep);
  assert.ok(path.join(deep, 'tools').length > Math.max(path.join(data, 'tools').length, 60));
  assert.equal(registry.toolsRoot(env), path.join(data, 'tools'));
  fakeInstall(path.join(deep, 'tools'), '2.45');
  assert.equal(registry.managed('git', env).version, '2.45');
});

test('换过根目录：以前根目录里装的也认；测试指定 AI_HUB_CLI_TOOLS_DIR 时只用它', t => {
  const { tmp, data } = sandbox(t);
  const first = path.join(tmp, 'first'), second = path.join(tmp, 'second');
  fs.mkdirSync(first); fs.mkdirSync(second);
  roots.configure(second, [first]);
  const env = { CLAUDE_HUB_DATA_DIR: data };
  fakeInstall(path.join(first, 'tools'), '2.30');
  assert.equal(registry.managed('git', env).version, '2.30');
  const only = path.join(tmp, 'only');
  const pinned = { AI_HUB_CLI_TOOLS_DIR: only, CLAUDE_HUB_DATA_DIR: data };
  assert.equal(registry.toolsRoot(pinned), path.resolve(only));
  assert.deepEqual(registry.toolsRoots(pinned), [path.resolve(only)]);
  assert.equal(registry.managed('git', pinned), null);
});

test('几处都装着时取最近装的那份：盘掉线期间装到数据目录的新版，盘回来后不被根目录里的旧版盖住', t => {
  const { tmp, data, env } = sandbox(t);
  const root = path.join(tmp, 'D');
  fs.mkdirSync(root);
  roots.configure(root);
  const put = (toolsDir, version, installedAt) => {
    const bin = path.join(toolsDir, 'git', version, 'bin', 'git.exe');
    fs.mkdirSync(path.dirname(bin), { recursive: true }); fs.writeFileSync(bin, '');
    registry.writeInstalled(toolsDir, { tools: { git: { version, dir: `git/${version}`, bin: 'bin/git.exe', installedAt } } });
  };
  put(path.join(root, 'tools'), '2.40', '2026-11-01T00:00:00.000Z');
  put(path.join(data, 'tools'), '2.45', '2026-12-01T00:00:00.000Z');
  assert.equal(registry.managed('git', env).version, '2.45');
  put(path.join(root, 'tools'), '2.50', '2026-12-02T00:00:00.000Z');
  assert.equal(registry.managed('git', env).version, '2.50');
});

test('网络共享上的根目录不放 CLI：新装仍放数据目录', t => {
  const { data, env } = sandbox(t);
  const unc = '\\\\fileserver\\share\\HubFiles';
  assert.ok(unc.startsWith('\\\\') && !unc.startsWith('\\\\\\'), 'fixture is a real UNC path');
  roots.configure(unc);
  assert.equal(require('../core/work-file-root').current(), path.resolve(unc));
  // 判网络路径在查盘之前，不会去访问这台不存在的服务器。
  assert.equal(registry.toolsRoot(env), path.join(data, 'tools'));
  assert.deepEqual(registry.toolsRoots(env), [path.resolve(data, 'tools')]);
});
