'use strict';
// 续期写坏凭据后，不能把好的登录信息换成坏的（2026-12-22）。
// 起因：12-15 公司电脑上续期没拿到签名，welink-cli 仍写回一份 signature 有值、sign/nonce/timestamp 为空的凭据；
// Hub 只看字段，把它当好的同步进副本，又因 auth status 返回 0 存成健康备份。字段长度照当时的记录，内容是占位。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const H = require('../core/company-assistant/welink-home');
const W = require('../core/company-assistant/welink');

const IM = ['im', 'query-recent-conversation', '--count', '1'];
const OK = { code: 0, stdout: '{"code":"0","data":[]}', stderr: '' };
const VALID = { code: 0, stdout: 'UID: u00100001\nUser Token: VALID (expires in 20m)', stderr: '' };
const OUT = { code: 0, stdout: 'Status: not authenticated', stderr: '' };
const NO_SIGN = { code: 1, stdout: '', stderr: 'Error: Response missing required fields (sign/nonce/timestamp).' };
const make = (tag, sign = true, uid = 'u00100001') => ({ uid, w3Account: '', userToken: tag.padEnd(376, 'x'), refreshToken: tag.padEnd(720, 'r'), signature: 's'.repeat(44), signTokenBinding: 'b'.repeat(64),
  sign: sign ? 'g'.repeat(420) : '', nonce: sign ? 'n'.repeat(336) : '', timestamp: sign ? 't'.repeat(336) : '', expiresIn: 1800, refreshExpiresIn: 2592008 });

function setup(t) {
  H.resetForTest();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-cred-')), home = path.join(root, 'user'), iso = path.join(root, 'assistant', 'welink-home');
  t.after(() => { H.resetForTest(); fs.rmSync(root, { recursive: true, force: true }); });
  const env = { ...process.env, USERPROFILE: home, HOME: home };
  let clock = Date.now() - 3600000;
  const put = (dir, cred) => { const f = path.join(dir, '.welink-cli', 'credentials.json'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(cred)); clock += 60000; fs.utimesSync(f, new Date(clock), new Date(clock)); };
  const tag = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')).userToken.replace(/x+$/, ''); } catch { return null; } };
  const at = () => ({ user: tag(path.join(home, '.welink-cli', 'credentials.json')), copy: tag(path.join(iso, '.welink-cli', 'credentials.json')), backup: tag(path.join(iso, '.hub-welink-backup', 'credentials.json')) });
  // step(where, args, dir)：where 是 copy（副本）或 user（用户目录）
  const run = (args, step, extra = {}) => { const calls = []; return H.runIsolated(args, { env, home: iso, ...extra }, async (a, o) => {
    const where = path.resolve(o.env.USERPROFILE) === path.resolve(iso) ? 'copy' : 'user'; calls.push(`${where}:${a[0]} ${a[1]}`); return step(where, a, where === 'copy' ? iso : home); }, W.authFailed).then(result => ({ result, calls })); };
  const good = async () => { put(home, make('GOOD')); await run(IM, () => OK); assert.deepEqual(at(), { user: 'GOOD', copy: 'GOOD', backup: 'GOOD' }); };
  return { root, home, iso, env, put, at, run, good };
}

test('用户那份被续期写坏（signature 有值、三项为空）：不覆盖验证过的副本和备份', async t => {
  const s = setup(t); await s.good();
  s.put(s.home, make('BAD', false));
  const { calls } = await s.run(IM, () => OK);
  assert.deepEqual(calls, ['copy:im query-recent-conversation']);
  assert.deepEqual(s.at(), { user: 'BAD', copy: 'GOOD', backup: 'GOOD' });
});

test('副本里续期写坏、只报缺三项：放回备份重试一次就恢复；auth status 成功不会把坏的存成备份', async t => {
  const s = setup(t); await s.good();
  let n = 0;
  const { result, calls } = await s.run(IM, (_w, _a, dir) => { if (n++ === 0) { s.put(dir, make('BAD', false)); return NO_SIGN; } return OK; });
  assert.equal(result.code, 0); assert.equal(calls.length, 2); assert.equal(s.at().copy, 'GOOD');
  s.put(s.iso, make('BAD', false)); await s.run(['auth', 'status'], () => VALID);
  assert.equal(s.at().backup, 'GOOD', 'auth status 成功不算验证');
});

