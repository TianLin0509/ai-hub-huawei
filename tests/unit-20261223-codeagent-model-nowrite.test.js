'use strict';
// 2026-12-23：后台 CodeAgent 单次运行指定模型时不改账号 settings.json 的默认模型。
// 真机实测：带 --model X 启动，CLI 会把账号 settings.json 的 model 改成 X；模型写进 --settings 文件、不带 --model 则不改，且仍用 X 作答。
// 这里先测公共小工具 core/company-proxy/codeagent-model-pin.cjs，再对每个后台入口做回归：
// 假 CLI 照真机行为——见到 --model 就改写账号文件；有效模型 = --model 值，否则 --settings 文件里的 model。
// 旧代码（带 --model）会让账号文件被改写，断言 (a) 在旧代码上失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
// 用到时再加载：旧代码没有这个文件，各入口的回归仍要逐条跑出失败（而不是整文件加载失败）。
const pin = new Proxy({}, { get: (_, key) => require('../core/company-proxy/codeagent-model-pin.cjs')[key] });

const USER_SETTINGS = { model: 'User-Own-Model', provider: 'w3' };
const INTENDED = 'Intended-Model';

const tmp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-model-nowrite-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

// 临时账号目录：settings.json = 用户自己的默认模型。
function makeAccount(t) {
  const root = tmp(t);
  const dir = path.join(root, 'cac');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'settings.json');
  const raw = JSON.stringify(USER_SETTINGS, null, 2);
  fs.writeFileSync(file, raw, 'utf8');
  return { root, dir, file, raw };
}

// 模拟真实 CLI：--model X → 改写账号 settings.json 的 model；返回本次有效模型和看到的 --settings 内容。
function emulateCli(args, env, fallbackDir) {
  const accountDir = (env && env.CODEAGENT3_CONFIG_DIR) || fallbackDir;
  const accountFile = path.join(accountDir, 'settings.json');
  const at = args.indexOf('--model');
  let settings = null;
  const s = args.lastIndexOf('--settings');
  if (s >= 0) { try { settings = readJson(args[s + 1]); } catch { settings = null; } }
  let effective = '';
  if (at >= 0) {
    effective = args[at + 1];
    let cur = {};
    try { cur = readJson(accountFile); } catch { cur = {}; }
    fs.writeFileSync(accountFile, JSON.stringify({ ...cur, model: effective }, null, 2), 'utf8');
  } else if (settings && settings.model) effective = settings.model;
  else { try { effective = readJson(accountFile).model || ''; } catch { effective = ''; } }
  return { args: [...args], effective, settings, accountDir };
}

// 把经 cmd / sh 拼好的一行命令拆回参数（runOnce、auto-title 都是拼成一行再起进程）。
function lineTokens(line) {
  const out = []; const re = /"([^"]*)"|(\S+)/g; let m;
  while ((m = re.exec(line))) out.push(m[1] !== undefined ? m[1] : m[2]);
  return out;
}
function spawnToCliArgs(file, args) {
  if (/cmd(?:\.exe)?$/i.test(String(file))) {
    const s = String(args[args.length - 1]).replace(/^"call /, '').replace(/"$/, '');
    return lineTokens(s).slice(1);
  }
  if (file === '/bin/sh') return lineTokens(args[1]).slice(1);
  return args;
}

// 假子进程：标准输入写完后按 handler 结果输出并退出。
function fakeChild(handler) {
  const child = new EventEmitter();
  child.pid = 0;
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
  child.stdin.resume();
  child.kill = () => { child.emit('close', null); };
  child.stdin.on('finish', () => setImmediate(() => {
    const { code = 0, stdout = '', stderr = '' } = handler() || {};
    if (stdout) child.stdout.write(stdout);
    if (stderr) child.stderr.write(stderr);
    setImmediate(() => child.emit('close', code));
  }));
  return child;
}

