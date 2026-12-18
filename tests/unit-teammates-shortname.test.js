'use strict';
// 绿区真机探针：TEMP / Hub 数据目录 / 用户目录以 8.3 短名写法（XXXXXX~1）给出时，Hub 自己生成的分身目录要转成真实长路径再存、再用；
// 用户手填含 ~ 的目录仍然拒绝。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const lanHttp = require('../core/community-crew/lan-http');
const { createTeammatesService } = require('../core/teammates/service');
const vg = require('../core/teammates/visitor-guard');

const win = process.platform === 'win32';
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 6000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await wait(30); } return false; }

// 在支持短名的盘（系统盘的用户临时目录）上建一个长名目录，取它的 8.3 短名写法；拿不到短名（卷关了 8.3）就返回 null。
function shortNameRoot(t) {
  const base = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Temp');
  fs.mkdirSync(base, { recursive: true }); // 隔离用户首次运行时还没有 AppData/Local/Temp。
  const long = fs.mkdtempSync(path.join(base, 'mate-shortname-longdirectoryname-'));
  t.after(() => fs.rmSync(long, { recursive: true, force: true }));
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${long.replace(/'/g, "''")}').ShortPath`], { encoding: 'utf8', windowsHide: true });
  const short = String(r.stdout || '').trim();
  return short && short.includes('~') ? { long, short } : null;
}

async function node(t, name, dataDir, extra = {}) {
  let svc = null;
  const server = lanHttp.createCrewHttpServer({ host: '127.0.0.1', port: 0, authLookup: () => null, inviteLookup: () => null,
    mateHandler: () => (req => svc.handle(req)), logger: { warn() {} } });
  await server.start();
  const bridge = { ready: async () => server.status(), listening: () => server.status().listening, meId: () => '', myIp: () => '127.0.0.1', myPort: () => server.status().port, crews: () => [] };
  let seq = 0;
  svc = createTeammatesService({
    dataDir, appVersion: '9.9.9', logger: { warn() {} }, isEnabled: () => true,
    turnState: () => ({ active: false, lastFinalId: 'f' + (++seq) }), bridge: () => bridge, profile: () => ({ nick: name }),
    runVisitor: async req => { req.onSession('sess-' + name); return { sessionId: 'sess-' + name, text: '答' }; },
    deliverToSession: async req => { req.beforeWrite?.(); return { ok: true, state: 'sent' }; }, sessionTitle: id => 'T-' + id,
    ...extra,
  });
  svc.start();
  t.after(async () => { svc.stop(); await server.stop(); });
  return { svc };
}

test('数据目录以 8.3 短名写法传入：默认分身目录存成真实长路径，能起只读会话、守卫自检通过；用户手填含 ~ 的目录仍被拒', { skip: !win }, async t => {
  const sn = shortNameRoot(t);
  if (!sn) { t.skip('本机系统盘没有 8.3 短名，无法构造'); return; }
  const dataShort = path.join(sn.short, 'hub-data');
  fs.mkdirSync(dataShort, { recursive: true });
  const calls = [];
  const A = await node(t, '甲', fs.mkdtempSync(path.join(os.tmpdir(), 'mate-sn-a-')));
  const B = await node(t, '乙', dataShort, { runVisitor: async req => { calls.push(req); req.onSession('v'); return { sessionId: 'v', text: '答' }; } });
  const av = B.svc.snapshot().me.avatars[0];
  assert.ok(!av.cwd.includes('~'), '默认分身目录存成长路径：' + av.cwd);
  assert.equal(av.cwd.toLowerCase(), fs.realpathSync.native(av.cwd).toLowerCase());
  assert.ok(vg.checkAvatarDir(av.cwd, { dataDir: dataShort }).ok, '目录校验通过');
  // 只读会话：守卫设置能生成、自检通过（真实 PowerShell）
  vg._selfTestCache.clear();
  const hook = vg.hooks({ cwd: av.cwd, dataDir: dataShort }).PreToolUse[0].hooks[0];
  assert.equal(vg.selfTest(hook.command, { cwd: av.cwd }).ok, true, '守卫自检通过');
  // 队友来问：用这个分身起只读会话作答（默认分身是全开，先改成只读）
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, desc: av.desc, access: 'readonly' });
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  const r = await A.svc.send({ fromSessionId: 's1', to: '乙', text: '问题' });
  assert.ok(await until(() => A.svc._state().records.find(x => x.mid === r.mid).state === 'replied'), '默认分身能接待作答');
  assert.equal(calls[0].avatar.access, 'readonly');
  assert.ok(!calls[0].avatar.cwd.includes('~'));
  // 新建分身（不填目录）也是长路径
  const nb = B.svc.handlers['avatar-save']({ name: '新分身', desc: 'x' });
  assert.ok(!nb.avatar.cwd.includes('~'), nb.avatar.cwd);
  // 用户手填的短名目录：仍被拒
  assert.throws(() => B.svc.handlers['avatar-save']({ id: av.id, name: av.name, cwd: sn.short }), /网络路径、设备路径或含 ~/);
});

test('早先按短名写法存下的 Hub 生成目录：来问时转成长路径再用', { skip: !win }, async t => {
  const sn = shortNameRoot(t);
  if (!sn) { t.skip('本机系统盘没有 8.3 短名，无法构造'); return; }
  const dataShort = path.join(sn.short, 'hub-data');
  fs.mkdirSync(dataShort, { recursive: true });
  const calls = [];
  const A = await node(t, '甲', fs.mkdtempSync(path.join(os.tmpdir(), 'mate-sn-c-')));
  const B = await node(t, '乙', dataShort, { runVisitor: async req => { calls.push(req); req.onSession('v'); return { sessionId: 'v', text: '答' }; } });
  const s = B.svc._state();
  const av = s.avatars[0];
  // 模拟旧版本：存的是短名写法（Hub 生成目录根下）
  av.cwd = path.join(path.dirname(dataShort), path.basename(dataShort) + '-teammate-avatars', av.id);
  assert.ok(av.cwd.includes('~'));
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  const r = await A.svc.send({ fromSessionId: 's1', to: '乙', text: '问题' });
  assert.ok(await until(() => A.svc._state().records.find(x => x.mid === r.mid).state === 'replied'));
  assert.ok(!calls[0].avatar.cwd.includes('~'), calls[0].avatar.cwd);
  assert.ok(!B.svc._state().avatars[0].cwd.includes('~'), '存回长路径');
});

test('数据目录最后一段本身是 8.3 短名：分身目录根用长名拼，不把 ~ 固化进新目录名', { skip: !win }, async t => {
  const sn = shortNameRoot(t);
  if (!sn) { t.skip('本机系统盘没有 8.3 短名，无法构造'); return; }
  const longData = path.join(sn.long, 'hubdatalongfoldername');
  fs.mkdirSync(longData, { recursive: true });
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${longData.replace(/'/g, "''")}').ShortPath`], { encoding: 'utf8', windowsHide: true });
  const shortData = String(r.stdout || '').trim();
  assert.ok(/~/.test(path.basename(shortData)), '最后一段是短名：' + shortData);
  const B = await node(t, '乙', shortData);
  const av = B.svc.snapshot().me.avatars[0];
  assert.ok(!av.cwd.includes('~'), av.cwd);
  assert.equal(path.basename(path.dirname(av.cwd)), 'hubdatalongfoldername-teammate-avatars', '目录名用长名拼');
  assert.ok(vg.checkAvatarDir(av.cwd, { dataDir: shortData }).ok);
  assert.ok(!fs.readdirSync(sn.long).some(n => n.includes('~')), '没有建出名字里带 ~ 的目录');
});

