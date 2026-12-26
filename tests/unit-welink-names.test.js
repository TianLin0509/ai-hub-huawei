'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Identity = require('../core/company-assistant/identity');
const D = require('../core/company-assistant/data');
const { runReadOnly } = require('../core/company-assistant/welink-ro');
const { PhoneChannel } = require('../core/company-assistant/phone');
const { WelinkArchive } = require('../core/company-assistant/archive');
const Brief = require('../core/company-assistant/brief');
const { FleetService } = require('../core/avatar/fleet');
const { AvatarService } = require('../core/avatar/service');

function mkTmp(prefix = 'welink-names-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function okJson(obj) {
  return { code: 0, stdout: JSON.stringify(obj), stderr: '' };
}

test('formatContactName & cleanSeedName: 优先消息中文名，过滤伪姓名与旧账号后缀', () => {
  assert.equal(Identity.looksLikeAccount('a00100001'), true);
  assert.equal(Identity.looksLikeAccount('00100001'), true);
  assert.equal(Identity.looksLikeAccount('张三'), false);
  assert.equal(Identity.looksLikeAccount('Alice Zhang'), false);

  assert.equal(Identity.cleanSeedName('a00100001', 'a00100001'), '');
  assert.equal(Identity.cleanSeedName('a00100001 00000000', 'a00100001'), '');
  assert.equal(Identity.cleanSeedName('张三 00100001', 'a00100001'), '张三');
  assert.equal(Identity.cleanSeedName('张伟（a00100001）', 'a00100001'), '张伟');
  assert.equal(Identity.cleanSeedName('张三（研发部）', 'a00100001'), '张三（研发部）');

  const cache = new Map([['a00100001', '缓存名'], ['b00200002', '李四']]);
  // 消息自带中文名优先于缓存
  const f1 = Identity.formatContactName('a00100001', { seed: '张三', names: cache });
  assert.equal(f1.text, '张三');
  assert.equal(f1.title, '');
  assert.equal(f1.duplicate, false);
  assert.equal(f1.resolved, true);

  // 消息无中文名 → 命中缓存（含大小写与无字母前缀同人写法）
  assert.equal(Identity.formatContactName('B00200002', { seed: 'B00200002', names: cache }).text, '李四');
  assert.equal(Identity.formatContactName('00200002', { seed: '', names: cache }).text, '李四');

  // 本人始终显示「我」
  assert.equal(Identity.formatContactName('a00100001', { mine: true, names: cache }).text, '我');

  // 查不到退回原始账号
  const fMiss = Identity.formatContactName('c00300003', { seed: 'c00300003 00000000', names: cache });
  assert.equal(fMiss.text, 'c00300003');
  assert.equal(fMiss.resolved, false);
});

