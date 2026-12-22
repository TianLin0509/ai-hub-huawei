'use strict';
// Local browser regression only. All page requests are fulfilled offline.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const {ensureScript, SUPPORTED, SHIM} = require('../main/web-page-agent');
const prompt = '你是什么模型？';
const baseline = {count:0,lastHash:'',userCount:0,userKey:null,url:'https://example.test/app'};
const original = [SHIM,...['adapters','content'].map(n=>fs.readFileSync(path.join(__dirname,'..','core/web-roundtable/lite-vendor',n+'.js'),'utf8'))].join('\n;\n');
async function run() {
  let updated;
  await ensureScript({executeJavaScriptInIsolatedWorld:async (id,[{code}])=>{updated=code;return false;}});
  const browser = await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking']});
  try {
    const page = await browser.newPage({viewport:{width:1440,height:900}});
    await page.route('**/*', route=>route.fulfill({contentType:'text/html',body:'<main></main>'}));
    async function setup(html,old=false,url=baseline.url) {
      await page.goto(url);
      await page.evaluate(h=>{ document.querySelector('main').innerHTML=h;
        const now=Date.now(); window.advance=0; Date.now=()=>now+window.advance;
        window.sends=0;
        document.querySelector('button.send-button')?.addEventListener('click',()=>{
          window.sends++;
          document.querySelector('textarea').value='';
          document.querySelector('#conversation').innerHTML=document.querySelector('template').innerHTML;
        });
      },html);
      await page.evaluate(old ? original : updated);
    }
    const call = (type,id='a',provider='gemini',options={})=>page.evaluate(m=>window.__hubLiteShim.call(m),
      {type,provider,requestId:id,prompt,baseline,url:baseline.url,...options});
    const events = async ms=>page.evaluate(async t=>{
      window.advance+=t;
      document.body.classList.toggle('sample');
      await new Promise(r=>setTimeout(r,1080));
      return window.__hubLiteShim.drain();
    },ms);
    const html = '<article aria-label="You">'+prompt+'</article><article aria-label="Gemini" data-status="completed"><p>正文</p><pre><code>let a = 42;</code></pre><table><tr><th>甲</th></tr><tr><td>乙</td></tr></table></article>';
    const compose = '<div id="conversation"></div><textarea class="ql-editor" contenteditable="true"></textarea><button class="send-button">发送</button><template>'+html+'</template>';
    // Projection of the failed Qwen turn: two plain sibling panes, no message roles,
    // two whitespace changes. The markdown/action variants are offline fixtures.
    const qUrl='https://www.qianwen.com/chat/example';
    const qPrompt='核对三笔订单，编号1、2、1，金额12、25、12元，同编号只算最早的一笔。';
    const question='<div><div>'+qPrompt.replace('编号1','编号 1').replace('金额12','金额 12')+'</div></div>';
    const answer='<div><div class="qk-markdown qk-markdown-complete"><p>计入</p><pre>12+25</pre></div><button>复制</button></div>';
    const qRead=async (markup,opts={})=>{
      await setup(markup,false,qUrl);
      await page.evaluate(()=>document.querySelector('main').replaceWith(...document.querySelector('main').childNodes));
      return call('YZ_REREAD','q','qwen',{url:qUrl,prompt:qPrompt,baseline:{...baseline,url:qUrl},...opts});
    };
    const pair='<div>'+question+answer+'</div>';
    assert.equal((await qRead(pair)).ok,true,'Qwen pair without outer vendor wrappers');
    const qFinal=(await events(9200)).at(-1);
    assert.equal(qFinal.status,'done');
    assert.match(qFinal.text,/计入[\s\S]*12\+25/);
    assert.doesNotMatch(qFinal.text,/复制|订单/);
    assert.equal((await qRead('<div>'+question+'<div><p>计入</p><button aria-label="复制回答"></button></div></div>')).ok,true);
    assert.equal((await events(9200)).at(-1).text,'计入');
    for (const bad of ['<aside>'+pair+'</aside>',pair+pair,pair.replace('25','26'),
      '<div>'+answer+question+'</div>','<div>'+question+answer+'<div>下一轮提问</div></div>',
      '<div contenteditable="true">'+pair+'</div>',pair.replace('qk-markdown qk-markdown-complete','thinking-container'),
      '<div>'+question+answer+answer+'</div>']) assert.equal((await qRead(bad)).ok,false,bad);
    assert.equal((await qRead(pair,{baseline:{...baseline,userCount:1,count:1}})).ok,false);
    assert.equal((await qRead(pair.replace('25','26')+pair,{baseline:{...baseline,userCount:1,count:1}})).ok,true);
    assert.equal((await qRead(pair.replace(' qk-markdown-complete',''))).ok,true);
    assert.ok(!(await events(9500)).some(e=>e.status==='done'),'quiet markdown is not proof of completion');
    await page.evaluate(()=>document.querySelector('.qk-markdown p').append('后段'));
    assert.ok(!(await events(9000)).some(e=>e.status==='done'),'growth resets the timer');
    await page.evaluate(()=>document.querySelector('.qk-markdown').classList.add('qk-markdown-complete'));
    const qUpdated=(await events(9000)).at(-1);
    assert.equal(qUpdated.status,'done');
    assert.match(qUpdated.text,/后段/);
    console.log('Qwen paired panes, exact prompt, previous turn and negative cases ok');
    for (const old of [true,false]) {
      await setup(compose,old);
      const prep=await call('YZ_PREPARE');
      assert.equal(prep.ok,true,prep.error);
      const sent=await call('YZ_SEND','a','gemini',{baseline:prep.baseline});
      assert.equal(sent.ok,true,sent.error);
      const last=(await events(47000)).at(-1);
      assert.equal(last?.status,old?'attention':'done',JSON.stringify(last));
      if(old) assert.match(last.error,/结构可能已变化/);
      const retry=await call('YZ_REREAD','b');
      assert.equal(retry.ok,!old);
      assert.equal(await page.evaluate(()=>window.sends),1);
      console.log(old?'baseline':'candidate',last.status,'retry',retry.ok,'clicks=1');
    }
    for (const provider of SUPPORTED) {
      await setup(html.replace('aria-label="You"','data-role="user"').replace('aria-label="Gemini"','data-role="assistant"'));
      const result=await call('YZ_REREAD','a',provider);
      assert.equal(result.ok,true,provider+' '+result.error);
      const last=(await events(9200)).at(-1);
      assert.equal(last.status,'done',provider+' '+last.status);
      assert.match(last.text,/正文[\s\S]*let a = 42;[\s\S]*甲[\s\S]*乙/);
      assert.ok(last.layout.fingerprint);
      console.log(provider,'role+code+table ok');
    }
    await setup('<user-query><span class="query-text">'+prompt+'</span></user-query><model-response><model-thoughts>隐藏</model-thoughts><div class="markdown"><p>开始</p></div></model-response><button aria-label="停止生成">停止</button>');
    assert.equal((await call('YZ_REREAD')).ok,true);
    assert.ok(!(await events(18000)).some(e=>e.status==='done'));
    await page.evaluate(()=>{document.querySelector('button').remove();document.querySelector('p').append('结束');});
    assert.ok(!(await events(1000)).some(e=>e.status==='done'));
    assert.equal((await events(9000)).at(-1).text,'开始结束');
    await page.evaluate(()=>getSelection().selectAllChildren(document.querySelector('p')));
    assert.equal((await call('YZ_REREAD','manual','gemini',{copyAnswer:true})).copied,'开始结束');
    await page.evaluate(()=>history.pushState({},'', '/app/other'));
    assert.equal((await call('YZ_REREAD','other','gemini',{url:'https://example.test/app/original'})).ok,false);
    await setup(html+'<article aria-label="You">后来又问了别的问题</article>');
    assert.equal((await call('YZ_REREAD')).ok,false);
    await setup(html.replace('data-status="completed"',''));
    assert.equal((await call('YZ_REREAD')).ok,true);
    assert.ok(!(await events(9000)).some(e=>e.status==='done'));
    const failed=(await events(47000)).at(-1);
    assert.equal(failed.status,'attention');
    assert.ok(failed.layout.structure.includes('main>article>p'));
    assert.doesNotMatch(JSON.stringify(failed.layout),/正文|Gemini|模型|let a/);
    await setup('<user-query>'+prompt+'</user-query>'
      + '<response-container data-status="completed">正文<model-thoughts>隐藏</model-thoughts><button>复制</button></response-container>'
      + '<div data-message-role="assistant" style="height:10px"> &nbsp; </div>'
      + '<article aria-label="Gemini" style="height:10px"></article>');
    assert.equal((await call('YZ_REREAD')).ok,true);
    const direct=(await events(9200)).at(-1);
    assert.equal(direct.status,'done');
    assert.equal(direct.text,'正文');
    console.log('direct text, empty role and accessible slots ok');
    await setup('<section><response-container>前轮</response-container><message-actions><button aria-label="Copy">复制</button></message-actions></section>'
      + '<user-query>'+prompt+'</user-query><section id="current"><response-container>未完</response-container></section>');
    assert.equal((await call('YZ_REREAD')).ok,true);
    assert.ok(!(await events(9200)).some(e=>e.status==='done'));
    await page.evaluate(()=>{
      document.querySelector('#current response-container').textContent='补齐后的回答';
      document.querySelector('#current').insertAdjacentHTML('beforeend','<message-actions><button aria-label="Copy">复制</button></message-actions>');
    });
    await events(100);
    const completed=(await events(3100)).at(-1);
    assert.equal(completed?.status,'done');
    assert.equal(completed.text,'补齐后的回答');
    console.log('prior toolbar ignored, current sibling toolbar accepted');
    await setup('<user-query>'+prompt+'</user-query><model-response data-status="completed">思考中</model-response>');
    await call('YZ_REREAD');
    assert.ok(!(await events(14000)).some(e=>e.status==='done' || e.text));
    await setup(html.replace('data-status="completed"','aria-busy="true"'));
    await call('YZ_REREAD');
    assert.ok(!(await events(130000)).some(e=>e.status==='done'||e.status==='attention'));
    await page.evaluate(()=>document.querySelector('[aria-busy]').removeAttribute('aria-busy'));
    assert.ok(!(await events(1)).some(e=>e.status==='attention'||e.status==='done'));
    assert.equal((await events(3000)).at(-1).status,'done');
    await setup('<textarea aria-label="输入消息">保留草稿</textarea><button class="send-button">发送</button>');
    assert.equal((await call('YZ_PREPARE')).code,'PAGE_DRAFT');
    const box='<textarea name="prompt"></textarea>';
    await setup(box);
    const target={url:'',fresh:true};
    assert.ok((await call('YZ_PREPARE','a','chatgpt',{target})).fresh);
    await page.evaluate(()=>{history.pushState({},'', '/c/old');document.body.insertAdjacentHTML('afterbegin','<article data-role="user">旧提问</article>');});
    assert.match((await call('YZ_PREPARE','a','chatgpt',{target})).error,/对话已切换/);
    assert.equal((await call('YZ_PREPARE','a','chatgpt',{target:{url:'https://example.test/c/old'}})).ok,true);
    for (const old of [true,false]) {
      await setup(box,old);
      await page.fill('textarea',prompt);
      const prep=await call('YZ_PREPARE','a','chatgpt');
      assert.equal(prep.ok,old);
      if (!old) {
        assert.equal(prep.code,'PAGE_DRAFT');
        assert.equal(prep.question,undefined);
        assert.equal((await call('YZ_SEND','a','chatgpt')).code,'PAGE_DRAFT');
      }
      assert.equal(await page.inputValue('textarea'),prompt);
    }
    for (const change of ['none','edit','replace','navigate']) {
      await setup(box);
      const pending=call('YZ_SEND','a','chatgpt');
      await page.waitForFunction(()=>document.querySelector('textarea').value.length);
      await call('YZ_STOP','a','chatgpt');
      assert.equal((await pending).status,'stopped');
      if (change==='edit') { await page.fill('textarea','手工输入'); await page.fill('textarea',prompt); }
      if (change==='replace') await page.evaluate(()=>{const t=document.querySelector('textarea');t.replaceWith(t.cloneNode(true));});
      if (change==='navigate') await page.evaluate(()=>history.pushState({},'', '/another'));
      const next=await call('YZ_PREPARE','b','chatgpt',{prompt:'追问',stale:[prompt]});
      assert.equal(next.ok,change==='none',change);
      assert.equal(await page.inputValue('textarea'),change==='none'?'':prompt);
    }
    await setup(box+'<button data-testid="send-button">Send</button>');
    await call('YZ_SEND','a','chatgpt');
    assert.equal((await call('YZ_PREPARE','b','chatgpt',{prompt:'追问',stale:[prompt]})).code,'PAGE_DRAFT');
    assert.equal(await page.inputValue('textarea'),prompt);
    await page.goto(baseline.url);
    await page.evaluate(()=>{window.module={exports:{}};window.require=()=>({litePageUrl:()=>'',createActivityTracker:()=>({})});});
    await page.addScriptTag({path:path.join(__dirname,'../renderer/web-sessions-ui.js')});
    await page.evaluate(()=>{
    const handlers={},events=[];
    document.body.insertAdjacentHTML('beforeend', `
      <div id="new-session-menu" role="dialog" aria-modal="true" style="display:none"></div>
      <div id="preview-quick-open" style="display:none"><section class="preview-quick-open-dialog" role="dialog" aria-modal="true"></section></div>
      <div id="search-modal" role="dialog" aria-modal="true" style="display:none">查找会话</div>`);
    document.body.insertAdjacentHTML('beforeend','<div id="web-roundtable-panel"><article data-wrt-job-id="job"></article></div>');
    const table = ok=>({ok:true,tables:[{id:'rt',rounds:[{jobs:[{id:'job',member:'web',status:ok?'done':'attention',recoveryRequired:!ok,allowSelection:!ok,updatedAt:99}]}]}]});
    let current=table(true);
    const rt={state:()=>current,isOpen:()=>true,activeTableId:()=>'rt',close:()=>events.push('closed')};
    window.events=events;
    const ipcRenderer={on:(k,fn)=>{handlers[k]=fn;},send(){},invoke:async(k,p)=>{
      if(k==='web-roundtable:reread'){events.push(p);return table(true)}
      return {ok:true,items:[{id:'web',siteName:'Gemini',displayTitle:'Gemini',site:'gemini',roundtableId:'rt'}],sites:[]}
    }};
    window.web=module.exports.createWebSessionsUi({document,window,ipcRenderer,getRoundtableUi:()=>rt,showToast:m=>events.push(m),openRoundtable:opts=>events.push(opts)});
    window.testEvent=async()=>{
      const progress=table(true);
      Object.assign(progress.tables[0].rounds[0].jobs[0],{status:'sent',reextracting:true});
      handlers['web-roundtable:changed'](null,progress);
      current=table(false);
      await new Promise(r=>setTimeout(r,80));
      handlers['web-roundtable:changed'](null,current);
    };
    window.repeat=()=>handlers['web-roundtable:changed'](null,current);
    });
    assert.equal(await page.locator('[aria-modal="true"]').count(),3);
    await page.evaluate(()=>{document.querySelector('#search-modal').style.display='block';return window.testEvent();});
    assert.deepEqual(await page.evaluate(()=>window.events),[], 'visible dialog must block navigation');
    await page.evaluate(()=>{document.querySelector('#search-modal').style.display='none';return window.testEvent();});
    const button=page.getByRole('button',{name:'复制回答进圆桌',exact:true});
    await button.waitFor({timeout:2500});

    await button.click({timeout:2500});
    await page.evaluate(()=>window.repeat());
    const actions=await page.evaluate(()=>window.events);
    assert.equal(actions.filter(e=>e==='closed').length,1);
    assert.equal(actions[0],'closed');assert.deepEqual(actions.find(e=>e.copyAnswer),{tableId:'rt',jobId:'job',copyAnswer:true});
    assert.equal(actions.at(-1).tableId,'rt');

    console.log('busy, late text, selection, URL, other turn, draft, fast failure push ok');
  } finally { await browser.close(); }
}
run().catch(e=>{console.error(e);process.exitCode=1;});
