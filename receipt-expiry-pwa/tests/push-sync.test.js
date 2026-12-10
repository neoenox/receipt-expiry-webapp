import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSettings, pushPayloadFingerprint, isPushPayloadUnchanged } from '../public/js/settings.js';
import { isValidDate } from '../public/js/dates.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SUBSCRIBE_URL = '/api/push/subscribe';

function memoryStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
}

function subscription(endpoint = 'https://fcm.googleapis.com/sub') {
  return {
    endpoint,
    toJSON: () => ({ endpoint, keys: { p256dh: 'p256dh-test', auth: 'auth-test' } }),
  };
}

/** Node の新しいグローバル（navigator / localStorage）は getter のみなので descriptor ごと差し替える。 */
function setGlobal(key, value) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true, enumerable: true });
  return descriptor;
}

/**
 * ブラウザ API を最小限だけ差し替え、syncPushReminder が実際に fetch する回数を数える。
 */
function createHarness({ items = [], endpoint, status = 201 } = {}) {
  const posts = [];
  const statuses = Array.isArray(status) ? [...status] : null;
  let current = subscription(endpoint);
  let barrier = null;
  const previous = new Map();
  const install = (key, value) => previous.set(key, setGlobal(key, value));

  install('window', { PushManager: function PushManager() {} });
  install('localStorage', memoryStorage({ 'receipt-expiry-notify': '1', 'receipt-expiry-notify-hour': '7' }));
  install('navigator', {
    serviceWorker: {
      ready: Promise.resolve({ pushManager: { getSubscription: async () => current } }),
    },
  });
  install('fetch', async (url, options = {}) => {
    // holdNext() で送信を途中まで進め、重なった呼び出しを作れるようにする。
    if (barrier) {
      const wait = barrier;
      barrier = null;
      await wait;
    }
    posts.push({ url, body: JSON.parse(options.body || '{}'), options });
    const nextStatus = statuses ? (statuses.length > 1 ? statuses.shift() : statuses[0]) : status;
    return { status: nextStatus };
  });

  const state = { items, syncingPush: false };
  const ui = { notifyStatus: { textContent: '' } };
  const settings = createSettings({
    ui,
    state,
    byId: () => ({ addEventListener() {} }),
    showToast() {},
    openModal() {},
    todayISO: () => '2025-01-01',
    isValidDate,
    refreshItems: async () => {},
    refreshHistorySummary: async () => {},
    refreshQueueStatus: async () => {},
  });

  function restore() {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }

  function setEndpoint(url) {
    current = subscription(url);
  }

  /** 次の fetch を保留し、解放用の関数を返す。 */
  function holdNext() {
    let release;
    barrier = new Promise((resolve) => { release = resolve; });
    return release;
  }

  return { settings, state, ui, posts, restore, setEndpoint, holdNext };
}

/* ---------- 純粋関数 ---------- */

const samplePayload = {
  subscription: { endpoint: 'https://fcm.googleapis.com/sub', keys: { p256dh: 'p', auth: 'a' } },
  nextExpiry: '2025-01-05',
  expiryDates: ['2025-01-10', '2025-01-05'],
  daysUntil: 4,
  notifyHour: 7,
};

test('pushPayloadFingerprint: キー順が違っても同じ指紋になる', () => {
  const reordered = {
    notifyHour: 7,
    daysUntil: 4,
    expiryDates: ['2025-01-10', '2025-01-05'],
    nextExpiry: '2025-01-05',
    subscription: { keys: { auth: 'a', p256dh: 'p' }, endpoint: 'https://fcm.googleapis.com/sub' },
  };
  assert.equal(pushPayloadFingerprint(reordered), pushPayloadFingerprint(samplePayload));
});

test('pushPayloadFingerprint: 期限日の順序・重複は同一視する', () => {
  const shuffled = { ...samplePayload, expiryDates: ['2025-01-05', '2025-01-10', '2025-01-05'] };
  assert.equal(pushPayloadFingerprint(shuffled), pushPayloadFingerprint(samplePayload));
});

