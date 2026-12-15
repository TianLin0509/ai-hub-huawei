'use strict';
// Issue #923（2026-12-15）：蒸馏自己报「所选模型没开通或已下线」，换默认模型也一样。
//   根因一：蒸馏的一问一答固定在 <Hub 数据目录>/feature-agent-cwd 启动（普通文件夹），公司 CodeAgent 对外部模型按启动目录管控，
//           普通文件夹走部门策略被拦下；分身被拦时会换到本人在主页开过的公司代码仓库再试（core/avatar/trusted-cwd.js），蒸馏没有。
//   根因二：「部门已启用外部模型管控，外部模型不可用」被 modelUnavailable 的宽正则归成「所选模型没开通或已下线」，误导用户。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const SD = require('../core/self-distill');
const { createSelfDistillService } = require('../main/self-distill-service');

// core/codeagent-screen-error.js 里的真实样本，经 core/feature-agent-run.js 包成「所选模型未能回答：…」。
const POLICY = '所选模型未能回答：部门已启用外部模型管控，外部模型不可用。请联系部门管理员关闭管控，或申请开通内部模型。 [SessionRequestError_002]';
const NOW = Date.UTC(2026, 11, 15, 4, 0);
const MINE = ['行', '好嘞', '我看下', '仿真结果出来了吗', '这个调度方案再对一下', '这周把仿真的结果整理成一页发给大家', '好嘞', '行'];
const GOOD = JSON.stringify({ tone: ['先给判断'], examples: [{ cat: 'chat', text: '周末去哪玩' }] });

function temp(t, prefix) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
// 每个用例一个助理目录，由 temp() 登记清理（审查 P2：原来每次取助理都新建临时目录且不清理）。
function assistantFor(t) {
  const dir = temp(t, 'sd-923-a-');
  return () => assistant(dir);
}
function assistant(dir) {
  const rows = [];
  for (let i = 0; i < 40; i += 1) {
    const at = NOW - (i + 1) * 3 * 3600000;
    rows.push({ id: 'a' + i, at, a: 'u1', t: '别人的话' + i });
    rows.push({ id: 'b' + i, at: at + 120000, a: 'me', m: 1, t: MINE[i % MINE.length], ct: 'TEXT' });
  }
  return {
    dir,
    snapshot: () => ({ login: { ok: true, uid: 'me' }, conversations: [], messages: {} }),
    archive: { owner: () => 'me', status: () => ({ available: true, messages: 99 }), loadIndex: () => ({ convs: { u1: { name: '张三' } }, names: { u1: '张三' } }), read: () => rows.slice() },
  };
}

test('外部模型管控单独归类，不再误报「所选模型没开通或已下线」', () => {
  const reason = SD.failDetail(new Error(POLICY));
  assert.notEqual(reason, '所选模型没开通或已下线');
  assert.match(reason, /外部模型/);
  assert.match(reason, /内部模型/);
  // 真没开通的模型照旧归「没开通或已下线」。
  assert.equal(SD.failDetail(new Error('所选模型未能回答：model GLM-5.3-CodeAgent-Auto not available')), '所选模型没开通或已下线');
  // 英文界面有对应译文。
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, '../core/i18n/locales/en/self-distill.json'), 'utf8'));
  assert.ok(en[reason], '新原因要有英文');
});

test('被外部模型管控拦下：换到主页开过的公司代码仓库目录再试一次，同一个模型，蒸馏成功', async t => {
  const dataDir = temp(t, 'sd-923-'), repo = temp(t, 'sd-923-repo-');
  const calls = [];
  const svc = createSelfDistillService({
    dataDir, now: () => NOW, getAssistant: assistantFor(t), sendToRenderer: () => {},
    resolveBackend: () => ({ kind: 'codeagent', model: 'GLM-5.3-Auto' }), findCommand: () => '', companyOnly: true,
    findTrustedCwd: () => repo,
    runFeature: async (run, prompt, opts) => { calls.push({ run: { ...run }, opts }); if (!opts.cwd) throw new Error(POLICY); return GOOD; },
    logger: { warn() {} },
  });
  svc.run({}); await svc.lastJob;
  const p = svc.status().portrait;
  assert.equal(calls.length, 2, '先在默认目录试，被拦后在代码仓库目录再试');
  assert.equal(calls[1].opts.cwd, repo);
  assert.equal(calls[1].run.model, 'GLM-5.3-Auto', '换目录不换模型');
  assert.equal(calls[1].opts.crew, true, '仍只读、关工具');
  assert.notEqual(p.noteCode, 'model-failed');
  assert.ok(p.speak.tone.some(x => x.text === '先给判断'));
});

