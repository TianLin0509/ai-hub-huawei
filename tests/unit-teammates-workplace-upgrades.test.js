'use strict';
// 2026-12-09 职场协作与广场升级单测：
// 1) 团队分身按项目队友白名单（allowedMates）：hello 裁剪、显式/自动发问拒收、收紧权限撤销已绑会话
// 2) 本地试问分身（avatar-self-test）：真实走 runVisitor，不污染往来/计数/话题绑定
// 3) 多人并行提问（multi-ask）+ 今日代答复盘（me.todayIncoming）
// 4) 广场职场文案、隐私明示、星蛋进化等级修正与离线灵感库
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { createTeammatesService } = require('../core/teammates/service');
const { parseMarketplace } = require('../core/codeagent-market');
const { mergeCompanySkills, filterCompanySkills, formatPopCount } = require('../renderer/community-skill-corner');

function mkDir(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(root, 'hub-data');
  fs.mkdirSync(dataDir, { recursive: true });
  return { root, dataDir, cleanup: () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} } };
}

async function createCluster(specs) {
  const envs = [];
  const servers = [];
  const svcs = [];
  for (const spec of specs) {
    const env = mkDir('tm-up-');
    envs.push(env);
    let svc = null;
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', async () => {
        const body = Buffer.concat(chunks);
        try {
          const r = await svc.handle({ pathname: new URL(req.url, 'http://127.0.0.1').pathname, headers: req.headers, body, remoteIp: '127.0.0.1' });
          res.statusCode = r.status || 200;
          if (Buffer.isBuffer(r.body)) res.end(r.body);
          else if (r.body !== undefined) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(r.body)); }
          else res.end();
        } catch (e) { res.statusCode = 500; res.end(String(e && e.message)); }
      });
    });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    servers.push(srv);
    const bridge = { ready: async () => ({ listening: true, port }), listening: () => true, myIp: () => '127.0.0.1', myPort: () => port, crews: () => [] };
    svc = createTeammatesService({ dataDir: env.dataDir, appVersion: '5.6.251', profile: () => ({ nick: spec.nick }), bridge: () => bridge, ...(spec.extra || {}) });
    svc.start();
    svcs.push(svc);
  }
  return {
    svcs,
    async pair(host, guest) {
      const inv = await host.handlers['invite-create']();
      await guest.handlers.join({ text: inv.line });
      await Promise.all([host.helloAll(), guest.helloAll()]);
    },
    async cleanup() {
      for (const s of svcs) { try { s.stop(); } catch {} }
      await Promise.all(servers.map(s => new Promise(r => { s.closeAllConnections?.(); s.close(r); })));
      for (const e of envs) e.cleanup();
    },
  };
}