test('备份也救不回来：同一份只试一次（重启后也不再试），副本留着最新那份，不停在旧备份上', async t => {
  const s = setup(t); await s.good();
  s.put(s.home, make('BAD0', false));
  let n = 0;
  const first = await s.run(IM, (w, _a, dir) => { if (n++ === 0) s.put(dir, make('NEW', false)); return NO_SIGN; });
  assert.deepEqual(first.calls.map(c => c.split(':')[0]), ['copy', 'copy', 'user']); assert.equal(first.result.code, 1);
  assert.equal(s.at().copy, 'NEW'); assert.equal(s.at().backup, 'GOOD');
  H.resetForTest(); s.put(s.home, make('GONE', false)); fs.rmSync(path.join(s.home, '.welink-cli'), { recursive: true });
  const second = await s.run(IM, () => NO_SIGN); assert.equal(second.calls.length, 1, '不再重试同一份备份');
  // 之后续期自己成了：重新算验证过
  await s.run(IM, () => OK); assert.deepEqual([s.at().copy, s.at().backup], ['NEW', 'NEW']);
});

for (const how of ['退出码 1', '超时抛错']) test(`Hub 自动续期登录失败（${how}）：用户那份被写坏也不同步进副本`, async t => {
  const s = setup(t); await s.good();
  const p = s.run(['auth', 'login'], (_w, _a, dir) => { s.put(dir, make('BAD', false)); if (how === '退出码 1') return NO_SIGN; throw new Error('timeout'); }, { allowSetup: true, authAutomatic: true });
  if (how === '退出码 1') await p; else await assert.rejects(p);
  await s.run(IM, () => OK);
  assert.deepEqual(s.at(), { user: 'BAD', copy: 'GOOD', backup: 'GOOD' });
});

test('三项从头就是空、真实查询能成功的登录：照常同步、照常备份、不多跑命令', async t => {
  const s = setup(t); s.put(s.home, make('EMPTY', false));
  const { result, calls } = await s.run(IM, () => OK);
  assert.equal(result.code, 0); assert.equal(calls.length, 1);
  assert.deepEqual(s.at(), { user: 'EMPTY', copy: 'EMPTY', backup: 'EMPTY' }); assert.equal(H.copyVerified(s.iso), true);
});

test('本人登录立即生效：Hub 里扫码、命令行窗口里登录、换了账号', async t => {
  const s = setup(t); await s.good();
  await s.run(['auth', 'login'], (_w, _a, dir) => { s.put(dir, make('SCAN', false)); return { code: 0, stdout: 'Login successful', stderr: '' }; }, { allowSetup: true });
  assert.equal(s.at().copy, 'SCAN'); assert.equal(s.at().backup, 'GOOD', '还没跑过真实查询，备份先不换');
  await s.run(IM, () => OK); assert.equal(s.at().backup, 'SCAN');
  H.noteManualLogin({ iso: s.iso, home: s.home }); await s.run(['auth', 'status'], () => VALID); assert.equal(s.at().copy, 'SCAN');
  s.put(s.home, make('WINDOW', false)); await s.run(['auth', 'status'], (_w, a) => a[0] === 'im' ? OK : VALID); assert.equal(s.at().copy, 'WINDOW');
  await s.run(IM, () => OK); s.put(s.home, make('LATER', false)); await s.run(IM, () => OK); assert.equal(s.at().copy, 'WINDOW', '登录标记只用一次');
  s.put(s.home, make('OTHER', false, 'u00200002')); await s.run(IM, () => OK); assert.equal(s.at().copy, 'OTHER');
});

test('副本真的不能用了：用户那份真实查询成功才换进来，失败就保留副本且 30 分钟内不重复试', async t => {
  const s = setup(t); await s.good();
  s.put(s.home, make('BAD', false));
  assert.equal((await s.run(IM, () => NO_SIGN)).calls.length, 2); assert.equal(s.at().copy, 'GOOD');
  assert.equal((await s.run(IM, () => NO_SIGN)).calls.length, 1);
  s.put(s.home, make('FRESH', false));
  const r = await s.run(IM, (w, a) => a[0] === 'auth' ? VALID : w === 'copy' ? NO_SIGN : OK);
  assert.equal(r.result.code, 0); assert.deepEqual(s.at(), { user: 'FRESH', copy: 'FRESH', backup: 'FRESH' }); assert.equal(H.state().disabled, null);
});

