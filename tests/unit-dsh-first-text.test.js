'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('首字遇在途拉取时只补一次，普通卡片保留原刷新间隔', async () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  const start = src.indexOf('function requestCardIncrementalRefresh(');
  const body = src.slice(start, src.indexOf('\n}', start) + 2);
  for (const runtimeBackend of ['acp', 'claude-stream-json', 'codex-app-server']) {
    const timers = new Map(), first = runtimeBackend === 'acp';
    const ctx = {
      window:{}, document:{hidden:false}, activeSessionId:'x', currentView:'card',
      sessions:new Map([['x',{runtimeBackend}]]), performance, require:() => require('../renderer/native-card-refresh'),
      cardSessionSupportsLiveRefresh:()=>true, isNativeSession:()=>true,
      loadSessionHistoryToOverlay:async()=>{}, setTimeout(fn,ms){timers.set(fn,ms);return fn;},
      clearTimeout(fn){timers.delete(fn);}
    };
    const refresh = vm.runInNewContext(body + '\nrequestCardIncrementalRefresh', ctx);
    refresh('x',{force:true});
    const run = timers.keys().next().value;
    timers.delete(run); run();
    refresh('x',{dshFirstText:first,force:first});
    for (let i=0;i<100;i++) refresh('x');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(timers.size, 1);
    const delay = timers.values().next().value;
    assert.ok(first ? delay === 0 : delay >= 16);
  }
});

test('首段正文替换未发出的合并通知，后续长回复仍按 80ms 合并，其他卡片不变', () => {
  const src = fs.readFileSync(path.join(__dirname, '../core/session-manager.js'), 'utf8');
  const section = src.slice(src.indexOf('let contentTimer=null;'), src.indexOf("ptyProcess.on('action-error'", src.indexOf('let contentTimer=null;')));
  for (const structuredDshCard of [true, false]) {
    const pty = Object.assign(new EventEmitter(), {runtime: {}, contentRevision: 0});
    const timers = new Set(), updates = [];
    vm.runInNewContext(section, {
      id:'x', ptyProcess:pty, structuredDshCard, isDshCard:false,
      sessions:new Map([['x',{pty}]]), emit:(name, data) => updates.push(data),
      setTimeout(fn, ms) { assert.equal(ms, 80); timers.add(fn); return fn; },
      clearTimeout(fn) { timers.delete(fn); }
    });
    pty.emit('items');
    pty.emit('items', structuredDshCard ? {dshFirstText:true} : undefined);
    assert.equal(updates.length, Number(structuredDshCard));
    assert.equal(timers.size, Number(!structuredDshCard));
    for (let i=1; i<=500; i++) { pty.contentRevision=i; pty.emit('items'); }
    assert.equal(timers.size, 1);
    for (const fn of timers) fn();
    assert.equal(updates.at(-1).revision, 500);
    assert.equal(updates.length, 1 + Number(structuredDshCard));
  }
});
