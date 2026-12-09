'use strict';
// w3 登录兜底链诊断（设计稿 B v2 §6）：白名单脱敏、只留 20 条、一键反馈摘要；反馈场景词不误判裸 key。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const D = require('../core/w3-login/chain-diag');
const { feedbackScenes } = require('../core/hub-feedback');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'w3chain-diag-'));
// 伪造的敏感串：拼接构造，避免仓库里出现完整的凭据或邮箱形状。
const SECRETS = ['hwsso_login=' + 'AbCdEf0123', 'ticket-' + 'ST-998877', 'sk-' + 'free0key0abcdef', 'someone' + '@' + 'example.com', 'C:' + '\\Users\\alice\\AppData', 'https://' + 'w3.example.com/next', 'x00' + '123456'];

test('chain-diag：注入伪造 Cookie / ticket / 免费 key / 邮箱 / 盘符路径 / 网址 / 工号，写盘和反馈摘要 0 残留', () => {
  const dir = tmp();
  try {
    assert.equal(D.record(dir, {
      at: 1000, source: SECRETS[3], outcome: SECRETS[0], xgate: SECRETS[1], edgeCompat: SECRETS[4], freeMB: 3000, claimCode: SECRETS[2],
      cookie: SECRETS[0], url: SECRETS[5], account: SECRETS[6],
      steps: [
        { step: 'browser', outcome: 'next', reason: SECRETS[0], ms: 1234, cookies: [SECRETS[0]] },
        { step: 'edge', outcome: SECRETS[2], reason: 'timeout', ms: -5, url: SECRETS[5] },
        { step: SECRETS[4], outcome: 'ok', reason: 'x', ms: 1 },
      ],
    }, { now: 2000 }), true);
    D.noteClaim(dir, SECRETS[2]);
    const raw = fs.readFileSync(path.join(dir, 'w3-login', D.FILE), 'utf8');
    const summary = D.feedbackSummary({ dataDir: dir, now: 61000 });
    for (const s of SECRETS) {
      assert.ok(!raw.includes(s), `写盘残留 ${s}`);
      assert.ok(!summary.includes(s), `摘要残留 ${s}`);
    }
    const [e] = D.read(dir);
    assert.deepEqual(Object.keys(e).sort(), ['at', 'claimCode', 'edgeCompat', 'freeMB', 'outcome', 'source', 'steps', 'xgate']);
    assert.deepEqual(e.steps, [{ step: 'browser', outcome: 'next', reason: '', ms: 1234 }, { step: 'edge', outcome: 'error', reason: 'timeout', ms: 0 }]);
    assert.deepEqual([e.source, e.outcome, e.xgate, e.edgeCompat, e.claimCode, e.freeMB], ['pill', 'unknown', 'unknown', 'none', 'other', 2816]);
    assert.match(summary, /最近一次 w3 登录（右上角，1 分钟前）：日常浏览器 → 登录小窗 timeout，结果 unknown，领 key other/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('chain-diag：只留最近 20 条；摘要写清来源、每一步、Edge 不可用和近 N 次失败数；没有记录返回空串', () => {
  const dir = tmp();
  try {
    assert.equal(D.feedbackSummary({ dataDir: dir }), '');
    for (let i = 0; i < 25; i++) D.record(dir, { at: i, source: 'pill', outcome: i % 5 ? 'ok' : 'need-login', steps: [{ step: 'edge', outcome: 'ok', ms: 10 }] });
    D.record(dir, { at: 100, source: 'onboarding', outcome: 'error', xgate: 'off', edgeCompat: 'hkcu', steps: [{ step: 'browser', outcome: 'blocked', reason: 'edge-compat', ms: 0 }] });
    D.noteClaim(dir, 'needs_login');
    const list = D.read(dir);
    assert.equal(list.length, D.KEEP);
    assert.equal(list[0].at, 6, '最旧的被挤掉');
    const s = D.feedbackSummary({ dataDir: dir, now: 100 });
    assert.match(s, /首次准备 \/ 领 key/);
    assert.match(s, /日常浏览器（Edge 不可用） edge-compat，结果 error，领 key needs_login，免密 off，Edge 兼容层 hkcu/);
    assert.match(s, /近 20 次里 4 次没登上/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('chain-diag：没有数据目录或文件损坏不抛错', () => {
  assert.equal(D.record('', { steps: [] }), false);
  const dir = tmp();
  try {
    fs.mkdirSync(path.join(dir, 'w3-login'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'w3-login', D.FILE), '{bad');
    assert.deepEqual(D.read(dir), []);
    assert.equal(D.noteClaim(dir, 'ok'), false);
    assert.equal(D.record(dir, { source: 'feature', steps: [] }), true);
    assert.equal(D.read(dir).length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('反馈场景词：w3 / 免密 / 领免费 key 进 w3 场景；裸 API key、SSH key、快捷键不误判', () => {
  const has = description => feedbackScenes({ description }).includes('w3');
  assert.ok(has('首次准备时领取免费 key 一直转圈'));
  assert.ok(has('w3 登不上'));
  assert.ok(has('免密没生效'));
  assert.ok(has('领 key 失败'));
  assert.ok(!has('API key 粘贴后报错'));
  assert.ok(!has('SSH key 配置不对'));
  assert.ok(!has('快捷键 key 冲突'));
  assert.ok(feedbackScenes({ view: 'onboarding' }).includes('w3'));
});

test('复审 P2-1：原因键只收已知枚举——形如免费 key、工号的串放进 steps[].reason 也不落盘', () => {
  const dir = tmp();
  try {
    D.record(dir, { at: 1, source: 'onboarding', outcome: 'error', steps: [
      { step: 'browser', outcome: 'next', reason: SECRETS[2], ms: 1 }, { step: 'edge', outcome: 'error', reason: SECRETS[6], ms: 1 },
      { step: 'xgate', outcome: 'next', reason: 'no-xgate', ms: 1 }, { step: 'edge', outcome: 'blocked', reason: 'edge-compat', ms: 0 }] });
    const raw = fs.readFileSync(path.join(dir, 'w3-login', D.FILE), 'utf8');
    assert.ok(!raw.includes(SECRETS[2]) && !raw.includes(SECRETS[6]));
    assert.deepEqual(D.read(dir)[0].steps.map(s => s.reason), ['', '', 'no-xgate', 'edge-compat']);
    assert.ok(!D.feedbackSummary({ dataDir: dir }).includes(SECRETS[6]));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
