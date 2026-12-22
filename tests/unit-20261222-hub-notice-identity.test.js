'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const R="..";
const {hubNotice}=require('../core/hub-notice-identity');
test('Hub 真实生成的提醒都认得出',()=>{
  const {patrolResumeText}=require(R+'/core/auto-resume/decide');
  const {noticeText}=require(R+'/core/orchestration/prompt');
  const {handbackPrompt}=require(R+'/core/squad-protocol');
  assert.equal(hubNotice(patrolResumeText('接口报错')).summary,'已自动续跑（接口报错）');
  assert.match(hubNotice(noticeText([{state:'done',text:'项目 C 已完成'}])).summary,/项目 C 已完成/);
  assert.match(hubNotice(handbackPrompt([{memberId:'m2',label:'测试',ok:true}])).summary,/第 1 轮交回.*已交回/);
});
test('用户自己打的相似文字不误收',()=>{
  for(const t of ['【Hub 通知】是什么意思？','【Hub 续跑 · 原因：x】为什么会出现','帮我看下【Hub 成员守卫】','【交接记录】帮我写一份',''])assert.equal(hubNotice(t),null,t);
});
