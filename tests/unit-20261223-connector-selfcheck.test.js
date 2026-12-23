'use strict';
// #3076 / #3057（12-23）：官方市场连接器装完后的自检。以前 agentcenter 返回 0 后只认「精确键名 + url/command」，
// 哪儿都没写、写成别名、或写进了 CodeAgent 不读的默认位置，一律报「未找到连接器启动配置」，用户看不出是哪种情况。
// 现在装前记下各位置 mcpServers 的键和指纹，装后只认这次新增或变化的、或原本就有的同名条目；
// 自定义配置目录时，只写进默认位置不算装好；返回 0 但哪儿都没变，提示用户用 /mcp 查看；日志只记结构。
// 写到哪：按 agentcenter 1.3.8 自己代码里的位置表（12-24 绿区只读核对）——cac=~/.cac.json 的 mcpServers[编号]，codeAgent=~/.config/opencode/mcp_settings.json 的 mcp[编号]。
// 没登录官方市场，所以没有真装过；别名、自定义目录几条是防守用例。
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const test = require('node:test');
const { AgcInstaller } = require('../core/skill-plaza/agentcenter-cloud');
const { resolveSkillTargets } = require('../core/community-plaza/installer');

const ID = 'Codehub-Mcp-Server';
const HTTP = { type: 'http', url: 'https://mcp.example.invalid/secret-path' };
const put = (f, obj) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(obj)); };

async function install(t, { kind = 'mcp', target = 'codeagent', customDir = '', pre = {}, write }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conn-check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const ca = customDir ? path.join(root, customDir) : path.join(home, '.cac');
  fs.mkdirSync(ca, { recursive: true });
  if (target === 'claude') fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  for (const [rel, body] of Object.entries(pre)) put(rel.startsWith('CA/') ? path.join(ca, rel.slice(3)) : path.join(home, rel), body);
  const targets = resolveSkillTargets({ homeDir: home, codeagentDir: ca, dataDir: path.join(root, 'data') }).filter(x => x.id === target);
  const logs = [];
  const run = async (cmd, args) => { write({ home, ca, args }); return { code: 0, out: '✅ 安装成功', err: '' }; };
  const inst = new AgcInstaller({ env: {}, homeDir: home, findAgc: () => 'agentcenter', findNpm: () => '', nodeDir: () => '', refreshNodeDirs: async () => {}, run, log: m => logs.push(String(m)) });
  const r = await inst.install({ kind, id: ID, targets });
  return { r, logs, home, reason: r.skipped?.[0]?.reason || '' };
}

test('基线：这次新写进 ~/.cac.json 的同名条目（带 url）算装好；原本就有、重装没变的也算', async t => {
  const a = await install(t, { write: ({ home }) => put(path.join(home, '.cac.json'), { mcpServers: { [ID]: HTTP } }) });
  assert.equal(a.r.ok, true, a.reason);
  const b = await install(t, { pre: { '.cac.json': { mcpServers: { [ID]: HTTP } } }, write: () => {} });
  assert.equal(b.r.ok, true, '重装没改文件、原条目可用：照旧算装好');
});

test('返回 0 但哪儿都没写：不报成功，提示用 /mcp 查看（旧代码报「未找到连接器启动配置」）', async t => {
  const { r, reason } = await install(t, { pre: { '.cac.json': { numStartups: 3 } }, write: () => {} });
  assert.equal(r.ok, false);
  assert.match(reason, /安装命令已完成，但没能确认写入，请在 CodeAgent 里输入 \/mcp 查看/);
});

test('写成了别名或大小写不同的键：不当成刚装的同名连接器，提示用 /mcp 查看', async t => {
  for (const key of [ID.toLowerCase(), 'codehub']) {
    const { r, reason } = await install(t, { write: ({ home }) => put(path.join(home, '.cac.json'), { mcpServers: { [key]: HTTP } }) });
    assert.equal(r.ok, false);
    assert.match(reason, /没能确认写入/, key);
  }
});

test('自定义 CodeAgent 目录、agentcenter 只写进默认位置：不报成功，写明它用的是另一个目录（旧代码报「未找到…」）', async t => {
  const { r, reason } = await install(t, { customDir: 'cac-x', pre: { 'CA/.cac.json': { numStartups: 3 } }, write: ({ home }) => put(path.join(home, '.cac.json'), { mcpServers: { [ID]: HTTP } }) });
  assert.equal(r.ok, false);
  assert.match(reason, /已写入默认位置，但你的 CodeAgent 用的是另一个配置目录/);
  // 写进自定义目录自己那份就算装好
  const ok = await install(t, { customDir: 'cac-y', write: ({ ca }) => put(path.join(ca, '.cac.json'), { mcpServers: { [ID]: HTTP } }) });
  assert.equal(ok.r.ok, true, ok.reason);
});

