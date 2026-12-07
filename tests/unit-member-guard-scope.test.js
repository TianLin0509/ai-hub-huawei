'use strict';
// 范围放行（2026-12-06 从上游版本移植）：hub-team pass --to <成员> --scope del|git [--ttl 分钟]。
// git 只覆盖推非受保护主干分支；del 只覆盖工作根第 2 层以下与临时目录；推/改主干、合入脚本、②④⑤ 永远逐条批。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { classify, deleteScopeable } = require('../core/member-guard-rules');
const { createMemberGuard } = require('../main/team/member-guard');

const bash = command => ({ toolName: 'Bash', toolInput: { command } });
// 本地 ref 替身：功能分支 feat/x、feat-x 存在，v1 / v1.0 / v5.6.999 是标签（范围放行 git 要核对来源是本地分支、且没有同名标签）。
const HEADS = new Set(['feat/x', 'feat-x', 'feat']), TAGS = new Set(['v1', 'v1.0', 'v5.6.999']);
const refExists = async (dir, ref) => ref.startsWith('refs/heads/') ? HEADS.has(ref.slice(11)) : ref.startsWith('refs/tags/') ? TAGS.has(ref.slice(10)) : false;
const MT = 'merge' + '_task.py';

test('rules: explicit pushes of local feature branches are scopeable; trunk, --all, wildcards and the merge script are not', async () => {
  const ctx = { cwd: 'D:\\Work\\x', branchOf: async () => 'feat/x', refExists };
  const s = async cmd => (await classify(bash(cmd), ctx))?.scopeable;
  assert.equal(await s('git push origin feat/x:feat/x'), true);
  assert.equal(await s('git push origin feat/x'), false, '没写 :dst 时推到哪由 remote.<name>.push 决定：逐条批（m68 复审）');
  assert.equal(await s('git push'), false, '裸 git push 推到哪由 push.default / 上游决定：逐条批（审查 AG P0-1②）');
  assert.equal(await s('git push origin HEAD:feat/x'), false, '只认 <分支>:<同名分支>，HEAD 不算（AG 窄复审，总负责人定）');
  assert.equal(await s('git push origin feat/x:refs/heads/feat/x'), true);
  assert.equal(await s('git push origin main'), false);
  assert.equal(await s('git push origin feat/x:develop'), false, 'HUB-H 默认 develop 也是主干');
  assert.equal(await s('git push --all origin'), false);
  assert.equal(await s('git push origin "feat/*"'), false);
  assert.equal(await s('git push origin refs/tags/v1'), false);
  assert.equal(await s(`python ${MT} 12`), false);
  assert.equal(await s('git push origin feat/x:feat/y'), false, '目的必须和来源同名');
});

test('rules: deletes two levels under a work root or inside temp are scopeable; the root, first-level dirs and Hub data are not', () => {
  const ctx = { workRoots: ['D:\\Work'], tempRoots: ['D:\\Temp'], hubDataDir: ['C:\\Users\\u\\.ai-hub-community'] };
  assert.equal(deleteScopeable('D:\\Work\\proj\\out', ctx), true);
  assert.equal(deleteScopeable('D:\\Work\\proj', ctx), false);
  assert.equal(deleteScopeable('D:\\Work', ctx), false);
  assert.equal(deleteScopeable('D:\\Temp\\x', ctx), true);
  assert.equal(deleteScopeable('D:\\Temp', ctx), false);
  assert.equal(deleteScopeable('C:\\Users\\u\\.ai-hub-community\\logs', ctx), false);
  assert.equal(deleteScopeable('C:\\Windows\\x', ctx), false);
});

test('rules: with a scope open, scopeable hits pass and are reported; any other hit in the same command still blocks', async () => {
  const ctx = { cwd: 'D:\\Work\\x', branchOf: async () => 'feat/x', refExists, workRoots: ['D:\\Work'], tempRoots: ['D:\\Temp'], scopes: new Set(['git', 'del']) };
  let seen = null;
  assert.equal(await classify(bash('rm -rf D:/Work/other/out && rm -rf D:/Temp/x'), { ...ctx, onScopePass: l => { seen = l; } }), null);
  assert.deepEqual(seen.map(x => x.category), ['del', 'del']);
  seen = null;
  assert.equal(await classify(bash('git push origin feat/x:feat/x'), { ...ctx, onScopePass: l => { seen = l; } }), null);
  assert.deepEqual(seen.map(x => x.category), ['git']);
  assert.equal((await classify(bash('git push origin feat/x:feat/x && rm -rf D:/Work/other/out'), ctx)).category, 'git', '推送只认整条命令就是一条 git push');
  const hit = await classify(bash('git push origin feat/x:feat/x && git push origin main'), ctx);
  assert.equal(hit.category, 'git');
  assert.match(hit.reason, /git push/);
  assert.equal(hit.scopeable, false);
  assert.equal((await classify(bash('rm -rf D:/Work/other/out && taskkill /IM node.exe /F'), ctx)).category, 'hub');
  assert.equal((await classify(bash('rm -rf D:/Work/other'), ctx)).category, 'del', '一级项目目录不能范围放行');
});