test('3.1 分身队友白名单（allowedMates）：hello 裁剪、越权拒收、收紧后撤销旧会话绑定', async () => {
  const stopped = [];
  const cl = await createCluster([
    { nick: '队友甲' },
    {
      nick: '房东乙',
      extra: {
        stopSessionNow: sid => stopped.push(sid),
        runVisitor: async req => {
          const sid = 'vis-' + req.avatar.id;
          req.onSession?.(sid);
          req.onSent?.('b0');
          return { sessionId: sid, text: '来自 ' + req.avatar.name + ' 的答复' };
        },
      },
    },
    { nick: '队友丙' },
  ]);
  const [A, B, C] = cl.svcs;
  try {
    await cl.pair(B, A);
    await cl.pair(B, C);
    const aId = A._identity().id;
    const bId = B._identity().id;

    // 房东乙新建一个仅限队友甲可见的项目分身
    const saved = await B.handlers['avatar-save']({
      name: '项目Alpha',
      desc: '仅 Alpha 项目成员可见',
      access: 'readonly',
      allowedMates: [aId],
    });
    assert.equal(saved.ok, true);
    const alphaId = saved.avatar.id;
    assert.deepEqual(saved.avatar.allowedMates, [aId]);

    await Promise.all([A.helloAll(), B.helloAll(), C.helloAll()]);

    // 队友甲能看到 项目Alpha；队友丙完全看不到 项目Alpha
    const bSeenByA = A.snapshot().mates.find(m => m.id === bId);
    const bSeenByC = C.snapshot().mates.find(m => m.id === bId);
    assert.ok(bSeenByA.avatars.some(x => x.id === alphaId), '授权队友应看到受限分身');
    assert.ok(!bSeenByC.avatars.some(x => x.id === alphaId), '未授权队友不应看到受限分身');

    // 队友甲正常提问 项目Alpha 成功并绑定会话
    const askA = await A.handlers['direct-ask']({ mateId: bId, avatarId: alphaId, text: 'Alpha 进展如何？' });
    assert.equal(askA.ok, true);
    for (let i = 0; i < 60; i++) {
      await B.tick();
      const rec = A._state().records.find(r => r.mid === askA.mid);
      if (rec && rec.state === 'replied') break;
      await new Promise(r => setTimeout(r, 25));
    }
    const recA = A._state().records.find(r => r.mid === askA.mid);
    assert.equal(recA.state, 'replied');
    assert.match(recA.replyText, /项目Alpha/);

    // 队友丙即使绕过本地目录直接把 alphaId 塞进协议信封发给 B，也会被 B 统一拒收为 no-avatar
    const cMateInB = C._state().mates.find(m => m.id === bId);
    cMateInB.avatars.push({ id: alphaId, name: '项目Alpha' });
    const askC = await C.handlers['direct-ask']({ mateId: bId, avatarId: alphaId, text: '越权刺探' });
    assert.equal(askC.state, 'no-avatar');

    // 房东乙把默认分身也限为仅甲可见，丙自动选分身也会被统一拒收为 disabled（不泄露任何私密分身信息）
    const defAv = B.snapshot().me.avatars.find(a => a.isDefault);
    await B.handlers['avatar-save']({ ...defAv, allowedMates: [aId] });
    const autoAskC = await C.handlers['direct-ask']({ mateId: bId, avatarId: '', text: '自动选分身刺探' });
    assert.equal(autoAskC.state, 'disabled');

    // 房东乙收紧 项目Alpha 白名单（改为空列表），应撤销队友甲之前的会话绑定并在 hello 中隐藏
    const boundBefore = Object.keys(B._state().threads).filter(k => k.includes(alphaId));
    assert.ok(boundBefore.length > 0);
    await B.handlers['avatar-save']({ ...saved.avatar, allowedMates: [] });
    const boundAfter = Object.keys(B._state().threads).filter(k => k.includes(alphaId));
    assert.equal(boundAfter.length, 0, '收紧白名单应解除已不授权队友的会话绑定');
    assert.ok(stopped.includes('vis-' + alphaId), '收紧白名单应停止已不授权队友的旧会话');
    await B.helloAll();
    assert.ok(!A.snapshot().mates.find(m => m.id === bId).avatars.some(x => x.id === alphaId));
  } finally {
    await cl.cleanup();
  }
});

test('3.2 本地试问分身（avatar-self-test）：真实调用 runVisitor 且不污染往来/计数/话题绑定', async () => {
  let capturedReq = null;
  const cl = await createCluster([
    {
      nick: '本机测试员',
      extra: {
        runVisitor: async req => {
          capturedReq = req;
          return { sessionId: 'selftest-sess-1', text: '本分身负责只读解答调度模块问题。' };
        },
      },
    },
  ]);
  const [S] = cl.svcs;
  try {
    const defAv = S.snapshot().me.avatars[0];
    const r = await S.handlers['avatar-self-test']({ id: defAv.id, text: '你能回答什么问题？' });
    assert.equal(r.ok, true);
    assert.equal(r.avatarId, defAv.id);
    assert.match(r.answer, /调度模块/);
    assert.equal(r.sessionId, 'selftest-sess-1');
    assert.equal(typeof r.tookMs, 'number');
    assert.equal(capturedReq.avatar.access, 'full', '默认分身按全开配置试问（2026-12-11 起默认全开）');
    // 确认零污染：无往来记录、无每日次数消耗、无话题绑定、无发件箱
    assert.equal(S._state().records.length, 0);
    assert.equal(Object.keys(S._state().counts).length, 0);
    assert.equal(Object.keys(S._state().threads).length, 0);
    assert.equal(S._state().outbox.length, 0);
  } finally {
    await cl.cleanup();
  }
});

