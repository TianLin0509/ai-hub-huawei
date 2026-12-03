'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fakeNet } = require('../core/community-crew/fake-net');
const { createCrewService } = require('../core/community-crew/service');
const seal = require('../core/community-crew/seal');

const names = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'grace', 'heidi', 'ivan', 'judy'];

async function network(t, count) {
  const artifacts = path.join(__dirname, '..', 'artifacts');
  fs.mkdirSync(artifacts, { recursive: true });
  const root = fs.mkdtempSync(path.join(artifacts, 'crew-multiplayer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hosts = names.slice(0, count).map((nick, i) => ({
    nick, ip: '10.21.0.' + (i + 1), dataDir: path.join(root, nick, 'data'),
    shareDir: path.join(root, nick, 'share'), online: true, readers: new Set(), probes: [], calls: 0,
  }));
  const net = Object.fromEntries(hosts.map(h => [h.ip, { name: h.nick, path: h.shareDir }]));
  let time = Date.now();
  for (const host of hosts) {
    const cfg = path.join(root, host.nick + '.json');
    fs.writeFileSync(cfg, JSON.stringify({ self: host.ip, net }));
    const { shareTools } = fakeNet(cfg);
    shareTools.inboundSmbPeers = async () => [...host.readers];
    host.restart = () => {
      host.svc = createCrewService({
        dataDir: host.dataDir, shareTools, ipCandidates: () => [host.ip], now: () => time + (host.skew || 0),
        profile: () => ({ nick: host.nick }), runModel: async () => { host.calls++; return 'draft'; },
        probeSmb: async ip => {
          host.probes.push(ip);
          const target = hosts.find(other => other.ip === ip);
          if (target?.online) target.readers.add(host.ip);
          return !!target?.online;
        },
      });
      host.h = host.svc.handlers;
    };
    host.restart();
    await host.h['detect-share']();
  }
  async function round(active = hosts, ms = 31000) {
    time += ms;
    for (const h of active.filter(h => h.online)) await h.svc.pollOnce();
  }
  return { hosts, round, advance(ms) { time += ms; } };
}

const view = (h, id) => h.svc.snapshot().crews.find(c => c.id === id);
const member = (h, id, nick) => view(h, id).members.find(m => m.nick === nick);
const mailbox = (h, id, file) => path.join(h.shareDir, 'ai-hub-community', 'crews', id, h.svc.snapshot().me.id, file);

async function form(n, hosts = n.hosts) {
  const [owner, ...others] = hosts;
  const { crew } = await owner.h['new-crew']({ name: 'group' });
  const { message } = await owner.h.invite({ crewId: crew.id });
  for (const h of others) await h.h.join({ text: message });
  for (let i = 0; i < 4; i++) await n.round(hosts);
  for (const h of hosts) assert.deepEqual(view(h, crew.id).members.map(m => m.nick).sort(), hosts.map(m => m.nick).sort());
  return { id: crew.id, message };
}

test('五人共用邀请，队长下线后在线成员独立接纳新人并互发公告', async t => {
  const n = await network(t, 6);
  const [alice, bob, , , , frank] = n.hosts;
  const { id, message } = await form(n, n.hosts.slice(0, 5));
  alice.online = false;
  await assert.rejects(frank.h.join({ text: message }), /连不到对方电脑/);
  assert.equal(frank.svc.snapshot().crews.length, 0);
  const replacement = await bob.h.invite({ crewId: id });
  await frank.h.join({ text: replacement.message });
  await frank.h.say({ crewId: id, text: 'hello from frank' });
  for (let i = 0; i < 4; i++) await n.round();
  for (const h of n.hosts.slice(1)) {
    assert.equal(view(h, id).members.length, 6);
    assert.equal(view(h, id).items.filter(i => i.text === 'hello from frank').length, 1);
  }
});

