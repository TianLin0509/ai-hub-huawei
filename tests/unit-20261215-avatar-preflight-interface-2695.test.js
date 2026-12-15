'use strict';
// 分身顶栏「模型不可用」预检要按实际起草路线判（#2695）：正式起草已走部门 API key 接口（不需要本机 Claude Code、
// 不核模型是否在勾选表），预检却还按会话线路要求 Claude Code + 模型在勾选表里，于是徽标红、试答被拒、正式起草照常出稿。
// 修后：运行时判定走接口且来源已定 → 可用；接口不可用（卡片 / 终端、来源为空）→ 仍按原判定报不可用。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { FleetService } = require('../core/avatar/fleet');

const NOW = Date.UTC(2026, 11, 15), OWNER = 'owner-test';
const GW_REASON = '本机没有 Claude Code，部门 key 要靠它作答（设置 → 自有 API → API 网关）';
const BACKENDS = { rows: [{ id: 'auto', label: '自动', usable: false },
  { id: 'api-gateway', gateway: true, usable: false, configured: true, selected: false, reason: GW_REASON, models: ['m1'] }],
codeagentAvailable: false, featureChoice: { choice: { kind: 'api-gateway', model: '' }, selected: null } };

function setup(t, plan) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-preflight-2695-'));
  const assistant = { settings: () => ({ myName: '合成用户' }),
    snapshot: () => ({ at: NOW, login: { ok: true, uid: OWNER }, conversations: [], messages: {} }),
    auth: { status: () => ({ state: 'online', login: { ok: true, uid: OWNER } }) },
    archive: { owner: () => OWNER, loadIndex: () => ({ names: {} }), read: () => [] } };
  const f = new FleetService({ dataDir: dir, getAssistant: () => assistant, noTimer: true, pollMs: 1, now: () => NOW,
    listBackends: () => BACKENDS, featureRuntime: { resolveRuntime: () => plan } });
  t.after(() => { f.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return f;
}

test('只配部门 key、本机没识别到 Claude Code：起草走接口 → 预检判可用，标明部门 API key', t => {
  const f = setup(t, { feature: 'avatar', mode: 'interface', source: 'gateway', model: 'm1', chain: ['card', 'pty'], manual: false });
  const agent = f.preflight(OWNER, f.backends()).agent;
  assert.equal(agent.ok, true, `应判可用，实际：${agent.label}`);
  assert.match(agent.label, /部门 API key/);
  assert.match(agent.label, /m1/);
});

test('接口不可用（运行时只剩卡片、来源为空）：仍按原判定报不可用，不放宽', t => {
  const f = setup(t, { feature: 'avatar', mode: 'card', source: null, model: '', chain: ['pty'], manual: false });
  const agent = f.preflight(OWNER, f.backends()).agent;
  assert.equal(agent.ok, false);
  assert.equal(agent.label, GW_REASON);
});
