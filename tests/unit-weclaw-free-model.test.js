'use strict';
// C12（2026-12-10）：员工助手（Beta）用上已领的免费模型。
// 真实依据：用户交流群 12-10 09:44「员工助手 7.11.100 好像就报这样的问题」（首次签名初始化没完成，CodeAgent 认为没有可用的模型）；
// 12-09 11:00「没有 codeagent 权限，这个 AI HUB 还有其他模型可以免费对接和使用吗？」。
// 有 CodeAgent 权限的照旧；没权限、只有免费 key 的自动落到免费模型（反代 API 网关会话）；页面写明线路、就地给「改用免费模型继续」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const link = require('../core/weclaw-link');
const { WeclawLinkService } = require('../main/weclaw-link-service');
const page = require('../renderer/weclaw-page');
const free = require('../renderer/use-free-model');

const NO_MODEL = '公司模型暂时用不了：首次签名初始化没完成（CodeAgent 认为没有可用的模型：GLM-5.2-WX-Auto）。可以先改用免费模型，或在「设置 → 自有 API」接部门 API 网关';
const MODELS = [{ id: 'Glm-5.3', label: 'GLM-5.3-CodeAgent', contextWindow: 202752 }, { id: 'GLM-5.2-WX', label: 'GLM-5.2-WX' }];
const GW = { id: 'default', label: '默认', free: true, defaultModel: 'deepseek-v4.1-flash',
  models: [{ id: 'deepseek-v4.1-flash', label: 'deepseek-v4.1-flash', contextWindow: 344064 }, { id: 'qwen3-32b', label: 'qwen3-32b', contextWindow: 128000 }] };

function fakeWeclaw() {
  const calls = [];
  let provider = null;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url), method = init.method || 'GET';
    calls.push({ path: u.pathname, method });
    if (u.host !== 'localhost:3008') throw new Error('ECONNREFUSED');
    const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
    if (u.pathname === '/v1/config/opencode/global/models' && method === 'GET') {
      const providers = provider ? [{ id: link.PROVIDER_ID, options: provider.options, models: provider.models }] : [];
      return reply(200, { providers });
    }
    if (u.pathname.endsWith('/models/provider') && method === 'PUT') { provider = JSON.parse(init.body)[link.PROVIDER_ID]; return reply(200, { ok: true }); }
    if (u.pathname === '/v1/health') return reply(200, { status: 'ok', userId: 'u' });
    return reply(404, {});
  };
  return { calls, fetchImpl, get provider() { return provider; } };
}
// state：'running' 有权限；'not-ready' + NO_MODEL 没权限（反代照样在跑，只是公司上游没就绪）
function fakeProxy({ state = 'running', message = '' } = {}) {
  return { state, message, port: 54761, syncs: 0,
    status() { return { state: this.state, port: this.port, message: this.message }; },
    readyCalls: 0, runningCalls: 0,
    async ensureReady() { this.readyCalls += 1; return this.status(); },
    async ensureRunning() { this.runningCalls += 1; return this.status(); },
    async syncWithConfig() { this.syncs += 1; } };
}
function setup(t, { proxy: p = {}, gateway = GW } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weclaw-free-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const weclaw = fakeWeclaw(), proxy = fakeProxy(p);
  const holder = { gateway };
  const probes = [];
  const service = new WeclawLinkService({ dataDir, proxy, fetchImpl: weclaw.fetchImpl, readEndpoint: () => ({ port: proxy.port, key: 'k'.repeat(40) }),
    listModels: () => MODELS, findInstall: () => 'C:/x/WeClaw Desktop.exe', log: { info() {} }, readVersion: async () => '7.11.100-1130', findInstaller: () => null,
    gatewaySource: () => holder.gateway, probe: async args => { probes.push(args); return { ok: true, firstTokenMs: 900, totalMs: 1500, model: args.model, reply: '收到' }; } });
  return { dataDir, weclaw, proxy, service, holder, probes };
}
const KEY = 'k'.repeat(40);

