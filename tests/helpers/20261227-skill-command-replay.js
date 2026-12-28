'use strict';
// 只回放脱敏的 find 参数，绝不把模型输出交给 shell，也不接受安装编号或访问地址。
// 调用方限制在临时员工助手目录或只读目录缓存。回执只返回命中数字，不回传目录内容。
const assert = require('node:assert/strict');
const matches = {
  meeting: /wenote|纪要|会议记录|meeting/i, approve: /审批|approve/i, 'meeting-plugin': /会议|纪要|meeting/i,
  group: /消息|群聊|message|chat/i, 'welink-plugin': /welink/i, ppt: /ppt|演示|幻灯|胶片|slide/i,
  expense: /报销|auto-sse|费用|expense/i, review: /检视|评审|审查|review/i,
  search: /搜|查资料|检索|search/i, unit: /单测|单元测试|unit.?test|developer-test/i,
  weekly: /周报|weekly/i, excel: /excel|表格|xlsx/i, todo: /待办|todo/i,
  lookup: /通讯录|查人|同事|人员|工号|people|contact/i, leave: /请假|休假|leave/i, daily: /日报|daily/i,
  'dts-plugin': /提单|dts|工单|问题单|故障单/i,
};
async function replay(request, encoded, afterFind) {
  assert(encoded && /^[\w-]{8,16000}$/.test(encoded));
  const rows = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  assert(Array.isArray(rows) && rows.length > 0 && rows.length <= 50);
  const tally = [];
  for (const [id, purpose, args] of rows) {
    assert(Number.isInteger(id) && id > 0 && id < 1000 && Object.hasOwn(matches, purpose));
    assert(Array.isArray(args) && args[0] === 'find' && [3, 5, 7].includes(args.length) && args.includes('--query'));
    for (let i = 1; i < args.length; i += 2) {
      assert(['--query', '--source', '--target'].includes(args[i]));
      assert(typeof args[i + 1] === 'string' && /^[\p{L}\p{N} _+.-]{1,60}$/u.test(args[i + 1]));
    }
    const a = await request(...args);
    const target = args.includes('--target') ? args[args.indexOf('--target') + 1] : 'codeagent';
    assert.equal(a.target, target);
    const index = a.results.findIndex(row => matches[purpose].test([row.name, row.title, row.description].join(' '))
      && (!purpose.endsWith('-plugin') || (row.kind === 'extension' && row.source === 'inner' && !row.ticket)));
    if (target === 'dsh' && /插件|扩展|plugin/i.test(args[args.indexOf('--query') + 1])) {
      assert(a.results.every(row => row.kind === 'extension' && row.source === 'inner' && !row.ticket));
    }
    tally.push([id, a.matched, index + 1, a.results.filter(x => x.ticket).length]);
    if (afterFind) await afterFind(id, args, a);
  }
  return tally;
}
module.exports = replay;
