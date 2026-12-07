// The proxy process itself runs without outbound proxy variables (main/company-proxy-service.js moves the
// originals into AI_HUB_INHERITED_PROXY_ENV): it only talks to the internal gateway and the company upstream.
// Command-line tools it starts (the CodeAgent CLI during signing) get the originals back, so their behavior is unchanged.
const INHERITED_PROXY_NAMES = new Set(['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY']);

export function restoreInheritedProxyEnv(env) {
  const raw = env.AI_HUB_INHERITED_PROXY_ENV;
  delete env.AI_HUB_INHERITED_PROXY_ENV;
  if (typeof raw !== 'string' || !raw) return env;
  let kept;
  try { kept = JSON.parse(raw); } catch { return env; }
  if (!kept || typeof kept !== 'object') return env;
  for (const [name, value] of Object.entries(kept)) {
    if (INHERITED_PROXY_NAMES.has(name) && typeof value === 'string' && env[name] === undefined) env[name] = value;
  }
  return env;
}
