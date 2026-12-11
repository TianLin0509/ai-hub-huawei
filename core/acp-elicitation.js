'use strict';
// ACP form elicitation uses the restricted MCP primitive schema. Reject
// unsupported forms rather than silently dropping a requested field.
function validateValue(value, schema, name) {
  if (!schema || typeof schema !== 'object') throw new Error('无效的提问字段：' + name);
  if (schema.oneOf) {
    if (!schema.oneOf.some(s => Object.hasOwn(s, 'const') && s.const === value)) throw new Error('请选择有效答案：' + name);
    return;
  }
  if (schema.anyOf) {
    if (!schema.anyOf.some(s => Object.hasOwn(s, 'const') && s.const === value)) throw new Error('请选择有效答案：' + name);
    return;
  }
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum)) throw new Error('无效的提问字段：' + name);
    if (!schema.enum.includes(value)) throw new Error('请选择有效答案：' + name);
    // 只写 enum 不写 type 的字段（不规范的外部 MCP 服务器）表单照样画成下拉框；
    // 命中候选即为有效答案，与 oneOf/anyOf 一样不再按类型分派（Issue #1001）。
    if (schema.type === undefined) return;
  }
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string') throw new Error('请填写文字：' + name);
      if (schema.minLength != null && value.length < schema.minLength) throw new Error('答案过短：' + name);
      if (schema.maxLength != null && value.length > schema.maxLength) throw new Error('答案过长：' + name);
      break;
    case 'integer':
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value))) throw new Error('请填写有效数字：' + name);
      if (schema.minimum != null && value < schema.minimum || schema.maximum != null && value > schema.maximum) throw new Error('数字超出范围：' + name);
      break;
    case 'boolean': if (typeof value !== 'boolean') throw new Error('请填写是或否：' + name); break;
    case 'array':
      if (!Array.isArray(value)) throw new Error('请填写多选答案：' + name);
      if (schema.minItems != null && value.length < schema.minItems || schema.maxItems != null && value.length > schema.maxItems) throw new Error('选项数量不符：' + name);
      if (schema.uniqueItems && new Set(value).size !== value.length) throw new Error('答案不能重复：' + name);
      value.forEach(v => validateValue(v, schema.items, name)); break;
    default: throw new Error('未支持的提问类型：' + schema.type);
  }
}
function validateElicitation(result, schema) {
  if (!['accept','decline','cancel'].includes(result?.action)) throw new Error('提问响应无效');
  if (result.action !== 'accept') return { action: result.action };
  if (schema?.type !== 'object') throw new Error('未支持的提问表单');
  const content = result.content;
  if (!content || typeof content !== 'object' || Array.isArray(content)) throw new Error('提问回答无效');
  for (const name of schema.required || []) if (!Object.hasOwn(content,name)) throw new Error('请回答：' + name);
  for (const [name,value] of Object.entries(content)) {
    if (!Object.hasOwn(schema.properties || {},name)) throw new Error('未知提问字段：' + name);
    validateValue(value,schema.properties[name],name);
  }
  return { action:'accept', content };
}
// 逐项表单（renderer/elicitation-form.js）只画得出、也只校验得了这些字段：字符串 / 数字 / 布尔（可带候选），
// 以及候选项固定的多选数组。嵌套对象、没有候选的数组等返回 false，界面退回 JSON 文本框（2026-12-07 复审）。
// 与 renderer/elicitation-form.js 的 buildElicitationFields 严格对齐（2026-12-07 第 2 轮复审）：
// 表单只认单选的 oneOf / enum、多选的 items.anyOf / items.enum，而且每个选项都要带 const；
// spec.anyOf、items.oneOf、可空联合（type 是数组）、空选项、不带 const 的分支一律画不出或校验不过，退回 JSON 文本框。
const SCALAR = ['string', 'integer', 'number', 'boolean'];
const constList = list => Array.isArray(list) && list.length > 0 && list.every(item => item && typeof item === 'object' && Object.hasOwn(item, 'const'));
const enumList = list => Array.isArray(list) && list.length > 0;
function supportedField(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return false;
  if (spec.anyOf !== undefined) return false;
  if (spec.type === 'array') {
    if (spec.oneOf !== undefined || spec.enum !== undefined) return false;
    const items = spec.items || {};
    if (items.oneOf !== undefined) return false;
    if (items.anyOf !== undefined) return constList(items.anyOf);
    return enumList(items.enum);
  }
  if (spec.type !== undefined && !SCALAR.includes(spec.type)) return false;
  if (spec.oneOf !== undefined) return constList(spec.oneOf);
  if (spec.enum !== undefined) return enumList(spec.enum);
  return SCALAR.includes(spec.type);
}
function isFormSchema(schema) {
  if (!schema || schema.type !== 'object') return false;
  const fields = Object.values(schema.properties || {});
  return fields.length > 0 && fields.every(supportedField);
}
module.exports = { validateElicitation, isFormSchema };
