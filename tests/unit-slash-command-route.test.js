'use strict';
// 结构化会话的斜杠命令分流：Claude 以 init 清单为准，Hub 能办的本地办，只能终端的自动转终端，没有的命令说清楚不发给模型。
const test = require('node:test');
const assert = require('node:assert/strict');
const { routeSlash, availableCommands, helpText, unknownText, blockedText, blockedForSession } = require('../core/slash-command-route');

// 2026-11-30 真机 init 帧 slash_commands（节选）
const INIT = ['ping', 'hello', 'doctor', 'agents', 'clear', 'compact', 'config', 'context', 'effort', 'fast', 'init', 'mcp', 'model', 'rename', 'usage', 'goal', 'output-style'];
const claude = text => routeSlash({ kind: 'claude', text, engineCommands: INIT });

test('Claude：不带参数的 /model /effort /permissions 打开 Hub 选择框；带参数的交给 Hub 已接好的结构化指令', () => {
  assert.deepEqual([claude('/model').action, claude('/model').picker], ['picker', 'model']);
  assert.deepEqual([claude('/effort').action, claude('/effort').picker], ['picker', 'effort']);
  assert.deepEqual([claude('/permissions').action, claude('/permissions').picker], ['picker', 'permission']);
  assert.equal(claude('/model haiku').action, 'engine');
  assert.equal(claude('/effort low').action, 'engine');
  assert.deepEqual([claude('/permissions plan').action, claude('/permissions plan').mode], ['set-mode', 'plan']);
  assert.deepEqual([claude('/permissions acceptedits').action, claude('/permissions acceptedits').mode], ['set-mode', 'acceptEdits']);
  assert.equal(claude('/permissions allow Bash').action, 'terminal');
});

test('Claude：init 清单里的命令（含自定义命令、skill）原样交给引擎；/cost 是 /usage 的别名', () => {
  for (const cmd of ['/compact', '/compact 保留结论', '/clear', '/context', '/usage', '/mcp', '/hello', '/ping', '/doctor', '/config autoCompact=false', '/plan', '/fast on']) {
    assert.equal(claude(cmd).action, 'engine', cmd);
  }
  assert.equal(claude('/cost').action, 'engine');
  assert.equal(claude('/cost').send, '/usage');
});

test('Claude：只能终端交互的命令自动转终端；/config 不带参数也转终端', () => {
  for (const cmd of ['/login', '/theme', '/vim', '/terminal-setup', '/hooks', '/memory', '/status', '/release-notes', '/config']) {
    assert.equal(claude(cmd).action, 'terminal', cmd);
  }
});

test('Claude：/help 本地列命令；清单外又不认识的命令不发给模型，给相近命令', () => {
  assert.equal(claude('/help').action, 'help');
  const r = claude('/compcat');
  assert.equal(r.action, 'unknown');
  assert.ok(r.near.includes('/compact'), r.near.join(','));
  assert.ok(unknownText(r).includes('Claude 没有 /compcat 这个命令，这条还没发出，原文留在输入框里'));
  assert.ok(unknownText(r).includes('再按一次 Enter 就当普通消息发出去'));
  assert.equal(claude('/todos').action, 'unknown');
  // 引擎清单还没到（会话刚起）：不误判「没有」，照常交给引擎
  assert.equal(routeSlash({ kind: 'claude', text: '/todos', engineCommands: [] }).action, 'engine');
  const help = helpText({ kind: 'claude', engineCommands: INIT });
  assert.match(help, /\/model  切换模型/); assert.match(help, /会自动在真实终端打开：[\s\S]*\/login/);
});

test('Codex：只能终端的转终端，其余交给 Hub 已接好的 Codex 命令（含 /help）；不带参数 /model 开选择框', () => {
  const codex = text => routeSlash({ kind: 'codex', text, engineKnown: false });
  assert.equal(codex('/model').action, 'picker');
  assert.equal(codex('/effort').action, 'picker');
  assert.equal(codex('/login').action, 'terminal');
  for (const cmd of ['/logout', '/resume', '/fork', '/clear', '/new', '/exit', '/quit']) assert.equal(codex(cmd).action, 'blocked', cmd);
  for (const cmd of ['/help', '/status', '/compact', '/mcp', '/model gpt-5', '/diff', '/review', '/someskill']) assert.equal(codex(cmd).action, 'engine', cmd);
});

test('Antigravity：/login 等转终端；声明过的命令交给引擎；没声明的给相近命令', () => {
  const agy = text => routeSlash({ kind: 'agy', text, engineCommands: [{ name: 'memory', description: '记忆' }] });
  assert.equal(agy('/model').action, 'picker');
  assert.equal(agy('/effort').action, 'unknown');
  for (const cmd of ['/login', '/auth']) assert.equal(agy(cmd).action, 'terminal', cmd);
  for (const cmd of ['/logout', '/clear', '/new', '/resume', '/fork']) assert.equal(agy(cmd).action, 'blocked', cmd);
  for (const cmd of ['/memory', '/status', '/quota', '/help', '/model gemini-3']) assert.equal(agy(cmd).action, 'engine', cmd);
  assert.equal(agy('/memroy').action, 'unknown');
});

