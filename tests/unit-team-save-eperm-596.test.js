'use strict';
// #596 团队登记「被清空」的根因：Windows 上团队文件被杀毒/索引短暂占住时，「写临时文件再改名」的改名报 EPERM。
// 旧代码直接抛错：新团队的登记文件可能根本没落盘，Hub 一重启团队就消失。
// 修法的底线（返工后）：主线程上只试一次改名、不忙等、不叠重试；失败记待补写，心跳异步补写并退避；
// 关闭时还写不进就存 rescue，下次启动读回。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createTeamService } = require('../main/team/service');

const SEC = 1000;
function world(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-team-eperm-'));
  const w = { dataDir, clock: { t: 1_800_000_000_000 }, sessions: new Map([['lead-0001', { id: 'lead-0001', title: '总控', kind: 'codeagent', cwd: dataDir, status: 'idle' }]]),
    sent: [], services: [], warns: [] };
  t.after(async () => {
    for (const s of w.services) { s.freeze?.(); try { s.stop(); } catch {} }
    await new Promise(r => setTimeout(r, 20));
    assert.equal(path.dirname(dataDir), os.tmpdir()); fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return w;
}
// 假的改名：团队登记文件被「占住」时同步改名立即抛 EPERM（不等待），异步改名也抛；记下每次调用。
function fakeTeamFs(w) {
  const target = p => path.basename(String(p)) === 'lead-0001.json' && path.dirname(String(p)) === path.join(w.dataDir, 'teams');
  const eperm = p => Object.assign(Error(`EPERM: operation not permitted, rename '${p}'`), { code: 'EPERM' });
  const lock = { locked: false, sync: 0, async: 0, asyncAt: [] };
  lock.teamFs = {
    renameSync(a, b) { if (target(b)) { lock.sync++; if (lock.locked) throw eperm(b); } return fs.renameSync(a, b); },
    async rename(a, b) { if (target(b)) { lock.async++; lock.asyncAt.push(w.clock.t); if (lock.locked) throw eperm(b); } return fs.promises.rename(a, b); },
  };
  return lock;
}
function service(w, lock) {
  let n = w.services.length * 100;
  const svc = createTeamService({
    getHubDataDir: () => w.dataDir, getConfig: () => ({ team: {} }), now: () => w.clock.t, isResumable: () => true,
    sessionManager: { getSession: id => w.sessions.get(id) || null, isAgentTurnActive: () => false, getGroupChatLastActivity: () => 0,
      on: (name, fn) => { (w.handlers ||= {})[name] = fn; }, off() {} },
    logger: { warn: (...a) => w.warns.push(a.join(' ')), info() {}, error: (...a) => w.warns.push('ERROR ' + a.join(' ')) },
    createSession: async request => { const id = `member-${++n}xx`; const s = { id, kind: 'codeagent', title: request.opts.title, status: 'idle' }; w.sessions.set(id, s); return s; },
    submitPrompt: async (sessionId, text) => { w.sent.push({ sessionId, text }); return { ok: true }; },
    listAccounts: () => ({ recommendedId: 'acc-a', rows: [{ id: 'acc-a', usable: true, models: ['GLM-5.2'], modelsAuthoritative: true }] }),
    commandPath: () => 'C:/hub/team/hub-team.cmd',
    wakeSession: async () => true,
    ...(lock ? { teamFs: lock.teamFs } : {}),
  });
  w.services.push(svc);
  return svc;
}
const teamFile = w => path.join(w.dataDir, 'teams', 'lead-0001.json');
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r)); await new Promise(r => setTimeout(r, 15)); };
async function teamWithMember(w, svc) {
  const { planId } = await svc.invoke('lead-0001', 'propose', { goal: 'g', members: [{ role: 'r', task: 't' }] });
  await svc.decide({ leadSid: 'lead-0001', planId, approve: true });
  await settle();
  return [...w.sessions.keys()].find(id => id.startsWith('member-'));
}

