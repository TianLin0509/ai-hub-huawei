'use strict';
// 数字分身 FleetService 按需轮询回归测试（以 aa9e91cab 为基线，每条在旧代码上必败）：
// 1. 启用 / 停用单个分身：所有分身停用后 30 秒定时器立即卸载（含重启冷启动不挂定时器），重新启用后立即重挂并吸收停用期间新消息；
// 2. 全部暂停：pauseAll(true) 后定时器立即卸载（调用 status() 不误重挂、暂停态 closeIdle 不后台重建 memory.md）；
// 3. 全部恢复：pauseAll(false) 立即重挂定时器并即时跑一拍巡检，不干等 30 秒、不漏暂停期间消息；
// 4. 切换 WeLink 账号：切到已暂停/全停用/无分身账号立即停定时器，切回有启用分身账号立即重挂并即时吸收该账号新消息。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FleetService } = require('../core/avatar/fleet');
const welink = require('../core/company-assistant/welink');

const USER_A = 'm00000001';
const USER_B = 'm00000002';
const T0 = Date.UTC(2026, 11, 25, 10, 0, 0);
const G1 = { id: 'g1', name: '产品答疑群', group: true };

let msgSeq = 0;
function makeMsg(conv, uid, account, text, at) {
  return {
    key: String(800000 + (++msgSeq)),
    conv,
    account,
    sender: account === uid ? '我' : account,
    mine: account === uid,
    text,
    at,
    contentType: 'TEXT_MSG',
  };
}

function createTimerHarness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-ondemand-timer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const world = {
    now: T0,
    uid: USER_A,
    loggedIn: true,
    messagesByUid: { [USER_A]: {}, [USER_B]: {} },
    historyByUid: { [USER_A]: {}, [USER_B]: {} },
    sessions: new Map(),
    created: [],
    closed: [],
    final: null,
  };

  const assistant = {
    snapshot: () => (world.loggedIn && world.uid
      ? {
          at: world.now,
          login: { ok: true, uid: world.uid },
          conversations: [G1],
          messages: world.messagesByUid[world.uid] || {},
        }
      : null),
    settings: () => ({ myName: '测试员' }),
    auth: {
      status: () => (world.loggedIn && world.uid
        ? { state: 'online', login: { ok: true, uid: world.uid } }
        : { state: 'signed-out', login: { ok: false } }),
    },
    archive: {
      owner: () => (world.loggedIn ? world.uid : null),
      read: () => [],
      loadIndex: () => ({ names: {} }),
    },
    welink: async (args, opts = {}) => {
      welink.checkArgs(args, opts);
      if (args[1] === 'query-history-message') {
        const rows = (world.historyByUid[world.uid] || {})[args[3]] || [];
        return { code: 0, stdout: JSON.stringify({ chatInfo: rows }), stderr: '' };
      }
      if (args[1] === 'query-recent-conversation') {
        return { code: 0, stdout: JSON.stringify({ conversation_info: [] }), stderr: '' };
      }
      if (args[0] === 'search') return { code: 0, stdout: '{}', stderr: '' };
      await opts.beforeRun?.();
      return { code: 0, stdout: JSON.stringify({ code: 0, data: { msgId: '9100' } }), stderr: '' };
    },
  };

  const makeService = () => {
    const svc = new FleetService({
      dataDir: dir,
      getAssistant: () => assistant,
      now: () => world.now,
      pollMs: 1,
      listBackends: () => ({
        rows: [
          { id: 'auto', usable: true, models: [] },
          { id: 'p1', pool: true, usable: true, models: ['GLM-5.2-WX'], activeSessions: 0 },
        ],
      }),
      createSession: async (kind, opts) => {
        world.created.push({ kind, opts });
        world.sessions.set(opts.id, { id: opts.id, status: 'idle', cwd: opts.cwd });
        return { id: opts.id };
      },
      getSession: id => world.sessions.get(id),
      closeSession: async id => {
        world.closed.push(id);
        world.sessions.delete(id);
      },
      sendPrompt: async (id, text) => {
        const cwd = world.sessions.get(id).cwd;
        const file = /处理 (task-\d+\.json)/.exec(text)[1];
        const task = JSON.parse(fs.readFileSync(path.join(cwd, file), 'utf8'));
        const marker = /\[分身回执:[^\]]+\]/.exec(text)[0];
        const rows = task.items.map(i => ({
          id: i.id,
          action: 'draft',
          reply: '已收到并核对：' + i.text.slice(0, 16),
          confidence: 85,
          basis: '说明书',
          why: '命中常见问题',
        }));
        world.final = { text: JSON.stringify(rows) + '\n' + marker };
        return { ok: true };
      },
      lastFinal: () => world.final,
    });
    t.after(() => svc.close());
    return svc;
  };

  const settle = async svc => {
    for (let i = 0; i < 300 && (svc.running.size || svc.ticking); i += 1) {
      await new Promise(r => setTimeout(r, 5));
    }
  };

  return { dir, world, assistant, makeService, settle };
}