test('副本登录状态失效：用户那份只有状态有效不够，真实查询也成功才换', async t => {
  const s = setup(t); await s.good(); s.put(s.home, make('BAD', false));
  const st = ['auth', 'status'];
  let r = await s.run(st, (w, a) => w === 'copy' ? OUT : a[0] === 'im' ? NO_SIGN : VALID); assert.deepEqual(r.result, { ...OUT, signMissing: true }); assert.equal(s.at().copy, 'GOOD');
  s.put(s.home, make('FRESH', false));
  r = await s.run(st, (w, a) => w === 'copy' ? OUT : a[0] === 'im' ? OK : VALID); assert.equal(r.result, VALID); assert.equal(s.at().copy, 'FRESH'); assert.equal(s.at().backup, 'FRESH');
});

test('旧版留下的备份没有验证记录：不拿来重试；副本不换凭据时邮箱配置照样跟上', async t => {
  const s = setup(t); await s.good(); fs.rmSync(path.join(s.iso, '.hub-welink-backup', 'verified.json')); fs.rmSync(path.join(s.home, '.welink-cli'), { recursive: true });
  let n = 0; const r = await s.run(IM, (_w, _a, dir) => { n += 1; s.put(dir, make('BAD', false)); return NO_SIGN; }); assert.equal(r.calls.length, 1);
  const u = setup(t); await u.good(); u.put(u.home, make('BAD', false));
  await u.run(['mail', 'autodiscover', '--email', 'a@b.c'], (_w, _a, dir) => { fs.writeFileSync(path.join(dir, '.welink-cli', 'autodiscover.json'), '{"d":1}'); return { code: 0, stdout: 'ok', stderr: '' }; }, { allowSetup: true });
  assert.equal(fs.readFileSync(path.join(u.iso, '.welink-cli', 'autodiscover.json'), 'utf8'), '{"d":1}'); assert.equal(u.at().copy, 'GOOD');
});

test('查询成功但聊天正文里有「token expired」「not logged in」：不当成登录失效', async t => {
  const s = setup(t); await s.good();
  const { calls } = await s.run(IM, () => ({ code: 0, stdout: '{"code":"0","data":[{"content":"token expired, not logged in"}]}', stderr: '' })); assert.equal(calls.length, 1);
});

