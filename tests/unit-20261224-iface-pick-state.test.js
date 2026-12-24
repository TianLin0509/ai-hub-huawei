'use strict';
// 内源 398：第二格是接口时第三格能选；老用户选过 Claude Code 外壳、实际走接口的显示改对；存储兼容、失败时改用谁不变。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const choice = require('../core/feature-agent-choice'), routes = require('../core/codeagent-assistant-route'), rt = require('../core/feature-runtime');
const m = (source, id, extra = {}) => ({ source, id, label: `来源 · ${id}`, ...extra });
const backends = [{ kind: 'codeagent', label: 'CodeAgent', available: true, models: [{ id: 'glm' }] }, { kind: 'codeagent-lite', label: '卡片模式', available: true, models: [] },
  { kind: 'claude', label: 'Claude Code', harness: true, available: true, defaultSource: 'gateway', defaultModel: 'gw-a', models: [m('gateway', 'gw-a', { gatewayId: 'default' }), m('gateway', 'gw-b', { gatewayId: 'src_x', gatewayLabel: '组里的' }), m('company', 'Glm-5.3'), m('company', 'bad', { unavailable: true, note: '额度用完' }), m('own', 'own-1')] },
  { kind: 'api-gateway', label: '部门 API key', available: true, defaultModel: 'gw-a', models: [{ id: 'gw-a' }] }];
