/**
 * Web Push (RFC 8030 / 8291 / 8292) の送信を Web Crypto だけで実装する。
 * Cloudflare Workers で web-push (Node 依存) を使わずに送るための最小実装。
 * oci/server.js が web-push で送っていた形式 (aes128gcm / VAPID ES256) に揃えている。
 */

const encoder = new TextEncoder();

function base64UrlEncode(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*={0,2}$/.test(text)) {
    throw new Error('Invalid base64url value');
  }
  const padded = text.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded + '='.repeat((4 - padded.length % 4) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** VAPID 秘密鍵 (base64url, 32byte) を CryptoKey にする。 */
async function importVapidPrivateKey(privateKey) {
  return crypto.subtle.importKey(
    'pkcs8',
    buildPkcs8(base64UrlDecode(privateKey)),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
}

/** 生の 32byte 秘密鍵を PKCS#8 (SEC1 ECPrivateKey ラッパー) にする。 */
function buildPkcs8(rawPrivateKey) {
  // SEC1 ECPrivateKey: version=1, privateKey(32), [0] namedCurve=OID 1.2.840.10045.3.1.7
  const ecBody = concatBytes(
    new Uint8Array([0x02, 0x01, 0x01]),
    new Uint8Array([0x04, 0x20]),
    rawPrivateKey,
    new Uint8Array([0xa0, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07])
  );
  const ecPrivateKey = concatBytes(new Uint8Array([0x30, ecBody.length]), ecBody);
  // PKCS#8: version=0, alg=id-ecPublicKey+prime256v1, privateKey=OCTET STRING
  const alg = new Uint8Array([
    0x30, 0x13,
    0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
    0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07,
  ]);
  const body = concatBytes(
    new Uint8Array([0x02, 0x01, 0x00]),
    alg,
    new Uint8Array([0x04, ecPrivateKey.length]),
    ecPrivateKey
  );
  return concatBytes(new Uint8Array([0x30, body.length]), body);
}

/** RFC 8292 の VAPID Authorization ヘッダ値を生成する。 */
export async function buildVapidAuthorization(privateKey, publicKey, audience, subject) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(encoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = base64UrlEncode(encoder.encode(JSON.stringify({
    aud: audience,
    exp: now + 12 * 60 * 60,
    sub: subject,
  })));
  const unsigned = `${header}.${payload}`;
  const key = await importVapidPrivateKey(privateKey);
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    encoder.encode(unsigned)
  ));
  return `vapid t=${unsigned}.${base64UrlEncode(signature)}, k=${publicKey}`;
}

export async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info },
    key,
    length * 8
  );
  return new Uint8Array(bits);
}

/** RFC 8291 の aes128gcm 暗号化を行い、HTTP ボディを返す。 */
export async function encryptPayload(subscription, payload) {
  const uaPublic = base64UrlDecode(subscription.keys.p256dh);
  const authSecret = base64UrlDecode(subscription.keys.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04 || authSecret.length !== 16) {
    throw new Error('Invalid subscription keys');
  }

  const serverKeys = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const serverPublic = new Uint8Array(await crypto.subtle.exportKey('raw', serverKeys.publicKey));
  const uaKey = await crypto.subtle.importKey(
    'raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []
  );
  const sharedSecret = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'ECDH', public: uaKey }, serverKeys.privateKey, 256
  ));

  const keyInfo = concat(encoder.encode('WebPush: info\0'), uaPublic, serverPublic);
  const ikm = await hkdf(authSecret, sharedSecret, keyInfo, 32);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hkdf(salt, ikm, encoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode('Content-Encoding: nonce\0'), 12);

  // 平文末尾に padding delimiter 0x02 を付ける (RFC 8188)。
  const plain = concat(encoder.encode(payload), new Uint8Array([0x02]));
  const aesKey = await crypto.subtle.importKey('raw', prk, { name: 'AES-GCM' }, false, ['encrypt']);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce }, aesKey, plain
  ));

  // RFC 8188 header = salt(16) | rs(4, uint32 big endian) | idlen(1) | keyid(65) = 86 bytes.
  const header = new Uint8Array(86);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096); // rs = 4096 (32bit big endian)
  header[20] = 65; // idlen == 鍵長 (非圧縮 P-256 公開鍵 65byte)
  header.set(serverPublic, 21); // keyid = server public key
  return concatBytes(header, ciphertext);
}

