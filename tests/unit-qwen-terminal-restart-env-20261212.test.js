'use strict';
// 千问 / Kimi 终端原地重启（m45 12-12 发现；agy 审查 P1-1、P2-3）：
// - 原来读 s.pty.options.env，node-pty 的终端对象上没有 options，回落成 Hub 自己的环境 → QWEN_HOME 对不上 → 每次都误报「线路或钥匙变了」、不重拉。
// - 改成建会话时记下终端环境（qwenEnv / kimiEnv）。但千问的终端环境是 cleanEnv 清洗过的（没有 AI_HUB_QWEN_PATH、*_API_KEY），
//   线路必须按 Hub 自己的环境算（同建会话），只拿记下的环境做「线路或钥匙变了没有」的比对。
// 真实 SessionManager._relaunchCliInner + 真实 qwen-acp-profile / kimi-acp-profile（假的 qwen 安装与 Node 版本查询，同 unit-qwen-acp）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-qwen-restart-'));
process.env.CLAUDE_HUB_DATA_DIR = dataDir;
test.after(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* Windows 句柄晚释放 */ } });

// 这里写磁盘格式，由 getConfig 读取后才得到 dshBackend 等运行时字段。
const OWN = { acp: { companyApi: { baseURL: 'http://127.0.0.1:18080/v1', apiKey: 'sk-own-test', model: 'qwen3-coder' } } };
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(OWN));

function fakeQwen(dir) {
  const pkg = path.join(dir, 'pkg');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'cli.js'), '');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.29.6' }));
  return path.join(pkg, 'cli.js');
}

// 临时改 Hub 自己的环境（process.env），测完还原。
function withEnv(t, vars) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
}

function managerWith(id, entry) {
  const { SessionManager } = require('../core/session-manager');
  const sm = Object.create(SessionManager.prototype);
  require('node:events').EventEmitter.call(sm);
  const writes = [], notices = [];
  sm.on('session-notice', n => notices.push(n.message));
  // node-pty 终端对象：没有 options
  const pty = { pid: 1, write: data => writes.push(data), on() {}, onData() { return { dispose() {} }; } };
  sm.sessions = new Map([[id, { ...entry, pty }]]);
  return { sm, writes, notices };
}

// 千问：用户用环境变量 AI_HUB_QWEN_PATH 指定千问（只在 Hub 自己的环境里），别的地方都找不到千问。
function qwenSetup(t) {
  const pi = require('../core/pi-cli-profile');
  t.mock.method(pi, 'nodeFor', () => process.execPath);
  const empty = fs.mkdtempSync(path.join(dataDir, 'empty-'));
  withEnv(t, { AI_HUB_QWEN_PATH: fakeQwen(dataDir), PATH: '', APPDATA: empty, NPM_CONFIG_PREFIX: undefined, AI_HUB_CLI_TOOLS_DIR: empty });
  const profile = require('../core/qwen-acp-profile');
  const { getConfig } = require('../core/hub-config');
  const cwd = fs.mkdtempSync(path.join(dataDir, 'work-'));
  const id = 'q-restart-' + Math.random().toString(36).slice(2, 8);
  const first = profile.terminalLaunch({ id, cwd, permissionMode: 'bypassPermissions' }, getConfig(), dataDir, process.env);
  // 建会话时的终端环境 = 整份换成 qwenLaunch.env（session-manager：先清空 sessionEnv 再 Object.assign(qwenLaunch.env)）
  const sessionEnv = { ...first.env };
  assert.equal(sessionEnv.AI_HUB_QWEN_PATH, undefined, '前提：真实终端环境里没有 AI_HUB_QWEN_PATH（cleanEnv 清掉）');
  assert.notEqual(sessionEnv.QWEN_HOME, process.env.QWEN_HOME, '前提：会话专属 QWEN_HOME 不在 Hub 自己的环境里');
  const run = () => {
    const ctx = managerWith(id, {
      info: { id, kind: 'qwen', cwd, acpProfileId: first.profileId, acpSid: first.sid, permissionMode: 'bypassPermissions', title: 'Qwen' },
      qwenEnv: sessionEnv,
    });
    try { ctx.result = ctx.sm._relaunchCliInner(id, {}); } catch (error) { ctx.result = 'threw: ' + error.message; }
    return ctx;
  };
  return { first, run };
}

