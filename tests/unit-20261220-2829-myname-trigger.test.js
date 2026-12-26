'use strict';
// #2829（关联 #2716）回归单测：
// 1) namedInText / nameList：多空格、全角空格、NBSP、零宽空格、多称呼（逗号/斜杠）归一化匹配，仍严守 #55 边界（不误命中 @张三丰、邮箱、他人账号表）。
// 2) selfNames + accountEmail：改中文称呼后保留原 WeLink 拼音/工号别名（及去工号前缀），且按登录 uid 隔离不跨账号串用；user-info 有中文名时优先自动填入中文名。
// 3) markSelf：修改 myName 后对已缓存消息双向重标（无账号表且正文命中新称呼时从 atMe:false 升为 true；有他人账号表时不误升）。
// 4) AvatarFleet.tick / absorb：监听 myName 变化重标缓存并触发新消息；群内带 @ 但未命中称呼被跳过时留一条脱敏跳过记录（不含正文原文）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const D = require('../core/company-assistant/data');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { FleetService } = require('../core/avatar/fleet');

const T0 = Date.parse('2026-12-20T10:00:00+08:00');
const ME = 'x00200002';
const OTHER = 'y00300003';
const GROUP = 'g-2829';

test('#2829 namedInText 与 nameList：支持多称呼及空白/全角/NBSP/零宽空格归一化，保持 #55 严格边界', () => {
  assert.deepEqual(D.nameList(' 张三 ， zhangsan 00123456 / @小张 '), ['张三', 'zhangsan 00123456', '小张']);
  assert.equal(D.namedInText('@zhang  san\u00a000123456 看看', 'zhang san 00123456'), true);
  assert.equal(D.namedInText('@张三\u200b看看', '张三'), true);
  assert.equal(D.namedInText('@小张\u3000请看下', '张三, 小张'), true);
  // #55 边界不放松
  assert.equal(D.namedInText('@张三丰 请看下', '张三'), false);
  assert.equal(D.namedInText('发到 test' + '@zhangsan' + '.invalid 了', 'zhangsan'), false);
});

test('#2829 selfNames + 复审高危 1 & 中危 2：换号不串用 myName/welinkName；同拼音不同工号不误命中', () => {
  const s = { myName: '张三', myNameOwner: ME, welinkName: 'alice 00200002', welinkNameOwner: ME };
  const names = D.selfNames(s, { login: { uid: ME } }, ME);
  assert.ok(names.includes('张三'));
  assert.ok(names.includes('alice 00200002'));
  assert.ok(names.includes('alice'));

  // 群里按原拼音工号、纯短别名均命中，但明确写别人同拼音不同工号（@alice 00999999 / @张三(z00400004)）必须拒绝
  const [m1, m2, m3, m4] = D.messages({
    messages: [
      { msgId: '1', sender: OTHER, content: '@alice  00200002 看看', serverSendTime: T0 },
      { msgId: '2', sender: OTHER, content: '@alice 看看', serverSendTime: T0 + 1000 },
      { msgId: '3', sender: OTHER, content: '@alice 00999999 ok', serverSendTime: T0 + 2000 },
      { msgId: '4', sender: OTHER, content: '@张三(z00400004) 请看下', serverSendTime: T0 + 3000 },
    ],
  }, { id: GROUP, name: '研发群', group: true }, ME, { myName: names });
  assert.equal(m1.atMe, true);
  assert.equal(m2.atMe, true);
  assert.equal(m3.atMe, false, '同拼音不同工号不得由短别名误命中');
  assert.equal(m4.atMe, false, '括号内明确指向他人工号不得误命中');
  // 即使不传 ids 仅凭 selfNames 里的工号也能挡住 @alice 00999999 与无空格紧接中文的 @alice 00999999看下
  assert.equal(D.namedInText('@alice 00999999 ok', names), false);
  assert.equal(D.namedInText('@alice 00999999看下', names), false, '他人工号紧接中文正文不得误命中');
  assert.equal(D.namedInText('@alice 00200002看下', names), true, '本人工号紧接中文正文应正常命中');
  assert.equal(D.namedInText('@alice 00200002 ok', names), true);
  assert.equal(D.namedInText('@alice 看下', names), true);

  // 高危 1：换了另一个登录账号后，前一账号的 myName 与 welinkName 均不串用
  const otherNames = D.selfNames(s, { login: { uid: 'z00999999' } }, 'z00999999');
  assert.deepEqual(otherNames, []);
});

