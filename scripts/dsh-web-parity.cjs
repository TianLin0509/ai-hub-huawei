'use strict';
const fs=require('node:fs'), path=require('node:path'), os=require('node:os'),http=require('node:http'), cp=require('node:child_process');
const {setTimeout:sleep}=require('node:timers/promises');
const {chromium}=require(process.argv[3]);
const temp=fs.realpathSync(os.tmpdir()), home=fs.mkdtempSync(path.join(temp,'dsh-web-check-'));
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(SystemRoot|ComSpec|windir|Path|PATHEXT|SystemDrive|ProgramFiles|NUMBER_OF_PROCESSORS)$/i.test(k)));
for(const k of ['HOME','USERPROFILE','TEMP','TMP'])env[k]=home;
for(const k of ['APPDATA','LOCALAPPDATA','DSH_HOME']){env[k]=path.join(home,k);fs.mkdirSync(env[k])}
env.PARITY_TEST_KEY='mock';
const session=path.join(home,'project');fs.mkdirSync(session);
const requests=[];
const model=http.createServer(async(req,res)=>{
 let raw='';for await(const b of req)raw+=b;
 if(!req.url.includes('chat/completions'))return res.end('{"data":[]}');
 const j=JSON.parse(raw), last=j.messages.at(-1);
 const tool=j.tools?.find(t=>t.function.name.endsWith('webtest_check'))?.function.name;
 const returned=last.role==='tool' && JSON.stringify(last.content).includes('ACK_webtest');
 requests.push({tool:!!tool,returned});
 res.writeHead(200,{'content-type':'text/event-stream'});
 const write=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'test',model:'mock-1',choices:[{index:0,delta,finish_reason}]})+'\n\n');
 if(tool && last.role==='user'){
 write({role:'assistant',tool_calls:[{index:0,id:'tool'+requests.length,type:'function',function:{name:tool,arguments:'{}'}}]});write({},'tool_calls');
 }else{write({role:'assistant',content:'PARITY_OK_'+requests.length});write({},'stop')}
 res.end('data: [DONE]\n\n');
});
let proc, browser,raw='',page,stage='launch';
(async()=>{
 await new Promise(r=>model.listen(0,'127.0.0.1',r));
 const baseURL='http://127.0.0.1:'+model.address().port+'/v1';
 const patch=path.join(env.DSH_HOME,'cordis.patch.yml');
 const config=[...['desktop-product-telemetry','product-analytics','session-title-llm'].map(id=>({id,disabled:true})),
 {id:'llm-pi-ai',config:{providers:{'parity-test':{api:'openai-completions',baseURL,apiKeyEnv:'PARITY_TEST_KEY',models:[{id:'mock-1',contextWindow:128000,maxTokens:4096}]}}}},
 {id:'agent-default-model',config:{provider:'parity-test',model:'mock-1'}}];
 fs.writeFileSync(patch,JSON.stringify(config));
 const port=await new Promise(r=>{const s=http.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p))})});
 proc=cp.spawn(process.execPath,[process.argv[2],'--profile','web','--no-open','--port',String(port)],{cwd:session,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
 for(const s of [proc.stdout,proc.stderr])s.on('data',b=>raw+=b);
 const re=new RegExp('http://(?:127[.]0[.]0[.]1|localhost):'+port+'[^\\s]*');
 for(let i=0;i<180&&!re.test(raw)&&proc.exitCode===null;i++)await sleep(150);
 const url=raw.match(re)?.[0];
 if(!url) throw Error('no web url');
 browser=await chromium.launch({channel:'msedge',headless:true,env,args:['--disable-background-networking','--disable-sync','--no-first-run']});
 page=await browser.newPage({viewport:{width:1440,height:900},locale:'en-US'});
 await page.route('**/*',r=>new URL(r.request().url()).origin===new URL(url).origin?r.continue():r.abort());
 await page.goto(url);await sleep(2700);
 page.setDefaultTimeout(15000);
 const click=async text=>{stage=text;await page.getByText(text,{exact:true}).last().click();await sleep(700)};
 await click('Continue');
 await click('Default workspace');
 await page.keyboard.press('Escape');
 const send=async text=>{
  const count=requests.length;const box=page.locator('[contenteditable=true]').last();
  await box.fill(text);
  await page.getByRole('button',{name:'Send message',exact:true}).click();
  for(let i=0;i<40;++i){await sleep(200);if(requests.length>count && (await page.locator('body').innerText()).includes('PARITY_OK_'+requests.length))break}
  console.log('model',JSON.stringify(requests));
 };
 await send('check one');
 const optional=async name=>{if(await page.getByText(name,{exact:true}).count()){await click(name);return true}return false};

 stage='plugins';
 await page.getByRole('button',{name:'Plugins',exact:true}).click();
 await optional('Installed');
 await optional('Experimental plugins');
 stage='connectors';
 await page.getByText('Connectors',{exact:true}).last().waitFor();
 await click('Connectors');
 const sw=page.locator('button[role=switch]:visible,[role=switch]:visible');
 if(await sw.count()===1)await sw.click();else await optional('Enable');
 await sleep(2700);
 const byName=name=>page.getByRole('button',{name,exact:true});
 stage='add';
 await byName('Add MCP server').click();await sleep(400);
 if(!await page.locator('input:visible:not([type=checkbox]):not([placeholder^="Search"])').count())await click('Add MCP server');
 await optional('Local command');
 const fields=page.locator('input:visible:not([type=checkbox]):not([placeholder^="Search"])');

 stage='fields';
 await fields.nth(0).fill('webtest');await fields.nth(1).fill(process.execPath);
 for(const arg of [path.join(__dirname,'dsh-parity.cjs'),'--fixture',path.join(home,'audit'),'webtest']){
   await click('Add argument');await fields.nth(-2).fill(arg);
 }
 await click('Save');
 await page.getByRole('checkbox').last().check();await click('Save and run');await sleep(900);
 const audit=enabled=>{
   const {servers,issues}=require('../core/dsh-native-mcp').readNativeMcp(env.DSH_HOME);
   const entry=servers.get('webtest');
   console.log('reader',servers.size,entry?.source,entry?.enabled,'issues',issues.length);
   if(issues.length || servers.size!==1 || entry?.enabled!==enabled ||
     entry.source!=='web' || entry.options.command!==process.execPath)throw Error('native read mismatch');
   console.log('audit',fs.existsSync(path.join(home,'audit'))?fs.readFileSync(path.join(home,'audit'),'utf8'):'none');
   for(const prefix of ['', 'profiles/web','profiles/desktop']){
     const file=path.join(env.DSH_HOME,prefix,'cordis.patch.yml');
     if(!fs.existsSync(file))continue;
     const lines=fs.readFileSync(file,'utf8').split(/\r?\n/).filter(line=>
       /^\s*(?:- )?(?:insert|disabled|id|name|serverName|transport|config):\s*['"]?(?:webtest|mcp-server-webtest|@deepseek-ai\/dsh-mcp-manager\/server|true|false|stdio)?['"]?\s*$/.test(line));
     console.log('fixture rows',prefix||'global',JSON.stringify(lines.slice(-14)));
   }
 };
 audit(true);await click('check one');await send('check two');audit(true);
 await byName('Plugins').click();await sleep(1200);
 await page.getByRole('switch',{name:'Enable webtest'}).click();await sleep(450);
 await click('check one');await send('check three');audit(false);
 const events=fs.readFileSync(path.join(home,'audit'),'utf8').trim().split('\n');
 if(requests.length!==4||requests[0].tool||!requests[1].tool||!requests[2].returned||requests[3].tool||events.filter(x=>x==='webtest:call').length!==1)throw Error('unexpected tool lifecycle');
 await page.getByText('PARITY_OK_4',{exact:true}).waitFor();
 console.log('PASS web lifecycle');
})().catch(async e=>{
 process.exitCode=1;
 console.log('Web parity failed',e.name,'after',requests.length,'model requests');
 // Only report counts for known controls. Do not record arbitrary DOM text.
 const controls=page?await page.evaluate(()=>['Plugins','Connectors','Installed','Experimental plugins','Add MCP server','Local command','Save','Save and run','MCP','插件','连接器','添加 MCP 服务器'].map(label=>
   [...document.querySelectorAll('button,[role=button],[role=tab],label')].filter(n=>n.offsetWidth&&[n.innerText?.trim(),n.getAttribute('aria-label')].includes(label)).length)).catch(()=>[]):[];
 console.log('web-stage',JSON.stringify({stage,controls}));
}).finally(async()=>{
 await browser?.close();if(proc&&proc.exitCode===null)cp.spawnSync('taskkill.exe',['/pid',String(proc.pid),'/t','/f'],{windowsHide:true});
 model.close();model.closeAllConnections();await sleep(700);
 if(path.dirname(home)===temp&&fs.realpathSync(home)===home&&path.basename(home).startsWith('dsh-web-check-'))fs.rmSync(home,{recursive:true,maxRetries:5,retryDelay:500});
});
