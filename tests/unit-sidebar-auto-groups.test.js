'use strict';
// 侧栏按工作目录自动归组（2026-12-18 方案 A）：归组 5 条规则。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createAutoGrouper, repoRootOf, stripDate } = require('../renderer/sidebar-auto-groups');

function tree(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-groups-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, 'ws');
  const repo = path.join(ws, '20261103-aihubh-split', 'repo');
  fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'wt1'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'renderer'), { recursive: true });
  // worktree 放在工作根下另一个任务文件夹里：应归回主仓那一组
  const wt = path.join(ws, '20261218-sidebar-autogroup');
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), 'gitdir: ' + path.join(repo, '.git', 'worktrees', 'wt1') + '\n');
  const task = path.join(ws, '20261115-项目协作站', 'docs'); fs.mkdirSync(task, { recursive: true });
  const proj = path.join(root, 'proj', 'sim-proj'); fs.mkdirSync(path.join(proj, 'sched'), { recursive: true }); fs.mkdirSync(path.join(proj, 'mcs'), { recursive: true });
  const other = path.join(root, 'docs', '投研'); fs.mkdirSync(other, { recursive: true });
  const home = path.join(root, 'home'); fs.mkdirSync(home, { recursive: true });
  return { root, ws, repo, wt, task, proj, other, home };
}

test('去日期前缀：只去 8 位日期加分隔符，名字只有日期时保留原名', () => {
  assert.equal(stripDate('20261115-项目协作站'), '项目协作站');
  assert.equal(stripDate('20261103_aihubh-split'), 'aihubh-split');
  assert.equal(stripDate('20261115'), '20261115');
  assert.equal(stripDate('v2-tool'), 'v2-tool');
});

test('git worktree 找回主仓；普通仓库就是自己；不在仓库里返回空', t => {
  const f = tree(t);
  assert.equal(repoRootOf(f.wt), path.resolve(f.repo));
  assert.equal(repoRootOf(path.join(f.repo, 'renderer')), path.resolve(f.repo));
  assert.equal(repoRootOf(f.other), '');
});

test('归组 5 条：项目库 > 工作根任务文件夹（去日期）> 直接开在工作根不成组 > 其他取最后一级文件夹', t => {
  const f = tree(t);
  const g = createAutoGrouper({ homeDir: f.home });
  g.setRoots([f.ws]);
  g.setProjects([{ name: 'sim-proj', path: f.proj }]);
  // 项目库，子目录成子分组
  assert.deepEqual(pick(g.groupOf(path.join(f.proj, 'sched'))), ['sim-proj', 'sched']);
  assert.deepEqual(pick(g.groupOf(f.proj)), ['sim-proj', '']);
  // 工作根下任务文件夹，去日期前缀；worktree（在另一个任务文件夹里）归主仓所在的任务文件夹
  const main = g.groupOf(f.repo), viaWt = g.groupOf(f.wt);
  assert.equal(main.name, 'aihubh-split');
  assert.equal(viaWt.key, main.key, 'worktree 与主仓同一组');
  assert.equal(viaWt.sub, main.sub, 'worktree 与主仓同一个子分组（不多出一个小标题）');
  assert.deepEqual(pick(g.groupOf(f.task)), ['项目协作站', 'docs']);
  // 直接开在工作根本身：不成组
  assert.equal(g.groupOf(f.ws), null);
  // 其他位置：最后一级文件夹名
  assert.deepEqual(pick(g.groupOf(f.other)), ['投研', '']);
  // 用户主目录、相对路径、空：不成组
  assert.equal(g.groupOf(f.home), null);
  assert.equal(g.groupOf('relative\\x'), null);
  assert.equal(g.groupOf(''), null);
});

test('项目库里登记的 worktree（searchRoots）也归到该项目；换了项目库或工作根后重新计算', t => {
  const f = tree(t);
  const g = createAutoGrouper({ homeDir: f.home });
  g.setRoots([f.ws]);
  assert.equal(g.groupOf(f.wt).name, 'aihubh-split');
  const before = g.signature();
  assert.equal(g.setProjects([{ name: 'AI HUB-H', path: f.repo, searchRoots: [f.wt] }]), true);
  assert.ok(g.signature() > before);
  assert.equal(g.groupOf(f.wt).name, 'AI HUB-H');
  assert.equal(g.groupOf(path.join(f.repo, 'renderer')).name, 'AI HUB-H');
  assert.equal(g.setProjects([{ name: 'AI HUB-H', path: f.repo, searchRoots: [f.wt] }]), false, '同一份项目库不重算');
});

test('同一目录只读一次盘（结果缓存）', t => {
  const f = tree(t);
  let stats = 0;
  const countingFs = { statSync: (...a) => { stats++; return fs.statSync(...a); }, readFileSync: (...a) => fs.readFileSync(...a) };
  const g = createAutoGrouper({ fs: countingFs, homeDir: f.home });
  g.setRoots([f.ws]);
  g.groupOf(f.wt); const first = stats;
  for (let i = 0; i < 50; i++) g.groupOf(f.wt);
  assert.equal(stats, first);
});

function pick(group) { return group ? [group.name, group.sub] : null; }
