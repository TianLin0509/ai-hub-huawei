'use strict';
// 397 反馈：#3115 主题重启后变回默认；#3115 日志里终端在失效目录启动把整个 Hub 带崩；补 GLM Key 清掉 DSH 来源。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { EventEmitter } = require('node:events');
const ROOT = path.join(__dirname, '..');
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-survive-u-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const storage = (init = {}) => { const m = new Map(Object.entries(init)); return { getItem: k => m.has(k) ? m.get(k) : null, setItem: (k, v) => m.set(k, String(v)) }; };
const ipcOf = dir => { const h = {}; require('../core/theme-store').registerThemeIpc({ on: (n, f) => { h[n] = f; } }, { dataDir: () => dir, logger: { warn() {} } });
  return { sendSync: (n, v) => { const e = {}; h[n](e, v); return e.returnValue; } }; };
// 跑真实的 theme-bootstrap.js（一次启动）。
function boot(dir, localStorage) {
  let shown = '';
  const document = { documentElement: { setAttribute: (_k, v) => { shown = v; } }, body: null, addEventListener() {} };
  const ipcRenderer = ipcOf(dir);
  const req = id => id === 'electron' ? { ipcRenderer } : id.includes('hub-tooltip') ? { installHubTooltip() {} } : require(path.join(ROOT, 'renderer', id));
  new Function('require', 'window', 'document', 'console', fs.readFileSync(path.join(ROOT, 'renderer/theme-bootstrap.js'), 'utf8'))(req, { localStorage }, document, console);
  return shown;
}

test('主题：老用户选过的主题升级后保住；再开一个 Hub（本地存储是空的）也显示它；在那里改的也留得住', t => {
  const dir = tmp(t), main = storage({ 'hub.theme': 'claude', 'hub.themePreference.v2': '1' });
  assert.equal(boot(dir, main), 'claude');
  assert.equal(boot(dir, storage()), 'claude', '第二个窗口拿到的是空的内存存储');
  ipcOf(dir).sendSync('ui-theme:set', 'slate');
  assert.equal(boot(dir, main), 'slate', '主窗口的旧副本不能盖掉后来的选择');
  assert.equal(main.getItem('hub.theme'), 'slate');
});

test('主题：全新用户是默认主题且不写文件；文件损坏或值无效时退回本地存储', t => {
  const dir = tmp(t);
  assert.equal(boot(dir, storage()), 'codex');
  assert.equal(fs.existsSync(path.join(dir, 'ui-theme.json')), false);
  for (const bad of ['{', '{"theme":"nope"}', 'null']) {
    fs.writeFileSync(path.join(dir, 'ui-theme.json'), bad);
    assert.equal(boot(dir, storage({ 'hub.theme': 'dark', 'hub.themePreference.v2': '1' })), 'dark');
  }
  assert.equal(ipcOf(dir).sendSync('ui-theme:set', '../x'), false);
});

test('补 GLM Key 只改 Key：DSH 选好的来源还在', t => {
  const dir = tmp(t), before = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir; t.after(() => { if (before === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = before; });
  const companyApi = { backend: 'proxy', upstream: 'gateway', model: 'm-b', own_api: { base_url: 'http://127.0.0.1:9/v1', encrypted_api_key: 'cipher' } };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ acp: { companyApi, apiKey: 'old' } }));
  const h = {}; require('../main/ipc/acp-handlers').registerAcpIpc({ handle: (n, f) => { h[n] = f; }, on() {} }, {});
  assert.equal(h['acp:settings:save'](null, { apiKey: 'new' }).ok, true);
  const acp = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).acp;
  assert.deepEqual(acp.companyApi, companyApi);
  assert.equal(acp.apiKey, 'new');
});