test('C12 线路判定：有权限走公司模型；没权限且有免费 key 自动改走免费模型；用户选过就按用户的', () => {
  const none = { route: '', routeBy: '', gatewayId: '' };
  assert.equal(link.pickRoute(none, { state: 'running' }, GW).kind, 'codeagent');
  assert.deepEqual(link.pickRoute(none, { state: 'not-ready', message: NO_MODEL }, GW), { kind: 'gateway', gatewayId: 'default', auto: true });
  assert.equal(link.pickRoute(none, { state: 'not-ready', message: NO_MODEL }, null).kind, 'codeagent', '没 key 时不切（页面给领取按钮）');
  assert.equal(link.pickRoute(none, { state: 'not-ready', message: '正在准备公司上游' }, GW).kind, 'codeagent', '准备中不算没权限');
  assert.equal(link.pickRoute({ ...none, route: 'codeagent', routeBy: 'user' }, { state: 'not-ready', message: NO_MODEL }, GW).kind, 'codeagent');
  assert.deepEqual(link.pickRoute({ route: 'gateway', routeBy: 'auto', gatewayId: 'default' }, { state: 'running' }, GW), { kind: 'gateway', gatewayId: 'default', auto: false }, '记下后不因上游恢复来回切');
  assert.equal(link.noPermission('CodeAgent 账号读不到任何可用模型'), true);
});

test('C12 免费模型配置：Key 带 __gw（命名源 __gw_<id>），上下文按网关目录、缺省 128K，模型名仍带 HUB-H 前缀', () => {
  const p = link.buildProvider({ port: 5, key: 'k', models: [...GW.models, { id: 'x' }], gatewayId: 'default' })[link.PROVIDER_ID];
  assert.equal(p.options.apiKey, 'k.weclaw__gw');
  assert.equal(p.name, link.GATEWAY_PROVIDER_NAME);
  assert.equal(p.models['deepseek-v4.1-flash'].limit.context, 344064);
  assert.equal(p.models.x.limit.context, 128000);
  assert.equal(p.models.x.limit.output, 32768, '网关推理模型 16K 都会截断（黄区夜测 12 次里 9 次），与 DSH / 反代上限一致');
  assert.equal(p.models['qwen3-32b'].name, 'HUB-H · qwen3-32b');
  assert.equal(link.apiKey('k', false, 'free_1'), 'k.weclaw__gw_free_1');
  assert.equal(link.apiKey('k', false), 'k.weclaw__pin_personal', '公司模型线路不变');
});

test('C12 没权限、已领免费 key：一键接入直接写免费模型线路，页面显示已接入、走免费模型，试一次走网关', async t => {
  const { service, weclaw, dataDir, probes } = setup(t, { proxy: { state: 'not-ready', message: NO_MODEL } });
  const r = await service.connect();
  assert.equal(r.applied, true);
  assert.equal(r.route, 'gateway');
  assert.equal(weclaw.provider.options.apiKey, KEY + '.weclaw__gw');
  assert.deepEqual(Object.keys(weclaw.provider.models), ['deepseek-v4.1-flash', 'qwen3-32b']);
  assert.equal(link.readState(dataDir).route, 'gateway');
  assert.equal(link.readState(dataDir).routeBy, 'auto');
  const s = await service.status();
  assert.equal(s.route.kind, 'gateway');
  assert.equal(s.stale, false);
  const d = page.describe(s);
  assert.equal(d.linked[0], 'g');
  assert.match(d.linked[2], /免费模型/);
  assert.equal(d.proxy[0], 'g', '走免费模型时公司上游没就绪不算问题');
  assert.match(page.routeLine(s), /当前线路：免费模型/);
  await service.test();
  assert.equal(probes[0].key, KEY + '.weclaw__gw');
  assert.equal(probes[0].model, 'deepseek-v4.1-flash');
});