// ---- 首审（Codex）补测 ----
test('换账号后第一次查询就缺签名：绝不放回上一个账号的备份', async t => {
  const s = setup(t); await s.good(); s.put(s.home, make('OTHER', false, 'u00200002'));
  const r = await s.run(IM, () => NO_SIGN); assert.ok(r.calls.length <= 2);
  assert.equal(s.at().copy, 'OTHER'); assert.equal(s.at().backup, null, '旧账号的备份作废');
  await s.run(IM, () => OK); assert.deepEqual([s.at().copy, s.at().backup], ['OTHER', 'OTHER']);
});
test('发消息、撤回、拉人失败：不重放，也不拿来验证凭据', async t => {
  for (const sub of ['send-to-group', 'send-to-user', 'recall-message', 'add-group-member']) {
    const s = setup(t); await s.good(); s.put(s.iso, make('BAD', false)); s.put(s.home, make('FRESH', false));
    assert.equal((await s.run(['im', sub], () => NO_SIGN)).calls.length, 1, sub);
    await s.run(['im', sub], () => OK); assert.equal(s.at().backup, 'GOOD');
  }
});
test('退出码 0 但返回限流或业务错误：不算验证过', async t => {
  for (const body of ['{"status":429}', '{"error":{"code":429}}', '{"code":"500"}', '{"success":false}', '{"data":{"code":429}}', '{"result":{"code":500}}', '没有 JSON']) {
    const s = setup(t); await s.good(); s.put(s.iso, make('BAD', false));
    await s.run(IM, () => ({ code: 0, stdout: body, stderr: '' })); assert.equal(s.at().backup, 'GOOD', body);
  }
});
test('本人扫码失败、把用户那份写坏：下一条命令不把它换进副本，也不反复试', async t => {
  const s = setup(t); await s.good();
  await s.run(['auth', 'login'], (_w, _a, dir) => { s.put(dir, make('BAD', false)); return NO_SIGN; }, { allowSetup: true });
  const first = await s.run(['auth', 'status'], (_w, a) => a[0] === 'im' ? NO_SIGN : VALID); assert.equal(first.calls.length, 2); assert.equal(s.at().copy, 'GOOD');
  assert.equal((await s.run(['auth', 'status'], () => VALID)).calls.length, 1);
});
test('首次使用时偶发一次缺签名：副本再跑一次就成，不关掉隔离', async t => {
  const s = setup(t); s.put(s.home, make('GOOD')); let n = 0;
  await s.run(IM, () => n++ === 0 ? NO_SIGN : OK); assert.equal(H.state().disabled, null); assert.equal(s.at().copy, 'GOOD');
});
test('副本状态 EXPIRED 且不能自动续：会试用户那份；能自动续的不动', async t => {
  const st = ['auth', 'status'], EXP = { code: 0, stdout: 'UID: u00100001\nUser Token: EXPIRED', stderr: '' }, AUTO = { ...EXP, stdout: EXP.stdout + '\nHint: Token will auto-refresh on next command.' };
  const s = setup(t); await s.good(); s.put(s.home, make('FRESH', false));
  assert.equal((await s.run(st, () => AUTO)).calls.length, 1); assert.equal(s.at().copy, 'GOOD');
  await s.run(st, (w, a) => w === 'copy' ? EXP : a[0] === 'im' ? OK : VALID); assert.equal(s.at().copy, 'FRESH');
});
test('备份重试途中退出登录：不把旧凭据写回来', async t => {
  const s = setup(t); await s.good(); fs.rmSync(path.join(s.home, '.welink-cli'), { recursive: true }); let n = 0;
  await s.run(IM, (_w, _a, dir) => { if (n++ === 0) s.put(dir, make('BAD', false)); else H.clear(s.iso); return NO_SIGN; });
  assert.equal(s.at().copy, null);
});

test('副本还没验证过、用户那份是坏的：登录状态成功也不换副本、不关隔离', async t => {
  const s = setup(t); s.put(s.home, make('A')); await s.run(['auth', 'status'], () => VALID); s.put(s.iso, make('B')); s.put(s.home, make('BAD', false)); s.put(s.iso, make('B2'));
  await s.run(['auth', 'status'], (w, a) => w === 'copy' ? OUT : a[0] === 'im' ? { code: 0, stdout: '{"code":429}', stderr: '' } : VALID);
  assert.equal(s.at().copy, 'B2'); assert.equal(H.state().disabled, null);
});