test('旧短名目录转长名要核对落点：指向别的分身的专用目录就不转、按原样拒绝，也不写回', { skip: !win }, async t => {
  const sn = shortNameRoot(t);
  if (!sn) { t.skip('本机系统盘没有 8.3 短名，无法构造'); return; }
  const dataShort = path.join(sn.short, 'hub-data');
  fs.mkdirSync(dataShort, { recursive: true });
  const calls = [];
  const A = await node(t, '甲', fs.mkdtempSync(path.join(os.tmpdir(), 'mate-sn-d-')));
  const B = await node(t, '乙', dataShort, { runVisitor: async req => { calls.push(req); req.onSession('v'); return { sessionId: 'v', text: '答' }; } });
  const s = B.svc._state();
  const av = s.avatars[0];
  const other = B.svc.handlers['avatar-save']({ name: '另一个分身', desc: 'x' }).avatar;
  // 旧记录里存的是短名写法、但指向另一个分身的专用目录
  const forged = path.join(path.dirname(dataShort), path.basename(dataShort) + '-teammate-avatars', other.id);
  assert.ok(forged.includes('~') && fs.existsSync(forged));
  av.cwd = forged;
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  const r = await A.svc.send({ fromSessionId: 's1', to: '乙', text: '问题', avatarId: av.id });
  assert.ok(await until(() => A.svc._state().records.find(x => x.mid === r.mid).state === 'failed'), '按原样拒绝');
  assert.equal(calls.length, 0, '没有起会话');
  assert.equal(B.svc._state().avatars.find(a => a.id === av.id).cwd, forged, '没有写回');
});

test('分身专用目录比较：真实路径原样精确比较，只差大小写的两个路径不相等', () => {
  const { samePath } = require('../core/teammates/service');
  assert.equal(samePath('C:/Data/avatars/av-1', 'C:/Data/avatars/av-1/'), true, '只去末尾分隔符');
  assert.equal(samePath('C:/Data/avatars/av-1', 'C:/data/Avatars/AV-1'), false, '只差大小写不相等');
});