function assertAccountUntouched(account, seen, msg) {
  // (a) 账号默认模型没被改：旧代码带 --model，这一条失败。
  assert.equal(fs.readFileSync(account.file, 'utf8'), account.raw, `${msg}：账号 settings.json 被改写了`);
  assert.deepEqual(readJson(account.file), USER_SETTINGS);
  // (b) CLI 实际用的是入口想要的模型；(c) 参数里没有 --model。
  assert.ok(seen, `${msg}：假 CLI 没被调用`);
  assert.equal(seen.effective, INTENDED, `${msg}：有效模型不对`);
  assert.ok(!seen.args.includes('--model'), `${msg}：参数里仍有 --model`);
}

// ---------- 1. 公共小工具 ----------

test('pinModelArgs：没有 --model 时原样返回', t => {
  const dir = tmp(t);
  const args = ['-p', '--tools', ''];
  const r = pin.pinModelArgs(args, { dir });
  assert.deepEqual(r.args, args);
  assert.equal(r.model, ''); assert.equal(r.viaSettings, false);
  assert.deepEqual(fs.readdirSync(dir), [], '不建文件');
});

test('pinModelArgs：--model X 就地换成 --settings 文件，文件里写 model；cleanup 删掉文件', t => {
  const dir = tmp(t);
  const r = pin.pinModelArgs(['-p', '--model', 'M-1', '--tools', '', 'question'], { dir });
  assert.equal(r.viaSettings, true); assert.equal(r.model, 'M-1');
  assert.equal(r.args.length, 6);
  assert.deepEqual([r.args[0], r.args[1], r.args[3], r.args[4], r.args[5]], ['-p', '--settings', '--tools', '', 'question']);
  assert.ok(!r.args.includes('--model'));
  const file = r.args[2];
  assert.equal(path.dirname(file), dir);
  assert.deepEqual(readJson(file), { model: 'M-1' });
  r.cleanup();
  assert.equal(fs.existsSync(file), false);
});

test('pinModelArgs：已有一个 --settings 文件时合并进新文件，原文件不动', t => {
  const dir = tmp(t);
  const orig = path.join(dir, 'provider.json');
  const origRaw = JSON.stringify({ provider: 'P-1', enterprise: { activeProvider: 'P-1' }, model: 'Old' });
  fs.writeFileSync(orig, origRaw);
  const r = pin.pinModelArgs(['-p', '--model', 'M-2', '--settings', orig], { dir });
  assert.equal(r.viaSettings, true);
  assert.ok(!r.args.includes('--model'));
  assert.equal(r.args.filter(a => a === '--settings').length, 1);
  const file = r.args[r.args.indexOf('--settings') + 1];
  assert.notEqual(file, orig);
  assert.deepEqual(readJson(file), { provider: 'P-1', enterprise: { activeProvider: 'P-1' }, model: 'M-2' });
  assert.equal(fs.readFileSync(orig, 'utf8'), origRaw, '原 --settings 文件不改');
  r.cleanup();
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(orig), true, 'cleanup 只删自己新建的文件');
});

test('pinModelArgs：两个 --settings、或 --help 里没有 --settings 时保留 --model（viaSettings=false）', t => {
  const dir = tmp(t);
  const a = path.join(dir, 'a.json'), b = path.join(dir, 'b.json');
  fs.writeFileSync(a, '{}'); fs.writeFileSync(b, '{}');
  const two = ['-p', '--model', 'M', '--settings', a, '--settings', b];
  const r1 = pin.pinModelArgs(two, { dir });
  assert.deepEqual(r1.args, two); assert.equal(r1.viaSettings, false); assert.equal(r1.model, 'M');
  const old = pin.pinModelArgs(['-p', '--model', 'M'], { dir, help: '-p --model --tools' });
  assert.deepEqual(old.args, ['-p', '--model', 'M']); assert.equal(old.viaSettings, false); assert.equal(old.model, 'M');
  const fresh = pin.pinModelArgs(['-p', '--model', 'M'], { dir, help: '-p --model --tools --settings' });
  assert.equal(fresh.viaSettings, true); assert.ok(!fresh.args.includes('--model'));
  fresh.cleanup();
  const bad = path.join(dir, 'bad.json'); fs.writeFileSync(bad, 'not json');
  const r3 = pin.pinModelArgs(['-p', '--model', 'M', '--settings', bad], { dir });
  assert.equal(r3.viaSettings, false, '原 --settings 读不出来时不冒险合并');
});