test('pushPayloadFingerprint: endpoint / notifyHour / 期限日が変われば別の指紋', () => {
  const base = pushPayloadFingerprint(samplePayload);
  assert.notEqual(pushPayloadFingerprint({
    ...samplePayload,
    subscription: { endpoint: 'https://fcm.googleapis.com/other', keys: { p256dh: 'p', auth: 'a' } },
  }), base);
  assert.notEqual(pushPayloadFingerprint({ ...samplePayload, notifyHour: 8 }), base);
  assert.notEqual(pushPayloadFingerprint({ ...samplePayload, expiryDates: ['2025-01-11', '2025-01-05'] }), base);
  assert.notEqual(pushPayloadFingerprint({ ...samplePayload, expiryDates: [] }), base);
});

test('pushPayloadFingerprint: 欠損値でも例外を投げない', () => {
  assert.equal(typeof pushPayloadFingerprint(undefined), 'string');
  assert.equal(typeof pushPayloadFingerprint({}), 'string');
  assert.equal(typeof pushPayloadFingerprint({ expiryDates: null }), 'string');
});

test('isPushPayloadUnchanged: 未送信(null) は必ず false', () => {
  assert.equal(isPushPayloadUnchanged(null, samplePayload), false);
  assert.equal(isPushPayloadUnchanged('', samplePayload), false);
  assert.equal(isPushPayloadUnchanged(undefined, samplePayload), false);
  assert.equal(isPushPayloadUnchanged(pushPayloadFingerprint(samplePayload), samplePayload), true);
});

/* ---------- syncPushReminder ---------- */

test('syncPushReminder: 内容が同じなら 2 回目は POST しない', async () => {
  const harness = createHarness({
    items: [
      { id: 'a', expiryDate: '2025-01-10' },
      { id: 'b', expiryDate: '2025-01-05' },
    ],
  });
  try {
    await harness.settings.syncPushReminder();
    await harness.settings.syncPushReminder();
    await harness.settings.syncPushReminder();
    assert.equal(harness.posts.length, 1);
    assert.equal(harness.posts[0].url, SUBSCRIBE_URL);
    assert.deepEqual(harness.posts[0].body.expiryDates, ['2025-01-05', '2025-01-10']);
    assert.equal(harness.posts[0].body.notifyHour, 7);
  } finally {
    harness.restore();
  }
});

test('syncPushReminder: 通知時刻が変われば再送する', async () => {
  const harness = createHarness({ items: [{ id: 'a', expiryDate: '2025-01-10' }] });
  try {
    await harness.settings.syncPushReminder();
    globalThis.localStorage.setItem('receipt-expiry-notify-hour', '9');
    await harness.settings.syncPushReminder();
    assert.equal(harness.posts.length, 2);
    assert.equal(harness.posts[1].body.notifyHour, 9);
  } finally {
    harness.restore();
  }
});

test('syncPushReminder: 期限日が変われば再送する', async () => {
  const harness = createHarness({ items: [{ id: 'a', expiryDate: '2025-01-10' }] });
  try {
    await harness.settings.syncPushReminder();
    harness.state.items = [{ id: 'a', expiryDate: '2025-01-10' }, { id: 'b', expiryDate: '2025-01-12' }];
    await harness.settings.syncPushReminder();
    assert.equal(harness.posts.length, 2);
    assert.deepEqual(harness.posts[1].body.expiryDates, ['2025-01-10', '2025-01-12']);
  } finally {
    harness.restore();
  }
});

test('syncPushReminder: endpoint が変われば再送する', async () => {
  const harness = createHarness({ items: [{ id: 'a', expiryDate: '2025-01-10' }], endpoint: 'https://fcm.googleapis.com/one' });
  try {
    await harness.settings.syncPushReminder();
    harness.setEndpoint('https://fcm.googleapis.com/two');
    await harness.settings.syncPushReminder();
    assert.equal(harness.posts.length, 2);
    assert.equal(harness.posts[1].body.subscription.endpoint, 'https://fcm.googleapis.com/two');
  } finally {
    harness.restore();
  }
});

test('syncPushReminder: 内容が変わらない在庫更新では POST が増えない（数量変更など）', async () => {
  const harness = createHarness({ items: [{ id: 'a', expiryDate: '2025-01-10', quantity: '1個' }] });
  try {
    await harness.settings.syncPushReminder();
    harness.state.items = [{ id: 'a', expiryDate: '2025-01-10', quantity: '3個' }];
    await harness.settings.syncPushReminder();
    assert.equal(harness.posts.length, 1);
  } finally {
    harness.restore();
  }
});

