'use strict';
// All requests are intercepted. Never send an HTTP request to a proxy or a model.
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const {gateScript,runGate,dispatchGateMouse}=require('../core/web-roundtable/site-gate');
// 公开版不带 net-unblock，这里用同样接口的小替身；额度本身由 unit-roundtable-gate 覆盖。
class ClickBudget { constructor(){this.clicks=[];} check(){return {ok:true};} take(){this.clicks.push(Date.now());} exclusive(run){return run();} }

// A narrow viewport, adjacent actions and a handler installed by a script after load.
const warningHtml='<!doctype html><meta charset="utf-8"><title>HIS Proxy Notification</title>'
  +'<style>body{margin:0;width:200vw;height:200vh} #box{position:absolute;left:calc(100vw - 130px);top:378px}'
  +'.button{display:inline-block;width:254px;height:57px;line-height:57px;text-align:center}</style>'
  +'<div id="box"><div>您访问的网站可能存在安全风险</div>'
  +'<a class="button" id="continueBtn">接受风险并访问</a> '
  +'<a class="button" id="tryButton" onclick="window.other++">申请取消风险提醒</a></div>'
  +'<script>window.clicks=[];window.other=0;window.addEventListener("load",()=>{'
  +'const s=document.createElement("script");s.src="/hotfix.js";document.body.append(s);});</script>';
