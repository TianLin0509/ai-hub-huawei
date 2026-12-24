'use strict';
// 功能界面上「这次由谁作答」的如实叫法（2026-12-06）：路线从运行时取，不写死。
//   首选接口 → 「公司模型接口」/「部门 API key 接口」/「自有 API「名字」 接口」（与设置页 ⚙ 入口、问问 Hub 面板同一叫法）；
//   接口刚失败、30 分钟内先用原路径 → 「已改用 X」（可改回）；
//   没有接口（运行时不在、两种来源都没有、用户选了卡片/终端/一问一答）→ 原路径的名字（如 CodeAgent）。
// 只读：只调 resolveRuntime / downgraded，不发请求。

// route：运行计划或结果 { source, gatewayId }；另加的自有 API 写它自己的名字，不写成部门 API key。
function ifaceLabel(route, dataDir) {
  if (route?.source !== 'gateway') return '公司模型接口';
  if (!route.gatewayId) return '部门 API key 接口';
  return `${require('./feature-agent-choice').ifaceSourceName(dataDir || require('./data-dir').getHubDataDir(), route)} 接口`;
}

function pick(runtime) {
  if (typeof runtime === 'function') { try { return runtime() || null; } catch { return null; } }
  return runtime || null;
}

/**
 * @param {string} feature  运行时功能编号（text / forum / …）
 * @param {{runtime?:object|Function|null, legacy?:string, dataDir?:string}} [o]
 * @returns {{via:'interface'|'legacy', label:string, title:string, source?:string, model?:string, downgraded?:boolean, revert?:boolean}}
 */
function describe(feature, { runtime = null, legacy = 'CodeAgent', dataDir } = {}) {
  const rt = pick(runtime);
  let plan = null;
  try { plan = rt?.resolveRuntime ? rt.resolveRuntime(feature, dataDir ? { dataDir } : undefined) : null; } catch { plan = null; }
  if (plan && plan.mode === 'interface') {
    const label = ifaceLabel(plan, dataDir);
    return { via: 'interface', label, source: plan.source || 'company', model: plan.model || '',
      title: `先用${label}${plan.model ? `（${plan.model}）` : ''}作答；接口不可用时改用 ${legacy}` };
  }
  let down = null;
  try { down = plan && rt.downgraded ? rt.downgraded(feature) : null; } catch { down = null; }
  if (down) return { via: 'legacy', label: `已改用 ${legacy}`, downgraded: true, revert: true,
    title: `接口刚才没调通（${down.reason || '原因未知'}），30 分钟内先用 ${legacy}` };
  return { via: 'legacy', label: legacy, title: `由 ${legacy} 作答` };
}

/** 一次调用完成后的实际路线（返回值里的 via / source）。 */
function ofResult(result, legacy = 'CodeAgent') {
  return result && result.via === 'interface' ? ifaceLabel(result) : legacy;
}

module.exports = { describe, ofResult, ifaceLabel };
