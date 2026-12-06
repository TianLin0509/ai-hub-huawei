'use strict';
// 黄区 API 用户验收的小问题回归：设置页写实际生效的接口与来源；登录 / 密钥失效给两种入口；待回复复核当天没取数时先按需取数；
// 提醒没给时间时确认卡写清「会马上提醒」，工具说明要求有时间必须填 at。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('提醒确认卡：没给时间时写明会马上提醒；工具说明要求用户说了时间就填 at', () => {
  const TL = require('../core/company-assistant/toolloop-job');
  assert.match(TL.describeAction('pet_remind', { title: '回复张三' }), /没给时间，执行后会马上提醒/);
  assert.match(TL.describeAction('pet_remind', { title: '回复', at: '2026-12-07T09:00:00' }), /时间 2026-12-07T09:00:00/);
  for (const f of ['core/company-assistant/mcp.js', 'core/company-assistant/pet-mcp.js']) {
    assert.match(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), /用户说了时间[\s\S]{0,60}必须[\s\S]{0,40}填 at/, f);
  }
});

test('待回复复核：当天还没取过 WeLink 时先按需取数，取到后自动复核；取不到给原因', async () => {
  const { CompanyAssistant } = require('../core/company-assistant/service');
  const make = ({ loginAfter }) => {
    const a = Object.create(CompanyAssistant.prototype);
    let snap = null; const calls = [], st = {};
    Object.assign(a, { paused: false, lanes: { brief: { job: null, queue: [] } }, now: () => Date.parse('2026-12-06T10:00:00+08:00'),
      snapshot: () => snap, changed() {}, saveState: patch => Object.assign(st, patch), state: () => st,
      refresh: async ({ priority }) => { calls.push(priority); if (loginAfter) snap = { login: { ok: true }, conversations: [], messages: {} }; },
      settings: () => ({}), doneSet: () => new Set(), judgeSettings: () => ({}), deps: {} });
    return { a, calls, st };
  };
  let { a, calls, st } = make({ loginAfter: true });
  const r = a.startReplyReview('manual');
  assert.equal(r.started, true); assert.equal(r.fetching, true); assert.match(r.reason, /正在取今天的 WeLink 消息/);
  assert.equal(a.replyReviewRunning(), true, '取数期间算在跑，不重复发起');
  await new Promise(res => setTimeout(res, 20));
  assert.deepEqual(calls, ['user']); assert.equal(a.replyReviewFetching, false); assert.equal(st.replyReviewSlot, 'manual', '取到后接着复核');
  ({ a, calls, st } = make({ loginAfter: false }));
  a.startReplyReview('manual');
  await new Promise(res => setTimeout(res, 20));
  assert.match(st.replyReviewError, /没取到今天的 WeLink 消息/);
  assert.equal(st.replyReviewSlot, 'manual', '取不到也记下本时段，界面有终态');
});

test('审查：定时时段取数失败后本时段不再自动重试（不会每分钟后台采集）；手动仍可再点；复核抛错落一句人话', async () => {
  const { CompanyAssistant } = require('../core/company-assistant/service');
  const RR = require('../core/company-assistant/reply-review');
  const a = Object.create(CompanyAssistant.prototype);
  const calls = [], st = {};
  const at = Date.parse('2026-12-06T10:00:00+08:00');
  Object.assign(a, { paused: false, lanes: { brief: { job: null, queue: [] } }, now: () => at, snapshot: () => null, changed() {},
    saveState: patch => Object.assign(st, patch), state: () => st, refresh: async ({ priority }) => { calls.push(priority); }, deps: {} });
  const slot = RR.slotOf(at);
  if (slot) {
    a.maybeReviewReplies(at); await new Promise(r => setTimeout(r, 20));
    a.maybeReviewReplies(at); await new Promise(r => setTimeout(r, 20));
    a.maybeReviewReplies(at); await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(calls, ['background'], '同一时段只取一次');
    assert.equal(st.replyReviewSlot, slot); assert.match(st.replyReviewError, /没取到/);
  }
  calls.length = 0;
  a.startReplyReview('manual'); await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(calls, ['user'], '本人点「立即复核」照样再取');
  // 取到后复核本身抛错：不崩，落一句人话
  const b = Object.create(CompanyAssistant.prototype), st2 = {};
  let n = 0;
  Object.assign(b, { paused: false, lanes: { brief: { job: null, queue: [] } }, now: () => at, changed() {}, saveState: p => Object.assign(st2, p), state: () => st2,
    snapshot: () => (n++ ? { login: { ok: true } } : null), refresh: async () => {}, settings: () => { throw new Error('boom'); }, deps: {} });
  b.startReplyReview('manual'); await new Promise(r => setTimeout(r, 20));
  assert.match(st2.replyReviewError, /复核没开始|稍后再点/);
});

