'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const {createTrayController} = require('../main/tray-controller');
function setup({first, busy, focusDecision} = {}) {
  const events = [];
  const win = {isDestroyed:()=>false, hide:()=>events.push('hide')};
  const controller = createTrayController({
    Tray: class {setToolTip(){} setContextMenu(){} on(){}}, Menu:{buildFromTemplate:t=>t}, getIcon:()=>null,
    focusDecision, getMainWindow:()=>win, focusWindow:()=>{}, isEnabled:()=>false, quit:()=>events.push('quit'),
    closeChoice:{pending:()=>!!first, ask:first, remember:choice=>events.push(choice)},
    busyClose:{list:()=>busy?[{}]:[], ask:busy, wait:()=>events.push('wait')},
  });
  const close = () => {
    let prevented = false;
    const handled=controller.interceptClose({preventDefault(){prevented=true;}});
    assert.equal(handled,prevented);
    return handled;
  };
  return {controller, win, events, close};
}
const tick = () => new Promise(r=>setImmediate(r));
test('首次关窗在等待时拦截重复点击，取消不记住，退出只触发一次', async () => {
  let choose, calls=0, raised=0;
  const t=setup({focusDecision:()=>++raised,first:()=>new Promise(resolve=>{choose=resolve;++calls;})});
  assert.ok(t.close()); assert.ok(t.close());
  assert.equal(await t.controller.requestQuit(),'cancel');
  assert.equal(calls,1);
  assert.equal(raised,2);
  choose('cancel'); await tick(); assert.deepEqual(t.events,[]);
  t.close(); choose('quit'); await tick(); assert.deepEqual(t.events,[false,'quit']);
});
test('异步确认不绕过工作中的会话或托盘退出选择', async () => {
  for(const choice of ['wait','tray','cancel','quit']){
    const t=setup({first:async()=>'quit',busy:async()=>choice});
    assert.ok(t.close()); await tick();
    assert.deepEqual(t.events,choice==='cancel'?[false]:[false,choice==='tray'?'hide':choice]);
  }
  const tray=setup({busy:async()=>'cancel'});
  assert.equal(await tray.controller.requestQuit(),'cancel'); assert.deepEqual(tray.events,[]);
});
test('窗口被销毁或提示加载失败时，不按默认选择关闭程序', async () => {
  const t=setup({busy:async()=>{throw Error('load error');}});
  assert.ok(t.close()); await tick(); assert.deepEqual(t.events,[]);
  const gone=setup({busy:async()=>'quit'});
  assert.ok(gone.close());gone.win.isDestroyed=()=>true;await tick();assert.deepEqual(gone.events,[]);
});