test('1. 启用与停用切换：所有分身设为 enabled:false 时立即停止 30s 定时器（冷启动亦不挂载），重新启用后立即重挂且不漏消息', async t => {
  const h = createTimerHarness(t);
  const service = h.makeService();
  service.start();
  assert.equal(service.timer, null, '初始无分身不挂定时器');

  const created = await service.create({ expectedOwner: service.owner(), tpl: 'qa', targets: [{ id: G1.id, name: G1.name, type: 'group' }] });
  const avId = created.createdId;
  await h.settle(service);
  assert.ok(service.timer, '启用分身创建后应挂载 30s 定时器');

  // 停用唯一分身：30s 定时器必须立即停掉，且 status() 不会把它误挂回来
  await service.update(avId, { enabled: false });
  await h.settle(service);
  assert.equal(service.timer, null, '所有分身均停用后必须立即卸载 30s 轮询定时器');
  service.status();
  assert.equal(service.timer, null, '停用状态下读取 status() 不得误重挂定时器');

  // 模拟冷启动（磁盘仅有 enabled:false 分身，含未登录与已登录两态）：start() 不得挂 30s 空轮询
  h.world.loggedIn = false;
  const coldBoot = h.makeService();
  coldBoot.start();
  assert.equal(coldBoot.timer, null, '磁盘分身全部为停用态时冷启动不得挂载 30s 定时器');
  coldBoot.close();
  h.world.loggedIn = true;

  // 停用期间群里来了新提问，重新启用后立即重挂定时器并立刻跑巡检吸收消息（不等 30s）
  h.world.now += 60000;
  h.world.messagesByUid[USER_A].g1 = [makeMsg('g1', USER_A, 'zhangsan', '停用期间新消息：启动中心在哪选模型？', h.world.now)];
  await service.update(avId, { enabled: true });
  await h.settle(service);
  assert.ok(service.timer, '重新启用分身后应立即恢复 30s 定时器');
  const st = service.status();
  assert.equal(st.items.length, 1, '重新启用后应立即吸收停用期间的新消息，不漏消息');
  assert.match(st.items[0].text, /停用期间新消息/);
});

test('2. 全部暂停切换：pauseAll(true) 后立即卸载 30s 定时器，status() 与冷启动不误重挂，暂停态不后台重建 memory.md', async t => {
  const h = createTimerHarness(t);
  const service = h.makeService();
  service.start();

  const created = await service.create({ expectedOwner: service.owner(), tpl: 'qa', targets: [{ id: G1.id, name: G1.name, type: 'group' }] });
  const avId = created.createdId;
  await h.settle(service);
  assert.ok(service.timer, '创建启用分身后定时器在跑');

  // 点击全部暂停（内部会调 saveFleet + status()）
  service.pauseAll(true);
  await h.settle(service);
  assert.equal(service.timer, null, 'pauseAll(true) 后必须立即卸载 30s 轮询定时器');
  service.status();
  assert.equal(service.timer, null, '暂停态反复调 status() 不得重新挂起定时器');

  // 冷启动磁盘为 paused:true 时，start() 不挂定时器
  const restarted = h.makeService();
  restarted.start();
  assert.equal(restarted.timer, null, '磁盘处于全部暂停态时重启 Hub 不得挂起 30s 轮询');
  restarted.close();

  // 暂停态即使超过 MEMORY_TTL_MS，closeIdle 也不能后台重扫档案写 memory.md
  const memBefore = service.state(USER_A, avId).memoryAt;
  h.world.now += 2 * 86400000;
  await service.closeIdle(USER_A, service.fleet(USER_A));
  assert.equal(service.state(USER_A, avId).memoryAt, memBefore, '暂停态不得后台触发 buildMemory 写盘');
});

