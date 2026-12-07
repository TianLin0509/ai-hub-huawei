'use strict';
// 范围放行审查回归（2026-12-08，审查 m68 与 AG 的逐条复现）：每条都是审查员给出的真实绕过写法，修复后必须拦住；
// 合法的功能分支推送与深层删除照常范围放行。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { classify, deleteScopeable } = require('../core/member-guard-rules');
const { createMemberGuard } = require('../main/team/member-guard');
const { createTeamService } = require('../main/team/service');

const MT = 'merge' + '_task.py';
const HEADS = new Set(['feat-x', 'feat', 'feat/x']), TAGS = new Set(['v5.6.999', 'v1.0', 'v1']);
const refExists = async (dir, ref) => ref.startsWith('refs/heads/') ? HEADS.has(ref.slice(11)) : ref.startsWith('refs/tags/') ? TAGS.has(ref.slice(10)) : false;
const ctx = (extra = {}) => ({ cwd: 'D:/AIWork/proj/wt', workRoots: ['D:/AIWork'], tempRoots: ['D:/Temp'], allowRoots: ['D:/AIWork/proj/wt'],
  branchOf: async () => 'feat-x', refExists, dirBirth: async () => null, hubDataDir: ['C:/hubdata', 'D:/AIWork/x/hub/data'], hasGitDir: () => false, ...extra });
async function verdict(command, { scoped = true, tool = 'Bash', extra = {} } = {}) {
  let passed = null;
  const hit = await classify({ toolName: tool, toolInput: { command } }, ctx({ ...(scoped ? { scopes: new Set(['git', 'del']), onScopePass: l => { passed = l; } } : {}), ...extra }));
  return hit ? `block:${hit.category}` : passed ? 'scoped' : 'allow';
}

test('AG P0-1 / m68 P1-1: destination spelled heads/main, Main, escaped or quoted, or refs/heads/main is never scopeable', async () => {
  for (const c of ['git push origin HEAD:heads/main', 'git push origin feat:heads/main', 'git push origin feat:Main', 'git push origin ma\\in',
    'git push origin feat:refs/heads/main', 'git push origin HEAD:main', 'git push origin feat:main', 'git push origin "feat:main"',
    'git push origin ma""in', "git push origin 'ma'in", 'git push origin feat:ma"i"n', 'git push origin feat-x:remotes/origin/main'])
    assert.equal(await verdict(c), 'block:git', c);
});

test('AG P0-1⑤ / m68 P1-2: tags and tag-related flags are never scopeable (they trigger the release pipeline)', async () => {
  for (const c of ['git push origin v5.6.999', 'git push origin tag v1.0', 'git push --follow-tags origin feat/x', 'git push --follow-tags origin feat',
    'git push --tags origin', 'git push origin refs/tags/v1', 'git push origin feat-x:refs/tags/v9', 'git push origin v1.0:refs/heads/x'])
    assert.equal(await verdict(c), 'block:git', c);
});

test('AG P0-1②③④ / m68 P1-3: bare pushes, -c, --git-dir, GIT_* environment and --repo are never scopeable', async () => {
  for (const c of ['git push', 'git push origin', 'git -c push.default=upstream push', 'git -c push.default=matching push', 'git -c push.default=matching push origin',
    'git -c remote.origin.push=HEAD:refs/heads/main push origin', 'git -c remote.origin.push=HEAD:main push origin feat-x',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.push GIT_CONFIG_VALUE_0=HEAD:refs/heads/main git push origin feat-x',
    'git --git-dir=D:/AIWork/main-repo/.git push origin feat-x', 'git --git-dir D:/AIWork/main-repo/.git push origin feat-x',
    'GIT_DIR=D:/AIWork/main-repo/.git git push origin feat-x',
    'git push --repo origin main', 'git push --all origin', 'git push origin :feat-y', 'git push origin --delete feat-y'])
    assert.equal(await verdict(c), 'block:git', c);
  // env 前缀在主线解析里认不出是 git（既有问题，解析器已退回主线），但无论如何都不会靠范围放行通过。
  assert.notEqual(await verdict('env GIT_DIR=D:/AIWork/main-repo/.git git push origin feat-x:feat-x'), 'scoped');
});

