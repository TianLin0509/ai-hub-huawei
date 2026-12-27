'use strict';
// Offline DOM regression. Rebuild two consecutive turns using public controls;
// no accounts, network, OS clipboard, or saved user messages are needed.
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const {ensureScript,SUPPORTED} = require('../main/web-page-agent');
const fold = require('../core/web-roundtable/collapse-sidebar');
async function run() {
  let script;
  await ensureScript({executeJavaScriptInIsolatedWorld:async (_, [{code}])=>{script=code;return false;}});
  const browser = await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking']});
  try {
    const page = await browser.newPage();
    await page.route('**/*', r=>r.fulfill({contentType:'text/html',body:'<main></main>'}));
    const prompt = '请依次核对各方回答。\n' + '先比较启动耗时、失败次数和重开后的结果。\n'.repeat(120);
    const text = prompt.slice(0,1975)+'再总结。';
    assert.equal(text.length,1979);
    const url = 'https://example.test/c/second';
    const base = {count:1,userKey:'old',userCount:1,url,lastHash:'prior'};
    const answer = '第一轮最终立场\n先检查样本，再给出结论。';
    const user = '<li data-message-role="user" id="old">上轮问题</li><li data-message-role="assistant"><p>上一轮</p></li>';
    const job = {type:'YZ_REREAD',provider:'chatgpt',url,prompt:text,requestId:'next',baseline:base};
    const turn = (q, key='new') => '<li data-message-role="user" id="'+key+'"><div class="whitespace-pre-wrap">'+q.slice(0,12)+'</div><div class="whitespace-pre-wrap">'+q.slice(12)+'</div></li>';
    const reply = '<li data-message-role="assistant" data-message-complete><div class="markdown"><p>第一轮最终立场</p><p>先检查样本，再给出结论。</p></div><button aria-label="复制回答">复制</button></li>';
    const setup = async (html,u=url)=>{
      await page.goto(u);
      await page.evaluate(h=>{document.querySelector('main').innerHTML=h;},html);
      await page.evaluate(script);
    };
    const call = m=>page.evaluate(x=>globalThis.__hubLiteShim.call(x),m);
    const peek = m=>page.evaluate(x=>globalThis.__hubLiteShim.previewReply(x),m);
    await setup(user+turn(text)+reply);
    const result=await call(job);
    assert.equal(result.ok,true,JSON.stringify(result));
    await page.waitForFunction(() => {
      const events = window.events ||= [];
      events.push(...__hubLiteShim.drain());
      return events.some(e=>['done','attention'].includes(e.status));
    },null,{timeout:12000});
    const received=await page.evaluate(()=>window.events);
    assert.ok(received.some(e=>e.status==='done' && e.text.includes('第一轮最终立场')),JSON.stringify(received.map(e=>e.status)));
    console.log('PASS 1979 / 2+2 / 1 body');
    const modified = reply.replace('class="markdown"','class="new-layout"')
      .replace('</div>','<p style="display:none">旧回答</p><p style="visibility:hidden">旧草稿</p><span class="hide">旧选项</span></div>');
    const css = '<style>.hide{display:none}</style>';
    await setup(css+user+turn(text)+modified);
    assert.equal((await peek(job)).text,answer);
    assert.equal((await call({...job,requestId:'changedBody'})).ok,true);
    await page.waitForFunction(() => {
      const events = window.events ||= [];
      events.push(...__hubLiteShim.drain());
      return events.some(e=>['done','attention'].includes(e.status));
    },null,{timeout:12000});
    const completed=await page.evaluate(()=>window.events.find(e=>e.status==='done')?.text);
    assert.ok(completed?.includes('第一轮最终立场') && !/复制|旧/.test(completed),completed);
    await setup(user+turn(text).replace('</li>','<p>取消上述要求</p></li>')+reply);
    assert.equal((await call(job)).code,'NOT_OWNED');
    assert.ok((await peek(job)).question.endsWith('取消上述要求'));
    console.log('PASS changed markup with completion and copy control');
    const other=text.slice(0,-4)+'请取消。';
    await setup(user+turn(other)+reply);
    assert.equal((await call(job)).code,'NOT_OWNED');
    const manual=await peek(job);
    assert.ok(manual.mismatch && manual.question.endsWith('请取消。'));
    assert.equal(manual.text,answer);
    await page.evaluate(()=>{document.querySelector('button').setAttribute('data-clipboard-text', '第一轮最终立场\n先检查样本，再给出结论。');});
    assert.equal((await peek(job)).source,'copy');
    await page.evaluate(()=>{document.querySelector('button').setAttribute('data-clipboard-text', '不要读这段');});
    assert.equal((await peek(job)).text,answer);
    await page.evaluate(()=>{const s=getSelection();s.selectAllChildren(document.querySelector('li:last-child p:last-child'));});
    assert.equal((await peek(job)).source,'selection');
    await page.evaluate(()=>history.pushState({},'', '/c/changed'));
    assert.equal((await peek(job)).reason,'page');
    await setup(user+turn(other)+reply.replace('data-message-complete','aria-busy="true"'));
    assert.equal((await peek(job)).reason,'busy');
    await setup(user+turn(other)+reply+turn('后来的问题','newer')+reply);
    assert.equal((await peek(job)).reason,'changed');
    await setup(user+turn(other)+reply.replace('class="markdown"','class="new-layout"')+'<aside>历史记录</aside>');
    assert.equal((await peek(job)).text,answer);
    await setup(user+turn(other)+'<article>未知结构</article>');
    assert.ok(!(await peek(job)).text);
    for (const provider of SUPPORTED) {
      const u='https://example.test/'+({gemini:'app/',kimi:'chat/',chatgpt:'c/',deepseek:'a/chat/s/',doubao:'chat/',qwen:'chat/'}[provider])+'1234567890';
      const html='<aside style="width:240px;height:500px"><button aria-label="收起侧边栏">←</button></aside><article data-role="user">问题</article><article data-role="assistant"><div class="thinking-container">思考中</div><p>结论</p><button>工具栏</button></article>';
      await setup(html,u);
      const found=await peek({provider,baseline:{count:0,userCount:0},url:u});
      assert.equal(found.text,'结论',provider+':'+JSON.stringify(found));
      await page.evaluate(()=>{window.hits=0;document.querySelector('aside button').onclick=()=>window.hits++;});
      await page.evaluate(fold,provider);
      await page.evaluate(fold,provider);
      assert.equal(await page.evaluate(()=>window.hits),1);
      console.log('PASS preview, clean body and one-time fold',provider);
    }
    await setup('<aside style="width:240px;height:500px"><button aria-label="展开侧边栏" onclick="window.bad=true">展开</button></aside>');
    await page.evaluate(fold,'chatgpt');
    assert.ok(!await page.evaluate(()=>window.bad));
    console.log('PASS no stale auto-adoption, no opening folded navigation');
  } finally {await browser.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