test('3.4 同时问多位队友（multi-ask）与今日代答记录（me.todayIncoming）', async () => {
  const cl = await createCluster([
    { nick: '提问者甲' },
    {
      nick: '架构师乙',
      extra: {
        runVisitor: async req => {
          req.onSession?.('vis-b-1');
          req.onSent?.('b0');
          return { sessionId: 'vis-b-1', text: '乙答：后端接口今天 18:00 冻结。' };
        },
      },
    },
    {
      nick: '测试专家丙',
      extra: {
        runVisitor: async req => {
          req.onSession?.('vis-c-1');
          req.onSent?.('c0');
          return { sessionId: 'vis-c-1', text: '丙答：回归冒烟预计 19:30 完成。' };
        },
      },
    },
  ]);
  const [A, B, C] = cl.svcs;
  try {
    await cl.pair(A, B);
    await cl.pair(A, C);
    const bId = B._identity().id;
    const cId = C._identity().id;

    const multi = await A.handlers['multi-ask']({
      targets: [{ mateId: bId, avatarId: '' }, { mateId: cId, avatarId: '' }],
      text: '今晚发布窗口各自进度如何？',
    });
    assert.equal(multi.ok, true);
    assert.equal(multi.results.length, 2);
    assert.ok(multi.results.every(x => x.ok && x.conv && x.mid));

    // 等待两位队友都自动回复完成
    for (let i = 0; i < 60; i++) {
      await Promise.all([B.tick(), C.tick()]);
      const doneCount = multi.results.filter(x => {
        const rec = A._state().records.find(r => r.mid === x.mid);
        return rec && rec.state === 'replied';
      }).length;
      if (doneCount === 2) break;
      await new Promise(r => setTimeout(r, 25));
    }

    // 校验两位队友的对话逐轮内容均已收到
    const resB = multi.results.find(x => x.mateId === bId);
    const resC = multi.results.find(x => x.mateId === cId);
    const turnsB = A.handlers['conv-turns']({ mateId: bId, conv: resB.conv });
    const turnsC = A.handlers['conv-turns']({ mateId: cId, conv: resC.conv });
    assert.match(turnsB.turns[0].a, /18:00 冻结/);
    assert.match(turnsC.turns[0].a, /19:30 完成/);

    // 校验两位队友的「今日代答记录」均正确汇总
    const recB = B.snapshot().me.todayIncoming;
    const recC = C.snapshot().me.todayIncoming;
    assert.equal(recB.length, 1);
    assert.equal(recC.length, 1);
    assert.equal(recB[0].mateName, '提问者甲');
    assert.equal(recB[0].state, 'replied');
    assert.match(recB[0].question, /今晚发布窗口/);
    assert.match(recB[0].answer, /18:00 冻结/);
    assert.ok(recB[0].conv);
  } finally {
    await cl.cleanup();
  }
});