test('syncPushReminder: force 指定なら同じ内容でも送る', async () => {
  const harness = createHarness({ items: [{ id: 'a', expiryDate: '2025-01-10' }] });
  try {
    await harness.settings.syncPushReminder();
    await harness.settings.syncPushReminder({ force: true });
    assert.equal(harness.posts.length, 2);
  } finally {
    harness.restore();
  }
});

test('syncPushReminder: 410 の後は同じ内容でも再送する', async () => {
  const harness = createHarness({ items: [{ id: 'a', expiryDate: '2025-01-10' }], status: [410, 201] });
  try {
    await harness.settings.syncPushReminder();
    await harness.settings.syncPushReminder();
    assert.equal(harness.posts.length, 2);
  } finally {
    harness.restore();
  }
});

test('syncPushReminder: 5xx は内容を記憶せず次回に再送する', async () => {
  const harness = createHarness({ items: [{ id: 'a', expiryDate: '2025-01-10' }], status: [500, 201] });
  try {
    await harness.settings.syncPushReminder();
    await harness.settings.syncPushReminder();
    assert.equal(harness.posts.length, 2);
  } finally {
    harness.restore();
  }
});

test('syncPushReminder: 通知が無効なら POST しない', async () => {
  const harness = createHarness({ items: [{ id: 'a', expiryDate: '2025-01-10' }] });
  try {
    globalThis.localStorage.setItem('receipt-expiry-notify', '0');
    await harness.settings.syncPushReminder();
    assert.equal(harness.posts.length, 0);
  } finally {
    harness.restore();
  }
});

test('syncPushReminder: expiryDates は最大 20 件に切り詰める', async () => {
  const items = Array.from({ length: 30 }, (_unused, index) => ({
    id: `job-${index}`,
    expiryDate: `2025-02-${String(index + 1).padStart(2, '0')}`,
  }));
  const harness = createHarness({ items });
  try {
    await harness.settings.syncPushReminder();
    assert.equal(harness.posts[0].body.expiryDates.length, 20);
    assert.equal(harness.posts[0].body.expiryDates[0], '2025-02-01');
  } finally {
    harness.restore();
  }
});

test('syncPushReminder: 同期中に届いた変更は終了後にもう一度だけ同期する', async () => {
  const harness = createHarness({ items: [{ id: 'a', expiryDate: '2025-01-10' }] });
  const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });
  try {
    await harness.settings.syncPushReminder();
    assert.equal(harness.posts.length, 1);

    const release = harness.holdNext();
    harness.state.items = [{ id: 'a', expiryDate: '2025-01-11' }];
    const running = harness.settings.syncPushReminder();
    await tick();
    assert.equal(harness.state.syncingPush, true);

    // 送信中に届いた変更は進行中の同期に含まれないので、終了後にもう一度同期する。
    harness.state.items = [{ id: 'a', expiryDate: '2025-01-12' }];
    await harness.settings.syncPushReminder();
    assert.equal(harness.posts.length, 1);

    release();
    await running;
    await tick();

    assert.equal(harness.posts.length, 3);
    assert.deepEqual(harness.posts[1].body.expiryDates, ['2025-01-11']);
    assert.deepEqual(harness.posts[2].body.expiryDates, ['2025-01-12']);
  } finally {
    harness.restore();
  }
});

/* ---------- 配線の確認（DOM を組み立てずにソースで担保する） ---------- */

test('通知の有効化・無効化・時刻変更はキャッシュを無効化して即時同期する', () => {
  const source = fs.readFileSync(path.join(ROOT, 'public/js/settings.js'), 'utf8');
  const enabled = source.slice(source.indexOf('async function enableNotifications'));
  const enableCall = enabled.slice(0, enabled.indexOf('async function disableNotifications'));
  assert.match(enableCall, /await syncPushReminder\(\{ force: true \}\)/);

  const disabled = enabled.slice(enabled.indexOf('async function disableNotifications'));
  const disableCall = disabled.slice(0, disabled.indexOf('async function syncPushReminder'));
  assert.match(disableCall, /lastPushFingerprint = null;/);

  assert.match(source, /void syncPushReminder\(\{ force: true \}\);/);
});

test('refreshItems は通知同期を待たない', () => {
  const source = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  const refresh = source.slice(source.indexOf('async function refreshItems()'));
  const body = refresh.slice(0, refresh.indexOf('\n}'));
  assert.match(body, /void settings\.syncPushReminder\(\);/);
  assert.doesNotMatch(body, /await settings\.syncPushReminder/);
});
