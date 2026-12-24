'use strict';
// 绿区真机共用入口（tests/helpers/codeagent-login-dir.js）：三道检查与收尾核对。用临时目录扮演用户目录与其下已登录的 .cac（假凭据）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { codeAgentLoginDir } = require('./helpers/codeagent-login-dir');

function fakeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'm4-login-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.cac');
  const write = (rel, text = 'x') => { const f = path.join(dir, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
  write('.credentials.json', '{"fake":true}');
  write('settings.json', '{"model":"m"}');
  write('projects/C--work/11111111-1111-4111-8111-111111111111.jsonl', '{"old":true}\n');
  fs.writeFileSync(path.join(home, '.cac.json'), '{}');
  return { home, dir, write };
}
const SID = '22222222-2222-4222-8222-222222222222';
const open = (h, extra = []) => codeAgentLoginDir(null, { argv: ['node', 'x', '--codeagent-config', h.dir, '--on-test-machine', ...extra], env: { USERPROFILE: h.home } });
const helper = path.join(__dirname, 'helpers', 'codeagent-login-dir.js');
const run = (args, env) => spawnSync(process.execPath, ['-e', `require(${JSON.stringify(helper)}).codeAgentLoginDir(null)`, '--', ...args], { encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env } });

test('三道检查：没给目录、目录不是用户目录下的 .cac、没确认在绿区，都退出 2 且不碰目录', t => {
  const h = fakeHome(t);
  assert.equal(run([], { USERPROFILE: h.home }).status, 2);
  const other = path.join(h.home, 'other', '.cac'); fs.mkdirSync(other, { recursive: true });
  const r2 = run(['--codeagent-config', other, '--on-test-machine'], { USERPROFILE: h.home });
  assert.equal(r2.status, 2); assert.match(r2.stderr, /必须是本机用户目录下的 \.cac/);
  const r3 = run(['--codeagent-config', h.dir], { USERPROFILE: h.home });
  assert.equal(r3.status, 2); assert.match(r3.stderr, /--on-test-machine/);
  assert.equal(run([`--codeagent-config=${h.dir}`, '--on-test-machine'], { USERPROFILE: h.home }).status, 0, '三道都过就正常返回');
});

test('隔离 Hub 的环境：两个目录变量清空、各家家目录指空目录、按量 Key 清空', t => {
  const h = fakeHome(t);
  const env = open(h).hubEnv(path.join(h.home, 'run', 'data'));
  assert.equal(env.AI_HUB_CODEAGENT_CONFIG_DIR, ''); assert.equal(env.CODEAGENT3_CONFIG_DIR, '');
  for (const k of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CLAUDE_HUB_HOME_DIR']) { assert.ok(env[k].startsWith(path.join(h.home, 'run', 'isolated-empty'))); assert.deepEqual(fs.readdirSync(env[k]), []); }
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'AI_HUB_API_GATEWAY_KEY']) assert.equal(env[k], '');
});

test('收尾只删本次会话编号的记录；别的会话记录、目录本身不动；没有部署类变化判通过', t => {
  const h = fakeHome(t);
  const login = open(h);
  h.write(`projects/C--work/${SID}.jsonl`, '{"new":true}\n');
  const done = login.finish({ sessionIds: [SID] });
  assert.equal(done.settingsUnchanged, true, done.fatal.join('\n'));
  assert.equal(fs.existsSync(path.join(h.dir, 'projects', 'C--work', SID + '.jsonl')), false);
  assert.equal(fs.existsSync(path.join(h.dir, 'projects', 'C--work', '11111111-1111-4111-8111-111111111111.jsonl')), true);
});

test('部署类变化判失败并列出（技能、settings.json、别的会话记录被删），不自己删；同级 .cac.json、日志只列出', t => {
  const h = fakeHome(t);
  const login = open(h);
  h.write('skills/company-team/SKILL.md', 'team');
  fs.writeFileSync(path.join(h.dir, 'settings.json'), '{"model":"other"}');
  fs.rmSync(path.join(h.dir, 'projects', 'C--work', '11111111-1111-4111-8111-111111111111.jsonl'));
  fs.writeFileSync(path.join(h.home, '.cac.json'), '{"projects":{}}');
  h.write('logs/today.log', 'x');
  const done = login.finish({ sessionIds: [SID] });
  assert.equal(done.settingsUnchanged, false);
  for (const want of ['settings.json', 'skills/company-team/SKILL.md', 'projects/C--work/11111111-1111-4111-8111-111111111111.jsonl']) assert.ok(done.fatal.some(x => x.includes(want)), want + ' / ' + done.fatal.join(','));
  assert.ok(done.noted.some(x => x.includes('.cac.json')) && done.noted.some(x => x.includes('logs/today.log')), done.noted.join(','));
  assert.equal(fs.existsSync(path.join(h.dir, 'skills', 'company-team', 'SKILL.md')), true, '不靠事后删除补救');
});

test('跑前就有记录的编号不删、清单不豁免；没确认退出时只核对不删并判失败', t => {
  const h = fakeHome(t);
  const login = open(h);
  const OLD = '11111111-1111-4111-8111-111111111111';
  const done = login.finish({ sessionIds: [OLD] });
  assert.equal(fs.existsSync(path.join(h.dir, 'projects', 'C--work', OLD + '.jsonl')), true, '跑前就有的记录不按编号删');
  assert.equal(done.removed.length, 0);
  const h2 = fakeHome(t);
  const login2 = open(h2);
  h2.write(`projects/C--work/${SID}.jsonl`, '{}');
  const d2 = login2.finish({ sessionIds: [SID], quitOk: false });
  assert.equal(fs.existsSync(path.join(h2.dir, 'projects', 'C--work', SID + '.jsonl')), true, '没确认退出不删');
  assert.equal(d2.settingsUnchanged, false);
});