test('职场氛围打磨与公司内部 Skill 角关键约束校验', () => {
  const sqSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'community-square.js'), 'utf8');
  assert.ok(!sqSrc.includes('摸鱼充电'), '广场不再出现“摸鱼充电”职场敏感词');
  assert.ok(sqSrc.includes('短暂休整'), '广场应使用职场化状态词“短暂休整”');
  assert.ok(sqSrc.includes('绝不读窗口标题'), '广场应明示状态检测隐私边界');
  assert.ok(sqSrc.includes('n < 5'), '进化阶段文案应与 Lv.5 星蛋阶段对齐');
  assert.ok(sqSrc.includes('去团队问 TA 的分身'), '广场应支持队友直达团队分身');
  assert.ok(!sqSrc.includes('💡 灵感'), '广场应使用「🧰 Skill 角」而非「💡 灵感」');
  assert.ok(!sqSrc.includes('BUILTIN_ITEMS'), '广场 Skill 角不应直接展示占位假模板');
  // 2026-12-11 B15：取数改走与左栏「技能」页共用的 renderer/skill-catalog.js（里面读 skill-plaza:list）
  assert.ok(/skill-catalog/.test(sqSrc) && fs.readFileSync(path.join(__dirname, '..', 'renderer', 'skill-catalog.js'), 'utf8').includes('skill-plaza:list'), '广场 Skill 角应默认连通 AgentCenter 与员工助手');

  // AgentCenter 市场解析应透传热度/点赞/推荐标记，同时对无热度字段保持向后兼容
  const parsed = parseMarketplace({
    skills: [
      { id: 'welink-minutes', name: '会议纪要提炼', description: '自动整理 WeLink 纪要', likes: 86, downloads: 1420, featured: true, tags: ['会议', 'WeLink'] },
      { id: 'plain-skill', name: '普通技能', description: '无额外热度字段' },
    ],
  });
  const hot = parsed.find(x => x.installId === 'welink-minutes');
  const plain = parsed.find(x => x.installId === 'plain-skill');
  assert.equal(hot.likes, 86);
  assert.equal(hot.downloads, 1420);
  assert.equal(hot.featured, true);
  assert.deepEqual(hot.tags, ['会议', 'WeLink']);
  assert.equal(Object.hasOwn(plain, 'likes'), false);
  assert.equal(Object.hasOwn(plain, 'downloads'), false);

  // mergeCompanySkills 应自动剔除 builtin 占位示例，按精选/点赞/下载降序排列真实公司技能
  const merged = mergeCompanySkills({
    plazaList: {
      items: [
        { id: 'agentcenter:skill:a', source: 'agentcenter', name: '普通工具', displayName: '普通工具', description: '工具A', category: 'dev', use: 'ok', downloads: 120, likes: 5 },
        { id: 'agentcenter:skill:b', source: 'agentcenter', name: '高频PPT助手', displayName: '高频PPT助手', description: '做汇报PPT', category: 'ppt', use: 'ok', downloads: 2500, likes: 160 },
        { id: 'weclaw:welink-summary', source: 'weclaw', name: 'WeLink纪要', displayName: 'WeLink纪要', description: '纪要整理', category: 'welink', use: 'ok' },
      ],
    },
    communityCatalog: {
      items: [
        { id: 'skill:fake-builtin', source: 'builtin', kind: 'skill', slug: 'fake-builtin', title: '占位假模板', summary: '不应出现' },
        { id: 'skill:team-real', source: 'remote', kind: 'skill', slug: 'team-real', title: '内源精选真技能', summary: '团队真实投稿', category: 'review' },
      ],
      installed: {},
    },
  });
  assert.ok(!merged.some(x => x.id === 'skill:fake-builtin'), '应过滤掉 builtin 占位假模板');
  assert.equal(merged[0].id, 'skill:team-real', '内源远端精选应排在最前');
  assert.equal(merged[1].id, 'agentcenter:skill:b', '高点赞高下载的 AgentCenter 技能应紧随其后');
  assert.equal(formatPopCount(2500), '2.5k');
  assert.equal(filterCompanySkills(merged, { source: 'agentcenter', query: 'PPT' }).length, 1);

  // Q-1209-02 真机对齐：员工助手安装目录下的 official_configs/skills 应自动纳入扫描，且 AgentCenter 的 plugin 套件可列出并标记高频实用
  const { weclawRoots } = require('../core/skill-plaza/weclaw-source');
  const tmpEnv = mkDir('weclaw-inst-');
  try {
    const fakeInstallDir = path.join(tmpEnv.root, 'Weclaw Desktop');
    const officialSkills = path.join(fakeInstallDir, 'resources', 'opencode-config', 'official_configs', 'skills');
    fs.mkdirSync(officialSkills, { recursive: true });
    const roots = weclawRoots(tmpEnv.root, path.join(fakeInstallDir, 'WeClaw Desktop.exe'));
    assert.ok(roots.includes(officialSkills), 'weclawRoots 应自动包含安装目录下的 official_configs/skills');
  } finally {
    tmpEnv.cleanup();
  }
  const realRanked = mergeCompanySkills({
    plazaList: {
      items: [
        { id: 'weclaw:random-tool', source: 'weclaw', name: 'random-tool', displayName: '普通工具', description: '一般', category: 'other', use: 'ok' },
        { id: 'weclaw:ppt', source: 'weclaw', name: 'ppt', displayName: 'ppt', description: '端到端做演示文稿', category: 'ppt', use: 'ok' },
        { id: 'agentcenter:plugin:codebase-win', source: 'agentcenter', marketKind: 'plugin', name: 'codebase-win', displayName: 'codebase-win', description: '代码仓插件套件', category: 'dev', use: 'ok' },
      ],
    },
  });
  assert.equal(realRanked[0].name, 'ppt', '公司真机高频办公技能 ppt 应排在普通工具前');
  assert.equal(realRanked[0].dailyHot, true);
  assert.equal(realRanked.find(x => x.name === 'codebase-win').dailyHot, true);

  const petCtrlSrc = fs.readFileSync(path.join(__dirname, '..', 'main', 'hub-pet-controller.js'), 'utf8');
  assert.ok(petCtrlSrc.includes("typeof patch.focus === 'boolean'"), '桌宠控制器应支持广场同步 25 分钟静音专注');
});

