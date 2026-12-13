'use strict';
// 防回归闸门（2026-12-06 用户要求「确保用户拿到后一定走上预期的路」）：三种用户画像 × 每个接口化功能，
// 断言运行时首选路线（resolveRuntime）、设置页默认文案、问问 Hub 面板右上角路线都等于方案表。任何一项偏离即失败。
//   ① 已登录 CodeAgent 的公司用户：接口（公司模型），失败改用 CodeAgent 原路径
//   ② 只有部门 API 密钥的公司用户：接口（部门 API key），失败改用原路径
//   ③ 两样都没有：不走接口，直接从原路径（一问一答 / 卡片）起
// 方案表写死在这里，不从 catalog 推导：有人改了功能目录的默认链，这里就会失败，逼着同时改方案和这张表。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 方案表：运行时功能 → [有来源时的首选, 没有来源时的首选]
const PLAN = {
  help: ['interface', 'print'],              // 问问 Hub
  desk: ['toolloop', 'card'],                // 电脑助理
  phone: ['toolloop', 'card'],               // 手机助理
  brief: ['interface', 'card'],              // 每日简报
  replyReview: ['interface', 'print'],       // 待回复复核
  text: ['interface', 'print'],              // 文字任务（草稿 / 晴雨表 / 人物卡 / 网页文字）
  forum: ['interface', 'print'],             // 论坛热帖汇总
  progress: ['interface', 'print'],          // 进展卡摘要（公司版另需在设置里开启，见下）
  crewAnswer: ['interface', 'print'],        // 团队来信
  distill: ['interface', 'print'],           // 蒸馏自己
  pptMap: ['interface', 'print'],            // PPT 库地图
  meetingAsk: ['card', 'card'],              // 会中「问一下」（2026-12-12 与会议理解同链；只有部门 API 的人由 meeting.js 判定走接口）
  meetingUnderstand: ['card', 'card'],       // 会议理解（2026-12-12 卡片在前；只有部门 API 的人由 meeting.js 改走接口）
  teamFocus: ['interface', 'card'],          // 团队关注分析
  avatar: ['interface', 'card'],             // 数字分身
  pptFind: ['toolloop', 'card'],             // PPT 找页
  pptMake: ['toolloop', 'card'],             // PPT 做页
};
const MEETING_CHAIN = new Set(['meetingAsk', 'meetingUnderstand']);
// 设置页「功能使用的 Agent」里挂了运行时功能的行（会议行写「会议所选」，单独断言）。
const ROWS = ['help', 'assistant', 'text', 'forum', 'crew', 'distill', 'pptMap', 'avatar', 'ppt', 'pptMake'];

const PROFILES = [
  { name: '①CodeAgent 公司用户', avail: { company: true, gateway: false }, source: 'company', ifaceText: '接口 · 公司模型 · ', panel: '公司模型接口',
    backends: [{ kind: 'codeagent', label: 'CodeAgent', available: true, models: [] }], cli: { codeagent: 'C:/fake/codeagent.exe' } },
  { name: '②部门 API key 用户', avail: { company: false, gateway: true }, source: 'gateway', ifaceText: '接口 · 部门 API key · ', panel: '部门 API key 接口',
    backends: [{ kind: 'codeagent', label: 'CodeAgent', available: false, reason: '本机没有 CodeAgent', models: [] },
      { kind: 'api-gateway', label: '部门 API key', available: true, defaultModel: 'gw-model', models: [{ id: 'gw-model' }] }], cli: {} },
  { name: '③都没有', avail: { company: false, gateway: false }, source: null, ifaceText: null, panel: null,
    backends: [{ kind: 'codeagent', label: 'CodeAgent', available: false, reason: '本机没有 CodeAgent', models: [] }], cli: {} },
];

const rt = require('../core/feature-runtime');
const choice = require('../core/feature-agent-choice');
const cfg = require('../core/company-api-config');

