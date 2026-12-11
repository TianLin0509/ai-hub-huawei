'use strict';
// Issue #1001：外部 MCP 服务器给的选项字段只写 enum、没写 type，表单照样画成下拉框，
// 但用户选了合法选项提交时报「未支持的提问类型：undefined」。
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateElicitation, isFormSchema } = require('../core/acp-elicitation.js');

const schema = { type: 'object', properties: { mode: { enum: ['fast', 'slow'] } }, required: ['mode'] };

test('#1001 untyped enum field: the form is drawn and a listed option is accepted', () => {
  assert.equal(isFormSchema(schema), true);
  assert.deepEqual(validateElicitation({ action: 'accept', content: { mode: 'fast' } }, schema),
    { action: 'accept', content: { mode: 'fast' } });
});

test('#1001 untyped enum field still rejects an option that is not listed', () => {
  assert.throws(() => validateElicitation({ action: 'accept', content: { mode: 'other' } }, schema), /请选择有效答案：mode/);
});

test('#1001 typed enum keeps its type check; non-array enum is rejected as invalid', () => {
  const typed = { type: 'object', properties: { n: { type: 'integer', enum: [1, 2] } } };
  assert.deepEqual(validateElicitation({ action: 'accept', content: { n: 2 } }, typed).content, { n: 2 });
  assert.throws(() => validateElicitation({ action: 'accept', content: { n: 3 } }, typed), /请选择有效答案/);
  const bad = { type: 'object', properties: { m: { type: 'string', enum: 'fast' } } };
  assert.throws(() => validateElicitation({ action: 'accept', content: { m: 'fast' } }, bad), /无效的提问字段：m/);
});

test('#1001 a field with neither type nor options is still refused', () => {
  const none = { type: 'object', properties: { x: {} } };
  assert.throws(() => validateElicitation({ action: 'accept', content: { x: 'a' } }, none), /未支持的提问类型/);
});

test('#1001 the drop-down path: reading the chosen option from the form submits it', () => {
  const { readElicitationAnswer } = require('../renderer/elicitation-form.js');
  const spec = schema.properties.mode;
  const fields = [{ name: 'mode', spec, input: { value: JSON.stringify('slow') }, choices: spec.enum.map(v => ({ const: v })) }];
  assert.deepEqual(readElicitationAnswer(fields, schema), { action: 'accept', content: { mode: 'slow' } });
});