test('C12 有权限也领了 key：默认仍走公司模型，第 3 步给「改用免费模型」', async t => {
  const { service, weclaw } = setup(t);
  await service.connect();
  assert.equal(weclaw.provider.options.apiKey, KEY + '.weclaw__pin_personal');
  const s = await service.status();
  assert.equal(s.route.kind, 'codeagent');
  assert.equal(s.route.gatewayAvailable, true);
  const step3 = page.steps(s)[2];
  assert.equal(step3.state, 'done');
  assert.equal(step3.extra.op, 'use-free');
  assert.match(page.routeLine(s), /公司模型/);
});

test('C12 没权限、还没有 key：第 3 / 4 步就地给「改用免费模型继续」，不再只给「重试」', async t => {
  const { service } = setup(t, { proxy: { state: 'not-ready', message: NO_MODEL }, gateway: null });
  await service.connect();
  const s = await service.status();
  assert.equal(s.route.kind, 'codeagent');
  assert.equal(s.route.noPermission, true);
  const st = page.steps(s);
  assert.equal(st[2].action.op, 'use-free');
  assert.equal(st[2].action.label, '改用免费模型继续');
  assert.match(st[2].detail, /w3 一键领/);
  const failed = page.steps({ ...s, lastTest: { ok: false, error: NO_MODEL } });
  assert.equal(failed[3].action.op, 'use-free');
  assert.match(failed[3].detail, /没有模型权限/);
  const noCli = page.steps({ ...s, proxy: { ...s.proxy, message: '公司模型暂时用不了：这台电脑上没找到 CodeAgent' }, route: { ...s.route, noPermission: false, codeagentMissing: true } });
  assert.match(noCli[2].detail, /这台电脑没装 CodeAgent/);
});

test('C12 绿区真机：公司上游别的原因没就绪（准备中、登录过期等，认不出是没权限）：不自动切，但第 3 / 4 步也给「改用免费模型」', async t => {
  const { service } = setup(t, { proxy: { state: 'not-ready', message: '公司模型反代已启动，但公司上游还没准备好' }, gateway: null });
  await service.connect();
  const s = await service.status();
  assert.equal(s.route.kind, 'codeagent');
  assert.equal(s.route.noPermission, false);
  const st = page.steps(s);
  assert.equal(st[2].state, 'busy');
  assert.equal(st[2].action.op, 'disconnect');
  assert.deepEqual(st[2].extra, { op: 'use-free', label: '改用免费模型' });
  const failed = page.steps({ ...s, lastTest: { ok: false, error: '公司上游还没准备好' } });
  assert.equal(failed[3].action.op, 'test');
  assert.deepEqual(failed[3].extra, { op: 'use-free', label: '改用免费模型' });
});

test('C12 每分钟同步（不加新定时器）：公司模型掉成没权限后改写成免费模型，之后上游恢复也不来回切', async t => {
  const { service, weclaw, proxy } = setup(t);
  await service.connect();
  assert.match(weclaw.provider.options.apiKey, /__pin_personal$/);
  proxy.state = 'not-ready'; proxy.message = NO_MODEL;
  await service.sync();
  assert.match(weclaw.provider.options.apiKey, /__gw$/);
  proxy.state = 'running'; proxy.message = '';
  const puts = weclaw.calls.filter(c => c.method === 'PUT').length;
  const r = await service.sync();
  assert.equal(r.fresh, true);
  assert.equal(weclaw.calls.filter(c => c.method === 'PUT').length, puts);
});

test('C12 页面切线路：没 key 时报 no-key；有 key 切免费模型；切回公司模型后不再自动切', async t => {
  const { service, weclaw, holder, proxy, dataDir } = setup(t, { gateway: null });
  assert.equal((await service.setRoute({ route: 'gateway' })).code, 'no-key');
  holder.gateway = GW;
  const r = await service.setRoute({ route: 'gateway' });
  assert.equal(r.applied, true);
  assert.match(weclaw.provider.options.apiKey, /__gw$/);
  assert.equal(link.readState(dataDir).enabled, true, '没接入时点「改用免费模型继续」也一并接入');
  await service.setRoute({ route: 'codeagent' });
  assert.match(weclaw.provider.options.apiKey, /__pin_personal$/);
  proxy.state = 'not-ready'; proxy.message = NO_MODEL;
  await service.sync();
  assert.match(weclaw.provider.options.apiKey, /__pin_personal$/, '用户选了公司模型就按用户的');
});

