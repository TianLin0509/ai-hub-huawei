'use strict';
// 数字分身 S3 打磨 4 项（v5.6.409）全量回归单测：
// 1. 顶部主栏「我的画像」一级 Tab 承接「蒸馏自己」，去掉右上角 ⋯ 菜单重复入口；
// 2. 左侧栏全部改为内联 SVG 矢量图标（0「群/全」字），群按 ID 稳态柔和底色，长群名中间省略保留尾号并附完整 title；
// 3. 提醒卡去重复 it.why、清洗存量「生效范围」旧提示并更新 fleet-rules 新生成文案，对齐左右状态口径（remind vs draft）；
// 4. 提醒卡「该会话改为仅拟草稿」快捷钮（绝不静默改旧配置、绝不开自动外发）+ 后端 clearReminds 批量清理 ≥2 条（含 248 条）旧提醒且绝不动待审草稿。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const F = require('../core/avatar/fleet-rules');
const { FleetService } = require('../core/avatar/fleet');
const { createAvatarPage } = require('../renderer/avatar-page');
const S3 = require('../renderer/avatar-page-s3');

const ROOT = path.resolve(__dirname, '..');

function fakeDom() {
  const store = new Map();
  const el = tag => {
    const node = {
      tagName: tag.toUpperCase(), hidden: false, style: {}, dataset: {}, children: [], listeners: {}, html: '',
      classList: { set: new Set(), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); }, [Symbol.iterator]() { return this.set.values(); } },
      setAttribute() {}, addEventListener(type, fn) { (node.listeners[type] ||= []).push(fn); },
      querySelectorAll: () => [], querySelector: () => null,
      append(child) { node.children.push(child); }, remove() {},
      getBoundingClientRect: () => ({ width: 0, height: 0, right: 0, bottom: 0 }), contains: () => false,
    };
    Object.defineProperty(node, 'innerHTML', {
      get: () => node.html,
      set: v => { node.html = v; if (/^<div class="avx-root">/.test(v)) node.firstChild = el('div'); },
    });
    return node;
  };
  const body = el('body');
  const localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  };
  return {
    document: { body, createElement: el, getElementById: () => null, activeElement: null },
    window: { innerHeight: 900, localStorage, addEventListener() {}, removeEventListener() {} },
    body,
  };
}

