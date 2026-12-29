import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodexAdapter, MODEL_DS, MODEL_GLM } from '../core/company-proxy/adapters.mjs';

// The desktop asks for a thread title using the Responses structured output field.
// A normal prose response is ignored by the client. Company chat accepts neither
// the text.format control nor arbitrary top-level fields.
const base = { role: 'user', content: 'Generate a short title for this task.' };
const input = [base];
const properties = { title: { type: 'string', description: 'INERT_SCHEMA_DESCRIPTION' } };
const schema = { type: 'object', required: ['title'], properties, additionalProperties: false };
const format = { type: 'json_schema', name: 'title', strict: true, schema };
const tools = [{ type: 'custom', name: 'apply_patch' }];
const adapter = createCodexAdapter({ defaultModel: MODEL_DS });
const toChat = args => adapter.convertRequest({ model: MODEL_DS, stream: true, input, tools, ...args });

for (const model of [MODEL_DS, MODEL_GLM]) {
  test(model + '：Codex 自动标题经 chat 仍保留 JSON 格式和 title 字段，正文与工具不变', () => {
    for (const instructions of ['', 'Follow the project rules.']) {
      const req = { model, instructions, text: { format } };
      const first = toChat(req);
      const plain = toChat({ model, instructions });
      assert.equal(first.messages[0].role, 'system');
      assert.ok(first.messages[0].content.startsWith(instructions));
      assert.match(first.messages[0].content, /JSON[^\n]*title/);
      assert.deepEqual(first.messages.slice(1), input);
      assert.deepEqual(Object.keys(first), Object.keys(plain));
      assert.deepEqual(first.tools, plain.tools);
      assert.equal(first.model, model);
      assert.doesNotMatch(JSON.stringify(first), /INERT_SCHEMA_DESCRIPTION/);
      assert.deepEqual(toChat(req), first);
    }
  });
}

test('普通对话提到标题、其他结构和不完整的约束不触发标题提示', () => {
  const plain = toChat({});
  for (const item of [
    null, {type: 'text'}, {type: 'json_object'}, {type: 'json_schema'},
    { ...format, schema: { ...schema, required: [] } },
    { ...format, schema: { ...schema, properties: { title: { type: 'number' } } } },
    { ...format, schema: { ...schema, properties: { ...properties, notes: { type: 'string' } } } },
    { ...format, schema: { ...schema, required: ['name'] } },
  ]) assert.deepEqual(toChat({ text: { format: item } }), plain);
});
