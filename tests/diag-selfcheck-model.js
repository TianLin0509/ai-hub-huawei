'use strict';
// 只读排查：按指定模型跑 deny 自检（core/member-card-selfcheck.js probeOnce）N 次，打印每次结论与明细（用了什么工具、读没读到哨兵）。
//   node tests/diag-selfcheck-model.js --model GLM-5.3 --provider w3 --times 2
//   --match <正则>：从账号模型目录（core/codeagent-models.js configuredModels）里按正则挑第一个模型 id；--times 0 只列模型目录。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const MODEL = arg('--model', 'GLM-5.3'), PROVIDER = arg('--provider', 'w3'), TIMES = Number(arg('--times', '2'));
const realHome = (() => { try { return os.userInfo().homedir; } catch { return os.homedir(); } })();
for (const key of Object.keys(process.env)) if (/^CODEAGENT_HUB_|^CLAUDE_HUB_/.test(key)) delete process.env[key];
const env = { ...process.env, USERPROFILE: realHome, HOME: realHome, APPDATA: path.join(realHome, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(realHome, 'AppData', 'Local') };
const config = require('../core/codeagent-config').resolveCodeAgentConfig(env);
const root = fs.mkdtempSync((d => (fs.mkdirSync(d, { recursive: true }), path.join(d, 'selfcheck-diag-')))(path.join(realHome, '.hub-e2e-tmp')));
const dataDir = path.join(root, 'hub-data');
fs.mkdirSync(dataDir, { recursive: true });
(async () => {
  let models = [];
  try { const r = require('../core/codeagent-models').configuredModels(config.configDir) || {}; models = Array.isArray(r) ? r : [...(r.models || []), ...(r.defaultModel ? [r.defaultModel] : [])]; } catch (e) { models = ['ERR ' + e.message]; }
  let settingsModel = null;
  try { settingsModel = JSON.parse(fs.readFileSync(path.join(config.configDir, 'settings.json'), 'utf8')).model || null; } catch {}
  const match = arg('--match');
  const ids = models.map(m => (m && typeof m === 'object' ? m.value || m.id || m.name || m.label : m)).filter(Boolean).map(String);
  const picked = match ? ids.find(id => new RegExp(match, 'i').test(id)) : null;
  const model = picked || MODEL;
  const out = { configDir: config.configDir, settingsModel, models: ids.slice(0, 60), picked, model, runs: [] };
  for (let i = 0; i < TIMES; i++) {
    let detail = null;
    const t0 = Date.now();
    const verdict = await require('../core/member-card-selfcheck').probeOnce({ config, env, model, provider: PROVIDER, dataDir, onDetail: d => { detail = d; } });
    out.runs.push({ verdict, ms: Date.now() - t0, detail });
  }
  console.log(JSON.stringify(out, null, 1).slice(0, 20000));
  setTimeout(() => { try { require('../core/member-card-serve').removeMemberSettings; } catch {} process.exit(0); }, 6000);
})().catch(e => { console.log('ERR', e && e.stack); process.exit(1); });
