'use strict';
// 「功能使用的 Agent」里的「方式」：按设置行存进已有的功能选型文件，运行时按它定方式；不支持的档拒绝保存。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const routes = require('../core/codeagent-assistant-route');
const rt = require('../core/feature-runtime');

test('保存「方式」后运行时按手动档走、不自动换；清空回到自动链；不支持的档拒绝', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feature-mode-'));
  try {
    const avail = { company: true, gateway: false };
    assert.equal(rt.resolveRuntime('forum', { dataDir: dir, available: avail }).manual, false);
    rt.setMode(dir, 'forum', 'print');
    assert.equal(routes.featureMode(dir, 'forum'), 'print');
    const r = rt.resolveRuntime('forum', { dataDir: dir, available: avail });
    assert.equal(r.mode, 'print'); assert.equal(r.manual, true); assert.deepEqual(r.chain, []);
    rt.setMode(dir, 'forum', '');
    assert.equal(rt.resolveRuntime('forum', { dataDir: dir, available: avail }).mode, 'interface');
    assert.throws(() => rt.setMode(dir, 'help', 'pty'), /不能选/);
    // 已有的后端选择不受影响（同一个文件里的不同字段）
    routes.setFeaturePreference(dir, 'forum', { kind: 'api-gateway', model: 'm' });
    rt.setMode(dir, 'forum', 'interface');
    assert.equal(routes.featurePreference(dir, 'forum').kind, 'api-gateway');
    assert.equal(rt.resolveRuntime('forum', { dataDir: dir, available: { company: true, gateway: true } }).source, 'gateway');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