test('#2829 markSelf：改称呼后已缓存且无账号表的群消息从 atMe:false 升为 true；有他人账号表时不误升', () => {
  const rows = [
    { key: '1', conv: GROUP, group: true, account: OTHER, sender: '李四', mine: false, atMe: false, atAll: false, text: '@张三 看看', mentionEvidence: { atAccountList: [] } },
    { key: '2', conv: GROUP, group: true, account: OTHER, sender: '李四', mine: false, atMe: false, atAll: false, text: '@张三 看看', mentionEvidence: { atAccountList: ['z00400004'] } },
  ];
  const out = D.markSelf(rows, ME, '张三');
  assert.equal(out[0].atMe, true, '无账号表且命中新称呼应补标 atMe');
  assert.equal(out[1].atMe, false, '账号表指向别人时不得误标 atMe');
});

test('#2829 accountEmail：onebox user-info 优先填中文名并记录原 WeLink 显示名作别名', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-2829-svc-'));
  const a = new CompanyAssistant({
    dataDir: root,
    now: () => T0,
    noTimer: true,
    noTools: true,
    noPrewarm: true,
    bus: { latest: () => [], publish: () => true },
    welinkRun: async args => {
      if (args[0] === 'onebox' && args[1] === 'user-info') {
        return { code: 0, stdout: JSON.stringify({ data: { email: 'zs@example.invalid', name: 'zhangsan 00200002', cnName: '张三' } }), stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    },
    createSession: async () => ({ id: 's1' }),
    getSession: () => null,
    closeSession: async () => {},
    sendPrompt: async () => ({ ok: true }),
    readFinals: () => [],
  });
  t.after(() => { a.closed = true; a.welinkGate.flush?.(); fs.rmSync(root, { recursive: true, force: true }); });
  a.auth.status = () => ({ state: 'online', login: { ok: true, uid: ME } });
  await a.accountEmail();
  const s = a.settings();
  assert.equal(s.myName, '张三');
  assert.equal(s.myNameOwner, ME);
  assert.equal(s.welinkName, 'zhangsan 00200002');
  assert.equal(s.welinkNameOwner, ME);
});

test('#2829 复审中危 1 & 高危 1：已有邮箱老用户升级可补齐 welinkName 且保留手填称呼；异步换号不回写新账号', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-2829-upg-'));
  let curUid = ME;
  let now = T0;
  let userInfoCalls = 0;
  let markSecondEntered = null;
  const secondEntered = new Promise(r => { markSecondEntered = r; });
  let releasePending = null;
  const a = new CompanyAssistant({
    dataDir: root,
    now: () => now,
    sleep: async ms => { now += Math.max(1, Number(ms) || 1); },
    noTimer: true,
    noTools: true,
    noPrewarm: true,
    bus: { latest: () => [], publish: () => true },
    welinkRun: async args => {
      if (args[0] === 'onebox' && args[1] === 'user-info') {
        userInfoCalls += 1;
        if (userInfoCalls === 2) {
          markSecondEntered();
          await new Promise(r => { releasePending = r; });
        }
        return { code: 0, stdout: JSON.stringify({ data: { name: 'zhangsan 00200002' } }), stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    },
    createSession: async () => ({ id: 's1' }),
    getSession: () => null,
    closeSession: async () => {},
    sendPrompt: async () => ({ ok: true }),
    readFinals: () => [],
  });
  t.after(() => { a.closed = true; a.welinkGate.flush?.(); fs.rmSync(root, { recursive: true, force: true }); });
  a.auth.status = () => ({ state: 'online', login: { ok: true, uid: curUid } });
  // 老用户：已有邮箱、已手填中文名、无 welinkName、login 只有 uid 没有 name
  a.write('settings.json', { email: 'fixture@example.invalid', myName: '张三' });
  await a.ensureWelinkName(a.settings(), ME);
  assert.equal(userInfoCalls, 1);
  assert.equal(a.settings().myName, '张三', '不覆盖用户已填中文名');
  assert.equal(a.settings().myNameOwner, ME, '老用户首次补查时应补绑 myNameOwner 防止后续换号串用');
  assert.equal(a.settings().welinkName, 'zhangsan 00200002', '补齐原始显示名');
  assert.equal(a.settings().welinkNameOwner, ME);
  // 连续换号到另一账号后，不再命中前一号的「张三」
  assert.deepEqual(D.selfNames(a.settings(), { login: { uid: 'z00999999' } }, 'z00999999'), []);
  // 同天同 uid 不重复查
  await a.ensureWelinkName(a.settings(), ME);
  assert.equal(userInfoCalls, 1);

  // 异步请求途中切换账号：旧请求返回不得写进新账号
  curUid = 'z00999999';
  const pending = a.ensureWelinkName(a.settings(), 'z00999999');
  await secondEntered;
  curUid = 'w00888888';
  releasePending();
  await pending;
  assert.notEqual(a.settings().welinkNameOwner, 'w00888888');
  assert.notEqual(a.settings().myNameOwner, 'w00888888');
});

test('#2829 AvatarFleet：运行中改 myName 立即重标缓存、保留原拼音别名并触发；未命中带 @ 短句留脱敏跳过记录', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-2829-fleet-'));
  const world = {
    now: T0,
    settings: { myName: 'zhangsan 00200002', welinkName: 'zhangsan 00200002', welinkNameOwner: ME },
    history: [],
    snap: {
      at: T0,
      login: { ok: true, uid: ME, name: 'zhangsan 00200002' },
      conversations: [{ id: GROUP, name: '研发群', group: true }],
      messages: {},
    },
  };
  const assistant = {
    settings: () => world.settings,
    auth: { status: () => ({ state: 'online', login: { ok: true, uid: ME, name: 'zhangsan 00200002' } }) },
    archive: { owner: () => ME, read: () => [], loadIndex: () => ({ names: {} }) },
    snapshot: () => world.snap,
    welink: async args => {
      if (args[0] === 'im' && args[1] === 'query-history-message') {
        return { code: 0, stdout: JSON.stringify({ chatInfo: world.history }), stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    },
  };
  const fleet = new FleetService({
    dataDir: root,
    now: () => world.now,
    noTimer: true,
    pollMs: 1,
    getAssistant: () => assistant,
    createSession: async () => ({ id: 's-av' }),
    getSession: () => null,
    closeSession: async () => {},
    sendPrompt: async () => ({ ok: true }),
    readFinals: () => [],
  });
  fleet.pump = () => {};
  t.after(() => { fleet.close(); fs.rmSync(root, { recursive: true, force: true }); });

  const settle = async () => { for (let i = 0; i < 200 && (fleet.running.size || fleet.ticking); i += 1) await new Promise(r => setTimeout(r, 2)); };
  const tick = async () => { await settle(); await fleet.tick(); await settle(); };
  const created = await fleet.create({
    expectedOwner: ME,
    tpl: 'qa',
    name: '群分身',
    targets: [{ id: GROUP, type: 'group', name: '研发群' }],
  });
  await settle();
  const av = created.avatars[0];

  // 第 1 轮：myName 还是拼音工号，来了短句 @王五 看下（不匹配）应留一条脱敏跳过记录
  world.now = T0 + 10000;
  world.history = [
    { msgId: '1001', sender: OTHER, content: '@王五 看下', serverSendTime: T0 + 5000 },
  ];
  await tick();
  const st1 = fleet.state(ME, av.id);
  assert.equal(Object.keys(st1.items).length, 0);
  assert.equal(st1.stats.skipped, 1);
  assert.ok(st1.log.some(l => l.act === 'skip' && /未命中当前「我的名字」/.test(l.why)));
  assert.ok(!JSON.stringify(st1.log).includes('王五'), '跳过记录不得泄露聊天正文');

  // 第 2 轮：注入一条已在 live 缓存里的消息（atMe:false），随后改 myName 为中文「张三」
  fleet.merge(GROUP, [{
    key: '1000', conv: GROUP, convName: '研发群', group: true, account: OTHER, sender: '李四',
    mine: false, atMe: false, atAll: false, text: '@张三 看下', at: T0 - 1000, mentionEvidence: { atAccountList: [] },
  }]);
  assert.equal(fleet.messages(GROUP).find(m => m.key === '1000').atMe, false);

  world.settings = { myName: '张三', welinkName: 'zhangsan 00200002', welinkNameOwner: ME };
  world.now = T0 + 20000;
  // 同一轮来了两条新短消息：一条 @张三（中文短句）、一条 @zhangsan  00200002（原拼音多空格短句）
  world.history = [
    { msgId: '1002', sender: OTHER, content: '@张三 看下', serverSendTime: T0 + 15000 },
    { msgId: '1003', sender: OTHER, content: '@zhangsan  00200002 确认', serverSendTime: T0 + 16000 },
  ];
  await tick();

  // 1) 已缓存的 key=1000 在 myName 变更时立即重标为 atMe:true
  assert.equal(fleet.messages(GROUP).find(m => m.key === '1000').atMe, true);
  // 2) 新消息 @张三 与 @zhangsan  00200002 均被识别为 atMe:true 并进入待办
  assert.equal(fleet.messages(GROUP).find(m => m.key === '1002').atMe, true);
  assert.equal(fleet.messages(GROUP).find(m => m.key === '1003').atMe, true);
  const st2 = fleet.state(ME, av.id);
  assert.ok(Object.keys(st2.items).length >= 1, '改称呼后中文与原拼音 @ 消息均应触发入队');
});
