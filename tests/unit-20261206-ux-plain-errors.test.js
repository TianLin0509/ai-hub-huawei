'use strict';
// 报错人话化：整理桌面不吐 PowerShell 原文，网络错误码翻成一句人话。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createDesktopOrganizer, shortDesktopReason } = require('../core/desktop-organizer');
const { netErrorText, humanizeNetError } = require('../core/net-error-text');
const { attachDesktopOrganizerPanel, humanizeError } = require('../renderer/desktop-organizer-panel');

test('整理桌面：Base64 命令行与 CLIXML 不进界面，只留短原因', () => {
  const raw = 'Command failed: powershell.exe -NoProfile -NonInteractive -EncodedCommand ' + 'JABFAHIAcgBvAHIA'.repeat(20)
    + '\n#< CLIXML\n<Objs Version="1.1.0.1"><S S="Error">Get-ChildItem : Cannot find path \'C:\\Users\\x\\Desktop\'_x000D__x000A_</S></Objs>';
  const reason = shortDesktopReason(raw);
  assert.equal(reason, '桌面文件夹不存在或已被移走');
  assert.doesNotMatch(reason, /CLIXML|EncodedCommand|JABF/);
  assert.equal(shortDesktopReason('#< CLIXML <Objs><Obj S="progress" RefId="0"></Obj></Objs>'), '系统没有返回可读的原因');
  assert.equal(shortDesktopReason('Access to the path is denied'), '没有权限读取桌面文件夹');
});

test('整理桌面面板：原始 PowerShell 报错一律换成人话', () => {
  assert.equal(humanizeError('Command failed: powershell.exe -EncodedCommand AAAA\n#< CLIXML'), '暂时读不到桌面文件：系统没有返回可读的原因');
  assert.equal(humanizeError('暂时读不到桌面文件：没有权限读取桌面文件夹'), '暂时读不到桌面文件：没有权限读取桌面文件夹');
  assert.equal(humanizeError(''), '操作失败，请重试');
});

test('网络错误码：连不上类统一成「无法连接内源，请确认已连公司内网或 VPN」', () => {
  assert.equal(netErrorText('内源连不上：net::ERR_CONNECTION_CLOSED'), '无法连接内源，请确认已连公司内网或 VPN');
  assert.equal(netErrorText('getaddrinfo ENOTFOUND openx.example'), '无法连接内源，请确认已连公司内网或 VPN');
  assert.match(netErrorText('net::ERR_PROXY_CONNECTION_FAILED'), /代理/);
  assert.match(netErrorText('net::ERR_CERT_AUTHORITY_INVALID'), /证书/);
  assert.match(netErrorText('net::ERR_CONNECTION_RESET', { target: '维护人电脑' }), /维护人电脑/);
  assert.equal(netErrorText('签名校验失败'), '');
  assert.equal(humanizeNetError('签名校验失败'), '签名校验失败');
});

