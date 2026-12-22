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

test('F1：详细层含要求用户确认/授权/提供信息的多种表述时不折（正反例各 ≥8 条，含复审反例）',()=>{
  const mustNotFold=[
    ['若你确认+请提供（句号结尾）','若你确认沿用旧口径，请提供对应项目编号，我按该范围放行。'],
    ['由你授权+继续','下一步需由你授权访问内网制品库，授权后我再继续拉取依赖。'],
    ['烦请告知+发我','当前缺少发布窗口和目标节点，烦请告知具体范围或把这两项发我。'],
    ['如果同意+请批准','如果同意先灰度放量一成，请批准后再触发部署脚本。'],
    ['复审补例：已备好后括号请提供','配置模板已备好（请提供密钥）。'],
    ['复审补例：已就绪后冒号请授权','脚本已就绪：请授权执行。'],
    ['复审补例：请补充后继续','当前缺少网关地址，请补充后继续。'],
    ['复审补例：请上传与把日志发过来','请上传完整日志，或直接请把完整日志发过来。'],
  ];
  for(const [label,tail] of mustNotFold){
    const autoSrc=J(P,P,P,P,P,tail);
    assert.equal(split(autoSrc).folded,false,`F1 自动折叠正例不应折：${label}`);
    const expSrc=J('结论已整理。','<!-- hub:detail -->',tail);
    assert.equal(split(expSrc).folded,false,`F1 显式分界正例不应折：${label}`);
  }

  const shouldFold=[
    ['无需提供（否定）','本轮校验完全走默认参数，系统无需提供额外凭据即可通过。'],
    ['已授权（过去态）','日志核对显示该服务账号已授权，权限检查全部通过且无异常。'],
    ['比如确认（举例词）','设计上保留了常见审计钩子，比如确认落盘完整性与记录版本号。'],
    ['代码围栏内的请提供','示例脚本注释如下：\n```txt\n若你确认无误，请提供密钥并授权执行\n```\n上述示例已在正式环境移除。'],
    ['复审补例：若授权失败技术条件','若授权失败，服务会自动重试三次并记录日志。'],
    ['复审补例：接口需要提供 token 描述','该接口需要提供 token 才能访问只读元数据，客户端已自动注入。'],
    ['复审补例：状态枚举待审批','工单状态包括待审批、处理中与已归档三种枚举值。'],
    ['复审补例：协议等确认帧','底层传输层会等确认帧到达后释放缓冲区，避免提前回收内存。'],
  ];
  for(const [label,tail] of shouldFold){
    const src=J(P,P,P,P,P,tail);
    assert.equal(split(src).folded,true,`F1 反例应照常折：${label}`);
  }
});

test('F4：编号报告邻近「返回 200 / 回 0 / 筛选 3 条」不误拦折叠，真正「同意灰度回 1 / 选 A」仍拦折（正反例各 ≥4 条）',()=>{
  const techReportShouldFold=[
    ['返回 200 状态码','1. 网关探针已跑通，主通道接口返回 200。\n2. 备线探针同步核对完成，延迟稳定在正常区间。\n白话解读：两条线路探测返回 200 说明网络畅通。'],
    ['接口回 0 退出码','1. 主任务校验完毕，脚本退出时接口回 0。\n2. 子任务日志已归档，未发现残留锁文件。\n说明：回 0 代表本轮构建全部通过。'],
    ['切回 1 号节点与撤回 2 条','1. 已把流量切回 1 号节点并观察十分钟。\n2. 同步撤回 2 条过期告警，队列恢复空闲。'],
    ['筛选 3 条与勾选 2 项','1. 从全量日志里筛选 3 条超时记录做归因。\n2. 在设置面板勾选 2 项只读诊断后复测通过。'],
  ];
  for(const [label,body] of techReportShouldFold){
    const src=J(P,P,body,P,P,P);
    assert.equal(split(src).folded,true,`F4 技术报告反例不应被误拦：${label}`);
  }

  const realChoiceMustNotFold=[
    ['你回 1 或 2','1. 保留旧缓存结构。\n2. 切换新索引结构。\n你回 1 或 2，我立刻执行。'],
    ['复审高危1：同意灰度回 1，直接全量回 2','1. 先灰度一成。\n2. 直接全量。\n同意灰度回 1，直接全量回 2。'],
    ['复审高危1同类：先灰度回 A，全量回 B','A. 先灰度一成。\nB. 直接全量。\n先灰度回 A，全量回 B。'],
    ['请回 A','A. 先发灰度包观察一天。\nB. 直接全量推送。\n请回 A 或 B 即可。'],
    ['选 ①','① 沿用当前重试上限。\n② 放宽到五次重试。\n直接选 ① 或 ② 告诉我。'],
    ['括号里回 2','1. 跳过历史归档目录。\n2. 连同历史目录一起迁移。\n确认后直接（回 2）就行。'],
  ];
  for(const [label,body] of realChoiceMustNotFold){
    const src=J(P,P,body,P,P,P);
    assert.equal(split(src).folded,false,`F4 真选型正例必须不折：${label}`);
  }
});
