'use strict';
// 推理选择框只在推理档真能进模型请求的线路上显示（2026-12-06 逐后端核对）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { composerThinkingChip, effortIgnoredReason } = require('../core/session-status-summary');

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

test('Codex 走公司模型：显示 low / medium / high 三档（R1 代理透传）；走部门 API 网关转 chat 接口仍不显示', () => {
  for (const session of [
    { kind: 'codex', effort: 'low', companyRoute: 'proxy', currentModel: { id: 'glm-5.3' } },
    { kind: 'codex-resume', effort: 'low', codexSessionsRoot: 'C:\\x\\codex-company-proxy\\sessions', currentModel: { id: 'glm-5.3' } },
  ]) {
    const chip = composerThinkingChip(session, { supportedEfforts: ['low', 'medium', 'high', 'xhigh'] });
    assert.equal(chip.visible, true);
    assert.equal(chip.interactive, true);
    assert.deepEqual(chip.options, ['low', 'medium', 'high']);
  }
  for (const gwSession of [
    { kind: 'codex', effort: 'low', companyRoute: 'proxy', companyUpstream: 'gateway', currentModel: { id: 'glm-5.3' } },
    { kind: 'codex-resume', effort: 'low', codexSessionsRoot: 'C:\\x\\codex-api-gateway\\sessions', currentModel: { id: 'glm-5.3' } },
  ]) {
    const chip = composerThinkingChip(gwSession, { supportedEfforts: ['low', 'medium', 'high'] });
    assert.equal(chip.visible, false);
    assert.match(chip.ignoredReason, /chat 接口/);
  }
  const adapters = fs.readFileSync(path.join(__dirname, '..', 'core/company-proxy/adapters.mjs'), 'utf8');
  assert.match(adapters, /clean\.reasoning=\{effort\}/);
});

test('Codex 订阅照常显示并可点', () => {
  const chip = composerThinkingChip({ kind: 'codex', effort: 'high', currentModel: { id: 'gpt-5.5' } }, { supportedEfforts: ['low', 'high'] });
  assert.equal(chip.visible, true);
  assert.equal(chip.interactive, true);
});

test('Claude Code 走网关：支持 anthropic 直通的模型显示，转 chat 接口的模型不显示', () => {
  const base = { kind: 'claude', effort: 'high', companyRoute: 'proxy', companyUpstream: 'gateway', runtimeBackend: 'claude-stream-json' };
  const native = { gatewayNativeModels: ['glm-5.3-flash'], supportedEfforts: CLAUDE_EFFORTS };
  assert.equal(composerThinkingChip({ ...base, currentModel: { id: 'glm-5.3-flash' } }, native).visible, true);
  const chat = composerThinkingChip({ ...base, currentModel: { id: 'deepseek-v4.1-flash-1017' } }, native);
  assert.equal(chat.visible, false);
  assert.match(chat.ignoredReason, /chat 接口/);
  const gw = fs.readFileSync(path.join(__dirname, '..', 'core/company-proxy/gateway-provider.mjs'), 'utf8');
  assert.match(gw, /STRIP_FIELDS = new Set\(\['thinking', 'reasoning_effort'\]\)/);
});

test('Claude Code 订阅、公司模型（非网关）照常显示', () => {
  const opts = { supportedEfforts: CLAUDE_EFFORTS };
  assert.equal(composerThinkingChip({ kind: 'claude', effort: 'max', runtimeBackend: 'claude-stream-json' }, opts).visible, true);
  assert.equal(composerThinkingChip({ kind: 'claude', effort: 'max', runtimeBackend: 'claude-stream-json', companyRoute: 'proxy', currentModel: { id: 'glm-5.3' } }, opts).visible, true);
});

test('DSH 走部门 API 网关不显示；公司线路照常', () => {
  assert.match(effortIgnoredReason({ kind: 'deepseek-acp', companyRoute: 'proxy', companyUpstream: 'gateway' }), /DSH/);
  assert.equal(effortIgnoredReason({ kind: 'deepseek-acp', companyRoute: 'proxy' }), '');
});

test('Claude Code 走公司模型（非网关）：只给 low / medium / high（代理把其余档按 high）', () => {
  const chip = composerThinkingChip({ kind: 'claude', effort: 'high', runtimeBackend: 'claude-stream-json', companyRoute: 'proxy', currentModel: { id: 'glm-5.3' } },
    { supportedEfforts: [...CLAUDE_EFFORTS, 'auto'] });
  assert.deepEqual(chip.options, ['low', 'medium', 'high']);
  const adapters = fs.readFileSync(path.join(__dirname, '..', 'core/company-proxy/adapters.mjs'), 'utf8');
  assert.match(adapters, /return v==='low'\|\|v==='medium'\?v:'high'/);
});

test('Claude Code 用 Haiku：不显示（Claude Code 不给 Haiku 发推理档）', () => {
  const chip = composerThinkingChip({ kind: 'claude', effort: 'max', runtimeBackend: 'claude-stream-json', currentModel: { id: 'claude-haiku-4-5' } }, { supportedEfforts: CLAUDE_EFFORTS });
  assert.equal(chip.visible, false);
  assert.match(chip.ignoredReason, /Haiku/);
});
