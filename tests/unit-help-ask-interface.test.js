'use strict';
// 问问 Hub 接口化（2026-12-05）：本地选章 ≤15k 字、10 问召回（含 5 句口语）≥9、接口成功不起 CLI、接口失败降一问一答并提示、登录失效直停。
// 运行时（core/feature-runtime）用假实现注入：本文件不打网络、不起进程。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sectionPick = require('../core/help-ask/section-pick');
const { createHelpAskEngine, buildInterfaceMessages, manualFile } = require('../core/help-ask/engine');

const MEMBER = fs.readFileSync(manualFile('member'), 'utf8');
const PUBLIC = fs.readFileSync(manualFile('public'), 'utf8');
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'help-iface-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

// 召回集：前 5 句书面问法，后 5 句口语问法（正确答案所在的块必须被选中）。
const CASES = [
  ['回车键怎么设置成换行', /2\.5 设置里的开关和选项/],
  ['Hub 的日志在哪里看', /Hub 日志在哪/],
  ['API 网关的 key 怎么获取', /API网关key怎么获取/],
  ['会议 AI 默认用哪个模型', /会议 AI 默认模型/],
  ['可选功能在哪里打开', /2\.6 可选功能/],
  ['装完点开黑乎乎的啥也没有咋办', /窗口全黑/],
  ['我想把数据挪到D盘行不行', /数据目录能否迁到其他盘|工作目录改到 D 盘/],
  ['分身咋只看几个重要的群', /只盯几个重要的群|分身只盯选中的群/],
  ['点了更新半天没动静', /立即安装」没反应|增量更新失败/],
  ['下班后自己的电脑能装这个吗', /个人电脑能不能用/],
];

test('选章：每问 ≤15000 字，10 问（含 5 句口语）召回 ≥9', () => {
  let hit = 0;
  for (const [q, re] of CASES) {
    const r = sectionPick.pick(MEMBER, q);
    assert.ok(r.chars <= 15000, `${q}: ${r.chars} 字`);
    assert.ok(r.total > 50000, '整本说明书本来超过 5 万字');
    if (r.picked.some(t => re.test(t))) hit++;
  }
  assert.ok(hit >= 9, `召回 ${hit}/10`);
});