test('3. 全部恢复切换：pauseAll(false) 立即重挂 30s 定时器并即时触发一拍巡检，不干等 30 秒且不漏暂停期间消息', async t => {
  const h = createTimerHarness(t);
  const service = h.makeService();
  service.start();

  await service.create({ expectedOwner: service.owner(), tpl: 'qa', targets: [{ id: G1.id, name: G1.name, type: 'group' }] });
  await h.settle(service);
  service.pauseAll(true);
  await h.settle(service);
  service.idleStop(); // 单独隔离前置暂停态，专门验证 pauseAll(false) 恢复动作自身重挂定时器并即时巡检

  // 暂停期间来了新消息
  h.world.now += 60000;
  h.world.messagesByUid[USER_A].g1 = [makeMsg('g1', USER_A, 'lisi', '暂停期间提问：怎么查看我的操作日志？', h.world.now)];
  assert.equal(service.status().items.length, 0, '暂停期间不处理新消息');

  // 点击全部恢复（测试不手动调 service.tick()，验证 pauseAll(false) 自身立即拉起巡检）
  service.pauseAll(false);
  await new Promise(r => setTimeout(r, 20));
  await h.settle(service);

  assert.ok(service.timer, 'pauseAll(false) 后必须立即重挂 30s 定时器');
  const items = service.status().items;
  assert.equal(items.length, 1, 'pauseAll(false) 恢复后应立即跑一拍巡检吸收消息，无需干等 30 秒');
  assert.match(items[0].text, /暂停期间提问/);
});

test('4. 切换 WeLink 账号：切到已暂停/无启用分身账号立即停定时器，切回有启用分身账号立即重挂并即时吸收消息不漏收', async t => {
  const h = createTimerHarness(t);
  const service = h.makeService();
  service.start();

  // USER_A 建一个启用中的分身
  await service.create({ expectedOwner: service.owner(), tpl: 'qa', targets: [{ id: G1.id, name: G1.name, type: 'group' }] });
  await h.settle(service);
  assert.ok(service.timer, 'USER_A 有启用分身时定时器运行中');

  // USER_B 磁盘上有分身但处于 paused: true
  service.legacy.write(USER_B, 'fleet.json', {
    version: 1,
    paused: true,
    avatars: [{ id: 'av-b1', name: 'B的分身', enabled: true, tpl: 'qa', kind: 'pick', action: 'draft', targets: [{ id: G1.id, name: G1.name, type: 'group' }] }],
  });

  // 切换 WeLink 登录到 USER_B：定时器必须立即停掉
  h.world.uid = USER_B;
  service.onAuthChanged();
  await h.settle(service);
  assert.equal(service.timer, null, '切到已暂停分身的 WeLink 账号 USER_B 后必须立即停止 30s 定时器');
  service.status();
  assert.equal(service.timer, null, '在 USER_B 账号下读 status() 不得误挂定时器');

  // 期间 USER_A 收到一条新消息；切回 USER_A 后（不手动调 service.tick()）必须立即重挂定时器并吸收消息
  h.world.now += 60000;
  h.world.messagesByUid[USER_A].g1 = [makeMsg('g1', USER_A, 'wangwu', '账号切回测试消息：如何切换主题颜色？', h.world.now)];
  h.world.uid = USER_A;
  service.onAuthChanged();
  await new Promise(r => setTimeout(r, 20));
  await h.settle(service);

  assert.ok(service.timer, '切回有启用分身的 USER_A 后必须立即重挂 30s 定时器');
  const items = service.status().items;
  assert.equal(items.length, 1, '切回 USER_A 后应立即触发巡检吸收新消息，不漏消息');
  assert.match(items[0].text, /账号切回测试消息/);
});