test('终端进程没起来：原因写进终端、只结束这一个终端；连上前后两种时序都不漏退出通知', async () => {
  const { guardDeferredStart } = require('../core/pty-host');
  for (const connecting of [true, false]) {
    const socket = Object.assign(new EventEmitter(), { connecting, destroy() { this.emit('close'); } });
    let killed = 0, disposed = 0, text = '';
    const agent = { outSocket: socket, _pty: 1, _ptyNative: { kill() { killed += 1; } }, _conoutSocketWorker: { dispose() { disposed += 1; } },
      _completePtyConnection() { throw new Error('Cannot create process, error code: 267'); } };
    guardDeferredStart({ _agent: agent }, { cwd: 'D:\\gone' });
    const closed = new Promise(r => socket.on('close', () => r(agent._exitCode)));
    socket.on('data', d => { text += d; });
    agent._completePtyConnection();
    if (connecting) { await new Promise(r => setTimeout(r, 20)); assert.equal(text, '', '监听还没挂好，不能提前关'); socket.emit('ready_datapipe'); }
    assert.equal(await closed, 1);
    assert.match(text, /工作目录不存在或已被移走（D:\\gone）/);
    assert.deepEqual([killed, disposed], [1, 1]); // 系统 ConPTY；自带的不调原生关闭
  }
});

// 真实 node-pty 子进程：失败前后再改大小、清屏、写入、关闭，都不能把进程带走，且恰好一次退出通知。
const OPS = {
  '没有其他操作': ['', ''],
  '失败前改大小和清屏': ['p.resize(90,30);p.clear();', ''],
  '失败前写入': ['p.write("dir\\r");', ''],
  '失败前关闭': ['p.kill();', ''],
  '退出后再改大小、写入、关闭两次': ['', 'for(const f of [()=>p.resize(90,30),()=>p.write("x"),()=>p.kill(),()=>p.kill()])try{f()}catch{}'],
};
for (const host of ['bundled', 'system']) for (const why of ['目录已删', '程序启动失败']) for (const [name, [before, after]] of Object.entries(OPS)) {
  test(`真实 node-pty（${host}）${why}：${name}`, { skip: process.platform !== 'win32' }, async t => {
    const dir = tmp(t), noDir = why === '目录已删', cwd = noDir ? path.join(dir, 'gone') : dir;
    if (!noDir) fs.writeFileSync(path.join(dir, 'bad.exe'), 'not an exe'); // 文件在、创建进程失败（错误码 193）；文件不存在时 node-pty 会同步报错
    const code = `const {spawnPty}=require(${JSON.stringify(path.join(__dirname, '..', 'core', 'pty-host.js'))});let out='',n=0;const p=spawnPty(require('node-pty'),${JSON.stringify(noDir ? 'cmd.exe' : path.join(dir, 'bad.exe'))},['/d','/c','echo hi'],{cwd:${JSON.stringify(cwd)},cols:200,rows:24,env:process.env});
      p.onData(d=>{out+=d});p.onExit(e=>{n++;${after};if(n===1)setTimeout(()=>{console.log('EXIT '+e.exitCode+' '+n+' '+/${noDir ? '工作目录不存在' : '系统没能启动程序'}/.test(out));process.exit(0)},1800)});${before}setTimeout(()=>{console.log('NOEXIT');process.exit(3)},9000)`;
    const r = await new Promise(done => require('node:child_process').execFile(process.execPath, ['-e', code], { cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 20000,
      env: { ...process.env, AI_HUB_PTY_HOST: host === 'system' ? 'system' : '' } }, (error, stdout, stderr) => done({ code: error ? error.code : 0, stdout, stderr })));
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, name === '失败前关闭' ? /EXIT -?\d+ 1 / : /EXIT 1 1 true/, r.stdout + r.stderr);
  });
}

test('主题：主进程没存下时，下次启动仍用刚选的，不被旧文件盖掉，并补存', t => {
  const dir = tmp(t), local = storage();
  ipcOf(dir).sendSync('ui-theme:set', 'claude'); boot(dir, local);
  const { createThemeController } = require('../renderer/theme-controller');
  const document = { documentElement: { getAttribute: () => 'claude', setAttribute() {} }, getElementById: () => null };
  const c = createThemeController({ document, localStorage: local, terminalCache: new Map(), openConfigModal() {}, saveTheme: () => false });
  c.setTheme('slate');
  assert.equal(boot(dir, local), 'slate');
  assert.equal(require('../core/theme-store').readTheme(dir), 'slate', '启动时补存');
  ipcOf(dir).sendSync('ui-theme:set', 'dark');
  assert.equal(boot(dir, local), 'dark', '补存成功后恢复以文件为准');
});
