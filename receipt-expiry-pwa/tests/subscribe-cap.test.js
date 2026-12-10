import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestPost as onSubscribe } from '../functions/api/push/subscribe.js';
import { onRequestPost as onUnsubscribe } from '../functions/api/push/unsubscribe.js';
import { RateLimiter } from '../ratelimit-worker/index.js';
import { SUBSCRIPTION_RATE } from '../functions/shared/limits.js';

// #80: 購読数の上限（SUBSCRIPTION_RATE.total）を Durable Object で原子的に判定する。
// KV の read-modify-write では同時購読が上限を超えるため、上限判定は DO に寄せる。
// DO が無い環境（OCI / ローカル）は従来の KV 実装にフォールバックする（best-effort）。

const ORIGIN = 'https://receipt-expiry-pwa.pages.dev';
const CAP = SUBSCRIPTION_RATE.total;
const TOTAL_KEY = 'subcount:total';

const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });

function subscribeRequest(endpoint, ip) {
  return new Request(`${ORIGIN}/api/push/subscribe`, {
    method: 'POST',
    headers: {
      Origin: ORIGIN,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': ip,
    },
    body: JSON.stringify({
      subscription: { endpoint, keys: { p256dh: 'p256dh-test', auth: 'auth-test' } },
      nextExpiry: null,
    }),
  });
}

function unsubscribeRequest(endpoint, ip) {
  return new Request(`${ORIGIN}/api/push/unsubscribe`, {
    method: 'POST',
    headers: {
      Origin: ORIGIN,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': ip,
    },
    body: JSON.stringify({ endpoint }),
  });
}

function subscriptionEntry(endpoint) {
  return JSON.stringify({
    subscription: { endpoint, keys: { p256dh: 'p256dh-test', auth: 'auth-test' } },
    nextExpiry: null,
  });
}

/** KV は非同期（実物と同じく await で中断する）。同時実行の割り込みを再現できる。 */
function createKv(store = new Map()) {
  return {
    store,
    async get(key) {
      await tick();
      return store.get(key) ?? null;
    },
    async put(key, value) {
      await tick();
      store.set(key, value);
    },
    async delete(key) {
      await tick();
      store.delete(key);
    },
    async list({ cursor, limit = 1000 } = {}) {
      await tick();
      const names = [...store.keys()];
      const start = Number(cursor || 0);
      const keys = names.slice(start, start + limit).map((name) => ({ name }));
      const next = start + limit;
      return { keys, list_complete: next >= names.length, cursor: String(next) };
    },
  };
}

/**
 * Durable Object のバインディングを模す。
 *
 * 実物の RateLimiter をそのまま使い、`fetch` を直列化して Cloudflare の input gate
 * （storage 操作の await 中は他のリクエストを処理しない）を再現する。
 */
function createCapDo() {
  const store = new Map();
  const state = {
    storage: {
      async get(key) { return store.get(key) ?? null; },
      async put(key, value) { store.set(key, value); },
    },
  };
  const limiter = new RateLimiter(state);
  let chain = Promise.resolve();
  return {
    binding: {
      idFromName(name) { return name; },
      get() {
        return {
          fetch(url, init) {
            const run = chain.then(() => limiter.fetch(new Request(url, init)));
            chain = run.then(() => undefined, () => undefined);
            return run;
          },
        };
      },
    },
    total() {
      return store.get('subscriptionTotal') ?? null;
    },
  };
}

function envOf(kv, cap) {
  return cap
    ? { PUBLIC_ORIGIN: ORIGIN, PUSH_KV: kv, SUBSCRIPTION_CAP_DO: cap.binding }
    : { PUBLIC_ORIGIN: ORIGIN, PUSH_KV: kv };
}

