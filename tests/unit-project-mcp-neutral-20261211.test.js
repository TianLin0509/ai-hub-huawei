'use strict';
// 工作目录 .mcp.json 写中性内容、按会话的变量改走会话环境（core/project-mcp-neutral.js，2026-12-11 助理类串号修复）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const neutral = require('../core/project-mcp-neutral');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-neutral-'));
function sessionConfig(dir, sid, toolset = 'desk', extra = {}) {
  const file = path.join(dir, `codeagent-launch-${sid}.json`);
  fs.writeFileSync(file, JSON.stringify({ mcpServers: {
    hub_sessions: { command: 'node.exe', args: ['C:/hub/core/company-assistant/mcp.js'],
      env: { ELECTRON_RUN_AS_NODE: '1', HUB_COMPANY_TOOLS_ENDPOINT: 'C:/data/tools-endpoint.json', HUB_COMPANY_ASSISTANT_SESSION_ID: sid, HUB_COMPANY_TOOLSET: toolset } },
    'read-KIA': { command: 'kia.exe', args: [], env: { KIA_TOKEN: 'user-own', PATH: 'C:/kia' } },
    ...extra } }));
  return file;
}
const setup = () => {
  const data = tmp(), cwd = path.join(data, 'company-assistant', 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  return { data, cwd, file: path.join(cwd, '.mcp.json') };
};

test('中性内容：HUB_ 变量从条目里拿掉、交给会话环境；用户自己 MCP 的变量和 ELECTRON_RUN_AS_NODE 原样留着', () => {
  const { data, cwd, file } = setup();
  const env = neutral.syncProjectMcp(cwd, sessionConfig(data, 'sid-A'), data);
  assert.deepEqual(env, { HUB_COMPANY_TOOLS_ENDPOINT: 'C:/data/tools-endpoint.json', HUB_COMPANY_ASSISTANT_SESSION_ID: 'sid-A', HUB_COMPANY_TOOLSET: 'desk' });
  const written = JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers;
  assert.deepEqual(written.hub_sessions.env, { ELECTRON_RUN_AS_NODE: '1' });
  assert.deepEqual(written['read-KIA'].env, { KIA_TOKEN: 'user-own', PATH: 'C:/kia' });
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /sid-A|HUB_/);
  assert.ok(fs.existsSync(path.join(cwd, neutral.PROJECT_MCP_MARK)));
});

test('同目录两个会话（电脑、手机）：文件内容完全一样，后一个不重写；各自拿到自己的编号和档位', () => {
  const { data, cwd, file } = setup();
  const a = neutral.syncProjectMcp(cwd, sessionConfig(data, 'sid-A', 'desk'), data);
  const body = fs.readFileSync(file, 'utf8');
  const before = fs.statSync(file).mtimeMs;
  assert.equal(neutral.writeAtomic(file, body), false, '内容不变不重写');
  const b = neutral.syncProjectMcp(cwd, sessionConfig(data, 'sid-B', 'phone'), data);
  assert.equal(fs.readFileSync(file, 'utf8'), body);
  assert.equal(fs.statSync(file).mtimeMs, before);
  assert.equal(a.HUB_COMPANY_ASSISTANT_SESSION_ID, 'sid-A');
  assert.equal(b.HUB_COMPANY_ASSISTANT_SESSION_ID, 'sid-B');
  assert.equal(b.HUB_COMPANY_TOOLSET, 'phone');
});

test('升级：旧版本留下的、写着别人编号的 .mcp.json（有 Hub 标记）启动时改写成中性内容', () => {
  const { data, cwd, file } = setup();
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { hub_sessions: { command: 'node.exe', args: [], env: { HUB_COMPANY_ASSISTANT_SESSION_ID: 'old-other' } } } }));
  fs.writeFileSync(path.join(cwd, neutral.PROJECT_MCP_MARK), 'x');
  neutral.syncProjectMcp(cwd, sessionConfig(data, 'sid-A'), data);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /old-other|sid-A|HUB_COMPANY_ASSISTANT_SESSION_ID/);
});