function guardAccount(t, initial) {
  const dir = path.join(tmp(t), 'acct');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify(initial));
  return { dir, file };
}

test('guardAccountModel：CLI 正好写成这次的模型 → 写回原值，其他键保留', t => {
  const { dir, file } = guardAccount(t, { model: 'User-Own-Model', provider: 'w3', extra: { a: 1 } });
  const g = pin.guardAccountModel({ model: 'M', configDir: dir, env: {} });
  fs.writeFileSync(file, JSON.stringify({ ...readJson(file), model: 'M' }));
  assert.equal(g.finish(), 'restored');
  assert.deepEqual(readJson(file), { model: 'User-Own-Model', provider: 'w3', extra: { a: 1 } });
});

test('guardAccountModel：用户同时改成第三个值 → 不动', t => {
  const { dir, file } = guardAccount(t, { model: 'User-Own-Model', provider: 'w3' });
  const g = pin.guardAccountModel({ model: 'M', configDir: dir, env: {} });
  fs.writeFileSync(file, JSON.stringify({ model: 'Third', provider: 'w3' }));
  assert.equal(g.finish(), 'unchanged');
  assert.deepEqual(readJson(file), { model: 'Third', provider: 'w3' });
});

test('guardAccountModel：跑前就是这个模型 → skipped', t => {
  const { dir, file } = guardAccount(t, { model: 'M', provider: 'w3' });
  const g = pin.guardAccountModel({ model: 'M', configDir: dir, env: {} });
  assert.equal(g.finish(), 'skipped');
  assert.deepEqual(readJson(file), { model: 'M', provider: 'w3' });
});

test('guardAccountModel：跑前没有 model 键 → 写回时删掉该键；按环境变量找账号目录', t => {
  const { dir, file } = guardAccount(t, { provider: 'w3' });
  const g = pin.guardAccountModel({ model: 'M', env: { CODEAGENT3_CONFIG_DIR: dir } });
  assert.equal(g.file, file);
  fs.writeFileSync(file, JSON.stringify({ provider: 'w3', model: 'M' }));
  assert.equal(g.finish(), 'restored');
  assert.deepEqual(readJson(file), { provider: 'w3' });
});

test('withPinnedModel：旧版 CLI 只能带 --model 时，跑完写回账号默认模型', async t => {
  const account = makeAccount(t);
  let seen = null;
  const out = await pin.withPinnedModel(['-p', '--model', INTENDED], async args => { seen = emulateCli(args, {}, account.dir); return 'ok'; },
    { help: '-p --model --tools', dir: account.root, env: { CODEAGENT3_CONFIG_DIR: account.dir } });
  assert.equal(out, 'ok');
  assert.ok(seen.args.includes('--model'), '旧版保留 --model');
  assert.deepEqual(readJson(account.file), USER_SETTINGS, '兜底写回');
});

// ---------- 2. 各后台入口回归 ----------