test('同时加入两个团队，离队消息经在线成员转达，另一队仍可用', async t => {
  const n = await network(t, 4);
  const [alice, bob, carol, dave] = n.hosts;
  const { id } = await form(n);
  const other = (await form(n, [bob, carol])).id;
  await bob.h.leave({ crewId: id });
  await n.round([alice]);
  bob.online = false;
  await n.round([carol, dave], 180000);
  // 退出者已经关机，发布同一退队记录的成员仍可让其他人移出旧名单。
  await alice.svc.publishAll();
  await n.round([carol, dave]);
  assert.equal(member(carol, id, 'bob'), undefined);
  assert.equal(member(dave, id, 'bob'), undefined);
  bob.online = true;
  await bob.h.say({ crewId: other, text: 'second group only' });
  await n.round([carol], 6 * 60000);
  assert.ok(view(carol, other).items.some(i => i.text === 'second group only'));
  assert.ok(!view(carol, id).items.some(i => i.text === 'second group only'));
});

test('旧名片无版本、回执和 agent 字段；慢十分钟仍在线，离线五天后补收保留期内的信', async t => {
  const n = await network(t, 2);
  const [alice, bob] = n.hosts;
  const { id } = await form(n);
  alice.skew = -600000;
  await alice.svc.publishAll();
  const key = alice.svc._state().crews[0].key;
  const file = mailbox(alice, id, 'card.bin');
  const card = seal.openJson(key, fs.readFileSync(file));
  delete card.ver; delete card.rx; delete card.agent;
  fs.writeFileSync(file, seal.sealJson(key, card));
  await bob.h.say({ crewId: id, text: 'old peer' });
  await n.round([bob]);
  const peer = member(bob, id, 'alice');
  assert.deepEqual([peer.online, peer.ver, peer.agent.state], [true, '', 'idle']);
  assert.deepEqual(view(bob, id).items.find(i => i.text === 'old peer').delivery, { read: 0, total: 1 });
  bob.online = false;
  await alice.h.say({ crewId: id, text: 'keep me' });
  await n.round([alice], 5 * 86400000);
  bob.online = true;
  await n.round([bob]);
  assert.equal(view(bob, id).items.filter(i => i.text === 'keep me').length, 1);
});

test('重复粘贴同一邀请不会再发入队公告', async t => {
  const n = await network(t, 2);
  const [alice, bob] = n.hosts;
  const { id, message } = await form(n);
  await bob.h.join({ text: message });
  await n.round([alice]);
  assert.equal(view(alice, id).items.filter(i => i.text === '我加入团队啦！').length, 1);
});

test('同一身份在两台电脑在线时继续读已连通的信箱，原地址下线后切换', async t => {
  const n = await network(t, 3);
  const [alice, bob, second] = n.hosts;
  const { id, message } = await form(n, [alice, bob]);
  second.svc._state().me.id = bob.svc.snapshot().me.id;
  await second.h.join({ text: message });
  await n.round([alice]);
  assert.equal(view(alice, id).members.length, 2);
  assert.equal(view(alice, id).members.find(m => !m.me).ip, bob.ip);
  bob.online = false;
  for (let i = 0; i < 3; i++) await n.round([alice]);
  assert.equal(view(alice, id).members.find(m => !m.me).ip, second.ip);
});

for (const mode of ['wrong-key', 'truncated']) {
  test('名片异常持续多轮仍报错，恢复后才收信 ' + mode, async t => {
    const n = await network(t, 2);
    const [alice, bob] = n.hosts;
    const { id } = await form(n);
    const file = mailbox(alice, id, 'card.bin');
    const original = fs.readFileSync(file);
    await alice.h.say({ crewId: id, text: 'after recovery' });
    fs.writeFileSync(file, mode === 'wrong-key' ? seal.sealJson(seal.newKey(), { id: 'alice' }) : original.subarray(0, 11));
    await n.round([bob]); await n.round([bob]);
    assert.ok(member(bob, id, 'alice').error);
    assert.ok(!view(bob, id).items.some(i => i.text === 'after recovery'));
    fs.writeFileSync(file, original);
    await n.round([bob]);
    assert.equal(member(bob, id, 'alice').error, '');
    assert.equal(view(bob, id).items.filter(i => i.text === 'after recovery').length, 1);
  });
}



async function eventually(check) {
  const end = Date.now() + 5000;
  while (!check() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check(), '等待收件处理完成');
}