function createS3Harness(initState = {}) {
  const { document, window, body } = fakeDom();
  const ipcCalls = [];
  const state = {
    available: true,
    owner: 'u001',
    login: { ok: true, uid: 'u001' },
    paused: false,
    preflight: { welink: { ok: true, state: 'online' }, agent: { ok: true, label: '内部模型' } },
    avatars: [
      {
        id: 'av1',
        tpl: 'watch',
        name: '我的数字分身',
        enabled: true,
        kind: 'pick',
        action: 'remind',
        atOnly: false,
        targets: [
          { id: 'g1', name: 'AI-Hub-Sample用户交流群1', type: 'group', action: 'remind', autoReply: false },
          { id: 'g2', name: 'AI-Hub-Sample用户交流群2', type: 'group', action: 'remind', autoReply: false },
          { id: 'g3', name: 'AI-Hub-Sample用户交流群3', type: 'group', action: 'draft', autoReply: false },
          { id: 'u2', name: '李明', type: 'user', action: 'draft', autoReply: false },
        ],
        skip: [],
        only: [],
        permissions: F.permissionsOf({}),
        autoSend: { on: false, scope: 'convs', convs: [], ackAt: 0, since: 0 },
        stats: { auto: 0, model: 0 },
        prefix: '我的数字分身',
        hideModel: true,
        tone: '本人原声',
        windowCount: 20,
        schedule: 'all',
        autoLog: [],
        log: [],
        state: { code: 'on', text: '运行中' },
      },
    ],
    items: [],
    targets: {
      owner: 'u001',
      ready: true,
      groups: [
        { id: 'g1', name: 'AI-Hub-Sample用户交流群1' },
        { id: 'g2', name: 'AI-Hub-Sample用户交流群2' },
        { id: 'g3', name: 'AI-Hub-Sample用户交流群3' },
      ],
      people: [{ id: 'u2', name: '李明' }],
      suggested: [],
    },
    ...initState,
  };

  const statusPayload = () => ({
    ok: true,
    available: state.available,
    owner: state.owner,
    login: state.login,
    paused: state.paused,
    preflight: state.preflight,
    avatars: state.avatars,
    items: state.items,
    backends: { rows: [] },
  });

  const ipcRenderer = {
    on() {},
    removeListener() {},
    invoke: async (name, payload = {}) => {
      ipcCalls.push([name, payload]);
      if (name === 'avatar:status' || name === 'avatar:recheck') return statusPayload();
      if (name === 'avatar:targets') return state.targets;
      if (name === 'self-distill:status') return { ok: true, available: true, portrait: null, running: false };
      if (name === 'avatar:update') {
        const av = state.avatars.find(a => a.id === payload.avatarId);
        if (av && payload.patch) Object.assign(av, payload.patch);
        return statusPayload();
      }
      if (name === 'avatar:clear-reminds') {
        const convFilter = String(payload.conv || '').trim();
        let cleared = 0;
        state.items = state.items.filter(it => {
          const match = it.avatarId === payload.avatarId && it.state === 'remind' && (!convFilter || it.conv === convFilter);
          if (match) { cleared += 1; return false; }
          return true;
        });
        return { ...statusPayload(), ok: true, cleared };
      }
      return statusPayload();
    },
  };

  const page = createAvatarPage({ document, window, ipcRenderer });
  const section = () => body.children[0];
  const html = () => section().firstChild.innerHTML;
  const flush = async (n = 10) => { for (let i = 0; i < n; i += 1) await new Promise(r => setTimeout(r, 0)); };
  const clickS3 = async dataset => {
    for (const fn of section().listeners.click) {
      fn({ target: { closest: sel => (sel === '[data-s3]' ? { dataset, disabled: false } : null) } });
    }
    await flush();
  };
  const clickAv = async dataset => {
    for (const fn of section().listeners.click) {
      fn({ target: { closest: sel => (sel === '[data-av]' ? { dataset, disabled: false } : null) } });
    }
    await flush();
  };
  return { page, state, ipcCalls, html, flush, clickS3, clickAv };
}

test('分身资料选取前能看到内置检索格式，已有 Word 文件不再显示成可读文本', async t => {
  const h = createS3Harness();
  t.after(() => h.page.destroy());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-format-'));
  const names = ['职责.DOCX', '交接.MD', '操作.txt', '条目.csv', '配置.json', '事件.log'];
  const sources = names.map(name => ({ type: 'file', path: path.join(dir, name), name }));
  t.after(() => { for (const s of sources) fs.rmSync(s.path, { force: true }); fs.rmdirSync(dir); });
  for (const s of sources) fs.writeFileSync(s.path, '业务资料示例内容 ' + s.name);
  const av = h.state.avatars[0];
  av.sources = sources;
  const knowledge = FleetService.prototype.knowledge.call({ work: () => dir }, h.state.owner, av).join('\n');
  assert.deepEqual(names.filter(name => knowledge.includes(name)), names.slice(1));
  h.page.open();
  await h.flush();
  await h.clickS3({ s3: 'subtab', val: 'ctx' });
  const html = h.html();
  assert.ok(html.includes('MD、TXT、CSV、JSON、LOG') && html.includes('另存为 TXT'));
  assert.ok(html.includes('职责.DOCX') && html.includes('内置检索不支持此格式'));
  assert.ok(html.includes('本地文档 · ' + sources[1].path) && html.includes('data-av="source-del"'));
  assert.equal(h.ipcCalls.some(([op]) => op === 'avatar:update'), false);
});

