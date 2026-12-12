'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDraft } = require('../renderer/settings-changes');

function form() {
  const controls = {
    'cfg-workspace-root': { value: 'D:/first' },
    'cfg-work-file-root': { value: '' },
    'cfg-card-font-size': { value: '16' },
    'cfg-model-unavailable-policy': { value: 'auto-switch-notify' },
    'cfg-team-auto-approve': { type: 'checkbox', checked: true },
    'cfg-notification-enabled': { type: 'checkbox', checked: false },
    'cfg-fail-notice': { type: 'checkbox', checked: true },
    'cfg-ui-font-family': { value: 'system' },
    'cfg-structured-primary-codex': { type: 'checkbox', checked: true },
    'cfg-structured-primary-claude': { type: 'checkbox', checked: true },
    'cfg-structured-primary-codeagent': { type: 'checkbox', checked: false, disabled: true },
  };
  const draft = createDraft({ getElementById: id => controls[id] });
  draft.start({ type: 'session', id: 'one' });
  return { controls, draft };
}

test('设置草稿只提交跨页改过的字段，改回后移出待保存列表', () => {
  const { controls, draft } = form();
  controls['cfg-card-font-size'].value = '18';
  controls['cfg-workspace-root'].value = 'D:/other';
  controls['cfg-team-auto-approve'].checked = false;
  assert.equal(draft.update(), 3);
  controls['cfg-workspace-root'].value = 'D:/first';
  assert.equal(draft.update(), 2);
  assert.deepEqual(draft.patch({ cardFontSize: 18, defaultWorkspaceRoot: 'D:/first', teamAutoApproveLeads: false,
    notificationIncludePreview: true, workFileRoot: '', proxy: undefined }), { cardFontSize: 18, teamAutoApproveLeads: false });
});

test('放弃更改恢复预览和待保存值，保留立即生效的字体与通知', () => {
  const { controls, draft } = form();
  controls['cfg-ui-font-family'].value = 'yahei';
  controls['cfg-fail-notice'].checked = false;
  controls['cfg-card-font-size'].value = '20';
  controls['cfg-team-auto-approve'].checked = false;
  assert.equal(draft.update(), 2);
  draft.reset();
  assert.equal(draft.update(), 0);
  assert.equal(controls['cfg-team-auto-approve'].checked, true);
  assert.equal(controls['cfg-card-font-size'].value, '16');
  assert.equal(controls['cfg-ui-font-family'].value, 'yahei');
  assert.equal(controls['cfg-fail-notice'].checked, false);
});

test('重新进入时叠加内存草稿，放弃后保留新基线，不覆写环境锁定的目录', () => {
  const { controls, draft } = form();
  controls['cfg-workspace-root'].value = 'D:/other';
  controls['cfg-model-unavailable-policy'].value = 'stop-and-ask';
  controls['cfg-work-file-root'].value = 'D:/hub';
  assert.equal(draft.update(), 3);
  controls['cfg-workspace-root'] = { disabled: true, value: 'D:/locked' };
  controls['cfg-model-unavailable-policy'].value = 'auto-switch-notify';
  controls['cfg-work-file-root'].value = 'D:/hub';
  assert.equal(draft.start(null), 1);
  assert.equal(controls['cfg-workspace-root'].value, 'D:/locked');
  assert.equal(controls['cfg-model-unavailable-policy'].value, 'stop-and-ask');
  draft.reset();
  assert.equal(controls['cfg-work-file-root'].value, 'D:/hub');
  assert.equal(controls['cfg-model-unavailable-policy'].value, 'auto-switch-notify');
});

test('结构化主通道按提供方增量写入，不携带未编辑或禁用项', () => {
  const { controls, draft } = form();
  controls['cfg-structured-primary-codex'].checked = false;
  controls['cfg-structured-primary-codeagent'].checked = true;
  assert.equal(draft.update(), 1);
  assert.deepEqual(draft.patch({ structuredPrimaryByKind: { codex: false, claude: true } }),
    { structuredPrimaryByKind: { codex: false } });
});

test('会话级通知草稿不能转移至其他会话或同编号会议', () => {
  const { controls, draft } = form();
  controls['cfg-notification-enabled'].checked = true;
  assert.equal(draft.update(), 1);
  assert.equal(draft.sameTarget({ type: 'session', id: 'one' }), true);
  assert.equal(draft.sameTarget({ type: 'session', id: 'two' }), false);
  assert.equal(draft.sameTarget({ type: 'meeting', id: 'one' }), false);
  controls['cfg-notification-enabled'].checked = false;
  assert.equal(draft.start({ type: 'meeting', id: 'one' }), 0);
  assert.equal(controls['cfg-notification-enabled'].checked, false);
});
