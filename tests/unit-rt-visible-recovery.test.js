'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { createNativePages } = require('../renderer/web-roundtable-native');
const { createTrayController } = require('../main/tray-controller');
const tick = () => new Promise(resolve=>setImmediate(resolve));

test('网页定位失败一次后，同一尺寸、同一圆桌可以再次显示，无重复提示',async t=>{
  const callbacks = [], layouts = [], errors = [];
  const el = {offsetWidth:100, offsetHeight:100, dataset:{wrtNative:'page'},
    getBoundingClientRect:()=>({left:0,top:0,width:100,height:100,right:100,bottom:100})};
  const root = {closest:()=>null,getClientRects:()=>[1],querySelectorAll:q=>q==='[data-wrt-native]'?[el]:[]};
  const window = {innerWidth:400,innerHeight:300,getComputedStyle:()=>({visibility:'visible'}),
    requestAnimationFrame:cb=>callbacks.push(cb),cancelAnimationFrame(){},addEventListener(){},removeEventListener(){}};
  const document = {querySelector:()=>null,querySelectorAll:()=>[],elementFromPoint:()=>null,addEventListener(){},removeEventListener(){}};
  let now = 10000;
  t.mock.method(Date,'now',()=>now);
  const n=createNativePages({window,document,root,slot:'main',report:e=>errors.push(e),currentTable:()=>({id:'one'}),
    call:async (channel,payload)=>{
      if (channel!=='web-sessions:layout') throw Error(channel);
      layouts.push(payload);
      if (layouts.length===1) throw Error('layout unavailable');
    }});
  try {
    n.start(); callbacks.shift()(); await tick();
    assert.equal(errors.length,1);
    now+=1200; n.sync(); callbacks.shift()(); await tick();
    assert.equal(layouts.length,2); assert.deepEqual(layouts[1],layouts[0]);
    n.sync(); callbacks.shift()(); await tick();
    assert.equal(layouts.length,2); assert.equal(errors.length,1);
  } finally { n.stop(); }
});
test('无法创建托盘时给出取消和退出选择，绝不直接退出或隐藏，仍尊重工作中的会话', async()=>{
  for(const choice of ['cancel','quit']){
    const events = [], win={isDestroyed:()=>false,hide:()=>events.push('hide')};
    const controller=createTrayController({Tray:class{constructor(){throw Error('no tray');}},
      getIcon:()=>null, getMainWindow:()=>win, focusWindow:()=>events.push('focus'), isEnabled:()=>true,logger:{warn(){}},
      quit:()=>events.push('quit'), askNoTray:async()=>{events.push('choose');return choice;},
      busyClose:{list:()=>[{}],ask:async()=>{events.push('busy');return 'cancel';}}});
    controller.interceptClose({preventDefault(){}});
    await tick();assert.deepEqual(events,choice==='quit'?['choose','focus','busy']:['choose']);
  }
});
