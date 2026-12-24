// 内源 398（用户 12-24）：「功能使用的 Agent」第二格是接口时，第三格能选来源和模型。
// 每个功能真发一次：真的本机反代 + 两个假网关（部门 key、另加的自有 API）+ 公司模型假上游，核对请求到了选的那个来源、用的是选的那个模型。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { main } from '../core/company-proxy/server.mjs';
const require = createRequire(import.meta.url);
const choice = require('../core/feature-agent-choice'), rt = require('../core/feature-runtime'), gw = require('../core/api-gateway'), routes = require('../core/codeagent-assistant-route');
const company = require('../core/company-model-proxy').companyModelIds('')[1];

// 每个设置行一段能过本功能自己校验的回答；工具类功能不调工具直接作答。
const REPLY = 'ok-reply';
async function upstream(key) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (req.headers.authorization !== 'Bearer ' + key) { res.writeHead(401); return res.end('{}'); }
    seen.push(body.model);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const f of [{ model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: REPLY } }] }, { model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }]) res.write('data: ' + JSON.stringify(f) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, seen, base: `http://127.0.0.1:${server.address().port}/v1` };
}
const settle = async (done, ms = 15000) => { for (const end = Date.now() + ms; Date.now() < end && !done();) await new Promise(r => setTimeout(r, 25)); };

