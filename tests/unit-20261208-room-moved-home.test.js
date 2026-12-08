'use strict';
// 2026-12-08：用户把会议室数据目录整体搬到 D 盘后，升级 Hub 时页面一直报「此控制组件启动失败后已回退」。
// 实际是：还在跑的旧组件回执目录被搬走、回不了话；Hub 按路径相同放过它又起新的，新的秒退 3 次被误判成组件坏了。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { EventEmitter } = require('node:events');
const { CompanyAssistant } = require('../core/company-assistant/service');
const component = require('../core/company-assistant/room-component');

function rig(t, processes = [], { at = [11, 40] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-room-moved-'));
  const now = new Date(2026, 11, 8, ...at).getTime();
  const a = new CompanyAssistant({ dataDir: root, noTimer: true, noTools: true, powerSaveBlocker: {}, roomHome: root, now: () => now });
  t.after(() => a.close());
  const exe = path.join(root, 'embedded.exe'); fs.writeFileSync(exe, 'fixture');
  const originalPrepare = component.prepareRuntime, originalStage = component.stage;
  component.prepareRuntime = () => ({ exe, baseline: {} });
  component.stage = async () => ({ ready: true });
  t.after(() => { component.prepareRuntime = originalPrepare; component.stage = originalStage; });
  a.rooms.deps.roomProcesses = async () => processes;
  let spawned = 0;
  a.rooms.deps.roomSpawn = (file, args, opts) => {
    spawned++;
    const home = opts.env.MSZ_HOME, child = new EventEmitter(); child.pid = 4242; child.unref = () => {};
    fs.mkdirSync(path.join(home, 'hub-control'), { recursive: true });
    fs.writeFileSync(path.join(home, 'hub-control', 'status.json'), JSON.stringify({ protocol: 1, at: a.now(), running: false }));
    return child;
  };
  return { a, root, exe, spawned: () => spawned };
}

test('发命令时 Hub 连回执目录一起补建：目录被搬走后还在跑的组件能重新回话', async t => {
  const { a, root } = rig(t);
  const pending = a.rooms.command('read-rooms', {}, { internal: true });
  await new Promise(r => setTimeout(r, 50));
  assert.equal(fs.existsSync(path.join(root, 'hub-control', 'replies')), true, 'replies 目录由 Hub 补建');
  const [req] = fs.readdirSync(path.join(root, 'hub-control', 'requests'));
  fs.writeFileSync(path.join(root, 'hub-control', 'replies', req), JSON.stringify({ ok: true, requestId: path.basename(req, '.json') }));
  const result = await pending;
  assert.equal(result.connected, true);
});

test('同一个 exe 的旧 Hub 组件失联时不再放过：拦下并给「帮我结束它」，不另起第二份', async t => {
  const processes = [];
  const { a, exe, spawned } = rig(t, processes);
  processes.push({ ProcessId: 999971, ParentProcessId: 4, ExecutablePath: exe, CommandLine: `"${exe}" --hub-control` });
  await assert.rejects(a.rooms.ensure(), /之前由 Hub 拉起的会议室组件还在后台运行/);
  assert.equal(spawned(), 0, '没有另起一份去撞单实例');
  assert.deepEqual(a.rooms.status().external, [{ pid: 999971, path: exe, managed: true }]);
  let stopped = null;
  a.rooms.deps.roomStopProcesses = async pids => { stopped = pids; processes.length = 0; };
  const after = await a.rooms.stopExternal();
  assert.deepEqual(stopped, [999971]);
  assert.equal(after.connected, true); assert.equal(spawned(), 1);
});

test('同路径自家组件状态只晚了几十秒（忙、刚重启）不当失联，不拦也不结束；超过 3 分钟才拦', async t => {
  const processes = [];
  const { a, root, exe, spawned } = rig(t, processes);
  processes.push({ ProcessId: 999974, ParentProcessId: 4, ExecutablePath: exe, CommandLine: `"${exe}" --hub-control` });
  fs.mkdirSync(path.join(root, 'hub-control'));
  const status = at => fs.writeFileSync(path.join(root, 'hub-control', 'status.json'), JSON.stringify({ protocol: 1, at, running: true, pid: 999974 }));
  status(a.now() - 60000);
  assert.deepEqual(await a.rooms.externalInstances(exe), [], '晚 60 秒：不算失联');
  status(a.now() - 4 * 60000);
  assert.deepEqual((await a.rooms.externalInstances(exe)).map(p => p.pid), [999974], '晚 4 分钟：算失联');
  a.rooms.child = { pid: 999974 };
  assert.deepEqual(await a.rooms.externalInstances(exe), [], '本次刚拉起的不算');
  processes.push({ ProcessId: 999975, ParentProcessId: 999974, ExecutablePath: exe, CommandLine: `"${exe}" --hub-control` });
  assert.deepEqual(await a.rooms.externalInstances(exe), [], '本次刚拉起的子进程也不算');
  assert.equal(spawned(), 0);
});

test('更换位置：在线组件正忙或有会后动作时不换', async t => {
  const { a, root } = rig(t);
  const target = path.join(root, 'D-new'); fs.mkdirSync(target);
  fs.mkdirSync(path.join(root, 'hub-control'));
  for (const [extra, why] of [[{ controlBusy: 'read-rooms' }, /正在登录或执行操作/], [{ pending: [{ id: 1 }] }, /会后动作/]]) {
    fs.writeFileSync(path.join(root, 'hub-control', 'status.json'), JSON.stringify({ protocol: 1, at: a.now(), running: true, pid: process.pid, ...extra }));
    await assert.rejects(a.rooms.useHome(target), why);
  }
});

test('在线的那份（状态新鲜、进程号对得上）同路径照常接通；同路径的非托管进程不拦', async t => {
  const processes = [];
  const { a, root, exe, spawned } = rig(t, processes);
  processes.push({ ProcessId: process.pid, ParentProcessId: 1, ExecutablePath: exe, CommandLine: `"${exe}" --hub-control` });
  processes.push({ ProcessId: 999972, ParentProcessId: 1, ExecutablePath: exe, CommandLine: `"${exe}"` });
  fs.mkdirSync(path.join(root, 'hub-control'));
  fs.writeFileSync(path.join(root, 'hub-control', 'status.json'), JSON.stringify({ protocol: 1, at: a.now(), running: false, pid: process.pid }));
  const ready = await a.rooms.ensure();
  assert.equal(ready.connected, true); assert.equal(spawned(), 0); assert.deepEqual(ready.external, []);
});

test('启动计数到 3 但没真回退：后台不硬起，用户点「重新接通」清零再试', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-room-boots-'));
  const m = component.manifest(path.resolve(__dirname, '../core/company-assistant/room-component/control.json'));
  const a = { state: () => ({}), saveState() {} };
  fs.mkdirSync(path.join(root, 'updates'));
  fs.copyFileSync(path.resolve(__dirname, '../core/company-assistant/room-component', m.code.file), path.join(root, 'updates', m.code.file));
  const file = path.join(root, 'updates', 'current.json');
  fs.writeFileSync(file, JSON.stringify({ version: m.version, sha256: m.code.sha256, file: m.code.file, boots: 3, bad: false }));
  await assert.rejects(component.stage(a, 'must-not-execute.exe', root), /连续 3 次/);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).boots, 3, '后台调用不改计数');
  const r = await component.stage(a, 'must-not-execute.exe', root, { retry: true });
  assert.deepEqual(r, { ready: true });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).boots, 0);
});

