import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PUSH_HOSTS,
  isAllowedPushEndpoint,
  parsePushAllowlist,
  sendNotification,
} from '../functions/shared/webpush.js';
import { onRequestPost as onSubscribe } from '../functions/api/push/subscribe.js';

const ORIGIN = 'https://receipt-expiry-pwa.pages.dev';

function base64UrlEncode(bytes) {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** VAPID 署名には 32 バイトの秘密鍵が必要（base64url）。 */
async function createVapidKeys() {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', keys.privateKey);
  return { privateKey: jwk.d, publicKey: 'test-public-key' };
}

/** 暗号化を通すための最低限の購読（UA の P-256 公開鍵 65 バイト + auth 16 バイト）。 */
async function createSubscription(endpoint) {
  const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const authSecret = crypto.getRandomValues(new Uint8Array(16));
  return { endpoint, keys: { p256dh: base64UrlEncode(publicKey), auth: base64UrlEncode(authSecret) } };
}

test('rejects non-https and internal destinations', () => {
  const blocked = [
    'http://fcm.googleapis.com/fcm/send/x',
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1:8080/',
    'http://[::1]/',
    'http://localhost/',
    'http://foo.local/',
    'https://127.0.0.1/',
    'https://[::1]/',
    'https://localhost/',
    'https://metadata.google.internal/',
    'https://user:pass@fcm.googleapis.com/x',
    'not a url',
    '',
  ];
  for (const endpoint of blocked) {
    assert.equal(isAllowedPushEndpoint(endpoint), false, `拒否されるべき: ${endpoint}`);
  }
});

test('allows the default push services', () => {
  for (const endpoint of [
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://wns2-abc.notify.windows.com/w/?token=x',
    'https://web.push.apple.com/abc',
  ]) {
    assert.equal(isAllowedPushEndpoint(endpoint), true, `許可されるべき: ${endpoint}`);
  }
  assert.ok(DEFAULT_PUSH_HOSTS.includes('fcm.googleapis.com'));
});

test('extra hosts are only allowed when explicitly configured', () => {
  assert.equal(isAllowedPushEndpoint('https://ntfy.example.com/x'), false);
  assert.deepEqual(
    parsePushAllowlist(' ntfy.example.com , Push.Example.COM ,, '),
    ['ntfy.example.com', 'push.example.com'],
  );
  assert.equal(isAllowedPushEndpoint('https://ntfy.example.com/x', ['ntfy.example.com']), true);
  assert.equal(isAllowedPushEndpoint('https://sub.ntfy.example.com/x', ['ntfy.example.com']), true);
  // サフィックスはラベル境界で一致させる（別ドメインに化けない）。
  assert.equal(isAllowedPushEndpoint('https://ntfy.example.com.attacker.test/x', ['ntfy.example.com']), false);
});

test('sendNotification refuses a disallowed endpoint before fetching', async () => {
  const originalFetch = globalThis.fetch;
  let fetched = false;
  globalThis.fetch = async () => {
    fetched = true;
    return new Response(null, { status: 200 });
  };
  try {
    await assert.rejects(
      () => sendNotification(
        { endpoint: 'http://127.0.0.1:8080/internal', keys: { p256dh: 'AA', auth: 'BB' } },
        '{}',
        { publicKey: 'public', privateKey: 'private' },
      ),
      /Invalid endpoint/,
    );
    assert.equal(fetched, false, '許可外の endpoint では fetch しない');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('sendNotification does not follow redirects', async () => {
  const subscription = await createSubscription('https://fcm.googleapis.com/fcm/send/abc');
  const vapid = await createVapidKeys();
  const originalFetch = globalThis.fetch;
  let options;
  globalThis.fetch = async (_url, init) => {
    options = init;
    return new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } });
  };
  try {
    await assert.rejects(
      () => sendNotification(subscription, '{"title":"t"}', vapid),
      (error) => {
        assert.equal(error.statusCode, 302);
        return true;
      },
    );
    assert.equal(options.redirect, 'manual', '3xx を追わない');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('subscribe rejects an endpoint outside the allowlist with 400', async () => {
  const request = new Request(`${ORIGIN}/api/push/subscribe`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: ORIGIN,
      'CF-Connecting-IP': '203.0.113.130',
    },
    body: JSON.stringify({
      subscription: { endpoint: 'http://169.254.169.254/latest/meta-data/', keys: { p256dh: 'AAA', auth: 'BBB' } },
      nextExpiry: null,
    }),
  });
  const response = await onSubscribe({ request, env: { PUSH_KV: { async get() { return null; }, async put() {} } } });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, 'INVALID_SUBSCRIPTION');
});

test('subscribe accepts a configured self-hosted endpoint', async () => {
  const store = new Map();
  const kv = {
    async get(key) { return store.get(key) ?? null; },
    async put(key, value) { store.set(key, value); },
    async list() { return { keys: [], list_complete: true }; },
  };
  const request = new Request(`${ORIGIN}/api/push/subscribe`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: ORIGIN,
      'CF-Connecting-IP': '203.0.113.131',
    },
    body: JSON.stringify({
      subscription: { endpoint: 'https://ntfy.example.com/mytopic', keys: { p256dh: 'AAA', auth: 'BBB' } },
      nextExpiry: null,
    }),
  });
  const response = await onSubscribe({
    request,
    env: { PUSH_KV: kv, PUSH_ENDPOINT_ALLOWLIST: 'ntfy.example.com' },
  });
  assert.equal(response.status, 200);
});

test('IP literal / localhost are allowed only when explicitly listed', () => {
  assert.equal(isAllowedPushEndpoint('https://127.0.0.1:8443/push'), false);
  assert.equal(isAllowedPushEndpoint('https://127.0.0.1:8443/push', ['127.0.0.1']), true);
  assert.equal(isAllowedPushEndpoint('https://localhost/push'), false);
  assert.equal(isAllowedPushEndpoint('https://localhost/push', ['localhost']), true);
  // 既定の allowlist に IP を混ぜても、書かれていない IP は通らない。
  assert.equal(isAllowedPushEndpoint('https://10.0.0.5/push', ['127.0.0.1']), false);
});

test('http is allowed only for an explicitly listed host', () => {
  assert.equal(isAllowedPushEndpoint('http://fcm.googleapis.com/x'), false, '既定サービスでも http は不可');
  assert.equal(isAllowedPushEndpoint('http://127.0.0.1:8080/push'), false);
  assert.equal(isAllowedPushEndpoint('http://127.0.0.1:8080/push', ['127.0.0.1']), true, 'ローカルスタブ用');
});