test('入口回归：问问 Hub（help-ask engine）的 CodeAgent 一问一答不改账号默认模型', async t => {
  const { createHelpAskEngine, manualFile } = require('../core/help-ask/engine');
  const account = makeAccount(t);
  const dataDir = path.join(account.root, 'data'); fs.mkdirSync(dataDir);
  require('../core/codeagent-models').recordMenu(dataDir, [USER_SETTINGS.model, INTENDED], { complete: true });
  const HELP = '-p, --print --model --output-format --effort --tools --permission-mode --strict-mcp-config --mcp-config --bare --no-session-persistence --disable-update --skip-safe-check --settings';
  let seen = null;
  const engine = createHelpAskEngine({
    dataDir, edition: 'member', env: {}, runtime: null,
    getConfig: () => ({ defaultModels: { codeagent: INTENDED } }),
    findCommand: id => (id === 'codeagent' ? 'codeagent' : null),
    resolveCodeAgent: () => ({ command: 'codeagent', configDir: account.dir, configDirEnv: 'CODEAGENT3_CONFIG_DIR' }),
    codexMcpNames: () => [],
    manualPath: () => manualFile('member'),
    runOnce: async opts => {
      if (opts.args[0] === '--help') return { code: 0, stdout: HELP };
      seen = emulateCli(opts.args, opts.env, account.dir);
      return { code: 0, stdout: JSON.stringify({ type: 'result', result: '设置 → 会话' }) };
    },
  });
  const r = await engine.ask({ question: '回车键在哪改' });
  assertAccountUntouched(account, seen, 'help-ask');
  assert.equal(r.ok, true); assert.equal(r.engine, 'codeagent'); assert.equal(r.model, INTENDED);
  assert.equal(seen.accountDir, account.dir, '账号目录经 CODEAGENT3_CONFIG_DIR 传给 CLI');
});

for (const provider of ['', 'Provider-X']) {
  test(`入口回归：功能任务（feature-agent-run，codeagent${provider ? '，指定供应商' : ''}）不改账号默认模型`, async t => {
    const account = makeAccount(t);
    const dataDir = path.join(account.root, 'data'); fs.mkdirSync(dataDir);
    t.mock.method(require('../core/codeagent-config'), 'resolveCodeAgentConfig',
      () => ({ command: 'fake-codeagent', configDir: account.dir, configDirEnv: 'CODEAGENT3_CONFIG_DIR' }));
    let seen = null;
    const runOnce = async opts => {
      if (opts.args.includes('--help')) return { code: 0, stdout: '-p --model --output-format --tools --permission-mode --bare --strict-mcp-config --mcp-config --settings' };
      seen = emulateCli(opts.args, opts.env, account.dir);
      return { code: 0, stdout: '模型回答' };
    };
    const selected = { kind: 'codeagent', model: INTENDED, ...(provider ? { codeagentModelProvider: provider } : {}) };
    const text = await require('../core/feature-agent-run').run(selected, '问题', { dataDir, env: {}, runOnce, findCommand: () => 'fake-codeagent' });
    assertAccountUntouched(account, seen, 'feature-agent-run');
    assert.equal(text, '模型回答');
    if (provider) {
      assert.equal(seen.settings.provider, provider, '供应商文件合并进同一个 --settings');
      assert.deepEqual(seen.settings.enterprise, { activeProvider: provider });
      assert.equal(seen.args.filter(a => a === '--settings').length, 1);
    }
  });
}

test('入口回归：PPT 库地图（ppt-map-model 一问一答路径）不改账号默认模型', async t => {
  const { createCodeAgentChannel } = require('../core/company-assistant/ppt-map-model');
  const account = makeAccount(t);
  const dataDir = path.join(account.root, 'data'); fs.mkdirSync(dataDir);
  const HELP = '-p --model --output-format --effort --max-turns --disable-update --tools --strict-mcp-config --mcp-config --bare --settings';
  let seen = null;
  const spawnImpl = (file, args, options) => {
    const cli = spawnToCliArgs(file, args);
    if (cli.includes('--help')) return fakeChild(() => ({ stdout: HELP }));
    return fakeChild(() => {
      seen = emulateCli(cli, options.env, account.dir);
      return { stdout: JSON.stringify({ type: 'result', result: '[]' }) };
    });
  };
  const ch = createCodeAgentChannel({ dataDir, models: [INTENDED], env: {}, spawnImpl, findCommand: () => 'codeagent',
    resolveConfig: () => ({ command: 'codeagent', configDirEnv: 'CODEAGENT3_CONFIG_DIR', configDir: account.dir }) });
  const p = await ch.probe();
  assert.equal(p.available, true);
  const text = await ch.run('判一批页');
  assertAccountUntouched(account, seen, 'ppt-map');
  assert.equal(text, '[]');
  assert.equal(seen.accountDir, account.dir);
});