test('设置页「当前」：功能此刻走接口时写接口与来源（部门 API key / 公司模型），不写 CodeAgent', () => {
  const choice = require('../core/feature-agent-choice');
  const rt = require('../core/feature-runtime');
  const orig = rt.resolveRuntime;
  try {
    rt.resolveRuntime = () => ({ mode: 'interface', source: 'gateway', model: 'qwen3.8-27b', chain: [] });
    const row = choice.state('X', { backends: [] }).features.find(f => f.id === 'help');
    assert.equal(row.defaultText, '接口 · 部门 API key · qwen3.8-27b', '手动指定了方式（没有兜底链）只写接口');
    rt.resolveRuntime = () => ({ mode: 'print', source: 'company', model: '', chain: [] });
    assert.doesNotMatch(choice.state('X', { backends: [] }).features.find(f => f.id === 'help').defaultText, /接口/);
  } finally { rt.resolveRuntime = orig; }
});

test('问问 Hub 登录或密钥失效：报错旁给「登录 CodeAgent」和「配置部门 API 密钥」两个入口；运行时提示两种做法', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'help-ask-ui.js'), 'utf8');
  assert.match(ui, /item\.needLogin = !!r\?\.needLogin/);
  assert.match(ui, /配置部门 API 密钥/);
  assert.match(require('../core/feature-runtime').classifyFailure(401).message, /部门 API 密钥/);
});

test('助理引导页：有部门 API key、没装 CodeAgent 时不提示「装好 CodeAgent 才能提问」', () => {
  const { CompanyAssistant } = require('../core/company-assistant/service');
  const a = Object.create(CompanyAssistant.prototype);
  Object.assign(a, { now: () => 1, deps: { dataDir: 'X', featureRuntime: { resolveRuntime: () => ({ mode: 'toolloop', source: 'gateway', model: '', chain: [] }) } } });
  assert.deepEqual(a.interfaceRoute(), { source: 'gateway', label: '部门 API key' });
  const b = Object.create(CompanyAssistant.prototype);
  Object.assign(b, { now: () => 1, deps: { dataDir: 'X', featureRuntime: null } });
  assert.equal(b.interfaceRoute(), null, '没注入运行时照旧');
  const page = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-assistant-page.js'), 'utf8');
  assert.match(page, /const noEngine = \(\) => codeagentPref\.detectedInstalled\(\) === false && !data\?\.answerRoute && !data\?\.interfaceRoute;/);
  assert.match(page, /<p class="ca-note">\$\{codeagentPref\.detectedInstalled\(\) === false && !data\.answerRoute && !data\.interfaceRoute \?/);
});

test('5.6.241 用户反馈：问问 Hub 默认写真实首选「接口 · 来源 · 模型；失败时改用 X」；公司目标兜底 CodeAgent 优先', () => {
  const choice = require('../core/feature-agent-choice');
  const rt = require('../core/feature-runtime');
  const dist = require('../core/distribution');
  const { preferredOrder } = require('../core/help-ask/engine');
  assert.deepEqual(preferredOrder({ env: {}, edition: 'public', company: true }), ['codeagent', 'claude', 'codex']);
  assert.deepEqual(preferredOrder({ env: {}, edition: 'public' }), ['claude', 'codex', 'codeagent']);
  assert.deepEqual(preferredOrder({ env: {}, edition: 'public', company: true, preferred: 'claude' }), ['claude', 'codeagent', 'codex'], '用户选过的照旧');
  const orig = rt.resolveRuntime;
  const backends = [{ kind: 'codeagent', label: 'CodeAgent', available: true, models: [] }, { kind: 'claude', label: 'Claude Code', available: true, harness: true, models: [] }];
  try {
    rt.resolveRuntime = () => ({ mode: 'interface', source: 'company', model: 'Glm-5.3', chain: ['print'] });
    const help = choice.state('X', { backends }).features.find(f => f.id === 'help').defaultText;
    assert.match(help, /^接口 · 公司模型 · Glm-5\.3；失败时改用 /);
    if (dist.target === 'company') assert.match(help, /失败时改用 CodeAgent/, '公司目标兜底写 CodeAgent，不写 Claude Code');
    // 其他行（写死「CodeAgent · 模型」的助理 / 文字任务）接口为首选时同样如实显示
    rt.resolveRuntime = () => ({ mode: 'toolloop', source: 'gateway', model: 'qwen3.8-27b', chain: ['card', 'pty'] });
    for (const id of ['assistant', 'text', 'ppt', 'forum']) assert.match(choice.state('X', { backends }).features.find(f => f.id === id).defaultText, /^接口 · 部门 API key · qwen3\.8-27b；失败时改用 CodeAgent/, id);
  } finally { rt.resolveRuntime = orig; }
  const svc = require('fs').readFileSync(require('path').join(__dirname, '..', 'main', 'help-ask-service.js'), 'utf8');
  assert.match(svc, /company: !!\(distribution && distribution\.target === 'company'\)/);
});
