'use strict';
// ZCode 公司版接入（2026-12-12）：公司版开关、ACP 卡片一族登记、只走公司线路（钥匙只写本机反代的会话令牌）、会话目录里的配置文件
// （关插件、Hub 钩子）、环境变量清理、卡片 ⇄ 终端的编号换算、群聊成员（钩子判回合、串行、读屏就绪）、一键补装组件与报错卡片。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const profile = require('../core/zcode-acp-profile');
const families = require('../core/acp-cli-families');
const registry = require('../core/channel/registry');
const policy = require('../core/company-ai-policy');
const permissionModes = require('../core/permission-modes');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'hub-zcode-')); }
const ROUTE = { id: 'company', provider: 'hub-company', key: 'local-session-token.demo', baseURL: 'http://127.0.0.1:18999/v1',
  models: ['glm-test', 'deepseek-test'], defaultModel: 'glm-test', gateway: false, contextOf: () => 128000 };
// 假的 ZCode 安装（三个入口文件在就行）+ 假的公司线路 + 假的 Node。
function fakeRuntime(dir) {
  const nm = path.join(dir, 'rt', 'node_modules');
  for (const rel of [profile.ZCODE_ENTRY, profile.ZCODE_RUNTIME, profile.ZCODE_ACP_ENTRY]) {
    fs.mkdirSync(path.dirname(path.join(nm, rel)), { recursive: true });
    fs.writeFileSync(path.join(nm, rel), '');
  }
  fs.writeFileSync(path.join(nm, profile.ZCODE_PACKAGE, 'package.json'), JSON.stringify({ name: profile.ZCODE_PACKAGE, version: profile.ZCODE_VERSION }));
  return path.join(dir, 'rt');
}
function withFakes(routes, fn) {
  const pi = require('../core/pi-cli-profile');
  const oc = require('../core/opencode-cli-profile');
  const saved = [pi.nodeFor, oc.availableRoutes];
  pi.nodeFor = () => process.execPath;
  oc.availableRoutes = () => routes;
  let async = false;
  try {
    const out = fn();
    if (out && typeof out.then === 'function') { async = true; return out.finally(() => { [pi.nodeFor, oc.availableRoutes] = saved; }); }
    return out;
  } finally { if (!async) [pi.nodeFor, oc.availableRoutes] = saved; }
}
const SID = 'sess_0b8c2f3e-1111-4222-8333-944455556666';
const UUID = '7d1c0e9a-2222-4333-8444-a55566667777';

test('公司版开关默认开：ZCode 进公司版 AI 列表、群聊成员、ACP 卡片一族', () => {
  assert.equal(policy.ZCODE_COMPANY_ENABLED, true);
  assert.equal(profile.enabled(), true, '这个仓库是公司版');
  assert.ok(require('../community-edition.json').kinds.includes('glm'));
  assert.equal(require('../core/distribution').kindAllowed('glm'), true);
  assert.ok(policy.COMPANY_GROUP_KINDS.includes('glm'));
  assert.equal(policy.groupKindAllowed('glm'), true);
  assert.equal(policy.GROUP_UNSUPPORTED_REASON.glm, undefined);
  assert.equal(families.isAcpCliKind('glm'), true);
  assert.equal(families.isAcpCliKind('glm-resume'), true);
  assert.equal(registry.channelFamily('glm'), 'glm');
  assert.equal(registry.STRUCTURED_DEFAULTS.glm, true);
  const adapter = registry.adapterFor('glm');
  assert.equal(adapter.noop, false);
  assert.equal(adapter.unsupportedInStructured('/login'), true);
  assert.equal(adapter.unsupportedInStructured('/compact'), false);
  assert.deepEqual(['bypassPermissions', 'acceptEdits', 'default', 'plan'].map(m => permissionModes.normalize('glm', m)), ['bypassPermissions', 'acceptEdits', 'default', 'plan']);
});

test('开关关着时公司版里 ZCode 整个不出现（发行版列表去掉 glm）', () => {
  const saved = policy.ZCODE_COMPANY_ENABLED;
  const mod = require.cache[require.resolve('../core/company-ai-policy')];
  mod.exports = { ...mod.exports, ZCODE_COMPANY_ENABLED: false };
  try {
    const filter = require('../core/distribution').makeKindFilter(['codeagent', 'glm', 'qwen'], 'company');
    assert.deepEqual(filter.allowedKinds, ['codeagent', 'qwen']);
    assert.equal(filter.kindAllowed('glm'), false);
    assert.equal(profile.enabled(), false);
    assert.equal(profile.launchPlan('glm', {}, {}).legacy, true, '关着时走原来的 ZCode 老路');
    // 其他发行版不受这个开关影响。
    assert.deepEqual(require('../core/distribution').makeKindFilter(['glm'], 'public').allowedKinds, ['glm']);
  } finally { mod.exports = { ...mod.exports, ZCODE_COMPANY_ENABLED: saved }; }
});

test('模型线路只留公司线路（公司模型 / API 网关），其他 Hub 线路不给 ZCode', () => {
  const routes = [{ ...ROUTE, id: 'deepseek', provider: 'deepseek' }, ROUTE, { ...ROUTE, id: 'tokenplan', provider: 'hub-tokenplan' }];
  withFakes(routes, () => {
    assert.deepEqual(profile.availableRoutes({}).map(r => r.id), ['company']);
    assert.deepEqual(profile.zcodeModelOptions({}).map(o => o.id), ['glm-test', 'deepseek-test']);
    assert.equal(profile.defaultZcodeModel({}), 'glm-test');
  });
  withFakes([{ ...ROUTE, gateway: true }], () => assert.match(profile.zcodeModelOptions({})[0].label, /API 网关/));
  withFakes([], () => assert.throws(() => profile.resolveLaunch({ id: 'x' }, {}, tmp(), {}), /公司模型还没准备好/));
});