async function exercise(browser,mode) {
  const page=await browser.newPage({viewport:{width:740,height:480}});
  const local='http://127.0.0.1:18080/proxycontrolwarn/warning.html';
  const url='http://114.114.114.114:9421/proxycontrolwarn/warning.html';
  let release;
  const loaded=new Promise(resolve=>{release=resolve;});
  await page.route('**/*',async route=>{
    if(route.request().url().endsWith('/hotfix.js')) {
      await loaded;
      return route.fulfill({contentType:'application/javascript',
        body:'document.getElementById("continueBtn").onclick=e=>window.clicks.push(e.isTrusted);'});
    }
    return route.fulfill({contentType:'text/html',body:warningHtml});
  });
  try {
    await page.goto(local);
    const cdp=await page.context().newCDPSession(page);
    // Validate the actual portal policy in Node; only the loopback address is used by Chromium.
    const evaluate=async code=>{
      const res=await cdp.send('Runtime.evaluate',{expression:code.replace(JSON.stringify(url),JSON.stringify(local)),
        includeCommandLineAPI:true,returnByValue:true});
      assert.ok(!res.exceptionDetails,res.exceptionDetails?.exception?.description);
      return res.result.value;
    };
    assert.equal(await evaluate(gateScript(url)),'wait');
    release();
    await page.waitForFunction(()=>typeof document.querySelector('#continueBtn').onclick==='function');
    if(mode==='zoom') {
      await page.setViewportSize({width:1440,height:480});
      await page.addStyleTag({content:'body{width:100vw;height:100vh} #box{display:flex;left:665px;top:50px} #box>div{display:none}'});
      await cdp.send('Emulation.setPageScaleFactor',{pageScaleFactor:1.25});
      assert.equal(await page.evaluate(()=>visualViewport.scale),1.25);
    }
    let time=0,active=true;
    let hovered;
    const deferred=[];
    const state={url,tries:0}, budget=new ClickBudget({now:()=>time}), events=[];
    await runGate({state,budget,site:'gemini',home:'https://gemini.google.com/app',one:true,
      active:()=>active,current:()=>page.url()===local?url:page.url(),evaluate,
      now:()=>time,wait:async ms=>{
        if(!time) {
          assert.equal(ms,500);
          if(mode==='delayed') {
            await new Promise(resolve=>setTimeout(resolve,150));
            for(const params of deferred)await cdp.send('Input.dispatchMouseEvent',params);
          }
          await new Promise(resolve=>setTimeout(resolve,mode==='delayed'?350:ms));
          if(mode==='cancel')active=false;
        }
        time+=ms;
      },
      dispatchMouse:(point,stillHere,checkHover)=>dispatchGateMouse(async params=>{
        events.push(params.type);
        if(mode==='delayed'&&params.type!=='mouseMoved')deferred.push(params);
        if(params.type==='mouseMoved'||['trusted','lostReply','zoom'].includes(mode)) await cdp.send('Input.dispatchMouseEvent',params);
        if(mode==='zoom'&&params.type==='mouseMoved')hovered=await page.evaluate(()=>[...document.querySelectorAll(':hover')].at(-1)?.id);
        if(params.type!=='mouseReleased')return;
        if(mode==='error'||mode==='lostReply')throw Error('protocol reply lost');
        if(mode==='redirect')await page.evaluate(()=>history.replaceState({},'','/returned'));
        if(mode==='reload')await page.reload();
        if(mode==='replaced')await page.evaluate(()=>{
          const old=document.querySelector('#continueBtn');
          const next=old.cloneNode(true);
          next.onclick=old.onclick;
          old.replaceWith(next);
        });
        if(mode==='changed')await page.evaluate(()=>{document.title='登录';});
        if(mode==='duplicate')await page.evaluate(()=>{document.querySelector('#box').append(document.querySelector('#continueBtn').cloneNode(true));});
      },point,stillHere,checkHover)});
    const observed=await page.evaluate(()=>({clicks:window.clicks,other:window.other}));
    if(mode==='zoom'){
      console.log('125% hovered',hovered,'clicked',observed);
      assert.equal(hovered,'tryButton');
    }
    assert.equal(observed.other,0,mode+' adjacent button');
    assert.deepEqual(observed.clicks,['trusted','lostReply','delayed'].includes(mode)?[true]:['dropped','zoom'].includes(mode)?[false]:[],mode);
    assert.deepEqual(events,mode==='zoom'?['mouseMoved']:['mouseMoved','mousePressed','mouseReleased']);
    assert.equal(state.tries,1);
    assert.equal(budget.clicks.length,1);
    console.log(mode,'clicks',observed.clicks,'other',observed.other,'budget',budget.clicks.length);
  } finally {release();await page.close();}
}
async function main(){
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking']});
  try {
    for(const mode of ['zoom','trusted','dropped','delayed','redirect','error','lostReply','reload','changed','duplicate','replaced','cancel'])await exercise(browser,mode);
    const page=await browser.newPage({viewport:{width:740,height:480}});
    const url='http://127.0.0.1:18080/proxycontrolwarn/warning.html';
    await page.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<title>HIS Proxy Notification</title><main></main>'}));
    await page.goto(url);
    const cdp=await page.context().newCDPSession(page);
    const check=async (phase='arm',target=url)=>(await cdp.send('Runtime.evaluate',
      {expression:gateScript(target,phase,'testReceipt'),includeCommandLineAPI:true,returnByValue:true})).result.value;
    const button='<button>接受风险并访问</button>';
    const setup=html=>page.evaluate(h=>{
      document.querySelector('main').innerHTML=h;
      window.n=0;
      document.querySelectorAll('button').forEach(el=>el.addEventListener('click',()=>n++));
    },html);
    for (const markup of ['<button>继续</button><button>同意</button><button>OK</button>',button+button,
      button.replace('button','button disabled'),'<div style="opacity:0">'+button+'</div>',button.replace('接受','请接受')]) {
      await setup(markup);assert.ok(['reject','wait'].includes(await check()));
      assert.equal(await page.evaluate(()=>n),0);
    }
    await setup(button);
    assert.equal(await check('arm',url+'?changed'),'reject');
    await page.evaluate(()=>{document.title='登录';});
    assert.equal(await check(),'reject');
    await page.evaluate(()=>{
      document.title='HIS Proxy Notification';
      Object.defineProperty(document,'readyState',{configurable:true,value:'loading'});
    });
    assert.equal(await check(),'wait');
    await page.evaluate(()=>{delete document.readyState;document.querySelector('main').innerHTML='<button>接受风险并访问</button>';});
    assert.equal(await check(),'wait');
    await setup('<div style="margin:900px 0 0 950px;width:300px">'+button+'</div>');
    assert.equal(await check('probe'),'ready');
    assert.ok(Number.isFinite((await check()).x));
    assert.equal(await check('fallback'),'clicked');
    assert.equal(await page.evaluate(()=>n),1);
    console.log('PASS ordinary duplicate disabled invisible near-match changed-url title loading listener offscreen');
  } finally {await browser.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