test('四人同时提问、公告、分享，接收方重启以后每人每类各一份', async t => {
  const n = await network(t, 5);
  const [alice, ...writers] = n.hosts;
  const { id } = await form(n);
  const to = alice.svc.snapshot().me.id;
  await Promise.all(writers.map(async h => {
    const file = path.join(h.dataDir, h.nick + '.txt');
    fs.writeFileSync(file, h.nick);
    await Promise.all([
      h.h.ask({ crewId: id, to, text: h.nick + ' review?' }),
      h.h.say({ crewId: id, text: h.nick + ' news' }),
      h.h['share-send']({ crewId: id, dir: file, to }),
    ]);
  }));
  await n.round([alice]);
  const inbound = () => view(alice, id).items.filter(i => !i.mine && i.text !== '我加入团队啦！');
  await eventually(() => alice.calls === writers.length && inbound().filter(i => i.type === 'share').every(i => i.local?.state === 'done'));
  for (const i of inbound().filter(i => i.type === 'share')) {
    assert.equal(fs.readFileSync(path.join(i.local.path, i.share.name), 'utf8'), i.share.name.split('.')[0]);
  }
  const expected = inbound().map(i => i.id).sort();
  for (const type of ['say', 'ask', 'share']) assert.equal(inbound().filter(i => i.type === type).length, writers.length);
  await eventually(() => inbound().filter(i => i.type === 'ask').every(i => i.reply || i.draft));
  alice.restart();
  await n.round([alice]); await n.round([alice]);
  assert.deepEqual(inbound().map(i => i.id).sort(), expected);
  assert.equal(alice.calls, writers.length);
});

test('最后一次收信写日志中断后重启，重新拉取得到公告', async t => {
  const n = await network(t, 2);
  const [alice, bob] = n.hosts;
  const { id } = await form(n);
  await alice.h.say({ crewId: id, text: 'survive restart' });
  const toLog = path.join(bob.dataDir, 'community', 'crew', 'log-' + id + '.json');
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (src, dst) => {
    if (dst === toLog) throw Object.assign(new Error('模拟本次日志写入中断'), { code: 'EIO' });
    return rename(src, dst);
  });
  await assert.rejects(n.round([bob]), /写入中断/);
  fault.mock.restore();
  bob.restart();
  await n.round([bob]); await n.round([bob]);
  assert.equal(view(bob, id).items.filter(i => i.text === 'survive restart').length, 1);
});

test('新信读取中断或共享无权限时其他成员照常收件，权限恢复后补读', async t => {
  const n = await network(t, 3);
  const [alice, bob, carol] = n.hosts;
  const { id } = await form(n);
  const target = mailbox(bob, id, 'feed.bin');
  const read = fs.promises.readFile;
  let failure = 'EIO';
  t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
    if (file === target && failure) {
      if (failure === 'EIO') {
        const fh = await fs.promises.open(file, 'r');
        try { await fh.read(Buffer.alloc(12), 0, 12, 0); } finally { await fh.close(); }
      }
      throw Object.assign(new Error('模拟网络读取失败'), { code: failure });
    }
    return read(file, ...args);
  });
  await bob.h.say({ crewId: id, text: 'retry later' });
  await carol.h.say({ crewId: id, text: 'other sender' });
  await n.round([alice]);
  assert.ok(view(alice, id).items.some(i => i.text === 'other sender'));
  assert.ok(!view(alice, id).items.some(i => i.text === 'retry later'));
  failure = 'EACCES';
  await n.round([alice]);
  assert.match(member(alice, id, 'bob').error, /读取权限/);
  failure = '';
  await n.round([alice]); await n.round([alice]);
  assert.equal(view(alice, id).items.filter(i => i.text === 'retry later').length, 1);
});

test('大动态文件仍能收件，单条最大文件清单和普通消息按原顺序保留', async t => {
  const n = await network(t, 2);
  const [alice, bob] = n.hosts;
  const { id } = await form(n);
  const from = alice.svc.snapshot().me.id;
  const key = alice.svc._state().crews[0].key;
  const files = Array.from({ length: 3000 }, (_, n) => ({ n, size: 128000, rel: 'dir/' + 'x'.repeat(120) + n }));
  const items = Array.from({ length: 12 }, (_, i) => ({
    id: 'item' + i, at: Date.now(), from, to: '*', type: 'share',
    share: { id: (0x10000000 + i).toString(16), files, count: files.length, size: 128000 * files.length, name: 'bundle', exp: Date.now() + 86400000 },
  }));
  items.push({ id: 'end', at: Date.now(), from, to: '*', type: 'say', text: 'last' });
  const bytes = seal.sealJson(key, { items });
  assert.ok(bytes.length > 5 * 1024 ** 2);
  fs.writeFileSync(mailbox(alice, id, 'feed.bin'), bytes);
  await n.round([bob]);
  assert.deepEqual(view(bob, id).items.slice(-items.length).map(i => i.id), items.map(i => i.id));
  t.diagnostic('合法大 feed 密文字节 ' + bytes.length);
});