test('每个功能按第三格选的来源和模型真发一次', { timeout: 120000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iface-send-')), key = 'b'.repeat(48);
  const a = await upstream('ka'), b = await upstream('kb');
  const src = (id, u, k, models) => ({ id, baseURL: u.base, apiKey: k, models, model: models[0] });
  const running = main(['--data-dir', dir, '--port', '0', '--mock-upstream'], { env: { AI_HUB_COMPANY_PROXY_KEY: key, AI_HUB_API_GATEWAY_URL: a.base, AI_HUB_API_GATEWAY_KEY: 'ka', AI_HUB_API_GATEWAY_MODELS: 'gw-a,gw-b', AI_HUB_API_GATEWAY_MODEL: 'gw-a',
    AI_HUB_API_GATEWAY_SOURCES: JSON.stringify([src('src_mine', b, 'kb', ['gw-b', 'mine-1'])]) } });
  const stateFile = path.join(dir, 'company-model-proxy', 'proxy-state.json'); let port = 0;
  await settle(() => { try { port = JSON.parse(fs.readFileSync(stateFile, 'utf8')).port; } catch { /* 还没起 */ } return port; });
  assert.ok(port, '反代起来了'); require('../core/company-model-proxy').noteLiveEndpoint(dir, { port, key });
  gw.writeRaw(dir, { encryptedKey: 'x', baseURL: a.base, models: ['gw-a', 'gw-b'], model: 'gw-a' });
  require('../core/api-sources').writeRawOf?.(dir, 'src_mine', { encryptedKey: 'y', label: '组里的', baseURL: b.base, models: ['gw-b', 'mine-1'], model: 'gw-b' }, { create: true });
  if (!gw.configured(gw.scope(dir, 'src_mine'))) fs.writeFileSync(path.join(path.dirname(gw.file(dir)), 'sources.json'), JSON.stringify({ schema: 1, sources: [{ id: 'default', encryptedKey: 'x', baseURL: a.base, fetchedModels: ['gw-a', 'gw-b'], model: 'gw-a' }, { id: 'src_mine', encryptedKey: 'y', label: '组里的', baseURL: b.base, fetchedModels: ['gw-b', 'mine-1'], model: 'gw-b' }] }));
  assert.ok(gw.configured(gw.scope(dir, 'src_mine')), '第二个来源配好了');
  const sent = [];
  rt.configure({ dataDir: () => dir, detect: () => ({ company: true, gateway: true }), ensureProxy: async () => ({}), fetchImpl: (url, o) => { sent.push({ key: o.headers.authorization, model: JSON.parse(o.body).model }); return fetch(url, o); } });
  const D = require('../core/data-dir'); t.mock.method(D, 'getHubDataDir', () => dir);
  t.after(async () => {
    await fetch(`http://127.0.0.1:${port}/admin/shutdown`, { method: 'POST', headers: { authorization: 'Bearer ' + key } }).catch(() => {});
    await running.catch(() => {}); a.server.close(); b.server.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const card = (source, id, extra = {}) => ({ source, id, label: `x · ${id}`, ...extra });
  const backends = [{ kind: 'codeagent', label: 'CodeAgent', available: true, models: [] }, { kind: 'claude', label: 'Claude Code', harness: true, available: true, defaultSource: 'gateway', defaultModel: 'gw-a',
    models: [card('gateway', 'gw-a', { gatewayId: 'default' }), card('gateway', 'gw-b', { gatewayId: 'default' }), card('gateway', 'gw-b', { gatewayId: 'src_mine', gatewayLabel: '组里的' }), card('company', company), card('own', 'own-x')] }];
  const legacy = () => { throw new Error('不该走到原路径'); };

  const { CompanyAssistant } = require('../core/company-assistant/service'), { HubTools } = require('../core/company-assistant/hub-tools');
  const root = path.join(dir, 'assistant'); fs.mkdirSync(root);
  const helper = new CompanyAssistant({ dataDir: root, noTimer: true, noTools: true, noPrewarm: true, logToolTiming: false, bus: { latest: () => [], publish: () => true }, welinkRun: async () => ({ code: 0, stdout: '{}', stderr: '' }),
    createSession: legacy, getSession: () => null, closeSession: async () => {}, sendPrompt: legacy, readFinals: () => [], isAgentTurnActive: () => false, featureRuntime: { ...rt, resolveRuntime: f => rt.resolveRuntime(f, { dataDir: dir }) } });
  helper.auth.status = () => ({ state: 'online', login: { ok: true, uid: 'owner' } }); helper.tools = new HubTools(helper, {});
  t.after(() => { helper.close(); helper.welinkGate.flush?.(); });

  const { FleetService } = require('../core/avatar/fleet'), work = path.join(dir, 'work'); fs.mkdirSync(work); fs.writeFileSync(path.join(work, 'rules.md'), '# 规则');
  const fleet = Object.assign(Object.create(FleetService.prototype), { d: { dataDir: dir, featureRuntime: rt }, now: () => 1, jobs: new Map(), work: () => work, material: () => ({ items: [{ id: 'i1', incoming: '问' }] }), stage() {} });
  const { CompanyForum } = require('../core/company-forum/service'), tasks = Object.assign(Object.create(require('../core/company-ai-tasks').CompanyAiTasks.prototype), { d: { runtime: rt }, runSession: legacy });
  const IF = require('../core/interface-first').interfaceFirst;
  const run = {
    help: () => require('../core/help-ask/engine').createHelpAskEngine({ dataDir: dir, edition: 'member', env: {}, runtime: rt, getConfig: () => ({}), findCommand: () => null, runOnce: legacy }).ask({ question: '怎么改主题' }),
    pptMap: () => require('../core/company-assistant/ppt-map-model').createCodeAgentChannel({ dataDir: dir, runtime: rt, spawnImpl: legacy, findCommand: () => null }).run('第 1 批'),
    ppt: () => helper.ask('找讲 SRS 周期开销的页', { entry: 'ppt' }),
    pptMake: () => helper.ppt.templates.pick({ brief: '吞吐增益', list: [{ id: 's1', name: '对比' }], runtime: rt }).catch(() => {}), // 回答不是选版式的格式，会报「没法用」；这里只看发到哪
    assistant: () => helper.ask('今天有什么待办'),
    avatar: () => fleet.draftByRuntime('me', { id: 'av1', name: '答疑', sources: [] }, [{ id: 'i1' }], work),
    forum: () => CompanyForum.prototype.tryInterface.call({ deps: { runtime: rt }, now: () => 1, changed() {}, finishSummary() {} }, { prompt: '[P1] 标题' }),
    progress: () => require('../main/progress-card-service').haikuSummarizer({ runtime: rt })('写一句'),
    text: () => tasks.run({ text: '整理一下' }),
    crew: () => require('../main/community-crew-service').interfaceRunModel({ interfaceRuntime: rt, legacy })('来信'),
    distill: () => IF({ feature: 'distill', prompt: '归纳', runtime: rt, legacy }),
  };
  const rows = choice.FEATURES.filter(f => f.id !== 'meeting' && require('../core/feature-runtime/catalog').featuresOfSetting(f.id).length).map(f => f.id);
  assert.deepEqual(rows.filter(id => !run[id]), [], '新增的功能也要在这里真发一次');

  const cases = [['src:gateway:gw-b', () => a.seen, 'gw-b', '部门 API key'], ['src:gateway@src_mine:gw-b', () => b.seen, 'gw-b', '另加的自有 API（同名模型）'], ['src:company:' + company, null, company, '公司模型']];
  for (const id of rows) for (const [value, seen, model, what] of cases) {
    choice.setInterface(dir, id, value, { backends });
    a.seen.length = b.seen.length = sent.length = 0;
    await Promise.resolve().then(run[id]).catch(e => { if (!/没法用/.test(e.message)) throw Object.assign(e, { message: `${id} · ${what}：${e.message}` }); });
    await settle(() => sent.length && (!seen || seen().length));
    assert.ok(sent.length, `${id} · ${what}：发出了请求`);
    assert.ok(sent.every(x => x.model === model), `${id} · ${what}：模型是选的那个 ${JSON.stringify(sent.map(x => x.model))}`);
    if (seen) assert.deepEqual([...new Set(seen())], [model], `${id} · ${what}：到了选的来源`);
    assert.equal([a, b].filter(u => u.seen.length && u.seen !== seen?.()).length, 0, `${id} · ${what}：没发到别的来源`);
    if (!seen) assert.ok(sent.every(x => !/__gw/.test(x.key)), `${id}：走公司模型`);
    await settle(() => helper.lanesIdle()); assert.ok(helper.lanesIdle(), `${id} · ${what}：上一问答完了`); // 同一句话 3 秒内、上一问没答完再问会并成一问，不等答完下一轮就发不出请求
    rt.revert(id);
  }
  assert.deepEqual(routes.featurePreference(dir, 'help'), null, '后端选择一格没动');
  // 原后端选部门 key 的 gw-b，接口选另加来源的同名 gw-b；那个来源删掉后，请求回到部门 key，不能再指回已删的来源。
  routes.setFeaturePreference(dir, 'text', { kind: 'claude', source: 'gateway', model: 'gw-b' }); choice.setInterface(dir, 'text', 'src:gateway@src_mine:gw-b', { backends });
  const file = require('../core/api-sources').file(dir), kept = JSON.parse(fs.readFileSync(file, 'utf8')); fs.writeFileSync(file, JSON.stringify({ ...kept, sources: kept.sources.filter(s => s.id === 'default') }));
  a.seen.length = b.seen.length = 0; await run.text(); assert.deepEqual([a.seen, b.seen], [['gw-b'], []]);
});
