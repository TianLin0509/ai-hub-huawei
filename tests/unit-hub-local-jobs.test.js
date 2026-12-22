'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createHubCliService } = require('../core/hub-cli/service');
const { buildRequest } = require('../scripts/hub');
const wait = ms => new Promise(r => setTimeout(r, ms));

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-jobs-'));
  const me = { id: 'local-001', kind: 'codeagent', status: 'idle', cwd: dataDir };
  const h = { me, live: true, now: Date.now(), sent: [], resumes: 0 };
  const deps = {
    showJobNote: (id, text) => { (h.notes ||= []).push({ id, text }); },
    teammates: () => ({ isLocked: () => h.locked }),
    teamOfMember: () => h.member ? { member: h.member } : null,
    checkJobCommand: (...args) => h.guard?.(...args),
    getSession: sid => sid === me.id ? (h.live ? me : undefined) : { ...me, id: sid },
    getSessionMetadata: () => me,
    resumeSession: async () => { h.live = true; h.resumes++; },
    sendPrompt: async (sid, text) => { h.sent.push({ sid, text }); return { receipt: { status: h.unconfirmed ? 'pending' : 'confirmed' } }; },
  };
  h.open = () => {
    h.service?.stop();
    h.service = createHubCliService({ dataDir, deps, now: () => h.now, tickMs: 0 });
    h.service.start();
  };
  h.open();
  h.run = (args, type = 'job', sid = me.id) => h.service.invoke(sid, type, args);
  h.show = id => h.run({ sub: 'show', id });
  h.until = async (id, state) => {
    const end = Date.now() + 60000;
    do {
      await h.service.tick();
      if (!h.live) { await wait(100); continue; }
      const j = await h.show(id);
      if (j.state === state) return j;
      await wait(100);
    } while (Date.now() < end);
    assert.fail(JSON.stringify(await h.show(id)));
  };
  t.after(async () => {
    h.service.stop();
    // exit.json 先于执行器退出，Windows 尚可能持有 cwd。
    await fs.promises.rm(dataDir, { recursive: true, force: true, maxRetries: 18, retryDelay: 150 });
  });
  return h;
}

test('命令入口接受本机作业和两种提醒', () => {
  assert.equal(buildRequest(['job','run','--cmd','node -v']).args.cmd, 'node -v');
  assert.equal(buildRequest(['wake-me','--when-exit','123','--message','检查']).args.whenExit, '123');
  assert.equal(buildRequest(['wake-me','--after','1m','--message','检查']).args.after, '1m');
});

test('真实进程：成功只留言，失败恢复休眠的 CodeAgent 一次；跨会话不能查看或取消', async t => {
  const h = fixture(t);
  const j = await h.run({ sub: 'run', cmd: 'node -v' });
  await assert.rejects(h.run({ sub: 'cancel', id: j.id }, 'job', 'other'), /本会话/);
  await assert.rejects(h.run({ sub: 'show', id: j.id }, 'job', 'other'), /本会话/);
  h.open();
  await h.until(j.id, 'succeeded');
  assert.match(fs.readFileSync(j.logPath, 'utf8'), /v\d+\./);
  assert.equal(h.sent.length, 0);
  assert.equal(h.service._state().notes.length, 1);
  assert.match((await h.show(j.id)).note, /执行成功/);
  assert.match((await h.run({ sub: 'list' }))[0].note, /执行成功/);
  h.open();
  h.service.showJobNotes('other');
  assert.equal(h.notes, undefined);
  h.service.showJobNotes(h.me.id);
  h.service.showJobNotes(h.me.id);
  assert.equal(h.notes.length, 1);
  assert.match(h.notes[0].text, /执行成功/);
  assert.equal(h.sent.length, 0);
  const failure = await h.run({ sub: 'run', cmd: 'node -e "process.exit(7)"' });
  h.live = false;
  h.open();
  await h.until(failure.id, 'failed');
  h.open();
  await h.service.tick();
  assert.equal(h.resumes, 1);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /退出码 7/);
  assert.equal(h.sent[0].sid, h.me.id);
  assert.ok((await h.run({ sub: 'ack', id: failure.id })).ackAt);
});

test('超时叫醒，主动取消不叫醒，长时间没输出只提醒一次', async t => {
  const h = fixture(t);
  const cmd = 'node -e "setTimeout(()=>{},60000)"';
  const j = await h.run({ sub: 'run', cmd, timeout: '1s' });
  await h.until(j.id, 'timeout');
  assert.equal(h.sent.length, 1);
  const k = await h.run({ sub: 'run', cmd, heartbeat: '1s' });
  h.now = Date.now() + 5000;
  await h.service.tick();
  await h.service.tick();
  assert.equal(h.sent.length, 2);
  await h.run({ sub: 'cancel', id: k.id });
  await h.until(k.id, 'cancelled');
  assert.equal(h.sent.length, 2);
});