test('找不到公司代码仓库：不重试，失败原因写外部模型管控', async t => {
  const dataDir = temp(t, 'sd-923-none-');
  const calls = [];
  const svc = createSelfDistillService({
    dataDir, now: () => NOW, getAssistant: assistantFor(t), sendToRenderer: () => {},
    resolveBackend: () => ({ kind: 'codeagent', model: 'GLM-5.3-Auto' }), findCommand: () => '', companyOnly: true,
    findTrustedCwd: () => '',
    runFeature: async (run, prompt, opts) => { calls.push(opts); throw new Error(POLICY); },
    logger: { warn() {} },
  });
  svc.run({}); await svc.lastJob;
  const p = svc.status().portrait;
  assert.equal(calls.length, 1);
  assert.equal(p.noteCode, 'model-failed');
  assert.match(p.noteDetail, /外部模型/);
});

test('feature-agent-run 支持指定启动目录：进程在该目录启动，临时文件仍放在 Hub 数据目录', async t => {
  const dataDir = temp(t, 'sd-923-run-'), repo = temp(t, 'sd-923-run-repo-');
  const spawned = [];
  const text = await require('../core/feature-agent-run').run({ kind: 'claude', model: '' }, '你好', {
    dataDir, cwd: repo, env: {}, crew: true, findCommand: () => 'fixture',
    runOnce: async spec => {
      if (spec.args.includes('--help')) return { code: 0, stdout: '-p --tools --strict-mcp-config --no-session-persistence' };
      spawned.push(spec.cwd); return { code: 0, stdout: '回答' };
    },
  });
  assert.equal(text, '回答');
  assert.deepEqual(spawned, [repo]);
  assert.deepEqual(fs.readdirSync(repo), [], '不往代码仓库里写临时文件');
});

// 审查 P1（第 3 轮）：蒸馏被拦后找代码仓库不能在 Electron 主进程里同步逐个跑 git（一次卡住约 4 秒、最多 12 个目录）。
// 蒸馏改用异步版本：每个查询单独限时，候选顺序和筛选条件与分身的同步版本共用同一份。
test('异步找代码仓库：首个 git 查询卡住时调用立刻返回 Promise、不阻塞，限时后接着查下一个并命中', async () => {
  const T = require('../core/avatar/trusted-cwd');
  const asked = [];
  // 可注入的 execFile 替身：第一个目录永不回调（模拟 git 卡住），其余按表回 remote。
  const execFile = (cmd, args, opts, cb) => {
    assert.equal(cmd, 'git');
    assert.equal(opts.windowsHide, true);
    asked.push(args[1]);
    if (args[1] === 'D:/stuck') return { kill() {} };
    const url = { 'D:/gh': 'https://github.com/x/y.git', 'D:/repo-a': 'https://codehub-y.example.com/dept/a.git' }[args[1]];
    setImmediate(() => (url ? cb(null, `remote.origin.url ${url}\n`, '') : cb(new Error('not a git repo'), '', '')));
    return { kill() {} };
  };
  const sessions = [
    { kind: 'codeagent', cwd: 'D:/stuck' },
    { kind: 'codeagent', cwd: 'D:/bg', purpose: 'avatar-agent' },   // 后台会话不算（同步版同一条件）
    { kind: 'codeagent', cwd: 'D:/gh' },
    { kind: 'codeagent', cwd: 'D:/repo-a' },
  ];
  let ticked = false;
  const started = Date.now();
  const pending = T.findTrustedCwdAsync(sessions, { execFile, exists: async () => true, timeoutMs: 80 });
  assert.equal(typeof pending?.then, 'function', '返回 Promise');
  assert.ok(Date.now() - started < 50, '调用本身不等 git');
  setImmediate(() => { ticked = true; });
  const found = await pending;
  assert.equal(ticked, true, '查询期间事件循环照常运转');
  assert.equal(found, 'D:/repo-a');
  assert.deepEqual(asked, ['D:/stuck', 'D:/gh', 'D:/repo-a'], '候选顺序与筛选同分身');
  // 同一份候选、同一组判定：同步版本给同样的结果。
  const run = (cmd, args) => { if (args[1] === 'D:/repo-a') return 'remote.origin.url https://codehub-y.example.com/dept/a.git\n'; throw new Error('x'); };
  assert.equal(T.findTrustedCwd(sessions, { run, exists: () => true }), 'D:/repo-a');
});

test('蒸馏等异步找仓库的结果再重试：findTrustedCwd 返回 Promise 时用解析出的目录', async t => {
  const dataDir = temp(t, 'sd-923-async-'), repo = temp(t, 'sd-923-async-repo-');
  const calls = [];
  const svc = createSelfDistillService({
    dataDir, now: () => NOW, getAssistant: assistantFor(t), sendToRenderer: () => {},
    resolveBackend: () => ({ kind: 'codeagent', model: 'GLM-5.3-Auto' }), findCommand: () => '', companyOnly: true,
    findTrustedCwd: () => new Promise(resolve => setTimeout(() => resolve(repo), 20)),
    runFeature: async (run, prompt, opts) => { calls.push(opts); if (!opts.cwd) throw new Error(POLICY); return GOOD; },
    logger: { warn() {} },
  });
  svc.run({}); await svc.lastJob;
  assert.equal(calls.length, 2);
  assert.equal(calls[1].cwd, repo);
  assert.notEqual(svc.status().portrait.noteCode, 'model-failed');
});