function withProfile(t, p) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-gate-'));
  // 只换掉「是不是公司版 / 有没有 CodeAgent / 有没有部门 key」三个探测点，运行时与设置页的判定逻辑都用真的。
  const gw = require('../core/assistant-gateway-route'), api = require('../core/api-gateway');
  const orig = { isCompany: cfg.isCompany, missing: gw.codeagentMissing, configured: api.configured };
  cfg.isCompany = () => true;
  gw.codeagentMissing = () => !p.avail.company;
  api.configured = () => p.avail.gateway;
  for (const id of Object.keys(PLAN)) rt.revert(id);
  t.after(() => { Object.assign(cfg, { isCompany: orig.isCompany }); gw.codeagentMissing = orig.missing; api.configured = orig.configured; fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

for (const p of PROFILES) {
  test(`路线闸门 ${p.name}：每个功能的运行时首选路线等于方案表`, t => {
    const dir = withProfile(t, p);
    for (const [id, [withSource, without]] of Object.entries(PLAN)) {
      const plan = rt.resolveRuntime(id, { dataDir: dir });
      assert.equal(plan.mode, p.source ? withSource : without, `${id} 首选方式`);
      assert.equal(plan.source, p.source, `${id} 模型来源`);
      assert.equal(plan.manual, false, `${id} 没手动指定方式`);
      if (p.source) assert.ok(plan.chain.length > 0, `${id} 接口失败有兜底`);
      // 会议两项（2026-12-12 r1）：链是「卡片 → 终端 → 接口」（catalog.js），卡片、终端都不行时才用接口兜底。
      if (MEETING_CHAIN.has(id)) assert.deepEqual(plan.chain.filter(m => m !== plan.mode), ['pty', ...(p.source ? ['interface'] : [])].filter(m => m !== plan.mode), `${id} 兜底链：卡片 → 终端 → 接口（没有接口来源时只到终端）`);
      else assert.ok(plan.chain.every(m => !['interface', 'toolloop'].includes(m)) || id === 'avatar' || id === 'brief', `${id} 兜底链只剩原路径`);
    }
  });

  test(`路线闸门 ${p.name}：设置页默认文案写的就是首选路线`, t => {
    const dir = withProfile(t, p);
    const st = choice.state(dir, { backends: p.backends });
    for (const id of ROWS) {
      const row = st.features.find(f => f.id === id);
      assert.ok(row, id);
      if (p.ifaceText) {
        assert.ok(row.defaultText.startsWith(p.ifaceText), `${id}：${row.defaultText}`);
        assert.match(row.defaultText, /；失败时改用 /, `${id} 写明失败时改用谁`);
      } else assert.doesNotMatch(row.defaultText, /^接口/, `${id}：${row.defaultText}`);
    }
    // 公司版进展卡：没在设置里开启时不代写（main/progress-card-service.js），也不显示成接口
    assert.equal(st.features.find(f => f.id === 'progress').defaultText, '不自动代写 · 选一个后端或方式即开启');
    assert.doesNotMatch(st.features.find(f => f.id === 'meeting').defaultText, /^接口/, '会议行写会议所选');
  });

  test(`路线闸门 ${p.name}：问问 Hub 面板右上角写首选路线`, t => {
    const dir = withProfile(t, p);
    const { createHelpAskEngine } = require('../core/help-ask/engine');
    const engine = createHelpAskEngine({ dataDir: dir, edition: 'member', company: true, env: {}, runtime: () => rt, getConfig: () => ({}),
      findCommand: id => p.cli[id] || null, resolveCodeAgent: () => ({ command: p.cli.codeagent || '' }), runOnce: async () => { throw new Error('不该起进程'); } });
    const st = engine.state();
    if (p.panel) {
      assert.equal(st.mode, 'interface');
      assert.equal(st.route.label, p.panel);
      assert.match(st.route.title, /失败时改用/);
    } else {
      assert.notEqual(st.mode, 'interface');
      assert.ok(!st.route || !/接口/.test(st.route.label), '没有来源时不显示接口');
    }
  });
}

// 各功能「⚙」入口按钮（renderer/feature-agent-settings.js entries + 设置页的行）：主进程每行附带的 route 与运行时首选一致。
// 行 → 入口代表的运行时功能（助理入口看电脑助理，PPT 入口看找页）。会议行按本场所选引擎走，不在这里算（route 为空）。
const ENTRY = { help: 'help', assistant: 'desk', ppt: 'pptFind', pptMap: 'pptMap', pptMake: 'pptMake', avatar: 'avatar', forum: 'forum', text: 'text', crew: 'crewAnswer', distill: 'distill' };
const MODE_TEXT = { print: '一问一答', card: '卡片', pty: '终端' };
for (const p of PROFILES) {
  test(`路线闸门 ${p.name}：各功能「⚙」入口写实际路线`, t => {
    const dir = withProfile(t, p);
    const st = choice.state(dir, { backends: p.backends });
    const row = id => st.features.find(f => f.id === id);
    for (const [id, fid] of Object.entries(ENTRY)) {
      const route = row(id).route;
      assert.ok(route, `${id} 有路线`);
      if (p.panel) {
        assert.equal(route.label, p.panel, `${id}：${route.label}`);
        assert.match(route.title, /^先用.+；失败时改用 .+ · (一问一答|卡片|终端)$/, `${id}：${route.title}`);
      } else {
        assert.doesNotMatch(route.label, /接口/, `${id}：${route.label}`);
        assert.ok(route.label.endsWith(' · ' + MODE_TEXT[PLAN[fid][1]]), `${id}：${route.label}`);
      }
      assert.ok(!route.revert, `${id} 没降级`);
    }
    assert.equal(row('progress').route.label, '未开启自动代写');
    assert.equal(row('meeting').route, null, '会议行按本场所选引擎，不在入口算');
    assert.equal(row('pptImgtext').route, null, '图转字没有接口化，照旧写所选后端');
  });
}

test('路线闸门：降级中写「已改用 X」+ 改回（带要清的功能）；手动指定方式照实写、不写失败时改用', t => {
  const dir = withProfile(t, PROFILES[0]);
  const backends = PROFILES[0].backends;
  rt.noteDowngrade('forum', 'print', 'interface', '模型服务繁忙');
  t.after(() => rt.revert('forum'));
  let f = choice.state(dir, { backends }).features.find(x => x.id === 'forum');
  assert.equal(f.route.label, '已改用 CodeAgent · 一问一答'); assert.equal(f.route.revert, true); assert.deepEqual(f.route.features, ['forum']);
  assert.match(f.route.title, /模型服务繁忙/);
  rt.revert('forum');
  assert.equal(choice.state(dir, { backends }).features.find(x => x.id === 'forum').route.label, '公司模型接口', '改回后回到接口');
  const routes = require('../core/codeagent-assistant-route');
  routes.setFeatureMode(dir, 'text', 'card');
  f = choice.state(dir, { backends }).features.find(x => x.id === 'text');
  assert.equal(f.route.label, 'CodeAgent · 卡片'); assert.doesNotMatch(f.route.title, /失败时改用/);
  routes.setFeatureMode(dir, 'text', 'interface');
  f = choice.state(dir, { backends }).features.find(x => x.id === 'text');
  assert.equal(f.route.label, '公司模型接口'); assert.doesNotMatch(f.route.title, /失败时改用/, '手动指定接口：失败不自动换');
  routes.setFeatureMode(dir, 'progress', 'interface');
  assert.equal(choice.state(dir, { backends }).features.find(x => x.id === 'progress').route.label, '公司模型接口', '进展卡开启后写接口');
});

test('入口按钮：问问 Hub 面板自报路线优先，其余用主进程 route；降级时入口旁「改回」点下立刻「改回中…」、失败「重试改回」', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'feature-agent-settings.js'), 'utf8');
  assert.match(src, /head\.dataset\.routeLabel \? \{[^}]*panel: true \} : f\?\.route \|\| null/);
  assert.match(src, /back\.textContent = '改回中…'/);
  assert.match(src, /back\.textContent = '重试改回'/);
  assert.match(src, /reloadedAt = 0; reloadSoon\(\); \/\/ 刚降级/);
});

