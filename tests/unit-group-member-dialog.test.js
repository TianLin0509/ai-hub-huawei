'use strict';
// 群成员配置弹窗（B11，12-10 改回 12-09 终版「小号新建会话」）：
// - 建群时点成员卡弹的是这个弹窗，不再有卡片下方小浮层和「详细配置」二级；
// - 选项与写回复用新建会话 / 详细配置同一份代码；分段按钮上的短字规则。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('建群成员卡只弹成员配置弹窗：小浮层与「详细配置」二级已删', () => {
  const modal = read('renderer/meeting-create-modal.js');
  assert.doesNotMatch(modal, /mcm-f2-pop/);
  assert.doesNotMatch(modal, /data-member-detail=/);
  assert.doesNotMatch(modal, /_openSlotDetail/);
  assert.match(modal, /_openMemberDialog\(Number\(card\.dataset\.mcmCard\)\)/);
  // 开群中点卡不弹（配置锁住）
  assert.match(modal, /if \(_createRunning\) \{ _note\('正在开群，完成前不能改配置'\); return; \}\r?\n\s+_openMemberDialog/);
  // 已有群改成员仍走详细配置（编辑与立即重启），不受影响
  assert.match(modal, /_memberDetailModal\(\)/);
});

test('弹窗复用新建会话的选项来源、写回函数和显示表', () => {
  const dialog = read('renderer/group-member-dialog.js');
  assert.match(dialog, /wc\(\)\.memberLaunchFields\(/);
  assert.match(dialog, /detailModal\.applyFieldValues\(/);
  assert.match(dialog, /detailModal\.lockFields\(/);
  assert.match(dialog, /wc\(\)\.loadMemberLaunchState/);
  for (const name of ['KIND_META', 'PERMISSION_TEXT', 'MCP_TEXT']) assert.match(dialog, new RegExp(`f1\\.${name}`));
  assert.match(dialog, /class="gmd-dialog lc-f1"/);
  // 启动中心快捷键在弹窗开着时不动作
  assert.match(read('renderer/launch-f1.js'), /'member-detail-modal', 'group-member-dialog'/);
});

test('分段按钮短字：表里有的用表，跟随项长说明只留前半句，去掉（PTY）', () => {
  const { segText } = require('../renderer/group-member-dialog.js');
  const { PERMISSION_TEXT } = require('../renderer/launch-f1.js');
  assert.equal(segText({}, { value: 'plan', label: 'x' }, PERMISSION_TEXT), PERMISSION_TEXT.plan[0]);
  assert.equal(segText({}, { value: '', label: '跟随设置（当前：卡片模式）' }, null), '跟随设置');
  assert.equal(segText({}, { value: '', label: '跟随群设置 · 完全放开' }, null), '跟随群设置');
  assert.equal(segText({}, { value: '', label: '跟随群设置（可写）' }, null), '跟随群设置（可写）');
  assert.equal(segText({}, { value: 'pty', label: '终端模式（PTY）' }, null), '终端模式');
  // 配过全局 service_tier 时的跟随项也切成短字，不退化成下拉
  assert.equal(segText({ key: 'codexSpeedTier' }, { value: '', label: '跟随全局配置（当前：standard）' }, null), '跟随全局配置');
  assert.equal(segText({ key: 'codexSpeedTier' }, { value: 'fast', label: 'Fast · 更快' }, null), 'Fast');
});

test('改别的项时不带上已锁住的权限档（负责人模式不抹 plan）', () => {
  const { editableValues } = require('../renderer/group-member-dialog.js');
  const fields = [
    { key: 'permissionMode', scope: 'detail', value: 'plan', disabled: true },
    { key: 'effort', scope: 'spec', value: 'high' },
    { key: 'memberWritable', type: 'check', scope: 'detail', value: true },
  ];
  const values = editableValues(fields);
  assert.equal('permissionMode' in values, false);
  assert.deepEqual(values, { effort: 'high', memberWritable: true });
  // 写回后 plan 仍在
  const detailModal = require('../renderer/member-detail-modal.js');
  const next = detailModal.applyFieldValues({ kind: 'codeagent', detail: { permissionMode: 'plan' } },
    fields.map(field => ({ ...field, scope: field.scope === 'detail' ? detailModal.FIELD_SCOPES.detail : detailModal.FIELD_SCOPES.spec })),
    { ...values, effort: 'low' });
  assert.equal(next.detail.permissionMode, 'plan');
});

test('焦点先落在选中的按钮，查不到才落容器', () => {
  const { focusTarget } = require('../renderer/group-member-dialog.js');
  const btn = { id: 'btn' }, box = { id: 'box' };
  const root = has => ({ querySelector: sel => (sel.includes('aria-checked') ? (has ? btn : null) : box) });
  assert.equal(focusTarget(root(true), 'effort'), btn);
  assert.equal(focusTarget(root(false), 'effort'), box);
});