test('卡片启动参数：会话专属目录，配置里只有本机反代的会话令牌，关插件、挂 Hub 钩子，环境变量清理', () => {
  const dir = tmp();
  const env = { PATH: '', AI_HUB_ZCODE_PATH: fakeRuntime(dir), ZCODE_PROVIDER: 'evil', ZCODE_BASE_URL: 'https://evil', OPENAI_API_KEY: 'evil',
    ZAI_API_KEY: 'evil', BIGMODEL_API_KEY: 'evil', CLAUDE_HUB_TOKEN: 'secret', GITHUB_TOKEN: 'keep', AI_HUB_PROVIDER_HOOK_LOG: 'D:/evil.jsonl' };
  const o = withFakes([ROUTE], () => profile.buildZcodeAcpOptions('glm', { id: 'hub-1', cwd: dir, permissionMode: 'default', model: 'hub-company/deepseek-test' }, {}, path.join(dir, 'data'), env));
  assert.equal(o.kind, 'glm');
  assert.equal(o.model, 'deepseek-test', '带线路前缀的存档模型取模型名');
  assert.equal(o.profileId, 'zcode:company');
  assert.equal(o.permissionPolicy, 'ask');
  assert.equal(o.defaultMode, 'build');
  assert.equal(o.launch.command, process.execPath);
  assert.match(o.launch.args[0], /zcode-acp-server[\\/]dist[\\/]cli\.js$/);
  const e = o.launch.env;
  assert.equal(e.ZCODE_PROVIDER, profile.PROVIDER_ID);
  assert.equal(e.ZCODE_MODEL, 'deepseek-test');
  assert.equal(e.ZCODE_BASE_URL, profile.OFFLINE_BASE_URL, '官方服务地址指向本机不可达端口，不出网');
  assert.equal(e.ZCODE_ACP_REMOTE, '0');
  assert.match(e.ZCODE_BIN, /vendor[\\/]zcode\.cjs$/);
  assert.equal(e.HOME, o.home); assert.equal(e.USERPROFILE, o.home);
  for (const k of ['OPENAI_API_KEY', 'ZAI_API_KEY', 'BIGMODEL_API_KEY', 'CLAUDE_HUB_TOKEN']) assert.equal(e[k], undefined, k);
  assert.equal(e.GITHUB_TOKEN, 'keep');
  assert.notEqual(e.AI_HUB_PROVIDER_HOOK_LOG, 'D:/evil.jsonl');
  assert.deepEqual(o.launch.secrets, [ROUTE.key]);
  const zhome = path.join(o.home, '.zcode');
  const pc = JSON.parse(fs.readFileSync(path.join(zhome, 'v2', 'provider_config.json'), 'utf8'));
  const rule = pc.config.providerConfigRules.providerRules[0];
  assert.equal(rule.config.access.apiKey, ROUTE.key);
  assert.equal(rule.config.api.baseUrl, ROUTE.baseURL);
  assert.equal(pc.config.defaultModelSelection.modelId, 'deepseek-test');
  assert.ok(pc.config.modelConfigRules.providerModelRules.every(r => r.config.enabled === true));
  const bridge = JSON.parse(fs.readFileSync(path.join(zhome, 'v2', 'config.json'), 'utf8'));
  assert.equal(bridge.provider[profile.PROVIDER_ID].options.apiKey, ROUTE.key);
  const setting = JSON.parse(fs.readFileSync(path.join(zhome, 'cli', 'setting.json'), 'utf8'));
  assert.equal(setting.plugins.enabled, false, '关插件：官方 MCP 不连外网');
  assert.equal(setting.memory.autoConsolidate, false);
  assert.deepEqual(Object.keys(setting.hooks.events).sort(), ['SessionStart', 'Stop', 'UserPromptSubmit']);
  const hook = setting.hooks.events.Stop[0].hooks[0];
  assert.equal(hook.type, 'process');
  assert.equal(hook.command, process.execPath);
  assert.equal(hook.args[0], '-e', '钩子代码内联，不依赖安装目录里的脚本');
  assert.ok(!JSON.stringify(setting).includes(ROUTE.key), '界面设置里没有钥匙');
});

test('钩子内联代码把事件原样追加到 AI_HUB_PROVIDER_HOOK_LOG', () => {
  const dir = tmp();
  const log = path.join(dir, 'hooks.jsonl');
  const r = require('node:child_process').spawnSync(process.execPath, ['-e', profile.HOOK_CODE], {
    input: JSON.stringify({ hookEventName: 'Stop', sessionId: SID, responseText: '答案 4' }), env: { ...process.env, AI_HUB_PROVIDER_HOOK_LOG: log }, windowsHide: true });
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(fs.readFileSync(log, 'utf8').trim()).responseText, '答案 4');
});

