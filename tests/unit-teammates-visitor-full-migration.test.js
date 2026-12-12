'use strict';
// 队友分身默认全开（2026-12-11 项目所有者裁决）：新建默认全开、作答过程完整后台；
// 一次性迁移只改「从没改过的自动默认分身」，只做一次；迁移后指纹变化，旧的只读来访会话不再复用，也不给发问方发「已作废」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTeammatesService, DEFAULT_VISITOR_ACCESS, avatarFp } = require('../core/teammates/service');

const MIG = 'visitor-full-20261211';
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await wait(30); } return false; }

// 建一个数据目录（及其旁边 Hub 自动分配的分身目录根），可预先写入团队状态。
function seedDir(t) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mate-vfull-'));
  const real = fs.realpathSync.native(data);
  const avRoot = path.join(path.dirname(real), path.basename(real) + '-teammate-avatars');
  t.after(() => { fs.rmSync(data, { recursive: true, force: true }); fs.rmSync(avRoot, { recursive: true, force: true }); });
  const hubDir = id => { const d = path.join(avRoot, id); fs.mkdirSync(d, { recursive: true }); return fs.realpathSync.native(d); };
  const stateFile = path.join(data, 'teammates', 'state.json');
  const write = st => { fs.mkdirSync(path.dirname(stateFile), { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(st), 'utf8'); };
  const read = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  return { data, avRoot, hubDir, write, read };
}
const autoAvatar = (id, cwd, over = {}) => ({ id, name: '默认分身', desc: '通用问答：按主页默认配置作答', cwd, kind: 'codeagent',
  opts: { permissionMode: 'bypassPermissions', model: 'm-x' }, reception: 'auto', isDefault: true, createdAt: 1, access: 'readonly', ...over });
const svcOf = (t, data, extra = {}) => {
  const svc = createTeammatesService({ dataDir: data, logger: { warn() {} }, isEnabled: () => false, ...extra });
  t.after(() => { try { svc.stop(); } catch { /* 没启动 */ } });
  return svc;
};
const fpOf = av => avatarFp(av);

test('默认值：常量为全开；全新安装自动建的默认分身与新建分身都是全开、完整后台', t => {
  assert.equal(DEFAULT_VISITOR_ACCESS, 'full');
  const d = seedDir(t);
  const svc = svcOf(t, d.data);
  svc.start();
  const av = svc._state().avatars[0];
  assert.equal(av.access, 'full', '自动建的默认分身全开');
  assert.equal(av.visibility, 'full', '自动建的默认分身完整后台');
  assert.ok(d.read().migrations[MIG], '全新安装也记下迁移标记，之后不会再迁移');
  const nb = svc.handlers['avatar-save']({ name: '新分身', desc: 'x' });
  assert.equal(nb.avatar.access, 'full', '新建默认全开');
  assert.equal(nb.avatar.visibility, 'full', '新建默认完整后台');
  const ro = svc.handlers['avatar-save']({ name: '只读分身', desc: 'y', access: 'readonly', visibility: 'process' });
  assert.equal(ro.avatar.access, 'readonly', '只读仍可选');
  assert.equal(ro.avatar.visibility, 'process');
});

test('迁移：从没改过的默认分身（只读、可见度缺省或「过程」、更早版本没有权限项）改为全开、完整后台，记下标记并落盘', t => {
  for (const [name, over] of [['可见度缺省', {}], ['可见度为过程', { visibility: 'process' }], ['更早版本没有权限项', { access: undefined }]]) {
    const d = seedDir(t);
    const av = autoAvatar('av-000000000001', d.hubDir('av-000000000001'), over);
    if (over.access === undefined && 'access' in over) delete av.access;
    d.write({ avatars: [av] });
    const svc = svcOf(t, d.data);
    const got = svc._state().avatars[0];
    assert.equal(got.access, 'full', name + '：改为全开');
    assert.equal(got.visibility, 'full', name + '：改为完整后台');
    assert.deepEqual(got.opts, av.opts, name + '：其余配置不动');
    const disk = d.read();
    assert.equal(disk.avatars[0].access, 'full', name + '：已落盘');
    assert.ok(disk.migrations[MIG], name + '：迁移标记已落盘');
  }
});

