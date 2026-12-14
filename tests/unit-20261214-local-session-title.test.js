'use strict';
// 公司版本地起名不吞首字（2026-12-14 用户截图：群聊「再次测试」「你们好」在侧栏显示成「次测试」「们好」）。
// 根因：去口头语的正则把单字「你」「再」「那」「好」「请」无条件当口头语删掉，而它们也是「你们」「再次」「那个」「好看」「请假」的头一个字；
// 「那么」排在「那」后面，只吃掉「那」留下「么」。v5.3.10 引入本地起名时就有。
const test = require('node:test'), assert = require('node:assert/strict');
const { titleFromPrompt } = require('../core/local-session-title');

test('单字口头语是词头时不删：用户截图里的三条 + 同类', () => {
  // 用户截图里的真实标题（群聊首句）
  assert.equal(titleFromPrompt('再次测试'), '再次测试');
  assert.equal(titleFromPrompt('你们好'), '你们好');
  assert.equal(titleFromPrompt('你好'), '你好');
  // 同类：词头被当成口头语
  assert.equal(titleFromPrompt('那个文件为什么打不开'), '那个文件为什么打不开');
  assert.equal(titleFromPrompt('好看的界面怎么做'), '好看的界面怎么做');
  assert.equal(titleFromPrompt('你是什么模型'), '你是什么模型');
  assert.equal(titleFromPrompt('请假流程怎么走'), '请假流程怎么走');
  assert.equal(titleFromPrompt('再见'), '再见');
  assert.equal(titleFromPrompt('你们好呀，介绍一下自己'), '你们好呀，介绍一下自己');
});

test('审查 P1：正词首字不删、英文 s 不被吃、口头语后带空格照样删', () => {
  for (const keep of ['再生能源市场分析', '再融资政策解读', '再现昨天的问题', '请示报告模板', '请帖设计方案', '你看起来很忙', '请教一下 git rebase', '请ssh连接服务器', 'ss 连接失败', 'sss'])
    assert.equal(titleFromPrompt(keep), keep);
  assert.equal(titleFromPrompt('帮我sidebar对齐'), 'sidebar对齐');
  assert.equal(titleFromPrompt('你 帮我整理周报'), '整理周报');
  assert.equal(titleFromPrompt('好 帮我检查日志'), '检查日志');
  assert.equal(titleFromPrompt('再生成一份'), '生成一份');
  for (const keep of ['请勿修改这个脚本', '好的界面怎么设计', '再三确认一下', '再平衡策略', '再加工工艺优化', '再加热温度控制', '再发性疾病研究'])
    assert.equal(titleFromPrompt(keep), keep);
  assert.equal(titleFromPrompt('请问怎么配置代理'), '怎么配置代理');
  assert.equal(titleFromPrompt('请问一下怎么配置代理'), '怎么配置代理');
  assert.equal(titleFromPrompt('请问下这个报错怎么解'), '这个报错怎么解');
  for (const [p, t] of [['请问下行速率为什么低', '下行速率为什么低'], ['请问下载地址在哪', '下载地址在哪'], ['请问下一步怎么做', '下一步怎么做'], ['请问下周几开会', '下周几开会'], ['请问下限是多少', '下限是多少'], ['请问下发配置失败', '下发配置失败'], ['请问下拉框怎么改', '下拉框怎么改'], ['请问下线流程', '下线流程'], ['请问下划线命名', '下划线命名'], ['请问现在完成时怎么用', '现在完成时怎么用'], ['请问现在分词和过去分词的区别', '现在分词和过去分词的区别'], ['请问查下行速率用什么命令', '查下行速率用什么命令']])
    assert.equal(titleFromPrompt(p), t);
  assert.equal(titleFromPrompt('请问下面的代码有什么问题'), '下面的代码有什么问题');
  assert.equal(titleFromPrompt('你再次测试'), '再次测试');
  assert.equal(titleFromPrompt('你再试一次'), '试一次');
  for (const keep of ['再测信度计算', '再分析资料下载', 'OKR季度复盘', '5G网络优化', '3D 打印机选型', '1.5 版本发布说明'])
    assert.equal(titleFromPrompt(keep), keep);
  assert.equal(titleFromPrompt('再分析一下日志'), '日志'); // 与「麻烦你看下日志 → 日志」同一套去动词规则
  assert.equal(titleFromPrompt('再跑一下回归'), '跑一下回归');
  assert.equal(titleFromPrompt('1. 修复侧栏对齐'), '修复侧栏对齐');
  assert.equal(titleFromPrompt('ok 开始吧'), '开始');
  assert.equal(titleFromPrompt('好的帮我整理周报'), '整理周报');
  assert.equal(titleFromPrompt('再加一个开关'), '加一个开关');
  assert.equal(titleFromPrompt('再发一次通知'), '发一次通知');
});

test('「那么」「我想要」整个去掉，不留半个字', () => {
  assert.equal(titleFromPrompt('那么请帮我看下 PfScheduler.cc 的权重更新'), 'PfScheduler.cc 的权重更新');
  assert.equal(titleFromPrompt('我想要一个侧栏'), '一个侧栏');
});

test('真正的口头语照旧去掉', () => {
  assert.equal(titleFromPrompt('再测试一下'), '测试一下');
  assert.equal(titleFromPrompt('好，帮我整理周报'), '整理周报');
  assert.equal(titleFromPrompt('好的 继续'), '继续');
  assert.equal(titleFromPrompt('你帮我写一个脚本'), '写一个脚本');
  assert.equal(titleFromPrompt('你看下这个报错'), '这个报错');
  assert.equal(titleFromPrompt('你先跑一下回归'), '跑一下回归');
  assert.equal(titleFromPrompt('你再试一次'), '试一次');
  assert.equal(titleFromPrompt('请帮我总结会议纪要'), '总结会议纪要');
  assert.equal(titleFromPrompt('麻烦你看下日志'), '日志');
  assert.equal(titleFromPrompt('嗯 现在几点了'), '几点了');
  assert.equal(titleFromPrompt('另外再加一个开关'), '加一个开关');
  assert.equal(titleFromPrompt('ok 开始吧'), '开始');
});
