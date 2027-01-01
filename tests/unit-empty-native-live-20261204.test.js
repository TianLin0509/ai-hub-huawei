'use strict';
// 回答进行中只出了思考、正文未到：卡片说「正在生成…」，不说「这条消息没有正文」（合成数据）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const r = require(path.join(root, 'renderer/turn-card-renderer.js')).createTurnCardRenderer({ document: { addEventListener() {} }, window: {}, navigator: {}, escapeHtml: esc,
  marked: { parse: s => '<p>' + esc(s) + '</p>' }, DOMPurify: { sanitize: s => s }, formatAbsoluteTime: () => '', normalizeMarkdownPathBreaks: s => s,
  getSessionContext: id => ({ busy: { id: 'busy', status: 'running' }, idle: { id: 'idle', status: 'idle' } })[id] || null });
const BUSY = { sessionId: 'busy' }, IDLE = { sessionId: 'idle' };

function failureCard(error,partial='',kind='deepseek-acp',exited=false){
  const {AcpSession}=require('../core/acp-session');
  const items=partial?[{id:'t:message:partial',type:'agentMessage',hubFailureNotice:true,text:'回复未完成，以下是中断前收到的部分内容。\n\n'+partial}]:[];
  if(exited)items.unshift({id:'t:message:hub-exit',type:'agentMessage',hubFailureNotice:true,
    text:require('../core/backend-exit-text').backendExitedText('DSH','exit 1')});
  const turn={id:'t',hubStartedAt:1,hubCompletedAt:2,status:'failed',items,error};
  const cards=AcpSession.prototype.readTranscript.call({threadId:'s',options:{kind},history:new Map([['t',turn]])});
  const [shown]=require('../renderer/simple-chat-display').displayChatTurns(cards);
  return r.renderTurnCard(shown,IDLE);
}
for(const [reason,expected] of [
  ['上下文过长，请缩短消息或单独发送 /compact 压缩上下文后再试。','缩短消息'],
  ['DSH 调用模型失败（HTTP 429）：insufficient_quota PRIVATE','额度已用尽'],
  ['DSH 调用模型失败：ECONNREFUSED PRIVATE','连接模型服务失败'],
  ['服务原文 PRIVATE','请稍后重试']
])test('DSH 空回答直接显示原因一次 '+expected,()=>{
  const html=failureCard(reason);
  assert.equal(html.split(expected).length,2,html);
  assert.doesNotMatch(html,/本轮执行失败|PRIVATE/);
  assert.match(failureCard(reason,'','qwen'),/本轮执行失败/);
});
test('DSH 断流保留原文并在正文旁提示一次',()=>{
  const html=failureCard('和模型服务的连接中途断了，可以直接再发一次','部分答案');
  for(const part of ['回复未完成','部分答案','连接中途断了'])assert.equal(html.split(part).length,2,html);
});
test('DSH 对照代理实际提示，区分输入上限、权限、暂停、额度、连接和内容审核',async()=>{
  const {upstreamHttpMessage,preStreamMessage,midStreamMessage}=await import('../core/company-proxy/failure-text.mjs');
  const {dshFailureText}=require('../core/dsh-turn-outcome');
  for(const [message,expected,part=''] of [
    [upstreamHttpMessage(413),'缩短消息'],
    [upstreamHttpMessage(403),'登录状态'],
    [upstreamHttpMessage(401),'登录状态'],
    ['账号已暂停（手动暂停或额度用完）','暂停'],
    ['quota has been exhausted','额度已用尽'],
    ['402: Insufficient Balance','额度已用尽'],
    [preStreamMessage({code:'L1_REQUEST_FAILED'}),'连接模型服务失败'],
    [midStreamMessage({finish:'content_filter'}),'换个说法','前文'],
    [midStreamMessage({message:'Truncated'}),'连接中途断了','前文'],
    ['unexpected error','核对结果','前文']
  ]){
    const html=failureCard(dshFailureText(message),part);
    assert.equal(html.split(expected).length,2,message);
    if(expected!=='额度已用尽')assert.doesNotMatch(html,/额度已用尽/);
    if(part && expected!=='连接中途断了')assert.doesNotMatch(html,/连接中途断了|直接再发/);
  }
});
for(const part of ['','部分回复'])test('DSH 进程退出不误报模型断线、不重复显示 '+part,()=>{
  const html=failureCard('DSH process exited',part,'deepseek-acp',true);
  assert.doesNotMatch(html,/连接中途断了|模型请求失败|直接再发/);
  // The copy menu contains nested divs before the actual answer.
  const at=html.indexOf('<div class="turn-body');
  assert.ok(at>=0);
  let depth=0,body='';
  for(const tag of html.slice(at).matchAll(/<\/?div\b[^>]*>/g)){
    depth+=tag[0].startsWith('</')?-1:1;
    if(depth===0){body=html.slice(at,at+tag.index);break;}
  }
  assert.ok(body,'missing reply body end');
  assert.equal(body.split('后端已退出').length,2,'body '+(part||'empty')+' '+body.slice(0,140));
  assert.equal(html.split('后端已退出').length,2,'whole card '+(part||'empty')+' '+JSON.stringify(html.match(/.{0,30}后端已退出.{0,28}/g)));
  if(part){assert.match(html,/部分回复/);assert.match(html,/核对结果/);}
});
test('DSH 固定账号不支持长模型名时，提示新建会话选有权限的账号',()=>{
  const html=failureCard('当前账号没有 model-with-long-name 的权限，本会话固定用它；请新建会话换一个有权限的号，或选「自动挑号」');
  assert.match(html,/新建会话.*有权限的账号/);
  assert.doesNotMatch(html,/稍后重试|model-with-long-name/);
});