test('迁移：Hub 分配的分身目录被删了，取不到真实路径时按路径本身认出', t => {
  const d = seedDir(t);
  const id = 'av-000000000002';
  const real = d.hubDir(id);
  fs.rmSync(real, { recursive: true, force: true }); // 目录已不在：真实路径取不到，按字面路径比
  d.write({ avatars: [autoAvatar(id, real)] });
  assert.equal(svcOf(t, d.data)._state().avatars[0].access, 'full');
});

test('迁移：改过设置的分身一律不动（名称、说明、目录、可见度、开放范围、接待方式、非默认、已是全开），标记照样记下', t => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'mate-vfull-own-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  const variants = [
    ['改了名称', { name: '我的分身' }],
    ['改了说明', { desc: '只回答调度问题' }],
    ['自选目录', { cwd: other }],
    ['可见度改成仅结果', { visibility: 'result' }],
    ['可见度改成进度', { visibility: 'progress' }],
    ['限定了队友', { allowedMates: ['mate-1'] }],
    ['暂停接待', { reception: 'paused' }],
    ['不是默认分身', { isDefault: false }],
    ['已是全开', { access: 'full' }],
  ];
  for (const [name, over] of variants) {
    const d = seedDir(t);
    const id = 'av-000000000003';
    const av = autoAvatar(id, d.hubDir(id), over);
    d.write({ avatars: [av] });
    const got = svcOf(t, d.data)._state().avatars[0];
    assert.equal(got.access, av.access, name + '：权限不变');
    assert.equal(got.visibility, av.visibility, name + '：可见度不变');
    assert.ok(d.read().migrations[MIG], name + '：标记已记下');
  }
});

test('只做一次：迁移后用户改回只读，重启后不再被改成全开；标记已在的老状态也不迁移', async t => {
  const d = seedDir(t);
  const id = 'av-000000000004';
  d.write({ avatars: [autoAvatar(id, d.hubDir(id))] });
  const svc1 = svcOf(t, d.data);
  assert.equal(svc1._state().avatars[0].access, 'full');
  const r = await svc1.handlers['avatar-save']({ id, name: '默认分身', desc: '通用问答：按主页默认配置作答', access: 'readonly', visibility: 'process' });
  assert.equal(r.avatar.access, 'readonly');
  svc1.stop();
  const svc2 = svcOf(t, d.data); // 模拟重启
  assert.equal(svc2._state().avatars[0].access, 'readonly', '用户改回的只读保留');
  assert.equal(svc2._state().avatars[0].visibility, 'process');

  const d2 = seedDir(t);
  d2.write({ avatars: [autoAvatar(id, d2.hubDir(id))], migrations: { [MIG]: 123 } });
  assert.equal(svcOf(t, d2.data)._state().avatars[0].access, 'readonly', '已迁移过的状态不再迁移');
});

