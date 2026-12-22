'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {marked}=require('marked');
const {splitBriefAndDetail:split,formatDetailSummaryLabel}=require('../core/brief-detail-split');
const P='华东本周新增的问题主要来自两个新接入的模块，老模块与上周持平。'.repeat(6);
const J=(...a)=>a.join('\n\n');
const types=t=>marked.lexer(t).filter(x=>x.type!=='space').map(x=>x.type);
const whole=(src,r)=>assert.deepEqual([...types(r.brief),...types(r.detail)],types(src),'切开后块结构与原文一致');
test('显式分界：前为精要、后为详情；代码和引用里的示例不算',()=>{
  const r=split('结论。\n\n<!-- hub:detail -->\n\n|a|b|\n|-|-|\n|1|2|');
  assert.equal(r.mode,'explicit');assert.equal(r.brief,'结论。');assert.match(formatDetailSummaryLabel(r.stats),/^展开详情 · \d+ 字，含 1 张表$/);
  for(const t of ['```\n<!-- hub:detail -->\n```\n示例','> <!-- hub:detail -->\n\n示例'])assert.equal(split(t).folded,false);
});
test('自动折叠：800 字以内不折；表格、代码、列表不被切断',()=>{
  assert.equal(split('短'.repeat(800)).folded,false);
  const table='|区域|值|\n|-|-|\n'+Array.from({length:30},(_,i)=>`|区域${i}|0.4${i}|`).join('\n');
  const code='```js\nconst a=1;\n\n\nconst b=2;\n```',list=Array.from({length:12},(_,i)=>`- 第 ${i} 项：${P.slice(0,60)}\n\n  - 子项说明`).join('\n');
  for(const block of [table,code,list]){const src=J(P,block,P,P,P,P);const r=split(src);assert.equal(r.folded,true);whole(src,r);}
  assert.equal(split(Array.from({length:12},(_,i)=>`- 第 ${i} 项：${P.slice(0,120)}`).join('\n')).folded,false,'整条都是一个长列表：不切');
});
test('块级公式中间不落切点',()=>{
  for(const [a,b] of [['$$','$$'],['\\[','\\]']]){
    const src=J(P.slice(0,120),a+'\nx = '+'y + '.repeat(30)+'z','w = 1\n'+b,P,P,P,P,P);const r=split(src);
    if(r.folded){const open=r.brief.split(a).length-1,close=a===b?open/2:r.brief.split(b).length-1;assert.equal(a===b?open%2:open-close,0);}
    assert.equal(r.folded,true);
  }
});
test('详情里有要用户决定的内容：整条不折（自动与显式都一样）',()=>{
  const ask='华北缺一天数据，需要你确认按 4 天折算还是等补齐。';
  for(const src of [J(P,P,P,P,P,ask),J(P,P,ask,P,P,P,P,P,P,P,P),J(P,P,P,P,P,'要不要一起修？')])assert.equal(split(src).folded,false);
  const r=split(J('结论。','<!-- hub:detail -->',ask));assert.equal(r.folded,false);assert.doesNotMatch(r.text,/hub:detail/);assert.match(r.text,/需要你确认/);
  assert.equal(split(J(ask,P,P,P,P,P)).folded,true,'要决定的内容在精要里：照常折');
});
test('超长空格与大量短行不卡死',()=>{
  const t=Date.now();split('精要\n<!-- hub:detail -->\n详情\n'+' '.repeat(15000)+'---|'+' '.repeat(15000)+'X');split(Array.from({length:4000},(_,i)=>`行${i}数据`).join('\n'));
  assert.ok(Date.now()-t<1500,'耗时 '+(Date.now()-t)+' ms');
});
