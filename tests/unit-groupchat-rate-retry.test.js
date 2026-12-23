'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createGroupChatProviderAdapter } = require('../core/groupchat-provider-adapter');
const { classifyProviderFailure } = require('../core/groupchat-attempt-protocol');
const Card = require('../renderer/groupchat-answer-card-state');
const { RatePlan } = require('../core/auto-resume/rate-plan');

test('同账号群聊和单会话共用一次试探，失败一起退避，成功再错开', () => {
  let now = 1000000;
  const cards = new Map(), roomCards = new Map();
  const solo = new RatePlan({ now:()=>now, random:()=>0, cards });
  const room = solo.fork(roomCards);
  const session = {kind:'codeagent', codeagentPoolAccount:'pool-a'};
  const a = { sessionId:'a', since:now, cause:'rate' };
  const b = { sessionId:'b', since:now, cause:'rate' };
  const c = { sessionId:'c', since:now, cause:'rate' };
  solo.schedule(a,session);
  room.schedule(b,session);
  room.schedule(c,{...session,codeagentPoolAccount:'pool-b'});
  cards.set('a',a); roomCards.set('b',b);
  now += 60000;
  cards.delete('a');
  solo.begin(a,'probe');
  assert.equal(room.deferIfBusy(b),true);
  assert.equal(room.deferIfBusy(c),false);
  a.since=now;
  solo.schedule(a,session);
  assert.equal(b.autoAt,now+125000);
  cards.set('a',a);
  now=b.autoAt;
  roomCards.delete('b');
  room.begin(b,'probe');
  assert.equal(solo.deferIfBusy(a),true);
  room.complete('b',now+1000);
  assert.ok(a.rateReleased && a.autoAt>now);
  assert.equal(solo.sent.size,0);
});

test('群聊卡倒计时只跟随当前失败尝试，随机错开几秒仍显示约五分钟', () => {
  const msg = {failure:{code:'rate_limited'},status:'errored',attemptId:'old',rateRetry:{attemptId:'old',autoAt:Date.now()+304000}};
  assert.equal(Card.answerFailureText(msg),'因限流中断，约 5 分钟后自动重试该成员');
  assert.match(Card.answerFailureText({...msg,attemptId:'new'}),/可手动重试/);
});

const adapter = createGroupChatProviderAdapter('codeagent');
const attempt = { sid:'s', kind:'codeagent', providerTurnId:'u' };
const event = { hubSessionId:'s', turnId:'u', signalSource:'stop_hook' };

for (const message of ['API Error token 消耗过快', 'API Error: 429 Too Many Requests', '请求过密', '并发超限']) {
  test('成员明确报错，群聊卡说明原因并保留单人重试：' + message, () => {
    const result = adapter.error(attempt, { ...event, message });
    assert.equal(result.failure.code, 'rate_limited');
    assert.equal(result.failure.autoRetry, false, '通用工作流不能自行重发');
    const failureText = Card.answerFailureText(result);
    assert.match(failureText, /因限流中断，可手动重试/);
    assert.doesNotMatch(failureText, /自动重试/);
    const card = Card.plan({ message:{...result, role:'assistant', sid:'s', turnNum:1},
      state:{currentTurn:1}, failureText });
    assert.ok(card.exposed.includes('retryFailed'));
  });
}
for (const message of ['API Error 当日额度已用完', '429 token 消耗过快，当日额度已用完', '429 余额不足']) {
  test('群聊额度原因优先：' + message, () => {
    const result = adapter.error(attempt, { ...event, reason:'rate_limit', message });
    assert.equal(result.failure.code, 'quota_exceeded');
    assert.match(Card.answerFailureText(result), /额度/);
    assert.doesNotMatch(Card.failureReasonLabel(result.failure), /限流|自动重试/);
  });
}
test('正常回答即使从 429 开始也不报错，未确认送达不按限流处理', () => {
  for (const text of ['429 是 HTTP 限流状态码。', 'token 消耗过快是限流的一种。']) {
    assert.equal(adapter.completion(attempt, {...event, text}).status, 'completed');
    assert.equal(classifyProviderFailure({ text, fromAssistantText:true }), null);
  }
  assert.equal(classifyProviderFailure({reason:'429', uncertain:true}).code, 'submission_unknown');
});

