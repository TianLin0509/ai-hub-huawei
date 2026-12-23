'use strict';
// 2026-12-23 绿区真机：账号权限调整后只有 GLM-5.3-CodeAgent-Auto 和 deepseek-v4.1-flash-1017，起标题写死 GLM-5.2-WX-Auto，
// 公司服务器 400「模型可能已经升级或权限调整」，标题全空。改为按账号清单选模型：清单里有原起名模型就用它，没有就用账号默认，
// 清单未知时不指定模型。假 CLI 照服务器行为：模型不在账号清单里就退出 1。旧代码（写死）这里标题为空、测试失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

function tmp(t) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'title-model-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; }
// 把 shell 命令行拆回参数（双引号成对）。
const tokens = line => (String(line).match(/"[^"]*"|\S+/g) || []).map(x => x.replace(/^"|"$/g, ''));

function setup(t, { menu, accountModel }) {
  const root = tmp(t);
  const account = path.join(root, 'cac'); fs.mkdirSync(account);
  fs.writeFileSync(path.join(account, 'settings.json'), JSON.stringify({ model: accountModel, provider: 'w3' }));
  const dataDir = path.join(root, 'data'); fs.mkdirSync(dataDir);
  if (menu) require('../core/codeagent-models').recordMenu(dataDir, menu, { complete: true });
  return { root, account, dataDir };
}
function manager({ account, dataDir }, allowed, seen) {
  const { createAutoTitleManager } = require('../main/auto-title-manager');
  const lifecycle = { acquire: async () => () => {}, register: () => 'reg-1', unregister: () => true };
  return createAutoTitleManager({ allAiKinds: ['codeagent'], getHubConfig: () => ({}), kindLabels: {}, meetingManager: {}, sendToRenderer() {},
    sessionManager: {}, workspaceService: {}, childLifecycle: lifecycle, dataDir,
    resolveCodeAgentConfig: () => ({ command: 'codeagent', configDir: account, configDirEnv: 'CODEAGENT3_CONFIG_DIR' }),
    spawnImpl: (line, options) => {
      const child = new EventEmitter(); child.pid = 0; child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      setImmediate(() => {
        const args = tokens(line).slice(1);
        const mi = args.indexOf('--model'), si = args.indexOf('--settings');
        let model = mi >= 0 ? args[mi + 1] : '';
        if (!model && si >= 0) try { model = JSON.parse(fs.readFileSync(args[si + 1], 'utf8')).model || ''; } catch { /* 无 */ }
        const effective = model || JSON.parse(fs.readFileSync(path.join(options.env.CODEAGENT3_CONFIG_DIR || account, 'settings.json'), 'utf8')).model;
        seen.push({ args, model, effective });
        if (!allowed.includes(effective)) {
          child.stdout.emit('data', `API Error: 400 您当前的模型 ${effective} 可能已经升级或者被模型权限调整\n`);
          child.stderr.emit('data', 'warning: unrelated\n');
          child.emit('close', 1);
          return;
        }
        child.stdout.emit('data', '标题：内存排查\n');
        child.emit('close', 0);
      });
      return child;
    } });
}

const ALLOWED = ['GLM-5.3-CodeAgent-Auto', 'deepseek-v4.1-flash-1017'];

test('account list without GLM-5.2-WX-Auto: the title uses the account default and is not empty', async t => {
  const env = setup(t, { menu: ALLOWED, accountModel: 'deepseek-v4.1-flash-1017' });
  const seen = [];
  const title = await manager(env, ALLOWED, seen).runTitleViaCodeAgent('帮我看看内存为什么这么高', 'session', 5000);
  assert.equal(title, '内存排查', '标题不能为空：' + JSON.stringify(seen.map(s => s.effective)));
  assert.equal(seen[0].effective, 'deepseek-v4.1-flash-1017');
  assert.ok(!seen[0].args.includes('--model'), '不带 --model');
});

test('account list with GLM-5.2-WX-Auto: keeps using it for titles', async t => {
  const menu = ['GLM-5.2-WX-Auto', 'deepseek-v4.1-flash-1017'];
  const env = setup(t, { menu, accountModel: 'deepseek-v4.1-flash-1017' });
  const seen = [];
  const title = await manager(env, menu, seen).runTitleViaCodeAgent('帮我看看内存为什么这么高', 'session', 5000);
  assert.equal(title, '内存排查');
  assert.equal(seen[0].effective, 'GLM-5.2-WX-Auto');
});

test('unknown account list: names no model and follows the account default', async t => {
  const env = setup(t, { menu: null, accountModel: 'GLM-5.3-CodeAgent-Auto' });
  const seen = [];
  const title = await manager(env, ALLOWED, seen).runTitleViaCodeAgent('帮我看看内存为什么这么高', 'session', 5000);
  assert.equal(title, '内存排查');
  // 清单未知：跟账号默认走（不指定，或经 --settings 指定的就是账号默认），不带 --model。
  assert.equal(seen[0].effective, 'GLM-5.3-CodeAgent-Auto');
  assert.ok(seen[0].model === '' || seen[0].model === 'GLM-5.3-CodeAgent-Auto');
  assert.ok(!seen[0].args.includes('--model'));
});

test('a failed title run logs the tails of both stdout and stderr', async t => {
  const env = setup(t, { menu: ['GLM-5.2-WX-Auto'], accountModel: 'GLM-5.2-WX-Auto' });
  const warned = [];
  t.mock.method(console, 'warn', (...a) => warned.push(a.join(' ')));
  const title = await manager(env, [], []).runTitleViaCodeAgent('帮我看看内存为什么这么高', 'session', 5000);
  assert.equal(title, '');
  const line = warned.find(w => w.includes('[auto-title] codeagent exited')) || '';
  assert.match(line, /400/, '真正的错误在 stdout，要记下来：' + line);
  assert.match(line, /unrelated/);
});

// 功能任务的 CodeAgent 默认模型（core/feature-agent-choice.js catalog）：内置默认 GLM-5.2-WX-Auto 只在账号清单里有时才用，
// 没有就留空跟账号默认走（12-23：权限调整后的账号传它被服务器 400 拒绝，功能任务失败）。旧代码这里给出 GLM-5.2-WX-Auto，测试失败。
for (const [label, list, want] of [['without', ['GLM-5.3-CodeAgent-Auto', 'deepseek-v4.1-flash-1017'], ''], ['with', ['GLM-5.2-WX-Auto', 'deepseek-v4.1-flash-1017'], 'GLM-5.2-WX-Auto']]) {
  test(`feature-agent CodeAgent default row ${label} GLM-5.2-WX-Auto in the account list → "${want || '(account default)'}"`, t => {
    const dataDir = tmp(t);
    t.mock.method(require('../core/hub-config'), 'getConfig', () => ({}));
    t.mock.method(require('../core/codeagent-config'), 'resolveCodeAgentConfig', () => ({ command: 'codeagent', configDir: path.join(dataDir, 'cac'), configDirEnv: 'CODEAGENT3_CONFIG_DIR' }));
    t.mock.method(require('../core/community-provider'), 'assertProviderAvailable', () => {}); // 本机没装 CodeAgent 也能跑
    t.mock.method(require('../core/codeagent-assistant-route'), 'modelOptions', () => list.map(id => ({ id, provider: 'builtin' })));
    const rows = require('../core/feature-agent-choice').catalog(dataDir, { env: {}, findCommand: () => 'codeagent' });
    const row = rows.find(r => r.kind === 'codeagent');
    assert.ok(row, '有 CodeAgent 一行');
    assert.equal(row.defaultModel, want);
  });
}
