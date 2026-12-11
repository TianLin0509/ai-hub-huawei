'use strict';
// 读图转述（Issue #924 #906 #167）：代理只对读图会话保留图片；Hub 发送前把图转成文字拼进消息；失败照常发出并说明原因。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const bridge = require('../core/vision-bridge');
const PNG = path.join(__dirname, 'fixtures', 'vision-probe.png');

function tmpImage() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-'));
  const file = path.join(dir, '20261210120000-abcdef.png');
  fs.copyFileSync(PNG, file);
  return file;
}
function fakeClient(answer) {
  const calls = [];
  return {
    calls,
    routeFor: async ({ source }) => ({ baseURL: 'http://127.0.0.1:1/v1', key: 'k.feature-vision', model: 'GLM-5.3', source }),
    call: async o => { calls.push(o); const r = typeof answer === 'function' ? answer(o) : answer; if (r instanceof Error) throw r; return { content: r }; },
  };
}
function setup(client, extra = {}) {
  bridge.reset();
  bridge.configure({ client: () => client, dataDir: () => os.tmpdir(), companyCatalog: () => null, gateway: () => ({ read: () => ({ keySet: false }) }),
    companyReady: () => true, sourceEnabled: () => true, ...extra });
}
const companySession = { id: 's1', kind: 'claude', companyRoute: 'proxy', currentModel: 'GLM-5.3' };

test('adapter: ordinary chat requests still turn images into placeholder text', async () => {
  const { createDshAdapter } = await import('../core/company-proxy/adapters.mjs');
  const content = [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }];
  const plain = createDshAdapter({ defaultModel: 'GLM-5.2-WX', resolve: x => x }).convertRequest({ model: 'GLM-5.3', messages: [{ role: 'user', content }] });
  assert.equal(typeof plain.messages[0].content, 'string');
  assert.match(plain.messages[0].content, /\[图片\]/);
  assert.doesNotMatch(plain.messages[0].content, /只支持文本|未转发/, '2026-12-11：占位中性，不写「只支持文本」');
  const vision = createDshAdapter({ defaultModel: 'GLM-5.2-WX', resolve: x => x, keepImages: () => true }).convertRequest({ model: 'X-VL', messages: [{ role: 'user', content }] });
  assert.deepEqual(vision.messages[0].content, [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }]);
});

