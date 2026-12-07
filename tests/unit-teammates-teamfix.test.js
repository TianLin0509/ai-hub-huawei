'use strict';
// 团队页遗留缺陷：全开档启动参数进分身指纹；撤销后等旧来访进程真正退出再返回；删分身 / 改配置后迟到的答复发不出去。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const { createTeammatesService, avatarFp } = require('../core/teammates/service');

function mkDir(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(root, 'hub-data');
  fs.mkdirSync(dataDir, { recursive: true });
  return { root, dataDir, cleanup: () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} } };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 3000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(25); } return false; }

async function makePair(optsB = {}) {
  const envs = [mkDir('tm-tf-a-'), mkDir('tm-tf-b-')];
  const servers = [];
  async function side(env, nick, extra = {}) {
    let svc = null;
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', async () => {
        try {
          const r = await svc.handle({ pathname: new URL(req.url, 'http://127.0.0.1').pathname, headers: req.headers, body: Buffer.concat(chunks), remoteIp: '127.0.0.1' });
          res.statusCode = r.status || 200;
          if (Buffer.isBuffer(r.body)) res.end(r.body);
          else if (r.body !== undefined) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(r.body)); } else res.end();
        } catch (e) { res.statusCode = 500; res.end(String(e && e.message)); }
      });
    });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    servers.push(srv);
    const port = srv.address().port;
    const bridge = { ready: async () => ({ listening: true, port }), listening: () => true, myIp: () => '127.0.0.1', myPort: () => port, crews: () => [] };
    svc = createTeammatesService({ dataDir: env.dataDir, appVersion: '5.6.258', profile: () => ({ nick }), bridge: () => bridge, ...extra });
    svc.start();
    return { svc, env };
  }
  const A = await side(envs[0], '队友甲');
  const B = await side(envs[1], '队友乙', optsB);
  const cleanup = async () => {
    try { A.svc.stop(); } catch {}
    try { B.svc.stop(); } catch {}
    await Promise.all(servers.map(s => new Promise(r => { s.closeAllConnections?.(); s.close(r); })));
    envs.forEach(e => e.cleanup());
  };
  try {
    const inv = await A.svc.handlers['invite-create']();
    await B.svc.handlers.join({ text: inv.line });
    await Promise.all([A.svc.helloAll(), B.svc.helloAll()]);
  } catch (e) { await cleanup(); throw e; }
  return { A, B, cleanup };
}

// 可控的来访执行器：每次调用记下请求，提问写进会话后挂起，由测试放行并决定答复文字。
function controlledRunner() {
  const calls = [];
  let seq = 0;
  const runVisitor = req => new Promise(resolve => {
    const sid = req.sessionId || ('vis-' + (++seq));
    calls.push({ req, sid, release: text => resolve({ sessionId: sid, text }) });
    req.onSession?.(sid);
    req.onSent?.('b0');
  });
  return { calls, runVisitor };
}
const outRec = (pair, text) => pair.A.svc._state().records.find(x => x.dir === 'out' && x.text === text);

test('指纹兼容：全开档没有启动参数、只读档无论参数如何，指纹都与旧算法相同；全开档任一参数变了指纹就变', () => {
  const legacy = (access, dir, kind) => crypto.createHash('sha256').update([access, dir, kind].join('|')).digest('hex').slice(0, 16);
  const dir = path.join(os.tmpdir(), 'tf-fp-dir');
  assert.equal(avatarFp({ access: 'full', cwd: dir, kind: 'claude', opts: {} }), legacy('full', dir, 'claude'));
  assert.equal(avatarFp({ access: 'full', cwd: dir, kind: 'claude', opts: { model: '' } }), legacy('full', dir, 'claude'));
  assert.equal(avatarFp({ access: 'readonly', cwd: dir, kind: 'codeagent', opts: { model: 'x', permissionMode: 'bypassPermissions' } }), legacy('readonly', dir, 'codeagent'));
  const base = { access: 'full', cwd: dir, kind: 'claude' };
  const fps = [{}, { model: 'm1' }, { model: 'm2' }, { model: 'm1', permissionMode: 'plan' }, { model: 'm1', codeagentAccount: 'acc2' }, { model: 'm1', mcpProfile: 'p' }]
    .map(opts => avatarFp({ ...base, opts }));
  assert.equal(new Set(fps).size, fps.length);
  assert.equal(avatarFp({ ...base, opts: { permissionMode: 'plan', model: 'm1' } }), avatarFp({ ...base, opts: { model: 'm1', permissionMode: 'plan' } }));
});

