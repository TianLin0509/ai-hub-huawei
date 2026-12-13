'use strict';
// 思考档切到 ultracode 时，引擎回的确认句是「Ultracode on (this session only): …」，不是「Set effort level to …」。
const test = require('node:test');
const assert = require('node:assert/strict');
const { effortConfirmed } = require('../core/claude-effort-confirm');

const ULTRA_OK = 'Ultracode on (this session only): dynamic workflows on every task. Effort stays high.';

test('ultracode: the engine "Ultracode on" line counts as confirmed', () => {
  assert.equal(effortConfirmed(ULTRA_OK, 'ultracode'), true);
  assert.equal(effortConfirmed('\x1b[1m' + ULTRA_OK + '\x1b[0m', 'ultracode'), true);
});

test('ultracode: the line only counts at line start and only for ultracode', () => {
  assert.equal(effortConfirmed('Invalid value. The reply "Ultracode on" was not produced.', 'ultracode'), false);
  assert.equal(effortConfirmed(ULTRA_OK, 'high'), false);
  assert.equal(effortConfirmed(ULTRA_OK, 'max'), false);
  assert.equal(effortConfirmed('Ultracode off', 'ultracode'), false);
});

test('existing confirmations are unchanged', () => {
  assert.equal(effortConfirmed('Set effort level to high', 'high'), true);
  assert.equal(effortConfirmed('Effort level set to max', 'max'), true);
  assert.equal(effortConfirmed('Set effort level to ultracode', 'ultracode'), true);
  assert.equal(effortConfirmed('Valid options are: low, medium, high', 'high'), false);
});