test('C12 pickGatewaySource：都是免费源时默认源在前，只写对话模型，上下文取网关目录', () => {
  const sources = { enabledSources: () => [
    { id: 'free_1', keySet: true, origin: 'ascend-free', label: '免费模型（W3 领取）', model: 'a', nonChatModels: [] },
    { id: 'default', keySet: true, origin: 'ascend-free', label: '默认', model: 'b', nonChatModels: [{ id: 'img-1' }] },
  ] };
  const proxyModels = { gatewayModels: () => [{ id: 'b', input: 256000 }], gatewayShownIds: (_dir, id) => (id === 'default' ? ['b', 'img-1', 'c'] : ['a']) };
  const g = link.pickGatewaySource('/x', '', { sources, proxyModels });
  assert.equal(g.id, 'default');
  assert.deepEqual(g.models.map(m => m.id), ['b', 'c']);
  assert.equal(g.models[0].contextWindow, 256000);
  assert.equal(g.models[1].contextWindow, 128000);
  assert.equal(g.free, true);
  assert.equal(link.pickGatewaySource('/x', 'free_1', { sources, proxyModels }).id, 'free_1');
  assert.equal(link.pickGatewaySource('/x', '', { sources: { enabledSources: () => [] }, proxyModels }), null);
});

function fakeIpc(replies) {
  const calls = [];
  return { calls, on() {}, removeListener() {}, invoke: async (ch, arg) => { calls.push([ch, arg]); const r = replies[ch]; return typeof r === 'function' ? r(arg) : r; } };
}
test('C12 use-free-model（员工助手）：已有 key 直接切线路，不装 Claude Code、不动 Claude Code 线路', async () => {
  const ipc = fakeIpc({ 'weclaw:set-route': { ok: true, applied: true } });
  const steps = [];
  const r = await free.useFreeModel({ ipcRenderer: ipc, where: 'weclaw', claimAvailable: true, onStep: s => steps.push(s) });
  assert.equal(r.ok, true);
  assert.deepEqual(ipc.calls.map(c => c[0]), ['weclaw:set-route']);
  assert.ok(steps.length > 0);
});

test('C12 use-free-model（员工助手）：没 key 先 w3 一键领（不改别的工具线路），按存进的源切；领取失败给原因和下一步', async () => {
  let n = 0;
  const ipc = fakeIpc({ 'weclaw:set-route': arg => (++n === 1 ? { ok: false, code: 'no-key' } : { ok: true, applied: true, got: arg }) });
  const claimUi = { runClaim: async ({ useFor }) => { assert.deepEqual(useFor, []); return { ok: true, target: 'source', sourceId: 'free_1', sources: [] }; },
    busyLine: () => '正在领取…', savedView: r => ({ sourceId: r.sourceId }) };
  const r = await free.useFreeModel({ ipcRenderer: ipc, where: 'weclaw', claimAvailable: true, claimUi });
  assert.equal(r.ok, true);
  assert.deepEqual(ipc.calls[1], ['weclaw:set-route', { route: 'gateway', gatewayId: 'free_1' }]);
  const bad = await free.useFreeModel({ ipcRenderer: fakeIpc({ 'weclaw:set-route': { ok: false, code: 'no-key' } }), where: 'weclaw', claimAvailable: true,
    claimUi: { ...claimUi, runClaim: async () => ({ ok: false, code: 'needs_login', error: '要先登录 w3' }) } });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'needs_login');
  assert.match(free.failureHtml(bad), /known:w3-login/);
});

