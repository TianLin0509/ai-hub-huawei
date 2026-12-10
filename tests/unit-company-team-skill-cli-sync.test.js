'use strict';
// 说明书与命令行不脱节（2026-12-07）：company-team 说明书里出现的每个 hub / hub-team 子命令和参数，
// 都必须能在 hub help、hub-team help 的文本里找到；说明书提到、命令行没有的，就是说明书写错或实现漏了。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { BUNDLE_FILE } = require('../core/codeagent-bundled-skills');
const HUB_HELP = require('../scripts/hub.js').HELP;
const TEAM_HELP = require('../scripts/hub-team.js').HELP;

const TEAM_ACTIONS = ['status', 'accounts', 'propose', 'send', 'cancel', 'read', 'allow', 'pass', 'restart', 'dismiss', 'help'];
const flagsOf = text => [...String(text).matchAll(/(?:^|[\s|\[(])(--[a-z][a-z-]*)/g)].map(m => m[1]);
const hasFlag = (help, flag) => new RegExp(`${flag.replace(/-/g, '\\-')}(?![a-z-])`).test(help);

// 说明书里所有「像命令」的片段：行内代码与代码块的每一行。
function snippets(text) {
  const out = [];
  const blocks = [...text.matchAll(/```[a-z]*\r?\n([\s\S]*?)```/g)];
  for (const b of blocks) for (const line of b[1].split(/\r?\n/)) out.push(line);
  const prose = text.replace(/```[a-z]*\r?\n[\s\S]*?```/g, '');
  for (const m of prose.matchAll(/`([^`\n]+)`/g)) out.push(m[1]);
  return out;
}

// 把一个片段解析成命令调用：{ cli: 'hub'|'hub-team', sub, flags }；不是命令返回 null。
function invocation(s) {
  const team = /(?:^|[\s"'&(])(?:hub-team(?:\.cmd)?"?|hub team|\$teamCommand|\$env:HUB_TEAM_COMMAND)\s+([a-z][a-z-]*)?(.*)$/.exec(s);
  if (team) return { cli: 'hub-team', sub: team[1] || null, flags: flagsOf(team[2]) };
  const hub = /(?:^|[\s"'&(])hub\s+([a-z][a-z-]*)(?:\s+([a-z][a-z-]*))?(.*)$/.exec(s);
  if (hub) {
    const twoWord = hub[1] === 'session' || hub[1] === 'mate' || hub[1] === 'tree'; // hub session <x> / hub mate <x> / hub tree <x>
    return { cli: 'hub', sub: twoWord ? `${hub[1]} ${hub[2] || ''}`.trim() : hub[1], flags: flagsOf((twoWord ? '' : ` ${hub[2] || ''}`) + hub[3]) };
  }
  const bare = /^([a-z]+)(?:\s+(.*))?$/.exec(s.trim());
  if (bare && TEAM_ACTIONS.includes(bare[1]) && (bare[2] === undefined || /^--/.test(bare[2]))) return { cli: 'hub-team', sub: bare[1], flags: flagsOf(' ' + (bare[2] || '')) };
  return null;
}

test('the company-team skill only names hub / hub-team subcommands and flags that the CLI help documents', () => {
  const text = fs.readFileSync(BUNDLE_FILE, 'utf8');
  const problems = [];
  let commands = 0;
  for (const s of snippets(text)) {
    const inv = invocation(s);
    if (inv) {
      commands++;
      const help = inv.cli === 'hub' ? HUB_HELP : TEAM_HELP;
      if (inv.sub) {
        const want = inv.cli === 'hub' ? `hub ${inv.sub}` : `hub-team ${inv.sub}`;
        if (!help.includes(want)) problems.push(`${inv.cli} 子命令 ${inv.sub} 不在 help 里：${s}`);
      }
      for (const flag of inv.flags) if (!hasFlag(help, flag)) problems.push(`${inv.cli} 参数 ${flag} 不在 help 里：${s}`);
    } else {
      // 单独写的参数（如 `--note`）：至少一个命令的 help 里要有。
      for (const flag of flagsOf(' ' + s)) if (!hasFlag(HUB_HELP, flag) && !hasFlag(TEAM_HELP, flag)) problems.push(`参数 ${flag} 两个 help 里都没有：${s}`);
    }
  }
  assert.ok(commands >= 40, `解析到的命令片段太少（${commands}），解析规则可能失效`);
  assert.deepEqual(problems, []);
});

test('the checker catches a subcommand or flag the CLI does not have', () => {
  assert.deepEqual(invocation('hub-team send --to m1 --note'), { cli: 'hub-team', sub: 'send', flags: ['--to', '--note'] });
  assert.deepEqual(invocation('& $teamCommand status --hub-session <会话号>'), { cli: 'hub-team', sub: 'status', flags: ['--hub-session'] });
  assert.deepEqual(invocation('hub session close --id a --yes'), { cli: 'hub', sub: 'session close', flags: ['--id', '--yes'] });
  assert.deepEqual(invocation('hub mate ask --to 7 --text-file q.md'), { cli: 'hub', sub: 'mate ask', flags: ['--to', '--text-file'] });
  assert.deepEqual(invocation('pass --to m1 --scope git --ttl 60'), { cli: 'hub-team', sub: 'pass', flags: ['--to', '--scope', '--ttl'] });
  assert.equal(TEAM_HELP.includes('hub-team replace'), false, '公司版还没有 replace');
  assert.equal(hasFlag(TEAM_HELP, '--no-such-flag'), false);
  assert.equal(hasFlag(TEAM_HELP, '--wake'), true);
  assert.equal(hasFlag(TEAM_HELP, '--wak'), false, '前缀不算命中');
});

test('every hub-team action that buildRequest accepts is listed in hub-team help, and help needs no Hub connection', () => {
  const { buildRequest } = require('../scripts/hub-team');
  for (const action of TEAM_ACTIONS) assert.ok(TEAM_HELP.includes(`hub-team ${action}`), action);
  assert.deepEqual(buildRequest(['help']), { help: true });
  assert.match(HUB_HELP, /hub team <子命令…>.*cancel.*pass/);
  assert.deepEqual(require('../scripts/hub.js').buildRequest(['team', 'help']), { team: { help: true } });
});
