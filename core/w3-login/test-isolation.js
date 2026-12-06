'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function realDirectory(dir) {
  if (!dir || !path.isAbsolute(dir)) return '';
  const real = fs.realpathSync.native(dir);
  return fs.statSync(real).isDirectory() ? real : '';
}

function insideRealDirectory(parent, child) {
  try {
    const root = realDirectory(parent), target = realDirectory(child);
    if (!root || !target) return false;
    const rel = path.relative(root, target);
    return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
  } catch { return false; }
}

function w3TestHooksEnabled({ dataDir, env = process.env, tempDir = os.tmpdir(), home = os.homedir() }) {
  const e2e = env.CLAUDE_HUB_E2E === '1' && ['hidden', 'background'].includes(env.CLAUDE_HUB_E2E_WINDOW_MODE);
  if (!e2e && env.AI_HUB_W3_TEST_HOOKS !== '1') return false;
  if (!insideRealDirectory(tempDir, dataDir)) return false;
  try {
    const target = realDirectory(dataDir);
    for (const name of ['.ai-hub-community', '.claude-session-hub']) {
      const prod = path.join(home, name);
      if (fs.existsSync(prod) && (path.relative(realDirectory(prod), target) === '' || insideRealDirectory(prod, target))) return false;
    }
    return true;
  } catch { return false; }
}

module.exports = { insideRealDirectory, w3TestHooksEnabled };