test('副本没验证过又失效、用户那份只是状态有效但真实查询缺签名：不返回「有效」', async t => {
  const s = setup(t); s.put(s.home, make('A', false)); await s.run(['auth', 'status'], () => VALID);
  const r = await s.run(['auth', 'status'], (w, a) => w === 'copy' ? OUT : a[0] === 'im' ? NO_SIGN : VALID); assert.deepEqual(r.result, { ...OUT, signMissing: true });
});
test('带外发标记的命令（发图、发文件等）失败：副本没验证过也不换用户那份重放', async t => {
  for (const flag of ['sendGroup', 'sendUser', 'sendMedia', 'recall', 'addMember']) {
    const s = setup(t); s.put(s.iso, make('BAD', false)); s.put(s.home, make('FRESH', false));
    assert.equal((await s.run(['media', 'upload'], () => OUT, { [flag]: true })).calls.length, 1, flag);
  }
});
// ---- 合并复核（Codex）补测 ----
const uidOf = dir => { try { return JSON.parse(fs.readFileSync(path.join(dir, '.welink-cli', 'credentials.json'), 'utf8')).uid; } catch { return ''; } };
test('掉线后在命令行换了账号：旧账号的草稿、附件、撤回都不用新账号执行；同一账号照常', async t => {
  const step = (_w, a, dir) => a[0] === 'auth' ? { code: 0, stdout: `UID: ${uidOf(dir)}\nUser Token: VALID (expires in 20m)`, stderr: '' } : OK;
  for (const flag of ['sendUser', 'sendGroup', 'sendMedia', 'recall']) {
    const s = setup(t); await s.good(); const seen = [], opt = { [flag]: true, expectUid: 'u00100001' }, spy = (...a) => { seen.push(a[1].slice(0, 2).join(' ')); return step(...a); };
    await s.run(['im', 'send-to-user'], spy, opt); assert.deepEqual(seen, ['im send-to-user'], '同一账号不多查一次');
    seen.length = 0; s.put(s.home, make('OTHER', true, 'u00200002'));
    await assert.rejects(s.run(['im', 'send-to-user'], spy, opt), e => e.code === 'WELINK_ACCOUNT_CHANGED' && /没有发出/.test(e.message));
    assert.deepEqual(seen, ['auth status'], flag);
  }
});
test('凭据里的账号写法对不上：以登录状态为准，是本人就照常发，确认不了就不发', async t => {
  const s = setup(t); await s.good(); for (const d of [s.home, s.iso]) s.put(d, make('ALIAS', true, 'someone.alias'));
  const go = uid => s.run(['im', 'send-to-user'], (_w, a) => a[0] === 'auth' ? { code: 0, stdout: uid ? `UID: ${uid}\nUser Token: VALID (expires in 20m)` : 'Status: not authenticated', stderr: '' } : OK, { sendUser: true, expectUid: 'u00100001' });
  assert.deepEqual((await go('u00100001')).calls.map(x => x.split(':')[1]), ['auth status', 'im send-to-user']);
  await assert.rejects(go(''), /确认不了/);
  await assert.rejects(s.run(['im', 'send-to-user'], (_w, a) => a[0] === 'auth' ? { code: 1, stdout: 'UID: u00100001\nUser Token: REVOKED', stderr: '' } : OK, { sendUser: true, expectUid: 'u00100001' }), /确认不了/, '令牌已作废：写着本人账号也不算');
});
// ---- 用户目录那份（12-22 17:50 第 9 次掉线：自动续期同一秒把用户那份和副本都写坏） ----
const LOGIN = ['auth', 'login'], AUTO = { allowSetup: true, authAutomatic: true }, LIMITED = { code: 1, stdout: '{"code":429}', stderr: '' };
// 用户目录里：auth login 写进 next；真实查询按当前凭据的标签判能不能用
const userSide = (s, next, usable, loginResult = { code: 0, stdout: 'Login success', stderr: '' }) => (w, a, dir) => {
  if (a[0] === 'auth' && a[1] === 'login') { s.put(dir, next); if (loginResult instanceof Error) throw loginResult; return loginResult; }
  return usable.includes(w === 'user' ? s.at().user : s.at().copy) ? OK : NO_SIGN;
};
test('自动续期写出坏凭据：用户那份换回原来能用的，修改时间也还原，副本和备份不动', async t => {
  for (const r of [{ code: 0, stdout: 'Login success', stderr: '' }, NO_SIGN]) {
    const s = setup(t); await s.good(); const f = path.join(s.home, '.welink-cli', 'credentials.json'), m = fs.statSync(f).mtimeMs;
    const { calls } = await s.run(LOGIN, userSide(s, make('BAD', false), ['GOOD'], r), AUTO);
    assert.deepEqual(s.at(), { user: 'GOOD', copy: 'GOOD', backup: 'GOOD' }); assert.equal(fs.statSync(f).mtimeMs, m);
    assert.deepEqual(calls, ['user:auth login', 'user:im query-recent-conversation', 'user:im query-recent-conversation']);
  }
});
test('自动续期正常：新的留下，只多验一次', async t => {
  const s = setup(t); await s.good(); const { calls } = await s.run(LOGIN, userSide(s, make('NEW', false), ['NEW']), AUTO);
  assert.equal(s.at().user, 'NEW'); assert.equal(calls.length, 2);
});
test('自动续期超时、被中止时已写坏：照样换回，原来的错误照常抛出', async t => {
  const s = setup(t); await s.good(); await assert.rejects(s.run(LOGIN, userSide(s, make('BAD', false), ['GOOD'], Object.assign(new Error('超时'), { code: 'WELINK_TIMEOUT' })), AUTO), /超时/);
  assert.equal(s.at().user, 'GOOD');
});
test('新旧两份都不能用：留新的（可能带着刚换发的长期令牌），不来回折腾', async t => {
  const s = setup(t); await s.good(); const { calls } = await s.run(LOGIN, userSide(s, make('BAD', false), []), AUTO); assert.equal(s.at().user, 'BAD'); assert.equal(calls.length, 3);
});
test('验证时碰上限流：不原地等，马上放开；冷却过后由下一条查询再验，坏的换回、好的留下', async t => {
  for (const [tag, usable, want] of [['BAD', ['GOOD'], 'GOOD'], ['NEW', ['NEW', 'GOOD'], 'NEW']]) {
    const s = setup(t); await s.good(); const real = Date.now, side = userSide(s, make(tag, false), usable); t.after(() => { Date.now = real; });
    const at = real(); const { calls } = await s.run(LOGIN, (w, a, d) => a[0] === 'im' ? LIMITED : side(w, a, d), AUTO);
    assert.equal(calls.length, 2); assert.ok(real() - at < 5000, '不占着队列等'); assert.equal(s.at().user, tag);
    assert.deepEqual((await s.run(IM, side)).calls, ['copy:im query-recent-conversation'], '冷却没过不多查');
    Date.now = () => real() + 32000; const next = await s.run(IM, side); Date.now = real;
    assert.equal(s.at().user, want); assert.equal(next.result, OK); assert.equal((await s.run(IM, side)).calls.length, 1, '验出结果后不再多查');
  }
});
test('期间本人在终端重新登录或换了账号：不覆盖', async t => {
  for (const cred of [make('HAND', false), make('HAND', false, 'u00200002')]) {
    const s = setup(t); await s.good(); const side = userSide(s, make('BAD', false), ['GOOD', 'HAND']);
    await s.run(LOGIN, (w, a, d) => { const r = side(w, a, d); if (a[0] === 'im' && s.at().user === 'BAD') { s.put(s.home, cred); return NO_SIGN; } return r; }, AUTO);
    assert.equal(s.at().user, 'HAND');
  }
  const s = setup(t); await s.good(); let first = true;
  await s.run(LOGIN, (w, a, d) => { if (a[0] === 'auth') { s.put(d, make('BAD', false)); return OK; } if (first) { first = false; return NO_SIGN; } s.put(s.home, make('HAND', false)); return NO_SIGN; }, AUTO);
  assert.equal(s.at().user, 'HAND', '换回后验证期间本人登录的，不再盖回去');
});
test('副本坏了、直接试用户那份时被续期写坏：用户那份换回，副本也跟着换好，这次查询就有结果', async t => {
  const s = setup(t); s.put(s.home, make('USER', false)); s.put(s.iso, make('COPY', false)); let hit = 0;
  const r = await s.run(IM, (w, a, d) => { if (a[0] === 'auth') return VALID; if (w === 'copy') return s.at().copy === 'USER' ? OK : NO_SIGN; hit += 1; if (hit === 1) { s.put(d, make('BAD', false)); return NO_SIGN; } return s.at().user === 'USER' ? OK : NO_SIGN; });
  assert.deepEqual(s.at(), { user: 'USER', copy: 'USER', backup: 'USER' }); assert.equal(r.result, OK);
});
test('被别的电脑挤下线（只报缺签名）：用户那份令牌已过期就不去试，免得触发续期改写它', async t => {
  const s = setup(t); await s.good(); s.put(s.home, make('USER', false));
  const EXP = { code: 0, stdout: 'UID: u00100001\nUser Token: EXPIRED\nHint: Token will auto-refresh on next command.', stderr: '' };
  const { calls } = await s.run(IM, (w, a, d) => { if (a[0] === 'auth') return EXP; if (w === 'user') s.put(d, make('BAD', false)); return NO_SIGN; });
  assert.deepEqual(calls, ['copy:im query-recent-conversation', 'user:auth status']); assert.equal(s.at().user, 'USER');
});
test('自动续期说成功、新旧都被真实查询拒绝：带回标记，不同步进副本；本人已取消时不再验', async t => {
  const s = setup(t); s.put(s.home, make('OLD', false)); s.put(s.iso, make('COPY', false));
  const { result } = await s.run(LOGIN, userSide(s, make('BAD', false), []), AUTO); assert.equal(result.credRejected, true); assert.equal(s.at().copy, 'COPY');
  const u = setup(t); await u.good(); const c = new AbortController();
  const r = await u.run(LOGIN, (w, a, d) => { c.abort(); return userSide(u, make('NEW', false), [])(w, a, d); }, { ...AUTO, signal: c.signal }); assert.equal(r.calls.length, 1); assert.equal(u.at().user, 'NEW');
});
test('本人扫码登录：不验证、不换回', async t => {
  const s = setup(t); await s.good(); const { calls } = await s.run(LOGIN, userSide(s, make('SCAN', false), []), { allowSetup: true }); assert.equal(s.at().user, 'SCAN'); assert.deepEqual(calls, ['user:auth login']);
});
test('已判定被挤下线：不管副本报什么，都不在用户目录跑任何命令', async t => {
  for (const [args, r] of [[['auth', 'status'], OUT], [IM, NO_SIGN]]) {
    const s = setup(t); await s.good(); s.put(s.home, make('USER', false)); const { calls } = await s.run(args, () => r, { noUserTry: true });
    assert.ok(calls.every(c => c.startsWith('copy:')), calls.join()); assert.equal(s.at().user, 'USER');
  }
  const s = setup(t); s.put(s.home, make('USER', false)); // 副本用不了：令牌过期就不查，有效才查
  const go = st => s.run(IM, (w, a) => a[0] === 'auth' ? st : OK, { noUserTry: true, home: '' });
  let r = await go(OUT); assert.deepEqual(r.calls, ['user:auth status']); assert.match(r.result.stderr, /sign\/nonce/); r = await go(VALID); assert.equal(r.result, OK);
});
test('断网时不多等：上次没验出结果的，这条查询自己失败就不再验；没验出结果会带回标记', async t => {
  const s = setup(t); await s.good(); const side = userSide(s, make('BAD', false), ['GOOD']), real = Date.now; t.after(() => { Date.now = real; });
  const first = await s.run(LOGIN, (w, a, d) => a[0] === 'im' ? LIMITED : side(w, a, d), AUTO); assert.equal(first.result.credPending, true);
  Date.now = () => real() + 32000; const { calls } = await s.run(IM, () => ({ code: 1, stdout: '', stderr: 'network error: connect ETIMEDOUT' })); assert.equal(calls.length, 1);
  await s.run(IM, side); assert.equal(s.at().user, 'GOOD');
});
test('本人刚在终端登录、第一次验证时被续期写坏：换回后照样换进副本，不清掉登录标记白登一次', async t => {
  const s = setup(t); await s.good(); H.noteManualLogin({ iso: s.iso, home: s.home }); s.put(s.home, make('HAND', false)); let hit = 0;
  await s.run(IM, (w, a, d) => { if (w === 'copy') return OK; hit += 1; if (hit === 1) { s.put(d, make('BAD', false)); return NO_SIGN; } return s.at().user === 'HAND' ? OK : NO_SIGN; });
  assert.equal(s.at().user, 'HAND'); assert.equal(s.at().copy, 'HAND');
});
test('换回原来那份后没验出结果：不算续期成功；延后复验整轮最多 10 秒', async t => {
  const s = setup(t); await s.good(); let n = 0; const side = userSide(s, make('BAD', false), ['GOOD']);
  const r = await s.run(LOGIN, (w, a, d) => a[0] === 'im' && ++n === 2 ? LIMITED : side(w, a, d), AUTO); assert.equal(r.result.credPending, true); assert.equal(s.at().user, 'GOOD');
  const u = setup(t); await u.good(); const real = Date.now, su = userSide(u, make('BAD', false), ['GOOD']); let skew = 0; t.after(() => { Date.now = real; }); Date.now = () => real() + skew;
  await u.run(LOGIN, (w, a, d) => a[0] === 'im' ? LIMITED : su(w, a, d), AUTO); skew += 32000; const budget = [];
  await H.runIsolated(IM, { env: u.env, home: u.iso }, async (a, o) => { const user = path.resolve(o.env.USERPROFILE) !== path.resolve(u.iso); if (user) { budget.push(o.timeoutMs); skew += 9000; return NO_SIGN; } return OK; }, W.authFailed);
  assert.ok(budget[0] <= 10000 && budget[1] <= 1100, budget.join());
});
test('正常在线时被挤下线：用户那份和副本是同一份验证过的，不再去用户目录重跑', async t => {
  const s = setup(t); await s.good(); const { calls } = await s.run(IM, (w, a, d) => { if (a[0] === 'auth') return VALID; if (w === 'user') s.put(d, make('BAD', false)); return NO_SIGN; });
  assert.deepEqual(calls, ['copy:im query-recent-conversation']); assert.equal(s.at().user, 'GOOD');
});
test('查登录状态时内部那条查询报缺签名：带出标记；被挤下线、副本又用不了时不在用户目录发消息', async t => {
  const s = setup(t); await s.good(); s.put(s.home, make('OTHER', false)); const r = await s.run(['auth', 'status'], (w, a) => w === 'copy' ? OUT : a[0] === 'im' ? NO_SIGN : VALID); assert.equal(r.result.signMissing, true); assert.equal(r.result.stdout, OUT.stdout);
  const u = setup(t); u.put(u.home, make('USER', false)); const x = await u.run(['im', 'send-to-user'], (_w, a) => a[0] === 'auth' ? VALID : OK, { noUserTry: true, home: '', sendUser: 'x' }); assert.ok(!x.calls.some(c => /send-to-user/.test(c))); assert.equal(x.result.code, 1);
});