test('adapter: vision requests never forward remote image URLs', async () => {
  const { createDshAdapter } = await import('../core/company-proxy/adapters.mjs');
  const out = createDshAdapter({ defaultModel: 'm', resolve: x => x, keepImages: () => true })
    .convertRequest({ model: 'X-VL', messages: [{ role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] });
  assert.equal(typeof out.messages[0].content, 'string');
  assert.doesNotMatch(out.messages[0].content, /example\.com/);
});

test('server: only feature-vision session tags keep images; VL names allowed outside the catalog', async () => {
  const { VISION_TAG, VISION_MODEL } = await import('../core/company-proxy/server.mjs');
  assert.ok(VISION_TAG.test('feature-vision'));
  assert.ok(!VISION_TAG.test('feature-text'));
  assert.ok(!VISION_TAG.test('hub-session-1'));
  assert.ok(VISION_MODEL.test('Qwen3.6-27B-CodeAgent-VL'));
  assert.ok(!VISION_MODEL.test('GLM-5.3'));
  assert.ok(!VISION_MODEL.test('deepseek-v4.1-flash-1017'));
  // 复审 P2-1：标识只认 feature-vision 与探针，非对话的 VL 名字（向量、生图）不放行。
  assert.ok(VISION_TAG.test('feature-vision-probe'));
  assert.ok(!VISION_TAG.test('feature-visionx'));
  assert.ok(!VISION_TAG.test('feature-vision-anything'));
  assert.ok(!VISION_MODEL.test('qwen3-vl-embedding-8b'));
  assert.ok(!VISION_MODEL.test('Qwen-VL-image-gen'));
});

test('zero overhead: messages without images return null and never call a model', async () => {
  const client = fakeClient('x');
  setup(client);
  assert.equal(await bridge.prepare({ text: '你好，帮我看下代码' }, companySession), null);
  assert.equal(await bridge.prepare({ text: '/clear' }, companySession), null);
  assert.equal(client.calls.length, 0);
});

test('sessions not on the company proxy are left alone', async () => {
  const file = tmpImage();
  const client = fakeClient('x');
  setup(client);
  for (const s of [null, { kind: 'claude' }, { kind: 'codeagent', companyRoute: 'proxy' }, { kind: 'claude', companyRoute: 'local' },
    { kind: 'claude', companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'deepseek' }]) {
    assert.equal(await bridge.prepare({ text: `看图 ${file}` }, s), null);
  }
  assert.equal(client.calls.length, 0);
});

test('company session: image is described by a vision model and appended to the message', async () => {
  const file = tmpImage();
  const client = fakeClient('图中文字：7342\n画面：右侧一个红色圆形。');
  setup(client);
  const r = await bridge.prepare({ text: `这张图里数字是多少？ ${file}` }, companySession);
  assert.ok(r && !r.failure);
  assert.equal(client.calls.length, 1);
  const call = client.calls[0];
  assert.equal(call.feature, 'vision');
  assert.equal(call.model, bridge.KNOWN_COMPANY_VISION[0]);
  const user = call.messages.find(m => m.role === 'user');
  assert.match(user.content[1].image_url.url, /^data:image\/png;base64,/);
  assert.doesNotMatch(user.content[0].text, /[A-Za-z]:\\/); // 路径不发给看图模型
  assert.ok(r.text.startsWith(`这张图里数字是多少？ ${file}`));
  assert.match(r.text, /\[读图转述\]/);
  assert.match(r.text, /7342/);
  assert.match(r.note, /图片已由 Qwen3\.6-27B-VL 转成文字交给当前模型/);
});

test('catalog models that accept images are tried before the built-in vision model', async () => {
  const file = tmpImage();
  const client = fakeClient('描述');
  setup(client, { companyCatalog: () => ({ accounts: { personal: { models: [{ id: 'GLM-5.3', textOnly: true }, { id: 'Foo-Omni', textOnly: false }] } } }) });
  const r = await bridge.prepare({ text: file }, companySession);
  assert.equal(client.calls[0].model, 'Foo-Omni');
  assert.equal(r.model, 'Foo-Omni');
});

test('model rejected (404) -> next candidate, and the rejected one cools down', async () => {
  const file = tmpImage();
  const client = fakeClient(o => (o.model === 'Foo-Omni' ? Object.assign(new Error('model not found'), { status: 404 }) : '描述'));
  setup(client, { companyCatalog: () => ({ accounts: { a: { models: [{ id: 'Foo-Omni', textOnly: false }] } } }) });
  const r = await bridge.prepare({ text: file }, companySession);
  assert.equal(r.model, bridge.KNOWN_COMPANY_VISION[0]);
  client.calls.length = 0;
  await bridge.prepare({ text: file }, companySession);
  assert.deepEqual(client.calls.map(c => c.model), [bridge.KNOWN_COMPANY_VISION[0]]);
});

test('all vision models fail: message is sent unchanged with a plain-words reason', async () => {
  const file = tmpImage();
  const client = fakeClient(Object.assign(new Error('超时'), { featureFailure: 'timeout' }));
  setup(client);
  const text = `看图 ${file}`;
  const r = await bridge.prepare({ text }, companySession);
  assert.equal(r.text, text);
  assert.match(r.failure.message, /只带图片路径发出/);
  assert.match(r.failure.message, /下一步/);
});

test('no permission (403 whitelist): says which model to ask the admin for, not "retry later"', async () => {
  const file = tmpImage();
  const client = fakeClient(Object.assign(new Error('公司模型上游返回 HTTP 403：用户对该模型无权限，请联系管理员添加模型的白名单'), { status: 403 }));
  setup(client);
  const r = await bridge.prepare({ text: `看图 ${file}` }, companySession);
  assert.match(r.failure.message, /没有看图模型 Qwen3\.6-27B-VL 的使用权限/);
  assert.match(r.failure.message, /管理员/);
  assert.doesNotMatch(r.failure.message, /稍后重发/);
});

test('gateway sessions: third-party base URLs are never used', () => {
  const def = require('../core/api-gateway').DEFAULT_BASE_URL;
  const host = new URL(def).hostname;
  assert.ok(bridge.intranetUrl(def));
  assert.ok(bridge.intranetUrl('http://10.1.2.3:8000/v1'));
  assert.ok(!bridge.intranetUrl('https://api.deepseek.com/v1'));
  assert.ok(!bridge.intranetUrl(`https://${host}.evil.example/v1`));
  // 复审 P1-1：私网前缀的外部域名、非 http(s) 协议都不算内网。
  for (const bad of ['https://10.evil.com/v1', 'https://192.168.attacker.io/v1', 'https://172.16.phish.net/v1', 'file://10.0.0.1/share', 'ftp://10.0.0.1/x'])
    assert.ok(!bridge.intranetUrl(bad), bad);
  assert.ok(bridge.intranetUrl('https://172.20.0.5/v1'));
});

// ---- 复审返工（22066f600 打回）----
const gwView = (extra = {}) => ({ keySet: true, baseURL: require('../core/api-gateway').DEFAULT_BASE_URL, models: [], customModels: [], nonChatModels: [], ...extra });
function gatewaySetup(client, view, extra = {}) {
  setup(client, { gateway: () => ({ read: () => view, cacheRoot: () => os.tmpdir() }), gatewayCatalog: () => ({ cached: () => null }),
    sourceEnabled: () => true, companyReady: () => true, ...extra });
}
const gatewaySession = { id: 's2', kind: 'claude', companyRoute: 'proxy', companyUpstream: 'gateway', currentModel: 'glm-5.3' };

test('P1-1: default API source switched off -> gateway is not used for images', async () => {
  const file = tmpImage();
  const client = fakeClient('描述');
  gatewaySetup(client, gwView({ models: ['Qwen3-VL-32B'] }), { sourceEnabled: () => false });
  assert.equal(await bridge.prepare({ text: file }, gatewaySession), null);
  assert.ok(!bridge.candidates('gateway').some(c => c.source === 'gateway'));
  assert.equal(client.calls.length, 0);
});

test('P1-2: embedding / image-generation / non-chat models are never picked as vision models', () => {
  gatewaySetup(fakeClient('x'), gwView({ models: ['qwen3-vl-embedding-8b', 'Qwen3-VL-32B', 'glm-5.3'], nonChatModels: [{ id: 'Foo-VL' }] }),
    { gatewayCatalog: () => ({ cached: () => ({ models: [{ id: 'qwen-image-2.1', tags: '多模态 生图' }, { id: 'Qwen3-VL-32B', tags: '视觉' }, { id: 'Bar-VL', chat: false }] }) }) });
  assert.ok(!bridge.VISION_NAME.test('qwen3-vl-embedding-8b'));
  assert.deepEqual(bridge.candidates('gateway').filter(c => c.source === 'gateway').map(c => c.model), ['Qwen3-VL-32B']);
});

test('P1-3: HTTP 406 (not multimodal) cools down and does not ask the user to retry', async () => {
  const file = tmpImage();
  const client = fakeClient(Object.assign(new Error('公司模型上游返回 HTTP 406：该模型不是多模态模型'), { status: 406 }));
  setup(client);
  const r = await bridge.prepare({ text: file }, companySession);
  assert.match(r.failure.message, /不支持看图|不能看图/);
  assert.doesNotMatch(r.failure.message, /稍后重发/);
  const n = client.calls.length;
  await bridge.prepare({ text: file }, companySession);
  assert.equal(client.calls.length, n, '406 的模型 10 分钟内不再试');
});

test('P1-3: transient 429/5xx (proxy rewrote to 400) never cools the model down', async () => {
  for (const status of [429, 503]) {
    const file = tmpImage();
    const client = fakeClient(Object.assign(new Error('busy'), { status }));
    setup(client);
    await bridge.prepare({ text: file }, companySession);
    assert.ok(bridge.candidates('company').length > 0, `HTTP ${status} 不该冷却`);
  }
});

test('P1-3: feature-runtime client reports the real status from x-company-proxy-status', async () => {
  const client = require('../core/feature-runtime/client');
  const saved = { ...client.deps };
  client.configure({ fetchImpl: async () => ({ ok: false, status: 400, headers: { get: h => (h === 'x-company-proxy-status' ? '503' : null) }, text: async () => '{"error":{"message":"上游忙"}}' }) });
  try {
    await assert.rejects(client.chat({ baseURL: 'http://127.0.0.1:1/v1', key: 'k', model: 'm', messages: [{ role: 'user', content: 'x' }] }), e => e.status === 503);
  } finally { client.configure(saved); }
});

test('P1-4: company candidates are skipped unless the company proxy is already running (no ensureReady wait)', async () => {
  const file = tmpImage();
  const routes = [];
  const client = { ...fakeClient('描述'), routeFor: async o => { routes.push(o.source); return { baseURL: 'http://127.0.0.1:1/v1', key: 'k' }; } };
  gatewaySetup(client, gwView({ models: ['glm-5.3'] }), { companyReady: () => false });
  const r = await bridge.prepare({ text: file }, gatewaySession);
  assert.ok(r.failure);
  assert.ok(!routes.includes('company'), '网关会话不为读图去拉起公司通道');
  setup(client, { companyReady: () => false });
  routes.length = 0;
  const c = await bridge.prepare({ text: file }, companySession);
  assert.equal(c.failure.kind, 'proxy');
  assert.deepEqual(routes, []);
});

test('P1-4: pool->personal fallback caused by the vision request shows no "switched to personal account" banner', () => {
  const { NOTICE } = require('../main/company-proxy-service');
  const ev = { type: 'fallback_personal', reason: 'model', model: 'Qwen3.6-27B-CodeAgent-VL' };
  assert.equal(NOTICE.fallback_personal({ ...ev, session: 'feature-vision' }) || '', '');
  assert.equal(NOTICE.fallback_personal({ ...ev, session: 'feature-vision-probe' }) || '', '');
  assert.match(NOTICE.fallback_personal({ ...ev, session: 'hub-1' }), /个人 CodeAgent 账号/);
});

test('P2-2: one message spends at most 90 s on images in total, however many images and candidates', async () => {
  let clock = 0;
  const files = [tmpImage(), tmpImage(), tmpImage()];
  const client = fakeClient(o => { clock += 60 * 1000; assert.ok(o.timeoutMs <= 90 * 1000); return Object.assign(new Error('超时'), { featureFailure: 'timeout' }); });
  setup(client, { now: () => clock, companyCatalog: () => ({ accounts: { a: { models: [{ id: 'Foo-Omni', textOnly: false }] } } }) });
  const r = await bridge.prepare({ text: files.join(' ') }, companySession);
  assert.ok(r.failure);
  assert.ok(client.calls.length <= 2, `calls=${client.calls.length}`);
  assert.ok(client.calls.at(-1).timeoutMs <= 30 * 1000, '第二次只给剩下的预算');
});

test('P2-2: messages of one session stay in order; closed session gets no notice', async () => {
  const glue = require('../main/vision-bridge-prompt');
  const file = tmpImage();
  let release;
  const gate = new Promise(r => { release = r; });
  setup({ ...fakeClient('描述'), call: async () => { await gate; return { content: '描述' }; } });
  const order = [];
  const first = glue.prepare({ sessionId: 's9', text: file }, { ...companySession, id: 's9' }, () => {}).then(() => order.push('img'));
  const second = glue.prepare({ sessionId: 's9', text: '纯文字' }, { ...companySession, id: 's9' }, () => {}).then(() => order.push('text'));
  await new Promise(r => setImmediate(r));
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['img', 'text']);
  // 会话已关：不再发提示。
  setup(fakeClient('描述'));
  const sent = [];
  await glue.prepare({ sessionId: 's10', text: file }, { ...companySession, id: 's10' }, (ch, p) => sent.push(p), { alive: () => false });
  assert.equal(sent.length, 0);
});