test('全开档改模型：同步撤销并硬停旧会话，旧会话迟到的答复发不出去，下一问起新会话且带新参数', async () => {
  const stopped = [];
  const run = controlledRunner();
  const pair = await makePair({ runVisitor: run.runVisitor, stopSessionNow: sid => stopped.push(sid) });
  try {
    const dir = path.join(pair.B.env.root, 'full-dir'); fs.mkdirSync(dir);
    const av = pair.B.svc.handlers['avatar-save']({ name: '全开专家', desc: '测', cwd: dir, kind: 'claude', access: 'full', opts: { model: 'm1' } }).avatar;
    await pair.A.svc.helloAll();
    const bId = pair.A.svc.snapshot().mates[0].id;
    await pair.A.svc.send({ fromSessionId: 's-a1', to: bId, avatar: av.id, text: '第一问' });
    assert.ok(await until(() => run.calls.length === 1));
    const first = run.calls[0];
    assert.equal(first.req.avatar.opts.model, 'm1');
    const r = await pair.B.svc.handlers['avatar-save']({ id: av.id, name: '全开专家', desc: '测', cwd: dir, kind: 'claude', access: 'full', opts: { model: 'm2' } });
    assert.equal(r.ok, true);
    assert.ok(pair.B.svc._state().revoked[first.sid], '旧会话应记入撤销集合');
    assert.ok(stopped.includes(first.sid), '旧会话应被硬停');
    assert.equal(first.req.isRevoked(first.sid), true);
    assert.notEqual(first.req.currentFp(), first.req.avatar.fp);
    first.release('按旧模型写出的答复');
    assert.ok(await until(async () => { await pair.B.svc.tick(); return outRec(pair, '第一问').state === 'failed'; }), '发问方应收到失败');
    assert.ok(!outRec(pair, '第一问').replyText, '旧会话的答复不得送到发问方');
    await pair.A.svc.send({ fromSessionId: 's-a1', to: bId, avatar: av.id, text: '第二问' });
    assert.ok(await until(() => run.calls.length === 2));
    const second = run.calls[1];
    assert.equal(second.req.sessionId, '', '不得复用按旧参数起的会话');
    assert.equal(second.req.avatar.opts.model, 'm2');
    assert.notEqual(second.req.avatar.fp, first.req.avatar.fp);
    second.release('新答复');
    assert.ok(await until(async () => { await pair.B.svc.tick(); return outRec(pair, '第二问').replyText === '新答复'; }));
  } finally { await pair.cleanup(); }
});

test('只读档改模型参数（运行时本就不读）：不撤销、不停会话，继续复用，仍不带任何启动参数', async () => {
  const stopped = [];
  const run = controlledRunner();
  const pair = await makePair({ runVisitor: run.runVisitor, stopSessionNow: sid => stopped.push(sid) });
  try {
    const dir = path.join(pair.B.env.root, 'ro-dir'); fs.mkdirSync(dir);
    const av = pair.B.svc.handlers['avatar-save']({ name: '只读专家', desc: '测', cwd: dir, access: 'readonly', opts: { model: 'a' } }).avatar;
    await pair.A.svc.helloAll();
    const bId = pair.A.svc.snapshot().mates[0].id;
    await pair.A.svc.send({ fromSessionId: 's-a1', to: bId, avatar: av.id, text: '一问' });
    assert.ok(await until(() => run.calls.length === 1));
    run.calls[0].release('答');
    assert.ok(await until(async () => { await pair.B.svc.tick(); return outRec(pair, '一问').replyText === '答'; }));
    await pair.B.svc.handlers['avatar-save']({ id: av.id, name: '只读专家', desc: '测', cwd: dir, access: 'readonly', opts: { model: 'b' } });
    assert.equal(stopped.length, 0);
    assert.deepEqual(Object.keys(pair.B.svc._state().revoked), []);
    await pair.A.svc.send({ fromSessionId: 's-a1', to: bId, avatar: av.id, text: '二问' });
    assert.ok(await until(() => run.calls.length === 2));
    assert.equal(run.calls[1].req.sessionId, run.calls[0].sid, '只读档参数变化不影响复用');
    assert.deepEqual(run.calls[1].req.avatar.opts, {}, '只读档仍不带任何启动参数');
    run.calls[1].release('答2');
  } finally { await pair.cleanup(); }
});