test('选章：公开版说明书同样 ≤15000 字并带上界面地图与「能答什么」', () => {
  const r = sectionPick.pick(PUBLIC, '怎么切换模型');
  assert.ok(r.chars <= 15000);
  assert.ok(r.picked.some(t => /2\.1/.test(t)) && r.picked.some(t => /^##\s*7\./.test(t)));
});

test('选章：切块把常见问题按 Q 卡拆开，标题与「也有人这么问」加倍计分', () => {
  const chunks = sectionPick.chunk(MEMBER);
  assert.ok(chunks.filter(c => /^Q：/.test(c.title)).length >= 100);
  assert.ok(chunks.every(c => c.text.length < 6000), '没有吃光预算的超大块');
  assert.ok(sectionPick.indexHints('可选功能在哪').length >= 1, '界面索引能给出入口提示');
});

test('接口提问：系统提示是答疑规则，用户消息只带节选，追问带历史', () => {
  const b = buildInterfaceMessages({ manual: MEMBER, question: 'Hub 日志在哪', history: [{ q: '配置存在哪', a: '在数据目录' }] });
  assert.match(b.system, /答疑助手/); assert.match(b.system, /节选/);
  assert.equal(b.messages.length, 3);
  assert.deepEqual(b.messages.slice(0, 2).map(m => m.role), ['user', 'assistant']);
  const user = b.messages[2].content;
  assert.ok(user.length < 17000, `用户消息 ${user.length} 字`);
  assert.match(user, /【用户问题】\nHub 日志在哪/);
  assert.ok(!user.includes('### v5.6.187') || b.picked.includes('### v5.6.187（2026-12-02）'));
});

// 假运行时：resolveRuntime 给 interface；runFeature 按 interface → print 兜底（auth 直停），与契约一致。
function fakeRuntime({ interfaceResult, mode = 'interface' } = {}) {
  const calls = [];
  return {
    calls,
    resolveRuntime: () => ({ feature: 'help', mode, source: 'company', model: 'GLM-5.2-WX', chain: ['print'], manual: false }),
    runInterface: async o => { calls.push(o); return typeof interfaceResult === 'function' ? interfaceResult(o) : interfaceResult; },
    runFeature: async ({ runners, onNotice }) => {
      const r = await runners.interface({ mode: 'interface', source: 'company', model: 'GLM-5.2-WX' });
      if (r.ok) return { ...r, mode: 'interface', notices: [] };
      if (!r.failure.fallback) return { ...r, mode: 'interface', notices: [] };
      const n = { mode: 'print', from: 'interface', reason: r.failure.message, text: `已改用一问一答，原因：${r.failure.message}` };
      onNotice && onNotice(n);
      return { ...(await runners.print({ mode: 'print' })), mode: 'print', notices: [n] };
    },
  };
}
function engineWith(t, runtime, { cliAnswer = '旧路径答案' } = {}) {
  const dataDir = tmp(t), spawned = [];
  const engine = createHelpAskEngine({
    dataDir, edition: 'member', env: {}, runtime, getConfig: () => ({}),
    findCommand: id => (id === 'codeagent' ? 'C:/fake/codeagent.exe' : null),
    resolveCodeAgent: () => ({ command: 'C:/fake/codeagent.exe' }),
    runOnce: async opts => { spawned.push(opts); if (opts.args.includes('--help')) return { code: 0, stdout: '-p --print --model --tools --output-format' }; return { code: 0, stdout: JSON.stringify({ type: 'result', result: cliAnswer }) }; },
  });
  return { engine, spawned };
}

test('接口成功：一次请求作答，不起任何 CLI 进程；界面显示用公司模型接口', async t => {
  const rt = fakeRuntime({ interfaceResult: { ok: true, text: '设置菜单 →「⚙️ 设置」→「回车键」', model: 'GLM-5.2-WX', ms: 3000 } });
  const { engine, spawned } = engineWith(t, rt);
  const r = await engine.ask({ question: '回车键怎么设置成换行' });
  assert.equal(r.ok, true); assert.equal(r.mode, 'interface'); assert.match(r.answer, /回车键/);
  assert.equal(spawned.length, 0, '接口模式不起进程');
  assert.equal(rt.calls.length, 1); assert.equal(rt.calls[0].feature, 'help');
  assert.ok(rt.calls[0].messages.at(-1).content.length < 17000);
  assert.ok(r.picked.length > 3);
  assert.equal(engine.state().engineLabel, '公司模型接口');
});

test('接口失败（代理没起来）：降到一问一答，用整本说明书作答，并显示「已改用…原因…」', async t => {
  const rt = fakeRuntime({ interfaceResult: { ok: false, failure: { kind: 'proxy', fallback: true, message: '本机模型代理暂时连不上' } } });
  const { engine, spawned } = engineWith(t, rt);
  const r = await engine.ask({ question: 'Hub 日志在哪' });
  assert.equal(r.ok, true); assert.equal(r.mode, 'print'); assert.equal(r.answer, '旧路径答案');
  assert.match(r.warning, /已改用一问一答，原因：本机模型代理暂时连不上/);
  assert.ok(spawned.some(o => String(o.input || '').includes('【使用说明书开始】')), '兜底仍用整本说明书');
});

test('登录失效（401）：直停，不连环降级，提示重新登录', async t => {
  const rt = fakeRuntime({ interfaceResult: { ok: false, failure: { kind: 'auth', fallback: false, message: 'CodeAgent 登录已失效，请重新登录 CodeAgent 后再试' } } });
  const { engine, spawned } = engineWith(t, rt);
  const r = await engine.ask({ question: 'Hub 日志在哪' });
  assert.equal(r.ok, false); assert.equal(r.needLogin, true); assert.match(r.error, /重新登录/);
  assert.equal(spawned.length, 0);
});

test('运行时选了一问一答（用户手动指定）或运行时模块不在：走原路径', async t => {
  const rt = fakeRuntime({ mode: 'print' });
  const { engine, spawned } = engineWith(t, rt);
  const r = await engine.ask({ question: 'Hub 日志在哪' });
  assert.equal(r.ok, true); assert.equal(r.answer, '旧路径答案'); assert.equal(rt.calls.length, 0); assert.ok(spawned.length > 0);
});

test('面板右上角路线（5.6.241 用户反馈）：首选接口写「公司模型接口」悬停写失败时改用谁；降级后写「已改用 X」并给改回；没接口写引擎名', async t => {
  const rt = fakeRuntime({ interfaceResult: { ok: true, text: '答', model: 'GLM-5.2-WX' } });
  let { engine } = engineWith(t, rt);
  let st = engine.state();
  assert.equal(st.route.label, '公司模型接口'); assert.match(st.route.title, /失败时改用 CodeAgent/); assert.ok(!st.route.revert);
  const r = await engine.ask({ question: 'Hub 日志在哪' });
  assert.equal(r.engineLabel, '公司模型接口', '每条回答下的小字写接口来源');
  // 接口刚失败、30 分钟内先用一问一答
  const down = { ...fakeRuntime({ mode: 'print' }), downgraded: () => ({ mode: 'print', reason: '本机模型代理暂时连不上' }) };
  ({ engine } = engineWith(t, down));
  st = engine.state();
  assert.equal(st.route.label, '已改用 CodeAgent'); assert.equal(st.route.revert, true); assert.match(st.route.title, /代理暂时连不上/);
  // 手动选了一问一答（没有降级标记）
  ({ engine } = engineWith(t, { ...fakeRuntime({ mode: 'print' }), downgraded: () => null }));
  st = engine.state();
  assert.equal(st.route.label, 'CodeAgent'); assert.ok(!st.route.revert);
  // 部门 API key 来源
  ({ engine } = engineWith(t, { ...rt, resolveRuntime: () => ({ feature: 'help', mode: 'interface', source: 'gateway', model: 'q', chain: ['print'] }) }));
  assert.equal(engine.state().route.label, '部门 API key 接口');
});

test('面板：副标题固定短句不拼引擎名；路线交给 ⚙ 入口按钮显示；降级时「改回」点了立刻变「改回中…」再刷新', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'help-ask-ui.js'), 'utf8');
  assert.match(src, /subtitle\.textContent = '照说明书回答 · 只读'/);
  assert.doesNotMatch(src, /照《使用说明书》回答 · 用 \$\{/);
  assert.match(src, /revertBtn\.textContent = '改回中…'/);
  assert.match(src, /invoke\('feature-runtime:revert', \{ feature: 'help' \}\)/);
  const fa = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'feature-agent-settings.js'), 'utf8');
  assert.match(fa, /head\.dataset\.routeLabel \? \{ label: head\.dataset\.routeLabel/);
});
