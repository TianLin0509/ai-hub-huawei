'use strict';
// 一键续跑候选清单（2-2）：断了的（上一个 Hub 留下的会话清单）、停住的（巡逻二次确认），
// 与手动「重启 Hub」续作、错误提示「重启并重发」统一认领，同一会话同一次中断只续一次。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { ResumeCandidates } = require('../core/resume-candidates');
const claims = require('../core/auto-resume/claims');

const MIN = 60_000;
const iso = ms => new Date(ms).toISOString();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-resume-'));
const user = (text, at) => ({ type: 'user', timestamp: iso(at), message: { role: 'user', content: text } });
const asst = (content, at, stop) => ({ type: 'assistant', timestamp: iso(at), message: { role: 'assistant', stop_reason: stop, content: typeof content === 'string' ? [{ type: 'text', text: content }] : content } });
const turnEnd = at => ({ type: 'system', subtype: 'turn_duration', timestamp: iso(at) });
const writeTx = (dir, name, entries) => { const f = path.join(dir, name); fs.writeFileSync(f, entries.map(e => JSON.stringify(e)).join('\n') + '\n'); return f; };

function rig({ now, sessions = [], facts = {}, pid = 2000, enabled = true } = {}) {
  const dataDir = tmp();
  const clock = { now };
  const changes = [];
  const svc = new ResumeCandidates({ dataDir, pid, isAlive: p => p === pid, now: () => clock.now,
    listSessions: () => sessions, factsOf: id => facts[id] || {}, enabled: () => enabled, onChange: l => changes.push(l) });
  return { dataDir, clock, svc, changes, sessions };
}
function oldHub(dataDir, pid, sessions, writtenAt) {
  fs.mkdirSync(path.join(dataDir, 'auto-resume'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'auto-resume', `live-${pid}.json`), JSON.stringify({ pid, writtenAt, sessions }));
}

test('断了的：上一个 Hub 开着、记录停在工具调用 / 挂着后台命令的会话出卡；正常收尾的不出；清单读完就删', () => {
  const T = Date.now() - 30 * MIN;
  const r = rig({ now: Date.now() });
  const tx = tmp();
  const stuck = writeTx(tx, 'a.jsonl', [user('跑回归', T), asst([{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }], T + 1000, 'tool_use')]);
  const bg = writeTx(tx, 'b.jsonl', [user('合入', T), asst([{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'merge', run_in_background: true } }], T + 1000),
    { type: 'user', timestamp: iso(T + 2000), message: { content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'Command running in background with ID: bg1.' }] } },
    asst('合入在后台跑，跑完再报', T + 3000, 'end_turn'), turnEnd(T + 3000)]);
  const done = writeTx(tx, 'c.jsonl', [user('a', T), asst('好了', T + 1000, 'end_turn'), turnEnd(T + 1000)]);
  oldHub(r.dataDir, 1111, [
    { id: 'a', kind: 'codeagent', title: '回归', transcriptPath: stuck },
    { id: 'b', kind: 'claude', title: '合入', transcriptPath: bg },
    { id: 'c', kind: 'claude', title: '完成', transcriptPath: done },
  ], Date.now() - MIN);
  assert.equal(r.svc.scanPreviousHubs(), 2);
  const cards = r.svc.list();
  assert.deepEqual(cards.map(c => c.sessionId).sort(), ['a', 'b']);
  assert.ok(cards.every(c => c.source === 'hub' && c.interruption === 'hub-1111'));
  assert.ok(!fs.existsSync(path.join(r.dataDir, 'auto-resume', 'live-1111.json')));
  // 落盘：新开一个服务（Hub 再重启）卡还在。
  const again = new ResumeCandidates({ dataDir: r.dataDir, pid: 3000, isAlive: () => false, now: () => Date.now() });
  assert.equal(again.list().length, 2);
});

