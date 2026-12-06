'use strict';
// 会议页按实际路线写文字（全新用户验收：会议走接口时页面仍写「没找到 CodeAgent」「CodeAgent 未启动」）。
// 输入是会议状态里的 route（core/company-assistant/meeting.js routeInfo）；没有 route（旧后端）时返回 null，页面照旧。
// 叫法与「⚙ 功能使用的 Agent」入口一致：公司模型接口 / 部门 API key 接口。
(function (root) {
  function routeView(state) {
    const r = state && state.route;
    if (!r || typeof r !== 'object') return null;
    if (r.mode === 'interface') {
      const label = r.label || '公司模型接口', models = Array.isArray(r.models) ? r.models : [];
      const from = r.source === 'gateway' ? '部门 API 网关' : '公司模型目录';
      return {
        interface: true, who: label,
        // 走接口不需要 CodeAgent：不读 CodeAgent 模型清单，也就不会报「没找到 CodeAgent」
        needCodeAgentCatalog: false, installHint: '',
        setupText: `选好共享窗口和声音来源。录像和声音只留在本机，${label}只读取提炼后的图文。`,
        line: `会议 AI 走${label}${r.model ? ' · ' + r.model : ''}，不启动 CodeAgent。可用模型 ${models.length} 个（来自${from}），在「⚙ 功能使用的 Agent」里切换。`,
        models,
        footer: (m, busy) => (busy ? `${label} 工作中` : `${label} 已就绪`),
      };
    }
    return {
      interface: false, who: '', needCodeAgentCatalog: true, models: [], line: '',
      installHint: r.needsCodeAgent ? (r.manual ? '会议理解指定了 CodeAgent 会话，但这台电脑没找到可用的 CodeAgent。' : '这台电脑没找到可用的 CodeAgent，也没有可用的公司模型接口或部门 API key。') : '',
      setupText: '', footer: null,
    };
  }
  const api = { routeView };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MeetingRoute = api;
})(typeof window !== 'undefined' ? window : globalThis);