test('指纹变化：迁移后不复用按只读档起的旧来访会话、在全开新会话重新作答；待发答复照常送，不记撤销、不给发问方发「已作废」', async t => {
  const d = seedDir(t);
  const id = 'av-000000000005';
  const av = autoAvatar(id, d.hubDir(id));
  const oldFp = fpOf(av);
  const key = `mate-x:${id}`;
  d.write({
    mates: [{ id: 'mate-x', nick: '队友X', ip: '127.0.0.1', port: 40000, caps: ['mate1'] }],
    avatars: [av],
    // 升级前（只读档）正在作答、提问已写进旧会话的一条来问；以及一份只读档生成、还没送达的答复。
    records: [{ mid: 'mid-answering', dir: 'in', type: 'ask', mateId: 'mate-x', avatarId: id, avatarName: '默认分身', text: '问题', at: 1, sentAt: 1,
      state: 'answering', promptSent: true, sessionId: 'old-sess', baseline: 'b0', thread: '' }],
    threads: { [key]: 'old-sess' }, threadAccess: { [key]: 'readonly' }, threadFp: { [key]: oldFp },
    outbox: [{ oid: 'o1', mid: 'r1', to: 'mate-x', body: { type: 'mate-reply', ref: 'mid-earlier', text: '早先的答复', avatarId: id, avatarName: '默认分身', mid: 'r1' },
      at: Date.now(), exp: Date.now() + 86400000, tries: 0, nextAt: 0, recordMid: '', fromSid: 'old-sess-2', avatarFp: oldFp }],
  });
  const calls = [];
  const svc = svcOf(t, d.data, {
    runVisitor: async req => { calls.push(req); req.onSession('new-sess'); return { sessionId: 'new-sess', text: '全开会话的答复' }; },
  });
  const st = svc._state();
  const cur = st.avatars[0];
  const newFp = fpOf(cur);
  assert.notEqual(newFp, oldFp, '权限变了，指纹随之改变');
  assert.equal(st.threads[key], undefined, '旧只读会话的绑定已清掉');
  assert.equal(st.outbox[0].avatarFp, newFp, '只读档生成的待发答复换成新指纹，照常送达');
  svc.start(); // 重启续答
  assert.ok(await until(() => calls.length === 1 && st.records[0].state === 'replied'), '这条来问在新会话答完');
  assert.equal(calls[0].sessionId, '', '没有复用旧只读会话');
  assert.equal(calls[0].resume, null, '不按旧会话续答');
  assert.equal(calls[0].avatar.access, 'full');
  assert.equal(calls[0].avatar.fp, newFp);
  assert.deepEqual(calls[0].avatar.opts, av.opts, '全开档带上主页配置');
  assert.equal(st.threads[key], 'new-sess');
  assert.deepEqual(st.revoked, {}, '不记撤销');
  const statuses = st.outbox.filter(x => x.body.type === 'mate-status');
  assert.ok(!statuses.some(x => x.body.state === 'failed'), '没有给发问方发失败或「请重新提问」');
  assert.ok(st.outbox.some(x => x.oid === 'o1'), '早先的答复仍在待发');
  assert.ok(st.outbox.some(x => x.body.type === 'mate-reply' && x.body.ref === 'mid-answering' && x.avatarFp === newFp), '新答复按新指纹待发');
});

test('没有权限项的老分身：改过设置的按当时生效的只读补上，不被静默改成全开；从没改过的才迁移', t => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'mate-vfull-legacy-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  for (const [name, over] of [['改了名称', { name: '我的分身' }], ['自选目录', { cwd: other }], ['不是默认分身', { isDefault: false }], ['可见度改成仅结果', { visibility: 'result' }]]) {
    const d = seedDir(t);
    const id = 'av-000000000006';
    const av = autoAvatar(id, d.hubDir(id), over);
    delete av.access;
    d.write({ avatars: [av] });
    const got = svcOf(t, d.data)._state().avatars[0];
    assert.equal(got.access, 'readonly', name + '：按只读补上');
    assert.equal(d.read().avatars[0].access, 'readonly', name + '：落盘也是只读');
  }
});

test('分身列表里混进坏数据（字符串、null、数字）：启动不崩，正常分身照常迁移', t => {
  const d = seedDir(t);
  const id = 'av-000000000007';
  d.write({ avatars: ['corrupt', null, 42, autoAvatar(id, d.hubDir(id))] });
  const svc = svcOf(t, d.data);
  const got = svc._state().avatars.find(a => a && typeof a === 'object' && a.id === id);
  assert.equal(got.access, 'full');
  assert.ok(d.read().migrations[MIG]);
});