test('整理桌面：个人桌面暂不可读时拒绝只扫公共桌面，且旧批次撤销仍按已知根校验', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'hubh-org-p1-'));
  try {
    const personal = path.join(tmp, 'Desktop');
    const pub = path.join(tmp, 'PublicDesktop');
    const artifactsRoot = path.join(tmp, 'Artifacts');
    await fs.mkdir(personal, { recursive: true });
    await fs.mkdir(pub, { recursive: true });
    await fs.writeFile(path.join(personal, 'mine.txt'), 'a');
    await fs.writeFile(path.join(pub, 'shared.txt'), 'b');

    let personalReadable = true;
    const windowsEntries = async () => personalReadable
      ? {
        personalRoot: personal, publicRoot: pub, knownRoots: [personal, pub], roots: [personal, pub], failedRoots: [],
        items: [
          { kind: 'personal', root: personal, name: 'mine.txt', hidden: false, link: false },
          { kind: 'public', root: pub, name: 'shared.txt', hidden: false, link: false },
        ],
      }
      : {
        personalRoot: personal, publicRoot: pub, knownRoots: [personal, pub], roots: [pub],
        failedRoots: [{ kind: 'personal', root: personal, missing: false, error: 'Access to the path is denied' }],
        items: [{ kind: 'public', root: pub, name: 'shared.txt', hidden: false, link: false }],
      };

    // 正常扫描并收纳一次（公共桌面项归入「公共桌面」子目录）
    const org1 = createDesktopOrganizer({ artifactsRoot, windowsEntries });
    const plan = await org1.scan();
    const pubRow = plan.items.find(x => x.name === 'shared.txt');
    assert.ok(pubRow.target.includes(`${path.sep}公共桌面${path.sep}`));
    const exec = await org1.execute({ id: plan.id, mode: 'all' });
    assert.equal(exec.moved, 2);

    // 个人桌面暂不可读：新实例 scan 必须报错拒绝部分扫描，但 undo 仍认可已知根而不报「路径不合法」
    personalReadable = false;
    const org2 = createDesktopOrganizer({ artifactsRoot, windowsEntries });
    await assert.rejects(() => org2.scan(), /没有权限读取桌面文件夹/);
    const undone = await org2.undo();
    assert.equal(undone.ok, true);
    assert.equal(undone.restored, 2);

    // 首次仅拿到公共根时缓存不锁死：重定向个人桌面恢复后，同一实例再次 undo 会刷新已知根并成功还原
    personalReadable = true;
    const plan2 = await org1.scan();
    await org1.execute({ id: plan2.id, mode: 'all' });
    let includePersonalRoot = false;
    const org3 = createDesktopOrganizer({
      artifactsRoot,
      windowsEntries: async () => (includePersonalRoot
        ? { personalRoot: personal, publicRoot: pub, knownRoots: [personal, pub], roots: [personal, pub], failedRoots: [], items: [] }
        : { personalRoot: '', publicRoot: pub, knownRoots: [pub], roots: [pub], failedRoots: [{ kind: 'personal', root: '', missing: true, error: 'no desktop folder found' }], items: [] }),
    });
    await assert.rejects(() => org3.undo(), /路径不合法/);
    includePersonalRoot = true;
    const recovered = await org3.undo();
    assert.equal(recovered.ok, true);
    assert.equal(recovered.restored, 2);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('整理桌面面板：剪贴板复制失败时给出可见反馈', async () => {
  const listeners = {};
  const trigger = { setAttribute() {}, focus() {}, addEventListener(k, fn) { listeners['t:' + k] = fn; } };
  const panel = {
    hidden: true, innerHTML: '',
    setAttribute() {},
    addEventListener(k, fn) { listeners['p:' + k] = fn; },
  };
  const doc = {
    body: { appendChild() {} },
    getElementById: id => (id === 'btn-desktop-organizer' ? trigger : null),
    createElement: () => panel,
    addEventListener() {},
  };
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async () => { throw new Error('denied'); } } },
  });
  try {
    attachDesktopOrganizerPanel({
      document: doc,
      escapeHtml: s => String(s || ''),
      invoke: async () => ({ ok: false, error: '暂时读不到桌面文件：没有权限读取桌面文件夹', detail: 'raw' }),
      storage: null,
    });
    listeners['t:click']();
    await new Promise(r => setImmediate(r));
    assert.match(panel.innerHTML, /复制详情/);
    listeners['p:click']({ target: { closest: sel => (sel === '[data-do]' ? { dataset: { do: 'copy-detail' } } : null) } });
    await new Promise(r => setImmediate(r));
    assert.match(panel.innerHTML, /复制失败/);
    assert.match(panel.innerHTML, /无法写入剪贴板/);
  } finally {
    if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
    else delete globalThis.navigator;
  }
});

test('个人页足迹热力图：月末不重复标同月，月初补上当月标签', () => {
  const profileSrc = require('node:fs').readFileSync(path.join(__dirname, '../renderer/profile-page.js'), 'utf8');
  const m = profileSrc.match(/function heatHtml[\s\S]*?\n\}/);
  assert.ok(m, 'heatHtml exists');
  const heatHtml = new Function(`${m[0]}; return heatHtml;`)();
  const makeDays = (startIso, count) => {
    const out = [];
    const d = new Date(startIso + 'T00:00:00Z');
    for (let i = 0; i < count; i++) {
      out.push({ day: d.toISOString().slice(0, 10), lv: 0, xp: 0 });
      d.setUTCDate(d.getUTCDate() + 1);
    }
    return out;
  };
  // 2026-08-03 (Mon) ~ 2026-08-31 (Mon) = 5 cols, all in August -> only one 「8月」
  const augHtml = heatHtml(makeDays('2026-08-03', 29));
  assert.equal((augHtml.match(/8月/g) || []).length, 1);
  // 2026-11-02 (Mon) ~ 2026-12-06 (Sun) -> 「11月」and trailing 「12月」
  const decHtml = heatHtml(makeDays('2026-11-02', 35));
  assert.equal((decHtml.match(/11月/g) || []).length, 1);
  assert.equal((decHtml.match(/12月/g) || []).length, 1);
});