test('定时提醒：忙时等待，未知回执遇到重启不重发，取消和手动关闭均不唤醒', async t => {
  const h = fixture(t);
  const remind = () => h.run({ after: '1s', message: '核验回执' }, 'wake-me');
  const first = await remind();
  await h.run({ sub: 'cancel', id: first.id }, 'wake-me');
  await remind();
  h.me.status = 'running';
  h.now += 2000;
  await h.service.tick();
  assert.equal(h.sent.length, 0);
  h.me.status = 'idle';
  h.unconfirmed = true;
  await h.service.tick();
  h.open();
  await h.service.tick();
  assert.equal(h.sent.length, 1);
  await remind();
  h.now += 2000;
  h.live = false;
  h.me.suspendReason = 'user-close';
  await h.service.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.resumes, 0);
});

test('进程退出触发，不接受远程会话和来访会话', async t => {
  const h = fixture(t);
  const child = spawn(process.execPath, ['-e','setTimeout(()=>{},250)'], { windowsHide: true, stdio: 'ignore' });
  const exited = new Promise(resolve => child.once('exit', resolve));
  await h.run({ whenExit: child.pid, message: '检查结果' }, 'wake-me');
  await h.service.tick();
  assert.equal(h.sent.length, 0);
  await exited;
  await h.service.tick();
  assert.equal(h.sent.length, 1);
  for (const field of ['codeagentRemote', 'visitorAccess']) {
    h.me[field] = true;
    await assert.rejects(h.run({ sub: 'run', cmd: 'node -v' }));
    delete h.me[field];
  }
});

test('只读、受工作目录限制或成员守卫拒绝时不运行命令，纯定时提醒仍可用', async t => {
  const h = fixture(t);
  const run = () => h.run({ sub: 'run', cmd: 'node -v' });
  h.member = { access: 'read' };
  await assert.rejects(run(), /只读/);
  await h.run({ after: '5m', message: '复核结果' }, 'wake-me');
  h.member.access = 'write';
  h.me.workspaceGuard = true;
  await assert.rejects(run(), /工作目录/);
  h.me.workspaceGuard = false;
  h.guard = () => ({ decision: 'deny', reason: '此操作需要负责人批准' });
  await assert.rejects(run(), /负责人批准/);
  assert.deepEqual(await h.run({ sub: 'list' }), []);
});

test('限制权限与成员命令边界在启动前核对', async t => {
  const h = fixture(t);
  const run = (cmd = 'node -v') => h.run({ sub: 'run', cmd });
  h.locked = true;
  await assert.rejects(run(), /用户本人/);
  h.locked = false;
  h.me.readOnly = true;
  await assert.rejects(run(), /只读/);
  h.me.readOnly = false;
  h.me.permissionMode = 'default';
  await assert.rejects(run(), /权限/);
  h.me.permissionMode = 'bypassPermissions';
  h.member = { access: 'write' };
  h.guard = () => ({ decision: 'allow' });
  await assert.rejects(run('node -v & node -v'), /单条/);
  assert.deepEqual(await h.run({ sub: 'list' }), []);
});
test('忙三分钟后第一次投递仍给足确认期，用户批量休眠不叫醒', async t => {
  const h = fixture(t);
  const first = await h.run({ after: '1s', message: '复核进度' }, 'wake-me');
  h.me.status = 'running';
  h.now += 2000;
  await h.service.tick();
  h.now += 180000;
  h.me.status = 'idle';
  h.unconfirmed = true;
  await h.service.tick();
  assert.ok((await h.run({ sub: 'show', id: first.id }, 'wake-me')).pending);
  await h.run({ after: '1s', message: '主动休眠即撤销' }, 'wake-me');
  h.me.status = 'suspending';
  h.now += 2000;
  await h.service.tick();
  assert.equal(h.sent.length, 1);
  h.me.suspendReason = 'bulk-idle';
  h.live = false;
  h.now += 2000;
  await h.service.tick();
  assert.equal(h.resumes, 0);
  assert.equal(h.sent.length, 1);
});

test('独立工作区的后台命令走正式成员守卫，拒绝时不登记作业', async t => {
  const h = fixture(t);
  const member = h.member = { sid: h.me.id, memberId: 'member', status: 'active', access: 'write' };
  const notices = [];
  const team = { leadSid: 'lead', members: [member] };
  const guard = require('../main/team/member-guard').createMemberGuard({
    getTeamService: () => ({ teamOfMember: () => ({ member, team }), notifyLead: (...args) => notices.push(args) }),
    getSession: () => ({ info: h.me }), isolated: true, hubDataDir: h.me.cwd,
    logger: { warn() {} }, workRoots: [], branchOf: async () => 'feat/local', birthOf: async () => null,
  });
  h.guard = async request => {
    const result = await guard.check(request);
    assert.equal(result.decision, 'deny');
    return result;
  };
  await assert.rejects(h.run({ sub: 'run', cmd: 'git push origin feat/local' }), /已拦截/);
  assert.equal(notices.length, 1);
  assert.deepEqual(await h.run({ sub: 'list' }), []);
});