test('1.1 顶部一级 Tab「我的画像」承接蒸馏自己、去除 ⋯ 菜单重复项与兼容路由（旧码必败）', async () => {
  const h = createS3Harness();
  try {
    h.page.open();
    await h.flush();
    const initHtml = h.html();
    // 顶部主栏包含「我的画像」一级 Tab
    assert.match(initHtml, /data-s3="subtab" data-val="portrait"[^>]*>我的画像</, '顶栏应新增独立一级 Tab「我的画像」');

    // 打开右上角 ⋯ 菜单：不应再挂重复的 self-open 入口
    await h.clickS3({ s3: 'toggle-menu' });
    const menuHtml = h.html();
    const menuBlock = menuHtml.slice(menuHtml.indexOf('class="s3-menu"'));
    assert.doesNotMatch(menuBlock, /data-av="self-open"/, '⋯ 菜单应移除重复的「我的说话画像」入口');

    // 点开「我的画像」一级 Tab：直接渲染蒸馏自己视图（data-self-portrait）并触发 self-distill:status
    await h.clickS3({ s3: 'subtab', val: 'portrait' });
    const portraitHtml = h.html();
    assert.match(portraitHtml, /data-self-portrait/, '「我的画像」Tab 应直接承接蒸馏自己视图');
    assert.ok(h.ipcCalls.some(([ch]) => ch === 'self-distill:status'), '点开「我的画像」应加载本人画像');


    // 兼容路由：在风格定制页点击 data-av="self-open" 直接切到「我的画像」一级 Tab
    await h.clickS3({ s3: 'subtab', val: 'custom' });
    await h.clickAv({ av: 'self-open' });
    assert.match(h.html(), /data-self-portrait/, '兼容路由 self-open 应切入「我的画像」Tab');

  } finally {
    h.page.destroy();
  }
});

test('1.2 左侧栏 SVG 矢量图标（0「群/全」字）、按群稳态底色、长群名中间省略保留尾号（旧码必败）', async () => {
  // 纯函数验证：同名系列群中间省略保留尾号，短名不截断
  assert.equal(typeof S3.middleEllipsis, 'function', '应导出 middleEllipsis 纯函数');
  const d1 = S3.middleEllipsis('AI-Hub-Sample用户交流群1');
  const d2 = S3.middleEllipsis('AI-Hub-Sample用户交流群2');
  const d3 = S3.middleEllipsis('AI-Hub-Sample用户交流群3');
  const d4 = S3.middleEllipsis('AI-Hub-Sample用户交流群4');
  assert.ok(d1.includes('…') && d1.endsWith('1'), `长群名1应中间省略保留尾号: ${d1}`);
  assert.ok(d2.includes('…') && d2.endsWith('2'), `长群名2应中间省略保留尾号: ${d2}`);
  assert.ok(d3.includes('…') && d3.endsWith('3'), `长群名3应中间省略保留尾号: ${d3}`);
  assert.ok(d4.includes('…') && d4.endsWith('4'), `长群名4应中间省略保留尾号: ${d4}`);
  assert.equal(new Set([d1, d2, d3, d4]).size, 4, '4 个同名系列群显示文字必须互不撞脸');
  assert.equal(S3.middleEllipsis('算法架构讨论群'), '算法架构讨论群', '短群名不截断');
  assert.equal(S3.middleEllipsis('王主管'), '王主管', '短联系人名不截断');

  const h = createS3Harness();
  try {
    h.page.open();
    await h.flush();
    const out = h.html();
    // 全部 / 群聊 / 私聊均使用内联 SVG，绝不再出现 >全< 或 >群<
    assert.match(out, /<span class="s3-ava all" data-icon="all"><svg /);
    assert.match(out, /<span class="s3-ava t\d" data-icon="group"><svg /);
    assert.match(out, /<span class="s3-ava t\d" data-icon="user"><svg /);
    assert.doesNotMatch(out, /<span class="s3-ava[^"]*">[群全]<\/span>/, '左侧栏图标绝不再显示圆圈+群/全字');
    // 长群名中间省略且保留完整 title
    assert.ok(out.includes(`title="AI-Hub-Sample用户交流群1">${d1}</b>`), '长群名1应显示中间省略文本并附完整 title');
    assert.ok(out.includes(`title="AI-Hub-Sample用户交流群2">${d2}</b>`), '长群名2应显示中间省略文本并附完整 title');
  } finally {
    h.page.destroy();
  }
});

