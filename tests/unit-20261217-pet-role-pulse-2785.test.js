'use strict';
// #2785：换桌宠形象后，社区等级榜上的形象要等下一次例行心跳（约 1 小时）才变。
// 修复：形象真换了 → 去抖约 10 秒补发一次心跳；社区关着（未同意上报）、非公司版、服务未启动时一律不发。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHubPetController } = require('../main/hub-pet-controller');
const { createCommunityService } = require('../main/community-service');

function fakeTimers() {
  const list = [];
  return {
    list,
    setTimeout: (fn, ms) => { const t = { fn, ms, done: false, unref() {} }; list.push(t); return t; },
    clearTimeout: t => { if (t) t.done = true; },
    // 只跑「去抖」那一档（10 秒）的定时器，不碰心跳本身的计时。
    flush(ms) { for (const t of list.slice()) if (!t.done && t.ms === ms) { t.done = true; t.fn(); } },
  };
}

function makePet(dir, onRoleChange) {
  const ipcMain = { on() {}, removeListener() {}, handle() {}, removeHandler() {} };
  const disp = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, bounds: { x: 0, y: 0, width: 1920, height: 1080 } };
  const screen = { getPrimaryDisplay: () => disp, getAllDisplays: () => [disp], getDisplayNearestPoint: () => disp, getCursorScreenPoint: () => ({ x: 5, y: 5 }), on() {}, removeListener() {} };
  const powerMonitor = { getSystemIdleTime: () => 2, getSystemIdleState: () => 'active', on() {}, removeListener() {} };
  return createHubPetController({
    BrowserWindow: class {}, screen, ipcMain, powerMonitor, app: { getGPUFeatureStatus: () => ({}) },
    htmlPath: path.join(__dirname, '../renderer/hub-pet/pet.html'),
    preloadPath: path.join(__dirname, '../renderer/hub-pet/pet-preload.js'),
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'),
    dataDir: dir, company: true, watchFullscreen: false, onRoleChange,
  });
}

test('桌宠：形象真换了才通知一次，同形象、没装上的形象、改别的设置都不通知', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-role-2785-'));
  const calls = [];
  const pet = makePet(dir, role => calls.push(role));
  try {
    pet.setSettings({ role: '03-penguin' });
    assert.deepEqual(calls, ['03-penguin']);
    pet.setSettings({ role: '03-penguin' });
    pet.setSettings({ mode: 'gentle' });
    pet.setSettings({ role: 'zz-not-installed' });
    assert.deepEqual(calls, ['03-penguin']);
    pet.setSettings({ role: '01-cat' });
    assert.deepEqual(calls, ['03-penguin', '01-cat']);
  } finally { pet.dispose(); fs.rmSync(dir, { recursive: true, force: true }); }
});

function makeCommunity({ dir, enabled, edition = 'member' }) {
  const timers = fakeTimers();
  const svc = createCommunityService({ dataDir: dir, edition, version: '5.6.347', profileController: () => null,
    isEnabled: () => enabled.on, setEnabledFlag: async () => {}, timers, deptProbe: { get: () => '', stop() {} },
    clientOptions: { firstDelayMs: 3600 * 1000 } });
  let pulses = 0;
  svc.client.pulseNow = () => { pulses++; return true; };
  return { svc, timers, pulses: () => pulses };
}

test('社区：换形象去抖 10 秒后补发一次心跳；连换多次只发一次', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'comm-role-2785-'));
  const enabled = { on: true };
  const { svc, timers, pulses } = makeCommunity({ dir, enabled });
  try {
    svc.start();
    assert.equal(typeof svc.notePetRoleChanged, 'function', '社区服务应提供换形象补发心跳的入口');
    svc.notePetRoleChanged(); svc.notePetRoleChanged(); svc.notePetRoleChanged();
    assert.equal(pulses(), 0, '去抖期间不发');
    timers.flush(10 * 1000);
    assert.equal(pulses(), 1);
  } finally { svc.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('社区：用户关了社区统计（未同意上报）、非公司版、服务没启动时，换形象绝不补发', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'comm-role-off-2785-'));
  try {
    // 关着就换形象：不排队、不发
    const off = { on: false };
    const a = makeCommunity({ dir, enabled: off });
    a.svc.start();
    assert.equal(typeof a.svc.notePetRoleChanged, 'function');
    a.svc.notePetRoleChanged(); a.timers.flush(10 * 1000);
    assert.equal(a.pulses(), 0);
    a.svc.stop();
    // 开着时换形象、去抖期间用户关掉：到点也不发
    const on = { on: true };
    const b = makeCommunity({ dir, enabled: on });
    b.svc.start();
    b.svc.notePetRoleChanged(); on.on = false; b.timers.flush(10 * 1000);
    assert.equal(b.pulses(), 0);
    b.svc.stop();
    // 非公司版（edition 为空）
    const c = makeCommunity({ dir, enabled: { on: true }, edition: null });
    c.svc.start(); c.svc.notePetRoleChanged(); c.timers.flush(10 * 1000);
    assert.equal(c.pulses(), 0);
    c.svc.stop();
    // 服务还没启动 / 已停
    const d = makeCommunity({ dir, enabled: { on: true } });
    d.svc.notePetRoleChanged(); d.timers.flush(10 * 1000);
    assert.equal(d.pulses(), 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('真实客户端：社区关着时 pulseNow 本身也不发（双保险）', () => {
  const { createCommunityClient } = require('../core/community/client');
  const c = createCommunityClient({ receiverAddress: null, buildPayload: () => ({}), isEnabled: () => false,
    timers: fakeTimers(), logger: { warn() {}, info() {} } });
  assert.equal(c.pulseNow(), false, '未 start（社区关着时主进程不会 start）不发');
});