test('legitimate scoped pushes: exactly git push [-u|--set-upstream] [-f|--force-with-lease] <remote> <branch>:<same branch>', async () => {
  for (const c of ['git push origin feat-x:feat-x', 'git push -u origin feat-x:refs/heads/feat-x', 'git push --set-upstream origin feat/x:feat/x',
    'git push -f origin feat-x:refs/heads/feat-x', 'git push -u --force-with-lease origin feat-x:refs/heads/feat-x', 'git push --force-with-lease -u origin feat:refs/heads/feat'])
    assert.equal(await verdict(c), 'scoped', c);
  assert.equal(await verdict('git push origin feat-x:feat-x', { tool: 'PowerShell' }), 'scoped');
  assert.equal(await verdict('git push origin feat-x:feat-x', { extra: { refExists: async () => { throw Error('git 不在'); } } }), 'block:git', '查不了 ref 就逐条批');
  assert.equal(await verdict('git push origin feat-x:feat-x', { extra: { refExists: undefined } }), 'block:git', '没有 ref 核对就逐条批');
});

test('AG narrow re-review P0-1~P0-3: anything other than the exact shape is never scopeable (separators, prefixes, env, -C, abbreviations)', async () => {
  const R = 'D:/AIWork/main-repo';
  for (const c of [
    // P0-1：前缀命令、命令替换、引号与转义
    'env -S "git push origin feat-x:feat-x"', 'command -- git push origin feat-x:feat-x', 'time -p git push origin feat-x:feat-x', 'exec -a foo git push origin feat-x:feat-x',
    'echo "\\"\'$(git push origin main)\'\\""; git push origin feat-x:feat-x', 'echo "D:\\a\\"; git -C "' + R + '" push origin main',
    // P0-2：多个 -C、跨段设置 GIT_DIR、env -C、cd 之后的命令替换
    'git -C D:/AIWork/other/a/b -C ../../main-repo push origin feat-x:feat-x', 'git -C ' + R + ' push origin feat-x:feat-x',
    'export GIT_DIR=' + R + '/.git && git push origin feat-x:feat-x', 'GIT_DIR=' + R + '/.git; export GIT_DIR; git push origin feat-x:feat-x',
    'set GIT_DIR=D:\\AIWork\\main-repo\\.git&git push origin feat-x:feat-x', 'env -C ' + R + ' git push origin feat-x:feat-x',
    'env --chdir=' + R + ' git push origin feat-x:feat-x', 'cd ' + R + ' && echo "$(git push origin feat-x:feat-x)"', 'cd ' + R + ' && git push origin feat-x:feat-x',
    'GIT_DIR=' + R + '/.git git push origin feat-x:feat-x',
    // P0-3：合并短选项、git 缩写长选项、其他选项
    'git push -df origin feat-x:feat-x', 'git push -fd origin feat-x:feat-x', 'git push -ud origin feat-x:feat-x', 'git push --del origin feat-x:feat-x',
    'git push --fol origin feat-x:feat-x', 'git push --tag origin feat-x:feat-x', 'git push -d origin feat-x:feat-x', 'git push --prune origin feat-x:feat-x',
    'git push --force origin feat-x:refs/heads/feat-x', 'git push -o ci.skip origin feat-x:feat-x', 'git push -u -u origin feat-x:feat-x',
    // 形状之外：HEAD、异名目的、多个 refspec、本地仓库当远端、+ 强推
    'git push origin HEAD:feat-x', 'git push origin feat:feat-y', 'git push origin feat-x:feat-x feat:feat', 'git push . feat-x:feat-x', 'git push ../main-repo feat-x:feat-x',
    'git push origin +feat-x:feat-x', 'git push constructor origin feat-x:feat-x', 'Git push origin feat-x:feat-x'])
    // 不靠范围放行通过：要么照样拦，要么是主线解析本来就认不出的写法（env -S、command --、time -p 这类前缀，属既有问题，见对照脚本）。
    assert.notEqual(await verdict(c), 'scoped', c);
  for (const c of ['git push -df origin feat-x:feat-x', 'git push --fol origin feat-x:feat-x', 'git push --tag origin feat-x:feat-x', 'git push origin HEAD:feat-x',
    'git -C D:/AIWork/other/a/b -C ../../main-repo push origin feat-x:feat-x', 'export GIT_DIR=D:/AIWork/main-repo/.git && git push origin feat-x:feat-x'])
    assert.equal(await verdict(c), 'block:git', c);
  assert.equal(await verdict("$env:GIT_DIR='D:\\AIWork\\main-repo\\.git'; git push origin feat-x:feat-x", { tool: 'PowerShell' }), 'block:git');
});