test('十人全连通，统计一人及全队每轮读取请求、端口探测和耗时', async t => {
  const n = await network(t, 10);
  const { id } = await form(n);
  // 先让所有名片回执收敛，再统计无新邮件的一轮。每台 Hub 单独执行一轮以模拟独立进程。
  for (let j = 0; j < 2; j++) await n.round();
  const mailboxes = n.hosts.map(h => h.shareDir + path.sep);
  const ops = { stat: 0, readFile: 0, readdir: 0 };
  let active = 0, peak = 0;
  for (const op of Object.keys(ops)) {
    const original = fs.promises[op];
    t.mock.method(fs.promises, op, async (file, ...args) => {
      if (!mailboxes.some(p => String(file).startsWith(p))) return original(file, ...args);
      ops[op]++; active++; peak = Math.max(peak, active);
      try { return await original(file, ...args); } finally { active--; }
    });
  }
  const samples = [];
  for (const host of n.hosts) {
    host.probes.length = 0;
    const before = ops.stat, start = performance.now();
    await host.svc.pollOnce();
    samples.push(Number((performance.now() - start).toFixed(2)));
    assert.equal(new Set(host.probes).size, 9);
    assert.equal(ops.stat - before, 18);
    assert.equal(view(host, id).members.length, 10);
  }
  assert.deepEqual(ops, { stat: 180, readFile: 0, readdir: 0 });
  assert.ok(peak <= 4);
  t.diagnostic(JSON.stringify({ ms: samples, operations: ops, portProbes: n.hosts.map(h => h.probes.length), peak }));
});



test('来信落盘失败时不提前发布回执，下次轮询能在原进程补存', async t => {
  const n = await network(t, 2);
  const [alice, bob] = n.hosts;
  const { id } = await form(n);
  await alice.h.say({ crewId: id, text: 'ack after save' });
  const toLog = path.join(bob.dataDir, 'community', 'crew', 'log-' + id + '.json');
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (src, dst) => {
    if (dst === toLog) throw new Error('模拟日志不可写');
    return rename(src, dst);
  });
  await assert.rejects(n.round([bob]), /模拟日志不可写/);
  fault.mock.restore();
  assert.ok(!fs.readdirSync(path.dirname(toLog)).some(name => name.startsWith(path.basename(toLog) + '.') && name.endsWith('.tmp')));
  await n.round([alice]);
  const receipt = () => view(alice, id).items.find(i => i.text === 'ack after save').delivery.read;
  assert.equal(receipt(), 0);
  await n.round([bob]);
  await n.round([alice]);
  assert.equal(receipt(), 1);
  assert.equal(JSON.parse(fs.readFileSync(toLog, 'utf8')).items.filter(i => i.text === 'ack after save').length, 1);
});

