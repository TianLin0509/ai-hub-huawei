'use strict';
// CodeAgent 用户新建公司模型会话时等首次签名初始化（Issue #28 #820 同一条路径）：
// 1) 按钮上要看得到「在做哪步 · 已等 N 秒」，不是一句不动的「准备中」；
// 2) 等满还在初始化时，报错要落到「公司模型反代还在准备」那条已知解法（带「等它就绪后重试」按钮），不是通用卡。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readyFailureMessage } = require('../main/company-proxy-service');
const { waitLabel } = require('../renderer/company-proxy-wait-label');
const { matchKnownIssue } = require('../core/known-issues');

const INIT_STATUS = { state: 'not-ready', code: 'INITIALIZING',
  message: '公司模型反代正在做首次签名初始化（已选个人账号；后台运行 CodeAgent 命令行，不弹窗，通常 10–20 秒，重试时最多约 2 分钟）…' };

test('等满 90 秒仍在初始化：报错带已等秒数，并命中「等它就绪后重试」', () => {
  const msg = readyFailureMessage(INIT_STATUS, 90_400);
  assert.match(msg, /90 秒/);
  assert.doesNotMatch(msg, /没完成/, '不能被当成「初始化失败」');
  const known = matchKnownIssue({ area: 'session-create', title: '创建失败：' + msg });
  assert.equal(known?.id, 'company-proxy-not-ready');
});

test('还在 starting 也按「还在准备」报，不放行去建一个必然失败的会话', () => {
  const msg = readyFailureMessage({ state: 'starting', message: '公司模型反代正在启动…' }, 90_000);
  assert.ok(msg);
  assert.equal(matchKnownIssue({ area: 'session-create', title: msg })?.id, 'company-proxy-not-ready');
});

test('真失败（账号没模型、崩溃）照原文报；已就绪不报', () => {
  const failed = { state: 'not-ready', code: 'SIGNER_INIT_NO_STAMP', message: '公司模型暂时用不了：首次签名初始化没完成（CodeAgent 认为没有可用的模型）' };
  assert.equal(readyFailureMessage(failed, 5000), failed.message);
  assert.equal(readyFailureMessage({ state: 'running', message: 'ok' }, 5000), '');
});

test('按钮文字：说明在做哪步、已等几秒；超过平时时长说清还最多等多久', () => {
  assert.equal(waitLabel(INIT_STATUS, 3_200), '公司模型准备中：首次签名初始化 · 已等 3 秒（通常 10–20 秒）');
  assert.equal(waitLabel({ state: 'starting' }, 1_000), '公司模型准备中：启动模型通道 · 已等 1 秒（通常 10–20 秒）');
  assert.equal(waitLabel(INIT_STATUS, 45_000), '公司模型准备中：首次签名初始化 · 已等 45 秒（比平时慢，最多再等约 45 秒）');
  assert.equal(waitLabel(null, 0), '公司模型准备中：等模型通道就绪 · 已等 0 秒（通常 10–20 秒）');
});

test('审查 1080e509 P1-1：启动途中被停下（stopped / draining）不放行，落到「重新启动模型通道」', () => {
  for (const state of ['stopped', 'draining']) {
    const msg = readyFailureMessage({ state, message: '' }, 3000);
    assert.ok(msg, state);
    assert.equal(matchKnownIssue({ area: 'session-create', title: '创建失败：' + msg })?.id, 'company-proxy-failed', state);
  }
});
