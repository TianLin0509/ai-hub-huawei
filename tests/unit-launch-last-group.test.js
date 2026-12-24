'use strict';
// 启动中心「AI 群聊」记住上次选择（renderer/launch-last-group.js）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const last = require('../renderer/launch-last-group');

function memoryStorage() {
  const map = new Map();
  return { getItem: k => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k), map };
}

test('没记过：recall 为 null，usableMembers 为 null（走原默认成员）', () => {
  const storage = memoryStorage();
  assert.strictEqual(last.recall(storage), null);
  assert.strictEqual(last.usableMembers(last.recall(storage)), null);
});

test('建成后记住成员、目录、场景、负责人开关，读回一致', () => {
  const storage = memoryStorage();
  last.remember(storage, {
    members: [
      { kind: 'codeagent', followDefault: false, model: 'MiniMax-M2.7', effort: 'high', contextMax: 1 },
      { kind: 'claude', followDefault: true, model: 'claude-opus', effort: 'max', mcpProfile: 'lean', fastMode: true },
    ],
    workspaceMode: 'existing', workspace: { path: 'D:/proj', label: '项目', tier: 'x' },
    sceneHint: 'invest', orchestration: true,
  });
  const record = last.recall(storage);
  assert.deepStrictEqual(record.members, [
    { kind: 'codeagent', followDefault: false, model: 'MiniMax-M2.7', effort: 'high' },
    // 跟随默认模型的成员不记具体模型，以后默认模型变了照样跟着走。
    { kind: 'claude', followDefault: true, effort: 'max', mcpProfile: 'lean', fastMode: true },
  ]);
  assert.deepStrictEqual(record.workspace, { mode: 'existing', workspace: { path: 'D:/proj', label: '项目' } });
  assert.strictEqual(record.sceneHint, 'invest');
  assert.strictEqual(record.orchestration, true);
});

test('目录方式：默认/临时不带路径；existing 缺路径退回默认', () => {
  const storage = memoryStorage();
  last.remember(storage, { members: [{ kind: 'claude' }], workspaceMode: 'scratch', workspace: { path: 'D:/tmp/x' } });
  assert.deepStrictEqual(last.recall(storage).workspace, { mode: 'scratch' });
  last.remember(storage, { members: [{ kind: 'claude' }], workspaceMode: 'existing', workspace: null });
  assert.deepStrictEqual(last.recall(storage).workspace, { mode: 'default' });
});

test('没有成员不记；写坏的记录当没记过', () => {
  const storage = memoryStorage();
  assert.strictEqual(last.remember(storage, { members: [] }), null);
  assert.strictEqual(storage.map.size, 0);
  storage.setItem(last.STORAGE_KEY, '{坏');
  assert.strictEqual(last.recall(storage), null);
});

test('恢复时去掉发行版不允许或确认没装的类型；全不能用回落默认', () => {
  const storage = memoryStorage();
  last.remember(storage, { members: [{ kind: 'claude' }, { kind: 'codex' }, { kind: 'codeagent' }] });
  const record = last.recall(storage);
  const onlyCodeagent = { allowed: k => k === 'codeagent', available: () => null };
  assert.deepStrictEqual(last.usableMembers(record, onlyCodeagent).map(m => m.kind), ['codeagent']);
  const codexMissing = { allowed: () => true, available: k => (k === 'codex' ? false : true) };
  assert.deepStrictEqual(last.usableMembers(record, codexMissing).map(m => m.kind), ['claude', 'codeagent']);
  assert.strictEqual(last.usableMembers(record, { allowed: () => false }), null);
});

test('群聊面板接线：建成后才记，打开时恢复成员、目录、场景、负责人开关', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/meeting-create-modal.js'), 'utf8');
  const rememberAt = src.indexOf('_lastGroup.remember(');
  assert.ok(rememberAt > src.indexOf("throw new Error('create-meeting returned empty meeting')"), '只在拿到群聊后才记');
  assert.match(src, /_cloneSlots\(_restoredMembers \|\| _defaultGroupMembers\(\)\)/);
  // 终版 F2（12-10）：负责人开关并入群聊模式，旧记录只有负责人开关时按它推断出负责人模式。
  // E7（12-11）：讨论群取消，打开时统一按 _lastMode 推断（负责人或开发模式）。
  assert.match(src, /_groupMode = _lastMode\(last\);/);
  assert.match(src, /last\.groupMode === 'lead' \|\| last\.orchestration === true/);
  assert.match(src, /_setOrchestration\(_groupMode === 'lead'\)/);
  assert.match(src, /_restoreWorkspace\(last\?\.workspace\)/);
  assert.match(src, /select\.value = lastScene/);
});

test('点名的 API 来源、API 账号记编号（不记密钥和其他详细配置），手选档位跟着来源一起沿用（398）', () => {
  const storage = memoryStorage();
  last.remember(storage, { members: [
    { kind: 'claude', followDefault: false, model: 'claude-opus-4-6', companyGatewayId: 'src_b', effort: 'high', effortExplicit: true, apiKey: 'sk-secret' },
    { kind: 'codex', followDefault: false, model: 'gpt-5.5', companyGatewayId: 'default' },
    { kind: 'claude', followDefault: false, model: 'claude-sonnet-4-6', detail: { cliApiProfileId: 'p_1', permissionMode: 'plan' } },
    { kind: 'claude', followDefault: false, model: 'x', companyGatewayId: '../坏' },
  ] });
  assert.deepStrictEqual(last.recall(storage).members, [
    { kind: 'claude', followDefault: false, model: 'claude-opus-4-6', effort: 'high', companyGatewayId: 'src_b', effortExplicit: true },
    { kind: 'codex', followDefault: false, model: 'gpt-5.5', companyGatewayId: 'default' },
    { kind: 'claude', followDefault: false, model: 'claude-sonnet-4-6', detail: { cliApiProfileId: 'p_1' } },
    { kind: 'claude', followDefault: false, model: 'x' },
  ]);
  assert.ok(![...storage.map.values()].join().includes('sk-secret'));
});