test('重启时保留排队提问，恢复为本人可回信的状态', async t => {
  const n = await network(t, 2);
  const [alice, bob] = n.hosts;
  const { id } = await form(n);
  const question = await alice.h.ask({ crewId: id, to: bob.svc.snapshot().me.id, text: 'review?' });
  const file = path.join(bob.dataDir, 'community', 'crew', 'log-' + id + '.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const sent = view(alice, id).items.find(i => i.id === question.id);
  saved.items.push({ id: sent.id, from: sent.from, at: sent.at, type: 'ask', to: sent.to, text: sent.text, status: 'queued' });
  fs.writeFileSync(file, JSON.stringify(saved));
  bob.restart();
  await n.round([bob]);
  assert.equal(view(bob, id).items.find(i => i.id === question.id).status, 'wait');
  assert.equal(bob.calls, 0);
  await bob.h['answer-draft']({ crewId: id, id: question.id, text: 'manual answer' });
  await n.round([alice]);
  assert.equal(view(alice, id).items.find(i => i.id === question.id).answer.text, 'manual answer');
});

test('起草者时钟慢十分钟，按他自己的名片时间显示正在起草', async t => {
  const n = await network(t, 2);
  const [alice, bob] = n.hosts;
  const { id } = await form(n);
  bob.skew = -600000;
  await bob.svc.publishAll();
  const file = mailbox(bob, id, 'card.bin');
  const key = bob.svc._state().crews[0].key;
  const card = seal.openJson(key, fs.readFileSync(file));
  card.agent = { state: 'drafting', for: alice.svc.snapshot().me.id, at: card.at - 1000, ask: 'sample' };
  fs.writeFileSync(file, seal.sealJson(key, card));
  await n.round([alice]);
  assert.equal(member(alice, id, 'bob').agent.state, 'drafting');
  n.advance(6 * 60000);
  assert.equal(member(alice, id, 'bob').agent.state, 'idle');
});

test('旧版对端没有回执时，来信页如实显示尚无回执', () => {
  const { statusPill } = require('../renderer/community-crew');
  const html = statusPill({ mine: true, type: 'ask', status: 'sent', delivery: { step: '', total: 1, read: 0 } });
  assert.match(html, /尚无回执/);
});



test('本地收件日志持续不可写期间不启动模型，恢复后问题可人工接手', async t => {
  const n = await network(t, 2);
  const [alice, bob] = n.hosts;
  const { id } = await form(n);
  const docs = path.join(bob.dataDir, 'answers');
  fs.mkdirSync(docs);
  fs.writeFileSync(path.join(docs, 'guide.md'), '参考资料');
  await bob.h['set-settings']({ answerDir: docs });
  const toLog = path.join(bob.dataDir, 'community', 'crew', 'log-' + id + '.json');
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (src, dst) => {
    if (dst === toLog) throw new Error('模拟收信磁盘不可写');
    return rename(src, dst);
  });
  const request = await alice.h.ask({ crewId: id, to: bob.svc.snapshot().me.id, text: '周期是多少？' });
  await assert.rejects(n.round([bob]), /模拟收信磁盘不可写/);
  const incoming = () => view(bob, id).items.find(i => i.id === request.id);
  await eventually(() => incoming()?.status === 'wait');
  assert.equal(bob.calls, 0);
  fault.mock.restore();
  await n.round([bob]);
  bob.restart();
  await n.round([bob]);
  assert.equal(incoming().status, 'wait');
  assert.equal(bob.calls, 0);
});

test('旧邀请只含队长地址，队长在首次发现前离线，靠在线成员签发的邀请建立连接', async t => {
  const n = await network(t, 5);
  const [alice, bob, ...others] = n.hosts;
  const { crew } = await alice.h['new-crew']({ name: 'early disconnect' });
  const { message } = await alice.h.invite({ crewId: crew.id });
  for (const h of n.hosts.slice(1)) await h.h.join({ text: message });
  alice.online = false;
  await n.round(); await n.round();
  for (const h of n.hosts.slice(1)) {
    assert.deepEqual(view(h, crew.id).members.map(m => m.nick).sort(), ['alice', h.nick].sort());
  }
  const invitation = await bob.h.invite({ crewId: crew.id });
  for (const h of others) await h.h.join({ text: invitation.message });
  for (let i = 0; i < 4; i++) await n.round();
  for (const h of n.hosts.slice(1)) assert.equal(view(h, crew.id).members.length, 5);
});


test('Windows 短暂占用已发布的信箱，发件人只点一次公告即可送达', async t => {
  const n = await network(t, 2);
  const [alice, bob] = n.hosts;
  const { id } = await form(n);
  const feed = mailbox(alice, id, 'feed.bin');
  const rename = fs.promises.rename;
  let attempts = 0;
  t.mock.method(fs.promises, 'rename', (src, dst) => {
    if (dst === feed && ++attempts === 1) throw Object.assign(new Error('模拟文件正被读取'), { code: 'EPERM' });
    return rename(src, dst);
  });
  await alice.h.say({ crewId: id, text: 'publish once' });
  assert.equal(attempts, 2);
  await n.round([bob]);
  assert.equal(view(bob, id).items.filter(i => i.text === 'publish once').length, 1);
});
