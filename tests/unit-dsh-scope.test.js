'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const scope = require('../core/dsh-scope');
const { dshCardScope } = require('../core/card-run-mode');

const config = { dshBackend: 'proxy', dshUpstream: 'gateway' };

test('没有 cardRunMode 也生成范围，且与旧试点算法一致（同线路同模型的会话共用家目录）', () => {
  const meta = { kind: 'deepseek-acp', model: 'm1' };
  assert.equal(scope.dshScopeFor(meta, config), dshCardScope(config, meta));
  assert.match(scope.dshScopeFor(meta, config), /^[a-f0-9]{24}$/);
});

test('落盘值优先：会话终身不变，换模型、换权限档也不重算', () => {
  const saved = 'a'.repeat(24);
  assert.equal(scope.dshScopeFor({ kind: 'deepseek-acp', dshScope: saved, model: 'm2', permissionMode: 'default' }, config), saved);
  assert.equal(scope.dshScopeFor({ kind: 'deepseek-acp', cardScope: 'b'.repeat(24) }, config), 'b'.repeat(24), '兼容旧试点 cardScope');
  assert.notEqual(scope.dshScopeFor({ kind: 'deepseek-acp', dshScope: '../evil' }, config), '../evil', '非法值不收');
});

test('终端日志：dshTerminalLog 优先，旧会话按 transcriptPath 兜底，非 DSH 会话不取', () => {
  assert.equal(scope.dshTerminalLogFor({ kind: 'deepseek-acp', dshTerminalLog: 'x.jsonl', transcriptPath: 'y.jsonl' }), 'x.jsonl');
  assert.equal(scope.dshTerminalLogFor({ kind: 'deepseek-acp-resume', transcriptPath: 'y.jsonl' }), 'y.jsonl');
  assert.equal(scope.dshTerminalLogFor({ kind: 'claude', transcriptPath: 'y.jsonl' }), null);
});

test('透传参数：宿主与终端拿到同一个范围（acp-profiles 认 dshCardScope）', () => {
  const opts = scope.dshLaunchOpts({ kind: 'deepseek-acp', model: 'm1', dshTerminalLog: 'x.jsonl' }, config);
  assert.equal(opts.dshScope, opts.dshCardScope);
  assert.equal(opts.dshTerminalLog, 'x.jsonl');
  assert.deepEqual(scope.dshStructuredMeta({ kind: 'claude' }, config), {});
  assert.deepEqual(Object.keys(scope.dshStructuredMeta({ kind: 'deepseek-acp' }, config)), ['dshScope']);
});

test('落盘清洗只收合法字段', () => {
  assert.deepEqual(scope.sanitizeDshStructuredFields({ dshScope: 'c'.repeat(24), dshTerminalLog: 'z.jsonl', other: 1 }),
    { dshScope: 'c'.repeat(24), dshTerminalLog: 'z.jsonl' });
  assert.deepEqual(scope.sanitizeDshStructuredFields({ dshScope: 'nope', dshTerminalLog: '' }), {});
});