// ---- m6 复审返工（2026-12-10 23:25 审查 4 P1 / 2 P2）----
const TIMEOUT = '公司模型暂时用不了：首次签名初始化没完成（60 秒内没有生成签名日志：SIGNER_INIT_TIMEOUT）。\n可以先改用免费模型';
const CRASH = '公司模型暂时用不了：首次签名初始化没完成（CodeAgent 程序自己崩溃了 0xC0000005）。';
const EXPIRED = '公司模型暂时用不了：首次签名初始化没完成（CodeAgent 退出码 1，多半是没登录或登录过期）。';
const MISSING = '公司模型暂时用不了：这台电脑上没找到 CodeAgent';
const PAID = { id: 'default', label: '部门网关', free: false, defaultModel: 'glm-5', models: [{ id: 'glm-5', label: 'glm-5', contextWindow: 128000 }] };

test('C12 返工 P1-1：超时、崩溃、登录过期不算没权限，不自动切，原因照写、旁边给「改用免费模型」', async t => {
  const none = { route: '', routeBy: '', gatewayId: '' };
  for (const m of [TIMEOUT, CRASH, EXPIRED]) {
    assert.equal(link.noPermission(m), false, m);
    assert.equal(link.pickRoute(none, { state: 'not-ready', message: m }, GW).kind, 'codeagent', m);
  }
  const { service, dataDir } = setup(t, { proxy: { state: 'not-ready', message: EXPIRED } });
  await service.connect();
  assert.equal(link.readState(dataDir).route, '', '不落盘 gateway');
  const s = await service.status();
  assert.equal(s.route.noPermission, false);
  const st = page.steps(s);
  assert.match(st[2].detail, /登录过期/);
  assert.equal(st[2].extra.op, 'use-free');
});

test('C12 返工 P1-1：没装 CodeAgent 只在有免费 key 时自动切；只有部门付费源不自动切', () => {
  const none = { route: '', routeBy: '', gatewayId: '' };
  assert.equal(link.codeagentMissing(MISSING), true);
  assert.equal(link.pickRoute(none, { state: 'not-ready', message: MISSING }, GW).kind, 'gateway');
  assert.equal(link.pickRoute(none, { state: 'not-ready', message: MISSING }, PAID).kind, 'codeagent');
  assert.equal(link.pickRoute(none, { state: 'not-ready', message: NO_MODEL }, PAID).kind, 'codeagent', '没权限也不自动用付费源');
});

function srcs(list) { return { enabledSources: () => list }; }
const PM = { gatewayModels: () => [], gatewayShownIds: (_d, id) => ({ default: ['glm-5'], src_free1: ['deepseek-v4.1-flash'], img: ['img-1'] }[id] || []) };
test('C12 返工 P1-2：没指定时免费源优先；指定的源没了返回 null 不串源；只有生图模型的源跳过', () => {
  const paid = { id: 'default', keySet: true, origin: '', label: '部门网关', model: 'glm-5', nonChatModels: [] };
  const fr = { id: 'src_free1', keySet: true, origin: 'ascend-free', label: '免费模型', model: 'deepseek-v4.1-flash', nonChatModels: [] };
  const img = { id: 'img', keySet: true, origin: '', label: '生图', model: 'img-1', nonChatModels: [{ id: 'img-1' }] };
  assert.equal(link.pickGatewaySource('/x', '', { sources: srcs([paid, fr]), proxyModels: PM }).id, 'src_free1');
  assert.equal(link.pickGatewaySource('/x', 'src_gone', { sources: srcs([paid, fr]), proxyModels: PM }), null);
  assert.equal(link.pickGatewaySource('/x', '', { sources: srcs([img, fr]), proxyModels: PM }).id, 'src_free1');
  const p = link.pickGatewaySource('/x', '', { sources: srcs([paid]), proxyModels: PM });
  assert.equal(p.free, false);
});