test('#596 a persistently locked team file never blocks the main thread: one sync attempt, no busy-wait, later saves only mark dirty', async t => {
  const w = world(t);
  const lock = fakeTeamFs(w); lock.locked = true;
  const svc = service(w, lock);
  const t0 = process.hrtime.bigint();
  const member = await teamWithMember(w, svc);
  const r = await svc.invoke(member, 'send', { to: 'lead', message: '交付：见 a.md', deliver: true });
  for (let i = 0; i < 20; i++) svc.tick(); // 20 拍心跳（时钟未走）：不应有任何同步改名
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(member, '成员照常建出');
  assert.equal(r.status, 'queued', '登记文件写不进也不报错，成员交卷照常排队');
  assert.equal(lock.sync, 1, `主线程上只同步试过 1 次改名（实际 ${lock.sync}）`);
  assert.equal(lock.async, 0, '退避时间没到，心跳不补写');
  assert.ok(ms < 1500, `整套组队+交卷+20 拍心跳用时 ${ms.toFixed(0)}ms，没有被忙等拖住`);
  assert.equal(w.warns.filter(x => /团队登记写盘失败/.test(x)).length, 1, '失败只记一次日志');
});

test('#596 heartbeat rewrite backs off 3s→10s→30s→60s and finally succeeds; a restart then finds the team', async t => {
  const w = world(t);
  const lock = fakeTeamFs(w); lock.locked = true;
  const svc = service(w, lock);
  const member = await teamWithMember(w, svc);
  const start = w.clock.t;
  for (let s = 0; s <= 120; s += 3) { w.clock.t = start + s * SEC; svc.tick(); await settle(); }
  const offsets = lock.asyncAt.map(x => (x - start) / SEC);
  assert.deepEqual(offsets, [3, 15, 45, 105], `补写时刻（秒）按退避拉开：${offsets.join(',')}`);
  lock.locked = false;
  for (let s = 123; s <= 180; s += 3) { w.clock.t = start + s * SEC; svc.tick(); await settle(); }
  assert.equal(lock.asyncAt.length, 5, '解锁后下一次到点补写成功，之后不再补写');
  assert.ok(fs.existsSync(teamFile(w)), '团队文件已落盘');
  svc.freeze(); svc.stop();
  const again = service(w);
  const s = await again.invoke(member, 'status');
  assert.equal(s.you, 'm1', 'Hub 重启后成员仍在团队里');
  assert.equal(s.leadSid, 'lead-0001');
});

test('#596 changes made while an async rewrite is in flight are written afterwards (no stale snapshot wins)', async t => {
  const w = world(t);
  const lock = fakeTeamFs(w); lock.locked = true;
  const svc = service(w, lock);
  const member = await teamWithMember(w, svc);
  lock.locked = false;
  let release;
  const gate = new Promise(r => { release = r; });
  const realAsync = lock.teamFs.rename;
  lock.teamFs.rename = async (a, b) => { await gate; return realAsync(a, b); };
  w.clock.t += 3 * SEC; svc.tick(); await settle(); // 补写已发出，卡在 gate
  await svc.invoke(member, 'send', { to: 'lead', message: '补写途中的新消息 X1', wake: false });
  release(); await settle();
  w.clock.t += 3 * SEC; svc.tick(); await settle();
  const disk = fs.existsSync(teamFile(w)) ? JSON.parse(fs.readFileSync(teamFile(w), 'utf8')) : null;
  assert.ok(disk?.messages.some(m => /X1/.test(m.text)), '最新改动已落盘 ' + JSON.stringify({ exists: !!disk, async: lock.asyncAt.length, warns: w.warns }));
});

test('#596 shutting down while the file is still locked saves a rescue copy; the next start restores the team from it', async t => {
  const w = world(t);
  const lock = fakeTeamFs(w); lock.locked = true;
  const svc = service(w, lock);
  const member = await teamWithMember(w, svc);
  assert.ok(!fs.existsSync(teamFile(w)), '前置：正式文件从没写进去');
  svc.freeze(); svc.stop();
  const rescue = path.join(w.dataDir, 'teams', 'rescue', 'lead-0001.json');
  assert.ok(fs.existsSync(rescue), '关闭时写进 rescue');
  assert.ok(w.warns.some(x => /已存到 rescue/.test(x)), '关闭时有明确日志，不静默');
  lock.locked = false;
  const again = service(w, lock);
  const s = await again.invoke(member, 'status');
  assert.equal(s.you, 'm1', '重启后从 rescue 读回团队');
  assert.ok(fs.existsSync(teamFile(w)), '读回后补写到正式文件');
  assert.ok(!fs.existsSync(rescue), '正式文件写好后 rescue 删除');
});

