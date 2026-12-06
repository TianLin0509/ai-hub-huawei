'use strict';
// 全新用户验收（5.6.241）后续：①启动时检测没完成写「正在检测…」、检测完主动推送刷新；选了部门 key 的行如实写「部门 API key」；
// ②打开接口化功能的页面时预热代理；③启动时不额外拉起 CodeAgent 读版本；④单次任务四行也能选部门 key；目录没落盘时不写内置模型名。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const rt = require('../core/feature-runtime');
const choice = require('../core/feature-agent-choice');
const cfg = require('../core/company-api-config');
const gw = require('../core/assistant-gateway-route');
const api = require('../core/api-gateway');
const locator = require('../core/harness-locator');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

function env(t, { company, gateway, settled = true }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-follow-'));
  const orig = { isCompany: cfg.isCompany, missing: gw.codeagentMissing, configured: api.configured, settled: locator.settled };
  cfg.isCompany = () => true; gw.codeagentMissing = () => !company; api.configured = () => gateway; locator.settled = () => settled;
  rt.configure({});
  t.after(() => { cfg.isCompany = orig.isCompany; gw.codeagentMissing = orig.missing; api.configured = orig.configured; locator.settled = orig.settled; rt.configure({}); fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}
const CA = [{ kind: 'codeagent', label: 'CodeAgent', available: true, models: [] }];

test('启动时 CodeAgent 还没检测完：设置行与入口写「正在检测…」，不按「没有 CodeAgent」去猜', t => {
  const dir = env(t, { company: false, gateway: false, settled: false });
  assert.equal(rt.resolveRuntime('help', { dataDir: dir }).detecting, true);
  const st = choice.state(dir, { backends: [{ kind: 'codeagent', label: 'CodeAgent', available: false, models: [] }] });
  for (const id of ['help', 'assistant', 'forum', 'text']) {
    const f = st.features.find(x => x.id === id);
    assert.equal(f.defaultText, '正在检测…', id); assert.equal(f.route.label, '正在检测…', id);
  }
});

test('检测完（定位中心对 CodeAgent 有了结论）：主进程清掉探测缓存并推 feature-agents:changed，已打开的设置页和入口重取刷新', () => {
  const main = read('main.js');
  assert.match(main, /locator\.onChange\(id => \{\s*if \(id !== 'codeagent'\) return;\s*try \{ require\('\.\/core\/feature-runtime'\)\.configure\(\{\}\); \} catch \(_\) \{\}\s*sendToRenderer\('feature-agents:changed', \{ detected: true \}\);/);
  assert.match(read('renderer/feature-agent-settings.js'), /ipcRenderer\.on\('feature-agents:changed'[^\n]*load\(\)\.then\(refresh\)/);
  assert.match(read('core/harness-locator/index.js'), /settled: id => !configured \|\| !instance \|\| instance\.platform !== 'win32' \|\| instance\.cache\.has\(id\)/);
});

test('选了部门 key 的行：后端下拉选中项写「部门 API key（Claude Code 外壳）」，入口悬停的「所选」也写部门 API key', () => {
  const src = read('renderer/feature-agent-settings.js');
  assert.match(src, /viaKey && b\.value === cur\.backend \? `部门 API key（\$\{b\.label\} 外壳）`/);
  assert.match(src, /f\.choice\.kind === 'api-gateway' \|\| f\.choice\.source === 'gateway'\) \? '部门 API key'/);
});

test('单次任务四行（问问 Hub / 进展卡 / 来信 / 库地图）：装了 CodeAgent 也能改走部门 key；本机没装 Claude Code 时这一项照样可选', t => {
  const dir = env(t, { company: true, gateway: true });
  const backends = [...CA, { kind: 'claude', label: 'Claude Code', available: false, reason: '本机没有 Claude Code', harness: true,
    models: [{ id: 'gw-model', source: 'gateway', label: '部门 API key · gw-model' }, { id: 'Glm-5.3', source: 'company', label: '公司模型 · Glm-5.3' }] },
  { kind: 'api-gateway', label: '部门 API key（网关）', available: true, defaultModel: 'gw-model', models: [{ id: 'gw-model' }] }];
  for (const id of ['help', 'progress', 'crew', 'pptMap']) {
    const opt = choice.state(dir, { backends }).features.find(f => f.id === id).options.find(o => o.value === 'claude');
    assert.equal(opt.available, true, id); assert.deepEqual(opt.models.map(m => m.source), ['gateway'], `${id} 只列部门 key 的模型`);
    // 和会话行一样直接传 api-gateway 也行：存成 Claude Code · 部门 API key
    const r = choice.set(dir, id, { kind: 'api-gateway', model: 'gw-model' }, { backends });
    assert.deepEqual(r.selected, { kind: 'claude', source: 'gateway', model: 'gw-model' }, id); assert.equal(r.warning, '', id);
    assert.equal(rt.resolveRuntime(id === 'crew' ? 'crewAnswer' : id, { dataDir: dir }).source, 'gateway', `${id} 接口走部门 key`);
  }
});

test('打开接口化功能的页面时预热：会走接口才拉起代理、等目录；不走接口的不预热；入口露出来才触发（不在启动时）', async t => {
  const dir = env(t, { company: true, gateway: false });
  const ensured = [];
  rt.configure({ ensureProxy: async s => { ensured.push(s); }, route: () => ({ baseURL: 'http://127.0.0.1:1/v1', key: 'k', model: 'm' }) });
  const r = rt.warm('help', { dataDir: dir });
  assert.equal(r.warmed, true); await new Promise(res => setImmediate(res));
  assert.deepEqual(ensured, ['company']);
  assert.equal(rt.warm('no-such-row', { dataDir: dir }).warmed, false);
  const none = env(t, { company: false, gateway: false });
  assert.equal(rt.warm('help', { dataDir: none }).warmed, false, '没有来源不预热');
  const src = read('renderer/feature-agent-settings.js');
  assert.match(src, /new IntersectionObserver\(list => \{ for \(const e of list\) if \(e\.isIntersecting\) warm\(e\.target\.dataset\.featureAgent\); \}\)/);
  assert.match(read('main/ipc/config-handlers.js'), /ipcMain\.handle\('feature-runtime:warm'/);
});

test('启动 12 秒的版本提醒不再自己拉起 CodeAgent：先用定位中心的版本，--help 改为建会话前按需探测', () => {
  const src = read('main/ipc/session-handlers.js');
  assert.match(src, /probe: async \(\) => known\(\) \|\| require\('\.\.\/\.\.\/core\/codeagent-version-probe'\)\.codeagentVersion\(command\)/);
  assert.doesNotMatch(src, /if \(installed\) void require\('\.\.\/\.\.\/core\/codeagent-capabilities'\)\.prepare\(command\)/);
});

test('账号模型目录还没落盘时，设置行写「默认模型」，不写内置兜底名（可能是这个账号没有的模型）', t => {
  const dir = env(t, { company: true, gateway: false });
  const help = choice.state(dir, { backends: CA }).features.find(f => f.id === 'help');
  assert.match(help.defaultText, /^接口 · 公司模型 · 默认模型；/);
  assert.doesNotMatch(help.defaultText, /GLM-5\.2-WX/);
});
