import test from 'node:test';
import assert from 'node:assert/strict';
import { encryptPayload } from '../functions/shared/webpush.js';

const encoder = new TextEncoder();
const RECORD_SIZE = 4096;
const ID_LEN = 65; // 非圧縮 P-256 公開鍵
const HEADER_LEN = 16 + 4 + 1 + ID_LEN; // salt | rs | idlen | keyid (RFC 8188 §2.1)

function base64UrlEncode(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function concatBytes(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/** RFC 5869 HKDF-SHA256。UA 側の実装を webpush.js に依存させないため test 内で持つ。 */
async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info },
    key,
    length * 8
  );
  return new Uint8Array(bits);
}

/** User Agent 側: P-256 鍵ペアと 16byte auth secret を作り、購読情報を組み立てる。 */
async function createUserAgent() {
  const keys = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const authSecret = crypto.getRandomValues(new Uint8Array(16));
  return {
    keys,
    publicKey,
    authSecret,
    subscription: {
      endpoint: 'https://push.example.com/subscriptions/abc123',
      keys: {
        p256dh: base64UrlEncode(publicKey),
        auth: base64UrlEncode(authSecret),
      },
    },
  };
}

/** RFC 8291 §3.4 の UA 側復号手順。復号済み平文 (delimiter 除去済み) を返す。 */
async function decryptAsUserAgent(body, ua) {
  const salt = body.slice(0, 16);
  const recordSize = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(16);
  const idlen = body[20];
  const serverPublic = body.slice(21, 21 + idlen);
  const ciphertext = body.slice(21 + idlen);
  assert.equal(recordSize, RECORD_SIZE);
  assert.equal(idlen, ID_LEN);

  const serverKey = await crypto.subtle.importKey(
    'raw', serverPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []
  );
  const sharedSecret = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'ECDH', public: serverKey }, ua.keys.privateKey, 256
  ));

  const ikm = await hkdf(
    ua.authSecret,
    sharedSecret,
    concatBytes(encoder.encode('WebPush: info\0'), ua.publicKey, serverPublic),
    32
  );
  const cek = await hkdf(salt, ikm, encoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode('Content-Encoding: nonce\0'), 12);

  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['decrypt']);
  const plain = new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce }, aesKey, ciphertext
  ));
  assert.equal(plain[plain.length - 1], 0x02, '最終レコードは 0x02 デリミタで終わる');
  return plain.slice(0, plain.length - 1);
}

test('encrypted body starts with an RFC 8188 aes128gcm header', async () => {
  const ua = await createUserAgent();
  const body = await encryptPayload(ua.subscription, '{"title":"hello"}');

  assert.ok(body.length > HEADER_LEN);
  assert.equal(body.slice(0, 16).length, 16, 'salt is 16 bytes');
  // rs は 4byte big endian の 4096
  assert.deepEqual([...body.slice(16, 20)], [0x00, 0x00, 0x10, 0x00]);
  assert.equal(new DataView(body.buffer, body.byteOffset).getUint32(16), 4096);
  assert.equal(body[20], 65, 'idlen is the key length');
  const keyid = body.slice(21, HEADER_LEN);
  assert.equal(keyid.length, 65);
  assert.equal(keyid[0], 0x04, 'keyid is an uncompressed P-256 public key');
  // salt は毎回ランダム
  const second = await encryptPayload(ua.subscription, '{"title":"hello"}');
  assert.notDeepEqual(body.slice(0, 16), second.slice(0, 16));
});

test('user agent decrypts the aes128gcm body back to the original payload (RFC 8291)', async () => {
  const ua = await createUserAgent();
  const payload = JSON.stringify({ title: '賞味期限のお知らせ', body: '牛乳が明日切れます', url: '/list' });

  const body = await encryptPayload(ua.subscription, payload);
  const plain = await decryptAsUserAgent(body, ua);

  assert.equal(new TextDecoder().decode(plain), payload);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(plain)), JSON.parse(payload));
});

test('round trip works for an empty payload and for a large payload', async () => {
  const ua = await createUserAgent();

  const empty = await encryptPayload(ua.subscription, '');
  assert.equal(new TextDecoder().decode(await decryptAsUserAgent(empty, ua)), '');

  const large = JSON.stringify({ items: Array.from({ length: 400 }, (_, i) => `食品${i}`) });
  const largeBody = await encryptPayload(ua.subscription, large);
  assert.equal(new TextDecoder().decode(await decryptAsUserAgent(largeBody, ua)), large);
});

test('each encryption uses a fresh server keypair and salt', async () => {
  const ua = await createUserAgent();
  const first = await encryptPayload(ua.subscription, 'same');
  const second = await encryptPayload(ua.subscription, 'same');

  assert.notDeepEqual(first.slice(0, 16), second.slice(0, 16), 'salt differs');
  assert.notDeepEqual(first.slice(21, HEADER_LEN), second.slice(21, HEADER_LEN), 'ephemeral key differs');
  // どちらも復号できる
  const decoder = new TextDecoder();
  assert.equal(decoder.decode(await decryptAsUserAgent(first, ua)), 'same');
  assert.equal(decoder.decode(await decryptAsUserAgent(second, ua)), 'same');
});

test('rejects malformed subscriptions instead of emitting a broken header', async () => {
  const ua = await createUserAgent();
  const goodP256dh = ua.subscription.keys.p256dh;
  const goodAuth = ua.subscription.keys.auth;

  // p256dh が 64byte (0x04 prefix 無し)
  await assert.rejects(
    () => encryptPayload({ endpoint: 'https://push.example.com/x', keys: { p256dh: base64UrlEncode(ua.publicKey.slice(1)), auth: goodAuth } }, 'x'),
    /Invalid subscription keys/
  );
  // p256dh が別カーブ長 (32byte)
  await assert.rejects(
    () => encryptPayload({ endpoint: 'https://push.example.com/x', keys: { p256dh: base64UrlEncode(ua.publicKey.slice(0, 32)), auth: goodAuth } }, 'x'),
    /Invalid subscription keys/
  );
  // auth が 16byte でない
  await assert.rejects(
    () => encryptPayload({ endpoint: 'https://push.example.com/x', keys: { p256dh: goodP256dh, auth: base64UrlEncode(ua.authSecret.slice(0, 15)) } }, 'x'),
    /Invalid subscription keys/
  );
  // 非 base64url 文字列
  await assert.rejects(
    () => encryptPayload({ endpoint: 'https://push.example.com/x', keys: { p256dh: 'not base64!', auth: goodAuth } }, 'x'),
    /Invalid base64url value/
  );
});
