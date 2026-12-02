'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { claudeAccountUsageFromControl } = require('../core/claude-native-usage');
const { ClaudeNativeSession } = require('../core/claude-native-session');

const REPLY = {
  subscription_type: 'max',
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 7, resets_at: '2026-09-12T21:39:59.650641+00:00' },
    seven_day: { utilization: 2, resets_at: '2026-09-19T10:59:59.650661+00:00' },
    seven_day_opus: null,
  },
};

test('account usage maps the engine reply onto the windows the rings read', () => {
  const usage = claudeAccountUsageFromControl(REPLY, 1000);
  assert.deepEqual(usage.usage5h, { pct: 7, resetsAt: Date.parse('2026-09-12T21:39:59.650641+00:00') });
  assert.deepEqual(usage.usage7d, { pct: 2, resetsAt: Date.parse('2026-09-19T10:59:59.650661+00:00') });
  assert.equal(usage.subscriptionType, 'max');
  assert.equal(usage.observedAt, 1000);
});

test('an engine that cannot report quota yields nothing instead of a zeroed ring', () => {
  // A missing figure must never be published as "0% used": the monotonic filter
  // would accept it as a new window and erase a real reading.
  assert.equal(claudeAccountUsageFromControl({ rate_limits_available: false, rate_limits: REPLY.rate_limits }), null);
  assert.equal(claudeAccountUsageFromControl({ rate_limits_available: true, rate_limits: {} }), null);
  assert.equal(claudeAccountUsageFromControl(null), null);
  for (const utilization of [null, undefined, '', ' ', false, true]) {
    assert.equal(claudeAccountUsageFromControl({ rate_limits: { five_hour: { utilization } } }), null);
  }
  const partial = claudeAccountUsageFromControl({ rate_limits_available: true,
    rate_limits: { five_hour: { utilization: 41 }, seven_day: { utilization: 'n/a' } } });
  assert.deepEqual(partial.usage5h, { pct: 41, resetsAt: 0 });
  assert.equal(partial.usage7d, null);
});

test('a disconnected native session reports no quota instead of asking a dead transport', async () => {
  const session = new ClaudeNativeSession({ id: 's', kind: 'claude', cwd: process.cwd(), structured: true,
    launchArgs: [], sessionId: '11111111-2222-3333-4444-555555555555' });
  assert.equal(await session.readAccountUsage(), null);
  const controls = [];
  session.client = { control: async request => { controls.push(request); return REPLY; } };
  session.runtime.connection = 'connected';
  const usage = await session.readAccountUsage();
  assert.deepEqual(controls, [{ subtype: 'get_usage', skip_behaviors: true }]);
  assert.equal(usage.usage5h.pct, 7);
});

test('the stream rate_limit_event is handed out as account quota, not as turn output', () => {
  const sid = '11111111-2222-3333-4444-555555555555';
  const session = new ClaudeNativeSession({ id: 's', kind: 'claude', cwd: process.cwd(), launchArgs: [], sessionId: sid });
  const seen = [], diagnostics = [];
  session.on('rate-limit', info => seen.push(info));
  session.on('diagnostic', event => diagnostics.push(event.type));
  const info = { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 1796052600 } } };
  session.message({ type: 'rate_limit_event', rate_limit_info: info, uuid: 'u-1', session_id: sid });
  session.message({ type: 'rate_limit_event', rate_limit_info: info, uuid: 'u-1', session_id: sid });
  assert.deepEqual(seen, [info]);
  assert.deepEqual(diagnostics, []);
});
