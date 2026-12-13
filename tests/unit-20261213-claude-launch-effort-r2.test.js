'use strict';
// #2578 复审返工：降档提示要过真实提示闸门可见（P1-1）；auto 被账号 / 项目设置、环境变量的默认档盖过时如实记录（P1-2）；
// 原地重拉推 session-updated、尊重 CLAUDE_HUB_NO_EFFORT_MAX、大小写归一（P2-1）；老 CLI 只到 high 时 ultracode 记录与提示一致（P2-2）；
// 各提示单独发、英文能翻（P2-3）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { createNoticeGate } = require('../core/notice-gate');

const HELP_ALL = ['--model <model>', '--effort <level>  Effort level for the session', '--permission-mode <mode>', '--settings <file>',
  '--mcp-config <configs...>', '--strict-mcp-config', '--add-dir <directories...>', '--session-id <uuid>', '--resume [value]'].join('\n');
// 老 CLI：--effort 只列到 high。
const HELP_HIGH = HELP_ALL.replace('Effort level for the session', 'Effort level (low, medium, high)');

function setup(t, help = HELP_ALL) {
  const load = Module._load;
  Module._load = function (id, ...args) { return id === 'node-pty' ? { spawn() { throw Error('No PTY'); } } : load.call(this, id, ...args); };
  let managerModule;
  try { managerModule = require('../core/session-manager'); } finally { Module._load = load; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-launch-effort-r2-'));
  const home = path.join(root, 'home'), cwd = path.join(root, 'project');
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  const saved = { data: process.env.CLAUDE_HUB_DATA_DIR, noMax: process.env.CLAUDE_HUB_NO_EFFORT_MAX };
  process.env.CLAUDE_HUB_DATA_DIR = root;
  delete process.env.CLAUDE_HUB_NO_EFFORT_MAX;
  const config = require('../core/hub-config');
  config.clearConfigCache(); managerModule.clearSessionManagerConfigCache();
  t.after(() => {
    for (const [key, value] of [['CLAUDE_HUB_DATA_DIR', saved.data], ['CLAUDE_HUB_NO_EFFORT_MAX', saved.noMax]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    config.clearConfigCache(); managerModule.clearSessionManagerConfigCache();
    fs.rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(require('../core/codeagent-capabilities'), 'readHelp', () => help);
  const env = { CLAUDE_CONFIG_DIR: home, USERPROFILE: root };
  const writeSettings = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
  return { managerModule, helpers: managerModule._private, root, home, cwd, env, writeSettings };
}
const effortOf = args => { const i = args.indexOf('--effort'); return i < 0 ? null : args[i + 1]; };

function relaunch(ctx, info, envOverride) {
  const commands = [], notices = [], updates = [];
  const manager = Object.create(ctx.managerModule.SessionManager.prototype);
  manager.sessions = new Map([[info.id, { info, pty: { options: { env: envOverride || ctx.env }, write: cmd => commands.push(cmd) } }]]);
  manager.emit = (event, payload) => {
    if (event === 'session-notice') notices.push(payload);
    if (event === 'session-updated') updates.push(payload);
  };
  manager.hubRulesSystemPrompt = () => null;
  assert.equal(manager.relaunchCli(info.id), true);
  const match = /--effort (\S+)/.exec(commands[0]);
  return { flag: match ? match[1] : null, notices, updates };
}
const baseInfo = (cwd, effort, id = 'r-' + effort) => ({ id, kind: 'claude', currentModel: { id: 'opus' }, fastMode: false, mcpProfile: 'none', cwd, effort });

test('P1-1: ultracode / invalid / auto-overridden downgrade notices pass the real notice gate (show:true)', t => {
  const ctx = setup(t);
  ctx.writeSettings(path.join(ctx.home, 'settings.json'), { effortLevel: 'low' });
  for (const effort of ['ultracode', 'banana', 'auto']) {
    const { notices } = relaunch(ctx, baseInfo(ctx.cwd, effort));
    const downgrade = notices.filter(n => /思考档/.test(n.message));
    assert.equal(downgrade.length, 1, effort + ': exactly one effort notice');
    const verdict = createNoticeGate().decide(downgrade[0]);
    assert.equal(verdict.show, true, effort + ': ' + JSON.stringify(verdict));
  }
  // createSession 用的同一个提示构造
  const payload = ctx.helpers.claudeEffortDowngradeNotice('s1', ctx.helpers.claudeLaunchEffortPlan('ultracode').downgrade);
  assert.equal(createNoticeGate().decide(payload).show, true);
});

test('P1-2: recorded auto with an account/project/env default effort records the real level and says so', t => {
  const ctx = setup(t);
  // 账号 settings.json 定了 low：原地重拉记录改成实际档并推 session-updated，提示可见
  ctx.writeSettings(path.join(ctx.home, 'settings.json'), { effortLevel: 'low' });
  const info = baseInfo(ctx.cwd, 'auto');
  const r = relaunch(ctx, info);
  assert.equal(r.flag, null); assert.equal(info.effort, 'low', 'chip must not claim auto');
  assert.equal(r.updates.at(-1).effort, 'low');
  fs.rmSync(path.join(ctx.home, 'settings.json'));
  const plan = (env, extra = {}) => ctx.helpers.claudeLaunchEffortPlan('auto', { env, cwd: ctx.cwd, ...extra });
  // 没有任何默认档：不带 --effort，记 auto，不提示（= 引擎的模型默认，与会话里 /effort auto 一致）
  assert.deepEqual([plan(ctx.env).effort, plan(ctx.env).record, plan(ctx.env).downgrade], [null, 'auto', '']);
  // 账号 settings.json 定了 low
  ctx.writeSettings(path.join(ctx.home, 'settings.json'), { effortLevel: 'low' });
  let p = plan(ctx.env);
  assert.equal(p.effort, null); assert.equal(p.record, 'low');
  assert.match(p.downgrade, /auto 没法在启动时恢复，这次按 low 启动（默认档来自 .*settings\.json）/);
  // 只读项目设置时不看账号设置
  assert.equal(plan(ctx.env, { settingSources: ['project'] }).record, 'auto');
  // 项目本地设置优先于账号设置
  ctx.writeSettings(path.join(ctx.cwd, '.claude', 'settings.local.json'), { effortLevel: 'medium' });
  assert.equal(plan(ctx.env).record, 'medium');
  // 环境变量优先于一切；为 auto 时不算冲突
  assert.equal(plan({ ...ctx.env, CLAUDE_CODE_EFFORT_LEVEL: 'high' }).record, 'high');
  assert.equal(plan({ ...ctx.env, CLAUDE_CODE_EFFORT_LEVEL: 'auto' }).record, 'auto');
  // 设置里写 auto / 乱写的值：引擎不认，跳过
  ctx.writeSettings(path.join(ctx.cwd, '.claude', 'settings.local.json'), { effortLevel: 'auto' });
  assert.equal(plan(ctx.env).record, 'low');
  // 原生卡片唤醒：仍不带 --effort，不抛
  const args = ctx.helpers.createNativeClaudeDriver('wake-auto', 'claude', { model: 'opus', lazyStart: true, fastMode: false,
    mcpProfile: 'none', claudeConnectionValues: {}, effort: 'auto' }, ctx.cwd, ctx.env, false).options.launchArgs;
  assert.equal(effortOf(args), null);
});

test('P2-1: relaunch pushes session-updated, honours CLAUDE_HUB_NO_EFFORT_MAX, and normalises case', t => {
  const ctx = setup(t);
  const info = baseInfo(ctx.cwd, 'ultracode');
  const r = relaunch(ctx, info);
  assert.equal(r.flag, 'max'); assert.equal(info.effort, 'max');
  assert.ok(r.updates.some(u => u.effort === 'max'), 'session-updated carries the new effort');
  const upper = baseInfo(ctx.cwd, ' UltraCode ', 'r-upper');
  assert.equal(relaunch(ctx, upper).flag, 'max'); assert.equal(upper.effort, 'max');
  process.env.CLAUDE_HUB_NO_EFFORT_MAX = '1';
  const off = baseInfo(ctx.cwd, 'ultracode', 'r-off');
  const o = relaunch(ctx, off);
  assert.equal(o.flag, null); assert.equal(off.effort, 'ultracode', 'record untouched when --effort is disabled');
  assert.equal(o.notices.some(n => /思考档/.test(n.message)), false);
  assert.equal(o.updates.length, 0);
});

test('P2-2: old CLI (--effort up to high): ultracode records and announces high consistently on every path', t => {
  const ctx = setup(t, HELP_HIGH);
  const args = ctx.helpers.createNativeClaudeDriver('old-cli', 'claude', { model: 'opus', lazyStart: true, fastMode: false,
    mcpProfile: 'none', claudeConnectionValues: {}, effort: 'ultracode' }, ctx.cwd, ctx.env, false).options.launchArgs;
  assert.equal(effortOf(args), 'high');
  const info = baseInfo(ctx.cwd, 'ultracode');
  const r = relaunch(ctx, info);
  assert.equal(r.flag, 'high'); assert.equal(info.effort, 'high');
  const effortNotices = r.notices.filter(n => /思考档|effort/i.test(n.message));
  assert.equal(effortNotices.length, 1, JSON.stringify(effortNotices.map(n => n.message)));
  assert.match(effortNotices[0].message, /这次按 high 启动/);
  const plan = ctx.helpers.claudeLaunchEffortPlan('ultracode');
  assert.equal(plan.effort, 'high'); assert.equal(plan.record, 'high');
  assert.match(plan.downgrade, /这次按 high 启动/); assert.equal(plan.cliNotice, '');
  // 五档被老 CLI 降档：原有提示照旧
  assert.match(ctx.helpers.claudeLaunchEffortPlan('max').cliNotice, /不支持 max 思考档.*high/);
});

test('P2-3: effort notice is emitted on its own (not joined with the CLI compatibility notice) and translates', t => {
  const ctx = setup(t);
  t.mock.method(require('../core/cli-capabilities'), 'snapshot', () => ({ provider: 'claude', compatibilityNotice: 'CLI 2.9.0 未经测试，已用兼容方式启动', flags: [], values: {} }));
  const { notices } = relaunch(ctx, baseInfo(ctx.cwd, 'banana'));
  assert.ok(notices.some(n => n.message === 'CLI 2.9.0 未经测试，已用兼容方式启动'), JSON.stringify(notices.map(n => n.message)));
  const effort = notices.find(n => /banana/.test(n.message));
  assert.ok(effort && !effort.message.includes('；CLI'), 'separate notice');
  const i18n = require('../core/i18n');
  const before = i18n.getLanguage();
  i18n.setLanguage('en');
  try { assert.doesNotMatch(i18n.translate('会话：' + effort.message).replace(/^会话：/, ''), /[一-鿿]/); }
  finally { i18n.setLanguage(before); }
});