test('千问终端原地重启：线路与钥匙没变就重拉 qwen --resume（千问路径只在 Hub 环境里也找得到，不误报）', t => {
  const { first, run } = qwenSetup(t);
  const { writes, notices, result } = run();
  assert.ok(!notices.some(m => /线路或钥匙变了|没能重新启动/.test(m)), '不该报错：' + notices.join(' | '));
  assert.ok(writes.some(w => w.includes('--resume') && w.includes(first.sid)), '应向终端写入 qwen --resume 原会话：' + JSON.stringify({ result, writes: writes.map(w => w.slice(0, 120)), notices }));
});

// 反例：线路真变了（改 Key、改地址）仍要拦住，提示先休眠再恢复。
for (const [label, field, value] of [['改了 Key', 'key', 'sk-own-changed'], ['改了地址', 'baseURL', 'http://127.0.0.1:18081/v1']]) {
  test('千问终端原地重启：' + label + '仍拦住，不重拉', t => {
    const { run } = qwenSetup(t);
    // 建会话之后用户在设置里改了这条线路（真实的线路表，只把这一项换掉）。
    const opencode = require('../core/opencode-cli-profile');
    const original = opencode.availableRoutes;
    t.mock.method(opencode, 'availableRoutes', (...args) => original(...args).map(r => ({ ...r, [field]: value })));
    const { writes, notices } = run();
    assert.ok(notices.some(m => /线路或钥匙变了/.test(m)), '应提示线路或钥匙变了：' + notices.join(' | '));
    assert.equal(writes.length, 0, '不该向终端写命令');
  });
}

test('Kimi 终端原地重启：用建会话时记下的终端环境（会话自己的 KIMI_CODE_HOME）判模型，带上 --model', t => {
  const home = fs.mkdtempSync(path.join(dataDir, 'kimi-home-'));
  const alias = 'kimi-code/m25-restart';
  fs.writeFileSync(path.join(home, 'config.toml'), `[models."${alias}"]\nprovider = "x"\n`);
  // Hub 自己的环境：没有 KIMI_CODE_HOME，用户目录下也没有这个模型（用户目录指到空目录）。
  const fakeHome = fs.mkdtempSync(path.join(dataDir, 'user-'));
  withEnv(t, { KIMI_CODE_HOME: undefined, USERPROFILE: fakeHome, HOME: fakeHome });
  const id = 'k-restart';
  const { writes, notices } = (() => {
    const ctx = managerWith(id, {
      info: { id, kind: 'kimi', model: alias, permissionMode: 'bypassPermissions', title: 'Kimi', kimiSid: 'sid-1' },
      kimiEnv: { ...process.env, KIMI_CODE_HOME: home },
    });
    try { ctx.sm._relaunchCliInner(id, {}); } catch (error) { ctx.notices.push('threw: ' + error.message); }
    return ctx;
  })();
  assert.ok(writes.some(w => w.includes('--model') && w.includes(alias) && w.includes('sid-1')), '应带上 --model 与原会话：' + JSON.stringify({ writes, notices }));
});

test('建会话时把千问 / Kimi 终端环境记进会话对象，原地重启先用它', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.match(src, /qwenTerminal \? \{qwenEnv:\{\.\.\.sessionEnv\}\}/);
  assert.match(src, /const oldEnv = s\.qwenEnv \|\| /);
  assert.match(src, /isKimi && !structuredKimi \? \{kimiEnv:\{\.\.\.sessionEnv\}\}/);
  assert.match(src, /const env = s\.kimiEnv \|\| /);
});
