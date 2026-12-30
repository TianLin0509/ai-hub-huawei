'use strict';

// Read data only. Never load the user's Cordis plugins, evaluate !!js, or
// serialize a parsed document into a launch patch or diagnostic.
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');
const expression = Symbol('computed');
const schema = yaml.CORE_SCHEMA.extend([
  new yaml.Type('tag:yaml.org,2002:js', { kind:'scalar', construct:()=>expression }),
]);
const plugins = new Set(['@deepseek-ai/dsh-mcp-manager/server','@deepseek-ai/dsh-mcp-client']);
const record = x => x && typeof x === 'object' && !Array.isArray(x);
const keyOf = name => name.trim().toLowerCase();

function readPatch(file) {
  let raw;
  try {
    if (fs.statSync(file).size > 4 * 1024 * 1024) throw Error('size');
    raw = fs.readFileSync(file,'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw Error('无法读取工具配置');
  }
  const rows = yaml.load(raw, { schema });
  if (rows == null) return [];
  if (!Array.isArray(rows)) throw Error('配置格式不正确');
  return rows;
}

function apply(rows, entries, source) {
  for (const row of rows) {
    if (!record(row)) continue;
    for (const add of Array.isArray(row.insert) ? row.insert : []) {
      if (!record(add) || typeof add.id !== 'string') continue;
      if (plugins.has(add.name) || add.id === 'mcp-manager') entries.set(add.id,{...add,source});
    }
    if (typeof row.id !== 'string') continue;
    const old = entries.get(row.id);
    if (!old && row.id !== 'mcp-manager') continue;
    // A switch is a separate patch; a config edit replaces the config.
    entries.set(row.id,{...old,...row,source});
  }
}

function readNativeMcp(home) {
  const servers = new Map(), issues = [];
  if (!home || !path.isAbsolute(home)) return {servers,issues};
  const read = source => {
    const dir = source === 'shared' ? home : path.join(home,'profiles',source);
    try { return readPatch(path.join(dir,'cordis.patch.yml')); }
    catch {
      // YAML errors contain input snippets, which may include credentials.
      issues.push({source,reason:'read'});
      return null;
    }
  };
  const shared = read('shared');
  if (!shared) return {servers,issues};
  const put = (source, name, config, disabled) => {
    if (typeof name !== 'string' || !name.trim() || !record(config)) {
      issues.push({source,reason:'entry'});
      return;
    }
    const key = keyOf(name);
    const old = servers.get(key);
    // A shared definition wins. A disabled duplicate cannot silently become
    // active just because another surface still has a copy.
    if (old && old.source === 'shared' && source !== 'shared') return;
    const enabled = (disabled === undefined || disabled === false) &&
      (config.enabled === undefined || config.enabled === true);
    if (old && !old.enabled && enabled && source !== 'shared') return;
    const {serverName,enabled:flag,...options} = config;
    const item = {name:name.trim(),source,enabled};
    // Explicit access only. JSON.stringify(Map) and JSON.stringify(item)
    // must not disclose any arguments, endpoint, headers or environment.
    Object.defineProperty(item,'options',{value:options});
    servers.set(key,item);
  };
  // A profile's manager switch applies only to that profile. Definitions in
  // the common file must also work when neither profile can be parsed.
  const common=new Map();
  apply(shared,common,'shared');
  const overrides=shared.filter(row=>record(row) && typeof row.id==='string' &&
    (!common.has(row.id) || (row.id==='mcp-manager' && !common.get(row.id).config)));
  for (const source of ['web','desktop','shared']) {
    const rows = source==='shared' ? shared : read(source);
    if (!rows) continue;
    const entries = source==='shared' ? common : new Map();
    if(source!=='shared'){
      apply(rows,entries,source);
      for(const id of common.keys())if(id!=='mcp-manager'||common.get(id).config)entries.delete(id);
      for(const patch of overrides)if(entries.has(patch.id)){
        entries.set(patch.id,{...entries.get(patch.id),...patch,source});
      }
    }
    for (const [id,row] of entries) {
      if (id === 'mcp-manager') {
        const configured=row.config?.servers;
        if (record(configured)) for (const [name,cfg] of Object.entries(configured))
          put(row.source,name,cfg,row.disabled);
      } else if (plugins.has(row.name)) {
        put(row.source,row.config?.serverName,row.config,row.disabled);
      }
    }
  }
  return {servers,issues};
}

module.exports = {readNativeMcp};