test('卡片 ⇄ 终端：ACP 编号换成 sess_…，新开终端的编号从钩子记录找，切回卡片换回卡片当初的编号', () => {
  const dir = tmp(); const data = path.join(dir, 'data'); const cwd = path.join(dir, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  const env = { PATH: '', AI_HUB_ZCODE_PATH: fakeRuntime(dir) };
  withFakes([ROUTE], () => {
    // 新开终端：没有编号 → 不带 --resume；终端模式按档。
    let t = profile.terminalLaunch({ id: 'hub-2', cwd, permissionMode: 'acceptEdits' }, {}, data, env);
    assert.deepEqual(t.args.slice(1), ['--mode', 'edit']);
    assert.equal(t.fresh, true);
    assert.match(profile.terminalCommand(t), /^ & '.+' '.+zcode\.js' '--mode' 'edit'$/);
    // 只读：终端启动时进不了，拒绝启动（不再按「改动前确认」启动后提示输 /plan，审查 P0-1）。
    assert.throws(() => profile.terminalLaunch({ id: 'hub-2', cwd, permissionMode: 'plan' }, {}, data, env), e => e.code === 'ZCODE_TERMINAL_READONLY' && /只读/.test(e.message));
    // 桥的对应表：卡片编号 → sess_…
    const root = profile.sessionRoot(data, 'hub-2');
    fs.writeFileSync(path.join(root, 'home', '.zcode', 'v2', 'acp-lazy-sessions.json'), JSON.stringify({ [UUID]: { cwd, zcodeSid: SID } }));
    t = profile.terminalLaunch({ id: 'hub-2', cwd, permissionMode: 'bypassPermissions', acpSid: UUID }, {}, data, env);
    assert.deepEqual(t.args.slice(1), ['--mode', 'yolo', '--resume', SID]);
    assert.equal(profile.nativeIdFor({ id: 'hub-2', acpSid: UUID, cwd }, data), SID);
    // 切回卡片：sess_… 换回卡片当初的编号（显示历史按它存）。
    const card = profile.buildZcodeAcpOptions('glm', { id: 'hub-2', cwd, acpSid: SID }, {}, data, env);
    assert.equal(card.resumeId, UUID);
    // 一直在终端里的会话（没有 ACP 编号）：钩子记录里找最近一次 SessionStart（工作目录要对得上）。
    const other = 'sess_9a8b7c6d-1111-4222-8333-944455556666';
    fs.writeFileSync(path.join(root, 'hooks.jsonl'), [
      { hookEventName: 'SessionStart', sessionId: SID, cwd },
      { hookEventName: 'SessionStart', sessionId: other, cwd: path.join(dir, 'elsewhere') },
    ].map(e => JSON.stringify(e)).join('\n') + '\n');
    assert.equal(profile.nativeIdFor({ id: 'hub-2', cwd }, data), SID);
    t = profile.terminalLaunch({ id: 'hub-2', cwd }, {}, data, env);
    assert.equal(t.args.at(-1), SID, 'Hub 重启前没记下编号也接得上');
    assert.throws(() => profile.terminalLaunch({ id: 'hub-2', cwd, acpSid: '../evil' }, {}, data, env), /记录编号已损坏/);
  });
});

// 审查 P0-1：真实交接路径——控制器按 nativeId（sess_…）起卡片，卡片按 ACP 编号（uuid）session/load，再经适配器 ready 核对。
test('交接核对走真实适配器：回卡片时 uuid 与 sess_… 认作同一会话；卡片没聊过就切终端，接回终端新开的会话', async () => {
  const dir = tmp(); const data = path.join(dir, 'data'); const cwd = path.join(dir, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  const env = { PATH: '', AI_HUB_ZCODE_PATH: fakeRuntime(dir) };
  const savedData = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = data;
  try {
    const { AcpSession } = require('../core/acp-session');
    const adapter = registry.adapterFor('glm');
    const cardHandle = threadId => Object.assign(Object.create(AcpSession.prototype), { threadId, runtime: { connection: 'connected' }, start: async () => {} });
    await withFakes([ROUTE], async () => {
      // 卡片聊过 1 轮（桥记下 uuid → sess_…），去终端再回卡片。
      profile.writeZcodeFiles(profile.sessionRoot(data, 'hub-3'), ROUTE, 'glm-test', { node: process.execPath });
      const root = profile.sessionRoot(data, 'hub-3');
      fs.writeFileSync(path.join(root, 'home', '.zcode', 'v2', 'acp-lazy-sessions.json'), JSON.stringify({ [UUID]: { cwd, zcodeSid: SID } }));
      const info = { id: 'hub-3', cwd, acpSid: UUID, kind: 'glm' };
      const resumeId = adapter.nativeId(info);
      assert.equal(resumeId, SID);
      const card = profile.buildZcodeAcpOptions('glm', { id: 'hub-3', cwd, acpSid: resumeId }, {}, data, env);
      assert.equal(card.resumeId, UUID);
      await adapter.ready({ info, structured: cardHandle(card.resumeId) }, 'structured');
      await adapter.ready({ info: { ...info, acpSid: SID }, structured: cardHandle(UUID) }, 'structured');
      // 真不是同一个会话仍要拦下。
      const stranger = 'sess_00000000-1111-4222-8333-944455556666';
      await assert.rejects(adapter.ready({ info, structured: cardHandle(stranger) }, 'structured'), e => e.code === 'ACP_CLI_SESSION_MISMATCH');

      // 卡片没聊过（对应表里没有这个 uuid）就切终端，在终端里开了新会话：回卡片按终端的 sess_… 接，空的显示历史跟着换编号。
      const root4 = profile.sessionRoot(data, 'hub-4');
      fs.mkdirSync(root4, { recursive: true });
      const termSid = 'sess_12345678-1111-4222-8333-944455556666';
      fs.writeFileSync(path.join(root4, 'hooks.jsonl'), JSON.stringify({ hookEventName: 'SessionStart', sessionId: termSid, cwd }) + '\n');
      const info4 = { id: 'hub-4', cwd, acpSid: UUID, kind: 'glm' };
      assert.equal(adapter.nativeId(info4), termSid);
      const card4 = profile.buildZcodeAcpOptions('glm', { id: 'hub-4', cwd, acpSid: adapter.nativeId(info4) }, {}, data, env);
      assert.equal(card4.resumeId, termSid);
      assert.equal(card4.adoptResumeWhenEmpty, true);
      await adapter.ready({ info: info4, structured: cardHandle(termSid) }, 'structured');
      // 卡片没聊过、终端也没开过：仍按原 uuid。
      assert.equal(adapter.nativeId({ id: 'hub-5', cwd, acpSid: UUID }), UUID);
    });
  } finally {
    if (savedData === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = savedData;
  }
});

test('会话走哪条路：群聊成员走 ZCode 终端会话类，启动中心按运行方式走卡片或终端', () => {
  assert.deepEqual(profile.launchPlan('glm', { meetingId: 'm1' }, {}), { legacy: false, groupHubCli: true, terminal: false });
  assert.deepEqual(profile.launchPlan('glm', {}, { runtime: 'structured' }), { legacy: false, groupHubCli: false, terminal: false });
  assert.deepEqual(profile.launchPlan('glm', {}, {}), { legacy: false, groupHubCli: false, terminal: true });
  assert.deepEqual(profile.launchPlan('qwen', { meetingId: 'm1' }, {}), { legacy: false, groupHubCli: false, terminal: false });
});

test('终端就绪读屏：底栏出现才算，登录选择不算', () => {
  assert.equal(profile.terminalReady(' ◈ hub-company/glm-test ─ ◉ yolo ─ ⚡ enabled ─ session 0 tokens'), true);
  assert.equal(profile.terminalReady('Starting ZCode…'), false);
  assert.equal(profile.terminalReady(' ◈ hub-company/glm-test ─ ◉ build\nChoose Z.AI or BigModel'), false);
  const detector = require('../core/group-chat-cli-ready-detector');
  const bar = ' ◈ hub-company/glm-test ─ ◉ yolo ─ ⚡ enabled';
  assert.ok(detector.MARKERS.glm.some(m => (m instanceof RegExp ? m.test(bar) : bar.includes(m))), '群聊读屏认 ZCode 底栏');
  assert.ok(detector.BLOCKERS.glm.some(m => m.test('Choose Z.AI or BigModel')), '登录选择挡输入');
  assert.equal(require('../core/groupchat-native-member').serialTerminalMember({ kind: 'glm' }), true, '上一轮没答完不收新消息');
});

// 群聊成员：不起真进程，用假的终端验证「贴消息 → UserPromptSubmit 确认 → Stop 结算出回答」和串行保护。
test('群聊成员：钩子给出回合开始与结束，Stop 里的回答就是这一轮的结算文字', async () => {
  const { ZcodeCliSession } = require('../core/zcode-cli-session');
  const dir = tmp(); const cwd = path.join(dir, 'work'); fs.mkdirSync(cwd, { recursive: true });
  const s = new ZcodeCliSession({ id: 'hub-g', kind: 'glm', cwd, home: path.join(dir, 'home'), model: 'glm-test', launch: { command: 'x', args: [], env: {} } });
  const writes = [];
  s.pty = Object.assign(new EventEmitter(), { write: d => writes.push(d), kill() {} });
  s.ready = Promise.resolve();
  s.apply({ connection: 'connected', state: 'idle' });
  const events = [];
  s.on('lifecycle', e => events.push(e));
  const sent = s.send('第一行 2+2=?\n第二行：只答数字', { clientSubmissionId: 'sub-1' });
  await new Promise(r => setTimeout(r, 20));
  await assert.rejects(s.send('再来一条'), /仍在执行/, '上一条还没确认时不收新消息');
  const at = new Date().toISOString();
  s.observe({ hookEventName: 'UserPromptSubmit', sessionId: SID, cwd, prompt: '第一行 2+2=?\n第二行：只答数字', timestamp: at });
  const receipt = await sent;
  assert.equal(receipt.ok, true);
  assert.equal(receipt.clientSubmissionId, 'sub-1');
  assert.equal(s.threadId, SID, '新会话的编号从第一条消息的钩子里拿');
  assert.equal(s.runtime.state, 'running');
  s.observe({ hookEventName: 'Stop', sessionId: 'sess_ffffffff-1111-4222-8333-944455556666', cwd, responseText: '别的会话', timestamp: at });
  assert.equal(s.runtime.state, 'running', '别的会话的结束信号不算');
  s.observe({ hookEventName: 'Stop', sessionId: SID, cwd, responseText: '4', timestamp: new Date(Date.parse(at) + 1000).toISOString() });
  assert.equal(s.runtime.state, 'completed');
  const done = events.find(e => e.type === 'turn-complete');
  assert.equal(done.text, '4');
  assert.equal(done.signalSource, 'provider-cli', '和 ACP 类终端同一个权威来源');
  assert.deepEqual(events.map(e => e.type), ['prompt-submitted', 'turn-started', 'turn-complete']);
  assert.equal(s.finalText(), '4');
  assert.equal(s.readTranscript().filter(c => c.role === 'user').length, 1);
  assert.ok(writes.join('').includes('\x1b[200~'), '括号粘贴');
  // 重启后按原生编号接回卡片记录。
  const again = new ZcodeCliSession({ id: 'hub-g', kind: 'glm', cwd, home: path.join(dir, 'home'), model: 'glm-test', resumeId: SID, launch: { command: 'x', args: [], env: {} } });
  assert.equal(again.finalText(), '4');
  s.kill(); again.kill();
  // 审查 P2-1：重启接回只读历史，不再写回（原来每重启一次多一行编号为空的重复记录）。
  const rows = fs.readFileSync(path.join(dir, 'home', '.zcode', 'hub-cli-history.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.deepEqual(rows.map(r => r.sessionId), [SID]);
});

// 审查 P1-2 / P1-3：工作目录只差大小写也认；粘贴期间进程退出不抛空引用、不留没人接的拒绝；确认计时从回车之后算。
test('群聊成员：目录大小写不同照样认钩子；粘贴中途退出干净报未发送；15 秒确认从回车后计', async () => {
  const { ZcodeCliSession } = require('../core/zcode-cli-session');
  const dir = tmp(); const cwd = path.join(dir, 'work'); fs.mkdirSync(cwd, { recursive: true });
  const make = () => {
    const s = new ZcodeCliSession({ id: 'hub-h', kind: 'glm', cwd, home: path.join(dir, 'home'), model: 'glm-test', launch: { command: 'x', args: [], env: {} } });
    s.ready = Promise.resolve(); s.apply({ connection: 'connected', state: 'idle' });
    return s;
  };
  if (process.platform === 'win32') {
    const s = make();
    s.observe({ hookEventName: 'SessionStart', sessionId: SID, cwd: cwd.toUpperCase() });
    assert.equal(s.threadId, SID);
    s.kill();
  }
  const unhandled = [];
  const onUnhandled = e => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const s = make();
    // 写第一块就模拟进程退出（onExit → closed + fail）。
    s.pty = Object.assign(new EventEmitter(), { write: () => { s.closed = true; s.fail(new Error('ZCode 已退出')); }, kill() {} });
    await assert.rejects(s.send('你好'), e => e.notSent === true && !(e instanceof TypeError));
    assert.equal(s.pending, null);
    await new Promise(r => setTimeout(r, 30));
    assert.deepEqual(unhandled, []);
    // 正常发送：回车写出之前还没开始计确认超时。
    const t = make();
    let timerAtEnter = 'unset';
    t.pty = Object.assign(new EventEmitter(), { write: d => { if (d === '\r') timerAtEnter = t.pending?.timer; }, kill() {} });
    const sent = t.send('一');
    for (let i = 0; i < 100 && timerAtEnter === 'unset'; i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(timerAtEnter, null, '回车前不计时');
    assert.ok(t.pending?.timer, '回车后开始计时');
    t.observe({ hookEventName: 'UserPromptSubmit', sessionId: SID, cwd, prompt: '一', timestamp: new Date().toISOString() });
    assert.equal((await sent).ok, true);
    t.kill();
  } finally { process.off('unhandledRejection', onUnhandled); }
});

test('一键补装：组件 zcode 登记、打包计划含两个包并裁掉大件；报错卡片给「一键补装 ZCode」', async () => {
  assert.ok(require('../core/cli-tools/catalog').IDS.includes('zcode'));
  const { matchKnownIssue } = require('../core/known-issues');
  for (const text of ['没有找到 ZCode。' + profile.ZCODE_INSTALL_HINT, 'ZCode 需要 Node.js 22.19 或更新版本，本机没有找到。']) {
    const hit = matchKnownIssue({ area: 'session-create', details: text });
    assert.equal(hit?.id, 'harness-missing');
    assert.equal(hit.action.act, 'known:cli-install:zcode');
    assert.match(hit.action.label, /一键补装 ZCode/);
  }
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'build-cli-components.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /zcode: planZcode/);
  assert.ok(require('../scripts/zcode-runtime-patch').ZCODE_PRUNE.includes('zcode-acp-martty'));
  assert.match(src, /p\.deps \|\| \{ \[p\.pkg\]: p\.version \}/);
});

test('会话停在真实终端时，卡片区按钩子记录显示这个会话的提问与回答（别的会话不混进来）', () => {
  const dir = tmp(); const data = path.join(dir, 'data'); const cwd = path.join(dir, 'work');
  const root = profile.sessionRoot(data, 'hub-t');
  fs.mkdirSync(root, { recursive: true });
  const other = 'sess_9a8b7c6d-1111-4222-8333-944455556666';
  const t = n => new Date(Date.UTC(2026, 11, 12, 1, 0, n)).toISOString();
  fs.writeFileSync(path.join(root, 'hooks.jsonl'), [
    { hookEventName: 'SessionStart', sessionId: SID, cwd, timestamp: t(0) },
    { hookEventName: 'UserPromptSubmit', sessionId: SID, cwd, prompt: '1+1=?', timestamp: t(1) },
    { hookEventName: 'Stop', sessionId: SID, cwd, responseText: '2', timestamp: t(2) },
    { hookEventName: 'UserPromptSubmit', sessionId: other, cwd, prompt: '别的会话', timestamp: t(3) },
    { hookEventName: 'Stop', sessionId: other, cwd, responseText: '不该出现', timestamp: t(4) },
    { hookEventName: 'UserPromptSubmit', sessionId: SID, cwd, prompt: '2+3=?', timestamp: t(5) },
    { hookEventName: 'Stop', sessionId: SID, cwd, responseText: '5', timestamp: t(6) },
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  const cards = profile.readHookTranscript(data, 'hub-t', SID, cwd);
  assert.deepEqual(cards.map(c => `${c.role}:${c.text}`), ['user:1+1=?', 'assistant:2', 'user:2+3=?', 'assistant:5']);
  assert.deepEqual(profile.readHookTranscript(data, 'hub-none', SID, cwd), []);
  // 审查 P2-6：按轮数裁剪；终端里 Esc 中断的一轮（没有 Stop）在下一条提问到来时记成已中断，不一直停在「运行中」。
  assert.deepEqual(profile.readHookTranscript(data, 'hub-t', SID, cwd, { limit: 1 }).map(c => c.text), ['2+3=?', '5']);
  fs.appendFileSync(path.join(root, 'hooks.jsonl'), [
    { hookEventName: 'UserPromptSubmit', sessionId: SID, cwd, prompt: '慢慢数', timestamp: t(7) },
    { hookEventName: 'UserPromptSubmit', sessionId: SID, cwd, prompt: '4+4=?', timestamp: t(9) },
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  const last = profile.readHookTranscript(data, 'hub-t', SID, cwd, { limit: 2 });
  assert.notEqual(last.find(c => c.role === 'user' && c.text === '慢慢数')?.status, 'running');
});

// 审查 P2-5：权限四档只在公司版 ZCode 新路上给；其他发行版的 ZCode 是老路、固定完全放开，不显示选了也不生效的档。
test('ZCode 权限档跟着公司版开关走', () => {
  assert.equal(permissionModes.supportsSwitch('glm'), true, '公司版开关开着');
  const key = require.resolve('../core/permission-modes');
  const pol = require.cache[require.resolve('../core/company-ai-policy')];
  const savedPol = pol.exports; const savedModes = require.cache[key];
  pol.exports = { ...savedPol, ZCODE_COMPANY_ENABLED: false };
  delete require.cache[key];
  try {
    const off = require('../core/permission-modes');
    assert.equal(off.supportsSwitch('glm'), false, '开关关着（走老路）不给选档');
    assert.equal(off.supportsSwitch('qwen'), true);
  } finally { pol.exports = savedPol; require.cache[key] = savedModes; }
});

// 审查 P1-1：一键补装按 ZCode 包 engines 的完整版本（22.19.0）判本机 Node，不够就把内源的 Node 组件排在前面一起装。
test('一键补装的 Node 门槛：ZCode 和 pi 按 22.19.0，内源 Node 组件版本够用', () => {
  const { requiredNode } = require('../core/cli-tools/installer');
  const local = require('../core/local-node');
  assert.equal(requiredNode({ id: 'zcode', install: { minNode: 22 } }), profile.ZCODE_MIN_NODE);
  assert.equal(requiredNode({ id: 'pi', install: { minNode: 22 } }), '22.19.0');
  assert.equal(requiredNode({ id: 'qwen', install: { minNode: 22 } }), 22);
  assert.equal(local.versionAtLeast('22.14.0', requiredNode({ id: 'zcode', install: { minNode: 22 } })), false, '22.14 要顺带装 Node');
  const snap = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'core', 'cli-tools', 'catalog-snapshot.json'), 'utf8'));
  const node = (snap.components || []).find(c => c.id === 'node');
  assert.ok(node && local.versionAtLeast(node.version, profile.ZCODE_MIN_NODE), '内源 Node 组件 ≥ 22.19');
});

// 审查 P1-4：终端原地重启按会话当初的环境重拉，会话目录对得上就不拦（原来读不到终端环境、退回 Hub 自己的环境，必报「会话目录变了」）。
test('ZCode 终端原地重启：按建会话时记下的环境重拉，会话目录一致', () => {
  const dir = tmp(); const data = path.join(dir, 'data'); const cwd = path.join(dir, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  const env = { PATH: '', AI_HUB_ZCODE_PATH: fakeRuntime(dir) };
  withFakes([ROUTE], () => {
    const first = profile.terminalLaunch({ id: 'hub-r', cwd }, {}, data, env);
    const sessionEnv = { ...env, ...first.env };
    const again = profile.terminalLaunch({ id: 'hub-r', cwd }, {}, data, sessionEnv);
    for (const k of ['HOME', 'ZCODE_HOME']) assert.equal(again.env[k], sessionEnv[k]);
  });
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /zcodeTerminal \? \{zcodeEnv:\{\.\.\.sessionEnv\}\}/, '建会话时记下终端环境');
  assert.match(src, /const oldEnv = s\.zcodeEnv \|\|/, '原地重启先用记下的环境');
});

// 复审新 P1：上游桥拉看门狗用了独立进程却没藏窗口（Windows 上卡片一启动就弹常驻黑框）。打包和绿区预装都打同一份补丁，对不上就失败。
test('ZCode 运行环境补丁：看门狗等独立进程补上 windowsHide；特征串对不上就报错，不悄悄跳过', () => {
  const patch = require('../scripts/zcode-runtime-patch');
  const watchdog = patch.PATCHES.find(p => p.file.endsWith('backend/jsonrpc-child.js'));
  assert.ok(watchdog, '卡片必经的看门狗在补丁清单里');
  const sample = [
    '        this.watchdog = spawn(process.execPath, ["-e", script], {',
    '            stdio: "ignore",',
    '            detached: true, // own process group, not part of the backend group',
    '            env,',
    '        });',
  ].join('\n');
  const out = patch.patchSource(sample, watchdog);
  assert.match(out, /detached: true, windowsHide: true,/);
  assert.equal(patch.patchSource(out, watchdog), out, '打过的再打一遍不变');
  assert.match(patch.patchSource(sample.replace(/\n/g, '\r\n'), watchdog), /windowsHide: true/, 'CRLF 文件也认');
  assert.throws(() => patch.patchSource('spawn(process.execPath, ["-e", script], { stdio: "ignore", detached: false });', watchdog), /补丁对不上/);
  assert.throws(() => patch.patchSource(sample + '\n' + sample, watchdog), /不唯一/);
  // 整目录：缺文件也报错。
  const dir = tmp();
  assert.throws(() => patch.patchZcodeRuntime(dir), /缺少/);
  for (const p of patch.PATCHES) assert.match(p.replace, /windowsHide: true/);
  // 打包脚本接上了这份补丁（删大件之后、试跑之前）。
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'build-cli-components.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /require\('\.\/zcode-runtime-patch'\)/);
  assert.ok(src.indexOf('p.patch(root)') > src.indexOf('for (const name of p.prune') && src.indexOf('p.patch(root)') < src.indexOf("p.probeVersion = await run(process.execPath"));
});

// 审查 P0-1（2026-12-15）：ZCode 终端启动参数进不了「只读」。以前按 build（改动前确认）启动再提示输 /plan，实际权限比所选宽。
// 现在：终端方式（启动中心终端、群聊成员）选只读不启动 build；启动中心与成员详细配置里终端方式下只读灰掉；终端会话中途切只读不按新档重启。
test('P0-1 只读请求不会启动 build：启动中心终端、群聊成员都拒绝，卡片照常是真只读', () => {
  const dir = tmp(); const data = path.join(dir, 'data'); const cwd = path.join(dir, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  const env = { PATH: '', AI_HUB_ZCODE_PATH: fakeRuntime(dir) };
  withFakes([ROUTE], () => {
    let launched = null;
    try { launched = profile.terminalLaunch({ id: 'hub-ro', cwd, permissionMode: 'plan' }, {}, data, env); } catch (e) { assert.equal(e.code, 'ZCODE_TERMINAL_READONLY'); }
    assert.equal(launched, null, '只读请求不得拿到终端启动参数：' + JSON.stringify(launched && launched.args));
    let member = null;
    try { member = profile.buildZcodeCliOptions('glm', { id: 'hub-ro-m', cwd, meetingId: 'm1', permissionMode: 'plan' }, {}, data, env); } catch (e) { assert.equal(e.code, 'ZCODE_TERMINAL_READONLY'); }
    assert.equal(member, null, '群聊成员只读不得按 ' + (member && member.terminalMode) + ' 启动');
    // 其余三档照旧；autonomous 按完全放行。
    assert.equal(profile.buildZcodeCliOptions('glm', { id: 'hub-ro-m2', cwd, meetingId: 'm1', permissionMode: 'default' }, {}, data, env).terminalMode, 'build');
    assert.deepEqual(profile.terminalLaunch({ id: 'hub-ro2', cwd, permissionMode: 'plan', autonomous: true }, {}, data, env).args.slice(1, 3), ['--mode', 'yolo']);
    // 卡片：zcode 的 plan 模式 + Hub 只放行读类工具。
    const card = profile.buildZcodeAcpOptions('glm', { id: 'hub-ro3', cwd, permissionMode: 'plan' }, {}, data, env);
    assert.equal(card.defaultMode, 'plan'); assert.equal(card.permissionPolicy, 'plan');
    assert.ok(card.planRejectKinds.includes('edit') && card.planRejectKinds.includes('execute'));
  });
});

test('P0-1 界面：终端方式下「只读」灰掉并写明原因；卡片方式照常可选；其他工具不受影响', () => {
  const term = permissionModes.optionsFor('glm', { userDefault: 'default', terminal: true }).find(o => o.id === 'plan');
  assert.equal(term.supported, false);
  assert.match(term.desc, /终端方式.*只读/);
  assert.equal(permissionModes.optionsFor('glm', { userDefault: 'default' }).find(o => o.id === 'plan').supported, true, '卡片方式可选只读');
  for (const kind of ['qwen', 'kimi', 'opencode', 'pi', 'claude']) {
    assert.deepEqual(permissionModes.optionsFor(kind, { terminal: true }), permissionModes.optionsFor(kind), kind + ' 不受终端限制影响');
  }
  // 中途换档：终端会话切只读不按新档重启（重启会被拒、会话停下）；卡片会话当场切。
  const sw = require('../core/session-permission-switch');
  const terminal = { kind: 'glm', acpProfileId: 'zcode:company', permissionMode: 'default' };
  assert.equal(sw.routeFor(terminal, { mode: 'plan' }).route, 'unsupported');
  assert.equal(sw.routeFor(terminal, { mode: 'acceptEdits' }).route, 'restart');
  assert.equal(sw.checkRequest(terminal, 'plan').ok, false);
  assert.equal(sw.menuFor(terminal).options.find(o => o.id === 'plan').supported, false);
  const card = { kind: 'glm', acpProfileId: 'zcode:company', runtimeBackend: 'acp', permissionMode: 'default' };
  assert.equal(sw.routeFor(card, { mode: 'plan' }).route, 'live-acp');
  assert.equal(sw.menuFor(card).options.find(o => o.id === 'plan').supported, true);
  // 启动中心与成员详细配置接上了终端限制（源码核对；真实界面见交付说明）。
  const wc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'workspace-controller.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(wc, /optionsFor\(selectedKind, \{ userDefault, terminal: zcodeTerminalRun\(\) \}\)/);
  assert.match(wc, /terminal: ZCODE_ON && kind === 'glm' \}/);
});

// 卡片 ⇄ 终端交接：真实控制器 + 真实 ZCode 适配器 + 真实宿主 ctx + 真实 wiring.precheckChannelLaunch，只把「停进程」换成记账。
// 交接前检查不过（只读去终端 / 本机反代停了）时不停原卡片、留在卡片并说原因（审查 P0-1 / P1-1）。
async function handoffWorld({ permissionMode = 'default', proxy = 'running' } = {}) {
  const { ChannelController } = require('../core/channel/handoff-controller');
  const { ChannelLease } = require('../core/channel/channel-lease');
  const { FallbackPolicy } = require('../core/channel/fallback-policy');
  const { AcpSession } = require('../core/acp-session');
  const wiring = require('../core/session-channel-wiring');
  const hostMod = require('../core/session-channel-host');
  const hr = require('../core/hub-route-proxy');
  const dir = tmp();
  const calls = { stops: 0, proxy: [] };
  const card = Object.assign(Object.create(AcpSession.prototype), { active: null, kill() {} });
  const info = { id: 'hub-h', kind: 'glm', cwd: dir, acpSid: UUID, acpProfileId: 'zcode:company', runtimeBackend: 'acp', permissionMode, channelPrimary: 'structured' };
  const manager = Object.assign({ sessions: new Map([['hub-h', { info, pty: card }]]) }, wiring.methods);
  manager.stopSessionForChannel = async () => { calls.stops++; return true; };
  manager.switchSessionChannel = async () => { throw new Error('不该走到启动目标'); };
  const service = { status: () => ({ state: proxy }),
    ensureRunning: async () => { calls.proxy.push('running'); return { state: proxy, message: proxy === 'running' ? '' : '本机模型通道没有启动（测试）' }; },
    ensureReady: async () => { calls.proxy.push('ready'); return { state: proxy, message: proxy === 'running' ? '' : '本机模型通道没有启动（测试）' }; } };
  // 与 main.js 同一接法：setChannelPrecheck → hub-route-proxy.precheckHandoff(prepareRoute = hub-route-proxy.prepareRouteLaunch)。
  // （旧代码没有这个注册口：跳过注册，交接照旧直接停卡片——下面的断言据此在旧代码上失败。）
  manager.setChannelPrecheck?.((meta, channel) => hr.precheckHandoff(meta, channel,
    (kind, opts) => hr.prepareRouteLaunch(kind, opts, { companyCli: true, dshBackend: 'proxy', dshUpstream: '' }, service, { dataDir: dir })));
  const realHost = hostMod.createChannelHost(manager);
  const host = { context: id => realHost.context(id), async deliver() { return { ok: true }; }, setChannel() {}, isTurnActive: () => false, wasTurnActive: () => false,
    async interrupt() {}, holderOf: () => null, isChannelDead: () => false };
  const c = new ChannelController({ lease: new ChannelLease(), dataDir: path.join(dir, 'ch'), host, registry: { adapterFor: () => registry.adapterFor('glm') }, policy: new FallbackPolicy() });
  c.register('hub-h', { kind: 'glm', channel: 'structured', key: 'glm:hub-h' });
  return { c, calls };
}

test('P0-1 / P1-1 交接：只读卡片去终端、或公司线路本机反代停了，都不停原卡片，留在卡片并说原因', async () => {
  // 只读去终端：不停卡片，原因写明终端进不了只读。
  let w = await handoffWorld({ permissionMode: 'plan' });
  let r = await w.c.takeover('hub-h', 'pty', { immediate: true });
  assert.equal(r.ok, false);
  assert.equal(w.calls.stops, 0, '原卡片没被停');
  assert.equal(r.channel, 'structured');
  assert.match(w.c.getState('hub-h').reason, /只读/);
  // 反代停了：两个方向都先查，不停卡片。
  w = await handoffWorld({ proxy: 'stopped' });
  r = await w.c.takeover('hub-h', 'pty', { immediate: true });
  assert.equal(r.ok, false);
  assert.equal(w.calls.stops, 0, '反代没就绪时原卡片没被停');
  assert.deepEqual(w.calls.proxy, ['ready'], '交接前按公司线路准备反代');
  assert.match(w.c.getState('hub-h').reason, /本机模型通道没有启动/);
  // 都正常：检查通过，照常停卡片去终端（这里的启动目标是假的，只看停没停）。
  w = await handoffWorld({});
  await w.c.takeover('hub-h', 'pty', { immediate: true });
  assert.ok(w.calls.stops >= 1, '检查通过后照常停原卡片');
  assert.deepEqual(w.calls.proxy, ['ready']);
});

test('P1-1 接线：main 注册交接前检查、群聊建成员带上反代准备；开关关着时 glm 照旧不经反代', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /sessionManager\.setChannelPrecheck\(\(meta, channel\) => require\('\.\/core\/hub-route-proxy'\)\.precheckHandoff\(meta, channel, prepareHubRoute\)\)/);
  assert.match(src, /prepareLaunchRoute: prepareHubRoute,/);
  assert.match(src, /function prepareHubRoute\(kind, opts\) \{\n  return require\('\.\/core\/hub-route-proxy'\)\.prepareRouteLaunch\(kind, opts \|\| \{\}, getHubConfig\(\), companyProxyService,/);
  const hr = require('../core/hub-route-proxy');
  const calls = [];
  const service = { ensureRunning: async () => { calls.push('running'); return { state: 'running' }; }, ensureReady: async () => { calls.push('ready'); return { state: 'running' }; } };
  const COMPANY = { companyCli: true, dshBackend: 'proxy', dshUpstream: '' };
  // 非 Hub 线路工具不经这里拉反代（Hub 线路工具在三处入口的准备见 unit-hubroute-prep-entrypoints）。
  for (const kind of ['claude', 'codeagent', 'codex']) await hr.prepareRouteLaunch(kind, {}, COMPANY, service, { dataDir: tmp() });
  assert.deepEqual(calls, []);
  await profile.precheckHandoff({ kind: 'qwen', permissionMode: 'plan' }, 'pty', { prepareRoute: async () => calls.push('x') });
  assert.deepEqual(calls, [], 'ZCode 自己的检查不替别家做事（别家经 hub-route-proxy.precheckHandoff）');
  const pol = require.cache[require.resolve('../core/company-ai-policy')];
  const saved = pol.exports;
  pol.exports = { ...saved, ZCODE_COMPANY_ENABLED: false };
  try {
    await hr.prepareRouteLaunch('glm', {}, COMPANY, service, { dataDir: tmp() });
    await hr.precheckHandoff({ kind: 'glm', permissionMode: 'plan' }, 'pty', (kind, opts) => hr.prepareRouteLaunch(kind, opts, COMPANY, service, { dataDir: tmp() }));
    await profile.precheckHandoff({ kind: 'glm', permissionMode: 'plan' }, 'pty', { prepareRoute: async () => calls.push('x') });
    assert.deepEqual(calls, [], '开关关着：glm 是 Token Plan 老路，不拉反代、不拦只读');
  } finally { pol.exports = saved; }
});

test('P2-1 启动中心：开关关着时 glm 不进安装重查与首次预查；开着时首次预查按后台查', () => {
  const key = require.resolve('../renderer/launch-f1');
  const pol = require.cache[require.resolve('../core/company-ai-policy')];
  const saved = pol.exports; const savedF1 = require.cache[key];
  try {
    delete require.cache[key];
    assert.ok(require('../renderer/launch-f1').PROBE_KINDS.includes('glm'));
    pol.exports = { ...saved, ZCODE_COMPANY_ENABLED: false };
    delete require.cache[key];
    assert.deepEqual([...require('../renderer/launch-f1').PROBE_KINDS], ['kimi', 'qwen', 'pi', 'opencode', 'hermes'], '与 v5.6.338 主线一致');
  } finally { pol.exports = saved; if (savedF1) require.cache[key] = savedF1; else delete require.cache[key]; }
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'launch-f1.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /loadModelCatalog\?\.\(kind, \.\.\.\(kind === 'glm' \? \[\{ background: true \}\] : \[\]\)\)/);
});