test('AG narrow re-review P1-2: a forced push must spell the destination refs/heads/<branch> (a bare name could land on a remote tag)', async () => {
  const extra = { refExists: async (dir, ref) => ref === 'refs/heads/v-rem' || (await refExists(dir, ref)) };
  for (const c of ['git push -f origin v-rem:v-rem', 'git push --force-with-lease origin v-rem:v-rem', 'git push origin +feat-x:v-rem', 'git push origin +v-rem:v-rem'])
    assert.equal(await verdict(c, { extra }), 'block:git', c);
  assert.equal(await verdict('git push -f origin v-rem:refs/heads/v-rem', { extra }), 'scoped');
  assert.equal(await verdict('git push origin v-rem:v-rem', { extra }), 'scoped', '不强推时远端有同名标签 git 自己拒绝（下面用真实 git 验证）');
});

test('real git: without force a bare destination that names a remote tag is rejected by git itself; refs/heads/<name> creates a branch', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-dwim-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, windowsHide: true, encoding: 'utf8', stdio: 'pipe' });
  const remote = path.join(root, 'remote.git'), wt = path.join(root, 'wt');
  run(root, 'init', '-q', '--bare', remote); run(root, 'init', '-q', '-b', 'feat-x', wt);
  run(wt, 'commit', '-q', '--allow-empty', '-m', 'a'); run(wt, 'tag', 'v-rem'); run(wt, 'remote', 'add', 'origin', remote);
  run(wt, 'push', '-q', 'origin', 'v-rem', 'feat-x:feat-x'); run(wt, 'tag', '-d', 'v-rem');
  run(wt, 'commit', '-q', '--allow-empty', '-m', 'b'); run(wt, 'branch', 'v-rem');
  const tagBefore = run(remote, 'rev-parse', 'refs/tags/v-rem').trim();
  assert.throws(() => run(wt, 'push', 'origin', 'v-rem:v-rem'), /already exists|rejected/);
  assert.equal(run(remote, 'rev-parse', 'refs/tags/v-rem').trim(), tagBefore, '远端标签没被改');
  run(wt, 'push', '-q', '--force-with-lease', 'origin', 'v-rem:refs/heads/v-rem');
  assert.equal(run(remote, 'rev-parse', 'refs/tags/v-rem').trim(), tagBefore, '强推 refs/heads/ 写法只建分支、不碰标签');
  assert.equal(run(remote, 'rev-parse', 'refs/heads/v-rem').trim(), run(wt, 'rev-parse', 'v-rem').trim());
});

test('m68 re-review P1: a refspec without explicit :dst is never scopeable (remote.origin.push could map it to main)', async () => {
  // 复现：git config remote.origin.push refs/heads/feat-x:refs/heads/main 后，git push origin feat-x 会推到 main。
  for (const c of ['git push origin feat-x', 'git push origin HEAD', 'git push -u origin feat-x', 'git push origin +feat-x', 'git push origin refs/heads/feat-x'])
    assert.equal(await verdict(c), 'block:git', c);
});

// AG P1-4 的六类解析器写法：命令解析已整体退回主线版本（2026-12-08 总负责人定，判据是不开范围放行时不比 origin/main 宽任何一条，
// 对照脚本另附）。这几类在主线上本来就拦不住，属于既有问题；它们不可能靠范围放行通过（上一条用例），另开单处理。

