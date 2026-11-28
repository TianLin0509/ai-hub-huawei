#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { pack } = require('../core/app-update/manual-package');
const { validateManifest } = require('../core/app-update/manifest');
async function makeHubup(assetDir) {
  const dir = path.resolve(assetDir);
  const manifestBuf = await fs.promises.readFile(path.join(dir, 'latest.json'));
  const sigBuf = await fs.promises.readFile(path.join(dir, 'latest.json.sig'));
  const m = validateManifest(manifestBuf.toString('utf8'));
  if (!m.incremental) throw new Error('latest.json 没有完整更新包');
  return pack({ manifestBuf, sigBuf, payloadPath: path.join(dir, m.incremental.file), outPath: path.join(dir, `AIHubHuawei-${m.version}-手动更新包.hubup`) });
}
if (require.main === module) {
  if (!process.argv[2]) { console.error('用法：node scripts/make-hubup.js <资产目录>'); process.exitCode = 1; }
  else makeHubup(process.argv[2]).then(r => console.log(JSON.stringify({ ok: true, version: r.version, path: r.path, payloadBytes: r.payloadLength })))
    .catch(e => { console.error(e.message); process.exitCode = 1; });
}
module.exports = { makeHubup };