test('补全清单：Hub 内置 + init 清单 + 终端命令，每项一句说明，去重排序', () => {
  const list = availableCommands({ kind: 'claude', engineCommands: INIT });
  const names = list.map(x => x.name);
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)));
  assert.equal(list.find(x => x.name === 'compact').desc, '压缩上下文（可带保留要点）');
  assert.equal(list.find(x => x.name === 'hello').desc, '自定义命令或 skill');
  assert.equal(list.find(x => x.name === 'login').where, 'terminal');
  assert.equal(list.find(x => x.name === 'model').where, 'hub');
  assert.ok(list.every(x => x.desc));
});

test('不是斜杠命令（普通文字、路径）不分流', () => {
  assert.equal(routeSlash({ kind: 'claude', text: '帮我看看 /src' }), null);
  assert.equal(routeSlash({ kind: 'claude', text: '/' }), null);
  assert.equal(claude('/Users/me/a.txt 是什么'), null); // 路径照常当普通消息发
});

test('破坏性 / 换线程命令不自动执行（Claude 审查 P1）：退出登录会让同号所有会话掉线，恢复 / 新建 / 分叉会让 Hub 记录对不上', () => {
  for (const cmd of ['/logout', '/exit', '/quit', '/resume']) {
    const r = claude(cmd);
    assert.equal(r.action, 'blocked', cmd);
    assert.ok(blockedText(r).startsWith(cmd + ' 没有执行：它'), blockedText(r));
  }
  assert.ok(blockedText(claude('/logout')).includes('同一账号下的所有会话退出登录'));
  assert.ok(blockedText(claude('/resume')).includes('Hub 的会话记录会对不上'));
  // Claude 的 /clear 结构化原生支持（换新 id 后 Hub 跟上），不拦
  assert.equal(claude('/clear').action, 'engine');
  // 补全清单里也列出来，标「不执行」
  assert.equal(availableCommands({ kind: 'claude', engineCommands: INIT }).find(x => x.name === 'logout').where, 'blocked');
});

test('千问 / 智谱 / DeepSeek 等普通 acp 不归 Antigravity 的命令表：不分流、不拦，原样交给引擎（审查第 6 轮 P1-1）', () => {
  for (const text of ['/model', '/clear', '/login', '/logout', '/new', '/quota', '/compcat']) {
    assert.equal(routeSlash({ kind: 'acp', text, engineCommands: [{ name: 'compress' }] }), null, text);
  }
  // 补全只列引擎自己声明的命令，不带 Antigravity 的 /quota /login，也不标拦截
  assert.deepEqual(availableCommands({ kind: 'acp', engineCommands: [{ name: 'compress' }] }).map(x => x.name + ':' + x.where), ['compress:engine']);
  assert.equal(blockedForSession({ runtimeBackend: 'acp', kind: 'qwen-acp' }, '/clear'), null);
  assert.equal(blockedForSession({ runtimeBackend: 'acp', kind: 'qwen-acp' }, '/logout'), null);
  // Antigravity（agy-acp）照旧走自己的表
  assert.equal(routeSlash({ kind: 'agy-acp', text: '/model' }).family, 'agy');
  assert.equal(routeSlash({ kind: 'agy-acp', text: '/clear' }).action, 'blocked');
  assert.equal(routeSlash({ kind: 'agy-acp', text: '/login' }).action, 'terminal');
});

test('主进程统一拦截（Codex 审查第 5 轮 P1）：受通道管理的会话在提交入口就拦破坏性命令，冷接到终端后（runtimeBackend 为空）也拦；按首行判', () => {
  const { blockedForSession } = require('../core/slash-command-route');
  // 冷接到终端：runtimeBackend 空、channelPrimary 还在
  assert.match(blockedForSession({ channelPrimary: true, kind: 'claude', runtimeBackend: null }, '/logout'), /^\/logout 没有执行/);
  assert.match(blockedForSession({ channelPrimary: true, kind: 'codex' }, '/new'), /^\/new 没有执行/);
  assert.match(blockedForSession({ runtimeBackend: 'agy-acp', kind: 'gemini' }, '/clear'), /^\/clear 没有执行/);
  // 多行：首行是 /logout 也拦
  assert.match(blockedForSession({ channelPrimary: true, kind: 'claude' }, '/logout\n顺便说一句'), /^\/logout 没有执行/);
  // 不拦的：普通话、Claude 的 /clear、安全命令、纯终端老会话
  assert.equal(blockedForSession({ channelPrimary: true, kind: 'claude' }, '帮我看看 /logout 是什么'), null);
  assert.equal(blockedForSession({ runtimeBackend: 'claude-stream-json', kind: 'claude' }, '/clear'), null);
  assert.equal(blockedForSession({ runtimeBackend: 'claude-stream-json', kind: 'claude' }, '/login'), null);
  assert.equal(blockedForSession({ kind: 'claude' }, '/logout'), null);
  // 二次回车的零宽前缀不是命令
  assert.equal(blockedForSession({ channelPrimary: true, kind: 'claude' }, '\u200B/logout'), null);
});

