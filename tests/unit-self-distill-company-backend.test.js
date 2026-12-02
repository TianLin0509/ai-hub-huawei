'use strict';
// 蒸馏自己 · 公司版 model-failed 秒失败回归（2026-11-30）：
//   根因——callModel 不分后端调 assertExternalAiAllowed，公司版连 CodeAgent 也被拦，异常又被 catch 吞成 model-failed；
//   修复——公司版只放行 CodeAgent（含 Lite），失败原因脱敏成一行（≤120 字）进诊断日志、审计和画像 noteDetail。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const SD = require('../core/self-distill');
const policy = require('../core/company-ai-policy');
const { createSelfDistillService } = require('../main/self-distill-service');

const NOW = Date.UTC(2026, 10, 30, 4, 0);
const MINE = ['行', '好嘞', '我看下', '仿真结果出来了吗', '这个调度方案再对一下', '这周把仿真的结果整理成一页发给大家', '好嘞', '行'];
const GOOD = JSON.stringify({ tone: ['先给判断'], examples: [{ cat: 'chat', text: '周末去哪玩' }] });

function assistant() {
  const rows = [];
  for (let i = 0; i < 40; i += 1) {
    const t = NOW - (i + 1) * 3 * 3600000;
    rows.push({ id: 'a' + i, at: t, a: 'u1', t: '别人的话' + i });
    rows.push({ id: 'b' + i, at: t + 120000, a: 'me', m: 1, t: MINE[i % MINE.length], ct: 'TEXT' });
  }
  return {
    dir: fs.mkdtempSync(path.join(os.tmpdir(), 'sd-co-a-')),
    snapshot: () => ({ login: { ok: true, uid: 'me' }, conversations: [], messages: {} }),
    archive: {
      owner: () => 'me',
      status: () => ({ available: true, messages: 99 }),
      loadIndex: () => ({ convs: { u1: { name: '张三' } }, names: { u1: '张三' } }),
      read: () => rows.slice(),
    },
  };
}
// 不注入 runModel：走真实 callModel（公司策略 → feature-agent-run），只把最底层的运行函数换成假的。
function setup({ backend = { kind: 'codeagent', model: 'm' }, companyOnly = true, feature } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-co-'));
  const calls = [], warns = [];
  const svc = createSelfDistillService({
    dataDir, now: () => NOW, getAssistant: assistant, sendToRenderer: () => {},
    resolveBackend: () => backend, findCommand: () => '', companyOnly,
    runFeature: async (run, prompt, opts) => { calls.push({ run, opts }); return feature ? feature(run, prompt) : GOOD; },
    logger: { warn: (...a) => warns.push(a.join(' ')) },
  });
  const audit = () => fs.readFileSync(path.join(svc.store.dirOf('me'), 'audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  return { svc, calls, warns, audit };
}

test('公司版放行 CodeAgent（含 Lite），其余后端照旧拦；非公司版不拦', () => {
  assert.equal(policy.featureKindAllowed('codeagent', true), true);
  assert.equal(policy.featureKindAllowed('codeagent-lite', true), true);
  for (const k of ['claude', 'codex', 'deepseek-acp', '', undefined]) assert.equal(policy.featureKindAllowed(k, true), false, String(k));
  for (const k of ['claude', 'codex', 'codeagent']) assert.equal(policy.featureKindAllowed(k, false), true, k);
  assert.doesNotThrow(() => policy.assertFeatureKindAllowed('codeagent', true));
  assert.throws(() => policy.assertFeatureKindAllowed('claude', true), /只使用 CodeAgent/);
});

test('根因回归：公司版选 CodeAgent 能真正调到模型，不再秒回 model-failed', async () => {
  for (const sel of [{ kind: 'codeagent', model: 'm' }, { kind: 'codeagent-lite', model: '' }]) {
    const { svc, calls, audit } = setup({ backend: sel });
    svc.run({}); await svc.lastJob;
    const p = svc.status().portrait;
    assert.equal(calls.length, 1, `${sel.kind} 应调到模型`);
    assert.equal(calls[0].run.kind, 'codeagent');
    assert.equal(calls[0].opts.crew, true);
    assert.equal(p.noteCode, '');
    assert.equal(p.noteDetail, '');
    assert.ok(p.speak.tone.some(t => t.text === '先给判断'));
    assert.equal(audit()[0].reason, undefined, '成功时审计不带 reason');
  }
});

test('公司版选了 Claude（部门 key）：仍拦，原因按固定分类写进详情、审计和诊断日志', async () => {
  const { svc, calls, warns, audit } = setup({ backend: { kind: 'api-gateway', model: 'x' } });
  svc.run({}); await svc.lastJob;
  const p = svc.status().portrait;
  assert.equal(calls.length, 0);
  assert.equal(p.noteCode, 'model-failed');
  assert.equal(p.note, SD.noteOf('model-failed'), '界面那句人话不变');
  assert.equal(p.noteDetail, '公司版策略拦下了所选后端');
  assert.equal(audit()[0].reason, '公司版策略拦下了所选后端');
  assert.ok(warns.some(w => /model-failed/.test(w) && /策略拦下/.test(w)), warns.join('|'));
});

test('失败原因只落固定分类：密钥、口令、用户目录、人名、原话一律不进画像、审计和日志', async () => {
  const home = os.homedir();
  const msgs = [
    `所选模型未能回答：API Error 401
  at ${home}\AppData\codeagent.bat CODEAGENT3_X_AUTH_TOKEN=a1b2c3d4e5f6g7h8 密码=hunter2 口令：s3cret`,
    'stderr: 这周找张三把仿真的结果整理成一页发给大家',
  ];
  for (const msg of msgs) {
    const { svc, audit, warns } = setup({ feature: async () => { throw new Error(msg); } });
    svc.run({}); await svc.lastJob;
    const p = svc.status().portrait;
    assert.equal(p.noteCode, 'model-failed');
    const disk = JSON.stringify(p) + JSON.stringify(audit()) + warns.join('|');
    for (const secret of ['a1b2c3d4e5f6g7h8', 'hunter2', 's3cret', home, '张三', '整理成一页']) assert.ok(!disk.includes(secret), `${secret} 不该落盘`);
    // 指定模型失败会再用默认模型试一次（Issue #48），详情是两段固定说法拼起来的。
    const parts = p.noteDetail.split(/；改用 CodeAgent 默认模型也没成功（|）$/).filter(Boolean);
    assert.ok(parts.length && parts.every(x => ['模型进程报错或没有回答', '其他错误'].includes(x)), p.noteDetail);
  }
});

test('常见失败各有固定说法', () => {
  const cases = [
    [new Error('所选后端当前不可用，请恢复默认'), '没找到所选模型的命令行程序'],
    [new Error('当前 CodeAgent 不支持团队来信的精简隔离模式'), '当前 CodeAgent 版本不支持所需参数'],
    [Object.assign(new Error('所选模型回答超时'), { timedOut: true }), '模型回答超时'],
    [Object.assign(new Error('x'), { channelDown: true }), 'CodeAgent 通道调不通'],
    [new TypeError('boom secret=1'), '其他错误（TypeError）'],
  ];
  for (const [e, want] of cases) assert.equal(SD.failDetail(e), want);
});

test('featureKindAllowed 只认布尔注入：被 filter 当下标传进来不会放行别的后端', () => {
  const policy = require('../core/company-ai-policy');
  assert.equal(policy.featureKindAllowed('claude', false), true);
  assert.equal(policy.featureKindAllowed('claude', true), false);
  assert.equal(policy.featureKindAllowed('claude', 0), policy.featureKindAllowed('claude'));
});

test('超时仍记 model-timeout，详情是固定说法', async () => {
  const { svc } = setup({ feature: async () => { throw Object.assign(new Error('所选模型回答超时'), { timedOut: true }); } });
  svc.run({}); await svc.lastJob;
  const p = svc.status().portrait;
  assert.equal(p.noteCode, 'model-timeout');
  assert.equal(p.noteDetail, '模型回答超时');
});
