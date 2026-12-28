'use strict';
// 2026-12-29：手动派任务、写目标时，长文字从界面入口到服务层都不能被悄悄截掉（原先三层各截一次，只改一层等于没改）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path');
const { registerTeamIpc } = require('../main/ipc/team-handlers');
const LONG = '长'.repeat(9000);
function handlers() {
  const seen = {}, map = new Map();
  const service = new Proxy({}, { get: (_t, name) => async args => { seen[name] = args; return {}; } });
  registerTeamIpc({ handle: (name, fn) => map.set(name, fn) }, () => service);
  return { seen, call: (name, args) => map.has(name) ? map.get(name)(null, args) : null };
}
test('界面入口把任务、目标、批注全文交给服务层', async () => {
  const { seen, call } = handlers();
  await call('team:attach-member', { leadSid: 'a', sessionId: 'b', task: LONG });
  await call('team:create-parent', { title: 't', goal: LONG, sids: ['a'] });
  await call('team:register-lead', { sessionId: 'a', goal: LONG });
  await call('team:decide', { leadSid: 'a', planId: 'p', note: LONG });
  assert.equal(seen.attachMember.task.length, 9000);
  assert.equal(seen.createParent.goal.length, 9000);
  if (seen.registerLead) assert.equal(seen.registerLead.goal.length, 9000);
  assert.equal(seen.decide.note.length, 9000);
});
test('输入框和服务层也不截', () => {
  const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  assert.doesNotMatch(read('renderer/launch-center-lead-picker.js'), /id="new-session-lead-(?:task|goal)"[^>]*maxlength/);
  assert.doesNotMatch(read('renderer/sidebar-tree-ops.js'), /name="goal"[^>]*maxlength/);
  assert.doesNotMatch(read('renderer/team-ui.js'), /name="goal"[^>]*maxlength/);
  assert.doesNotMatch(read('main/team/service.js'), /String\(args\.(?:task|goal|note) \|\| ''\)\.trim\(\)\.slice\(0, \d{4}\)/);
});