test('2026-12-10 广场克制瘦身与「全员码代码中」三层根治回归校验', () => {
  const { detectLiveStatus } = require('../core/community/live-status-detector');
  assert.equal(
    detectLiveStatus({ foregroundApp: 'WINWORD.EXE', idleSec: 10, sessions: [{ active: true, hasGit: true, title: '重构' }] }).status,
    'writing',
    '前台写 Word 时应显示 writing，不能被后台 git 代码会话覆盖成 coding'
  );
  assert.equal(
    detectLiveStatus({ foregroundApp: 'POWERPNT.EXE', idleSec: 10, sessions: [{ active: true, hasGit: true, title: 'fix bug' }] }).status,
    'ppt',
    '前台做 PPT 时应显示 ppt，不能被后台会话覆盖成 coding'
  );
  assert.equal(
    detectLiveStatus({ foregroundApp: 'electron.exe', idleSec: 10, sessions: [{ active: true, hasGit: true, title: '整理方案' }] }).status,
    'writing',
    '前台在 AI Hub 时按会话语义分流，不再靠 hasGit 一刀切判成 coding'
  );
  assert.equal(
    detectLiveStatus({ foregroundApp: 'electron.exe', idleSec: 10, sessions: [{ active: true, hasGit: true, title: '默认会话' }] }).status,
    'working',
    '普通无关键词 git 会话归入 working 而非强制 coding'
  );

  const sqSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'community-square.js'), 'utf8');
  assert.ok(!sqSrc.includes('抽展自全站'), '底左不再出现冗长说明书与 64 样本口径');
  assert.ok(!sqSrc.includes('👥 同行'), '顶栏不再展示令人费解的「同行 64」按钮');
  assert.ok(sqSrc.includes('💌 收到问候'), '顶栏问候按钮应明确写为「收到问候」');
});