test('同時 20 購読でも上限を超えず、1001 件目以降が拒否される', async () => {
  // 999 件登録済みの状態から 20 件を同時に購読する。枠は 1 つだけ残っている。
  const store = new Map([[TOTAL_KEY, String(CAP - 1)]]);
  const kv = createKv(store);
  const cap = createCapDo();
  const env = envOf(kv, cap);

  const responses = await Promise.all(Array.from({ length: 20 }, (_, index) => onSubscribe({
    request: subscribeRequest(`https://fcm.googleapis.com/race-${index}`, `203.0.113.${100 + index}`),
    env,
  })));

  const statuses = responses.map((response) => response.status);
  assert.equal(statuses.filter((status) => status === 200).length, 1, '空き枠は 1 件だけ');
  assert.equal(statuses.filter((status) => status === 429).length, 19);

  for (const response of responses) {
    if (response.status !== 429) continue;
    // 公開 API のエラー応答は従来どおり RATE_LIMIT_EXCEEDED。
    assert.equal((await response.json()).error.code, 'RATE_LIMIT_EXCEEDED');
  }

  assert.equal(cap.total(), CAP, 'DO 側のカウンタが上限で止まること');
  const registered = [...store.keys()].filter((key) => key.startsWith('https://fcm.googleapis.com/race-'));
  assert.equal(registered.length, 1, '拒否された購読は KV に書かれないこと');
});

test('空き枠が複数あるときは空き枠の数だけ同時購読を受け付ける', async () => {
  const store = new Map([[TOTAL_KEY, String(CAP - 5)]]);
  const kv = createKv(store);
  const cap = createCapDo();
  const env = envOf(kv, cap);

  const responses = await Promise.all(Array.from({ length: 20 }, (_, index) => onSubscribe({
    request: subscribeRequest(`https://fcm.googleapis.com/slot-${index}`, `203.0.114.${10 + index}`),
    env,
  })));

  assert.equal(responses.filter((response) => response.status === 200).length, 5);
  assert.equal(responses.filter((response) => response.status === 429).length, 15);
  assert.equal(cap.total(), CAP);
});

test('DO のストレージが空でも KV の件数を初期値として上限を守る', async () => {
  const store = new Map([[TOTAL_KEY, String(CAP)]]);
  const kv = createKv(store);
  const cap = createCapDo();
  const env = envOf(kv, cap);

  const rejected = await onSubscribe({
    request: subscribeRequest('https://fcm.googleapis.com/over-cap', '203.0.113.150'),
    env,
  });
  assert.equal(rejected.status, 429);
  assert.equal((await rejected.json()).error.code, 'RATE_LIMIT_EXCEEDED');
  assert.equal(cap.total(), CAP, '初期値が DO に永続化されること');
  assert.equal(store.has('https://fcm.googleapis.com/over-cap'), false);
});

test('登録済み endpoint の再登録は枠を消費しない', async () => {
  const endpoint = 'https://fcm.googleapis.com/already-registered';
  const store = new Map([[TOTAL_KEY, String(CAP)], [endpoint, subscriptionEntry(endpoint)]]);
  const kv = createKv(store);
  const cap = createCapDo();
  const env = envOf(kv, cap);

  const response = await onSubscribe({ request: subscribeRequest(endpoint, '203.0.113.160'), env });
  assert.equal(response.status, 200);
  assert.equal(cap.total(), null, '既存 endpoint では DO を呼ばないこと');
  assert.equal(store.get(TOTAL_KEY), String(CAP));
});

test('unsubscribe で枠が戻り、次の購読が受け付けられる', async () => {
  const endpoint = 'https://fcm.googleapis.com/existing';
  const store = new Map([[TOTAL_KEY, String(CAP)], [endpoint, subscriptionEntry(endpoint)]]);
  const kv = createKv(store);
  const cap = createCapDo();
  const env = envOf(kv, cap);

  const rejected = await onSubscribe({
    request: subscribeRequest('https://fcm.googleapis.com/new-1', '203.0.113.170'),
    env,
  });
  assert.equal(rejected.status, 429);
  assert.equal(cap.total(), CAP);

  const removed = await onUnsubscribe({ request: unsubscribeRequest(endpoint, '203.0.113.171'), env });
  assert.equal(removed.status, 200);
  assert.equal(store.has(endpoint), false);
  assert.equal(cap.total(), CAP - 1, 'DO のカウンタが減ること');
  assert.equal(store.get(TOTAL_KEY), String(CAP - 1), 'KV 側にも反映されること');

  const accepted = await onSubscribe({
    request: subscribeRequest('https://fcm.googleapis.com/new-2', '203.0.113.172'),
    env,
  });
  assert.equal(accepted.status, 200);
  assert.equal(cap.total(), CAP);
});