test('升级迁移：旧算法指纹的待发回复（配置未变）换成新指纹不作废；指纹本就对不上的不动，落盘读回一致', () => {
  const env = mkDir('tm-tf-mig-');
  try {
    const dir = path.join(env.root, 'mig-dir'); fs.mkdirSync(dir);
    const av = { id: 'av-mig0001', name: '全开', access: 'full', kind: 'claude', cwd: dir, opts: { model: 'm1' }, reception: 'auto', isDefault: true };
    const legacyFp = avatarFp({ ...av, opts: {} });
    const item = (ref, fp) => ({ oid: ref + 'o', mid: ref + 'm', to: 'x', body: { type: 'mate-reply', ref, avatarId: av.id, text: 't', mid: ref + 'm' }, at: Date.now(), exp: Date.now() + 1e9, tries: 0, nextAt: 0, recordMid: '', fromSid: 'vis-1', avatarFp: fp });
    fs.mkdirSync(path.join(env.dataDir, 'teammates'), { recursive: true });
    fs.writeFileSync(path.join(env.dataDir, 'teammates', 'state.json'), JSON.stringify({ avatars: [av], outbox: [item('r1', legacyFp), item('r2', 'deadbeefdeadbeef')] }));
    const s = createTeammatesService({ dataDir: env.dataDir })._state();
    assert.equal(s.fpVer, 2);
    assert.equal(s.outbox.find(x => x.body.ref === 'r1').avatarFp, avatarFp(av));
    assert.equal(s.outbox.find(x => x.body.ref === 'r2').avatarFp, 'deadbeefdeadbeef');
    const again = JSON.parse(fs.readFileSync(path.join(env.dataDir, 'teammates', 'state.json'), 'utf8'));
    assert.equal(again.fpVer, 2);
    assert.equal(again.outbox[0].avatarFp, avatarFp(av));
  } finally { env.cleanup(); }
});

test('全开改只读：保存返回前等旧进程真正退出；旧执行器写入与回送两道检查都已拒绝', async () => {
  const alive = new Set();
  const run = controlledRunner();
  const pair = await makePair({
    runVisitor: req => { const p = run.runVisitor(req); alive.add(run.calls[run.calls.length - 1].sid); return p; },
    stopSessionNow: sid => { setTimeout(() => alive.delete(sid), 400); },
    sessionAlive: sid => alive.has(sid),
  });
  try {
    const dir = path.join(pair.B.env.root, 'full-dir'); fs.mkdirSync(dir);
    const av = pair.B.svc.handlers['avatar-save']({ name: '全开', desc: '测', cwd: dir, kind: 'codeagent', access: 'full', opts: { model: 'm1' } }).avatar;
    await pair.A.svc.helloAll();
    const bId = pair.A.svc.snapshot().mates[0].id;
    await pair.A.svc.send({ fromSessionId: 's-a1', to: bId, avatar: av.id, text: '全开时的提问' });
    assert.ok(await until(() => run.calls.length === 1));
    const old = run.calls[0];
    assert.ok(alive.has(old.sid));
    const t0 = Date.now();
    const r = await pair.B.svc.handlers['avatar-save']({ id: av.id, name: '全开', desc: '测', cwd: dir, access: 'readonly' });
    const took = Date.now() - t0;
    assert.equal(r.ok, true);
    assert.ok(!r.stopPending, '进程已退出不应提示仍在停止');
    assert.ok(!alive.has(old.sid), '返回时旧进程必须已经退出');
    assert.ok(took >= 300, '应等到进程退出才返回（实际 ' + took + ' ms）');
    assert.equal(old.req.isRevoked(old.sid), true);
    assert.notEqual(old.req.currentFp(), old.req.avatar.fp);
    old.release('全开会话迟到的答复');
    assert.ok(await until(async () => { await pair.B.svc.tick(); return outRec(pair, '全开时的提问').state === 'failed'; }));
    assert.ok(!outRec(pair, '全开时的提问').replyText, '全开会话的答复不得送出');
    assert.match(outRec(pair, '全开时的提问').reason, /只读/);
  } finally { await pair.cleanup(); }
});