test('C12 返工 P1-2：只有部门付费源时页面如实写源名，不叫免费模型；指定源没了页面说明', async t => {
  const { service } = setup(t, { proxy: { state: 'not-ready', message: NO_MODEL }, gateway: PAID });
  await service.connect();
  const s = await service.status();
  assert.equal(s.route.kind, 'codeagent');
  const st = page.steps(s);
  assert.equal(st[2].action.op, 'use-free');
  assert.doesNotMatch(st[2].detail, /免费模型 key/);
  assert.match(st[2].detail, /部门网关/);
  assert.match(st[2].action.label, /部门网关/);
  const lost = setup(t, { gateway: null });
  link.writeState(lost.dataDir, { ...link.readState(lost.dataDir), enabled: true, route: 'gateway', routeBy: 'user', gatewayId: 'src_gone' });
  const s2 = await lost.service.status();
  assert.equal(s2.route.kind, 'codeagent');
  assert.equal(s2.route.gatewayLost, true);
  assert.match(page.routeLine(s2), /停用或删除/);
});

test('C12 返工 P1-3：走免费模型时试一次、切线路、接入只确认本机代理在跑，不等 CodeAgent 上游', async t => {
  const { service, proxy } = setup(t, { proxy: { state: 'not-ready', message: NO_MODEL } });
  await service.setRoute({ route: 'gateway' });
  await service.test();
  await service.connect();
  assert.equal(proxy.readyCalls, 0, '网关线路不调 ensureReady（会触发 retry-upstream 白等 20–90 秒）');
  assert.ok(proxy.runningCalls >= 2);
  await service.setRoute({ route: 'codeagent' });
  assert.equal(proxy.readyCalls, 1, '公司模型线路照旧等上游');
});

test('C12 返工 P2-2：没接入、右卡写免费模型线路时第 3 步也说免费模型', async t => {
  const { service } = setup(t, { proxy: { state: 'not-ready', message: NO_MODEL } });
  const s = await service.status();
  assert.equal(s.route.kind, 'gateway');
  const st = page.steps(s);
  assert.doesNotMatch(st[2].detail, /公司模型加进/);
  assert.match(st[2].detail, /免费模型/);
});

test('C12 返工 P2-1：改用免费模型的进度 / 失败只画在一处；刷新、换操作、切成功或公司模型恢复时清掉旧失败', () => {
  const both = [{}, {}, { action: { op: 'use-free' } }, { action: { op: 'use-free' } }];
  assert.equal(page.freeSlot(both), 2, '第 3、4 步都有按钮时只画在第 3 步');
  assert.equal(page.freeSlot([{}, {}, { action: { op: 'disconnect' } }, { action: { op: 'test' }, extra: { op: 'use-free' } }]), 3);
  assert.equal(page.freeSlot([{}, {}, {}, {}]), 2);
  const gw = { route: { kind: 'gateway' }, proxy: { state: 'not-ready' } };
  const ca = st => ({ route: { kind: 'codeagent' }, proxy: { state: st } });
  assert.equal(page.clearsFreeFail(ca('not-ready'), gw), true, '已切到免费模型');
  assert.equal(page.clearsFreeFail(ca('not-ready'), ca('running')), true, '公司模型恢复');
  assert.equal(page.clearsFreeFail(ca('running'), ca('running')), false, '有权限的人领 key 失败，红条留着');
  assert.equal(page.clearsFreeFail(ca('not-ready'), ca('not-ready')), false);
});

test('C12 × 包3#7：没接入时点「改用免费模型继续」也挂上每分钟同步（按需定时器）', async t => {
  const { service } = setup(t);
  let intervals = 0;
  service.timers = { setTimeout: () => ({}), clearTimeout() {}, setInterval: () => { intervals += 1; return {}; }, clearInterval() {} };
  service.start();
  assert.equal(intervals, 0, '未接入不挂定时器');
  await service.setRoute({ route: 'gateway' });
  assert.equal(intervals, 1);
  service.stop();
});