test('#596 default rename bypasses the process-wide sync retry wrapper (no 20x15ms busy-wait per save)', async t => {
  const key = Symbol.for('hub.fsRenameRetry');
  if (fs[key]) { t.skip('本进程已装全局改名重试'); return; }
  const w = world(t);
  const real = fs.renameSync;
  let rawCalls = 0;
  function renameSyncWithRetry() { throw Error('不应走到带重试的包装'); }
  Object.defineProperty(fs, key, { value: { renameSync: function (a, b) { rawCalls++; return real.call(fs, a, b); }, wrappedRenameSync: renameSyncWithRetry }, configurable: true });
  fs.renameSync = renameSyncWithRetry;
  t.after(() => { fs.renameSync = real; delete fs[key]; });
  const svc = service(w);
  await teamWithMember(w, svc);
  assert.ok(rawCalls > 0, '团队写盘用的是原始单次改名');
  assert.ok(fs.existsSync(teamFile(w)));
});

// m80 审查复现转正：旧正式文件里有 sending 消息时，重启归一会把 updatedAt 刷成现在；必须先比原始 updatedAt 再归一，
// 否则较新的 rescue 被当成旧的删掉，关闭前最后的改动丢失。读回的 rescue 也要走同一套归一。
test('#596 a newer rescue wins over a stale team file even when the stale file needs restart normalisation; the rescue is normalised too', async t => {
  const w = world(t);
  const svc = service(w);
  await teamWithMember(w, svc);
  svc.freeze(); svc.stop();
  const file = teamFile(w);
  const stale = JSON.parse(fs.readFileSync(file, 'utf8'));
  stale.updatedAt = 1_800_000_000_000;
  stale.messages = [{ id: 'msg-old', seq: 1, from: 'lead', to: 'm1', at: stale.updatedAt, text: 'old', state: 'sending', notSent: false }];
  fs.writeFileSync(file, JSON.stringify(stale));
  const resc = JSON.parse(JSON.stringify(stale));
  resc.updatedAt = 1_800_000_100_000;
  resc.messages = [{ ...stale.messages[0], state: 'sent' },
    { id: 'msg-new', seq: 2, from: 'm1', to: 'lead', at: resc.updatedAt, text: 'NEW-DELIVERY', state: 'sent' },
    { id: 'msg-mid', seq: 3, from: 'lead', to: 'm1', at: resc.updatedAt, text: 'in flight', state: 'sending', notSent: true }];
  const rescue = path.join(w.dataDir, 'teams', 'rescue', 'lead-0001.json');
  fs.mkdirSync(path.dirname(rescue), { recursive: true });
  fs.writeFileSync(rescue, JSON.stringify(resc));
  w.clock.t = 1_800_000_200_000;
  const svc2 = service(w);
  await svc2.invoke('lead-0001', 'status', {});
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  const byId = Object.fromEntries(disk.messages.map(m => [m.id, m]));
  assert.ok(byId['msg-new'], 'rescue 里的新交付读回并写进正式文件');
  assert.equal(byId['msg-old'].state, 'sent', '用的是 rescue 版本，不是旧盘');
  assert.equal(byId['msg-mid'].state, 'queued', 'rescue 里停在 sending 的消息也做了重启归一');
  assert.ok(!fs.existsSync(rescue), '写回正式文件后 rescue 删除');
});

test('#596 an older rescue loses to the team file and is deleted', async t => {
  const w = world(t);
  const svc = service(w);
  await teamWithMember(w, svc);
  svc.freeze(); svc.stop();
  const cur = JSON.parse(fs.readFileSync(teamFile(w), 'utf8'));
  const old = { ...cur, updatedAt: cur.updatedAt - 1000, goalMarker: 'OLD' };
  const rescue = path.join(w.dataDir, 'teams', 'rescue', 'lead-0001.json');
  fs.mkdirSync(path.dirname(rescue), { recursive: true });
  fs.writeFileSync(rescue, JSON.stringify(old));
  const svc2 = service(w);
  await svc2.invoke('lead-0001', 'status', {});
  assert.ok(!fs.existsSync(rescue));
  assert.equal(JSON.parse(fs.readFileSync(teamFile(w), 'utf8')).goalMarker, undefined);
});

