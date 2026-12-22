'use strict';
// 本机假网页：按三家网站的真实结构收提问、逐段出回答，给圆桌真界面用例走「发问 → 答完」整条链路。
// 不联网、不用任何账号；回答文字由调用方给。
const SITES = {
  deepseek: { input: '<textarea id="chat-input" placeholder="问问 DeepSeek"></textarea>', send: '<button data-testid="send-button">发</button>', user: '<div class="ds-message" data-role="user"><div class="fbb737a4">$</div></div>', answer: '<div class="ds-message" data-role="assistant"><div class="ds-markdown">$</div></div>' },
  chatgpt: { input: '<div id="prompt-textarea" class="ProseMirror" contenteditable="true"></div>', send: '<button aria-label="Send message">发</button>', user: '<li data-message-role="user"><div data-user-message-copy>$</div></li>', answer: '<li data-message-role="assistant" data-assistant-content-started><div data-assistant-markdown data-assistant-markdown-root>$</div></li>' },
  gemini: { input: '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>', send: '<button class="send-button" aria-label="Send message">发</button>', user: '<user-query><div class="query-text">$</div></user-query>', answer: '<model-response><message-content><div class="markdown">$</div></message-content></model-response>' },
};
function page(site, paragraphs) {
  const s = SITES[site] || SITES.deepseek;
  return `<!doctype html><html><head><meta charset="utf-8"><title>本机假网页</title></head><body><main id="log"></main><form onsubmit="return false">${s.input}${s.send}</form><script>
const S=${JSON.stringify(s)},P=${JSON.stringify(paragraphs)},log=document.getElementById('log'),box=document.querySelector('textarea,[contenteditable]'),btn=document.querySelector('form button');
const add=(tpl,html)=>{const d=document.createElement('div');d.innerHTML=tpl.replace('$',()=>html);const e=d.firstElementChild;log.append(e);return e;};
btn.onclick=()=>{const q=('value' in box?box.value:box.innerText).trim();if(!q)return;const t=document.createElement('i');t.textContent=q;add(S.user,t.innerHTML);
 if('value' in box)box.value='';else box.innerHTML='';box.dispatchEvent(new Event('input',{bubbles:true}));
 const a=add(S.answer,''),body=a.querySelector('.ds-markdown,[data-assistant-markdown],.markdown');a.setAttribute('aria-busy','true');window.asked=(window.asked||0)+1;
 let i=0;const step=()=>{if(i<P.length){body.insertAdjacentHTML('beforeend',P[i++]);setTimeout(step,250);return;}
  a.removeAttribute('aria-busy');a.setAttribute('data-status','completed');a.setAttribute('data-message-complete','');a.insertAdjacentHTML('beforeend','<div class="message-actions"><button aria-label="Copy">Copy</button></div>');};setTimeout(step,300);};
</script></body></html>`;
}
module.exports = { page, SITES: Object.keys(SITES) };
