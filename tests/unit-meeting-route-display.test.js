'use strict';
// 会议页按实际路线显示（2026-12-06 全新用户验收「误导显示」第 5 项）：三画像下，模型清单、状态行、说明文字都写实际路线；
// 走接口时不提示安装或启动 CodeAgent、不读 CodeAgent 模型清单；只有会议理解要用 CodeAgent 会话且确实缺它时才提示安装并给按钮。
// 叫法与「⚙ 功能使用的 Agent」入口一致：公司模型接口 / 部门 API key 接口。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MeetingCompanion } = require('../core/company-assistant/meeting');
const { routeView } = require('../renderer/company-meeting-route');
const rt = require('../core/feature-runtime');
const cfg = require('../core/company-api-config');
const gw = require('../core/assistant-gateway-route'), api = require('../core/api-gateway'), proxy = require('../core/company-model-proxy');

const PROFILES = [
  // 2026-12-12 起会议默认走卡片会话，接口只留给没有 CodeAgent 的人或手动指定「接口」时。
  { name: '①CodeAgent 公司用户', avail: { company: true, gateway: false }, mode: 'session' },
  { name: '②部门 API key 用户', avail: { company: false, gateway: true }, mode: 'interface', label: '部门 API key 接口', models: ['glm-5.3-flash'] },
  { name: '③都没有', avail: { company: false, gateway: false }, mode: 'session' },
];
function withProfile(t, p) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-route-'));
  const orig = { isCompany: cfg.isCompany, missing: gw.codeagentMissing, configured: api.configured, all: api.allModels, ids: proxy.companyModelIds };
  cfg.isCompany = () => true; gw.codeagentMissing = () => !p.avail.company; api.configured = () => p.avail.gateway;
  api.allModels = () => (p.avail.gateway ? p.models : []); proxy.companyModelIds = () => (p.avail.company ? p.models : []);
  for (const f of rt.FEATURES) rt.revert(f.id);
  t.after(() => { cfg.isCompany = orig.isCompany; gw.codeagentMissing = orig.missing; api.configured = orig.configured; api.allModels = orig.all; proxy.companyModelIds = orig.ids; fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}
function companion(dir, runtime = rt) {
  const m = Object.create(MeetingCompanion.prototype);
  Object.assign(m, { a: { deps: { dataDir: dir } }, deps: {}, featureRuntime: { ...runtime, resolveRuntime: (id, o = {}) => runtime.resolveRuntime(id, { ...o, dataDir: dir }) } });
  return m;
}

for (const p of PROFILES) {
  test(`会议页路线 ${p.name}：${p.mode === 'interface' ? p.label + '，不提 CodeAgent' : '走会议会话，缺 CodeAgent 才提示安装'}`, t => {
    const dir = withProfile(t, p);
    const route = companion(dir).routeInfo(null);
    assert.equal(route.mode, p.mode);
    const view = routeView({ route });
    if (p.mode === 'interface') {
      assert.equal(route.label, p.label); assert.deepEqual(route.models, p.models); assert.equal(route.needsCodeAgent, false);
      assert.equal(view.needCodeAgentCatalog, false, '不读 CodeAgent 模型清单'); assert.equal(view.installHint, '');
      for (const text of [view.line, view.setupText, view.footer(null, false), view.footer({}, true)]) assert.doesNotMatch(text, /CodeAgent 未启动|没找到 CodeAgent|CodeAgent 只读取/);
      assert.match(view.line, new RegExp(`走${p.label}`)); assert.match(view.line, new RegExp(`可用模型 ${p.models.length} 个`)); assert.match(view.line, /⚙ 功能使用的 Agent/);
      assert.equal(view.footer(null, false), `${p.label} 已就绪`); assert.match(view.setupText, new RegExp(`${p.label}只读取提炼后的图文`));
    } else {
      assert.equal(route.needsCodeAgent, !p.avail.company);
      if (p.avail.company) assert.equal(view.installHint, ''); else assert.match(view.installHint, /没找到可用的 CodeAgent/);
      assert.equal(view.needCodeAgentCatalog, true);
    }
  });
}

test('会议页路线：手动指定会议理解为 CodeAgent 会话 — 缺 CodeAgent 才提示（写明是手动指定），有就不提示', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-route-man-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manual = { resolveRuntime: id => ({ feature: id, mode: 'card', source: 'company', model: '', chain: [], manual: true }) };
  const orig = gw.codeagentMissing; t.after(() => { gw.codeagentMissing = orig; });
  gw.codeagentMissing = () => true;
  const missing = companion(dir, manual).routeInfo(null);
  assert.equal(missing.mode, 'session'); assert.equal(missing.needsCodeAgent, true);
  assert.match(routeView({ route: missing }).installHint, /指定了 CodeAgent 会话/);
  gw.codeagentMissing = () => false;
  assert.equal(routeView({ route: companion(dir, manual).routeInfo(null) }).installHint, '');
});

test('会议页：旧后端没有 route 时照旧；模板默认文字不写死 CodeAgent；安装按钮就地打开「连接与安装」', () => {
  assert.equal(routeView({}), null);
  const tpl = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-meeting-template.js'), 'utf8');
  assert.doesNotMatch(tpl, /CodeAgent 未启动|CodeAgent 只读取提炼后的图文/);
  assert.match(tpl, /data-m="install-codeagent"/); assert.match(tpl, /data-m="route-line"/);
  const page = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-meeting-page.js'), 'utf8');
  assert.match(page, /__hubAccountsOpenSetup/); assert.match(page, /function readCatalog\(\)/);
  assert.equal((page.match(/void modelSync\.read\(\)/g) || []).length, 1, '读 CodeAgent 模型清单只在 readCatalog 里（都经路线判断）');
});
