'use strict';
// 大厅公告（2026-11-28）：维护人偶尔给全员发一条公告（节日祝福、紧急通知），极少使用。
// 防伪造：收件机地址发布在内源，谁都可能冒充收件机，所以清单必须带管理员签名（Ed25519），成员端用下面内置的公钥验过才显示。
// 撤回＝发一份不含它的新清单；清单带递增序号 seq，成员端只认比手上更新的，旧清单重放无效。
// 内容只允许纯文本：去控制字符、零宽与方向控制字符，限长；界面只用 textContent 显示，不解析任何标记。
const crypto = require('node:crypto');

const ADMIN_PUBLIC_KEY_B64 = 'MCowBQYDK2VwAyEA0uYDQ2CfGSB+D42ghctz1w7ftSUHlR3LgSFQCIEspog=';
const KDF_SALT = 'hubh-announce-admin-v1';
const KDF_OPTS = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const KIND = 'hubh-announce';

const LEVELS = ['normal', 'urgent'];
const TITLE_MAX = 30;
const BODY_MAX = 500;
const MAX_ITEMS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const TTL_DAYS = [1, 3, 7, 30];
const MAX_TTL_MS = 30 * DAY_MS;
const ID_RE = /^[a-z0-9]{12}$/;
const MAX_SIGNED_BYTES = 8 * 1024;

const str = v => (typeof v === 'string' ? v : '');
// 控制字符（保留换行）、零宽字符与文字方向控制符（按码位拼出，源码里不放不可见字符）。
const STRIP_RE = new RegExp('[' + [[0x00, 0x09], [0x0b, 0x1f], [0x7f, 0x9f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x2069], [0xfeff, 0xfeff]]
  .map(([a, b]) => String.fromCharCode(a) + '-' + String.fromCharCode(b)).join('') + ']', 'g');
const clip = (text, max) => [...text].slice(0, max).join('');

function cleanTitle(value) {
  return clip(str(value).replace(/\r\n?/g, '\n').replace(STRIP_RE, '').replace(/\s+/g, ' ').trim(), TITLE_MAX).trim();
}
function cleanBody(value) {
  const text = str(value).replace(/\r\n?/g, '\n').replace(STRIP_RE, '')
    .split('\n').map(line => line.replace(/[ \t　]+/g, ' ').trimEnd()).join('\n')
    .replace(/\n{3,}/g, '\n\n').trim();
  return clip(text, BODY_MAX).trim();
}

// 一条公告：{ id, level, title, body, at, exp }。不合格返回 null。
function sanitizeItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = str(raw.id), title = cleanTitle(raw.title), body = cleanBody(raw.body);
  const at = Number(raw.at), exp = Number(raw.exp);
  if (!ID_RE.test(id) || !LEVELS.includes(raw.level) || !title || !Number.isFinite(at) || !Number.isFinite(exp) || exp <= at || exp - at > MAX_TTL_MS) return null;
  return { id, level: raw.level, title, body, at: Math.floor(at), exp: Math.floor(exp) };
}

const normalizePass = pass => str(pass).replace(/[^0-9a-z]/gi, '').toUpperCase();

function deriveAdminKey(passphrase) {
  const norm = normalizePass(passphrase);
  if (norm.length < 12) throw new Error('口令太短');
  const seed = crypto.scryptSync(norm, KDF_SALT, 32, KDF_OPTS);
  const privateKey = crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const publicKeyB64 = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64');
  return { privateKey, publicKeyB64 };
}

// 清单正文 p（JSON 文本，签的就是这串字节）+ 签名 s（base64）。
function signBulletin({ seq, items }, privateKey) {
  const clean = (Array.isArray(items) ? items : []).map(sanitizeItem).filter(Boolean).slice(0, MAX_ITEMS);
  const p = JSON.stringify({ k: KIND, v: 1, seq: Math.floor(Number(seq) || 0), items: clean });
  const s = crypto.sign(null, Buffer.from(p, 'utf8'), privateKey).toString('base64');
  return { p, s };
}

let cachedKey = null;
function publicKey(b64) {
  if (!b64 && cachedKey) return cachedKey;
  const key = crypto.createPublicKey({ key: Buffer.from(b64 || ADMIN_PUBLIC_KEY_B64, 'base64'), format: 'der', type: 'spki' });
  if (!b64) cachedKey = key;
  return key;
}

// 验签并解析。不合格返回 null，不抛错。返回 { seq, items }（items 已重新清洗）。
function verifyBulletin(signed, publicKeyB64) {
  try {
    if (!signed || typeof signed !== 'object') return null;
    const p = str(signed.p), s = str(signed.s);
    if (!p || Buffer.byteLength(p) > MAX_SIGNED_BYTES) return null;
    const sig = Buffer.from(s, 'base64');
    if (sig.length !== 64) return null;
    if (!crypto.verify(null, Buffer.from(p, 'utf8'), publicKey(publicKeyB64), sig)) return null;
    const body = JSON.parse(p);
    if (!body || body.k !== KIND || body.v !== 1 || !Number.isFinite(body.seq) || !Array.isArray(body.items)) return null;
    return { seq: body.seq, items: body.items.map(sanitizeItem).filter(Boolean).slice(0, MAX_ITEMS) };
  } catch { return null; }
}

const newId = () => crypto.randomBytes(6).toString('hex');

module.exports = {
  ADMIN_PUBLIC_KEY_B64, LEVELS, TITLE_MAX, BODY_MAX, MAX_ITEMS, TTL_DAYS, DAY_MS, MAX_TTL_MS, ID_RE, MAX_SIGNED_BYTES,
  cleanTitle, cleanBody, sanitizeItem, normalizePass, deriveAdminKey, signBulletin, verifyBulletin, newId,
};