test('设置过的数据目录不见了：不悄悄新建空目录，就地说明并给「选择新位置」', async t => {
  const { a, root, spawned } = rig(t);
  delete a.rooms.deps.roomHome;
  const gone = path.join(root, 'moved-away', '秘书终结者v2');
  a.setSettings({ rooms: { home: gone } });
  assert.equal(a.rooms.status().homeMissing, true);
  await assert.rejects(a.rooms.ensure(), /数据目录不见了[\s\S]*选择新位置/);
  assert.equal(fs.existsSync(gone), false, '没有在原路径新建空目录');
  assert.equal(spawned(), 0);
  const page = fs.readFileSync(path.join(__dirname, '../renderer/company-rooms-page.js'), 'utf8');
  assert.match(page, /state\.homeMissing \? button\('pick-home', '选择新位置'/);
  assert.match(page, /button\('pick-home', '更换位置…'/);
});

test('更换位置：结束连着旧目录的失联组件，改用新目录接通，新目录里的老历史不当新结果再提醒', async t => {
  const processes = [];
  const { a, root, exe, spawned } = rig(t, processes);
  delete a.rooms.deps.roomHome;
  const oldHome = path.join(root, 'C-old'), newHome = path.join(root, 'D-new');
  fs.mkdirSync(oldHome); fs.mkdirSync(newHome);
  fs.writeFileSync(path.join(newHome, 'config.json'), JSON.stringify({ 主题: '保留的规则' }));
  fs.writeFileSync(path.join(newHome, 'booking_history.json'), JSON.stringify([{ 状态: '成功', 会议室: 'F12-3-13R' }]));
  a.setSettings({ rooms: { home: oldHome } });
  processes.push({ ProcessId: 999973, ParentProcessId: 4, ExecutablePath: exe, CommandLine: `"${exe}" --hub-control` });
  let stopped = null;
  a.rooms.deps.roomStopProcesses = async pids => { stopped = pids; processes.length = 0; };
  const ready = await a.rooms.useHome(newHome);
  assert.deepEqual(stopped, [999973]);
  assert.equal(a.settings().rooms.home, newHome);
  assert.equal(ready.connected, true); assert.equal(ready.home, newHome); assert.equal(spawned(), 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(newHome, 'config.json'), 'utf8')).主题, '保留的规则');
  assert.equal(a.state().roomSeen.length, 1, '新目录已有的历史记为已知');
});

