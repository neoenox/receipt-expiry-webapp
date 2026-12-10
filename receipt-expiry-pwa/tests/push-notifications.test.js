import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestPost } from '../functions/api/push/subscribe.js';
import { onRequestPost as onUnsubscribe } from '../functions/api/push/unsubscribe.js';
import { buildReminderBody, daysBetween, sendReminders } from '../functions/shared/reminder.js';
import { jstDate, shouldSendAtHour } from '../functions/shared/schedule.js';
import { SUBSCRIPTION_RATE } from '../functions/shared/limits.js';

const ORIGIN = 'https://receipt-expiry-pwa.pages.dev';

function addDays(date, amount) {
  const [year, month, day] = date.split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + amount));
  return next.toISOString().slice(0, 10);
}

function createKv(store = new Map()) {
  const puts = [];
  return {
    store,
    puts,
    async get(key) { return store.get(key) ?? null; },
    async put(key, value, options) { store.set(key, value); puts.push({ key, value, options }); },
    async delete(key) { store.delete(key); },
    async list() {
      const names = [...store.keys()].filter((key) => !key.startsWith('subrate:')
        && key !== 'subcount:total' && !key.startsWith('metrics:'));
      return { keys: names.map((name) => ({ name })), list_complete: true };
    },
  };
}

function makeSubscribeRequest(body, ip = '203.0.113.40') {
  return new Request(`${ORIGIN}/api/push/subscribe`, {
    method: 'POST',
    headers: {
      Origin: ORIGIN,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': ip,
    },
    body: JSON.stringify(body),
  });
}

