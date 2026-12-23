'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createCliInstaller } = require('../core/cli-tools/installer');
const { registerComponentUninstallIpc } = require('../main/ipc/component-uninstall-handlers');
const { inspectToolUse } = require('../core/cli-tools/move-usage');

test('搬迁期间拒绝安装、卸载和第二次搬迁，失败后仍能再次搬迁', async () => {
  const installer = createCliInstaller({ env: {} });
  const handlers = new Map();
  const uninstaller = registerComponentUninstallIpc({ handle: (key, fn) => handlers.set(key, fn) },
    { cliInstaller: () => installer });
  await assert.rejects(installer.withToolMove(uninstaller, async () => {
    assert.equal(installer.moving, true);
    await assert.rejects(installer.install('git'), /正在搬迁/);
    assert.equal(installer.forget('node'), false);
    const failure = await handlers.get('components:uninstall-run')({}, { ids: ['git'] });
    assert.equal(failure.ok, false);
    assert.match(failure.error, /搬迁/);
    await assert.rejects(installer.withToolMove(uninstaller, assert.fail), /上一次搬迁/);
    throw Error('取消搬迁');
  }), /取消搬迁/);
  assert.equal(installer.moving, false);
  assert.equal(await installer.withToolMove(uninstaller, async () => 'ok'), 'ok');
  assert.equal(installer.moving, false);
  for (const state of [{ busy: true }, null]) {
    await assert.rejects(installer.withToolMove(state, assert.fail), /卸载/);
  }
});

const base = path.resolve('fixture', 'tools');
const items = ['node', 'qwen', 'git', 'codex'].map(id => ({ id,
  versions: ['2', '1'].map(version => ({ dir: path.join(base, id, version) })) }));
const main = { pid: 970001, ppid: 0, name: 'host.exe', exe: '', cmd: '' };
const manager = {
  listSessions() { return [{ id: '1', title: '周报' }, { id: '2', title: '例会' }, { id: '3', title: '休眠' }]; },
  inspectSessionProcess(id) { return id === '3' ? null : { pid: main.pid, terminalPid: id === '1' ? 970003 : null }; },
  sessionToolPaths(id) { return id === '1' ? [path.join(base, 'git', '1', 'bin', 'bash.exe')] : []; },
};

test('共享进程下的 Node 和脚本都识别；加载旧版 Git 的会话也暂缓，休眠会话不占用', async () => {
  let queries = 0;
  const usage = await inspectToolUse(items, manager, { processes: async () => {
    queries++;
    return [main, { pid: 970002, ppid: main.pid, name: 'node.exe', exe: path.join(base, 'node', '2', 'node.exe'),
      cmd: '"' + path.join(base, 'qwen', '1', 'index.js') + '" private-argument' }];
  } });
  assert.equal(queries, 1);
  assert.deepEqual(usage.map(u => u.sessions), [['周报', '例会'], ['周报', '例会'], ['周报'], []]);
  assert.deepEqual(usage.map(u => u.busy), [true, true, true, false]);
  assert.ok(!JSON.stringify(usage).includes('private-argument'));
});

test('终端副进程、外部程序和相似路径分开处理，命令行不交给界面', async () => {
  const usage = await inspectToolUse(items, manager, { processes: async () => [main,
    { pid: 970003, ppid: 0, name: 'codex.exe', exe: path.join(base, 'codex', '1', 'codex.exe'), cmd: '' },
    { pid: 970004, ppid: 0, name: 'node.exe', exe: path.join(base, 'node', '2', 'node.exe'), cmd: 'private-argument' },
    { pid: 970005, ppid: 0, name: 'other.exe', exe: path.join(base, 'qwen', '12', 'index.js'), cmd: '' },
  ] });
  assert.deepEqual(usage[0].programs, ['node.exe']);
  assert.equal(usage[1].busy, false);
  assert.deepEqual(usage[3].sessions, ['周报']);
  assert.ok(!JSON.stringify(usage).includes('private-argument'));
});

test('未开卡的预热后台也要保护旧 Git 路径，停止后释放，不泄露环境', async()=>{
  const env = {CLAUDE_CODE_GIT_BASH_PATH:path.join(base,'git','2','bin','bash.exe'),
    Path:path.join(base,'node','2'),private:'do-not-export'};
  const row={stopped:false,host:{env}};
  const inspect = ()=>inspectToolUse(items,{listSessions:()=>[]},{processes:async()=>[main],hosts:()=>[row]});
  const held = await inspect();
  assert.deepEqual(held.map(v=>v.busy),[true,false,true,false]);
  assert.deepEqual(held[2].programs,['CodeAgent 共享后台']);
  assert.doesNotMatch(JSON.stringify(held),/do-not-export/);
  row.stopped=true;
  assert.ok((await inspect()).every(v=>!v.busy));
});

test('无法确认进程或会话状态时不判空闲', async () => {
  for (const value of [null, []]) {
    await assert.rejects(inspectToolUse(items, manager, { processes: async () => value }), /暂不搬迁/);
  }
  const unknown = { ...manager, inspectSessionProcess() { return { mode: 'pty', pid: null }; } };
  const rows=await inspectToolUse(items, unknown, { processes: async () => [main] });
  assert.ok(rows.every(row=>row.busy && row.sessions.includes('周报')));
});

test('尚未输入的两类卡片没有进程号，仍保护已记下的旧工具路径，不阻挡其他工具',async()=>{
  const idle={...manager,inspectSessionProcess(id){
    return id==='3'?{pid:main.pid}:{mode:id==='1'?'serve':'pty',pid:null,notStarted:true};
  }};
  const rows=await inspectToolUse(items,idle,{processes:async()=>[main]});
  assert.deepEqual(rows.map(r=>r.busy),[false,false,true,false]);
  assert.deepEqual(rows[2].sessions,['周报']);
});
