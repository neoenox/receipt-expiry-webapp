import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestPost, testNotificationPayload } from '../functions/api/push/test.js';
import { buildReminderBody } from '../functions/shared/reminder.js';

const ORIGIN = 'https://receipt-expiry-pwa.pages.dev';

// 送信まで到達するテスト用の鍵。VAPID 秘密鍵は 32byte、購読鍵は本物の P-256 公開鍵。
let keys;

async function testKeys() {
  if (keys) return keys;
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const vapidPrivate = crypto.getRandomValues(new Uint8Array(32));
  keys = {
    p256dh: Buffer.from(raw).toString('base64url'),
    auth: Buffer.from(auth).toString('base64url'),
    vapidPublic: Buffer.from(crypto.getRandomValues(new Uint8Array(65))).toString('base64url'),
    vapidPrivate: Buffer.from(vapidPrivate).toString('base64url'),
  };
  return keys;
}

async function subscription(endpoint = 'https://fcm.googleapis.com/test') {
  const { p256dh, auth } = await testKeys();
  return { endpoint, keys: { p256dh, auth } };
}

// 実 IP をテスト間で共有しないよう、呼び出しごとに別のテスト用 IP を割り当てる。
// レート制限のプロセス内フォールバックはモジュール内で共有されるため。
let ipSequence = 0;
function nextIp() {
  ipSequence += 1;
  return `200.0.${Math.floor(ipSequence / 250)}.${(ipSequence % 250) + 1}`;
}

function makeRequest(body, { ip = nextIp(), origin = ORIGIN, contentType = 'application/json' } = {}) {
  return new Request(`${ORIGIN}/api/push/test`, {
    method: 'POST',
    headers: {
      Origin: origin,
      'Content-Type': contentType,
      'CF-Connecting-IP': ip,
    },
    body: JSON.stringify(body),
  });
}

function createKv(store = new Map()) {
  const puts = [];
  return {
    store,
    puts,
    async get(key) { return store.get(key) ?? null; },
    async put(key, value, options) { store.set(key, value); puts.push({ key, value, options }); },
  };
}

async function configuredEnv(overrides = {}) {
  const { vapidPublic, vapidPrivate } = await testKeys();
  return { PUBLIC_ORIGIN: ORIGIN, VAPID_PUBLIC_KEY: vapidPublic, VAPID_PRIVATE_KEY: vapidPrivate, ...overrides };
}

