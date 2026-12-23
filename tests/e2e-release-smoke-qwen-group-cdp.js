'use strict';
// 发版冒烟一项：群聊加千问收一轮（总负责人 #796，12-12；起因：322 候选包上群里千问 60 秒「启动未确认」，单测与源码树冒烟都没发现）。
// 复用 tests/e2e-gc-kimi-qwen-real-cdp.js：--kinds qwen --rounds 1 --skip-install（不在冒烟里装东西）。
//   HUB_SMOKE_EXE=<装好的 AI Hub Community.exe>：用安装包跑（发版准入要用这次要发的包）；不给就用当前代码树。
//   部门网关钥匙不再接进隔离 Hub（12-22 复审）：不看 ~/.ai-hub-secrets，子脚本环境里也去掉 E2E_GATEWAY_KEY_FILE（子脚本见到它会退出 2）。
// 判定：本机没装千问、或千问没有可用的模型线路（没 key）→ 记「跳过：原因」并以 0 退出；装了且有线路就必须本轮答对、按时结算。
//   本机有网关钥匙或 CodeAgent 账号（~/.cac）却没线路，是网关或公司反代坏了，判失败、不跳过（审查 P1-2）。
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const exe = process.env.HUB_SMOKE_EXE || '';
// 公司 CodeAgent 账号（12-22 定）：只在绿区用那台电脑上已登录的 <用户目录>\.cac，由调用方显式给出 HUB_TEST_CODEAGENT_DIR（不复制凭据，确认在绿区才设）；
// 没给就不借本机账号，本项记「跳过：原因」（非绿区的隔离测试照旧不借号）。
const codeAgentDir = process.env.HUB_TEST_CODEAGENT_DIR || '';
const args = [path.join(__dirname, 'e2e-gc-kimi-qwen-real-cdp.js'), '--kinds', 'qwen', '--rounds', '1', '--skip-install', '--timeout-s', '300', '--label', 'smoke-qwen',
  // 不再自动带 --gw-key-home：隔离 Hub 里不读、不存真实网关钥匙（审查 P0-2）；公司线路走已登录的 CodeAgent 原目录。
  ...(exe ? ['--exe', exe] : []), ...(codeAgentDir ? ['--codeagent-config', codeAgentDir, '--on-test-machine'] : [])];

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
  try { return !!codeAgentDir && fs.readdirSync(codeAgentDir).length > 0; } catch { return false; }
}

function main() {
  if (!codeAgentDir) {
    // 发版冒烟调用（scripts/release-smoke.js 传 --release-smoke，395 起）：缺目录判失败，不能让发版悄悄少测一项；平时单跑只跳过。
    const how = '在绿区测试机上把环境变量 HUB_TEST_CODEAGENT_DIR 设成本机已登录的 CodeAgent 目录（<用户目录>\\.cac，只指向原目录、不复制凭据）后重跑';
    if (process.argv.includes('--release-smoke')) { console.log('[smoke-qwen] 失败：发版冒烟缺 HUB_TEST_CODEAGENT_DIR。' + how); process.exit(1); }
    console.log('[smoke-qwen] 跳过：没有给出绿区已登录的 CodeAgent 目录（' + how + '；隔离测试不借号，不再复制 ~/.cac）');
    process.exit(0);
  }
  console.log(`[smoke-qwen] ${exe ? '安装包 ' + exe : '代码树 ' + ROOT}`);
  const child = spawn(process.execPath, args, { cwd: ROOT, windowsHide: true, env: (({ E2E_GATEWAY_KEY_FILE, ...rest }) => rest)(process.env) });
  let out = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', d => { out += d; process.stdout.write(d); });
  // 单条 ≤7 分钟：由 release-smoke.js 的 STEP_TIMEOUT_MS（420 秒）按进程树结束，这里不自己杀子进程（只杀这一层会留下隔离 Hub）。
  child.on('error', error => { console.log(`[smoke-qwen] 失败：起不来子脚本 ${error.message}`); process.exit(1); });
  // close：等输出管道读完再判（exit 可能早于最后几行，KQ_DIAG 丢了会误判，审查 P2-1）。
  child.on('close', code => {
    // 子脚本因原登录目录被改等独立故障失败时，不能被「没装千问」改判成跳过。
    //   收尾抛错（✗ 原登录目录收尾）、子进程被信号结束（code 为 null）同样算独立故障。
    const independentFailure = code === null || /\[失败\] 原登录目录|原登录目录收尾|原登录目录未被改动|\[未运行\]/.test(out);
    const why = independentFailure ? null : skipReason(out, { hasGatewayKey: false, hasCompanyAccount: hasCompanyAccount() });
    if (code !== 0 && why) { console.log(`[smoke-qwen] 跳过：${why}`); process.exit(0); }
    console.log(code === 0 ? '[smoke-qwen] 通过：群里千问本轮答对并结算' : `[smoke-qwen] 失败 code=${code}`);
    process.exit(code === 0 ? 0 : 1);
  });
}

if (require.main === module) main();
module.exports = { skipReason };
