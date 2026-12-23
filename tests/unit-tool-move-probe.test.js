'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { probeTool } = require('../core/cli-tools/move-probe');
const { components } = require('../core/cli-tools/catalog-snapshot.json');

async function fixture(t, id) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tool-probe-fixture-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { install } = components.find(c => c.id === id);
  for (const file of [install.bin, ...install.check || []].filter(Boolean)) {
    const dest = path.join(dir, file);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, 'fixture');
  }
  return { dir, item: { id, record: { bin: install.bin, pathDirs: install.pathDirs } }, install };
}

test('试启动遇到两次临时占用后成功，取消后不再试',async t=>{
  const {item,dir}=await fixture(t,'node');
  let attempts=0;
  const run=async()=>{ if (++attempts<3) throw Object.assign(Error('占用'),{code:'EPERM'}); };
  await probeTool(item,dir,{run});
  assert.equal(attempts,3);
  const c=new AbortController();
  attempts=0;
  await assert.rejects(probeTool(item,dir,{signal:c.signal,run:async()=>{c.abort();await run();}}),/取消/);
  assert.equal(attempts,1);
});

test('随附组件逐个校验入口，只运行规定的版本查询，Hermes 另检查适配器', async t => {
  for (const { id } of components) {
    const { dir, item, install } = await fixture(t, id);
    const calls = [];
    await probeTool(item, dir, { node: process.execPath, run: async (file, args, opts) => {
      assert.equal(opts.cwd, opts.env.HOME);
      assert.equal(opts.env.PATH.split(path.delimiter)[0], path.dirname(file));
      assert.notEqual(opts.cwd, process.cwd());
      for (const key of ['USERPROFILE', 'TEMP', 'APPDATA', 'LOCALAPPDATA', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) {
        assert.ok(opts.env[key] === opts.cwd || opts.env[key].startsWith(opts.cwd + path.sep));
        assert.ok((await fs.stat(opts.env[key])).isDirectory());
      }
      for (const key of ['NODE_OPTIONS','ANTHROPIC_API_KEY','OPENAI_API_KEY','HTTPS_PROXY','PYTHONPATH']) {
        assert.equal(opts.env[key], undefined);
      }
      calls.push({ file, args, cwd: opts.cwd });
    } });
    assert.equal(calls.length, id === 'hermes' ? 2 : 1);
    assert.equal(calls[0].file, install.bin ? path.join(dir, install.bin) : process.execPath);
    assert.deepEqual(calls[0].args, install.bin ? ['--version'] : [path.join(dir, install.check[0]), '--version']);
    if (id === 'hermes') assert.ok(calls[1].args.at(-1).endsWith(path.join('acp_adapter','__main__.py')));
    await assert.rejects(fs.stat(calls[0].cwd), { code: 'ENOENT' });
  }
});

test('登记任意命令或替换 PATH 目录时不启动', async t => {
  const { dir, item } = await fixture(t, 'node');
  let invoked = false;
  for (const override of [{ bin: 'other.exe' }, { pathDirs: ['other'] }]) {
    const altered = { ...item, record: { ...item.record, ...override } };
    await assert.rejects(probeTool(altered, dir, { run: () => { invoked = true; } }), /清单不一致/);
  }
  assert.equal(invoked, false);
});

test('缺配套文件、启动失败和取消都不报告成功，临时用户目录清理', async t => {
  const { dir, item, install } = await fixture(t, 'git');
  let home;
  const cancel = new AbortController();
  await assert.rejects(probeTool(item, dir, { run: (_, __, opts) => {
    home = opts.cwd;
    throw Error('启动失败');
  } }), /启动失败/);
  await assert.rejects(fs.stat(home), { code: 'ENOENT' });
  await assert.rejects(probeTool(item, dir, { signal: cancel.signal, run: () => cancel.abort() }), { name: 'AbortError' });
  await fs.unlink(path.join(dir, install.check[0]));
  await assert.rejects(probeTool(item, dir, { run: () => assert.fail('缺文件不应启动') }), { code: 'ENOENT' });
});

test('Node 脚本用隔离目录跑版本检查，子进程非零退出向上传递', async t => {
  const { dir, item, install } = await fixture(t, 'dsh');
  await assert.rejects(probeTool(item, dir), /Node.js/);
  const entry = path.join(dir, install.check[0]);
  await fs.writeFile(entry, 'if (process.argv[2] !== "--version" || process.cwd() !== process.env.USERPROFILE) process.exit(31);');
  await probeTool(item, dir, { node: process.execPath });
  await fs.writeFile(entry, 'process.exit(32);');
  await assert.rejects(probeTool(item, dir, { node: process.execPath }), { code: 32 });
});