test('字段名不是 url/command（如 serverUrl）：仍不算装好；日志只记结构，不含地址、键值和路径', async t => {
  const { r, reason, logs, home } = await install(t, { write: ({ home }) => put(path.join(home, '.cac.json'), { mcpServers: { [ID]: { type: 'streamable-http', serverUrl: 'https://mcp.example.invalid/secret-path' } } }) });
  assert.equal(r.ok, false);
  assert.match(reason, /未找到连接器启动配置/);
  const line = logs.find(l => l.startsWith('连接器自检没通过 '));
  assert.ok(line, '失败时记一行结构日志');
  const log = JSON.parse(line.slice('连接器自检没通过 '.length));
  assert.deepEqual(log.fields.sort(), ['serverUrl', 'type']);
  assert.equal(log.changed, 1);
  assert.equal(log.customDir, false);
  assert.ok(!line.includes('secret-path') && !line.includes(ID) && !line.includes(home), '不记地址、键名、路径');
});

test('已禁用的提示保留', async t => {
  const { reason } = await install(t, { write: ({ home }) => put(path.join(home, '.cac.json'), { mcpServers: { [ID]: { ...HTTP, disabled: true } } }) });
  assert.match(reason, /连接器已禁用/);
});

test('Claude 侧走同一函数：~/.claude.json 新增同名条目算装好；没写提示用 /mcp 查看', async t => {
  const ok = await install(t, { target: 'claude', write: ({ home }) => put(path.join(home, '.claude.json'), { mcpServers: { [ID]: { type: 'stdio', command: 'node', args: ['x'] } } }) });
  assert.equal(ok.r.ok, true, ok.reason);
  const none = await install(t, { target: 'claude', pre: { '.claude.json': {} }, write: () => {} });
  assert.match(none.reason, /没能确认写入，请在 Claude Code 里输入 \/mcp 查看/);
});

test('工具真正读的那份太大或读坏了：照实说读不了，不被另一个可读的默认位置盖住（快审 P1）', async t => {
  const HUGE = require('../core/capability-catalog').STATE_MAX_MB * 1024 * 1024 + 1;
  const huge = f => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '{'); fs.truncateSync(f, HUGE); };
  const old = { mcpServers: { other: HTTP } };
  // 自定义目录，生效那份坏了 / 太大，用户目录里有一份旧的可读配置
  const bad = await install(t, { customDir: 'cac-bad', pre: { '.cac.json': old }, write: ({ ca }) => fs.writeFileSync(path.join(ca, '.cac.json'), '{oops') });
  assert.match(bad.reason, /读不到连接器配置/);
  const big = await install(t, { customDir: 'cac-big', pre: { '.cac.json': old }, write: ({ ca }) => huge(path.join(ca, '.cac.json')) });
  assert.match(big.reason, /无法安全核对连接器配置/);
  // 默认目录，~/.cac/.cac.json 可读但没有这一条，~/.cac.json 太大
  const std = await install(t, { pre: { 'CA/.cac.json': old }, write: ({ home }) => huge(path.join(home, '.cac.json')) });
  assert.match(std.reason, /无法安全核对连接器配置/);
});

test('条目不是对象时日志不记下标；配置目录就是用户目录时不重复查', async t => {
  const { logs } = await install(t, { write: ({ home }) => put(path.join(home, '.cac.json'), { mcpServers: { [ID]: 'abcdef' } }) });
  assert.deepEqual(JSON.parse(logs.find(l => l.startsWith('连接器自检没通过 ')).slice('连接器自检没通过 '.length)).fields, []);
  const { mcpLocations } = require('../core/skill-plaza/target-check');
  assert.equal(mcpLocations('/h', { id: 'codeagent', dir: '/h/skills' }).length, 1);
});

test('按官方组件真实的位置表装：连接器和技能都进 CodeAgent 3 会读的地方（旧代码传 codeAgent，写进老版目录，报没装好）', async t => {
  const byClient = ({ home, args }) => {
    const [kind, , id] = args, client = args[args.indexOf('--client') + 1];
    if (kind === 'skill') { const d = path.join(home, client === 'cac' ? '.cac/skills' : '.config/opencode/skills', id); fs.mkdirSync(d, { recursive: true }); return fs.writeFileSync(path.join(d, 'SKILL.md'), '---\nname: x\ndescription: y\n---\n正文'); }
    if (client === 'cac') put(path.join(home, '.cac.json'), { mcpServers: { [id]: HTTP } });
    else put(path.join(home, '.config/opencode/mcp_settings.json'), { mcp: { [id]: HTTP } });
  };
  const mcp = await install(t, { write: byClient });
  assert.equal(mcp.r.ok, true, mcp.reason);
  const skill = await install(t, { kind: 'skill', write: byClient });
  assert.equal(skill.r.ok, true, skill.reason);
});