test('未登録 endpoint の unsubscribe は DO の枠を戻さない', async () => {
  const store = new Map([[TOTAL_KEY, '7']]);
  const kv = createKv(store);
  const cap = createCapDo();
  const env = envOf(kv, cap);

  const response = await onUnsubscribe({
    request: unsubscribeRequest('https://fcm.googleapis.com/unknown', '203.0.113.180'),
    env,
  });
  assert.equal(response.status, 200);
  assert.equal(cap.total(), null, '減算のために DO を呼ばないこと');
  assert.equal(store.get(TOTAL_KEY), '7');
  assert.equal(store.has('https://fcm.googleapis.com/unknown'), false);
});

test('KV フォールバック（DO 無し）でも上限超過の購読は拒否される', async () => {
  const full = createKv(new Map([[TOTAL_KEY, String(CAP)]]));
  const rejected = await onSubscribe({
    request: subscribeRequest('https://fcm.googleapis.com/fallback-full', '203.0.113.190'),
    env: envOf(full),
  });
  assert.equal(rejected.status, 429);
  assert.equal((await rejected.json()).error.code, 'RATE_LIMIT_EXCEEDED');
  assert.equal(full.store.has('https://fcm.googleapis.com/fallback-full'), false);

  const almost = createKv(new Map([[TOTAL_KEY, String(CAP - 1)]]));
  const accepted = await onSubscribe({
    request: subscribeRequest('https://fcm.googleapis.com/fallback-ok', '203.0.113.191'),
    env: envOf(almost),
  });
  assert.equal(accepted.status, 200);
  assert.equal(almost.store.get(TOTAL_KEY), String(CAP), 'フォールバックは従来どおり KV で加算する');
});

test('KV フォールバックは total キーが無いとき走査して上限を判定する', async () => {
  const store = new Map();
  for (let index = 0; index < CAP; index += 1) {
    store.set(`https://fcm.googleapis.com/existing-${index}`, subscriptionEntry(`https://fcm.googleapis.com/existing-${index}`));
  }
  const kv = createKv(store);
  const response = await onSubscribe({
    request: subscribeRequest('https://fcm.googleapis.com/after-scan', '203.0.113.195'),
    env: envOf(kv),
  });
  assert.equal(response.status, 429);
  assert.equal(store.get(TOTAL_KEY), String(CAP), '走査結果が永続化されること');
});

test('RateLimiter は reserve / release を直列に処理する', async () => {
  const state = {
    storage: (() => {
      const store = new Map();
      return {
        async get(key) { return store.get(key) ?? null; },
        async put(key, value) { store.set(key, value); },
      };
    })(),
  };
  const limiter = new RateLimiter(state);
  const call = async (payload) => {
    const response = await limiter.fetch(new Request('https://subscription-cap/', {
      method: 'POST',
      body: JSON.stringify(payload),
    }));
    return response.json();
  };

  // Durable Object は input gate により、storage 操作を await している間は他の
  // イベントを処理しない。そのため read-modify-write がそのまま原子的になる
  // （同時実行時の検証は createCapDo 経由の上のテストで行う）。
  assert.deepEqual(await call({ op: 'reserve', seedTotal: CAP - 2 }), { allowed: true, total: CAP - 1 });
  assert.deepEqual(await call({ op: 'reserve' }), { allowed: true, total: CAP });
  assert.deepEqual(await call({ op: 'reserve' }), { allowed: false, total: CAP });

  // 解除すると枠が戻る。
  assert.deepEqual(await call({ op: 'release' }), { total: CAP - 1 });
  assert.deepEqual(await call({ op: 'reserve' }), { allowed: true, total: CAP });

  // カウンタが無い状態の解除は 0 で止まる。
  const empty = new RateLimiter({ storage: { async get() { return null; }, async put() {} } });
  const response = await empty.fetch(new Request('https://subscription-cap/', {
    method: 'POST',
    body: JSON.stringify({ op: 'release' }),
  }));
  assert.deepEqual(await response.json(), { total: 0 });
});

test('RateLimiter は op の無いリクエストを従来どおり解析レート制限として扱う', async () => {
  const state = {
    storage: (() => {
      const store = new Map();
      return {
        async get(key) { return store.get(key) ?? null; },
        async put(key, value) { store.set(key, value); },
      };
    })(),
  };
  const limiter = new RateLimiter(state);
  const response = await limiter.fetch(new Request('https://rate-limiter/', {
    method: 'POST',
    body: JSON.stringify({ byok: false }),
  }));
  assert.deepEqual(await response.json(), { limited: false });
});
