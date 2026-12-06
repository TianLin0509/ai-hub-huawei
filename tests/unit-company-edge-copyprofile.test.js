'use strict';
// 考勤、帖子复制 Edge 登录状态（2026-12-06 修）：按 profile.last_used 选资料；一个都拷不到也不报错，改用空白资料靠免密。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { copyProfile } = require('../main/company-attendance-edge');

test('公司账号在 Profile 1：拷 Profile 1 的 Cookies 到临时资料的 Default', () => {
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-local-'));
  const ud = path.join(local, 'Microsoft', 'Edge', 'User Data');
  fs.mkdirSync(path.join(ud, 'Profile 1', 'Network'), { recursive: true });
  fs.writeFileSync(path.join(ud, 'Local State'), JSON.stringify({ profile: { last_used: 'Profile 1' } }));
  fs.writeFileSync(path.join(ud, 'Profile 1', 'Network', 'Cookies'), 'p1');
  fs.writeFileSync(path.join(ud, 'Profile 1', 'Preferences'), '{}');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-tmp-'));
  const r = copyProfile(tmp, { LOCALAPPDATA: local });
  assert.strictEqual(r.profile, 'Profile 1');
  assert.strictEqual(r.cookies, true);
  assert.strictEqual(fs.readFileSync(path.join(tmp, 'Default', 'Network', 'Cookies'), 'utf8'), 'p1');
  fs.rmSync(local, { recursive: true, force: true }); fs.rmSync(tmp, { recursive: true, force: true });
});

test('没有 Edge 资料或拷不到：不抛错，标为空白资料', () => {
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-none-'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-tmp-'));
  assert.doesNotThrow(() => copyProfile(tmp, { LOCALAPPDATA: local }));
  assert.strictEqual(copyProfile(tmp, { LOCALAPPDATA: local }).blank, true);
  fs.mkdirSync(path.join(local, 'Microsoft', 'Edge', 'User Data'), { recursive: true });
  const r = copyProfile(tmp, { LOCALAPPDATA: local });
  assert.deepStrictEqual([r.copied, r.blank], [0, true]);
  fs.rmSync(local, { recursive: true, force: true }); fs.rmSync(tmp, { recursive: true, force: true });
});
