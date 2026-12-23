'use strict';
// #3049（12-22 用户反馈）：工具按需网关等共享后台把子进程的 USERPROFILE / HOME 改成镜像目录（里面特意没有 .ai-hub-community），
// 卡片会话里 hub-team / hub 认领结构化会话身份时按 os.homedir() 找 Hub 的端口登记 endpoint.json，找不到 → 报缺 4 个身份变量。
// 旧代码：认领不进（没有 CLAUDE_HUB_SERVE_CLAIM）。全部为临时目录与合成数据，不起 Hub、不联网。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { applyShadowHome } = require('../core/codeagent-serve');
const identity = require('../scripts/hub-identity');

function temp(t) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-identity-3049-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; }
// 在「子进程」视角下跑：当前进程的用户目录就是镜像目录（os.homedir() 读 USERPROFILE / HOME）
function asChild(env, fn) {
  const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, CLAUDE_HUB_DATA_DIR: process.env.CLAUDE_HUB_DATA_DIR };
  process.env.USERPROFILE = env.USERPROFILE; process.env.HOME = env.HOME; delete process.env.CLAUDE_HUB_DATA_DIR;
  try { return fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

test('镜像用户目录下运行 hub-team --hub-session：按真实用户目录找到端口登记，进入认领模式', t => {
  const root = temp(t), real = path.join(root, 'real-home'), shadow = path.join(root, 'data', 'member-card-settings', 'home-lazymcp-abc');
  fs.mkdirSync(path.join(real, '.ai-hub-community', 'hub-identity'), { recursive: true }); fs.mkdirSync(shadow, { recursive: true });
  fs.writeFileSync(path.join(real, '.ai-hub-community', 'hub-identity', 'endpoint.json'), JSON.stringify({ port: 43210, hubPid: process.pid, at: Date.now() }));
  const env = applyShadowHome({ USERPROFILE: real, HOME: real, PATH: process.env.PATH }, shadow);
  assert.equal(env.USERPROFILE, shadow, '镜像照旧生效');
  assert.equal(env.AI_HUB_REAL_HOME, real, '记下真实用户目录');
  const r = asChild(env, () => identity.resolveEnv(['status', '--hub-session', 'abcd1234'], env));
  assert.deepEqual(r.argv, ['status']);
  assert.equal(r.env.CLAUDE_HUB_SERVE_CLAIM, '1', '进入认领模式（旧代码找不到登记文件，原样返回环境）');
  assert.equal(r.env.CLAUDE_HUB_PORT, '43210');
  assert.equal(r.env.CLAUDE_HUB_SESSION_ID, 'abcd1234');
});

test('嵌套改写不覆盖已记下的真实目录；没有镜像时不加变量；隔离实例的 CLAUDE_HUB_DATA_DIR 仍优先', t => {
  const root = temp(t);
  const once = applyShadowHome({ USERPROFILE: path.join(root, 'real'), HOME: path.join(root, 'real') }, path.join(root, 'shadow1'));
  const twice = applyShadowHome({ ...once }, path.join(root, 'shadow2'));
  assert.equal(twice.AI_HUB_REAL_HOME, path.join(root, 'real'));
  assert.equal(applyShadowHome({ USERPROFILE: 'x' }, '').AI_HUB_REAL_HOME, undefined);
  const iso = path.join(root, 'iso-data');
  fs.mkdirSync(path.join(iso, 'hub-identity'), { recursive: true });
  fs.writeFileSync(path.join(iso, 'hub-identity', 'endpoint.json'), JSON.stringify({ port: 43211, hubPid: process.pid }));
  const env = { ...once, CLAUDE_HUB_DATA_DIR: iso };
  assert.equal(identity.endpointFile(env), path.join(iso, 'hub-identity', 'endpoint.json'));
});