test('DSH 固定账号已移出号池、额度用尽、内容风险：给能走通的下一步，不叫用户稍后重试', () => {
  for (const [raw, want] of [
    ['本会话固定用的号 3已不在号池里；请新建会话重新选择账号', /已不在号池里.*新建会话/],
    ['You exceeded your current quota, please check your plan and billing details.', /额度已用尽/],
    ['Content Exists Risk', /内容审核/],
    ['号 3 已被手动暂停', /恢复账号.*新建会话/],
  ]) {
    const html = failureCard(raw);
    assert.match(html, want, raw);
    assert.doesNotMatch(html, /稍后重试/, raw);
  }
});

test('进行中、只有思考（正文被挪进过程框后为空）：显示「正在生成…」', () => {
  for (const stopReason of ['inProgress', 'running']) {
    const html = r.renderTurnCard({ id: 'live', role: 'assistant', kind: 'codeagent', text: '', thinking: null, stopReason, nativeOutcome: null,
      chatProcessMessages: [{ id: 'p', phase: 'commentary', fromThinking: true, text: 'User says continue searching.' }] }, BUSY);
    assert.match(html, /正在生成…/);
    assert.doesNotMatch(html, /这一轮没有输出文字/);
  }
});
test('已结束仍没有正文：照旧给结果说明；没有任何状态的旧记录：照旧占位', () => {
  assert.match(r.renderTurnCard({ id: 'done', role: 'assistant', text: '', stopReason: 'completed', nativeOutcome: 'completed' }), /本轮已完成，没有回答正文/);
  assert.match(r.renderTurnCard({ id: 'old', role: 'assistant', text: '' }), /这一轮没有输出文字/);
  assert.doesNotMatch(r.renderTurnCard({ id: 'old2', role: 'assistant', text: '', stopReason: 'completed' }), /正在生成…/);
});
test('进行中已有工具调用或正文：不出任何占位', () => {
  const tools = r.renderTurnCard({ id: 't', role: 'assistant', text: '', stopReason: 'inProgress', toolCalls: [{ name: 'Read', input: { file_path: 'a.txt' } }] }, BUSY);
  assert.doesNotMatch(tools, /正在生成…|这条消息没有正文/);
  assert.match(r.renderTurnCard({ id: 'b', role: 'assistant', text: '答案', stopReason: 'inProgress' }), /答案/);
});
test('真实链路：原生记录只有思考、回合进行中 → 普通对话合并后渲染为「正在生成…」；回合完成后给完成说明', () => {
  const { nativeTranscriptTurns } = require(path.join(root, 'core/codex-native-transcript.js'));
  const { displayChatTurns } = require(path.join(root, 'renderer/simple-chat-display.js'));
  const thread = status => ({ id: 'th1', turns: [{ id: 'tu1', status, items: [
    { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: '接着查' }] },
    { id: 'r1', type: 'reasoning', summary: [], content: [{ type: 'text', text: 'User says continue searching.' }] },
  ] }] });
  const render = status => {
    const cards = nativeTranscriptTurns('th1', thread(status).turns);
    const chat = displayChatTurns(cards).filter(t => t.role === 'assistant');
    assert.ok(chat.length, 'assistant card exists');
    return chat.map(t => r.renderTurnCard(t, BUSY)).join('\n');
  };
  const live = render('inProgress');
  assert.match(live, /正在生成…/);
  assert.doesNotMatch(live, /这一轮没有输出文字/);
  assert.doesNotMatch(render('completed'), /正在生成…/);
});
test('回合停在 inProgress 但会话已空闲或未知（Hub 重启、进程崩溃后）：不显示「正在生成…」，照旧原占位', () => {
  for (const ctx of [IDLE, {}, { sessionId: 'gone' }]) {
    const html = r.renderTurnCard({ id: 'stale', role: 'assistant', text: '', stopReason: 'inProgress', nativeOutcome: null }, ctx);
    assert.doesNotMatch(html, /正在生成…/);
    assert.match(html, /这一轮没有输出文字/);
  }
});
test('会话在跑但这张卡是本次运行之前遗留的旧回合（停在 inProgress）：不显示「正在生成…」', () => {
  const r2 = require(path.join(root, 'renderer/turn-card-renderer.js')).createTurnCardRenderer({ document: { addEventListener() {} }, window: {}, navigator: {}, escapeHtml: esc,
    marked: { parse: s => '<p>' + esc(s) + '</p>' }, DOMPurify: { sanitize: s => s }, formatAbsoluteTime: () => '', normalizeMarkdownPathBreaks: s => s,
    getSessionContext: () => ({ id: 's', status: 'running', runStartedAt: 2000 }) });
  assert.doesNotMatch(r2.renderTurnCard({ id: 'old', role: 'assistant', text: '', ts: 1000, stopReason: 'inProgress' }, { sessionId: 's' }), /正在生成…/);
  assert.match(r2.renderTurnCard({ id: 'new', role: 'assistant', text: '', ts: 3000, stopReason: 'inProgress' }, { sessionId: 's' }), /正在生成…/);
});