function concat(...parts) {
  return concatBytes(...parts);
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

/**
 * 既定で許可する Push Service のホスト（サフィックス一致）。
 * Web Push の endpoint は「利用者のブラウザが発行した Push Service の URL」なので、
 * ここに無いホストは `PUSH_ENDPOINT_ALLOWLIST` で明示的に追加する。
 * 任意 URL を許可すると、サーバーからの POST を内部ネットワークへ向けられる（SSRF）。
 */
export const DEFAULT_PUSH_HOSTS = Object.freeze([
  'fcm.googleapis.com',        // Chrome / Edge (FCM)
  'push.services.mozilla.com', // Firefox (updates.push.services.mozilla.com)
  'notify.windows.com',        // WNS (*.notify.windows.com)
  'push.apple.com',            // Safari (web.push.apple.com)
]);

/** `PUSH_ENDPOINT_ALLOWLIST`（カンマ区切り）を配列にする。 */
export function parsePushAllowlist(raw) {
  return String(raw || '')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
}

/** IP リテラル（IPv4 / [IPv6]）か。ホスト名 allowlist でしか通さない。 */
function isIpLiteral(hostname) {
  if (hostname.startsWith('[') && hostname.endsWith(']')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return true;
  // ブラケット無しの IPv6 は URL パースでは起きないが、念のため。
  return hostname.includes(':');
}

/** 明らかに内部を指すホスト名。 */
function isInternalHost(hostname) {
  return hostname === 'localhost'
    || hostname === 'metadata.google.internal'
    || hostname.endsWith('.local')
    || hostname.endsWith('.internal')
    || hostname.endsWith('.localhost');
}

/**
 * 送信先として許可してよい endpoint か。
 * - https のみ（http は開発でも不可。自己ホストは allowlist で https を指定する）
 * - userinfo 付き（`https://user@host/`）は不可
 * - IP リテラル・localhost・`.local` / `.internal` は不可
 * - 既定の Push Service または `extraHosts` のサフィックス一致のみ許可
 */
export function isAllowedPushEndpoint(endpoint, extraHosts = []) {
  if (typeof endpoint !== 'string' || !endpoint || endpoint.length > 1000) return false;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (url.username || url.password) return false;

  const host = url.hostname.toLowerCase();
  if (!host) return false;

  const extra = extraHosts.map((value) => String(value).toLowerCase()).filter(Boolean);
  // http は明示的に allowlist したホストだけ許可する（ローカルの Push スタブ・オンプレ用）。
  // 既定の Push Service はすべて https なので、通常運用で http は選ばれない。
  if (url.protocol === 'http:') return extra.includes(host);
  // IP リテラルと内部ホスト名は、明示的に allowlist へ書かれた場合だけ許可する
  // （ローカルの Push スタブやオンプレの Push サーバー用。既定では常に拒否）。
  if (isIpLiteral(host) || isInternalHost(host)) return extra.includes(host);

  const allowed = [...DEFAULT_PUSH_HOSTS, ...extra];
  return allowed.some((entry) => host === entry || host.endsWith(`.${entry}`));
}

/**
 * 購読先へプッシュ通知を送る。reminder.js の sendNotification に渡す形。
 * 404 / 410 は caller (reminder.js) が購読削除を処理できるよう statusCode を付ける。
 *
 * `vapid.allowedHosts` は `parsePushAllowlist(env.PUSH_ENDPOINT_ALLOWLIST)` を渡す。
 * 許可外の endpoint は送信前に弾く（redirect も追わない）。
 */
export async function sendNotification(subscription, payload, vapid) {
  const endpoint = subscription?.endpoint;
  if (!isAllowedPushEndpoint(endpoint, vapid?.allowedHosts || [])) throw new Error('Invalid endpoint');
  const url = new URL(endpoint);
  const body = await encryptPayload(subscription, payload);
  const subject = vapid.subject || 'mailto:admin@localhost';
  const authorization = await buildVapidAuthorization(vapid.privateKey, vapid.publicKey, url.origin, subject);

  const response = await fetch(endpoint, {
    method: 'POST',
    // 3xx を追うと allowlist 外へ飛ばされる。追従せず失敗させる。
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      Authorization: authorization,
      'TTL': '3600',
      'Urgency': 'normal',
    },
    body,
  });
  if (!response.ok) {
    const error = new Error(`Push service returned ${response.status}`);
    error.statusCode = response.status;
    throw error;
  }
  return response;
}