// m80 P2-A：异步补写落地晚于换号交接的严格写盘时，旧快照不能在盘上停留到下一拍。
test('#596 when an in-flight async rewrite lands after a strict save, the latest state is rewritten immediately', async t => {
  const w = world(t);
  const lock = fakeTeamFs(w); lock.locked = true;
  const svc = service(w, lock);
  const member = await teamWithMember(w, svc);
  lock.locked = false;
  let release;
  const gate = new Promise(r => { release = r; });
  const realAsync = lock.teamFs.rename;
  lock.teamFs.rename = async (a, b) => { await gate; return realAsync(a, b); };
  w.clock.t += 3 * SEC; svc.tick(); await settle(); // 补写已发出（旧快照），卡在 gate
  await svc.invoke(member, 'send', { to: 'lead', message: '严格写盘之后的新状态 S1', wake: false });
  release(); await settle(); // 不走心跳
  assert.ok(JSON.parse(fs.readFileSync(teamFile(w), 'utf8')).messages.some(m => /S1/.test(m.text)), '旧快照落地后立刻补上最新状态');
});

// 在途补写卡在 gate 上，返回放行函数。
function gateAsync(lock) {
  let release;
  const gate = new Promise(r => { release = r; });
  const realAsync = lock.teamFs.rename;
  lock.teamFs.rename = async (a, b) => { await gate; return realAsync(a, b); };
  return () => { lock.teamFs.rename = realAsync; release(); };
}

// AG P0-2：关闭时还在途的补写比 finalSave 晚落地，不能删掉关闭时存的更新 rescue；重启读回的是最新状态。
test('#596 an async rewrite landing after shutdown keeps the newer rescue, and the next start restores the latest state', async t => {
  const w = world(t);
  const lock = fakeTeamFs(w); lock.locked = true;
  const svc = service(w, lock);
  const member = await teamWithMember(w, svc);
  lock.locked = false;
  const release = gateAsync(lock);
  w.clock.t += 3 * SEC; svc.tick(); await settle(); // 旧快照补写在途
  w.clock.t += 1000;
  await svc.invoke(member, 'send', { to: 'lead', message: '关闭前最后的改动 LAST-1', wake: false });
  svc.freeze(); svc.stop();
  const rescue = path.join(w.dataDir, 'teams', 'rescue', 'lead-0001.json');
  assert.ok(fs.readFileSync(rescue, 'utf8').includes('LAST-1'), '关闭时在途：最新状态存进 rescue');
  release(); await settle(); // 旧快照这时才落地
  assert.ok(fs.existsSync(rescue), '旧快照落地不删更新的 rescue');
  const again = service(w, lock);
  await again.invoke('lead-0001', 'status', {});
  assert.ok(fs.readFileSync(teamFile(w), 'utf8').includes('LAST-1'), '重启读回 rescue 并写回正式文件');
  assert.ok(!fs.existsSync(rescue));
});

// AG P1-1：关闭时不拿旧内存覆盖另一实例写下的更新文件；已有更新的 rescue 也不被旧快照覆盖。
test('#596 shutdown never overwrites a newer team file from another instance, nor a newer rescue', async t => {
  const w = world(t);
  const lock = fakeTeamFs(w); lock.locked = true;
  const svc = service(w, lock);
  await teamWithMember(w, svc);
  fs.mkdirSync(path.join(w.dataDir, 'teams'), { recursive: true });
  fs.writeFileSync(teamFile(w), JSON.stringify({ leadSid: 'lead-0001', updatedAt: w.clock.t + 60 * SEC, marker: 'OTHER-INSTANCE', members: [], messages: [] }));
  svc.freeze(); svc.stop();
  assert.equal(JSON.parse(fs.readFileSync(teamFile(w), 'utf8')).marker, 'OTHER-INSTANCE', '正式文件没被旧内存覆盖');
  assert.ok(!fs.existsSync(path.join(w.dataDir, 'teams', 'rescue', 'lead-0001.json')), '也不另存旧 rescue');

  const w2 = world(t);
  const lock2 = fakeTeamFs(w2); lock2.locked = true;
  const svc2 = service(w2, lock2);
  await teamWithMember(w2, svc2);
  const rescue = path.join(w2.dataDir, 'teams', 'rescue', 'lead-0001.json');
  fs.mkdirSync(path.dirname(rescue), { recursive: true });
  fs.writeFileSync(rescue, JSON.stringify({ leadSid: 'lead-0001', updatedAt: w2.clock.t + 60 * SEC, marker: 'NEWER-RESCUE', members: [], messages: [] }));
  svc2.freeze(); svc2.stop();
  assert.equal(JSON.parse(fs.readFileSync(rescue, 'utf8')).marker, 'NEWER-RESCUE', '更新的 rescue 不被旧快照覆盖');
  assert.deepEqual(fs.readdirSync(path.dirname(rescue)).filter(n => n.endsWith('.tmp')), [], 'rescue 原子写，没有残留临时文件');
});