test('被挤下线、助理副本又正好失效：用户那份报了缺签名，副本随后报没登录或已过期，整轮登录检查都不自动登录；真实查询成功后照常续期', async t => {
  const { CompanyAssistant } = require('../core/company-assistant/service');
  const now = Date.now; let skew = 0; Date.now = () => now() + skew; t.after(() => { Date.now = now; }); // 时钟只往前走：排队等待按它推进，不真等
  for (const dead of ['Error: Not logged in', 'Error: Token expired and refresh token invalid']) {
    const s = setup(t); await s.good(); s.put(s.home, make('FRESH')); let kicked = true, expired = false; const calls = [];
    const step = (where, a) => { calls.push(`${where}:${a[0]} ${a[1]}`); if (a[1] === 'login') return OK;
      if (where === 'copy' && s.at().copy !== 'FRESH') return a[0] === 'auth' ? OUT : { code: 1, stdout: '', stderr: dead }; return a[0] === 'auth' ? expired || VALID : kicked ? NO_SIGN : OK; };
    const a = new CompanyAssistant({ dataDir: path.join(s.root, 'data'), noTools: true, noTimer: true, bus: { latest: () => [] }, welinkAccounts: () => null, welinkRun: (args, o) => s.run(args, step, o).then(r => r.result) });
    a.cli = () => 'x'; a.welinkGate.sleep = async ms => { skew += ms; }; a.refresh = async () => {}; t.after(() => { a.welinkGate.flush(); a.closed = true; });
    const logins = () => calls.filter(c => c.endsWith('auth login')).length;
    await a.auth.check({ force: true }); assert.ok(calls.includes('user:im query-recent-conversation'), '用户那份确实试过并报缺签名'); assert.ok(calls.includes('copy:im query-recent-conversation'), '副本随后报普通登录失败');
    assert.equal(a.auth.kicked(), true, dead); assert.equal(logins(), 0, dead); await a.auth.check({ force: true }); assert.equal(logins(), 0, '下一轮也不登录');
    // 另一台电脑退出了：副本仍是坏的，靠低频看一眼用户那份自己恢复，全程不登录；令牌已过期时连看都不看（一看就会触发续期）
    kicked = false; skew += 31 * 60000; calls.length = 0;
    for (expired of [OUT, { code: 1, stdout: 'UID: u00100001', stderr: 'unexpected exit' }]) { await a.auth.check({ force: true }); skew += 31 * 60000; }
    assert.equal(calls.filter(c => c === 'user:im query-recent-conversation').length, 0, '令牌过期、或状态没查成，都不碰用户那份'); assert.equal(logins(), 0);
    expired = false; skew += 31 * 60000; await a.auth.check({ force: true });
    assert.equal(a.auth.kicked(), false, '自己恢复'); assert.equal(logins(), 0, '恢复不靠自动登录'); assert.equal(s.at().copy, 'FRESH', '副本换成能用的那份');
  }
});
