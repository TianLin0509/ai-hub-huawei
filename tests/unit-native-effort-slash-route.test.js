'use strict';
// 结构化 Claude 输入框里的 `/effort <档>`（发完思考档仍显示旧档）。移植自本机 Hub 4537c673、f50563b3：
// 命令照旧走原生原路径；引擎回报「Set effort level to <档>」后，Hub 元数据立刻记新档并推给界面，
// 重连用的 --effort 也跟上（native.noteEffort）。auto、ultracode 只交给引擎，不记进元数据。
const assert = require('node:assert/strict');
const test = require('node:test');
const { syncNativeEffortFromCommand } = require('../main/ipc/prompt-submit-handlers.js');

function env() {
  const meta = [], pushed = [], noted = [];
  const session = { id: 's1', kind: 'claude', runtimeBackend: 'claude-stream-json', effort: 'low' };
  const sessionManager = {
    getNativeClaude: () => ({ noteEffort: l => noted.push(l) }),
    updateSessionMeta: (id, patch) => { meta.push(patch); return { ...session, ...patch }; },
  };
  const sync = (text, commandOutput, ok = true) => syncNativeEffortFromCommand({ session, text, result: { ok, commandOutput },
    sessionManager, sendToRenderer: (ch, p) => pushed.push({ ch, p }), logger: { warn() {} } });
  return { sync, meta, pushed, noted };
}

test('引擎确认 max：元数据立刻记 max、推给界面、重连参数跟上', () => {
  const e = env();
  assert.equal(e.sync('/effort max', 'Set effort level to max (this session only): Maximum capability'), 'max');
  assert.ok(e.meta.some(m => m.effort === 'max'));
  assert.ok(e.pushed.some(x => x.ch === 'session-updated' && x.p.session.effort === 'max'));
  assert.deepEqual(e.noted, ['max']);
});

test('引擎没确认、发送失败、档位对不上：都不改', () => {
  const e = env();
  assert.equal(e.sync('/effort max', 'Valid options are: low, medium, high'), null);
  assert.equal(e.sync('/effort max', 'Set effort level to max', false), null);
  assert.equal(e.sync('/effort high', 'Set effort level to max'), null);
  assert.equal(e.sync('/effort maxx', 'Set effort level to maxx'), null);
  assert.equal(e.meta.length, 0);
  assert.equal(e.noted.length, 0);
});

test('auto 只交给引擎，不记进元数据（重启时 Hub 不认它，会变成 max）', () => {
  const e = env();
  assert.equal(e.sync('/effort auto', 'Effort level set to auto'), null);
  assert.equal(e.meta.length, 0);
});

test('非结构化会话不经这里', () => {
  const r = syncNativeEffortFromCommand({ session: { id: 's', kind: 'claude' }, text: '/effort max', result: { ok: true, commandOutput: 'Set effort level to max' },
    sessionManager: { getNativeClaude: () => null, updateSessionMeta: () => assert.fail('不该改') }, sendToRenderer() {} });
  assert.equal(r, null);
});

test('r2 P1-3：确认句只认行首的两种句式，先剥 ANSI；拒绝文案里引用到这句话不算', () => {
  const { effortConfirmed } = require('../core/claude-effort-confirm');
  assert.equal(effortConfirmed('Set effort level to max (this session only)', 'max'), true);
  assert.equal(effortConfirmed('Effort level set to high', 'high'), true);
  assert.equal(effortConfirmed('\x1b[32mSet effort level to max\x1b[0m', 'max'), true);
  assert.equal(effortConfirmed('前面一行\n  Set effort level to low', 'low'), true);
  assert.equal(effortConfirmed('Cannot Set effort level to max: model does not support it', 'max'), false);
  assert.equal(effortConfirmed('Set effort level to maxed', 'max'), false);
  assert.equal(effortConfirmed('Set effort level to high', 'max'), false);
});

test('r2 P1-3：回执 ok 不是 true（未确认 / 卡住）时不同步元数据', () => {
  const { syncNativeEffortFromCommand } = require('../main/ipc/prompt-submit-handlers.js');
  const metas = [];
  const sm = { getNativeClaude: () => ({ noteEffort() {} }), updateSessionMeta: (id, p) => { metas.push(p); return { id, ...p }; } };
  const session = { id: 's', kind: 'claude' };
  for (const result of [{ ok: false, commandOutput: 'Set effort level to max' }, { unconfirmed: true, commandOutput: 'Set effort level to max' }, { sendStatus: 'stuck', commandOutput: 'Set effort level to max' }]) {
    assert.equal(syncNativeEffortFromCommand({ session, text: '/effort max', result, sessionManager: sm, sendToRenderer() {} }), null);
  }
  assert.equal(metas.length, 0);
  assert.equal(syncNativeEffortFromCommand({ session, text: '/effort max', result: { ok: true, commandOutput: 'Effort level set to max' }, sessionManager: sm, sendToRenderer() {} }), 'max');
});