test('旧进程停不下来：到上限照常返回并带 stopPending，配置已生效、撤销不被放宽', async () => {
  const run = controlledRunner();
  const pair = await makePair({ runVisitor: run.runVisitor, stopSessionNow: () => {}, sessionAlive: () => true, stopWaitMs: 300 });
  try {
    const dir = path.join(pair.B.env.root, 'full-dir'); fs.mkdirSync(dir);
    const av = pair.B.svc.handlers['avatar-save']({ name: '全开', desc: '测', cwd: dir, kind: 'codeagent', access: 'full' }).avatar;
    await pair.A.svc.helloAll();
    const bId = pair.A.svc.snapshot().mates[0].id;
    await pair.A.svc.send({ fromSessionId: 's-a1', to: bId, avatar: av.id, text: '问' });
    assert.ok(await until(() => run.calls.length === 1));
    const t0 = Date.now();
    const r = await pair.B.svc.handlers['avatar-save']({ id: av.id, name: '全开', desc: '测', cwd: dir, access: 'readonly' });
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(r.stopPending, 1);
    assert.equal(pair.B.svc._state().avatars.find(a => a.id === av.id).access, 'readonly');
    assert.ok(pair.B.svc._state().revoked[run.calls[0].sid]);
    run.calls[0].release('迟到');
    assert.ok(await until(async () => { await pair.B.svc.tick(); return outRec(pair, '问').state === 'failed'; }));
    assert.ok(!outRec(pair, '问').replyText);
  } finally { await pair.cleanup(); }
});

test('查不到旧进程存活状态（sessionAlive 抛错）：按仍在运行处理，等到上限并带 stopPending', async () => {
  const run = controlledRunner();
  const pair = await makePair({ runVisitor: run.runVisitor, stopSessionNow: () => {}, sessionAlive: () => { throw new Error('查询失败'); }, stopWaitMs: 300 });
  try {
    const dir = path.join(pair.B.env.root, 'full-dir'); fs.mkdirSync(dir);
    const av = pair.B.svc.handlers['avatar-save']({ name: '全开', desc: '测', cwd: dir, kind: 'codeagent', access: 'full' }).avatar;
    await pair.A.svc.helloAll();
    const bId = pair.A.svc.snapshot().mates[0].id;
    await pair.A.svc.send({ fromSessionId: 's-a1', to: bId, avatar: av.id, text: '问' });
    assert.ok(await until(() => run.calls.length === 1));
    const t0 = Date.now();
    const r = await pair.B.svc.handlers['avatar-save']({ id: av.id, name: '全开', desc: '测', cwd: dir, access: 'readonly' });
    const took = Date.now() - t0;
    assert.equal(r.ok, true);
    assert.equal(r.stopPending, 1, '查不到状态时不能当成已退出');
    assert.ok(took >= 250 && took < 2000, '应等到上限再返回（实际 ' + took + ' ms）');
    run.calls[0].release('迟到');
  } finally { await pair.cleanup(); }
});

test('删分身与移除队友：返回前等旧进程退出；迟到的答复不送出、不再给已移除的队友发任何东西', async () => {
  const alive = new Set();
  const run = controlledRunner();
  const pair = await makePair({
    runVisitor: req => { const p = run.runVisitor(req); alive.add(run.calls[run.calls.length - 1].sid); return p; },
    stopSessionNow: sid => { setTimeout(() => alive.delete(sid), 200); },
    sessionAlive: sid => alive.has(sid),
  });
  try {
    const dir = path.join(pair.B.env.root, 'av2'); fs.mkdirSync(dir);
    const av = pair.B.svc.handlers['avatar-save']({ name: '待删', desc: '测', cwd: dir, access: 'readonly' }).avatar;
    await pair.A.svc.helloAll();
    const bId = pair.A.svc.snapshot().mates[0].id;
    await pair.A.svc.send({ fromSessionId: 's-a1', to: bId, avatar: av.id, text: '删前提问' });
    assert.ok(await until(() => run.calls.length === 1));
    const r = await pair.B.svc.handlers['avatar-delete']({ id: av.id });
    assert.equal(r.ok, true);
    assert.ok(!alive.has(run.calls[0].sid), '删分身返回时旧进程已退出');
    run.calls[0].release('删后迟到的答复');
    assert.ok(await until(async () => { await pair.B.svc.tick(); return outRec(pair, '删前提问').state === 'failed'; }));
    assert.ok(!outRec(pair, '删前提问').replyText);

    await pair.A.svc.send({ fromSessionId: 's-a1', to: bId, text: '移除前提问' });
    assert.ok(await until(() => run.calls.length === 2));
    const aId = pair.B.svc.snapshot().mates[0].id;
    const r2 = await pair.B.svc.handlers.remove({ id: aId });
    assert.equal(r2.ok, true);
    assert.ok(!alive.has(run.calls[1].sid), '移除队友返回时旧进程已退出');
    run.calls[1].release('移除后迟到的答复');
    await sleep(150); await pair.B.svc.tick();
    assert.equal(pair.B.svc._state().outbox.filter(x => x.to === aId).length, 0, '不得再给已移除的队友发任何东西');
    assert.ok(!outRec(pair, '移除前提问').replyText);
  } finally { await pair.cleanup(); }
});
