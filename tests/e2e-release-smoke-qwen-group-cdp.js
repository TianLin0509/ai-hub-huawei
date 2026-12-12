'use strict';
// 发版冒烟一项：群聊加千问收一轮（总负责人 #796，12-12；起因：322 候选包上群里千问 60 秒「启动未确认」，单测与源码树冒烟都没发现）。
// 复用 tests/e2e-gc-kimi-qwen-real-cdp.js：--kinds qwen --rounds 1 --skip-install（不在冒烟里装东西）。
//   HUB_SMOKE_EXE=<装好的 AI Hub Community.exe>：用安装包跑（发版准入要用这次要发的包）；不给就用当前代码树。
//   有部门网关钥匙文件（%USERPROFILE%\.ai-hub-secrets\ascend-auth-header.txt 或 E2E_GATEWAY_KEY_FILE）就接上网关。
// 判定：本机没装千问、或千问没有可用的模型线路（没 key）→ 记「跳过：原因」并以 0 退出；装了且有线路就必须本轮答对、按时结算。
//   本机有网关钥匙或 CodeAgent 账号（~/.cac）却没线路，是网关或公司反代坏了，判失败、不跳过（审查 P1-2）。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const keyFile = process.env.E2E_GATEWAY_KEY_FILE || path.join(os.homedir(), '.ai-hub-secrets', 'ascend-auth-header.txt');
const exe = process.env.HUB_SMOKE_EXE || '';
const args = [path.join(__dirname, 'e2e-gc-kimi-qwen-real-cdp.js'), '--kinds', 'qwen', '--rounds', '1', '--skip-install', '--timeout-s', '300', '--label', 'smoke-qwen',
  ...(fs.existsSync(keyFile) ? ['--gw-key-home'] : []), ...(exe ? ['--exe', exe] : [])];

// 从子脚本输出里取建群前诊断 KQ_DIAG（单独一行，KQ_SUMMARY 会截断），判断是不是「没装 / 没线路」。只看诊断，不看对错。
// hasGatewayKey：本机有网关钥匙（或显式指定了钥匙文件）；hasCompanyAccount：本机有 CodeAgent 账号（~/.cac），公司线路应当能接上。
function skipReason(output, { hasGatewayKey = false, hasCompanyAccount = false } = {}) {
  const line = String(output).split(/\r?\n/).reverse().find(l => l.startsWith('KQ_DIAG '));
  if (!line) return null;
  let diag = null;
  try { diag = JSON.parse(line.slice('KQ_DIAG '.length)); } catch { return null; }
  const qwen = diag && diag.qwen;
  if (!qwen) return null;
  // 只有明确的「没装」「Node 不够新」才跳过；别的异常状态按失败报。
  if (['none', 'no-node'].includes(qwen.state)) return `本机没装千问（检测状态 ${qwen.state}）`;
  const gatewayBroken = /✗ (API 网关已接上|读不到网关钥匙文件)/.test(String(output));
  if (Array.isArray(qwen.routes) && qwen.routes.length === 0 && !hasGatewayKey && !hasCompanyAccount && !gatewayBroken) return '千问没有可用的模型线路（没配网关钥匙或公司线路）';
  return null;
}

function hasCompanyAccount() {
  try { return fs.readdirSync(path.join(os.homedir(), '.cac')).length > 0; } catch { return false; }
}

function main() {
  console.log(`[smoke-qwen] ${exe ? '安装包 ' + exe : '代码树 ' + ROOT}；网关钥匙文件${fs.existsSync(keyFile) ? '在' : '不在'}`);
  const child = spawn(process.execPath, args, { cwd: ROOT, windowsHide: true, env: process.env });
  let out = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', d => { out += d; process.stdout.write(d); });
  // 单条 ≤7 分钟：由 release-smoke.js 的 STEP_TIMEOUT_MS（420 秒）按进程树结束，这里不自己杀子进程（只杀这一层会留下隔离 Hub）。
  child.on('error', error => { console.log(`[smoke-qwen] 失败：起不来子脚本 ${error.message}`); process.exit(1); });
  // close：等输出管道读完再判（exit 可能早于最后几行，KQ_DIAG 丢了会误判，审查 P2-1）。
  child.on('close', code => {
    const why = skipReason(out, { hasGatewayKey: !!process.env.E2E_GATEWAY_KEY_FILE || fs.existsSync(keyFile), hasCompanyAccount: hasCompanyAccount() });
    if (code !== 0 && why) { console.log(`[smoke-qwen] 跳过：${why}`); process.exit(0); }
    console.log(code === 0 ? '[smoke-qwen] 通过：群里千问本轮答对并结算' : `[smoke-qwen] 失败 code=${code}`);
    process.exit(code === 0 ? 0 : 1);
  });
}

if (require.main === module) main();
module.exports = { skipReason };
