'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {parseClaudeTranscriptEntries} = require('../core/claude-transcript-parser');

const user = uuid => ({type:'user',uuid,message:{role:'user',content:uuid}});
const reply = (uuid,id) => ({type:'assistant',uuid,
  message:{role:'assistant',id,content:[{type:'text',text:uuid}],stop_reason:'end_turn'}});
const read = (entries,excludeGroups,other={}) => parseClaudeTranscriptEntries(entries,{
  messageIdsOwnTurnOnly:true,excludeGroups,...other
}).map(turn=>turn.text);

test('同一帧命中多条实况记录时合并各自消息号，不能跨轮丢掉终端的同号回复',()=>{
  const records = [
    {entryIds:['q','shared','shared'],messageIds:['p1','p1']},
    {entryIds:['shared'],messageIds:['p2']},
    {entryIds:['later'],messageIds:['p3']},
  ];
  const entries = [user('q'),reply('first','p1'),reply('second','p2'),reply('third','p3'),
    reply('shared','provider'),reply('later','provider'),reply('extra','p4'),
    user('terminal'),reply('retained','p2')];
  const options={excludeEntryIds:['q','shared','later'],excludeMessageIds:['p1','p2','p3']};
  for(const groups of [records, records.slice().reverse()]){
    assert.deepEqual(read(entries,groups,options),['extra','terminal','retained']);
  }
});

test('文件开头缺用户行时，认得归属但消息号为空的轮与归属未知的轮有不同去重范围',()=>{
  const entries = [reply('cut','repeated'),user('human'),reply('answer','repeated')];
  const opts = {excludeMessageIds:['repeated']};
  assert.deepEqual(read(entries,[],opts),['human','answer']);
  assert.deepEqual(read(entries,[{entryIds:['cut'],messageIds:[]}],opts),['cut','human','answer']);
  assert.deepEqual(read(entries,[{entryIds:['cut']}],{...opts,messageIdsOwnTurnOnly:false}),['human']);
});

test('长会话只排除本轮已确认的回答，未写入实况的帧和在终端聊的轮次一直保留',()=>{
  const records=[],entries=[],expected=[],excludeEntryIds=[];
  for(let n=0;n<240;n++){
    const q='q-'+n, a='answer-'+n;
    entries.push(user(q),reply(a,'reused'));
    if (n%4) {
      records.push({entryIds:[q],messageIds:n%3?['reused']:[]});
      excludeEntryIds.push(q);
      if (!(n%3)) expected.push(a);
    } else expected.push(q,a);
  }
  assert.deepEqual(read(entries,records,{excludeEntryIds,excludeMessageIds:['reused']}),expected);
});