test('1.3 提醒卡片去重复 it.why、清洗旧版「生效范围」并更新 fleet-rules 新文案、左右状态口径对齐（旧码必败）', async () => {
  // 新生成文案不再含过时「生效范围」
  const applied = F.applyResult(
    { id: 'g1:1', action: 'remind', group: true, level: 2, flags: [] },
    { action: 'remind', why: '群里有人问截止时间', confidence: 0, basis: '', reply: '' },
    { hideModel: true }
  );
  assert.equal(applied.state, 'remind');
  assert.doesNotMatch(applied.why, /生效范围/, 'fleet-rules 新生成提醒文案不得再含旧词「生效范围」');
  assert.match(applied.why, /回复范围/, '新文案应指引到「回复范围」');

  // 清洗存量旧版提醒提示
  assert.equal(
    S3.cleanRemindWhy('有人在群里提问（这里的动作设的是「提醒」，不写草稿；要草稿到「生效范围」把动作改成「起草」）'),
    '有人在群里提问'
  );

  // 场景 A：不在 av.targets 里的历史全 remind 会话，左栏必须标「仅重要提醒」而非误标「仅拟草稿」
  const legacyWhy = '群友咨询排期（这里的动作设的是「提醒」，不写草稿；要草稿到「生效范围」把动作改成「起草」）';
  const h = createS3Harness({
    items: [
      {
        id: 'g_orphan:1', avatarId: 'av1', conv: 'g_orphan', convName: '历史老群', group: true,
        who: '陈工', text: '这个需求什么时候合入？', action: 'remind', state: 'remind', draft: '',
        why: legacyWhy, flags: [], at: Date.now(),
      },
      {
        id: 'g3:1', avatarId: 'av1', conv: 'g3', convName: 'AI-Hub-Sample用户交流群3', group: true,
        who: '李明', text: '旧提醒测试', action: 'remind', state: 'remind', draft: '',
        why: legacyWhy, flags: [], at: Date.now() - 1000,
      },
    ],
  });
  try {
    h.page.open();
    await h.flush();
    const out = h.html();
    // 1) 不含旧词「生效范围」
    assert.doesNotMatch(out, /生效范围/, '页面展示旧历史提醒时必须清洗掉过时的「生效范围」');
    // 2) 原因文案在每张卡片里只出现 1 次，不重复印两遍
    const cardOrphan = out.slice(out.indexOf('data-item-key="av1|g_orphan:1"'), out.indexOf('data-item-key="av1|g3:1"'));
    assert.equal((cardOrphan.match(/群友咨询排期/g) || []).length, 1, '提醒原因在卡片内只能印 1 次，不得标题正文重复印两遍');
    assert.match(cardOrphan, /仅提醒 · 未起草/);
    // 3) 左侧不在 targets 且全为 remind 的会话显示「仅重要提醒」
    const orphanRow = out.slice(out.indexOf('data-id="g_orphan"'), out.indexOf('data-id="g_orphan"') + 420);
    assert.match(orphanRow, /仅重要提醒/, '不在 targets 且全为 remind 的会话左栏须显示「仅重要提醒」');
    assert.doesNotMatch(orphanRow, /仅拟草稿/);
    // 4) g3 在 targets 中已改为 draft，旧提醒卡片须明确标注「当时设为仅提醒（现已改为仅拟草稿）」且不显示切换按钮
    const cardG3 = out.slice(out.indexOf('data-item-key="av1|g3:1"'));
    assert.match(cardG3, /当时设为仅提醒（现已改为仅拟草稿）/, '会话已改为仅拟草稿时，存量提醒卡须对齐口径');
    assert.doesNotMatch(cardG3, /data-s3="chat-mode" data-id="g3"/, '已不是 remind 的会话不应显示「该会话改为仅拟草稿」按钮');
  } finally {
    h.page.destroy();
  }
});

