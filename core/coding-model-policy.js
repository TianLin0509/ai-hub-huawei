'use strict';
// 用于公司模型选择及小队协作。个人配置、共享账号和其他来源仍由原有的启动流程处理。
const enabled = () => require('./distribution').target === 'company';
// 网关与 W3 领用共用一套服务。只接受随包基址及其 HTTPS 版本，拒绝其他主机、端口、路径和用户信息。
function trustedGateway(value) {
  const base = require('./api-gateway').DEFAULT_BASE_URL;
  const url = String(value || '').trim().replace(/\/+$/, '');
  return url === base || url === base.replace(/^http:/, 'https:');
}
function proxyRoute(route, upstream) {
  return route === 'proxy' && (!upstream || ['company', 'gateway'].includes(upstream));
}
// 旧启动中心会附带未展示的套餐默认值。等主进程验证并确定公司来源后才清掉它，
// 否则 DSH 的实际连接走公司代理，协作身份却被当作另一条线路。保留原始存档。
function dshLaunchOptions(kind, opts, resolved) {
  if (!enabled() || !/^deepseek-acp(?:-resume)?$/.test(kind) || opts.deepseekRoute !== 'tokenplan'
      || !proxyRoute(resolved.companyRoute, resolved.companyUpstream)) return opts;
  const current = { ...opts };
  delete current.deepseekRoute;
  return current;
}
module.exports = { enabled, trustedGateway, proxyRoute, dshLaunchOptions };
