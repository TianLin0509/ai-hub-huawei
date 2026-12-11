'use strict';
// 「蒸馏自己」端到端用的假 CodeAgent（E3，2026-12-10）：-p 单次问答读标准输入，回一条蒸馏能解析的 JSON（不调用任何模型）。
// --model fixture-model-denied，或 DISTILL_FAKE_DENY_FILE 文件里写的模型名：回「模型权限被调整」的报错，模拟亲手选的模型没开通；
// 其他模型（含 CLI 默认）正常作答。
// 其余调用（--version、交互屏等）交给 codeagent-pool-fake。
const path = require('path');
const args = process.argv.slice(2);
const HELP = ['Usage: codeagent [options]', '  -p, --print', '  --model <model>', '  --output-format <format>', '  --effort <level>',
  '  --tools <tools...>', '  --permission-mode <mode>', '  --strict-mcp-config', '  --mcp-config <file>', '  --bare', '  --settings <file>',
  '  --no-session-persistence', '  --disable-update', '  --skip-safe-check', ''].join('\n');
const reply = obj => process.stdout.write(JSON.stringify(obj) + '\n', () => process.exit(0));
const GOOD = JSON.stringify({ tone: ['先给结论再补细节', '短句居多'], examples: [{ cat: 'chat', text: '周末去哪玩' }, { cat: 'fact', text: '结果出来了我发群里' }] });

if (args[0] === '--help') {
  process.stdout.write(HELP, () => process.exit(0));
} else if (args.includes('-p') || args.includes('--print')) {
  process.stdin.resume();
  process.stdin.on('data', () => {});
  process.stdin.on('end', () => {
    const model = args.includes('--model') ? args[args.indexOf('--model') + 1] : '';
    let deny = 'fixture-model-denied';
    try { deny = require('fs').readFileSync(process.env.DISTILL_FAKE_DENY_FILE || '', 'utf8').trim() || deny; } catch { /* 没给就用默认名 */ }
    if (model && model === deny) return reply({ type: 'result', is_error: true, result: `您当前的模型 ${model} 可能已经升级或被调整了权限` });
    setTimeout(() => reply({ type: 'result', is_error: false, result: GOOD }), 800);
  });
} else {
  const r = require('child_process').spawnSync(process.execPath, [path.join(__dirname, '..', 'codeagent-pool-fake', 'codeagent-fake.js'), ...args], { stdio: 'inherit', windowsHide: true });
  process.exit(r.status == null ? 1 : r.status);
}