test('1.4 提醒卡「该会话改为仅拟草稿」（绝不静默改旧配置、绝不开自动发）+ 248 条旧提醒一键批量清理不动草稿（旧码必败）', async () => {
  // 后端 FleetService 真实落盘测试：248 条 remind + 2 条 ready 草稿 -> clearReminds 单次写盘全清 248 条、2 条草稿纹丝不动
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-s3-polish-409-'));
  const ME = 'u001';
  const T0 = Date.UTC(2026, 11, 26, 8, 0, 0);
  const assistant = {
    snapshot: () => ({ at: T0, login: { ok: true, uid: ME }, conversations: [{ id: 'g1', name: '群1', group: true }, { id: 'g2', name: '群2', group: true }], messages: {} }),
    settings: () => ({ myName: '测试员' }),
    auth: { status: () => ({ state: 'online', login: { ok: true, uid: ME } }) },
    archive: { owner: () => ME, read: () => [], loadIndex: () => ({ names: {} }) },
    welink: async () => ({ code: 0, stdout: JSON.stringify({ code: 0, data: {} }), stderr: '' }),
  };
  const service = new FleetService({
    dataDir: dir, getAssistant: () => assistant, noTimer: true, now: () => T0, pollMs: 1,
    listBackends: () => ({ rows: [{ id: 'auto', usable: true, models: [] }] }),
    createSession: async (_k, o) => ({ id: o.id }), getSession: () => null, closeSession: async () => {},
  });
  try {
    const created = await service.create({
      expectedOwner: ME, tpl: 'watch',
      targets: [
        { id: 'g1', name: '群1', type: 'group', action: 'remind' },
        { id: 'g2', name: '群2', type: 'group', action: 'remind' },
      ],
    });
    const avId = created.createdId;
    // 验证创建/升级后旧 remind 配置保持原样，绝不静默改写
    assert.equal(service.status().avatars[0].targets[0].action, 'remind');

    service.mutate(ME, avId, st => {
      for (let i = 1; i <= 248; i += 1) {
        const conv = i <= 200 ? 'g1' : 'g2';
        st.items[`r${i}`] = {
          id: `r${i}`, conv, convName: conv === 'g1' ? '群1' : '群2', group: true,
          who: `同事${i}`, account: `c${i}`, text: `历史提醒 ${i}`, action: 'remind',
          state: 'remind', draft: '', why: '需要看一下', flags: [], at: T0 + i, since: T0 + i,
        };
      }
      st.items.d1 = {
        id: 'd1', conv: 'g1', convName: '群1', group: true, who: '甲', account: 'a1',
        text: '重要问题1', action: 'draft', state: 'ready', draft: '写好的待审草稿1', flags: [], at: T0 + 300, since: T0 + 300,
      };
      st.items.d2 = {
        id: 'd2', conv: 'g2', convName: '群2', group: true, who: '乙', account: 'a2',
        text: '重要问题2', action: 'draft', state: 'ready', draft: '写好的待审草稿2', flags: [], at: T0 + 301, since: T0 + 301,
      };
    });

    // 按群 g1 清理：只清 g1 的 200 条 remind，g2 的 48 条 remind 和两条 ready 草稿均不动
    const rG1 = service.clearReminds(avId, { conv: 'g1' });
    assert.equal(rG1.ok, true);
    assert.equal(rG1.cleared, 200);
    let diskSt = service.state(ME, avId);
    assert.equal(diskSt.items.d1.state, 'ready', '清理 g1 旧提醒绝不动 g1 的 ready 待审草稿');
    assert.equal(diskSt.items.d2.state, 'ready', '清理 g1 旧提醒绝不动 g2 的 ready 待审草稿');
    assert.equal(diskSt.items.r201.state, 'remind', '清理 g1 旧提醒绝不动 g2 的 remind');

    // 全部视图再清剩余 48 条
    const rAll = service.clearReminds(avId, {});
    assert.equal(rAll.ok, true);
    assert.equal(rAll.cleared, 48);
    diskSt = service.state(ME, avId);
    assert.equal(diskSt.items.d1.state, 'ready', '全量清理旧提醒后 d1 待审草稿仍完好');
    assert.equal(diskSt.items.d2.state, 'ready', '全量清理旧提醒后 d2 待审草稿仍完好');
    assert.equal(Object.values(diskSt.items).filter(x => x.state === 'remind').length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 前端 UI 交互测试：快捷切换仅拟草稿 + 清理旧提醒二次确认弹窗
  const h = createS3Harness({
    items: [
      { id: 'g1:1', avatarId: 'av1', conv: 'g1', convName: 'AI-Hub-Sample用户交流群1', group: true, who: '甲', text: '提醒1', action: 'remind', state: 'remind', draft: '', why: '问题1', flags: [], at: Date.now() },
      { id: 'g1:2', avatarId: 'av1', conv: 'g1', convName: 'AI-Hub-Sample用户交流群1', group: true, who: '乙', text: '提醒2', action: 'remind', state: 'remind', draft: '', why: '问题2', flags: [], at: Date.now() - 1000 },
      { id: 'g3:1', avatarId: 'av1', conv: 'g3', convName: 'AI-Hub-Sample用户交流群3', group: true, who: '丙', text: '草稿1', action: 'draft', state: 'ready', draft: '已写好的草稿', flags: [], at: Date.now() - 2000 },
    ],
  });
  try {
    h.page.open();
    await h.flush();
    // 刚打开时不静默修改配置
    assert.equal(h.ipcCalls.some(([ch]) => ch === 'avatar:update'), false, '打开页面绝不静默改写旧群配置');
    assert.equal(h.state.avatars[0].targets.find(t => t.id === 'g1').action, 'remind');
    // 操作栏存在「该会话改为仅拟草稿」，顶部存在「清理旧提醒（2 条）」
    assert.match(h.html(), /data-s3="chat-mode" data-id="g1"[^>]*data-val="draft"[^>]*>该会话改为仅拟草稿</);
    assert.match(h.html(), /data-s3="clear-old-reminds">清理旧提醒（2 条）</);

    // 点击「该会话改为仅拟草稿」：g1 改为 draft & autoReply:false，g2 保持 remind，不开启 autoSend
    await h.clickS3({ s3: 'chat-mode', id: 'g1', name: 'AI-Hub-Sample用户交流群1', type: 'group', val: 'draft' });
    assert.equal(h.state.avatars[0].targets.find(t => t.id === 'g1').action, 'draft');
    assert.equal(h.state.avatars[0].targets.find(t => t.id === 'g1').autoReply, false);
    assert.equal(h.state.avatars[0].targets.find(t => t.id === 'g2').action, 'remind', '不影响其他群的原设置');
    assert.equal(h.state.avatars[0].autoSend.on, false, '绝不开启自动外发');
    assert.doesNotMatch(h.html(), /data-s3="chat-mode" data-id="g1"[^>]*data-val="draft"/, '切换后快捷按钮自动隐藏');

    // 点击「清理旧提醒（2 条）」：先弹二次确认框，未点确认前不调后端
    await h.clickS3({ s3: 'clear-old-reminds' });
    assert.equal(h.ipcCalls.some(([ch]) => ch === 'avatar:clear-reminds'), false, '未点二次确认前不得清理');
    assert.match(h.html(), /清理 2 条旧提醒？/);
    assert.match(h.html(), /绝不动任何已写好的待审草稿/);
    // 点确认后调用 clear-reminds，2 条 remind 清除、1 条 ready 草稿完好保留
    await h.clickAv({ av: 'confirm-yes' });
    assert.equal(h.ipcCalls.filter(([ch]) => ch === 'avatar:clear-reminds').length, 1, '只需 1 次批量 IPC 调用');
    assert.deepEqual(h.state.items.map(i => i.id), ['g3:1'], '清理旧提醒绝不动已写好的待审草稿');
  } finally {
    h.page.destroy();
  }
});