test('入口回归：WeLink 群聊助手（welink-group-runner，codeagent）不改账号默认模型', async t => {
  const GR = require('../core/company-assistant/welink-group-runner');
  const account = makeAccount(t);
  const dataDir = path.join(account.root, 'data'); fs.mkdirSync(dataDir);
  const HELP = 'Usage: codeagent -p --model <m> --bare --output-format <f> --effort <e> --tools <t> --permission-mode <m> --strict-mcp-config --mcp-config <f> --no-session-persistence --max-turns <n> --disable-update --skip-safe-check --settings <f>';
  let seen = null;
  const runner = GR.createWelinkGroupRunner({
    dataDir, env: {},
    findCommand: cmd => (cmd === 'codeagent' ? 'fake-codeagent' : null),
    resolveCodeAgent: () => ({ command: 'fake-codeagent', configDir: account.dir, configDirEnv: 'CODEAGENT3_CONFIG_DIR' }),
    defaultModelOf: kind => (kind === 'codeagent' ? INTENDED : ''),
    runOnce: async opts => {
      if (opts.args[0] === '--help') return { code: 0, stdout: HELP, stderr: '' };
      seen = emulateCli(opts.args, opts.env, account.dir);
      return { code: 0, stdout: JSON.stringify({ type: 'result', result: '群聊回答' }), stderr: '' };
    },
  });
  const r = await runner.answer({ groupId: '900001', question: '今天会议几点', runtime: null });
  assertAccountUntouched(account, seen, 'welink-group');
  assert.equal(r.ok, true); assert.equal(r.engine, 'codeagent'); assert.equal(r.text, '群聊回答');
});

test('入口回归：问一下（ask-aside runAsk，CodeAgent）不改账号默认模型', async t => {
  const { runAsk } = require('../main/ask-aside/service');
  const account = makeAccount(t);
  const settingsDir = path.join(account.root, 'pin'); fs.mkdirSync(settingsDir);
  let seen = null;
  const spawnFn = (file, args, options) => fakeChild(() => {
    seen = emulateCli(spawnToCliArgs(file, args), options.env, account.dir);
    return { stdout: '侧问回答' };
  });
  const config = { command: 'codeagent', flavor: 'codeagent', configDirEnv: 'CODEAGENT3_CONFIG_DIR', configDir: account.dir, settingsDir };
  const r = await runAsk({ config, cwd: account.root, ccSessionId: '0f1d0937-bf2e-4347-9348-56b3a37ff7bc', question: '现在卡在哪？',
    model: INTENDED, env: {}, spawnFn, platform: 'linux' });
  assertAccountUntouched(account, seen, 'ask-aside');
  assert.equal(r.answer, '侧问回答');
  assert.deepEqual(fs.readdirSync(settingsDir), [], '问完删掉临时 --settings 文件');
});