test('手动「重启 Hub」现场里的会话、已被认领的会话不出卡；进程还活着的旧 Hub 不读', () => {
  const T = Date.now() - 30 * MIN;
  const r = rig({ now: Date.now() });
  const tx = tmp();
  const stuck = writeTx(tx, 'a.jsonl', [user('x', T), asst([{ type: 'tool_use', id: 't', name: 'Bash', input: {} }], T + 1, 'tool_use')]);
  oldHub(r.dataDir, 1111, [{ id: 'a', kind: 'claude', transcriptPath: stuck }, { id: 'b', kind: 'claude', transcriptPath: stuck }], Date.now());
  fs.mkdirSync(path.join(r.dataDir, 'restart'), { recursive: true });
  fs.writeFileSync(path.join(r.dataDir, 'restart', 'p.json'), JSON.stringify({ ownerPid: 1111, sessions: [{ id: 'a' }] }));
  claims.claimResume(r.dataDir, 'b', 'hub-1111', 'hub-restart');
  assert.equal(r.svc.scanPreviousHubs(), 0);
  oldHub(r.dataDir, 2000, [{ id: 'c', kind: 'claude', transcriptPath: stuck }], Date.now());
  assert.equal(r.svc.scanPreviousHubs(), 0, '自己这个进程的清单不读');
});

test('停住的：隔一轮再判一次还停着才出卡；正在干活、CLI 退回终端、群聊成员、低开销模式都不出', () => {
  const T = Date.now() - 20 * MIN;
  const tx = tmp();
  const half = writeTx(tx, 'h.jsonl', [user('x', T), asst('写到一半', T + 1000)]);
  const sessions = [
    { id: 'h', kind: 'codeagent', status: 'idle', transcriptPath: half },
    { id: 'w', kind: 'claude', status: 'running', transcriptPath: half },
    { id: 'x', kind: 'codeagent', status: 'idle', transcriptPath: half },
    { id: 'g', kind: 'claude', status: 'idle', meetingId: 'm1', transcriptPath: half },
  ];
  const facts = { h: { processAlive: true }, w: { processAlive: true, turnActive: true }, x: { processAlive: true, cliExitedToShell: true } };
  const r = rig({ now: Date.now(), sessions, facts });
  r.svc.tick();
  assert.equal(r.svc.list().length, 0, '第一次判停只记下，不出卡');
  r.svc.tick();
  assert.deepEqual(r.svc.list().map(c => c.sessionId), ['h']);
  assert.match(r.svc.list()[0].reason, /疑似停住：回复半截/);
  // 新回合：记录有了更新的写入，卡自动撤掉。
  fs.appendFileSync(half, JSON.stringify(asst('接着干完了', Date.now(), 'end_turn')) + '\n');
  r.svc.tick();
  assert.equal(r.svc.list().length, 0);
  const low = rig({ now: Date.now(), sessions: [{ id: 'h2', kind: 'claude', status: 'idle', transcriptPath: writeTx(tx, 'h2.jsonl', [user('x', T), asst('写到一半', T + 1)]) }], facts: { h2: { processAlive: true } }, enabled: false });
  low.svc.tick(); low.svc.tick();
  assert.equal(low.svc.list().length, 0, '低开销模式不巡逻');
  assert.ok(fs.existsSync(path.join(low.dataDir, 'auto-resume', 'live-2000.json')), '但照写心跳，下次能认出断了的');
});

test('续跑：认领后同一次中断别的通道拿不到；明确没发出去还回去可再点；已发出卡撤掉不重发', () => {
  const T = Date.now() - 30 * MIN;
  const r = rig({ now: Date.now() });
  const tx = tmp();
  const stuck = writeTx(tx, 'a.jsonl', [user('x', T), asst([{ type: 'tool_use', id: 't', name: 'Bash', input: {} }], T + 1, 'tool_use')]);
  oldHub(r.dataDir, 1111, [{ id: 'a', kind: 'claude', title: 'A', transcriptPath: stuck }], Date.now());
  r.svc.scanPreviousHubs();
  const key = r.svc.list()[0].key;
  const p1 = r.svc.prepare(key);
  assert.equal(p1.ok, true);
  assert.match(p1.text, /Hub 续跑/);
  assert.equal(p1.clientSubmissionId, 'resume:hub-1111:a');
  assert.equal(claims.claimResume(r.dataDir, 'a', 'hub-1111', 'hub-restart').ok, false, '重启续作拿不到同一次中断');
  assert.equal(r.svc.prepare(key).code, 'claimed', '同一张卡再点也不重复');
  assert.equal(r.svc.settle(key, p1.token, { ok: false, notSent: true }).retry, true);
  const p2 = r.svc.prepare(key);
  assert.equal(p2.ok, true, '没发出去还回去后可以再点');
  assert.equal(r.svc.settle(key, p2.token, { ok: true }).ok, true);
  assert.equal(r.svc.list().length, 0);
});

