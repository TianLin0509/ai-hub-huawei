'use strict';
// 团队 tab v2：一对一「队友密钥」（2026-12-06）。
//   - 每台 Hub 首次启动生成一对 X25519 长期密钥，私钥只在本机；
//   - 成为队友时交换公钥，ECDH + HKDF 得到两人独有的 32 字节队友密钥；
//   - 接收端只认「用哪把队友密钥能解开」，不信对方自报的名字或编号。移除队友 = 本机删掉这把钥匙，立即生效。
const crypto = require('node:crypto');

const MAGIC = Buffer.from('HMT1');
const IV_LEN = 12, TAG_LEN = 16, HEAD = MAGIC.length + IV_LEN;
const ID_RE = /^[0-9a-f]{8,64}$/;

function newIdentity(id) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  return {
    id: ID_RE.test(String(id || '')) ? String(id) : crypto.randomBytes(8).toString('hex'),
    pub: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    priv: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    createdAt: Date.now(),
  };
}

function pubOk(pub) {
  try {
    const k = crypto.createPublicKey({ key: Buffer.from(String(pub || ''), 'base64'), format: 'der', type: 'spki' });
    return k.asymmetricKeyType === 'x25519';
  } catch { return false; }
}

// 两人独有的队友密钥：双方各用自己的私钥 + 对方公钥算出同一个值。
function pairKey(identity, mateId, matePub) {
  const priv = crypto.createPrivateKey({ key: Buffer.from(identity.priv, 'base64'), format: 'der', type: 'pkcs8' });
  const pub = crypto.createPublicKey({ key: Buffer.from(String(matePub || ''), 'base64'), format: 'der', type: 'spki' });
  const shared = crypto.diffieHellman({ privateKey: priv, publicKey: pub });
  const salt = [String(identity.id), String(mateId)].sort().join('|');
  return Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.from(salt), Buffer.from('hub-mate-v1'), 32));
}

function seal(key, obj, aad) {
  const iv = crypto.randomBytes(IV_LEN);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) c.setAAD(Buffer.from(String(aad)));
  const body = Buffer.concat([c.update(Buffer.from(JSON.stringify(obj), 'utf8')), c.final()]);
  return Buffer.concat([MAGIC, iv, body, c.getAuthTag()]);
}

function open(key, buf, aad) {
  if (!Buffer.isBuffer(buf) || buf.length < HEAD + TAG_LEN || !buf.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('bad-envelope');
  const iv = buf.subarray(MAGIC.length, HEAD), tag = buf.subarray(buf.length - TAG_LEN);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  if (aad) d.setAAD(Buffer.from(String(aad)));
  d.setAuthTag(tag);
  return JSON.parse(Buffer.concat([d.update(buf.subarray(HEAD, buf.length - TAG_LEN)), d.final()]).toString('utf8'));
}

const sha256 = buf => crypto.createHash('sha256').update(buf || Buffer.alloc(0)).digest('hex');
function httpToken(key, { method, path, ts, body }) {
  return crypto.createHmac('sha256', key).update(`mate-http-v1|${method}|${path}|${ts}|${sha256(body)}`).digest('hex');
}
function safeEqualHex(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8'), y = Buffer.from(String(b || ''), 'utf8');
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

// 邀请码：12 位，一人一码、30 分钟有效、用过即废。派生用与旧团队不同的标签，两套邀请互不通用。
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newInviteCode() {
  const out = [];
  while (out.length < 12) {
    const b = crypto.randomBytes(16);
    for (const x of b) { if (x < 256 - (256 % CODE_ALPHABET.length) && out.length < 12) out.push(CODE_ALPHABET[x % CODE_ALPHABET.length]); }
  }
  return out.join('');
}
const normCode = code => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const prettyCode = code => { const c = normCode(code); return c.length === 12 ? c.match(/.{4}/g).join('-') : c; };
const inviteId = code => crypto.scryptSync(normCode(code), 'hub-mate-invite-id', 16).toString('hex');
const inviteKey = code => crypto.scryptSync(normCode(code), 'hub-mate-invite-key', 32);
const inviteAuth = code => crypto.scryptSync(normCode(code), 'hub-mate-invite-auth', 32).toString('hex');

const newMid = () => crypto.randomBytes(12).toString('hex');

module.exports = {
  ID_RE, newIdentity, pubOk, pairKey, seal, open, sha256, httpToken, safeEqualHex,
  CODE_ALPHABET, newInviteCode, normCode, prettyCode, inviteId, inviteKey, inviteAuth, newMid,
};