test('5. 暂停或停用时若有存活的底层分身会话，停止 30s 轮询后仍通过单发空闲定时器到期回收会话不泄漏', async t => {
  const h = createTimerHarness(t);
  let customIdleMs = 60;
  const service = new FleetService({
    ...h.makeService().d,
    getIdleMs: () => customIdleMs,
  });
  t.after(() => service.close());
  service.start();

  const created = await service.create({ expectedOwner: service.owner(), tpl: 'qa', targets: [{ id: G1.id, name: G1.name, type: 'group' }] });
  const avId = created.createdId;
  await h.settle(service);

  // 确保底层会话已创建且存活
  await service.warm(USER_A, avId);
  const sid = service.state(USER_A, avId).session?.id;
  assert.ok(sid && h.world.sessions.has(sid), '暂停前底层分身会话处于存活态');

  // 全部暂停：30s 轮询 timer 立即为 null，改挂单发 idleReapTimer，到期后自动回收存活会话并归零所有定时器
  service.pauseAll(true);
  assert.equal(service.timer, null, '暂停后 30s 周期轮询立即停止');
  assert.ok(service.idleReapTimer, '存在存活会话时应挂单发空闲回收定时器');

  h.world.now += 1000;
  await new Promise(r => setTimeout(r, 140));
  assert.equal(h.world.sessions.has(sid), false, '单发空闲定时器到期后底层会话已自动关闭回收');
  assert.equal(service.state(USER_A, avId).session, null);
  assert.equal(service.timer, null);
  assert.equal(service.idleReapTimer, null);
});

test('6. 审查 P1 回归：暂停后若分身后台会话正被查看且已超空闲期限，单发回收续排必须遵守最小间隔退避，绝不 20ms 高频空转，离开查看后正常回收', async t => {
  const h = createTimerHarness(t);
  let viewing = true;
  const service = new FleetService({
    ...h.makeService().d,
    getIdleMs: () => 120,
    isViewing: () => viewing,
  });
  t.after(() => service.close());
  service.start();

  const created = await service.create({ expectedOwner: service.owner(), tpl: 'qa', targets: [{ id: G1.id, name: G1.name, type: 'group' }] });
  const avId = created.createdId;
  await h.settle(service);
  await service.warm(USER_A, avId);
  const sid = service.state(USER_A, avId).session?.id;
  assert.ok(sid && h.world.sessions.has(sid));

  let closeIdleCalls = 0;
  const origCloseIdle = service.closeIdle.bind(service);
  service.closeIdle = async (...args) => {
    closeIdleCalls += 1;
    return origCloseIdle(...args);
  };

  // 时间已超过 idleMs（过期态），点暂停触发首次单发回收；因 viewing=true 跳过回收，续排必须按 min(idleMs, 60s)=120ms 退避，而非 20ms 空转
  h.world.now += 5000;
  service.pauseAll(true);
  await new Promise(r => setTimeout(r, 220));
  assert.ok(closeIdleCalls >= 1 && closeIdleCalls <= 3, `viewing=true 期间不得 20ms 空转（220ms 内实际调用 ${closeIdleCalls} 次）`);
  assert.equal(h.world.sessions.has(sid), true, '正被查看期间不误关会话');

  // 用户离开后台会话：下一次退避到期即回收并彻底停止所有定时器
  viewing = false;
  await new Promise(r => setTimeout(r, 200));
  assert.equal(h.world.sessions.has(sid), false, '离开查看后下一拍即完成回收');
  assert.equal(service.timer, null);
  assert.equal(service.idleReapTimer, null);
});