// AG P1-3：换号交接的严格写盘遇到在途补写，直接报可重试并回滚，不并发写；补写落地后盘上是最新状态。
test('#596 a strict handoff save while an async rewrite is in flight is refused as retryable and rolled back', async t => {
  const w = world(t);
  const lock = fakeTeamFs(w); lock.locked = true;
  const svc = service(w, lock);
  const member = await teamWithMember(w, svc);
  await svc.invoke('lead-0001', 'send', { to: 'm1', message: '交接用的任务 H1' });
  await settle();
  lock.locked = false;
  const release = gateAsync(lock);
  w.clock.t += 3 * SEC; svc.tick(); await settle();
  // 构造一条待交接的消息（与真实换号交接相同的字段）
  const handler = w.handlers['session-submission-handoff'];
  const live = (svc.teamOfLead('lead-0001').messages || []).find(m => /H1/.test(m.text));
  Object.assign(live, { submissionId: 'sub-h1', notSent: true, state: 'waiting-model' });
  let thrown = null;
  try { handler({ sessionId: member, clientSubmissionId: 'sub-h1' }); } catch (error) { thrown = error; }
  assert.ok(thrown, '在途时严格写盘不并发写，直接报错');
  assert.equal(thrown.retryableBeforeHandoff, true, '上层可退避重试');
  assert.equal(live.state, 'waiting-model'); assert.equal(live.notSent, true, '消息状态已回滚');
  release(); await settle();
  handler({ sessionId: member, clientSubmissionId: 'sub-h1' });
  const disk = JSON.parse(fs.readFileSync(teamFile(w), 'utf8')).messages.find(m => m.submissionId === 'sub-h1');
  assert.equal(disk.state, 'sending'); assert.equal(disk.notSent, false, '补写落地后再交接：盘上是交出后的状态');
});

test('#596 default async rewrite also bypasses the process-wide retry wrapper (single attempt, backoff stays ours)', async t => {
  const key = Symbol.for('hub.fsRenameRetry');
  if (fs[key]) { t.skip('本进程已装全局改名重试'); return; }
  const realSync = fs.renameSync, realAsync = fs.promises.rename;
  let rawAsync = 0;
  async function renameWithRetry() { throw Error('不应走到带重试的异步包装'); }
  const orig = { renameSync: realSync, wrappedRenameSync: null, promisesRename: async (a, b) => { rawAsync++; return realAsync.call(fs.promises, a, b); }, wrappedPromisesRename: renameWithRetry };
  Object.defineProperty(fs, key, { value: orig, configurable: true });
  fs.promises.rename = renameWithRetry;
  t.after(() => { fs.promises.rename = realAsync; delete fs[key]; });
  const w = world(t);
  // 让第一次同步改名失败一次，进入异步补写
  let failOnce = true;
  fs.renameSync = function (a, b) { if (failOnce && String(b).endsWith('lead-0001.json')) { failOnce = false; throw Object.assign(Error('EPERM'), { code: 'EPERM' }); } return realSync.call(fs, a, b); };
  t.after(() => { fs.renameSync = realSync; });
  const svc = service(w);
  await teamWithMember(w, svc);
  w.clock.t += 3 * SEC; svc.tick(); await settle();
  assert.equal(rawAsync, 1, '异步补写用的是原始单次改名');
  assert.ok(fs.existsSync(teamFile(w)));
});