test('resolveNames: 有中文名与缓存命中均零 CLI 调用', async () => {
  const dir = mkTmp();
  try {
    let calls = 0;
    const run = async () => { calls += 1; return okJson({ code: '0', users: [] }); };
    const t0 = 1_700_000_000_000;
    const seeds = new Map([['a00100001', '张三']]);
    const r1 = await Identity.resolveNames({ run, cacheDir: dir, identity: 'm00999999', accounts: ['a00100001'], seeds, now: t0 });
    assert.equal(calls, 0);
    assert.equal(r1.entries.get('a00100001').displayName, '张三');
    assert.equal(r1.entries.get('a00100001').status, 'resolved');

    // 第二次不带 seed，走本地缓存（包括大小写与去前缀），仍零调用
    const r2 = await Identity.resolveNames({ run, cacheDir: dir, identity: 'm00999999', accounts: ['A00100001', '00100001'], now: t0 + 1000 });
    assert.equal(calls, 0);
    assert.equal(r2.entries.get('A00100001').displayName, '张三');
    assert.equal(r2.entries.get('00100001').displayName, '张三');
    // 同一人的两种写法不算同名
    assert.equal(r2.entries.get('A00100001').duplicate, false);
    assert.equal(r2.entries.get('A00100001').title, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveNames: 逐级兜底 contact detail → search person → query-group-member + 47111 拆批', async () => {
  const dir = mkTmp();
  try {
    const log = [];
    const run = async args => {
      log.push(args.join(' '));
      if (args[0] === 'contact' && args[1] === 'detail') {
        const accts = args.slice(2);
        // 含坏账号 c00300003 时模拟 47111，触发二分拆批
        if (accts.includes('c00300003') || accts.includes('d00400004')) {
          return okJson({ code: '47111', message: 'not exist', users: [] });
        }
        const users = [];
        for (const a of accts) {
          // 模拟 w3Account 与 personAccount 为同人异写法 + 大写
          if (a === 'a00100001') users.push({ w3Account: 'A00100001', personAccount: '00100001', chineseName: '张三', workId: '00100001' });
          // 模拟脏数据：两个字段指向不同人，必须拒绝
          if (a === 'e00500005') users.push({ w3Account: 'e00500005', personAccount: 'z00999999', chineseName: '错绑人' });
        }
        return okJson({ code: '0', users });
      }
      if (args[0] === 'search' && args[1] === 'person') {
        const q = args[3];
        if (q === 'c00300003') {
          return okJson({ search_cli_person: { data: [
            { chineseName: '无关同事', employeeNumber: '00888888' },
            { chineseName: '王五', employeeNumber: '00300003' },
          ] } });
        }
        // 工号对不上 → 拒绝认错人
        if (q === 'd00400004') {
          return okJson({ search_cli_person: { data: [{ chineseName: '冒名人', employeeNumber: '00777777' }] } });
        }
        return okJson({ search_cli_person: { data: [] } });
      }
      if (args[0] === 'im' && args[1] === 'query-group-member') {
        return okJson({ resultCode: '0', respData: [{ memberAccount: 'd00400004', nativeName: '赵六' }] });
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    const res = await Identity.resolveNames({
      run, cacheDir: dir, identity: 'm00999999',
      accounts: ['a00100001', 'c00300003', 'd00400004', 'e00500005'],
      groupIds: ['grp-1'],
      now: 1_700_000_000_000,
    });
    assert.equal(res.entries.get('a00100001').displayName, '张三');
    assert.equal(res.entries.get('a00100001').source, 'contact-detail');
    assert.equal(res.entries.get('c00300003').displayName, '王五');
    assert.equal(res.entries.get('c00300003').source, 'search-person');
    assert.equal(res.entries.get('d00400004').displayName, '赵六');
    assert.equal(res.entries.get('d00400004').source, 'group-member');
    assert.equal(res.entries.get('e00500005').displayName, 'e00500005');
    assert.equal(res.entries.get('e00500005').status, 'unresolved');
    assert.ok(log.some(l => l.startsWith('contact detail')));
    assert.ok(log.some(l => l === 'search person --text c00300003'));
    assert.ok(log.some(l => l === 'im query-group-member --group-id grp-1'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveNames: 查询失败冷却、离线短路与并发去重', async () => {
  const dir = mkTmp();
  try {
    let calls = 0;
    const t0 = 1_700_000_000_000;
    const offlineRun = async () => {
      calls += 1;
      return { code: 1, stdout: '', stderr: 'Error: Cannot connect to WeLink PC.' };
    };
    // 离线报错时立刻短路，不再追加 search person / query-group-member
    const r1 = await Identity.resolveNames({
      run: offlineRun, cacheDir: dir, identity: 'm00999999',
      accounts: ['f00600006'], groupIds: ['grp-1'], now: t0,
    });
    assert.equal(calls, 1);
    assert.equal(r1.entries.get('f00600006').displayName, 'f00600006');
    assert.equal(r1.entries.get('f00600006').status, 'error');

    // 冷却期内（<10 分钟）不再重复查询
    await Identity.resolveNames({ run: offlineRun, cacheDir: dir, identity: 'm00999999', accounts: ['f00600006'], now: t0 + 60_000 });
    assert.equal(calls, 1);

    // 冷却过期后恢复查询，且并发两次只发 1 次 contact detail
    let slowCalls = 0;
    const slowRun = async args => {
      slowCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 40));
      return okJson({ code: '0', users: [{ w3Account: args[2], chineseName: '周七' }] });
    };
    const [p1, p2] = await Promise.all([
      Identity.resolveNames({ run: slowRun, cacheDir: dir, identity: 'm00999999', accounts: ['f00600006'], now: t0 + Identity.MISS_TTL + 1000 }),
      Identity.resolveNames({ run: slowRun, cacheDir: dir, identity: 'm00999999', accounts: ['f00600006'], now: t0 + Identity.MISS_TTL + 1000 }),
    ]);
    assert.equal(slowCalls, 1);
    assert.equal(p1.entries.get('f00600006').displayName, '周七');
    assert.equal(p2.entries.get('f00600006').displayName, '周七');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveNames: 同名只写人名，duplicate=true 且 title 返回账号', async () => {
  const dir = mkTmp();
  try {
    const run = async () => okJson({ code: '0', users: [
      { w3Account: 'a00100001', chineseName: '张伟' },
      { w3Account: 'b00200002', chineseName: '张伟' },
      { w3Account: 'c00300003', chineseName: '李敏' },
    ] });
    const res = await Identity.resolveNames({
      run, cacheDir: dir, identity: 'm00999999',
      accounts: ['a00100001', 'b00200002', 'c00300003'],
    });
    assert.equal(res.entries.get('a00100001').displayName, '张伟');
    assert.equal(res.entries.get('a00100001').duplicate, true);
    assert.equal(res.entries.get('a00100001').title, 'a00100001');
    assert.equal(res.entries.get('b00200002').displayName, '张伟');
    assert.equal(res.entries.get('b00200002').duplicate, true);
    assert.equal(res.entries.get('b00200002').title, 'b00200002');
    assert.equal(res.entries.get('c00300003').displayName, '李敏');
    assert.equal(res.entries.get('c00300003').duplicate, false);
    assert.equal(res.entries.get('c00300003').title, '');

    const applied = Identity.applyNames([
      { account: 'a00100001', sender: 'a00100001', mine: false },
      { account: 'b00200002', sender: 'b00200002', mine: false },
      { account: 'c00300003', sender: 'c00300003', mine: false },
    ], res);
    assert.deepEqual(applied.map(m => [m.sender, m.account, m.nameDuplicate]), [
      ['张伟', 'a00100001', true],
      ['张伟', 'b00200002', true],
      ['李敏', 'c00300003', false],
    ]);

    const convs = Identity.applyConversationNames([
      { id: 'a00100001', group: false, name: 'a00100001' },
      { id: 'grp-1', group: true, name: '项目群' },
    ], res);
    assert.equal(convs[0].name, '张伟');
    assert.equal(convs[0].id, 'a00100001');
    assert.equal(convs[0].nameDuplicate, true);
    assert.equal(convs[1].name, '项目群');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('data.js / brief.js / welink-ro.js / phone.js / archive.js 统一走人名出口', async () => {
  const dir = mkTmp();
  try {
    // data.conversations 过滤 staff_name 伪姓名
    const convs = D.conversations({ conversation_info: [
      { recent_conversation_type: 'CHAT_TYPE_P2P_MSG', group_id: '0', target_account: 'a00100001', native_name: '', staff_name: 'a00100001 00000000' },
      { recent_conversation_type: 'CHAT_TYPE_P2P_MSG', group_id: '0', target_account: 'b00200002', native_name: '李四', staff_name: 'b00200002 00000000' },
    ] });
    assert.equal(convs[0].name, 'a00100001');
    assert.equal(D.namesOf(convs).has('a00100001'), false);
    assert.equal(D.namesOf(convs).get('b00200002'), '李四');

    // welink-ro: 空 senderName 不覆盖前一条中文种子；sender 保持原账号；支持 recent-conversation 与 group-member
    const run = async args => {
      if (args[0] === 'auth') return { code: 0, stdout: 'UID: m00999999\nUser Token: VALID\n', stderr: '' };
      if (args[0] === 'im' && args[1] === 'query-history-message') {
        return okJson({ resultCode: '0', respData: { chatInfo: [
          { msgId: '1', sender: 'a00100001', sender_name: '张三', content: 'hi' },
          { msgId: '2', sender: 'a00100001', sender_name: '', content: 'again' },
          { msgId: '3', sender: 'b00200002', content: 'no seed' },
        ] } });
      }
      if (args[0] === 'im' && args[1] === 'query-recent-conversation') {
        return okJson({ conversation_info: [{ recent_conversation_type: 'CHAT_TYPE_P2P_MSG', group_id: '0', target_account: 'b00200002', native_name: '' }] });
      }
      if (args[0] === 'im' && args[1] === 'query-group-member') {
        return okJson({ resultCode: '0', respData: [{ memberAccount: 'm00999999', memberType: 1 }, { memberAccount: 'b00200002', memberType: 1 }, { memberAccount: 'c00300003', memberType: 1 }] });
      }
      if (args[0] === 'contact' && args[1] === 'detail') {
        const users = args.slice(2).map(a => ({ w3Account: a, chineseName: a === 'b00200002' ? '李四' : '王五' }));
        return okJson({ code: '0', users });
      }
      return { code: 1, stdout: '', stderr: '' };
    };
    const hRes = await runReadOnly(['im', 'query-history-message', '--group-id', 'g1'], { run, cacheDir: dir, blackboard: null, cli: 'fake.js' });
    const hRows = JSON.parse(hRes.stdout).respData.chatInfo;
    assert.equal(hRows[0].sender, 'a00100001');
    assert.equal(hRows[0].displayName, '张三');
    assert.equal(hRows[1].displayName, '张三');
    assert.equal(hRows[2].displayName, '李四');

    const cRes = await runReadOnly(['im', 'query-recent-conversation'], { run, cacheDir: dir, blackboard: null, cli: 'fake.js' });
    assert.equal(JSON.parse(cRes.stdout).conversation_info[0].displayName, '李四');

    const gRes = await runReadOnly(['im', 'query-group-member', '--group-id', 'g1'], { run, cacheDir: dir, blackboard: null, cli: 'fake.js' });
    const gList = JSON.parse(gRes.stdout).respData;
    assert.equal(gList[1].memberAccount, 'b00200002');
    assert.equal(gList[1].displayName, '李四');

    // phone.checkGroup 解析群成员人名
    let savedPhone = null;
    const phone = new PhoneChannel({
      dir,
      now: () => 1_700_000_000_000,
      welink: args => run(args),
      settings: () => ({ phone: { groupId: 'g1', extraIds: [] } }),
      read: (_f, d) => d,
      write: (_f, v) => { savedPhone = v; },
      snapshot: () => null,
      currentUid: () => 'm00999999',
    });
    const check = await phone.checkGroup('g1');
    assert.ok(savedPhone);
    assert.ok(check.note.includes('李四'));
    assert.ok(check.note.includes('王五'));
    assert.equal(check.note.includes('b00200002'), false);

    // archive.nameOf 兼容 WA.same 认本人并兜底共享 names-*.json
    const archive = new WelinkArchive({ dir, now: () => 1_700_000_000_000 });
    assert.equal(archive.nameOf({ names: {} }, '00999999', 'm00999999'), '我');
    assert.equal(archive.nameOf({ names: {} }, 'b00200002', 'm00999999'), '李四');

    // brief.js: 人名后写工号（2026-12-09 起和 WeLink 一样「人名 工号」，同名也靠工号区分），不写「账号 ...」
    const md = Brief.briefInputFile({
      conversations: [{ id: 'g1', group: true, name: '项目群' }],
      messages: { g1: [
        { sourceId: 'msg:g1:1', conv: 'g1', convName: '项目群', group: true, account: 'a00100001', sender: '张三', at: 1_700_000_000_000, text: '你好' },
        { sourceId: 'msg:g1:2', conv: 'g1', convName: '项目群', group: true, account: 'b00200002', sender: '张伟', nameDuplicate: true, at: 1_700_000_001_000, text: '收到' },
      ] },
    }, { day: '2026-12-07', now: 1_700_000_010_000 });
    assert.equal(md.includes('账号 a00100001'), false);
    assert.ok(md.includes('张三 00100001'));
    assert.ok(md.includes('张伟 00200002'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FleetService & AvatarService: 遗留账号事项首屏不阻塞、后台查名后自动刷新，merge 不反向覆盖，lookupTitles 写共享缓存', async () => {
  const dir = mkTmp();
  const assistantDir = path.join(dir, 'company-assistant');
  fs.mkdirSync(assistantDir, { recursive: true });
  const now = 1_700_000_000_000;
  try {
    let changedCount = 0;
    let detailCalls = 0;
    const assistant = {
      dir: assistantDir,
      auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'm00999999' } }) },
      settings: () => ({ myName: '本人' }),
      snapshot: () => ({
        at: now,
        login: { ok: true, uid: 'm00999999' },
        conversations: [
          { id: 'a00100001', group: false, name: 'a00100001' },
          { id: 'b00200002', group: false, name: '张伟' },
          { id: 'c00300003', group: false, name: '张伟' },
        ],
        messages: {},
      }),
      welink: async args => {
        if (args[0] === 'contact' && args[1] === 'detail') {
          detailCalls += 1;
          await new Promise(resolve => setTimeout(resolve, 20));
          return okJson({ code: '0', users: [{ w3Account: 'a00100001', chineseName: '陈七' }] });
        }
        if (args[0] === 'search' && args[1] === 'person') {
          return okJson({ search_cli_person: { data: [{ chineseName: '孙八', employeeNumber: '00400004', appointPos: '主任工程师' }] } });
        }
        return okJson({ code: '0', users: [] });
      },
    };
    const fleet = new FleetService({
      dataDir: dir,
      getAssistant: () => assistant,
      listBackends: () => ({ rows: [] }),
      onChanged: () => { changedCount += 1; },
      now: () => now,
      noTimer: true,
    });
    const created = await fleet.create({ expectedOwner: 'm00999999', tpl: 'watch', name: '帮我盯消息', targets: [{ id: 'a00100001', name: 'a00100001', type: 'user', action: 'remind' }] });
    const av = created.avatars[0];
    // 写入一条只有原始账号的旧待确认事项（复现截图现象）
    fleet.mutate('m00999999', av.id, st => {
      st.items['a00100001:100'] = {
        id: 'a00100001:100', conv: 'a00100001', convName: 'a00100001', group: false,
        account: 'a00100001', who: 'a00100001', firstKey: '100', lastKey: '100',
        messageKeys: ['100'], since: now - 60_000, at: now - 60_000, count: 1,
        text: '测试没跑不了那么久', action: 'remind', state: 'remind', level: 2, flags: [],
      };
      st.items['b00200002:101'] = {
        id: 'b00200002:101', conv: 'b00200002', convName: '张伟', group: false,
        account: 'b00200002', who: '张伟', firstKey: '101', lastKey: '101',
        messageKeys: ['101'], since: now - 30_000, at: now - 30_000, count: 1,
        text: '第一个同名', action: 'remind', state: 'remind', level: 2, flags: [],
      };
    });

    // 首屏立即返回账号（不阻塞）并触发后台查询
    const s1 = fleet.status();
    const first = s1.items.find(i => i.id === 'a00100001:100');
    assert.equal(first.who, 'a00100001');
    assert.equal(first.account, 'a00100001');
    // 同名张伟：只写人名，whoDuplicate=true（另一位张伟在会话目录中）
    const dupItem = s1.items.find(i => i.id === 'b00200002:101');
    assert.equal(dupItem.who, '张伟');
    assert.equal(dupItem.whoDuplicate, true);

    assert.ok(fleet.nameResolveJob, '应启动后台姓名查询');
    await fleet.nameResolveJob;
    assert.equal(detailCalls, 1);
    assert.ok(changedCount >= 1, '解析完成后应触发 onChanged 自动刷新');

    // 再次读取 status() 自动变成中文名，且内部 account 不改
    const s2 = fleet.status();
    const after = s2.items.find(i => i.id === 'a00100001:100');
    assert.equal(after.who, '陈七');
    assert.equal(after.convName, '陈七');
    assert.equal(after.account, 'a00100001');
    assert.equal(s2.avatars[0].targets[0].name, '陈七');
    assert.equal(s2.avatars[0].targets[0].id, 'a00100001');

    // material() 发给模型的上下文也是人名
    const mat = fleet.material('m00999999', av, [fleet.state('m00999999', av.id).items['a00100001:100']]);
    assert.equal(mat.items[0].who, '陈七');

    // merge() 热拉取无中文名消息不会覆盖已解析姓名
    fleet.merge('grp-1', [{ key: '1', at: 1000, account: 'a00100001', sender: '陈七', senderName: '陈七', nameStatus: 'resolved', mine: false, text: 'hi' }]);
    fleet.merge('grp-1', [{ key: '1', at: 1000, account: 'a00100001', sender: 'a00100001', mine: false, text: 'hi' }]);
    assert.equal(fleet.messages('grp-1')[0].sender, '陈七');

    // AvatarService.lookupTitles 查职位时顺带把 chineseName 存进共享缓存
    const legacy = new AvatarService({ dataDir: dir, getAssistant: () => assistant, now: () => now, noTimer: true });
    await legacy.lookupTitles('m00999999', ['d00400004']);
    const cached = Identity.readCachedEntries(assistantDir, 'm00999999');
    assert.equal(Identity.lookupName(cached, 'd00400004'), '孙八');

    fleet.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-1: 仅差大小写的非账号显示名（如 bot/Bot）不被误丢弃，账号形态仍过滤', () => {
  assert.equal(Identity.cleanSeedName('Bot', 'bot'), 'Bot');
  assert.equal(Identity.cleanSeedName('bot', 'bot'), '');
  assert.equal(Identity.cleanSeedName('Alice', 'alice'), 'Alice');
  assert.equal(Identity.cleanSeedName('A00100001', 'a00100001'), '');
  assert.equal(Identity.cleanSeedName('00100001', 'a00100001'), '');
  assert.equal(Identity.formatContactName('bot', { seed: 'Bot' }).text, 'Bot');
  assert.equal(Identity.stripAccountSuffix('助手（Bot）', 'bot'), '助手（Bot）');
  assert.equal(Identity.stripAccountSuffix('张伟（A00100001）', 'a00100001'), '张伟');
});

test('P1-2: lookupTitles 模糊搜索返回无工号单条结果时，不污染共享姓名缓存', async () => {
  const dir = mkTmp();
  const assistantDir = path.join(dir, 'company-assistant');
  fs.mkdirSync(assistantDir, { recursive: true });
  try {
    const assistant = {
      dir: assistantDir,
      welink: async args => {
        const q = args[3];
        if (q === 'a00100001') {
          return okJson({ search_cli_person: { data: [{ chineseName: '模糊无关人', appointPos: '高级工程师' }] } });
        }
        if (q === 'b00200002') {
          return okJson({ search_cli_person: { data: [{ chineseName: '核实同事', employeeNumber: '00200002', appointPos: '工程师' }] } });
        }
        return okJson({ search_cli_person: { data: [] } });
      },
    };
    const svc = new AvatarService({ dataDir: dir, getAssistant: () => assistant, now: () => 1_700_000_000_000, noTimer: true });
    await svc.lookupTitles('m00999999', ['a00100001', 'b00200002']);
    const cached = Identity.readCachedEntries(assistantDir, 'm00999999');
    assert.equal(Identity.lookupName(cached, 'a00100001'), '');
    assert.equal(Identity.lookupName(cached, 'b00200002'), '核实同事');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2: FleetService.nameMap 按 index.json mtime 缓存；CompanyAssistant 补名后回写快照与未裁剪简报一次', async () => {
  const dir = mkTmp();
  const { CompanyAssistant } = require('../core/company-assistant/service');
  const now = 1_700_000_000_000;
  const day = D.dayKey(now);
  let assistant;
  try {
    assistant = new CompanyAssistant({ dataDir: dir, noTools: true, noTimer: true, now: () => now, resolveCli: () => null });
    const snap = {
      at: now, day, login: { ok: true, uid: 'm00999999' },
      conversations: [
        { id: 'a00100001', group: false, name: 'a00100001' },
        { id: 'b00200002', group: false, name: 'b00200002' },
      ],
      messages: {
        a00100001: [{ sourceId: 'msg:a00100001:1', conv: 'a00100001', convName: 'a00100001', group: false, key: '1', at: now - 60_000, sender: 'a00100001', account: 'a00100001', mine: false, text: '需要确认方案吗？', preview: '需要确认方案吗？' }],
        b00200002: [{ sourceId: 'msg:b00200002:2', conv: 'b00200002', convName: 'b00200002', group: false, key: '2', at: now - 30_000, sender: 'b00200002', account: 'b00200002', mine: false, text: '这条被暂时忽略？', preview: '这条被暂时忽略？' }],
      },
      meetings: [], calendar: [], mails: [], errors: [],
    };
    assistant.write(`raw-${day}.json`, snap);
    assistant.write(`brief-${day}.json`, Brief.fallbackBrief(snap, { day, now }));
    assistant.write('settings.json', { enabled: true, ignoreConversations: [{ id: 'b00200002', name: 'b00200002', group: false }] });
    await Identity.saveResolvedNames({ cacheDir: assistant.dir, identity: 'm00999999', updates: { a00100001: '张三', b00200002: '李四' }, now });

    // 首次 briefView 触发补名并回写一次原始快照与完整简报
    const bv1 = assistant.briefView(day);
    assert.ok(JSON.stringify(bv1).includes('张三'));
    assert.equal(JSON.stringify(bv1).includes('李四'), false, '视图仍按忽略名单隐藏李四');
    // 原始快照与落盘简报已被回写一次
    const rawOnDisk = assistant.read(`raw-${day}.json`, null);
    assert.equal(rawOnDisk.conversations[0].name, '张三');
    assert.equal(rawOnDisk.messages.a00100001[0].sender, '张三');
    assert.equal(assistant.applyCachedNames(rawOnDisk).patched, false, '二次读取无需再补丁');
    // 取消忽略后，落盘简报仍保留李四（且已转成人名）
    assistant.write('settings.json', { enabled: true, ignoreConversations: [] });
    assert.ok(JSON.stringify(assistant.briefView(day)).includes('李四'));

    // FleetService.nameMap 对 archive/index.json 按 mtime 缓存，不重复 JSON.parse
    let loadCalls = 0;
    assistant.archive.saveIndex('m00999999', { version: 1, owner: 'm00999999', convs: {}, names: { c00300003: '王五' }, runs: [] });
    const origLoad = assistant.archive.loadIndex.bind(assistant.archive);
    assistant.archive.loadIndex = owner => { loadCalls += 1; return origLoad(owner); };
    const fleet = new FleetService({ dataDir: dir, getAssistant: () => assistant, listBackends: () => ({ rows: [] }), now: () => now, noTimer: true });
    const m1 = fleet.nameMap('m00999999', rawOnDisk);
    const m2 = fleet.nameMap('m00999999', rawOnDisk);
    assert.equal(loadCalls, 1, '未改动 index.json 不应重复解析');
    assert.equal(m1, m2, '相同版本应直接复用已建索引的 Map');
    assert.equal(Identity.lookupName(m1, '00300003'), '王五');
    fleet.close();
  } finally {
    assistant?.close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P3: 换号 beforeRun 立即中止且不污染旧缓存；47111 确认不存在冷却 24 小时且 search person 轮换', async () => {
  const dir = mkTmp();
  const { CompanyAssistant } = require('../core/company-assistant/service');
  const t0 = 1_700_000_000_000;
  let assistant;
  try {
    // 1) 47111 确认不存在 → 24 小时冷却；超 maxSearchCalls 的账号保留 10 分钟冷却并在下轮轮换
    const searchedR1 = [], searchedR2 = [];
    const mkRun = bucket => async args => {
      if (args[0] === 'contact' && args[1] === 'detail') return okJson({ code: '47111', users: [] });
      if (args[0] === 'search' && args[1] === 'person') { bucket.push(args[3]); return okJson({ search_cli_person: { data: [] } }); }
      return { code: 1, stdout: '', stderr: '' };
    };
    const accts = ['a00100001', 'b00200002', 'c00300003', 'd00400004'];
    const r1 = await Identity.resolveNames({ run: mkRun(searchedR1), cacheDir: dir, identity: 'm00999999', accounts: accts, maxSearchCalls: 2, now: t0 });
    assert.equal(searchedR1.length, 2);
    for (const a of searchedR1) assert.equal(r1.entries.get(a).expiresAt, t0 + Identity.NOT_FOUND_TTL, '已过 search 的 47111 冷却 24h');
    for (const a of accts.filter(x => !searchedR1.includes(x))) assert.equal(r1.entries.get(a).expiresAt, t0 + Identity.MISS_TTL, '未轮到 search 的保持 10min');

    // 11 分钟后重查：已确认不存在的 2 个仍在 24h 冷却内不重查，轮到另外 2 个
    await Identity.resolveNames({ run: mkRun(searchedR2), cacheDir: dir, identity: 'm00999999', accounts: accts, maxSearchCalls: 2, now: t0 + Identity.MISS_TTL + 60_000 });
    assert.deepEqual([...searchedR1, ...searchedR2].sort(), [...accts].sort());
    assert.equal(searchedR2.some(a => searchedR1.includes(a)), false);

    // 2) 非 47111 unresolved 也按 searchTriedAt 轮换，不总挑前 2 个
    const u1 = [], u2 = [];
    const mkUnres = bucket => async args => {
      if (args[0] === 'contact' && args[1] === 'detail') return okJson({ code: '0', users: [] });
      if (args[0] === 'search' && args[1] === 'person') { bucket.push(args[3]); return okJson({ search_cli_person: { data: [] } }); }
      return { code: 1, stdout: '', stderr: '' };
    };
    const uAccts = ['e00500005', 'f00600006', 'g00700007', 'h00800008'];
    await Identity.resolveNames({ run: mkUnres(u1), cacheDir: dir, identity: 'm00888888', accounts: uAccts, maxSearchCalls: 2, now: t0 });
    await Identity.resolveNames({ run: mkUnres(u2), cacheDir: dir, identity: 'm00888888', accounts: uAccts, maxSearchCalls: 2, now: t0 + Identity.MISS_TTL + 60_000 });
    assert.deepEqual([...u1, ...u2].sort(), [...uAccts].sort());

    // 3) CompanyAssistant.scheduleNameResolve 换号后通过 beforeRun 立即停止且不写 error 进旧号缓存
    let activeUid = 'm00111111';
    let ranCalls = 0;
    const caRoot = path.join(dir, 'ca-switch');
    fs.mkdirSync(caRoot, { recursive: true });
    assistant = new CompanyAssistant({ dataDir: caRoot, noTools: true, noTimer: true, now: () => t0, resolveCli: () => null });
    assistant.auth.status = () => ({ state: 'online', login: { ok: true, uid: activeUid } });
    assistant.welink = async (_args, opts) => {
      ranCalls += 1;
      activeUid = 'm00222222'; // 模拟排队期间已换号
      opts?.beforeRun?.();
      return okJson({ code: '0', users: [{ w3Account: 'a00100001', chineseName: '不应写入' }] });
    };
    assistant.scheduleNameResolve('m00111111', ['a00100001', 'b00200002']);
    await assistant.nameResolveJob;
    assert.equal(ranCalls, 1, '首条 beforeRun 抛换号后立即中止，不再继续后续查询');
    const oldCache = Identity.readCachedEntries(assistant.dir, 'm00111111');
    assert.equal(oldCache.a00100001, undefined, '换号中止不应把 error 写入旧账号缓存');

    // 4) 登录状态短暂变为 unknown（如启动默认 / 自动续期期间）不应误判为换号，补名照常完成
    let authState = { state: 'online', login: { ok: true, uid: 'm00333333' } };
    let unknownCalls = 0;
    const caUnk = path.join(dir, 'ca-unknown');
    fs.mkdirSync(caUnk, { recursive: true });
    const aUnk = new CompanyAssistant({ dataDir: caUnk, noTools: true, noTimer: true, now: () => t0, resolveCli: () => null });
    try {
      aUnk.auth.status = () => authState;
      aUnk.welink = async (_args, opts) => {
        unknownCalls += 1;
        authState = { state: 'unknown', login: null }; // 排队/续期期间暂为 unknown
        opts?.beforeRun?.();
        return okJson({ code: '0', users: [{ w3Account: 'a00100001', chineseName: '张三' }] });
      };
      aUnk.scheduleNameResolve('m00333333', ['a00100001']);
      await aUnk.nameResolveJob;
      assert.equal(unknownCalls, 1);
      assert.equal(Identity.lookupName(Identity.readCachedEntries(aUnk.dir, 'm00333333'), 'a00100001'), '张三', 'unknown 状态不应中止补名');

      // account-mismatch 与 signed-out 仍立即中止
      for (const bad of [{ state: 'account-mismatch', login: { ok: false, uid: 'm00333333', clientAccount: 'm00444444' } }, { state: 'signed-out', login: { ok: false } }]) {
        authState = { state: 'online', login: { ok: true, uid: 'm00333333' } };
        aUnk.welink = async (_args, opts) => { authState = bad; opts?.beforeRun?.(); return okJson({ code: '0', users: [{ w3Account: 'b00200002', chineseName: '不应写入' }] }); };
        aUnk.scheduleNameResolve('m00333333', ['b00200002']);
        await aUnk.nameResolveJob;
        assert.equal(Identity.readCachedEntries(aUnk.dir, 'm00333333').b00200002, undefined, `${bad.state} 应中止且不污染缓存`);
      }
    } finally {
      aUnk.close();
    }
  } finally {
    assistant?.close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
