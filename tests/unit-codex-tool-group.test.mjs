import test from 'node:test';
import assert from 'node:assert/strict';
import { convertChatToResponses } from '../core/company-proxy/responses-converter.mjs';
import { convertChatResponse } from '../core/company-proxy/messages-converter.mjs';

const model = 'deepseek-v4.1-flash-1017';
const request = { model, tools: [
  { type: 'function', name: 'exec_command' },
  { type: 'custom', name: 'apply_patch' },
] };
const action = (index, name, args) => ({ index, id: 'abc' + index, type: 'function', function: {name, arguments: args} });
const shell = action(0, 'exec_command', '{"cmd":"node --version"}');
const patch = action(1, 'apply_patch', '{"input":"验收\\n第二行"}');
function frame(delta, finish_reason = null) {
  return 'data: ' + JSON.stringify({model, choices:[{index:0,delta,finish_reason}]}) + '\n\n';
}
async function play(steps, finish = 'tool_calls') {
  const text = steps.map(step => frame(step)).join('') + frame({}, finish) + 'data: [DONE]\n\n';
  const remembered = [];
  const input = new Response(text, { headers: {'content-type':'text/event-stream'} });
  const out = await convertChatToResponses(input, {request, requireUpstreamModel:true,
    rememberToolArguments:(id,args) => remembered.push([id,args])});
  const events = (await out.text()).split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
  const marked = events.filter(e => e.type === 'response.output_item.done' && e.item.type.endsWith('_call'));
  return { remembered, events, marked, end:events.at(-1)?.type };
}

for (const [title, actions, reason] of [
  ['second call cut off by output limit', [shell, action(1,'exec_command','{"cmd":"node')], 'length'],
  ['blank second arguments at output limit', [shell,action(1,'exec_command','')], 'length'],
  ['two complete inputs at output limit', [shell,patch], 'length'],
  ['one complete input at output limit', [shell], 'length'],
  ['malformed ordinary input without output limit', [shell,action(1,'exec_command','{"cmd":')], 'tool_calls'],
  ['ordinary command followed by malformed custom input', [shell,action(1,'apply_patch','{"input":3}')], 'tool_calls'],
  ['patch followed by an invalid argument array', [patch,action(0,'exec_command','[]')], 'tool_calls'],
  ['patch followed by an unknown tool', [patch,action(0,'unknown','{}')], 'tool_calls'],
]) {
  test('a failed action group does not publish a finished action: '+title, async()=>{
    const result = await play([{tool_calls:actions}],reason);
    assert.equal(result.marked.length,0);
    assert.equal(result.events.some(e=>/_(?:arguments|input)\.done$/.test(e.type)),false);
    assert.equal(result.remembered.length,0);
    if (reason === 'length') {
      assert.equal(result.end,'response.incomplete');
      const terminal=result.events.at(-1).response;
      assert.equal(terminal.incomplete_details.reason,'max_output_tokens');
      assert.ok(terminal.output.length);
      assert.ok(terminal.output.every(item=>item.status==='incomplete'));
    } else {
      assert.equal(result.end,'response.failed');
    }
    assert.ok(result.events.some(e=>e.type.endsWith('.delta')), 'keep progress visible');
  });
}

test('a successful mixed group keeps output order, previews and the original custom payload',async()=>{
  const result=await play([{tool_calls:[shell,patch]}]);
  assert.equal(result.end,'response.completed');
  assert.deepEqual(result.marked.map(e=>e.item.call_id),['abc0','abc1']);
  assert.equal(result.marked[0].item.arguments,shell.function.arguments);
  assert.equal(result.marked[1].item.input,'验收\n第二行');
  assert.deepEqual(result.remembered,[['abc1',patch.function.arguments]]);
  assert.equal(result.events.filter(e=>e.type==='response.custom_tool_call_input.delta').map(e=>e.delta).join(''),'验收\n第二行');
  assert.equal(result.events.filter(e=>e.type==='response.function_call_arguments.delta').map(e=>e.delta).join(''),shell.function.arguments);
});

test('an independent no-argument tool and a text-only length stop keep their contracts',async()=>{
  const stopped=await play([{tool_calls:[action(0,'exec_command','')]}],'stop');
  assert.equal(stopped.end,'response.completed');
  assert.equal(stopped.marked[0].item.arguments,'{}');
  const none=await play([{tool_calls:[action(0,'exec_command','')]}]);
  assert.equal(none.end,'response.completed');
  assert.equal(none.marked[0].item.arguments,'{}');
  const partial=await play([{content:'版本记录'}],'length');
  assert.equal(partial.end,'response.incomplete');
  assert.equal(partial.events.at(-1).response.incomplete_details.reason,'max_output_tokens');
  assert.equal(partial.marked.length,0);
});

async function messages(args, finish) {
  const calls=[shell,action(1,'exec_command',args)];
  const body=frame({tool_calls:calls})+frame({},finish)+'data: [DONE]\n\n';
  const response=await convertChatResponse(new Response(body,{headers:{'content-type':'text/event-stream'}}));
  return (await response.text()).split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6)));
}

test('Messages never closes a tool block when the next input is missing at the output limit',async()=>{
  for (const args of ['', '  ', '{"cmd":"no']) {
    const events=await messages(args,'length');
    assert.equal(events.at(-1).type,'error');
    assert.ok(events.some(e=>e.type==='content_block_delta'));
    assert.ok(!events.some(e=>e.type==='content_block_stop'||e.type==='message_stop'));
  }
});

test('Messages preserves ordinary no-argument tools and fully received arguments',async()=>{
  for(const [args,reason] of [['','tool_calls'],['','stop'],['{"cmd":"node --version"}','length']]){
    const events=await messages(args,reason);
    assert.equal(events.at(-1).type,'message_stop');
    assert.equal(events.filter(e=>e.type==='content_block_stop').length,2);
    assert.equal(events.find(e=>e.type==='content_block_delta' && e.index===1).delta.partial_json,args||'{}');
  }
});
