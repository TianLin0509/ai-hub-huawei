'use strict';
// Only the user-wide patch. Never execute plugins or resolve credentials during discovery.
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

function file(env, name) {
  const root = env.USERPROFILE || env.HOME;
  const home = env.DSH_HOME || (root && path.join(root, '.dsh'));
  if (!home || !path.isAbsolute(home) || /^[\\/]{2}/.test(home) || !fs.lstatSync(home).isDirectory()) throw Error('home');
  const target = path.join(home, name);
  const stat = fs.lstatSync(target);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw Error('file');
  return target;
}

function available(raw, env = process.env) {
  const c = raw.acp?.companyApi;
  if (c && Object.keys(c).length) return false;
  // A patch may hold only MCP settings. Offer the import only when it would pass.
  try { preview(env); return true; } catch { return false; }
}

function preview(env = process.env) {
  const rows = yaml.load(fs.readFileSync(file(env, 'cordis.patch.yml'), 'utf8'), { schema: yaml.CORE_SCHEMA });
  function config(id) {
    const items = rows.filter(row => row?.id === id);
    if (items.length !== 1 || items[0].disabled) throw Error('ambiguous');
    return items[0].config;
  }
  const { provider, model } = config('agent-default-model');
  const providers = config('llm-pi-ai').providers;
  const entry = Object.hasOwn(providers, provider) && providers[provider];
  if (entry?.api !== 'openai-completions' || entry.headers || entry.apiKey || typeof entry.baseURL !== 'string') throw Error('provider');
  const url = new URL(entry.baseURL);
  const local = ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password
      || /[?#]/.test(url.href)) throw Error('url');
  const ref = entry.apiKeyEnv;
  if (typeof ref !== 'string' || !/^[A-Z][A-Z0-9_]{0,60}_KEY$/i.test(ref) || /^(?:HUB|AI_HUB|CLAUDE_HUB)_/i.test(ref)) throw Error('ref');
  const models = entry.models.map(m => m.id);
  if (!models.includes(model) || models.some(id => typeof id !== 'string' || !id || id.trim() !== id)
      || require('./company-api-config').modelList(models).length !== models.length) throw Error('models');
  return { baseURL: url.href.replace(/\/+$/, ''), model, models, ref };
}

function request(raw, approved, env = process.env) {
  if (!available(raw, env)) throw Error('configured');
  const current = preview(env);
  if (JSON.stringify(current) !== JSON.stringify(approved)) throw Error('changed');
  const { baseURL, model, models, ref } = current;
  let key;
  try {
    const stored = yaml.load(fs.readFileSync(file(env,'.credentials.yaml'),'utf8'), { schema:yaml.CORE_SCHEMA });
    if (stored?.version !== 1) throw Error('version');
    if (Object.hasOwn(stored.refs || {},ref)) key = stored.refs[ref];
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (key === undefined) key = env[ref];
  if (typeof key !== 'string' || !key.trim() || /[\r\n]/.test(key)) throw Error('key');
  return { kind:'deepseek-acp', backend:'api', baseURL, model, models, apiKey:key };
}
function importSettings(raw, approved, env = process.env) {
  const params = request(raw, approved, env);
  const next = require('./company-api-config').withSettings(raw, params);
  // Keep this endpoint private to DSH even when it is stashed while another source is active.
  next.acp.dshImportedEndpoint = params.baseURL;
  return next;
}
module.exports = { available, preview, request, importSettings };
