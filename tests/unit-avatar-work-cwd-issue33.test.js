'use strict';
// Issue #33：分身可以自定义默认工作路径（启动目录）。任何存在的文件夹都能选、选过就记住；找不到时就地说明、退回分身自己的目录；
// 是不是公司代码仓库仍由 trusted-cwd 判定：选了普通文件夹被外部模型管控拦下时，报错照样给「选公司代码仓库目录」，不谎称已在仓库里。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentSessions, normalizeFailure } = require('../core/avatar/agent-session');
const { FleetService } = require('../core/avatar/fleet');

function harness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-i33-')), plain = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-i33-plain-'));
  const assistant = {
    snapshot: () => ({ at: 1, login: { ok: true, uid: 'm00000001' }, conversations: [], messages: {} }),
    settings: () => ({ myName: '测试员' }), auth: { status: () => ({ state: 'online', login: { ok: true } }) },
    archive: { owner: () => 'm00000001', read: () => [], loadIndex: () => ({ names: {} }) },
    welink: async () => ({ code: 0, stdout: '{}', stderr: '' }),
  };
  let lookups = 0;
  const service = new FleetService({ dataDir: dir, getAssistant: () => assistant, noTimer: true, now: () => 1000, pollMs: 1,
    listBackends: () => ({ rows: [] }), findTrustedCwd: () => { lookups += 1; return 'D:/somewhere-repo'; } });
  t.after(() => { service.close?.(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(plain, { recursive: true, force: true }); });
  return { service, plain, owner: 'm00000001', lookups: () => lookups };
}

test('选普通文件夹作分身启动目录：记住，标明不是公司代码仓库；会话在那里启动', t => {
  const { service, plain, owner } = harness(t);
  const st = service.setWorkCwd(plain);
  assert.equal(st.workCwd.path, plain);
  assert.equal(st.workCwd.source, 'manual');
  assert.equal(st.workCwd.repo, false);
  assert.equal(st.workCwd.missing, false);
  const own = path.join(os.tmpdir(), 'avatar-own-work');
  assert.deepEqual(service.runOptions(owner, own), { runCwd: plain, runRepo: false });
  // 记在 fleet.json 里：换一个服务实例（重启 Hub）还在
  assert.equal(service.fleet(owner).workCwd.path, plain);
});

test('选的文件夹不存在：就地报错，原来的设置不动；设置过的目录被删了就退回分身自己的目录并标出来', t => {
  const { service, plain, owner } = harness(t);
  service.setWorkCwd(plain);
  assert.throws(() => service.setWorkCwd(path.join(plain, 'no-such-dir')), /找不到这个文件夹/);
  assert.equal(service.status().workCwd.path, plain, '报错后原设置不变');
  fs.rmSync(plain, { recursive: true, force: true });
  const own = path.join(os.tmpdir(), 'avatar-own-work');
  assert.equal(service.status().workCwd.missing, true);
  assert.deepEqual(service.runOptions(owner, own), { runCwd: own, runRepo: false }, '目录没了照样能起会话');
  service.setWorkCwd('');
  assert.equal(service.status().workCwd, null, '恢复默认');
});

test('信任目录逻辑不被绕过：本人选的目录还在时，被管控拦下不替他换仓库；没设过才自动沿用主页的仓库', t => {
  const { service, plain, owner, lookups } = harness(t);
  service.setWorkCwd(plain);
  assert.equal(service.adoptTrustedCwd(owner), '');
  assert.equal(lookups(), 0);
  service.setWorkCwd('');
  assert.equal(service.adoptTrustedCwd(owner), 'D:/somewhere-repo');
});

test('普通文件夹里启动的会话被外部模型管控拦下：inRepo=false，报错给「选公司代码仓库目录」', async () => {
  const world = { now: 1000, screen: null, final: null, sessions: new Map() };
  const s = new AgentSessions({ now: () => world.now, pollMs: 1,
    createSession: async (kind, opts) => { world.sessions.set(opts.id, { id: opts.id, status: 'idle', cwd: opts.cwd }); return { id: opts.id }; },
    getSession: id => world.sessions.get(id), closeSession: async id => { world.sessions.delete(id); },
    sendPrompt: async () => ({ ok: true }), lastFinal: () => world.final, screenError: () => world.screen });
  const av = { id: 'a', name: '盯消息', backend: { account: 'personal', model: 'ext-model' }, sources: [] };
  const session = await s.ensure(av, null, 'C:/w', { runCwd: 'D:/plain-folder', runRepo: false });
  assert.equal(session.cwd, 'D:/plain-folder');
  const job = s.ask(session, 'task-1.json', { dir: 'C:/w', timeoutMs: 60000 });
  await new Promise(r => setTimeout(r, 5));
  world.now = 2000; world.screen = { at: 2000, message: '部门已启用外部模型管控，外部模型不可用。 [SessionRequestError_002]' };
  let err;
  await assert.rejects(job, e => { err = e; return e.code === 'AVATAR_DIR_POLICY' && e.inRepo === false; });
  const f = normalizeFailure(err);
  assert.ok(f.actions.some(a => a.kind === 'pick_trusted_cwd'), '给「选公司代码仓库目录」');
});

// 审查补充：太大的范围就地拒收（盘符根、主目录、系统目录），正常项目目录照收。
test('分身启动目录拒收盘符根目录、用户主目录与系统目录', () => {
  const fn = require('../core/avatar/fleet.js').tooBroadWorkCwd;
  const os = require('os'), path = require('path');
  assert.match(fn(path.parse(os.homedir()).root), /磁盘/);
  assert.match(fn(os.homedir()), /主目录/);
  if (process.env.SystemRoot) assert.match(fn(path.join(process.env.SystemRoot, 'System32')), /系统目录/);
  assert.strictEqual(fn(path.join(os.homedir(), 'projects', 'demo')), '');
});
