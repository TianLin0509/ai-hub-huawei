'use strict';
// 团队 tab v2：队友来访会话在服务端被组队入口（hub-team）统一拒绝——组队计划、发话、看状态都不行；普通 CodeAgent 会话不受影响。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createTeamService } = require('../main/team/service');

test('来访会话调用组队命令一律被拒（propose / send / status）', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mate-team-deny-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessions = new Map([['lead-0001', { id: 'lead-0001', kind: 'codeagent', cwd: dir }], ['visit-0002', { id: 'visit-0002', kind: 'codeagent', cwd: dir, purpose: 'teammate-visitor' }]]);
  const service = createTeamService({ getHubDataDir: () => dir, getConfig: () => ({}), listAccounts: () => ({ recommendedId: 'pool-a', rows: [{ id: 'pool-a', usable: true, models: ['GLM-5.2'], modelsAuthoritative: true }] }),
    sessionManager: { getSession: id => sessions.get(id), isAgentTurnActive: () => false }, commandPath: () => path.join(dir, 'hub-team.cmd'),
    createSession: async () => { throw Error('should not create'); }, submitPrompt: async () => ({ ok: true }) });
  t.after(() => { service.freeze(); service.stop(); });
  for (const [action, args] of [['propose', { goal: 'g', members: [{ role: 'r', task: 't' }] }], ['send', { to: 'lead', message: 'x' }], ['status', {}]]) {
    await assert.rejects(service.invoke('visit-0002', action, args), /队友来访会话不能使用组队命令/, action);
  }
  const ok = await service.invoke('lead-0001', 'status', {});
  assert.ok(ok, '普通会话照常可用');
});