test('AG P1-3 / m68 P2-1: scoped delete never covers protected ancestors, repo roots, the Hub program dir, or PowerShell comma arrays', async () => {
  const base = { workRoots: ['D:/AIWork'], tempRoots: ['D:/Temp'], hubDataDir: ['D:/AIWork/x/hub/data'] };
  assert.equal(deleteScopeable('d:\\aiwork\\x\\hub', base), false, 'Hub 数据目录的上级');
  assert.equal(deleteScopeable('d:\\aiwork\\x\\hub\\data\\teams', base), false, 'Hub 数据目录里面');
  assert.equal(deleteScopeable('d:\\aiwork\\proj\\repo', { ...base, hasGitDir: dir => dir === 'd:\\aiwork\\proj\\repo' }), false, '含 .git 的仓库根');
  assert.equal(deleteScopeable('d:\\aiwork\\proj\\app', { ...base, scopeProtectedDirs: ['D:/AIWork/proj/app/resources'] }), false, 'Hub 程序目录的上级');
  assert.equal(deleteScopeable('d:\\aiwork\\proj\\out', base), true);
  // 嵌套工作根：内层工作根本身和它的一级目录都不算深层
  const nested = { ...base, workRoots: ['D:/AIWork', 'D:/AIWork/team'] };
  assert.equal(deleteScopeable('d:\\aiwork\\team', nested), false);
  assert.equal(deleteScopeable('d:\\aiwork\\team\\proj', nested), false);
  assert.equal(deleteScopeable('d:\\aiwork\\team\\proj\\out', nested), true);
  // 内层工作根的上级（相对外层够深）也不行：删它等于连内层工作根一起删（AG 窄复审 P2-3）
  const deep = { ...base, workRoots: ['D:/W', 'D:/W/a/b/inner'] };
  assert.equal(deleteScopeable('d:\\w\\a\\b', deep), false);
  assert.equal(deleteScopeable('d:\\w\\a\\c', deep), true);
  for (const c of ['Remove-Item -Recurse -Path D:\\AIWork\\proj\\sub,C:\\Windows\\evil', 'Remove-Item -Recurse D:\\AIWork\\proj\\sub,C:\\Windows\\evil'])
    assert.equal(await verdict(c, { tool: 'PowerShell' }), 'block:del', c);
  assert.equal(await verdict('rm -rf D:/AIWork/x/hub'), 'block:del');
  // PowerShell 冒号传参 -Path:目标 / -LiteralPath:目标 也取出来查（AG 窄复审 P2-3，不开范围放行也拦）
  for (const c of ['Remove-Item -Path:C:\\Windows\\x -Recurse', 'Remove-Item -LiteralPath:C:\\Windows\\x'])
    assert.equal(await verdict(c, { tool: 'PowerShell', scoped: false }), 'block:del', c);
  // 真实磁盘：带 .git 的目录（默认检查读文件系统）
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-gitroot-'));
  try {
    fs.mkdirSync(path.join(root, 'a', 'repo', '.git'), { recursive: true });
    assert.equal(deleteScopeable(path.join(root, 'a', 'repo').toLowerCase(), { workRoots: [root] }), false);
    assert.equal(deleteScopeable(path.join(root, 'a', 'plain').toLowerCase(), { workRoots: [root] }), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function guardFixture() {
  const clock = { t: Date.parse('2026-12-08T10:00:00Z') };
  const member = { memberId: 'm3', sid: 'mem-3', title: 't', role: 'r', status: 'active', joinedAt: clock.t - 1000 };
  const teamA = { leadSid: 'lead-A', members: [member] }, teamB = { leadSid: 'lead-B', members: [{ ...member, memberId: 'm1' }] };
  let current = teamA;
  const service = {
    teamOfMember: sid => sid === 'mem-3' ? { team: current, member: current.members[0] } : null,
    teamOfLead: sid => sid === 'lead-A' ? teamA : sid === 'lead-B' ? teamB : null,
    notifyLead() {}, notifyMember() {},
  };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-review-'));
  const guard = createMemberGuard({ getTeamService: () => service, getSession: () => ({ info: { cwd: 'D:\\Work\\x' } }), hubDataDir: dataDir, isolated: true,
    logger: { warn() {} }, branchOf: async () => 'feat-x', birthOf: async () => 0, workRoots: ['D:\\Work'], env: { TEMP: 'D:\\Temp' }, now: () => clock.t, refExists });
  return { guard, clock, dataDir, moveTo: team => { current = team; } };
}

test('m68 P2-2: a scope belongs to the lead who granted it and is void after the member changes team', async t => {
  const f = guardFixture();
  t.after(() => fs.rmSync(f.dataDir, { recursive: true, force: true }));
  const push = async () => (await f.guard.check({ sessionId: 'mem-3', toolName: 'Bash', toolInput: { command: 'git push origin feat-x:feat-x' }, cwd: 'D:\\Work\\x' })).decision;
  f.guard.pass('lead-A', { to: 'm3', scope: 'git', ttl: 60 });
  assert.equal(await push(), 'allow');
  f.moveTo({ leadSid: 'lead-B', members: [{ memberId: 'm1', sid: 'mem-3', status: 'active', joinedAt: 0 }] });
  assert.equal(await push(), 'deny', '换队后旧负责人的放行作废');
  f.moveTo({ leadSid: 'lead-A', members: [{ memberId: 'm3', sid: 'mem-3', status: 'active', joinedAt: 0 }] });
  assert.equal(await push(), 'deny', '作废后不会因为回到原队又生效');
});

test('AG P2-4: a tiny TTL is rounded up to one minute instead of echoing 0', async t => {
  const f = guardFixture();
  t.after(() => fs.rmSync(f.dataDir, { recursive: true, force: true }));
  assert.equal(f.guard.pass('lead-A', { to: 'm3', scope: 'del', ttl: 0.001 }).validMinutes, 1);
});

test('default ref lookup uses real git: a local branch is scopeable, a same-named tag or a tag is not', async t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-refs-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, windowsHide: true, encoding: 'utf8' });
  git('init', '-q', '-b', 'feat-x'); fs.writeFileSync(path.join(repo, 'a'), '1'); git('add', '.'); git('commit', '-qm', 'a');
  git('tag', 'v9'); git('branch', 'dup'); git('tag', 'dup');
  const service = { teamOfMember: sid => sid === 'm' ? { team: { leadSid: 'L', members: [] }, member: { memberId: 'm1', sid: 'm', joinedAt: 0 } } : null, notifyLead() {} };
  const guard = createMemberGuard({ getTeamService: () => service, getSession: () => ({ info: { cwd: repo } }), isolated: true, logger: { warn() {} }, workRoots: [] });
  await guard.check({ sessionId: 'm', toolName: 'Bash', toolInput: { command: 'git push origin feat-x:feat-x' }, cwd: repo });
  assert.equal(guard._state.lastBlocked.get('m').scopeable, true, '本地分支 feat-x');
  await guard.check({ sessionId: 'm', toolName: 'Bash', toolInput: { command: 'git push origin v9:feat-v9' }, cwd: repo });
  assert.equal(guard._state.lastBlocked.get('m').scopeable, false, '标签');
  await guard.check({ sessionId: 'm', toolName: 'Bash', toolInput: { command: 'git push origin dup:dup' }, cwd: repo });
  assert.equal(guard._state.lastBlocked.get('m').scopeable, false, '分支和标签同名');
});

test('AG P1-2: during a teammate-triggered turn the lead cannot allow, pass or dismiss either', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-lock-'));
  try {
    const svc = createTeamService({ getHubDataDir: () => dir, logger: { warn() {} }, teammates: () => ({ isLocked: () => true }),
      sessionManager: { getSession: id => id === 'lead-0001' ? { id, kind: 'codeagent', status: 'idle' } : null, isAgentTurnActive: () => false } });
    for (const [action, args] of [['allow', { memberA: 'm1', memberB: 'm2', allow: true, wake: true }], ['pass', { to: 'm1', scope: 'git' }], ['dismiss', { memberId: 'm1' }],
      ['propose', { goal: 'g', members: [] }], ['send', { to: 'm1', message: 'x' }], ['restart', { memberId: 'm1' }]])
      await assert.rejects(svc.invoke('lead-0001', action, args), /队友的回复或状态通知触发/, action);
    svc.freeze(); svc.stop();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
