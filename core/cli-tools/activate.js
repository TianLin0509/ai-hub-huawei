'use strict';
// 装好 / 更新好之后让新版立即生效（2026-12-25）：本机自己装的那份版本更低时，把这个组件切到 Hub 刚装好的那份。
// 自己装的更新、或用环境变量 / Hub 设置写死了位置的不动。返回后的结论由界面重新体检显示。
const fs = require('node:fs');
const path = require('node:path');
const { compareVersions } = require('./versions');
const { LOCATED, locatedVersion } = require('./updates');

const VERSION_RE = /\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.]+)?/;
const isComparableVersion = v => { const s = String(v || '').trim(); return Boolean(s) && compareVersions(s, s) !== null; };

function hermesDistVersion(python) {
  if (!python) return '';
  for (const root of [path.dirname(python), path.dirname(path.dirname(python))]) {
    try {
      for (const name of fs.readdirSync(path.join(root, 'Lib', 'site-packages'))) {
        const m = /^hermes[_-]agent-(.+)\.dist-info$/i.exec(name);
        if (m) return m[1];
      }
    } catch (_) {}
  }
  return '';
}

// 定位中心没有条目、各自查找的组件：直接复用与真实启动相同的定位函数获取有效路径、来源和版本。
const RESOLVERS = Object.freeze({
  kimi: env => { const r = require('../kimi-acp-profile').resolveKimiRuntime(env); return r && { path: r.bin, bin: r.bin, source: r.explicit ? 'env-override' : r.source, explicit: !!r.explicit, version: r.version || '' }; },
  qwen: env => { const r = require('../qwen-acp-profile').resolveQwenRuntime(env); return r && { path: r.entryPath, source: r.explicit ? 'env-override' : r.source, explicit: !!r.explicit, version: r.version || '' }; },
  opencode: env => { const r = require('../opencode-cli-profile').resolveOpencodeRuntime(env); return r && { path: r.bin, bin: r.bin, source: r.explicit ? 'env-override' : r.source, explicit: !!r.explicit, version: r.version || '' }; },
  hermes: env => { const r = require('../hermes-cli-profile').resolveHermesRuntime(env); return r && { path: r.python, source: r.explicit ? 'env-override' : r.source, explicit: !!r.explicit, version: r.version || hermesDistVersion(r.python) }; },
  zcode: env => { const r = require('../zcode-acp-profile').resolveZcodeRuntime(env); return r && { path: r.entryPath, source: r.explicit ? 'env-override' : r.source, explicit: !!r.explicit, version: r.version || '' }; },
});

function resolveEffectiveRuntime(id, env = process.env) {
  if (!RESOLVERS[id]) return null;
  try { return RESOLVERS[id](env) || null; } catch { return null; }
}

async function readRuntimeVersion(id, runtime, { env = process.env, run = null } = {}) {
  if (!runtime) return '';
  const direct = VERSION_RE.exec(String(runtime.version || ''));
  if (direct) return direct[0];
  if (!runtime.bin) return '';
  try {
    const raw = await (run || require('./installer').runVersion)(runtime.bin, ['--version'], { env, timeoutMs: 15000 });
    const m = VERSION_RE.exec(String(raw || ''));
    return m ? m[0] : '';
  } catch {
    return '';
  }
}

async function inspectEffectiveRuntime(id, { env = process.env, run = null } = {}) {
  const rt = resolveEffectiveRuntime(id, env);
  if (!rt) return null;
  const version = await readRuntimeVersion(id, rt, { env, run });
  return { path: rt.path || '', source: rt.source, explicit: !!rt.explicit, version };
}

async function verifyEffectiveUpdate(id, { env = process.env, locator = null, run = null, expectedVersion = '' } = {}) {
  if (LOCATED.includes(id)) {
    const loc = (locator || (() => { try { return require('../harness-locator').get(); } catch { return null; } })())?.peek?.(id);
    const c = loc && loc.chosen;
    if (!c) return { status: 'unconfirmed', path: '', source: '', version: '' };
    const ver = locatedVersion(c);
    if (c.source === 'env-override' || c.source === 'setting') {
      return { status: isComparableVersion(ver) ? 'pinned' : 'unconfirmed', pinned: true, path: c.path || '', source: c.source, version: ver };
    }
    if (!ver) return { status: 'unconfirmed', path: c.path || '', source: c.source || '', version: '' };
    const cmp = expectedVersion ? compareVersions(ver, expectedVersion) : 0;
    if (cmp === null) return { status: 'unconfirmed', path: c.path || '', source: c.source || '', version: ver };
    return { status: cmp >= 0 ? 'active' : 'not-switched', path: c.path || '', source: c.source || '', version: ver };
  }
  if (!RESOLVERS[id]) return null;
  const eff = await inspectEffectiveRuntime(id, { env, run });
  if (!eff) return { status: 'unconfirmed', path: '', source: '', version: '' };
  if (eff.source === 'env-override' || eff.explicit) {
    return { status: isComparableVersion(eff.version) ? 'pinned' : 'unconfirmed', pinned: true, path: eff.path, source: 'env-override', version: eff.version };
  }
  if (!eff.version) return { status: 'unconfirmed', path: eff.path, source: eff.source, version: '' };
  const cmp = expectedVersion ? compareVersions(eff.version, expectedVersion) : 0;
  if (cmp === null) return { status: 'unconfirmed', path: eff.path, source: eff.source, version: eff.version };
  if (eff.source === 'hub') return { status: cmp >= 0 ? 'active' : 'not-switched', path: eff.path, source: 'hub', version: eff.version };
  if (eff.source === 'user') return { status: cmp >= 0 ? 'user-newer' : 'not-switched', path: eff.path, source: 'user', version: eff.version };
  return { status: 'unconfirmed', path: eff.path, source: eff.source, version: eff.version };
}

async function activateHubCopy(id, { env = process.env, locator = null, run = null } = {}) {
  if (LOCATED.includes(id)) return (locator || require('../harness-locator').get()).adoptHubManaged(id);
  if (!RESOLVERS[id]) return null;
  const registry = require('./registry');
  const hub = registry.managed(id, env), own = resolveEffectiveRuntime(id, env);
  // 环境变量显式固定路径的保留其优先级，不改 prefer 标记。
  if (!hub || !own || own.explicit || own.source !== 'user') return null;
  const version = await readRuntimeVersion(id, own, { env, run });
  // 读不出版本的（多半已经跑不起来）也换成 Hub 这份：用户刚点了安装 / 更新，要的就是能用的新版。
  if (version && compareVersions(hub.version, version) !== 1) return null;
  registry.setPrefer(id, true, env);
  return hub;
}

module.exports = { activateHubCopy, resolveEffectiveRuntime, inspectEffectiveRuntime, verifyEffectiveUpdate };
