'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { ensureScript } = require('../main/web-page-agent');

// Exercise the injected readers with the actual six adapters and no live account.
async function readers(location={origin:'https://example.test',pathname:'/'}) {
  let source;
  await ensureScript({executeJavaScriptInIsolatedWorld: async (_, [{code}]) => { source=code; return false; }});
  const nodes = [];
  const document = { addEventListener(){}, getElementById:()=>null, querySelectorAll: s => nodes.filter(n => n.matches(s)) };
  const env = {document, location, addEventListener(){},
    getComputedStyle:()=>({visibility:'visible'}), Node:{DOCUMENT_POSITION_FOLLOWING:4,TEXT_NODE:3,ELEMENT_NODE:1}};
  const hook = 'function adapt(job) {';
  assert.ok(source.includes(hook));
  vm.runInNewContext(source.replace(hook, 'globalThis.readers={adapt,answers,answerText,marker:(c,el)=>completionMarker(c,el)};'+hook),env);
  function add(selector, text, label='') {
    const n = {textContent:text,isConnected:true, getClientRects:()=>[{}],
      getAttribute:k=>k==='aria-label'?label:null, hasAttribute:()=>false,
      querySelector:()=>null,querySelectorAll:()=>[],cloneNode:()=>n,contains:o=>o===n,
      matches:s=>s.split(',').includes(selector), closest:s=>n.matches(s)?n:null,
      compareDocumentPosition:o=>nodes.indexOf(o)>nodes.indexOf(n)?4:2};
    nodes.push(n);
    return n;
  }
  return {add, ...env.readers, adapters:env.YuanzhuoAdapters};
}

test('Qwen without message roles: only accept the adjacent prompt, never a different order number', async () => {
  const {add,adapt,adapters}=await readers(new URL('https://www.qianwen.com/chat/example'));
  const user=add('div','核对编号 1、2、1。');
  Object.assign(user,{nodeType:1,tagName:'DIV',childNodes:[{nodeType:3,textContent:user.textContent}]});
  const reply=add('.qk-markdown','结果');
  Object.assign(reply,{previousElementSibling:user,parentElement:{closest:()=>null,contains:()=>true}});
  const sample=prompt=>adapt({config:adapters.qwen,prompt}).reply;
  assert.equal(sample('核对编号1、2、1。'),reply);
  assert.equal(sample('核对编号1、2、3。'),null);
  reply.nextElementSibling=add('div','下一条提问');
  assert.equal(sample('核对编号1、2、1。'),null);
});

test('empty role and accessible placeholders cannot displace a populated reply', async () => {
  const {add,answers,adapters} = await readers();
  add('[data-role="user"]','你是什么模型？');
  const reply=add('[data-role="assistant"]','正文');
  const empty=add('[data-message-role="assistant"]',' \u200b\u00a0');
  add('article[aria-label]','\n','Gemini');
  for(const site of ['gemini','deepseek','kimi','qwen','doubao','chatgpt'])
    assert.equal(answers(adapters[site]).at(-1),reply,site);
  empty.textContent='新回答';
  assert.equal(answers(adapters.gemini).at(-1),empty);
});

test('a supplemental response with direct text needs no markdown wrapper', async () => {
  const {add,adapt,adapters,answerText} = await readers();
  add('user-query','你是什么模型？');
  const reply=add('response-container','正文');
  const job={config:adapters.gemini,prompt:'你是什么模型？'};
  assert.equal(adapt(job).reply,reply);
  assert.equal(answerText(reply,job.config),'正文');
});

test('an old copy action cannot finalize a new response after the site changes its markup', async () => {
  const {add,adapters,marker} = await readers();
  const old=add('response-container','旧回答');
  const copy=add('.response-footer.complete','复制');
  add('user-query','你是什么模型？');
  const latest=add('response-container','未完成');
  const root={contains:()=>true,querySelectorAll:s=>s==='.response-footer.complete'?[copy]:[]};
  latest.parentElement=root;
  const c={...adapters.gemini,base:adapters.gemini,hubIdle:3000};
  assert.equal(marker(c,latest),false);
  // Even if the older reply was virtualized away, its toolbar precedes this question.
  old.textContent='';
  assert.equal(marker(c,latest),false);
  const button=add('.response-footer.complete','复制');
  latest.parentElement={contains:n=>n===latest||n===button,
    querySelectorAll:s=>s==='.response-footer.complete'?[button]:[],parentElement:root};
  assert.equal(marker(c,latest),true);
});