const gone = new Set();
function setup(t, avail = { company: true, gateway: true }) {
  gone.clear(); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iface-state-'));
  rt.configure({ dataDir: () => dir, detect: () => avail, gatewayReady: () => avail.gateway, pickReady: (_d, p, a) => !!a[p.source] && !gone.has(p.model) });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, row: id => choice.state(dir, { backends }).features.find(f => f.id === id), ui: (id, backend, model = '') => choice.setFromUi(dir, id, { backend, model }, { backends }) };
}
test('没选过：第三格按来源分组可选；自有接口灰着写原因；会议不给', t => {
  const { row } = setup(t), f = row('forum');
  assert.deepEqual(f.iface.groups.map(g => g.label), ['部门 API key', '自有 API · 组里的', '公司模型（CodeAgent 账号）', '自有接口（接口方式用不了）'].map((x, i) => i === 2 ? f.iface.groups[2].label : x));
  assert.equal(f.iface.active, true); assert.equal(f.iface.value, '');
  const all = f.iface.groups.flatMap(g => g.options);
  assert.deepEqual(all.filter(o => !o.unavailable).map(o => o.value), ['src:gateway:gw-a', 'src:gateway@src_x:gw-b', 'src:company:Glm-5.3']);
  assert.match(all.find(o => o.id === 'bad').reason, /额度用完/); assert.match(all.at(-1).reason, /第二格选 Claude Code/);
  assert.equal(row('meeting').iface, undefined);
});
test('选了以后：方式不变、后端那格不动、实际与兜底写对；恢复默认清干净', t => {
  const { dir, row, ui } = setup(t);
  ui('forum', 'interface', 'src:gateway@src_x:gw-b');
  const f = row('forum'), plan = rt.resolveRuntime('forum', { dataDir: dir });
  assert.equal(routes.featurePreference(dir, 'forum'), null); assert.equal(f.mode.current, ''); assert.equal(f.iface.value, 'src:gateway@src_x:gw-b'); assert.equal(f.iface.label, '接口');
  assert.deepEqual([plan.mode, plan.source, plan.model, plan.gatewayId, plan.manual], ['interface', 'gateway', 'gw-b', 'src_x', false]);
  assert.match(f.routeText, /^接口 · 自有 API「.*」 · gw-b；失败时改用 CodeAgent/);
  ui('forum', '', ''); assert.equal(row('forum').ifacePick, undefined); assert.equal(rt.resolveRuntime('forum', { dataDir: dir }).model, '');
});
test('老用户选过 Claude Code 外壳：显示「接口（失败时改用 …）」，换模型后外壳和兜底保留', t => {
  const { dir, row, ui } = setup(t), old = { kind: 'claude', source: 'company', model: 'Glm-5.3' };
  routes.setFeaturePreference(dir, 'help', old);
  let f = row('help'); assert.equal(f.iface.label, '接口（失败时改用 Claude Code）'); assert.equal(f.iface.value, 'src:company:Glm-5.3');
  ui('help', 'interface', 'src:gateway:gw-a'); f = row('help');
  assert.deepEqual(routes.featurePreference(dir, 'help'), old); assert.match(f.routeText, /部门 API key · gw-a；失败时改用 Claude Code/);
  ui('help', 'claude', 'src:company:Glm-5.3'); assert.equal(row('help').ifacePick, undefined, '明确改后端时清掉接口选择');
});
test('方式选「接口」同样可选；改成别的方式时不丢选择、照实提示', t => {
  const { dir, row, ui } = setup(t);
  ui('forum', 'interface', 'src:company:Glm-5.3'); routes.setFeatureMode(dir, 'forum', 'interface'); assert.equal(row('forum').iface.value, 'src:company:Glm-5.3');
  routes.setFeatureMode(dir, 'forum', 'print'); const f = row('forum'); assert.equal(f.iface, undefined); assert.match(f.warning, /Glm-5\.3.*「方式」/); assert.ok(f.ifacePick);
});
test('用不了的不能存；所选来源没了照实说并回到原来的规则', t => {
  const avail = { company: true, gateway: true }, { dir, row, ui } = setup(t, avail);
  assert.throws(() => ui('forum', 'interface', 'src:company:bad'), /不可用/); assert.throws(() => ui('forum', 'interface', 'src:own:own-1'), /可用的模型/); assert.throws(() => ui('meeting', 'interface', 'src:gateway:gw-a'), /不能单独选/);
  ui('forum', 'interface', 'src:gateway:gw-a'); avail.gateway = false; rt.configure({ detect: () => avail });
  assert.match(row('forum').warning, /现在用不了/); assert.deepEqual([rt.resolveRuntime('forum', { dataDir: dir }).source, rt.resolveRuntime('forum', { dataDir: dir }).model], ['company', '']);
});
test('接口刚失败、临时改用别的方式：第二格不写接口，第三格仍能换；换了就重新先试接口', t => {
  const { dir, row, ui } = setup(t);
  rt.noteDowngrade('forum', 'print', 'interface', '超时'); let f = row('forum'); assert.equal(f.iface.active, false); assert.match(f.defaultText, /^CodeAgent/);
  ui('forum', 'interface', 'src:gateway:gw-a'); assert.equal(rt.resolveRuntime('forum', { dataDir: dir }).mode, 'interface');
});
test('只改「方式」不丢接口选择；一键切卡片模式会清掉（不然界面写着卡片、请求仍发给原来选的来源）；进展卡选了接口模型就算开启', t => {
  const { dir, row, ui } = setup(t); routes.setFeatureMode(dir, 'progress', 'interface'); ui('progress', 'interface', 'src:company:Glm-5.3'); routes.setFeatureMode(dir, 'progress', '');
  assert.match(row('progress').routeText, /接口 · 公司模型 · Glm-5\.3/);
  ui('text', 'interface', 'src:gateway:gw-a'); choice.setMode(dir, 'text', 'card'); assert.ok(routes.featureInterface(dir, 'text')); choice.setMode(dir, 'text', '');
  choice.applyPreset(dir, 'codeagent-lite', { backends }); assert.equal(routes.featureInterface(dir, 'text'), null);
});
test('真画一遍每一行：都画得出来；会议有旧选择时模型格仍不可选、写清去哪改', t => {
  const { dir, ui } = setup(t); ui('forum', 'interface', 'src:gateway@src_x:gw-b'); routes.setFeaturePreference(dir, 'meeting', { kind: 'codeagent', model: 'glm' });
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'feature-agent-settings.js'), 'utf8').replace(/\r\n/g, '\n');
  const el = () => ({ style: {}, dataset: {}, append() {}, setAttribute() {}, querySelector: () => null, querySelectorAll: () => [] });
  const host = { ...el(), id: 'fa-settings-page' }, document = { ...el(), head: el(), body: el(), createElement: el, addEventListener() {}, getElementById: () => null, documentElement: el() };
  const st = choice.state(dir, { backends }), body = src.replace(/\n\}\)\(\);\s*$/, '\n  window.__draw = (s, h) => { state = s; rows(h, s.features.map(f => f.id)); };\n})();');
  const window = { addEventListener() {} };
  new Function('require', 'document', 'window', 'IntersectionObserver', 'MutationObserver', 'setInterval', 'setTimeout', body)(n => n === 'electron' ? { ipcRenderer: { on() {}, invoke: async () => st } } : require(n), document, window, undefined, class { observe() {} }, () => 0, () => 0);
  window.__draw(st, host);
  assert.equal(host.innerHTML.match(/data-fa-row=/g).length, st.features.length);
  const row = id => host.innerHTML.split('data-fa-row="').find(x => x.startsWith(id + '"'));
  assert.match(row('forum'), />接口<\/option>/); assert.match(row('forum'), /data-fa-iface/); assert.match(row('forum'), /optgroup label="自有 API · 组里的"/);
  assert.match(row('meeting').match(/<select data-fa-model[^>]*>/)[0], / disabled .*会议功能/);
});
test('模型下架：计划、实际和请求都不再用它，提示重选', t => {
  const { dir, row, ui } = setup(t); ui('forum', 'interface', 'src:gateway:gw-a'); gone.add('gw-a');
  assert.equal(rt.resolveRuntime('forum', { dataDir: dir }).model, ''); const f = row('forum'); assert.doesNotMatch(f.routeText, /gw-a/); assert.match(f.iface.stale, /gw-a/); assert.match(f.warning, /重新选/);
});
test('只有另加的自有 API：也能选；两个来源重名分开列；多个灰的自有接口都在', t => {
  const { dir } = setup(t, { company: false, gateway: false }); rt.configure({ gatewayReady: (_d, id) => id !== 'default' });
  const claude = { ...backends[2], models: [m('gateway', 'gw-a', { gatewayId: 'src_1111', gatewayLabel: '同名' }), m('gateway', 'gw-a', { gatewayId: 'src_2222', gatewayLabel: '同名' }), m('own', 'o1'), m('api', 'o2', { profileId: 'p' })] };
  const g = choice.state(dir, { backends: [backends[0], claude] }).features.find(f => f.id === 'forum').iface.groups;
  assert.deepEqual(g.filter(x => /同名/.test(x.label)).map(x => [x.label, x.options[0].value]), [['自有 API · 同名', 'src:gateway@src_1111:gw-a'], ['自有 API · 同名（2222）', 'src:gateway@src_2222:gw-a']]);
  assert.equal(g.at(-1).options.length, 2);
});
test('恢复默认：临时改用也清掉，方式那格照旧；分身页点回 CodeAgent 账号会撤掉接口选择', t => {
  const { dir, ui } = setup(t); rt.noteDowngrade('forum', 'print', 'interface', '超时'); ui('forum', '', ''); assert.equal(rt.resolveRuntime('forum', { dataDir: dir }).mode, 'interface');
  const { accountSwitchChoice } = require('../renderer/avatar-page');
  assert.deepEqual(accountSwitchChoice([], { choice: null, selected: null, ifacePick: { source: 'gateway', model: 'x' } }), { kind: 'codeagent', model: '' }); assert.equal(accountSwitchChoice([], { choice: null, selected: null }), null);
  ui('avatar', 'interface', 'src:gateway:gw-a'); choice.set(dir, 'avatar', { kind: 'codeagent', model: '' }, { backends }); assert.equal(routes.featureInterface(dir, 'avatar'), null);
});
test('脚本先于设置弹窗加载（index.html 的真实顺序）：打开设置重读清单，开着时来源变了也重读，关着时不读', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  assert.ok(html.indexOf('feature-agent-settings.js') < html.indexOf('id="config-modal"'), '页面里脚本仍在弹窗前面；顺序改了就更新这条用例');
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'feature-agent-settings.js'), 'utf8');
  const el = () => ({ style: {}, dataset: {}, append() {}, setAttribute() {}, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] });
  let parsed = false, hidden = true, gets = 0; const dom = [], ipc = {}, watch = [];
  const modal = { ...el(), classList: { contains: () => hidden } };
  const document = { ...el(), readyState: 'loading', head: el(), body: el(), createElement: el, documentElement: el(), addEventListener: (k, fn) => { if (k === 'DOMContentLoaded') dom.push(fn); }, getElementById: id => (parsed && id === 'config-modal' ? modal : null) };
  const ipcRenderer = { on: (k, fn) => (ipc[k] ||= []).push(fn), invoke: async k => { if (k === 'feature-agents:get') gets += 1; return { ok: true, features: [] }; } };
  class Watch { constructor(fn) { this.fn = fn; } observe(node) { watch.push([node, this.fn]); } disconnect() {} }
  new Function('require', 'document', 'window', 'IntersectionObserver', 'MutationObserver', 'setInterval', 'setTimeout', src)(n => n === 'electron' ? { ipcRenderer } : require(n), document, { addEventListener() {} }, undefined, Watch, () => 0, () => 0);
  parsed = true; document.readyState = 'interactive'; dom.forEach(fn => fn());
  const changed = () => ipc['company-api:changed'].forEach(fn => fn({}, {})), at = gets;
  changed(); assert.equal(gets, at, '设置关着：不读');
  hidden = false; watch.filter(([node]) => node === modal).forEach(([, fn]) => fn([])); assert.equal(gets, at + 1, '打开设置：重读');
  changed(); assert.equal(gets, at + 2, '开着时加了来源：重读');
});
