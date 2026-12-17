'use strict';
// #2668 追问：Hub 在后台（标准输入关闭）调官方市场组件 agentcenter。它中途要在命令行里问一句时
// （实测 1.3.6：连接器已装过再装，即使带 --force 也会问「是否进行差异性更新」），
// 新版 Node 报 ERR_USE_AFTER_CLOSE: readline was closed，旧版直接退出只留提问行。
// 两种都要给白话原因 + 可复制的手动安装命令，不能把英文报错或提问行原样贴给用户。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AgcInstaller } = require('../core/skill-plaza/agentcenter-cloud');

const ASK = '\x1b[32m?\x1b[39m \x1b[1m⚠️您已安装当前mcp,是否进行差异性更新(保留本地设置的headers/env配置)：\x1b[22m\x1b[0m \x1b[0m\x1b[2m(Use \narrow keys)\x1b[22m\n\x1b[36m> 是\x1b[39m \n  否 \x1b[5D\x1b[5C';
const NODE24 = "node:internal/readline/interface:1554\n            throw new ERR_USE_AFTER_CLOSE('readline');\n            ^\n\nError [ERR_USE_AFTER_CLOSE]: readline was closed\n    at Interface.question (node:internal/readline/interface:1554:13)\n    at file:///C:/Users/example-user/AppData/Roaming/npm/node_modules/@aimarket/agentcenter/src/lib/mcp/add.js:67:1 {\n  code: 'ERR_USE_AFTER_CLOSE'\n}\n\nNode.js v24.18.1\n";

async function install(kind, id, run) {
  const a = new AgcInstaller({ env: {}, findAgc: () => 'C:/x/agentcenter.cmd', findNpm: () => '', nodeDir: () => '', refreshNodeDirs: async () => {}, run });
  return a.install({ kind, id, targets: [{ id: 'claude', present: true }] });
}

test('readline was closed：给白话原因和同一组参数的手动安装命令', async () => {
  const r = await install('mcp', 'demo-mcp', async () => ({ code: 1, out: ASK, err: NODE24 }));
  assert.equal(r.ok, false);
  const reason = r.skipped[0].reason;
  assert.match(reason, /命令行.*确认/);
  assert.ok(reason.includes('agentcenter mcp add demo-mcp --client claudecode -g --force'), reason);
  assert.match(reason, /您已安装当前mcp,是否进行差异性更新/, '带上它在问什么');
  assert.doesNotMatch(reason, /readline was closed|ERR_USE_AFTER_CLOSE|Use arrow|\x1b|example-user/);
});

test('旧版 Node 只退出、只留提问行（绿区 1.3.6 实测输出）：同样识别', async () => {
  const r = await install('mcp', 'demo-mcp', async () => ({ code: 1, out: ASK, err: '' }));
  const reason = r.skipped[0].reason;
  assert.match(reason, /命令行.*确认/);
  assert.ok(reason.includes('agentcenter mcp add demo-mcp --client claudecode -g --force'), reason);
  assert.doesNotMatch(reason, /Use arrow|> 是/);
});

test('命令行工具类同样给 cli add 命令', async () => {
  const r = await install('cli', 'demo-cli', async () => ({ code: 1, out: '? 是否继续安装 (Y/n)', err: NODE24 }));
  assert.ok(r.skipped[0].reason.includes('agentcenter cli add demo-cli'), r.skipped[0].reason);
  assert.match(r.skipped[0].reason, /是否继续安装/);
});

test('反例：普通失败、要登录的提示保持原样', async () => {
  const nf = await install('skill', 'x', async () => ({ code: 1, out: '正在安装.....\n安装失败，未找到该资源，请检查ID是否正确\n', err: '' }));
  assert.equal(nf.skipped[0].reason, '正在安装.....；安装失败，未找到该资源，请检查ID是否正确');
  const login = await install('skill', 'x', async () => ({ code: 1, out: '', err: '401 Unauthorized' }));
  assert.match(login.skipped[0].reason, /agentcenter auth login/);
});

// 审查 P1：组件装在 Hub 用户目录（不在 PATH）时，手动命令要用这次实际调用的完整路径，否则用户照做会「不是内部或外部命令」。
test('组件装在 Hub 用户目录：手动命令给带引号的完整路径', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agc-2668-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, '本机 Hub');
  const prefix = path.join(dataDir, 'tools', 'agentcenter');
  const bin = process.platform === 'win32' ? prefix : path.join(prefix, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const exe = path.join(bin, process.platform === 'win32' ? 'agentcenter.cmd' : 'agentcenter');
  fs.writeFileSync(exe, ''); if (process.platform !== 'win32') fs.chmodSync(exe, 0o755);
  fs.writeFileSync(path.join(prefix, '.hub-ready'), 'ready');
  const a = new AgcInstaller({ dataDir, env: {}, findAgc: () => '', findNpm: () => '', nodeDir: () => '', refreshNodeDirs: async () => {},
    run: async () => ({ code: 1, out: ASK, err: '' }) });
  const r = await a.install({ kind: 'mcp', id: 'demo-mcp', targets: [{ id: 'claude', present: true }] });
  const reason = r.skipped[0].reason;
  assert.ok(reason.includes(`"${a.find()}" mcp add demo-mcp --client claudecode -g --force`), reason);
});

// 审查 P2：行首普通信息带问号、同时明确 401，仍按要登录提示。
test('反例：行首问号 + 401 → 要登录提示，不说成要确认', async () => {
  const r = await install('skill', 'x', async () => ({ code: 1, out: '? 加载组件信息', err: '401 Unauthorized' }));
  assert.match(r.skipped[0].reason, /agentcenter auth login/);
});