test('用真实登录目录的隔离 Hub 一律不许开模型菜单，调用方覆盖不了；普通隔离实例不受影响', t => {
  const h = fakeHome(t), dataDir = path.join(h.home, 'run', 'data');
  const { applyUserHome } = require('./helpers/isolated-user-home');
  const extraEnv = { ...open(h).hubEnv(dataDir), ai_hub_test_forbid_model_menu: '0' };
  const env = applyUserHome({ ...extraEnv }, { dataDir, extraEnv });
  assert.deepEqual(Object.entries(env).filter(([k]) => /forbid_model_menu/i.test(k)), [['AI_HUB_TEST_FORBID_MODEL_MENU', '1']]);
  assert.equal(applyUserHome({ AI_HUB_TEST_FORBID_MODEL_MENU: '1' }, { dataDir: path.join(h.home, 'plain2', 'data') }).AI_HUB_TEST_FORBID_MODEL_MENU, undefined, '从父进程带来的也清掉');
  assert.equal(applyUserHome({}, { dataDir: path.join(h.home, 'plain', 'data') }).AI_HUB_TEST_FORBID_MODEL_MENU, undefined);
});

test('要靠菜单换模型：不碰会话、不写设置、首句不放行，记下跳过的模型；没点名模型的照常用当前默认', async t => {
  const h = fakeHome(t), dataDir = path.join(h.home, 'run', 'data'), login = open(h);
  const { pickModel, FIRST_MENU_MODEL } = require('../core/codeagent-model-picker');
  const touched = [], manager = new Proxy({}, { get: (_t, k) => (...a) => { touched.push([k, a]); return null; } });
  const env = { AI_HUB_TEST_FORBID_MODEL_MENU: '1', CLAUDE_HUB_HOME_DIR: h.home, CLAUDE_HUB_DATA_DIR: dataDir }, before = fs.readFileSync(path.join(h.dir, 'settings.json'), 'utf8');
  const named = await pickModel({ manager, sid: 'aaaaaaaa-1', kind: 'codeagent', modelId: 'GLM-5.3-CodeAgent-Auto', configDir: h.dir, dataDir, env, keepDefault: true });
  assert.deepEqual([named.ok, named.menuForbidden, named.inputReady, named.inputUsable], [false, true, false, false]);
  const first = await pickModel({ manager, sid: 'bbbbbbbb-1', kind: 'codeagent', modelId: FIRST_MENU_MODEL, configDir: h.dir, dataDir, env });
  assert.deepEqual([first.ok, first.inputReady], [false, true]);
  assert.deepEqual(touched, []); assert.equal(fs.readFileSync(path.join(h.dir, 'settings.json'), 'utf8'), before);
  for (const drop of ['CLAUDE_HUB_HOME_DIR', 'CLAUDE_HUB_DATA_DIR']) {
    const got = await pickModel({ manager, sid: 'dddddddd-1', kind: 'codeagent', modelId: 'GLM-5.3-CodeAgent-Auto', configDir: h.dir, dataDir: path.join(h.home, 'other'), env: { ...env, [drop]: '' }, screenTimeoutMs: 20, guardMs: 20 }).catch(() => ({}));
    assert.equal(got.menuForbidden, undefined, '不是测试实例就不认这个开关');
  }
  const done = login.finish({ dataDir });
  assert.deepEqual(done.skippedModels, [{ session: 'aaaaaaaa', model: 'GLM-5.3-CodeAgent-Auto' }]);
});

test('菜单被拦后改走设置文件换成了的，不算跳过；别的会话、别的模型照样列出', t => {
  const h = fakeHome(t), dataDir = path.join(h.home, 'run', 'data'), { appendModelLog } = require('../core/codeagent-models'), { skippedModelPicks } = require('./helpers/codeagent-login-dir');
  const log = (event, session, model, extra) => appendModelLog(dataDir, { event, session, model, ...extra });
  log('pick-forbidden', 'aaaaaaaa', 'GLM-5.3'); log('switch-settings-only', 'aaaaaaaa', 'GLM-5.3', { reason: '测试用着真实登录目录：不开模型菜单' });
  assert.deepEqual(skippedModelPicks(dataDir), []);
  log('pick-forbidden', 'bbbbbbbb', 'GLM-5.3'); log('switch-settings-only', 'bbbbbbbb', 'GLM-5.2', { reason: 'x' }); log('switch-settings-only', 'cccccccc', 'GLM-5.3', { reason: 'x' });
  assert.deepEqual(skippedModelPicks(dataDir), [{ session: 'bbbbbbbb', model: 'GLM-5.3' }]);
});

test('收尾证据带出删除清单和目录差异，只有文件名和时间，并落在测试根下', t => {
  const h = fakeHome(t), dataDir = path.join(h.home, 'run', 'data'); fs.mkdirSync(dataDir, { recursive: true });
  const login = open(h);
  h.write(`projects/C--work/${SID}.jsonl`, '{"secret":"正文"}\n');
  h.write('settings.json', '{"model":"正文模型"}'); h.write('logs/today.log', '正文');
  const { evidence } = login.finish({ dataDir, sessionIds: [SID] });
  const text = fs.readFileSync(path.join(h.home, 'run', 'login-evidence.json'), 'utf8');
  assert.deepEqual(JSON.parse(text), JSON.parse(JSON.stringify(evidence)));
  assert.deepEqual(evidence.removed.map(x => x.replace(/\\/g, '/')), [`projects/C--work/${SID}.jsonl`]);
  assert.ok(evidence.settings.some(x => x.file === 'settings.json' && x.after > 0));
  assert.ok(evidence.added.some(x => x.file === 'logs/today.log' && x.after > 0));
  assert.doesNotMatch(text, /正文/);
});