test('Claude 的 /branch 与别名 /fork 会分叉出新会话编号，按 blocked 处理（审查第 6 轮 P2-2）', () => {
  for (const text of ['/branch', '/fork', '/branch 试试另一种写法']) {
    const r = routeSlash({ kind: 'claude', text, engineCommands: [...INIT, 'branch', 'fork'] });
    assert.equal(r.action, 'blocked', text); assert.match(blockedText(r), /从这里分支/);
  }
  assert.equal(availableCommands({ kind: 'claude', engineCommands: INIT }).find(x => x.name === 'branch').where, 'blocked');
});

test('HUB-H 三家：Claude 照原有的表；CodeAgent 终端界面命令转真实终端、引擎命令照发、换线程的拦；DSH 原样交给引擎', () => {
  // CodeAgent（kind=codeagent，结构化 serve）
  const ca = text => routeSlash({ kind: 'codeagent', text });
  assert.equal(ca('/compact').action, 'engine');
  assert.equal(ca('/review 看下这次改动').action, 'engine');
  assert.equal(ca('/help').action, 'help');
  assert.equal(ca('/themes').action, 'terminal');
  assert.match(ca('/undo').reason, /结果不保证回到卡片/);
  for (const t of ['/new', '/clear', '/exit', '/sessions']) assert.ok(['blocked', 'terminal'].includes(ca(t).action), t);
  assert.equal(ca('/new').action, 'blocked');
  assert.equal(ca('/my-custom-cmd').action, 'engine', '自定义命令清单拿不全：清单外的照常交给引擎');
  assert.equal(routeSlash({ kind: 'codeagent-resume', text: '/themes' }).family, 'codeagent');
  // DSH（kind=deepseek-acp）：不分流、不拦
  assert.equal(routeSlash({ kind: 'deepseek-acp', text: '/compress' }), null);
  assert.equal(routeSlash({ kind: 'deepseek-acp', text: '/logout' }), null);
  // 补全 / 帮助里 CodeAgent 三类都列出来
  const list = availableCommands({ kind: 'codeagent' });
  assert.equal(list.find(x => x.name === 'compact').where, 'hub');
  assert.equal(list.find(x => x.name === 'themes').where, 'terminal');
  assert.equal(list.find(x => x.name === 'new').where, 'blocked');
  assert.match(helpText({ kind: 'codeagent' }), /会自动在真实终端打开：[\s\S]*\/themes/);
  // 会话归属：HUB-H 的 kind 直接认
  const { familyOfSession } = require('../core/slash-command-route');
  assert.equal(familyOfSession({ kind: 'codeagent' }), 'codeagent');
  assert.equal(familyOfSession({ kind: 'deepseek-acp' }), 'acp');
  assert.equal(familyOfSession({ kind: 'claude', runtimeBackend: 'claude-stream-json' }), 'claude');
});

test('HUB-H 发送路径：只对结构化会话分流，非 engine 的在 Hub 这边办完；没有的命令再按一次 Enter 当普通话发', () => {
  const r = require('fs').readFileSync(require('path').join(__dirname, '../renderer/renderer.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(r, /const structuredSlash = !override && !slashBypass && structuredSession\?\.channelPrimary === 'structured'/);
  assert.match(r, /if \(structuredSlash && structuredSlash\.action !== 'engine'\) \{/);
  assert.match(r, /structuredSlash\.action === 'terminal'[\s\S]{0,200}channelUi\.store\.markNeedsTerminal\(sessionId, structuredSlash\.raw\)/);
  assert.match(r, /'claude-native:set-permission-mode', \{ sessionId, mode: route\.mode \}/);
});

test('补全清单（composer:slash-catalog）：结构化 Claude 的「终端」标签与发送分流一致；非结构化会话照旧', () => {
  const { catalogFor } = require('../core/composer-slash-catalog');
  const base = { id: 'x', kind: 'claude', cwd: '', runtimeBackend: 'claude-stream-json',
    nativeRuntime: { capabilities: { commands: ['compact', 'context', 'usage', 'mcp', 'agents', 'model', 'clear'] } } };
  const tags = session => Object.fromEntries(catalogFor(session, { homeDir: 'Z:/no-such-home' }).items
    .filter(i => i.group === 'command').map(i => [i.name, (i.terminal ? 'T' : '') + (i.blocked ? 'B' : '')]));
  const structured = tags({ ...base, channelPrimary: 'structured' });
  assert.equal(structured.mcp, '', '引擎声明过：卡片里直接办');
  assert.equal(structured.model, '', '/model 在卡片里打开选择框');
  assert.equal(structured.status, 'T');
  assert.equal(structured.memory, 'T');
  const plain = tags(base);
  assert.equal(plain.mcp, 'T', '非结构化会话的标签不变');
  assert.equal(plain.model, 'T');
});