test('main glue: progress notice, then the note goes to ⓘ and the request text is rewritten', async () => {
  const file = tmpImage();
  setup(fakeClient('描述'));
  const sent = [];
  const glue = require('../main/vision-bridge-prompt');
  const out = await glue.prepare({ sessionId: 's1', text: file }, companySession, (ch, p) => sent.push([ch, p]));
  assert.match(out.text, /\[读图转述\]/);
  assert.equal(sent.length, 2);
  assert.match(sent[0][1].message, /正在请 .* 看图/);
  assert.equal(sent[0][1].keepVisible, true);
  assert.equal(sent[1][1].dismissKey, sent[0][1].noticeKey);
  assert.match(sent[1][1].message, /转成文字交给当前模型/);
});

test('main glue: failure keeps the original request, only dismisses the progress notice, no "cannot read image" text (2026-12-11)', async () => {
  const file = tmpImage();
  setup(fakeClient(Object.assign(new Error('x'), { featureFailure: 'timeout' })));
  const sent = [];
  const req = { sessionId: 's1', text: file };
  const out = await require('../main/vision-bridge-prompt').prepare(req, companySession, (ch, p) => sent.push(p));
  assert.equal(out, req);
  assert.ok(sent.length >= 1);
  assert.match(sent[0].message, /正在请 .* 看图/);
  assert.equal(sent.at(-1).dismissKey, sent[0].noticeKey);
  assert.equal(sent.at(-1).message, undefined);
  assert.ok(sent.every(p => p.level !== 'warning'));
  assert.ok(sent.every(p => !/看不到|只带图片路径|不支持看图|不能看图/.test(p.message || '')));
});

test('bridged text sent to the model no longer says the current model cannot see images; note parser reads old and new', () => {
  const bridge = require('../core/vision-bridge');
  const t = bridge.bridgedText('看图', [{ file: 'C:/x/a.png', text: '一张图' }], 'Qwen3.6-27B-CodeAgent-VL');
  assert.doesNotMatch(t, /不能直接看图/);
  assert.match(bridge.bridgedNote(t), /转成文字交给当前模型/);
  assert.match(bridge.bridgedNote('看图\n\n[读图转述] 当前模型不能直接看图，下面是 Qwen3.6-27B-VL 把图片转成的文字，请据此回答'), /Qwen3\.6-27B-VL/);
});

test('DSH cards: the grey line under the user card says the image was described, not "sent as path"', async () => {
  const file = tmpImage();
  setup(fakeClient('描述'));
  const r = await bridge.prepare({ text: file }, { kind: 'deepseek-acp', companyRoute: 'proxy', currentModel: 'deepseek-v4.1-flash-1017' });
  assert.equal(bridge.bridgedNote(r.text), r.note);
  assert.equal(bridge.bridgedNote('普通消息 ' + file), '');
});
