'use strict';
// Stand-in for the npm-installed Claude Code launched as `node cli.js ...`.
// - `--help` prints a usage text listing only the optional flags named in
//   CLAUDE_FIXTURE_HELP_FLAGS (comma separated), like an older CLI build.
// - Any optional flag the help text did not list is rejected the way the real
//   CLI does ("unknown option", exit 1), so a skipped probe is caught.
// - Otherwise it speaks the stream-json protocol via fixtures/claude-stream.js.
const fs = require('node:fs');
const OPTIONAL = ['--forward-subagent-text', '--include-hook-events'];
const supported = String(process.env.CLAUDE_FIXTURE_HELP_FLAGS || '').split(',').filter(Boolean);
const args = process.argv.slice(2);
if (process.env.CLAUDE_FIXTURE_LOG) fs.appendFileSync(process.env.CLAUDE_FIXTURE_LOG, JSON.stringify(args) + '\n');
if (args.includes('--help')) {
  process.stdout.write('Usage: claude [options] [command] [prompt]\n\nOptions:\n'
    + '  --print                    Print response and exit\n'
    + '  --permission-mode <mode>   Permission mode\n'
    + supported.map(flag => '  ' + flag + '   optional\n').join(''));
  process.exit(0);
}
const unknown = args.find(arg => OPTIONAL.includes(arg) && !supported.includes(arg));
if (unknown) {
  process.stderr.write("error: unknown option '" + unknown + "'\n");
  process.exit(1);
}
require('./claude-stream.js');
