'use strict';
// #596 组队中途「找不到团队」：成员被 Hub 交付后自动收工（或负责人让它离队）后会话仍在用，
// 再 send/--deliver 不能报「你还不在任何团队里」卡死；交卷内容必须落盘、负责人收得到。
// 替身与 unit-team-deliver-release.test.js 同一套（休眠成功后运行表删除，侧栏登记 resumable）。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createTeamService } = require('../main/team/service');

const SEC = 1000, MIN = 60 * SEC;

function world(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-team-596-'));
  const w = {
    dataDir, config: {}, clock: { t: 1_800_000_000_000 },
    sessions: new Map([['lead-0001', { id: 'lead-0001', title: '总控', kind: 'codeagent', cwd: dataDir, status: 'idle' }]]),
    resumable: new Set(), busy: new Set(), sent: [], lastOut: new Map(), wakes: [], suspends: [], services: [],
  };
  t.after(async () => {
    for (const s of w.services) { s.freeze(); s.stop(); }
    await new Promise(r => setTimeout(r, 20));
    assert.equal(path.dirname(dataDir), os.tmpdir()); fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return w;
}
// 侧栏能恢复：登记过且运行表里没有（或标着休眠）。
const canWake = (w, id) => w.resumable.has(id) && (!w.sessions.get(id) || w.sessions.get(id).status === 'dormant');
function service(w, { wake, suspend } = {}) {
  let n = w.services.length ? 100 : 0;
  const svc = createTeamService({
    getHubDataDir: () => w.dataDir, getConfig: () => ({ team: w.config }), now: () => w.clock.t,
    isResumable: id => canWake(w, id),
    sessionManager: {
      getSession: id => w.sessions.get(id) || null, isAgentTurnActive: id => w.busy.has(id),
      getGroupChatLastActivity: id => w.lastOut.get(id) || 0,
      suspendSession: (id, opts) => {
        w.suspends.push({ id, opts });
        const r = suspend ? suspend(id, opts) : { ok: true };
        if (r.ok) { w.sessions.delete(id); w.resumable.add(id); }
        return r;
      },
    },
    logger: { warn() {} },
    createSession: async request => {
      const id = `member-${++n}xx`;
      const s = { id, kind: 'codeagent', title: request.opts.title, status: 'idle' };
      w.sessions.set(id, s); w.resumable.add(id); return s;
    },
    submitPrompt: async (sessionId, text) => { w.sent.push({ sessionId, text }); return { ok: true }; },
    listAccounts: () => ({ recommendedId: 'acc-a', rows: [{ id: 'acc-a', usable: true, models: ['GLM-5.2'], modelsAuthoritative: true }] }),
    commandPath: () => 'C:/hub/team/hub-team.cmd',
    wakeSession: async id => {
      w.wakes.push({ id, at: w.clock.t });
      if (wake) return wake(id);
      if (!canWake(w, id)) return false;
      w.sessions.set(id, { id, kind: 'codeagent', title: id, status: 'idle' });
      return true;
    },
  });
  w.services.push(svc);
  return svc;
}
function harness(t, opts = {}) {
  const w = world(t);
  Object.assign(w.config, opts.config || {});
  const h = { w, ...w, service: service(w, opts) };
  h.settle = async () => { for (let i = 0; i < 6; i++) { await new Promise(r => setImmediate(r)); await h.service.flush('lead-0001'); } };
  h.readTeam = () => JSON.parse(fs.readFileSync(path.join(w.dataDir, 'teams', 'lead-0001.json'), 'utf8'));
  h.member = id => h.readTeam().members.find(m => m.memberId === id);
  h.hubNotes = re => h.readTeam().messages.filter(m => m.from === 'hub' && m.to === 'lead' && re.test(m.text));
  h.sleep = id => { w.sessions.delete(id); w.resumable.add(id); }; // 真休眠：运行表删除，侧栏留着
  return h;
}
async function oneMember(h) {
  const { planId } = await h.service.invoke('lead-0001', 'propose', { goal: 'g', members: [{ role: 'r', task: 't' }] });
  await h.service.decide({ leadSid: 'lead-0001', planId, approve: true });
  await h.settle();
  h.sent.length = 0;
}
async function deliverAndAck(h) {
  const r = await h.service.invoke('member-1xx', 'send', { to: 'lead', message: '交付：结果在 a.md', deliver: true });
  await h.settle();
  assert.match(r.note, /离队休眠/);
  assert.equal(h.sent.filter(s => s.sessionId === 'lead-0001').length, 1, '交付会叫醒负责人并送达');
  assert.equal(h.member('m1').deliverSentAt, h.clock.t);
  h.sent.length = 0;
}

async function released(h) {
  await oneMember(h);
  await deliverAndAck(h);
  h.clock.t += 61 * SEC; h.service.watch();
  assert.equal(h.member('m1').status, 'dismissed', '前置：交付后已被 Hub 收工');
  // 用户点开侧栏把成员会话叫醒、让它补一版再交（真实 #596 路径）
  h.sessions.set('member-1xx', { id: 'member-1xx', kind: 'codeagent', title: 'm1', status: 'idle' });
  h.sent.length = 0;
}

test('#596 a member auto-released after delivering can deliver again: it rejoins and the lead receives it', async t => {
  const h = harness(t);
  await released(h);
  const r = await h.service.invoke('member-1xx', 'send', { to: 'lead', message: '交付 v2：补了用例，见 b.md', deliver: true });
  await h.settle();
  assert.equal(r.status, 'queued');
  assert.match(r.note, /重新归队/);
  assert.equal(h.member('m1').status, 'active');
  assert.equal(h.member('m1').deliverMsgId, r.messageId);
  const toLead = h.sent.filter(s => s.sessionId === 'lead-0001');
  assert.equal(toLead.length, 1, '交付叫醒负责人');
  assert.match(toLead[0].text, /交付 v2/);
  assert.ok(fs.existsSync(path.join(h.dataDir, 'teams', 'messages', 'lead-0001', r.messageId + '.json')), '原文落盘');
});

test('#596 status of an auto-released member names its team instead of team:null', async t => {
  const h = harness(t);
  await released(h);
  const s = await h.service.invoke('member-1xx', 'status');
  assert.equal(s.you, 'm1');
  assert.equal(s.leadSid, 'lead-0001');
  assert.equal(s.left, true);
  assert.match(s.note, /send --to lead/);
  const msg = await h.service.invoke('member-1xx', 'read', { messageId: String(h.readTeam().messages.find(m => m.from === 'm1').seq) });
  assert.equal(msg.from, 'm1', '离队成员仍能读自己发过的原文');
});

test('#596 a member the lead dismissed still gets its delivery to the lead as a letter, without rejoining', async t => {
  const h = harness(t);
  await oneMember(h);
  await h.service.invoke('lead-0001', 'dismiss', { memberId: 'm1' });
  await h.settle(); h.sent.length = 0;
  const r = await h.service.invoke('member-1xx', 'send', { to: 'lead', message: '最后的结果在 c.md', deliver: true });
  await h.settle();
  assert.equal(h.member('m1').status, 'dismissed', '负责人让它离队的不自动归队');
  assert.match(r.note, /已离队/);
  const toLead = h.sent.filter(s => s.sessionId === 'lead-0001');
  assert.equal(toLead.length, 1, '来信叫醒负责人');
  assert.match(toLead[0].text, /已离队的 m1/);
  assert.match(toLead[0].text, /c\.md/);
  assert.ok(fs.existsSync(path.join(h.dataDir, 'teams', 'messages', 'lead-0001', r.messageId + '.json')));
});

test('#596 the lead sending to a member it dismissed gets a plain reason, not a wrong-id error', async t => {
  const h = harness(t);
  await oneMember(h);
  await h.service.invoke('lead-0001', 'dismiss', { memberId: 'm1' });
  await assert.rejects(h.service.invoke('lead-0001', 'send', { to: 'm1', message: '回来再补一项' }), /m1 已被你让它离队.*重新提交计划/);
  assert.equal(h.member('m1').status, 'dismissed');
});

test('#596 with no team record at all the delivery is saved to disk; an unrelated lead does not see it', async t => {
  const h = harness(t);
  h.sessions.set('stray-0001', { id: 'stray-0001', kind: 'codeagent', title: '孤儿成员', status: 'idle' });
  const r = await h.service.invoke('stray-0001', 'send', { to: 'lead', message: '交付：结果在 d.md', deliver: true });
  assert.equal(r.status, 'saved');
  assert.ok(fs.existsSync(r.savedPath));
  assert.match(fs.readFileSync(r.savedPath, 'utf8'), /d\.md/);
  assert.match(r.note, /找不到你所在的团队/);
  await oneMember(h);
  const s = await h.service.invoke('lead-0001', 'status');
  assert.equal(s.orphanLetters.length, 0, '和本队无关的来信不给别的负责人看');
  const none = await h.service.invoke('stray-0001', 'status');
  assert.equal(none.team, null);
  assert.equal(none.orphanLetters.length, 1, '发信会话自己能看到落盘的信');
  await assert.rejects(h.service.invoke('stray-0001', 'send', { to: 'm9', message: 'x' }), /不在任何团队/);
});

test('#596 an auto-released member sending a plain note (no --deliver) reaches the lead as a letter and does not silently rejoin', async t => {
  const h = harness(t);
  await released(h);
  const r = await h.service.invoke('member-1xx', 'send', { to: 'lead', message: '补充说明：b.md 第 3 节有改动', wake: true });
  await h.settle();
  assert.equal(h.member('m1').status, 'dismissed', '普通留言不归队');
  assert.match(r.note, /普通留言不会让你自动归队/);
  const toLead = h.sent.filter(s => s.sessionId === 'lead-0001');
  assert.equal(toLead.length, 1, '显式 wake 会叫醒负责人');
  assert.match(toLead[0].text, /已离队的 m1 来信.*send --to m1 叫回/);
});

test('#596 a letter from a former member honours wake:false', async t => {
  const h = harness(t);
  await oneMember(h);
  await h.service.invoke('lead-0001', 'dismiss', { memberId: 'm1' });
  await h.settle(); h.sent.length = 0;
  const r = await h.service.invoke('member-1xx', 'send', { to: 'lead', message: '紧急：顺手记一下', wake: false });
  await h.settle();
  assert.doesNotMatch(r.note, /会叫醒它/);
  assert.equal(h.sent.filter(s => s.sessionId === 'lead-0001').length, 0, 'wake:false 不叫醒负责人');
});

test('#596 when the lead session is gone a former member delivery goes to orphans instead of a dead queue', async t => {
  const h = harness(t);
  await released(h);
  h.sessions.delete('lead-0001');
  const r = await h.service.invoke('member-1xx', 'send', { to: 'lead', message: '交付 v3：e.md', deliver: true });
  assert.equal(r.status, 'saved');
  assert.match(fs.readFileSync(r.savedPath, 'utf8'), /e\.md/);
  // 负责人会话之后又回来（例如用户重新打开）：它的 status 能看到这封本队来信
  h.sessions.set('lead-0001', { id: 'lead-0001', title: '总控', kind: 'codeagent', cwd: h.dataDir, status: 'idle' });
  const s = await h.service.invoke('lead-0001', 'status');
  assert.deepEqual(s.orphanLetters.map(x => x.path), [r.savedPath], '原负责人看得到本队来信');
});

test('#596 a lead can dismiss a member already auto-released after delivering; it then cannot rejoin by itself or be recalled', async t => {
  const h = harness(t);
  await released(h);
  const d = await h.service.invoke('lead-0001', 'dismiss', { memberId: 'm1' });
  assert.equal(d.ok, true);
  assert.equal(h.member('m1').dismissReason, 'lead');
  const r = await h.service.invoke('member-1xx', 'send', { to: 'lead', message: '交付 v4：f.md', deliver: true });
  await h.settle();
  assert.equal(h.member('m1').status, 'dismissed', '被负责人移出后不能凭 --deliver 自己归队');
  assert.match(r.note, /负责人让你离队的/);
  await assert.rejects(h.service.invoke('lead-0001', 'send', { to: 'm1', message: '回来' }), /已被你让它离队/);
});

test('#596 orphan letters: other no-team sessions do not see them, a sender is capped, and letters older than 7 days are deleted', async t => {
  const h = harness(t);
  h.sessions.set('stray-0001', { id: 'stray-0001', kind: 'codeagent', title: '孤儿成员', status: 'idle' });
  h.sessions.set('other-0001', { id: 'other-0001', kind: 'codeagent', title: '路人', status: 'idle' });
  const r = await h.service.invoke('stray-0001', 'send', { to: 'lead', message: '交付：结果在 d.md', deliver: true });
  const other = await h.service.invoke('other-0001', 'status');
  assert.equal(other.orphanLetters, undefined, '无关会话看不到别人的来信');
  for (let i = 1; i < 20; i++) await h.service.invoke('stray-0001', 'send', { to: 'lead', message: `重复 ${i}` });
  await assert.rejects(h.service.invoke('stray-0001', 'send', { to: 'lead', message: '第 21 封' }), /已有 20 封/);
  h.clock.t += 8 * 24 * 3600 * SEC;
  const s = await h.service.invoke('stray-0001', 'status');
  assert.equal(s.orphanLetters, undefined, '过期的来信不再列出');
  assert.ok(!fs.existsSync(r.savedPath), '过期的正文已删除');
  assert.equal(fs.readdirSync(path.join(h.dataDir, 'teams', 'orphans')).length, 0, '目录清空');
});

// AG P2-1：已收工成员的交卷在校验阶段被拒，不能半路把它改回 active。
test('#596 a rejected send from an auto-released member leaves it dismissed (no half rejoin)', async t => {
  const h = harness(t);
  await released(h);
  await assert.rejects(h.service.invoke('member-1xx', 'send', { to: 'lead', message: 'sneaky', deliver: true, note: true }), /--note/);
  const live = h.service.teamOfLead('lead-0001').members.find(m => m.memberId === 'm1');
  assert.equal(live.status, 'dismissed');
  assert.equal(live.dismissReason, 'delivered');
});

// AG P1-2 连带：原负责人已关时，离队成员的 status 说清楚、并列出自己落盘的来信。
test('#596 status of a former member whose lead is gone says so and lists its own saved letters', async t => {
  const h = harness(t);
  await released(h);
  h.sessions.delete('lead-0001');
  const r = await h.service.invoke('member-1xx', 'send', { to: 'lead', message: '交付 v5：g.md', deliver: true });
  const s = await h.service.invoke('member-1xx', 'status');
  assert.equal(s.leadGone, true);
  assert.match(s.note, /原负责人会话已关闭/);
  assert.deepEqual(s.orphanLetters.map(x => x.path), [r.savedPath]);
});