// 数字分身「试答」（2026-12-06 黄区实机诊断）：和正式起草同一条运行时分支，三画像下实际路线 = 方案表 avatar 行；
// 路线写进试答结果（界面小字）。用真的 resolveRuntime，只把接口请求换成本地假回答（不打网络）。
for (const p of PROFILES) {
  test(`路线闸门 ${p.name}：分身试答按方案表走（${p.source ? '接口，不开会话' : '分身会话'}）`, async t => {
    const dir = withProfile(t, p);
    const { FleetService } = require('../core/avatar/fleet');
    const F = require('../core/avatar/fleet-rules');
    const NOW = Date.UTC(2026, 11, 6), creates = [], finals = new Map(), sessions = new Map();
    const fake = { ...rt, resolveRuntime: (id, o = {}) => rt.resolveRuntime(id, { ...o, dataDir: dir }),
      runInterface: async o => { const id = JSON.parse(o.messages[0].content.slice(o.messages[0].content.indexOf('{'))).items[0].id;
        return { ok: true, model: 'm', text: JSON.stringify([{ id, action: 'draft', reply: '接口答的', confidence: 80, basis: '说明' }]) }; } };
    const assistant = { settings: () => ({}), snapshot: () => ({ at: NOW, login: { ok: true, uid: 'o' }, conversations: [], messages: {} }),
      auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'o' } }) }, archive: { owner: () => 'o', loadIndex: () => ({ names: {} }), read: () => [] } };
    const f = new FleetService({ dataDir: dir, getAssistant: () => assistant, noTimer: true, pollMs: 1, now: () => NOW, featureRuntime: fake,
      listBackends: () => ({ rows: [{ id: 'personal', usable: true, label: '个人账号', models: ['m'], defaultModel: 'm' }] }),
      createSession: async (kind, opts) => { creates.push(opts.id); sessions.set(opts.id, { ...opts, kind, status: 'idle' }); return { id: opts.id }; },
      getSession: id => sessions.get(id), closeSession: async id => { sessions.delete(id); },
      sendPrompt: async (id, prompt) => { const meta = sessions.get(id), file = /再处理 (task-[\w-]+\.json)/.exec(prompt)[1];
        const item = JSON.parse(fs.readFileSync(path.join(meta.cwd, file), 'utf8')).items[0], marker = /\[分身回执:[^\]]+\]/.exec(prompt)[0];
        finals.set(id, { text: JSON.stringify([{ id: item.id, action: 'draft', reply: '会话答的', confidence: 80, basis: '说明' }]) + '\n' + marker }); return { ok: true }; },
      lastFinal: id => finals.get(id) });
    t.after(() => f.close());
    f.owner();
    const av = F.newAvatar({ id: 'av-gate', tpl: 'blank', now: NOW }, { kind: 'all', atOnly: false });
    f.saveFleet('o', { avatars: [av], paused: false });
    const r = await f.runTryout(av.id, { question: '导出格式应该怎么选择？' });
    assert.equal(r.ok, true, r.error);
    if (p.source) {
      assert.equal(creates.length, 0, '有来源：试答不开 CodeAgent 会话');
      assert.ok(r.result.route.startsWith(`接口（${p.source === 'gateway' ? '部门 API key' : '公司模型'}`), r.result.route);
    } else {
      assert.equal(creates.length, 1, '没来源：试答从分身会话起');
      assert.match(r.result.route, /^分身会话/);
    }
  });
}

test('路线闸门：存过外壳选择（问问 Hub 选了 Claude Code · 公司模型）但方式仍先走接口——设置行写「实际：接口 … 失败时改用 Claude Code」，入口写接口', t => {
  const p = PROFILES[0];
  const dir = withProfile(t, p);
  const backends = [...p.backends, { kind: 'claude', label: 'Claude Code', available: true, harness: true,
    models: [{ id: 'GLM-5.2-WX', source: 'company', label: '公司模型 · GLM-5.2-WX' }] }];
  require('../core/codeagent-assistant-route').setFeaturePreference(dir, 'help', { kind: 'claude', source: 'company', model: 'GLM-5.2-WX' });
  const help = choice.state(dir, { backends }).features.find(f => f.id === 'help');
  assert.ok(help.choice, '存过选择');
  assert.equal(rt.resolveRuntime('help', { dataDir: dir }).mode, 'interface', '外壳选择不改变方式');
  assert.match(help.routeText, /^接口 · 公司模型 · .+；失败时改用 Claude Code$/);
  assert.equal(help.route.label, '公司模型接口');
  assert.match(help.route.title, /失败时改用 Claude Code · 一问一答/);
});
