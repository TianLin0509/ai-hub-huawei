'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {marked}=require('marked');
const {parseCardMarkdown}=require('../renderer/card-markdown');
const links=t=>[...parseCardMarkdown(marked,t).matchAll(/<a href="([^"]*)">([^<]*)<\/a>/g)].map(m=>[decodeURIComponent(m[1]),m[2]]);

// 样本来自真实回答里的误识别（域名已替换为示例域名）。
test('autolinks stop before Chinese punctuation, quotes, backticks and bold markers',()=>{
  assert.deepEqual(links('见 https://github.com/example-org/example）按这个来'),[['https://github.com/example-org/example','https://github.com/example-org/example']]);
  assert.deepEqual(links('http://mirrors.example.com，https://b.com').map(l=>l[0]),['http://mirrors.example.com','https://b.com']);
  assert.deepEqual(links('「https://chatgpt.co」，实际是').map(l=>l[0]),['https://chatgpt.co']);
  assert.deepEqual(links('链接：https://example.com/x。下一句').map(l=>l[0]),['https://example.com/x']);
  assert.deepEqual(links('见https://a.com/x.，好').map(l=>l[0]),['https://a.com/x']);
  assert.deepEqual(links('x https://a.com/v1` y').map(l=>l[0]),['https://a.com/v1']);
  assert.deepEqual(links('https://x.com/**粗**').map(l=>l[0]),['https://x.com/']);
  assert.deepEqual(links('"url":"http://news.example.cn/a.html"},').map(l=>l[0]),['http://news.example.cn/a.html']);
  assert.deepEqual(links('www.example.com，好').map(l=>l[0]),['http://www.example.com']);
  assert.deepEqual(links('访问 https://agent.example.com查看').map(l=>l[0]),['https://agent.example.com']);
  assert.deepEqual(links('https://a.com/r.html然后').map(l=>l[0]),['https://a.com/r.html']);
});

test('keeps real Chinese paths, query strings and explicit links untouched',()=>{
  assert.deepEqual(links('https://zh.wikipedia.org/wiki/示例 后面').map(l=>l[0]),['https://zh.wikipedia.org/wiki/示例']);
  assert.deepEqual(links('https://a.com/核对-gemini.html。').map(l=>l[0]),['https://a.com/核对-gemini.html']);
  assert.deepEqual(links('https://a.com/s?q=中文&x=1 好').map(l=>l[0]),['https://a.com/s?q=中文&x=1']);
  assert.deepEqual(links('[文字](https://a.com/中文，路径)').map(l=>l[0]),['https://a.com/中文，路径']);
  assert.deepEqual(links('<https://a.com/z>好').map(l=>l[0]),['https://a.com/z']);
  assert.deepEqual(links('https://github.com/a/b)').map(l=>l[0]),['https://github.com/a/b']);
  assert.deepEqual(links('mail a'+'@b.com，好').map(l=>l[0]),['mailto:a'+'@b.com']);
});

test('exported conversation page uses the same link boundaries',async()=>{
  const {formatSessionHtml}=require('../renderer/session-export-html');
  const out=await formatSessionHtml({title:'t',turns:[{id:'a',role:'assistant',ts:1,text:'见 https://example.com/x）按这个来'}]});
  const html=typeof out==='string'?out:out.html;
  assert.match(html,/href="https:\/\/example\.com\/x"/);
});