/** fetch を差し替えて、送信先と暗号化ボディだけ確認できるようにする。 */
async function withStubbedFetch(handler, run) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(calls.length, String(url), init);
  };
  try {
    await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

async function errorCode(response) {
  const body = await response.json();
  return body?.error?.code;
}

test('test notification payload reuses the reminder body and carries no food name', () => {
  const payload = JSON.parse(testNotificationPayload(1));
  assert.equal(payload.body, buildReminderBody(1));
  assert.equal(payload.body, '明日が賞味期限の食材があります。アプリを開いて確認してください。');
  assert.equal(payload.test, true);
  assert.equal(payload.url, '/');
  assert.equal(payload.name, undefined);
  assert.doesNotMatch(JSON.stringify(payload), /食材名/);

  // daysUntil が無い場合は本番と同じ汎用文言になる。
  assert.equal(JSON.parse(testNotificationPayload(null)).body, buildReminderBody(null));
});

test('test notification fails clearly when the VAPID keys are not configured', async () => {
  const env = { PUBLIC_ORIGIN: ORIGIN };
  for (let attempt = 0; attempt < 5; attempt += 1) {
    // 鍵が無い間は送信しないので、レート制限で 429 にならない。
    const response = await onRequestPost({
      request: makeRequest({ subscription: await subscription(), daysUntil: 1 }),
      env,
    });
    assert.equal(response.status, 503);
    assert.equal(await errorCode(response), 'VAPID_NOT_CONFIGURED');
  }
});

test('test notification rejects a broken subscription before sending', async () => {
  const response = await onRequestPost({
    request: makeRequest({ subscription: { endpoint: 'not-a-url', keys: { p256dh: 'x', auth: 'y' } } }),
    env: await configuredEnv(),
  });
  assert.equal(response.status, 400);
  assert.equal(await errorCode(response), 'INVALID_SUBSCRIPTION');
});

test('test notification requires a same-origin JSON request', async () => {
  const body = { subscription: await subscription(), daysUntil: 1 };

  const crossOrigin = await onRequestPost({
    request: makeRequest(body, { origin: 'https://evil.example' }),
    env: await configuredEnv(),
  });
  assert.equal(crossOrigin.status, 403);

  const plainText = await onRequestPost({
    request: makeRequest(body, { contentType: 'text/plain' }),
    env: await configuredEnv(),
  });
  assert.equal(plainText.status, 415);
});

test('test notification sends exactly one push to the given subscription', async () => {
  const subscribed = await subscription('https://fcm.googleapis.com/one');
  await withStubbedFetch(async () => new Response(null, { status: 201 }), async (calls) => {
    const response = await onRequestPost({
      request: makeRequest({ subscription: subscribed, daysUntil: 1 }),
      env: await configuredEnv(),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, subscribed.endpoint);
    assert.equal(calls[0].init.method, 'POST');
    assert.match(calls[0].init.headers.Authorization, /^vapid t=/);
    assert.ok(calls[0].init.body.length > 0);
  });
});

test('test notification reports a gone subscription as 410', async () => {
  for (const status of [404, 410]) {
    await withStubbedFetch(async () => new Response(null, { status }), async () => {
      const response = await onRequestPost({
        request: makeRequest({ subscription: await subscription(`https://fcm.googleapis.com/gone-${status}`), daysUntil: 0 }),
        env: await configuredEnv(),
      });
      assert.equal(response.status, 410);
      assert.equal(await errorCode(response), 'SUBSCRIPTION_GONE');
    });
  }
});

test('test notification maps an unusable push service response to 502', async () => {
  await withStubbedFetch(async () => new Response(null, { status: 500 }), async () => {
    const response = await onRequestPost({
      request: makeRequest({ subscription: await subscription('https://fcm.googleapis.com/error'), daysUntil: 0 }),
      env: await configuredEnv(),
    });
    assert.equal(response.status, 502);
    assert.equal(await errorCode(response), 'PUSH_FAILED');
  });
});

test('test notification is rate limited per IP with KV', async () => {
  const kv = createKv();
  const env = await configuredEnv({ PUSH_KV: kv });
  const subscribed = await subscription('https://fcm.googleapis.com/rate-kv');

  await withStubbedFetch(async () => new Response(null, { status: 201 }), async () => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const response = await onRequestPost({
        request: makeRequest({ subscription: subscribed, daysUntil: 2 }, { ip: '198.51.100.50' }),
        env,
      });
      assert.equal(response.status, 200, `attempt ${attempt}`);
    }
    const limited = await onRequestPost({
      request: makeRequest({ subscription: subscribed, daysUntil: 2 }, { ip: '198.51.100.50' }),
      env,
    });
    assert.equal(limited.status, 429);
    assert.equal(await errorCode(limited), 'RATE_LIMIT_EXCEEDED');

    // 上限は IP ごと。別の IP は影響を受けない。
    const other = await onRequestPost({
      request: makeRequest({ subscription: subscribed, daysUntil: 2 }, { ip: '198.51.100.51' }),
      env,
    });
    assert.equal(other.status, 200);
  });

  const ratePut = kv.puts.find(({ key }) => key.startsWith('subrate:test:'));
  assert.ok(ratePut, 'test 通知のレート制限キーが保存されていない');
  // 既存の購読レート制限と同じ接頭辞なので、リマインダ Worker の購読走査から除外される。
  assert.match(ratePut.key, /^subrate:test:198\.51\.100\.50:/);
  assert.equal(ratePut.options?.expirationTtl, 120);
});

test('test notification falls back to an in-process limit when KV is unavailable', async () => {
  const env = await configuredEnv();
  const subscribed = await subscription('https://fcm.googleapis.com/rate-local');

  await withStubbedFetch(async () => new Response(null, { status: 201 }), async (calls) => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const response = await onRequestPost({
        request: makeRequest({ subscription: subscribed, daysUntil: 3 }, { ip: '198.51.100.60' }),
        env,
      });
      assert.equal(response.status, 200, `attempt ${attempt}`);
    }
    const limited = await onRequestPost({
      request: makeRequest({ subscription: subscribed, daysUntil: 3 }, { ip: '198.51.100.60' }),
      env,
    });
    assert.equal(limited.status, 429);
    assert.equal(calls.length, 3);
  });
});

test('test notification keeps working when KV reads throw', async () => {
  const env = await configuredEnv({
    PUSH_KV: {
      async get() { throw new Error('KV unavailable'); },
      async put() { throw new Error('KV unavailable'); },
    },
  });
  await withStubbedFetch(async () => new Response(null, { status: 201 }), async (calls) => {
    const response = await onRequestPost({
      request: makeRequest({ subscription: await subscription('https://fcm.googleapis.com/kv-down'), daysUntil: 3 }),
      env,
    });
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
  });
});