test('不是 Hub 写的 .mcp.json 不碰（返回空，不往会话环境放变量）；工作目录在 Hub 数据目录外不写', () => {
  const { data, cwd, file } = setup();
  fs.writeFileSync(file, '{"mcpServers":{}}');
  assert.deepEqual(neutral.syncProjectMcp(cwd, sessionConfig(data, 'sid-A'), data), {});
  assert.equal(fs.readFileSync(file, 'utf8'), '{"mcpServers":{}}');
  const outside = tmp();
  assert.deepEqual(neutral.syncProjectMcp(outside, sessionConfig(data, 'sid-A'), data), {});
  assert.equal(fs.existsSync(path.join(outside, '.mcp.json')), false);
});

test('没有 Hub 工具时只删自己写过的那份', () => {
  const { data, cwd, file } = setup();
  neutral.syncProjectMcp(cwd, sessionConfig(data, 'sid-A'), data);
  assert.deepEqual(neutral.syncProjectMcp(cwd, null, data), {});
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(path.join(cwd, neutral.PROJECT_MCP_MARK)), false);
});

test('两个条目同名变量取值不同：不合进会话环境，列进 clash；syncProjectMcp 拒绝落盘并删掉 Hub 以前写的那份', () => {
  const out = neutral.neutralize({ a: { env: { HUB_X: '1', HUB_SAME: 's' } }, b: { env: { HUB_X: '2', HUB_SAME: 's' } } });
  assert.deepEqual(out.env, { HUB_SAME: 's' });
  assert.deepEqual(out.clash, ['HUB_X']);
  const { data, cwd, file } = setup();
  neutral.syncProjectMcp(cwd, sessionConfig(data, 'sid-A'), data);
  assert.ok(fs.existsSync(file));
  const cfg = path.join(data, 'clash.json');
  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { a: { command: 'a', env: { HUB_X: '1' } }, b: { command: 'b', env: { HUB_X: '2' } } } }));
  assert.deepEqual(neutral.syncProjectMcp(cwd, cfg, data), {});
  assert.equal(fs.existsSync(file), false, 'HUB_ 变量不能写进共享的 .mcp.json，旧文件也删掉');
});

test('冷启动空目录：先写标记再写 .mcp.json（后来者不会把它当成别人的文件）', () => {
  const { data, cwd, file } = setup();
  const mark = path.join(cwd, neutral.PROJECT_MCP_MARK), order = [];
  const spy = { ...fs,
    writeFileSync: (f, ...rest) => { if (f === mark) order.push('mark'); return fs.writeFileSync(f, ...rest); },
    renameSync: (from, to) => { if (to === file) order.push('file'); return fs.renameSync(from, to); } };
  neutral.syncProjectMcp(cwd, sessionConfig(data, 'sid-A'), data, spy);
  assert.deepEqual(order, ['mark', 'file']);
  // 改名失败：本次新建的标记撤回，不留「有标记没文件」。
  const again = setup();
  const failing = { ...fs, renameSync: () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } };
  neutral.syncProjectMcp(again.cwd, sessionConfig(again.data, 'sid-A'), again.data, failing);
  assert.equal(fs.existsSync(path.join(again.cwd, neutral.PROJECT_MCP_MARK)), false);
  assert.equal(fs.existsSync(again.file), false);
});

test('会议两条工作线共用会议目录：口令文件路径不再写进文件，各自从会话环境拿', () => {
  const { data } = setup();
  const meetingDir = path.join(data, 'company-assistant', 'meetings', 'm1');
  fs.mkdirSync(meetingDir, { recursive: true });
  const cfg = (sid, endpoint) => { const f = path.join(data, `m-${sid}.json`); fs.writeFileSync(f, JSON.stringify({ mcpServers: { meeting: { command: 'node.exe', args: ['meeting-mcp.js'], env: { ELECTRON_RUN_AS_NODE: '1', HUB_MEETING_ENDPOINT: endpoint } } } })); return f; };
  const main = neutral.syncProjectMcp(meetingDir, cfg('main', path.join(meetingDir, 'meeting-tools-endpoint.json')), data);
  const body = fs.readFileSync(path.join(meetingDir, '.mcp.json'), 'utf8');
  const question = neutral.syncProjectMcp(meetingDir, cfg('q', path.join(meetingDir, 'meeting-question-tools-endpoint.json')), data);
  assert.equal(fs.readFileSync(path.join(meetingDir, '.mcp.json'), 'utf8'), body);
  assert.doesNotMatch(body, /endpoint\.json/);
  assert.match(main.HUB_MEETING_ENDPOINT, /meeting-tools-endpoint/);
  assert.match(question.HUB_MEETING_ENDPOINT, /meeting-question-tools-endpoint/);
});