test('更换位置：拒绝不像会议室数据的非空文件夹，也不在放号前后 3 分钟内换', async t => {
  const { a, root } = rig(t);
  const junk = path.join(root, 'junk'); fs.mkdirSync(junk); fs.writeFileSync(path.join(junk, 'a.txt'), 'x');
  await assert.rejects(a.rooms.useHome(junk), /没有会议室的配置和历史/);
  await assert.rejects(a.rooms.useHome(path.join(root, 'nope')), /请选择一个文件夹/);
  for (const at of [[11, 58], [12, 1]]) {
    const r = rig(t, [], { at });
    const empty = path.join(r.root, 'empty'); fs.mkdirSync(empty);
    await assert.rejects(r.a.rooms.useHome(empty), /前后 3 分钟/);
  }
});

test('新增提示在英文界面下整句有译文', () => {
  const i18n = require('../core/i18n');
  i18n.loadDictionaries(); i18n.setLanguage('en');
  try {
    for (const zh of [
      '会议室组件连续 3 次没能启动成功，已暂停自动启动；点「重新接通」再试一次',
      '会议室数据目录不见了：C:/x/data（可能被移动或删除）。点「选择新位置」指向它现在所在的文件夹；没有旧数据也可以选一个空文件夹',
      '连着旧位置的会议室组件（进程 123）没能结束，位置没有更换；请在任务管理器里结束它后再试',
      '更换位置…', '选择新位置', '已改用新位置并接通，规则、历史和登录资料都在',
    ]) assert.equal(i18n.hasCjk(i18n.translate(zh)), false, zh + ' → ' + i18n.translate(zh));
  } finally { i18n.setLanguage('zh'); }
});