function fixture() {
  const memberNotes = [], notes = [];
  const clock = { t: Date.parse('2026-12-06T10:00:00Z') };
  const team = { leadSid: 'lead-1', members: [{ memberId: 'm3', sid: 'mem-3', title: 't', role: 'r', status: 'active', joinedAt: clock.t - 1000 }] };
  const service = {
    teamOfMember: sid => sid === 'mem-3' ? { team, member: team.members[0] } : null,
    teamOfLead: sid => sid === 'lead-1' ? team : null,
    notifyLead: (leadSid, text, opts) => { notes.push({ text, opts }); },
    notifyMember: (leadSid, memberId, text) => { memberNotes.push({ memberId, text }); },
  };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-scope-'));
  const guard = createMemberGuard({ getTeamService: () => service, getSession: () => ({ info: { cwd: 'D:\\Work\\x' } }), hubDataDir: dataDir, isolated: true,
    logger: { warn() {} }, branchOf: async () => 'feat/x', birthOf: async () => 0, workRoots: ['D:\\Work'], env: { TEMP: 'D:\\Temp' }, now: () => clock.t, refExists });
  return { guard, notes, memberNotes, clock, dataDir };
}

test('guard: --scope git lets repeated feature pushes through for the TTL, trunk pushes stay blocked, and expiry restores blocking', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dataDir, { recursive: true, force: true }));
  const push = async cmd => (await f.guard.check({ sessionId: 'mem-3', ...bash(cmd), cwd: 'D:\\Work\\x' })).decision;
  assert.equal(await push('git push origin feat/x:feat/x'), 'deny');
  assert.match(f.notes[0].text, /--scope git/, '可范围放行的拦截提示负责人可用 --scope');
  const r = f.guard.pass('lead-1', { to: 'm3', scope: 'git', ttl: 45 });
  assert.equal(r.scope, 'git'); assert.equal(r.validMinutes, 45);
  assert.match(f.memberNotes[0].text, /范围放行.*45 分钟/);
  assert.equal(await push('git push origin feat/x:feat/x'), 'allow');
  assert.equal(await push('git push origin feat/x:feat/x'), 'allow', '范围内不再逐条拦');
  assert.equal(await push('git push origin main'), 'deny');
  assert.match(fs.readFileSync(path.join(f.dataDir, 'logs', 'member-guard.jsonl'), 'utf8'), /"event":"passed-scope"/);
  f.clock.t += 46 * 60 * 1000;
  assert.equal(await push('git push origin feat/x:feat/x'), 'deny', '过期后恢复逐条拦');
});

test('guard: scope arguments are validated; TTL is capped at 120 minutes; a last block outside the scope is called out', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dataDir, { recursive: true, force: true }));
  assert.throws(() => f.guard.pass('lead-1', { to: 'm3', scope: 'hub' }), /del 或 git/);
  assert.throws(() => f.guard.pass('lead-1', { to: 'm3', scope: 'del', ttl: -1 }), /分钟数/);
  assert.throws(() => f.guard.pass('mem-3', { to: 'm3', scope: 'del' }), /只有负责人/);
  assert.equal(f.guard.pass('lead-1', { to: 'm3', scope: 'del', ttl: 999 }).validMinutes, 120);
  assert.equal(f.guard.pass('lead-1', { to: 'm3', scope: 'git' }).validMinutes, 30, '默认 30 分钟，且不要求先有被拦的命令');
  await f.guard.check({ sessionId: 'mem-3', ...bash('git push origin main') });
  const r = f.guard.pass('lead-1', { to: 'm3', scope: 'git' });
  assert.match(r.note, /不在范围内/);
  assert.equal((await f.guard.check({ sessionId: 'mem-3', ...bash('rm -rf D:/Work/other/out'), cwd: 'D:\\Work\\x' })).decision, 'allow');
  assert.equal((await f.guard.check({ sessionId: 'mem-3', ...bash('rm -rf D:/Work/other'), cwd: 'D:\\Work\\x' })).decision, 'deny');
});

// 与卡片成员守卫（rel/251 卡片化）的衔接：卡片组队成员走同一份 check()，范围放行照样生效；
// 但判定出错时卡片一律拒（guardError），范围放行盖不住；安全网 audit 不看范围放行（工具没经过权限请求就执行了，照样报守卫失效）。
// 卡片成员（checkCard）随「成员卡片模式」一起上线；这条线还没合进主线时跳过（守卫里没有 checkCard）。
const NO_CARD = typeof require('../main/team/member-guard').createMemberGuard({}).checkCard !== 'function' && '主线还没有成员卡片模式（checkCard）';
test('card members: --scope applies through checkCard, but never turns a guard error into allow', { skip: NO_CARD }, async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dataDir, { recursive: true, force: true }));
  f.guard.pass('lead-1', { to: 'm3', scope: 'git' });
  const card = req => f.guard.checkCard({ sessionId: 'mem-3', cwd: 'D:\\Work\\x', ...req });
  const ok = await card(bash('git push origin feat/x:feat/x'));
  assert.equal(ok.decision, 'allow'); assert.equal(ok.scoped, true);
  assert.equal((await card(bash('git push origin main'))).decision, 'deny');
  // 判定过程中抛错（这里让读取命令时抛错）：卡片方式必须拒绝，并标 guardError
  const boom = { toolName: 'Bash', toolInput: { get command() { throw new Error('读不出命令'); } } };
  const v = await card(boom);
  assert.equal(v.decision, 'deny');
  assert.equal(v.guardError, true);
  assert.notEqual(v.scoped, true);
});

test('card audit (a guarded tool ran without a permission request) ignores scopes and still reports the bypass', { skip: NO_CARD }, async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dataDir, { recursive: true, force: true }));
  f.guard.pass('lead-1', { to: 'm3', scope: 'git', ttl: 60 });
  const v = await f.guard.checkCard({ sessionId: 'mem-3', ...bash('git push origin feat/x:feat/x'), cwd: 'D:\\Work\\x', audit: true });
  assert.equal(v.decision, 'deny');
  assert.ok(f.notes.some(n => /守卫失效/.test(n.text)), '负责人收到守卫失效提醒');
});
