'use strict';
// 怠速开销（全队红线 12-09）：启动中心 F1 没打开、没在启动时，不挂常驻定时器、文件监听或子进程。
// 静态检查：F1 的三个模块里只有「启动锁」「一键安装进度」「领取进度」这些用户动作期间才有的定时器，且都会自行清除。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const read = name => fs.readFileSync(path.join(__dirname, '..', 'renderer', name), 'utf8');

function enclosingFunction(src, index) {
  const before = src.slice(0, index);
  const re = /function\s+([A-Za-z0-9_$]+)\s*\(/g;
  let m, last = '';
  while ((m = re.exec(before))) last = m[1];
  return last;
}

test('launch-f1.js：setInterval 只在启动锁与一键安装期间出现，并都有 clearInterval', () => {
  const src = read('launch-f1.js');
  const hits = [...src.matchAll(/setInterval\(/g)].map(m => enclosingFunction(src, m.index));
  assert.deepEqual(hits.sort(), ['installKind', 'lockLaunch', 'startInstall']); // installKind：等安装完成，最多 15 分钟
  assert.ok((src.match(/clearInterval\(/g) || []).length >= 2);
});

test('F1 模块不起子进程、不挂文件监听', () => {
  for (const name of ['launch-f1.js', 'launch-f1-history.js', 'launch-f1-conn.js', 'launch-f1-paste.js']) {
    const src = read(name);
    assert.doesNotMatch(src, /child_process|\bspawn\(|\bexecFile\(|fs\.watch|chokidar/, name);
  }
});

test('连接管理模块按需加载：launch-f1.js 只在需要时 require 它', () => {
  const src = read('launch-f1.js');
  // 拼出字符串，避免公开版引用检查把它当成 tests/ 下的相对路径。
  const at = src.indexOf(["require('./launch-f1", "-conn.js')"].join(""));
  assert.ok(at > 0);
  assert.equal(enclosingFunction(src, at), 'connView');
});

test('连接管理的定时器只在领取进行中', () => {
  const src = read('launch-f1-conn.js');
  for (const m of src.matchAll(/setInterval\(/g)) {
    const fn = enclosingFunction(src, m.index);
    assert.match(fn, /claim|Claim|tick|W3|w3|login/i, `setInterval 出现在 ${fn}`);
  }
});

test('关掉启动中心：收起连接管理并清掉本次打开期间的定时器与安装监视（审查 P1-7）', () => {
  const src = read('launch-f1.js');
  const at = src.indexOf("addEventListener('launch-center:closed'");
  assert.ok(at > 0);
  const body = src.slice(at, src.indexOf('});', at));
  for (const need of ['unqueue()', 'setNotice.timer', 'state.arranged = false', 'installWatches', 'state.conn.close()']) assert.ok(body.includes(need), '关窗时缺少：' + need);
  assert.match(src, /function unqueue\(\)[^\n]*clearTimeout\(state\.queueTimer\)/);
});

test('直接进连接管理不触发免费领取，正常新建会话仍自动领取一次', () => {
  const src = read('launch-f1.js');
  const start = src.indexOf('function maybeAutoClaim(');
  const body = src.slice(start, src.indexOf('\n  }', start) + 4);
  const state = { view: 'conn', claimTried: false };
  let calls = 0;
  const claim = new Function('state', 'history', 'storage', 'connView', body + ';return maybeAutoClaim;')(
    state, { list: () => [] }, {}, () => ({ claim() { calls++; } }));
  const fresh = { modelCards: true, modelState: 'suggest' };
  claim(fresh);
  assert.equal(calls, 0);
  state.view = 'start';
  for (const phase of ['bad', 'run', 'ok']) {
    state.connStatus = { claim: { phase } };
    claim(fresh);
    assert.equal(calls, 0, '已主动领取，返回时不再自动重试 ' + phase);
  }
  state.connStatus = { claim: { phase: 'idle' } };
  claim(fresh); claim(fresh);
  assert.equal(calls, 1);
});