test('会话环境：放进去的变量记名单；共享 serve 按名单清掉，助理专用 serve（keepHubIdentity）保留', () => {
  const env = { PATH: 'p', HUB_BRIDGE_PASS: 'keep-me' };
  neutral.applyHoisted(env, { HUB_COMPANY_ASSISTANT_SESSION_ID: 'sid-A', HUB_COMPANY_TOOLSET: 'desk' });
  assert.equal(env[neutral.KEYS_VAR], 'HUB_COMPANY_ASSISTANT_SESSION_ID,HUB_COMPANY_TOOLSET');
  const { serveEnv } = require('../core/codeagent-serve');
  const shared = serveEnv(env, { configDirEnv: '', configDir: '' });
  assert.equal(shared.HUB_COMPANY_ASSISTANT_SESSION_ID, undefined);
  assert.equal(shared.HUB_COMPANY_TOOLSET, undefined);
  assert.equal(shared[neutral.KEYS_VAR], undefined);
  assert.equal(shared.HUB_BRIDGE_PASS, 'keep-me', '不在名单里的变量不动');
  const own = serveEnv({ ...env, CLAUDE_HUB_SESSION_ID: 'sid-A' }, { configDirEnv: '', configDir: '', keepHubIdentity: true });
  assert.equal(own.HUB_COMPANY_ASSISTANT_SESSION_ID, 'sid-A');
  assert.equal(own.CLAUDE_HUB_SESSION_ID, 'sid-A');
  assert.equal(neutral.applyHoisted(null, { HUB_X: '1' }), null, '不给环境就不放（session-manager 拿到的是 Hub 自己的 process.env 时传 null）');
});

test('竞态：8 个进程同时给同一目录写，各自编号不同，最后文件完整、中性，不留临时文件', async () => {
  const { data, cwd, file } = setup();
  const mod = path.join(__dirname, '..', 'core', 'project-mcp-neutral.js');
  const runs = Array.from({ length: 8 }, (_, i) => new Promise((resolve, reject) => {
    const cfg = sessionConfig(data, 'sid-' + i, i % 2 ? 'phone' : 'desk');
    const child = spawn(process.execPath, ['-e', `const n=require(${JSON.stringify(mod)});for(let k=0;k<20;k++){const e=n.syncProjectMcp(${JSON.stringify(cwd)},${JSON.stringify(cfg)},${JSON.stringify(data)});if(e.HUB_COMPANY_ASSISTANT_SESSION_ID!=='sid-${i}')process.exit(3);}`], { windowsHide: true, stdio: 'ignore' });
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error('子进程退出码 ' + code))));
  }));
  await Promise.all(runs);
  const body = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(body, /sid-\d|HUB_COMPANY_ASSISTANT_SESSION_ID|HUB_COMPANY_TOOLSET/);
  assert.ok(JSON.parse(body).mcpServers.hub_sessions);
  assert.deepEqual(fs.readdirSync(cwd).filter(n => n.endsWith('.tmp')), []);
});

test('session-manager 接线：终端启动把中性 .mcp.json 的变量合进会话环境，不往 Hub 自己的 process.env 放', () => {
  const sm = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.ok(sm.includes("/project-mcp-neutral').applyHoisted(env === process.env ? null : env, syncCodeAgentProjectMcp("));
  assert.ok(sm.includes("/project-mcp-neutral').syncProjectMcp(cwd, hubConfigFile, hubDataDir);"));
});

test('越权仍由 Hub 拒：中性文件让手机、简报会话也看到电脑档工具名，调用时按会话档位核对', async () => {
  const { HubTools } = require('../core/company-assistant/hub-tools');
  const dir = tmp();
  const toolsets = { 'sid-brief': 'brief', 'sid-desk': 'desk' };
  const tools = new HubTools({ dir, toolsetFor: sid => toolsets[sid] || null, state: () => ({ sessionId: null }) }, {});
  await assert.rejects(tools.invoke({ name: 'list_sessions', arguments: {}, callerSessionId: 'sid-brief' }), /没有挂这个工具/);
  await assert.rejects(tools.invoke({ name: 'list_sessions', arguments: {}, callerSessionId: '' }), /只有公司助理会话/);
  await assert.rejects(tools.invoke({ name: 'list_sessions', arguments: {}, callerSessionId: 'not-assistant' }), /只有公司助理会话/);
});