test('续跑前现读重判：会话已经接着干了就不续；登录失效 / 额度用尽只提示', () => {
  const T = Date.now() - 30 * MIN;
  const r = rig({ now: Date.now() });
  const tx = tmp();
  const stuck = writeTx(tx, 'a.jsonl', [user('x', T), asst([{ type: 'tool_use', id: 't', name: 'Bash', input: {} }], T + 1, 'tool_use')]);
  const login = writeTx(tx, 'l.jsonl', [user('x', T), asst('Please run /login · API Error: 401', T + 1)]);
  oldHub(r.dataDir, 1111, [{ id: 'a', kind: 'claude', transcriptPath: stuck }, { id: 'l', kind: 'claude', transcriptPath: login }], Date.now());
  r.svc.scanPreviousHubs();
  const byId = Object.fromEntries(r.svc.list().map(c => [c.sessionId, c]));
  assert.equal(r.svc.prepare(byId.l.key).code, 'login');
  fs.appendFileSync(stuck, JSON.stringify(asst('自己接着做完了', Date.now(), 'end_turn')) + '\n');
  assert.equal(r.svc.prepare(byId.a.key).code, 'resolved');
});

test('手动「重启 Hub」续作发之前认领：一键续跑已认领同一次中断就不再发', async () => {
  const { HubRestart } = require('../core/hub-restart');
  const dir = tmp();
  const sent = [];
  const hr = new HubRestart({ directory: dir, sessions: () => [], loadSession: () => null, restoreSession: async () => ({}),
    prepareContinuation: async () => ({}), sendContinuation: async (row, text, id) => { sent.push(id); return { ok: true, sendStatus: 'accepted' }; },
    captureGroups: () => [], shutdown: async () => ({ safeToQuit: true }) });
  hr.plan = { token: '00000000-0000-0000-0000-000000000000', ownerPid: 4242, sessions: [], groups: [] };
  claims.claimResume(dir, 's1', 'hub-4242', 'user-button');
  const row = { id: 's1', status: 'restored' };
  await hr.continueRow(row);
  assert.equal(sent.length, 0);
  assert.match(row.message, /已由一键续跑续上/);
  const row2 = { id: 's2', status: 'restored' };
  await hr.continueRow(row2);
  assert.equal(sent.length, 1);
  assert.equal(row2.status, 'continued');
  assert.equal(claims.peekClaim(dir, 's2', 'hub-4242').owner, 'hub-restart');
});

test('审查阻断：带 purpose（写作、场景、公司助理等）或不进侧栏的会话不巡逻、不进心跳；重启失败的现场不挡断了的会话', () => {
  const T = Date.now() - 20 * MIN;
  const tx = tmp();
  const half = writeTx(tx, 'p.jsonl', [user('x', T), asst('写到一半', T + 1000)]);
  const sessions = [
    { id: 'p', kind: 'codeagent', status: 'idle', purpose: 'writing', transcriptPath: half },
    { id: 'hid', kind: 'codeagent', status: 'idle', hiddenFromSidebar: true, transcriptPath: half },
    { id: 'n', kind: 'codeagent', status: 'idle', transcriptPath: half },
  ];
  const facts = { p: { processAlive: true }, hid: { processAlive: true }, n: { processAlive: true } };
  const r = rig({ now: Date.now(), sessions, facts });
  r.svc.tick(); r.svc.tick();
  assert.deepEqual(r.svc.list().map(c => c.sessionId), ['n']);
  const beat = JSON.parse(fs.readFileSync(path.join(r.dataDir, 'auto-resume', 'live-2000.json'), 'utf8'));
  assert.deepEqual(beat.sessions.map(s => s.id), ['n']);
  // 重启失败取消（phase=failed）留下的现场：同一进程号随后崩溃，断了的会话照常出卡。
  const r2 = rig({ now: Date.now() });
  fs.mkdirSync(path.join(r2.dataDir, 'restart'), { recursive: true });
  fs.writeFileSync(path.join(r2.dataDir, 'restart', 'plan.json'), JSON.stringify({ ownerPid: 3333, phase: 'failed', sessions: [{ id: 'n' }] }));
  oldHub(r2.dataDir, 3333, [{ id: 'n', kind: 'codeagent', title: 'n', transcriptPath: writeTx(tx, 'n2.jsonl', [user('跑', T), asst([{ type: 'tool_use', id: 'z', name: 'Bash', input: {} }], T + 1000, 'tool_use')]) }], Date.now() - MIN);
  r2.svc.scanPreviousHubs();
  assert.deepEqual(r2.svc.list().map(c => c.sessionId), ['n']);
});
