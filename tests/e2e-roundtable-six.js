'use strict';
// Local fixtures only. Run the repository CLI with an empty environment and replay
// its UTF-8 assistant frame inside synthetic long, structured browser responses.
const assert=require('node:assert/strict');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const {chromium}=require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const {SUPPORTED,ensureScript}=require('../main/web-page-agent');
const url='http://127.0.0.1:18080/app/offline';
function fixtureReply(prompt) {
  const cli=spawnSync(process.execPath,[path.join(__dirname,'fixtures/claude-stream.js')],{
    windowsHide:true,env:{},timeout:5000,encoding:'utf8',
    input:JSON.stringify({type:'user',message:{role:'user',content:prompt}})+'\n',
  });
  assert.equal(cli.status,0);
  const frames=cli.stdout.trim().split('\n').map(line=>JSON.parse(line));
  return frames.find(f=>f.type==='assistant').message.content[0].text;
}

async function repeatedPrompt(browser) {
  const page=await browser.newPage();
  await page.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<main></main>'}));
  await page.clock.install();
  const row=text=>'<section><article data-role="user">继续</article><article data-role="assistant" data-status="completed">'+text+'</article></section>';
  const setup=async html=>{
    await page.goto(url);
    await page.evaluate(s=>{document.querySelector('main').innerHTML=s;},html);
    await ensureScript({executeJavaScriptInIsolatedWorld:(_,[{code}])=>page.evaluate(code)});
  };
  const read=anchor=>page.evaluate(m=>__hubLiteShim.call(m),{type:'YZ_REREAD',requestId:'repeated',provider:'deepseek',
    prompt:'继续',url,anchor,baseline:{count:1,userCount:1,lastHash:'',userKey:null,url}});
  const drain=async ms=>{await page.clock.fastForward(ms);return page.evaluate(()=>__hubLiteShim.drain());};
  try {
    await setup(row('上一轮答案')+row('本轮答案'));
    assert.ok((await read()).ok);
    const anchor=(await drain(1000)).find(e=>e.anchor)?.anchor;
    assert.ok(anchor && !anchor.key && anchor.userCount===2);
    await page.evaluate(()=>document.querySelector('section:last-child').remove());
    const rollback=[...await drain(3000),...await drain(10000)];
    assert.ok(rollback.some(e=>e.status==='attention'));
    assert.ok(!rollback.some(e=>e.status==='done'||e.text?.includes('上一轮答案')));
    await setup(row('上一轮答案'));
    const refresh=await read(anchor);
    assert.equal(refresh.code,'NOT_OWNED');
    assert.deepEqual([...await drain(3000),...await drain(10000)],[]);
    console.log('repeated prompt: rollback attention; reload NOT_OWNED; stale completions 0');
  } finally {await page.close();}
}

async function exercise(browser,provider) {
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  await page.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<main></main>'}));
  await page.clock.install();
  await page.goto(url);
  await ensureScript({executeJavaScriptInIsolatedWorld:(_,[{code}])=>page.evaluate(code)});
  const advance=async ms=>{
    await page.clock.fastForward(ms);
    return page.evaluate(()=>__hubLiteShim.drain());
  };
  const failures=[];
  const check=(value,name)=>{if(!value)failures.push(name);};
  const first='请说明小区吞吐量的统计口径。';
  const prompts=[first,'请给出小区平均吞吐量、边缘吞吐量的计算例子。','请给出表格和计算代码。'];
  const lines='先固定用户集合，再按相同时间窗统计。'.repeat(650);
  const payload=lines+'<table><tr><th>统计量</th></tr><tr><td>吞吐量</td></tr></table><pre><code class="language-js">const bits = 1024;</code></pre>';
  for(let i=0;i<3;i++){
    const prompt=prompts[i], tag=fixtureReply(prompt);
    const gemini=provider==='gemini';
    const body=i===0?'按相同窗口统计。':payload;
    const answer=gemini?'<model-response><model-thoughts>私有推理</model-thoughts><message-content><p>'+body+tag+'</p></message-content></model-response>':
      '<article data-role="assistant">'+body+tag+'</article>';
    const count=await page.evaluate(({prompt,answer,i,gemini})=>{
      const root=document.querySelector('main');
      const n=root.children.length;
      root.insertAdjacentHTML('beforeend','<section>'+(gemini?'<user-query>'+prompt+'</user-query>':'<article data-role="user">'+prompt+'</article>')+answer+'</section>');
      window.reply=root.lastElementChild.lastElementChild;
      if(i===1)reply.setAttribute('aria-busy','true');
      if(i===2)reply.setAttribute('data-status','completed');
      return n;
    },{prompt,answer,i,gemini});
    const result=await page.evaluate(m=>__hubLiteShim.call(m),{type:'YZ_REREAD',requestId:String(i),provider,prompt,url,
      baseline:{count,userCount:count,lastHash:'',userKey:null,url}});
    check(result.ok,'ownership '+i);
    const initial=await advance(1200);
    check(initial.some(e=>e.text?.includes(tag)),'read '+i);
    if(i===0) {
      const e=(await advance(48000)).at(-1);
      check(e?.status==='attention' && e.text?.includes(tag) && e.error,'missing completion signal');
    } else {
      if(i===1) {
        check(!(await advance(130000)).some(e=>['done','attention'].includes(e.status)),'paused');
        await page.evaluate(()=>{
          document.querySelector('main').firstElementChild.remove();
          reply.removeAttribute('aria-busy');
          reply.insertAdjacentHTML('beforeend','<p>补齐尾行</p>');
        });
        await advance(1500);
      } else {
        await page.evaluate(()=>reply.remove());
        check(!(await advance(11000)).some(e=>e.status==='done'),'detached');
        await page.evaluate(()=>document.querySelector('section:last-child').append(reply));
        await advance(1200);
      }
      const end=(await advance(10000)).at(-1);
      check(end?.status==='done','finished '+i);
      check(end?.text?.includes(lines) && end.text.includes('| 统计量 |') && end.text.includes('const bits = 1024;') &&
        !end.text.includes('私有推理') && (i!==1||end.text.includes('补齐尾行')),'full text '+i);
    }
  }
  await page.close();
  console.log(provider,failures.length?failures.join(', '):'PASS 3 rounds');
  return failures.length;
}
(async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking']});
  try {
    await repeatedPrompt(browser);
    let failed=0;
    for(let i=0;i<SUPPORTED.length;i+=3){
      const group=await Promise.all(SUPPORTED.slice(i,i+3).map(p=>exercise(browser,p)));
      failed+=group.reduce((a,b)=>a+b,0);
    }
    assert.equal(failed,0);
  } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
