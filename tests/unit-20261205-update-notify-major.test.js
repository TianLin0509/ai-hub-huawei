'use strict';
// 2026-12-05 新版本提示只在前两位（主.次）变化时提醒：唯一判断 shouldNotifyUpdate。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { shouldNotifyUpdate, updateNoticeKey, validateManifest } = require('../core/app-update/manifest');

test('末位变化不提醒；次版本、主版本升了提醒', () => {
  assert.equal(shouldNotifyUpdate('5.6.216', '5.6.217'), false);
  assert.equal(shouldNotifyUpdate('5.6.216', '5.6.300'), false);
  assert.equal(shouldNotifyUpdate('5.6.216', '5.7.0'), true);
  assert.equal(shouldNotifyUpdate('5.6.216', '5.7.3'), true);
  assert.equal(shouldNotifyUpdate('5.6.216', '6.0.0'), true);
  assert.equal(shouldNotifyUpdate('v5.6.216', 'v6.0.0'), true);
  assert.equal(shouldNotifyUpdate('5.7.0', '5.6.300'), false, '降级不算新版本');
});

test('紧急 / 强制更新：末位变化也提醒；清单里的 urgent 只认 true', () => {
  assert.equal(shouldNotifyUpdate('5.6.216', '5.6.217', { urgent: true }), true);
  assert.equal(shouldNotifyUpdate('5.6.216', '5.6.217', { urgent: 'yes' }), false);
  const base = { schema: 1, version: '5.6.217', runtime: { electron: '41.2.0' }, installer: { file: 'a.exe', bytes: 2048, sha256: 'a'.repeat(64) } };
  assert.equal(validateManifest({ ...base, urgent: true }).urgent, true);
  assert.equal('urgent' in validateManifest(base), false);
  assert.equal('urgent' in validateManifest({ ...base, urgent: 1 }), false);
});

test('版本号格式异常：不提醒，也不报错', () => {
  for (const [a, b] of [['', '5.7.0'], ['5.6', '5.7.0'], ['5.6.216', 'abc'], [null, undefined], ['5.6.216-beta', '6.0.0'], [{}, []]]) {
    assert.doesNotThrow(() => shouldNotifyUpdate(a, b));
    assert.equal(shouldNotifyUpdate(a, b), false, `${a} -> ${b}`);
  }
});

test('「同一主.次只提醒一次」的记号：主进程与渲染进程写法一致', () => {
  assert.equal(updateNoticeKey('5.7.0'), '5.7');
  assert.equal(updateNoticeKey('5.7.12'), '5.7');
  assert.equal(updateNoticeKey('bad'), 'bad');
  const src = fs.readFileSync(path.join(__dirname, '../renderer/app-update.js'), 'utf8');
  const m = /const noticeKey = (v => \{[^\n]+\});/.exec(src);
  assert.ok(m, 'renderer noticeKey');
  const noticeKey = eval(m[1]);
  for (const v of ['5.7.0', 'v6.0.3', '5.6.216', 'bad', '']) assert.equal(noticeKey(v), updateNoticeKey(v), v);
});

test('主进程只用 shouldNotifyUpdate 算 latest.notify；渲染进程 5 处提示都经 noticeVersion（读 latest.notify）', () => {
  const ctl = fs.readFileSync(path.join(__dirname, '../main/app-update-controller.js'), 'utf8');
  assert.match(ctl, /notify: shouldNotifyUpdate\(currentVersion, manifest\.version, \{ urgent: manifest\.urgent === true \}\)/);
  assert.doesNotMatch(ctl, /notify: isNotableUpdate/);
  const r = fs.readFileSync(path.join(__dirname, '../renderer/app-update.js'), 'utf8');
  assert.match(r, /function maybePromptOnce\(\) \{\s+const version = noticeVersion\(\);/, '①自动弹窗');
  assert.match(r, /function renderUnread\(\) \{\s+const version = noticeVersion\(\);/, '②设置红点');
  assert.match(r, /const version = state && state\.phase === 'available' \? noticeVersion\(\) : '';/, '④左上角标签');
  assert.match(r, /state\.plan\?\.kind !== 'none' && !!noticeVersion\(\);/, '⑤侧栏「已就绪」');
  assert.match(r, /const notice = \(\) => \{ const version = noticeVersion\(\);/, '③底栏');
});

test('r2：主进程把清单的 urgent 放进 latest，界面据此按完整版本号去重', () => {
  const ctl = fs.readFileSync(path.join(__dirname, '../main/app-update-controller.js'), 'utf8');
  assert.match(ctl, /\.\.\.\(manifest\.urgent === true \? \{ urgent: true \} : \{\}\) \}/);
});