test('入口回归：自动起标题（auto-title-manager，CodeAgent）不改账号默认模型', async t => {
  const { createAutoTitleManager } = require('../main/auto-title-manager');
  const { DEFAULT_MODEL } = require('../core/codeagent-config');
  const account = makeAccount(t);
  // 12-23 起起标题按账号清单选模型：清单里有 DEFAULT_MODEL 才用它，这里给一份含它的清单。
  const dataDir = path.join(account.root, 'data'); fs.mkdirSync(dataDir);
  require('../core/codeagent-models').recordMenu(dataDir, [DEFAULT_MODEL, USER_SETTINGS.model], { complete: true });
  let seen = null;
  const lifecycle = { acquire: async () => () => {}, register: () => 'reg-1', unregister: () => true };
  const mgr = createAutoTitleManager({ allAiKinds: ['codeagent'], getHubConfig: () => ({}), kindLabels: {}, meetingManager: {}, sendToRenderer() {},
    sessionManager: {}, workspaceService: {}, childLifecycle: lifecycle, dataDir,
    resolveCodeAgentConfig: () => ({ command: 'codeagent', configDir: account.dir, configDirEnv: 'CODEAGENT3_CONFIG_DIR' }),
    spawnImpl: (line, options) => {
      const child = new EventEmitter();
      child.pid = 0; child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      setImmediate(() => {
        // 进程运行中读 --settings 文件（起名跑完才删）。
        seen = emulateCli(lineTokens(line).slice(1), options.env, account.dir);
        child.stdout.emit('data', '标题：开销优化\n');
        child.emit('close', 0);
      });
      return child;
    } });
  const title = await mgr.runTitleViaCodeAgent('帮我看看内存为什么这么高', 'session', 5000);
  // 起名用的模型是 codeagent-config 的 DEFAULT_MODEL，这里按它核对有效模型。
  assert.equal(fs.readFileSync(account.file, 'utf8'), account.raw, 'auto-title：账号 settings.json 被改写了');
  assert.ok(seen); assert.equal(seen.effective, DEFAULT_MODEL); assert.ok(!seen.args.includes('--model'));
  assert.equal(title, '开销优化');
});

// 审查 12-23（Codex P1-1）：旧版 CLI 只能带 --model 时，同一账号两次运行交错，两种结束顺序都要写回真正的原值。
for (const order of [['first', 'second'], ['second', 'first']]) {
  test(`guardAccountModel：同账号两次 --model 运行交错（${order.join('先、')}结束）仍写回真正的原值`, t => {
    const { dir, file } = guardAccount(t, { model: 'User-Own-Model', provider: 'w3' });
    const runs = {};
    runs.first = pin.guardAccountModel({ model: 'Model-B', configDir: dir, env: {} });
    fs.writeFileSync(file, JSON.stringify({ ...readJson(file), model: 'Model-B' }));
    runs.second = pin.guardAccountModel({ model: 'Model-C', configDir: dir, env: {} });
    fs.writeFileSync(file, JSON.stringify({ ...readJson(file), model: 'Model-C' }));
    assert.equal(runs[order[0]].finish(), 'deferred');
    assert.equal(runs[order[1]].finish(), 'restored');
    assert.deepEqual(readJson(file), { model: 'User-Own-Model', provider: 'w3' });
  });
}

// 审查 12-23（Codex P1-2）：问一下写不出临时设置文件时仍带 --model，跑完要把账号默认模型写回。
test('入口回归：问一下写不出设置文件时退回 --model，跑完账号默认模型不变', async t => {
  const { runAsk } = require('../main/ask-aside/service');
  const account = makeAccount(t);
  const blocked = path.join(account.root, 'not-a-dir'); fs.writeFileSync(blocked, 'x'); // 设置目录是个文件 → 建不了
  let seen = null;
  const spawnFn = (file, args, options) => fakeChild(() => {
    seen = emulateCli(spawnToCliArgs(file, args), options.env, account.dir);
    return { stdout: '侧问回答' };
  });
  const config = { command: 'codeagent', flavor: 'codeagent', configDirEnv: 'CODEAGENT3_CONFIG_DIR', configDir: account.dir, settingsDir: path.join(blocked, 'sub') };
  const r = await runAsk({ config, cwd: account.root, ccSessionId: '0f1d0937-bf2e-4347-9348-56b3a37ff7bc', question: '现在卡在哪？',
    model: INTENDED, env: {}, spawnFn, platform: 'linux' });
  assert.equal(r.answer, '侧问回答');
  assert.ok(seen && seen.args.includes('--model'), '退回 --model');
  assert.equal(fs.readFileSync(account.file, 'utf8'), account.raw, '账号 settings.json 已写回原样');
});
