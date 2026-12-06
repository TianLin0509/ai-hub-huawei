'use strict';
const net = require('node:net');

const netHost = host => String(host || '').toLowerCase().replace(/^\./, '').replace(/^\[|\]$/g, '');
const hostInUrl = host => net.isIP(host) === 6 ? `[${host}]` : host;

function scopeForPortal(portalUrl) {
  let host;
  try {
    const url = new URL(portalUrl);
    if (!['https:', 'http:'].includes(url.protocol)) return null;
    host = netHost(url.hostname);
  } catch { return null; }
  // Keep the portal, the known SSO hosts, and any parent-domain SSO cookie.
  // IP fixtures have no sibling hosts or parent scope.
  const parent = net.isIP(host) ? '' : /^(?:w3|portal)\.(.+)$/.exec(host)?.[1];
  const loginHosts = parent && (parent.includes('.') || ['localhost', 'example'].includes(parent))
    ? ['login', 'sso', 'uniportal'].map(label => `${label}.${parent}`) : [];
  return { loginHosts, hosts: new Set([host, ...loginHosts]), parent: loginHosts.length ? parent : '' };
}

function toParam(c) {
  const domain = String(c.domain || '').toLowerCase();
  const host = netHost(domain);
  const hostOnly = !domain.startsWith('.');
  const path = c.path || '/';
  if (!host || !path.startsWith('/') || typeof c.name !== 'string' || !c.name || typeof c.value !== 'string' || c.partitionKeyOpaque) return null;
  if (c.name.startsWith('__Host-') && (!hostOnly || !c.secure || path !== '/')) return null;
  const param = { name: c.name, value: c.value, path, secure: !!c.secure, httpOnly: !!c.httpOnly };
  if (hostOnly) {
    const scheme = c.secure || c.sourceScheme === 'Secure' ? 'https' : 'http';
    const port = Number.isInteger(c.sourcePort) && c.sourcePort > 0 ? `:${c.sourcePort}` : '';
    param.url = `${scheme}://${hostInUrl(host)}${port}/`;
  } else param.domain = domain;
  if (['Strict', 'Lax', 'None'].includes(c.sameSite)) param.sameSite = c.sameSite;
  if (!c.session && Number.isFinite(c.expires) && c.expires > 0) param.expires = c.expires;
  if (['Low', 'Medium', 'High'].includes(c.priority)) param.priority = c.priority;
  if (c.partitionKey) param.partitionKey = c.partitionKey;
  if (['Unset', 'NonSecure', 'Secure'].includes(c.sourceScheme)) param.sourceScheme = c.sourceScheme;
  if (Number.isInteger(c.sourcePort) && (c.sourcePort === -1 || c.sourcePort > 0)) param.sourcePort = c.sourcePort;
  return param;
}

function prepareCookies(all, { portalUrl = '', filter = null } = {}) {
  const scope = scopeForPortal(portalUrl);
  const list = Array.isArray(all) ? all : [];
  const params = [];
  for (const c of list) {
    if (!c || !scope) continue;
    const host = netHost(c.domain);
    if (!scope.hosts.has(host) && !(host === scope.parent && String(c.domain).startsWith('.'))) continue;
    if (filter && !filter(c)) continue;
    const p = toParam(c);
    if (p) params.push(p);
  }
  return { params, skipped: list.length - params.length };
}

async function setCookies(send, params, contextId) {
  if (!params.length) return 0;
  const write = async (cookies, ms) => {
    try {
      const result = await send('Storage.setCookies', { cookies, browserContextId: contextId }, ms);
      return !!(result?.result && !result.error);
    } catch { return false; }
  };
  if (await write(params, 8000)) return 0;
  let failed = 0;
  for (const p of params) if (!await write([p], 3000)) failed += 1;
  return failed;
}

module.exports = { scopeForPortal, prepareCookies, setCookies };