function makeUnsubscribeRequest(endpoint, ip = '203.0.113.40') {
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

function subscription(endpoint = 'https://fcm.googleapis.com/sub') {
  return {
    endpoint,
    keys: { p256dh: 'p256dh-test', auth: 'auth-test' },
  };
}

test('resubscribe preserves a legacy notified expiry and selects the next date', async () => {
  const today = jstDate(new Date());
  const tomorrow = addDays(today, 1);
  const store = new Map();
  const endpoint = subscription().endpoint;
  const notifiedAt = Date.now() - 60_000;
  store.set('subcount:total', '1');
  store.set(endpoint, JSON.stringify({
    subscription: subscription(),
    nextExpiry: null,
    expiryDates: [today, tomorrow],
    notifyHour: 6,
    notifiedAt,
  }));
  const kv = createKv(store);

  const response = await onRequestPost({
    request: makeSubscribeRequest({
      subscription: subscription(),
      nextExpiry: today,
      expiryDates: [today, tomorrow],
      daysUntil: 0,
      notifyHour: 6,
    }),
    env: { PUBLIC_ORIGIN: ORIGIN, PUSH_KV: kv },
  });

  assert.equal(response.status, 200);
  const updated = JSON.parse(store.get(endpoint));
  assert.equal(updated.nextExpiry, tomorrow);
  assert.deepEqual(updated.notifiedExpiryDates, [today]);
  assert.equal(updated.notifiedAt, notifiedAt);
  assert.equal(updated.daysUntil, 1);
  const ratePut = kv.puts.find(({ key }) => key.startsWith('subrate:'));
  assert.ok(ratePut);
  assert.equal(ratePut.options?.expirationTtl, SUBSCRIPTION_RATE.windowSeconds);
});

test('unknown unsubscribe endpoint does not decrement the global count', async () => {
  const store = new Map([['subcount:total', '7']]);
  const kv = createKv(store);
  const response = await onUnsubscribe({
    request: makeUnsubscribeRequest('https://fcm.googleapis.com/not-registered'),
    env: { PUBLIC_ORIGIN: ORIGIN, PUSH_KV: kv },
  });
  assert.equal(response.status, 200);
  assert.equal(store.get('subcount:total'), '7');
  assert.equal(store.has('https://fcm.googleapis.com/not-registered'), false);
});

test('unsubscribe cannot delete reserved KV keys', async () => {
  const store = new Map([['subcount:total', '7']]);
  const kv = createKv(store);
  const response = await onUnsubscribe({
    request: makeUnsubscribeRequest('subcount:total'),
    env: { PUBLIC_ORIGIN: ORIGIN, PUSH_KV: kv },
  });
  assert.equal(response.status, 400);
  assert.equal(store.get('subcount:total'), '7');
});

test('existing subscription is removed and its count decremented only once', async () => {
  const endpoint = subscription().endpoint;
  const store = new Map([
    ['subcount:total', '1'],
    [endpoint, JSON.stringify({ subscription: subscription(endpoint) })],
  ]);
  const kv = createKv(store);
  const request = makeUnsubscribeRequest(endpoint);
  const first = await onUnsubscribe({
    request,
    env: { PUBLIC_ORIGIN: ORIGIN, PUSH_KV: kv },
  });
  assert.equal(first.status, 200);
  assert.equal(store.has(endpoint), false);
  assert.equal(store.get('subcount:total'), '0');

  const second = await onUnsubscribe({
    request: makeUnsubscribeRequest(endpoint),
    env: { PUBLIC_ORIGIN: ORIGIN, PUSH_KV: kv },
  });
  assert.equal(second.status, 200);
  assert.equal(store.get('subcount:total'), '0');
});

test('unsubscribe shares the per-IP hourly subscription rate limit', async () => {
  const kv = createKv(new Map([['subcount:total', '0']]));
  for (let i = 0; i < 10; i += 1) {
    const response = await onUnsubscribe({
      request: makeUnsubscribeRequest(`https://fcm.googleapis.com/missing-${i}`),
      env: { PUBLIC_ORIGIN: ORIGIN, PUSH_KV: kv },
    });
    assert.equal(response.status, 200);
  }
  const limited = await onUnsubscribe({
    request: makeUnsubscribeRequest('https://fcm.googleapis.com/missing-last'),
    env: { PUBLIC_ORIGIN: ORIGIN, PUSH_KV: kv },
  });
  assert.equal(limited.status, 429);
  const ratePut = kv.puts.find(({ key }) => key.startsWith('subrate:'));
  assert.ok(ratePut);
  assert.equal(ratePut.options?.expirationTtl, 3600);
});

test('unsubscribe returns 503 when KV access fails', async () => {
  const kv = {
    async get() { throw new Error('KV unavailable'); },
    async put() {},
    async delete() {},
  };
  const response = await onUnsubscribe({
    request: makeUnsubscribeRequest('https://fcm.googleapis.com/sub'),
    env: { PUBLIC_ORIGIN: ORIGIN, PUSH_KV: kv },
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: { code: 'STORE_UNAVAILABLE' } });
});

test('notification worker processes KV cursor pages', async () => {
  const now = new Date('2026-11-23T21:00:00Z'); // JST 06:00, 2026-11-24
  const today = jstDate(now);
  const next = addDays(today, 6);
  const store = new Map();
  for (const name of ['sub1', 'sub2']) {
    store.set(name, JSON.stringify({
      subscription: subscription(`https://fcm.googleapis.com/${name}`),
      nextExpiry: today,
      expiryDates: [today, next],
      notifyHour: 6,
      daysUntil: 0,
    }));
  }
  let pageCalls = 0;
  const kv = {
    async get(key) { return store.get(key) ?? null; },
    async put(key, value) { store.set(key, value); },
    async delete(key) { store.delete(key); },
    async list({ cursor }) {
      pageCalls += 1;
      if (!cursor) return { keys: [{ name: 'sub1' }], list_complete: false, cursor: 'page2' };
      return { keys: [{ name: 'sub2' }], list_complete: true };
    },
  };
  const sent = [];

  const count = await sendReminders({
    kv,
    sendNotification: async (sub, payload) => sent.push({ sub, payload: JSON.parse(payload) }),
    vapid: { publicKey: 'public', privateKey: 'private' },
    now,
    listLimit: 1,
  });

  assert.equal(count, 2);
  assert.equal(pageCalls, 2);
  assert.equal(sent.length, 2);
  for (const name of ['sub1', 'sub2']) {
    const updated = JSON.parse(store.get(name));
    assert.equal(updated.nextExpiry, next);
    assert.deepEqual(updated.notifiedExpiryDates, [today]);
    assert.ok(updated.notifiedAt);
  }
});

test('worker advances an expiry already recorded as notified without sending again', async () => {
  const now = new Date('2026-11-23T21:00:00Z'); // JST 06:00, 2026-11-24
  const today = jstDate(now);
  const next = addDays(today, 6);
  const store = new Map([['sub1', JSON.stringify({
    subscription: subscription(),
    nextExpiry: today,
    expiryDates: [today, next],
    notifiedExpiryDates: [today],
    notifyHour: 6,
    daysUntil: 0,
  })]]);
  const kv = createKv(store);
  let sent = 0;

  const count = await sendReminders({
    kv,
    sendNotification: async () => { sent += 1; },
    vapid: { publicKey: 'public', privateKey: 'private' },
    now,
  });

  assert.equal(count, 0);
  assert.equal(sent, 0);
  const updated = JSON.parse(store.get('sub1'));
  assert.equal(updated.nextExpiry, next);
  assert.deepEqual(updated.notifiedExpiryDates, [today]);
});

test('worker suppresses a scheduled-hour retry when already notified today', async () => {
  const now = new Date('2026-11-23T21:00:00Z'); // JST 06:00, 2026-11-24
  const today = jstDate(now);
  const store = new Map([['sub1', JSON.stringify({
    subscription: subscription(),
    nextExpiry: today,
    expiryDates: [today],
    notifyHour: 6,
    notifiedAt: now.getTime(),
  })]]);
  let sent = 0;

  const count = await sendReminders({
    kv: createKv(store),
    sendNotification: async () => { sent += 1; },
    vapid: { publicKey: 'public', privateKey: 'private' },
    now,
  });

  assert.equal(count, 0);
  assert.equal(sent, 0);
});

test('scheduled-hour retry is suppressed for an expiry already notified today', () => {
  const now = new Date('2026-11-23T21:00:00Z'); // JST 06:00, 2026-11-24
  const today = jstDate(now);
  assert.equal(shouldSendAtHour({ notifyHour: 6 }, now, today), false);
  assert.equal(shouldSendAtHour({ notifyHour: 6 }, now, null), true);
});

test('文面は保存済み daysUntil ではなく送信時点の残日数から作る', async () => {
  const now = new Date('2026-11-23T21:00:00Z'); // JST 06:00, 2026-11-24
  const today = jstDate(now);
  // 10 日後に期限が来る状態で登録し、その間再計算されなかった購読を再現する。
  const store = new Map([['sub1', JSON.stringify({
    subscription: subscription(),
    nextExpiry: today,
    expiryDates: [today],
    notifyHour: 6,
    daysUntil: 10,
  })]]);
  const sent = [];

  const count = await sendReminders({
    kv: createKv(store),
    sendNotification: async (sub, payload) => sent.push(JSON.parse(payload)),
    vapid: { publicKey: 'public', privateKey: 'private' },
    now,
  });

  assert.equal(count, 1);
  assert.equal(sent.length, 1);
  assert.equal(
    sent[0].body,
    '本日が賞味期限の食材があります。アプリを開いて確認してください。',
  );
  assert.ok(!sent[0].body.includes('あと10日'), '保存済み daysUntil を文面の根拠にしないこと');
});

test('残日数は今日と期限から引き直す（前日は明日・当日は本日）', () => {
  const today = '2026-11-24';
  assert.equal(
    buildReminderBody(daysBetween(today, addDays(today, 1))),
    '明日が賞味期限の食材があります。アプリを開いて確認してください。',
  );
  assert.equal(
    buildReminderBody(daysBetween(today, today)),
    '本日が賞味期限の食材があります。アプリを開いて確認してください。',
  );
  assert.equal(
    buildReminderBody(daysBetween(today, addDays(today, 10))),
    '最も近い賞味期限まであと10日です。アプリを開いて確認してください。',
  );
});

test('送信後は次回の期限に対する daysUntil を保存する', async () => {
  const now = new Date('2026-11-23T21:00:00Z'); // JST 06:00, 2026-11-24
  const today = jstDate(now);
  const next = addDays(today, 1);
  const store = new Map([['sub1', JSON.stringify({
    subscription: subscription(),
    nextExpiry: today,
    expiryDates: [today, next],
    notifyHour: 6,
    daysUntil: 10,
  })]]);
  const sent = [];

  const count = await sendReminders({
    kv: createKv(store),
    sendNotification: async (sub, payload) => sent.push(JSON.parse(payload)),
    vapid: { publicKey: 'public', privateKey: 'private' },
    now,
  });

  assert.equal(count, 1);
  assert.equal(
    sent[0].body,
    '本日が賞味期限の食材があります。アプリを開いて確認してください。',
  );
  const updated = JSON.parse(store.get('sub1'));
  assert.equal(updated.nextExpiry, next);
  assert.equal(updated.daysUntil, 1, '次回の期限に対する残日数を保存すること');
  assert.deepEqual(updated.notifiedExpiryDates, [today]);
});

test('reminders only read subscription keys and skip bookkeeping entries', async () => {
  const now = new Date('2026-11-23T21:00:00Z'); // JST 06:00, 2026-11-24
  const today = jstDate(now);
  const endpoint = 'https://fcm.googleapis.com/sub';
  const store = new Map([
    [endpoint, JSON.stringify({
      subscription: subscription(endpoint),
      nextExpiry: today,
      expiryDates: [today],
      notifyHour: 6,
      daysUntil: 0,
    })],
    ['metrics:success:2026-11-24', '42'],
    ['subrate:203.0.113.4:123', '3'],
    ['subcount:total', '1'],
  ]);
  const readKeys = [];
  const kv = {
    async list() {
      return { keys: [...store.keys()].map((name) => ({ name })), list_complete: true };
    },
    async get(key) {
      readKeys.push(key);
      return store.get(key) ?? null;
    },
    async put(key, value) { store.set(key, value); },
    async delete(key) { store.delete(key); },
  };
  let sent = 0;

  const count = await sendReminders({
    kv,
    sendNotification: async () => { sent += 1; },
    vapid: { publicKey: 'public', privateKey: 'private' },
    now,
  });

  assert.equal(count, 1);
  assert.equal(sent, 1);
  assert.deepEqual(readKeys, [endpoint], '購読以外のキーは読まないこと');
});