test('回答通道仍识别短拒绝，限流说明和示例仍为回答', () => {
  for (const [code, messages] of [
    ['quota_exceeded', ["You've hit your session limit · resets 3pm", "You've hit your session limit · resets 3pm (Asia/Shanghai)", "You've hit your usage limit. Upgrade to continue.", 'Usage limit reached', 'API Error: 429 当日额度已用完']],
    ['rate_limited', ['429 Too Many Requests', 'Too many requests', '错误：请求过于频繁', '触发限流', 'API Error token消耗过快， 已达到4亿上限']],
  ]) {
    for (const text of messages) {
      assert.equal(classifyProviderFailure({text, fromAssistantText:true})?.code, code, text);
      assert.equal(classifyProviderFailure({message:text, text, fromAssistantText:true})?.code, code, text);
      const result = adapter.completion(attempt, {...event, text});
      assert.equal(result.status, 'errored', text);
      assert.equal(result.failure.code,code);
      assert.equal(result.failure.autoRetry,false);
      assert.ok(!result.emptyRejection);
      const card = Card.plan({message:{...result,role:'assistant',sid:'s',turnNum:1,content:text},
        state:{currentTurn:1},failureText:Card.answerFailureText(result)});
      assert.ok(card.exposed.includes('retryFailed'), text);
    }
  }
  for (const text of ['429 是 HTTP 状态码，表示请求过多，常见做法是退避重试。','429 Too Many Requests 表示触发限流。','触发限流时怎么办？','请求过于频繁是怎么回事','触发限流的常见原因有三个…','token 消耗过快是限流的一种']) {
    assert.equal(classifyProviderFailure({text, fromAssistantText:true}), null, text);
    assert.equal(adapter.completion(attempt,{...event,text}).status,'completed',text);
  }
});
test('回答以额度或错误示例开头时保留正文', () => {
  const native=createGroupChatProviderAdapter('codeagent',{nativeOnly:true,codeagentCard:true,directAnswer:true});
  for(const text of ['额度不足时建议切换号池账号或等待次日重置。','Quota exceeded 表示额度不足。',
    'API Error 429 通常是因为触发限流，建议退避重试。','API Error: 429 是什么？',
    'Usage limit reached means the limit was reached.', '触发限流的常见原因有三个…']) {
    const r=native.completion({...attempt,attemptId:'id'},{...event,signalSource:'acp',clientSubmissionId:'id',answerText:text});
    assert.equal(r.status,'completed',text);
    assert.equal(r.text,text);
  }
});
test('明确报错：限速疑似词不充当用尽额度的依据',()=>{
  for(const [message,code] of [['API Error: 503 service throttled','provider_unavailable'],
    ['503 频率超限','provider_unavailable'], ['QPS/RPM/TPM','provider_error'],['限速','provider_error'],
    ['ECONNRESET while throttled','network_interrupted'],['503 throttled 当日额度已用完','quota_exceeded']]){
    const r=adapter.error(attempt,{...event,message});
    assert.equal(r.failure.code,code,message);
    assert.equal(r.failure.autoRetry,false);
  }
});
test('英文失败卡翻译整句且保留原始报错', () => {
  const i18n = require('../core/i18n');
  const old = i18n.getLanguage();
  try {
    i18n.setLanguage('en');
    const result = adapter.error(attempt, {...event, message:'API Error: 429 Too Many Requests'});
    assert.match(i18n.translate(Card.answerFailureText(result)), /rate limit.*retry manually.*Original error: API Error: 429 Too Many Requests/);
  } finally {
    i18n.setLanguage(old);
  }
});
