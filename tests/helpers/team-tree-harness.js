'use strict';
// 多级负责人树返工测试共用夹具：真实 createTeamService + 真实 tree + 真实 hub 命令服务 + 临时数据目录，
// 只桩会话管理器、建会话、提交与关会话；hold() 可卡住下一次建会话，复现「建会话期间」的并发。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTeamService } = require('../../main/team/service');
const { createHubCliService } = require('../../core/hub-cli/service');

function harness(t, { briefWaitMs, autoApproveLeads = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tree-r1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = 1_800_000_000_000;
  const sessions = new Map(), sent = [], busy = new Set(), closed = [];
  const add = (id, extra = {}) => { const s = { id, title: id, kind: 'codeagent', cwd: dir, status: 'idle', ...extra }; sessions.set(id, s); return s; };
  let made = 0, gate = null, created = 0;
  // 卡住下一次建会话：返回放行函数。
  const hold = () => { let open; gate = new Promise(r => { open = r; }); return () => { const g = gate; gate = null; open(); return g; }; };
  const sessionManager = {
    getSession: id => sessions.get(id) || null, getAllSessions: () => [...sessions.values()],
    isAgentTurnActive: id => busy.has(id), getGroupChatLastActivity: () => 0,
    updateSessionMeta: (id, fields) => Object.assign(sessions.get(id) || {}, fields),
    suspendSession: () => ({ ok: true }),
  };
  const team = createTeamService({
    company: true, getHubDataDir: () => dir, getConfig: () => ({ team: { autoApproveLeads } }), now: () => clock, sessionManager,
    listAccounts: () => ({ recommendedId: 'pool-a', rows: [{ id: 'pool-a', usable: true, models: ['GLM-5.2'], modelsAuthoritative: true }] }),
    commandPath: () => path.join(dir, 'hub-team.cmd'),
    createSession: async ({ kind, opts }) => { if (gate) await gate; created++; return add(opts.id || `new-${++made}-xxxx`, { kind, title: opts.title, ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}), cwd: opts.cwd || dir }); },
    submitPrompt: async (sid, text) => { sent.push({ sid, text }); return { ok: true }; },
    ...(briefWaitMs !== undefined ? { briefWaitMs } : {}),
  });
  const hubSent = [];
  const hub = createHubCliService({ dataDir: dir, getConfig: () => ({}), now: () => clock, tickMs: 0, logger: { warn() {} }, deps: {
    getSession: id => sessions.get(id) || null, getSessionMetadata: id => sessions.get(id) || null,
    getAllSessions: () => [...sessions.values()], listKnownSessions: () => [], isAgentTurnActive: id => busy.has(id),
    createSession: async (kind, opts) => add(`hubnew-${++made}-xxxx`, { kind, title: opts.title, cwd: opts.cwd || dir }),
    sendPrompt: async (id, text) => { hubSent.push({ id, text }); return { ok: true }; },
    readFinals: () => [], lastFinal: () => null,
    listAccounts: () => ({ recommendedId: 'pool-a', rows: [{ id: 'pool-a', label: 'A', usable: true, models: ['GLM-5.2'], defaultModel: 'GLM-5.2' }] }),
    teamOfLead: id => team.teamOfLead(id), teamOfMember: id => team.teamOfMember(id),
    adoptHubChild: args => team.adoptHubChild(args), teamInvoke: (sid, action, args) => team.invoke(sid, action, args),
    getCards: () => [], team: () => team, closeSession: async id => { closed.push(id); return { ok: true }; }, supportsRecoverable: () => true,
  } });
  t.after(() => { team.freeze(); team.stop(); hub.stop(); });
  const settle = async () => { for (let i = 0; i < 6; i++) { await new Promise(r => setImmediate(r)); for (const l of [...sessions.keys()]) await team.flush(l); } };
  const msgs = (lead, pred = () => true) => (team.teamOfLead(lead)?.messages || []).filter(pred);
  const to = sid => sent.filter(x => x.sid === sid);
  const memberOf = (lead, sid) => team.teamOfLead(lead).members.find(m => m.sid === sid && m.status !== 'dismissed');
  return { team, hub, dir, sessions, closed, add, sent, hubSent, busy, settle, msgs, to, memberOf, hold, created: () => created };
}
function threeLevels(h) {
  for (const id of ['top-0001', 'mid-0001', 'leaf-0001']) h.add(id);
  assert.deepEqual(h.team.attachSessions({ parentSid: 'top-0001', sids: ['mid-0001'] }).attached, ['mid-0001']);
  assert.deepEqual(h.team.attachSessions({ parentSid: 'mid-0001', sids: ['leaf-0001'] }).attached, ['leaf-0001']);
}
const PLAN = { goal: '拆一条线', members: [{ role: '查', task: '查日志', account: 'pool-a', model: 'GLM-5.2' }] };

module.exports = { harness, threeLevels, PLAN };
