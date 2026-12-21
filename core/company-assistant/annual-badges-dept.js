'use strict';
// 年度徽章：伙伴的部门与级别（2026-12-20 做部门开关；12-21 定「部门和级别都显示」，同一个开关，关了都不显示）。
// 只读一次通讯录 contact detail（最多 10 个账号，一批），只取部门和任职级别两样；工号、电话、邮箱等字段一律不读。
// 级别只在本机显示（卡片与分享长图，跟随开关）：不交给模型、不写日志。
// 查不到、超时、WeLink 未连通都静默返回空表：部门和级别只是锦上添花，不能拖住或打断徽章生成。
const { parseJson } = require('./welink');
const { matchContactDetailUser } = require('./identity');

// 真机形状（2026-12-20 绿区 welink-cli 1.0.20 contact detail 实测，只看了字段名）：users[].deptInfoList[]，
// 每项有 isMainDept、deptNameCn（本级）、deptAllNameCn（全路径，以「>」分隔，末级即 deptNameCn）；顶层 basicLevelDeptNameCn 常为空。
// 先取主部门的全路径，其余写法只作兜底。
const FIELDS = ['deptAllNameCn', 'deptNameCn', 'basicLevelDeptNameCn', 'deptName', 'departmentName'];

function pick(user) {
  const list = Array.isArray(user?.deptInfoList) ? user.deptInfoList.filter(x => x && typeof x === 'object') : [];
  const main = list.find(x => Number(x.isMainDept) === 1) || list[0];
  for (const src of [main, user]) {
    const hit = src && fromFields(src);
    if (hit) return hit;
  }
  return '';
}
function fromFields(user) {
  for (const key of FIELDS) {
    const v = user?.[key];
    const text = Array.isArray(v) ? v.filter(x => typeof x === 'string').join('/') : typeof v === 'string' ? v : '';
    if (!text.trim()) continue;
    // 路径形式（以「>」「/」「\」分隔；「-」可能是部门名的一部分，不当分隔）只显示最后两级，避免整条组织链挤满卡片。
    const parts = text.split(/\s*[/\\>＞]\s*/).map(s => s.trim()).filter(Boolean);
    const short = parts.slice(-2).join(' · ').replace(/[\u0000-\u001f<>]/g, '').slice(0, 40);
    if (short) return short;
  }
  return '';
}

// 级别（2026-12-21 黄区 welink-cli contact detail 实测，只看了字段名和值的形状）：users[].defineInfoList[] 里
// configKeyId 为 APPOINT_GRADE 的一项，KeyFiledValue 形如「16」或「16-17」，10 位伙伴里 7 位有值。
// 只认这两种纯数字写法，其他写法（空白、带字母、带汉字）一律当没有，不猜。postsRank 等字段实测全空，不读。
function grade(user) {
  const list = Array.isArray(user?.defineInfoList) ? user.defineInfoList : [];
  const hit = list.find(x => x && x.configKeyId === 'APPOINT_GRADE');
  const v = typeof hit?.KeyFiledValue === 'string' ? hit.KeyFiledValue.trim() : '';
  const m = /^(\d{1,2})(?:\s*-\s*(\d{1,2}))?$/.exec(v);
  return m ? (m[2] ? m[1] + '-' + m[2] : m[1]) : '';
}

async function departments(run, ids, { timeoutMs = 8000 } = {}) {
  const want = [...new Set((ids || []).filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()))].slice(0, 20);
  const out = new Map();
  if (!want.length) return out;
  try {
    const r = await run(['contact', 'detail', ...want], { timeoutMs });
    const data = parseJson(r?.stdout);
    if (Number(r?.code || 0) !== 0 || !data || String(data.code) !== '0' || !Array.isArray(data.users)) return out;
    for (const user of data.users) {
      const dept = pick(user), level = grade(user);
      if (!dept && !level) continue;
      for (const id of matchContactDetailUser(user, want)) if (!out.has(id)) out.set(id, { dept, level });
    }
  } catch { /* 部门和级别可缺省 */ }
  return out;
}

module.exports = { departments, pick, grade };
