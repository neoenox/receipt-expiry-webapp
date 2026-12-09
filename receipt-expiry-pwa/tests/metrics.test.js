import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestPost as onMetricsPost } from '../functions/api/metrics.js';

const ORIGIN = 'https://receipt-expiry-pwa.pages.dev';

function makeRequest(body, { ip = '203.0.113.10', origin = ORIGIN } = {}) {
  return new Request(`${ORIGIN}/api/metrics`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      'CF-Connecting-IP': ip,
    },
    body: JSON.stringify(body),
  });
}

function createKv(store = new Map()) {
  return {
    store,
    async get(key) { return store.get(key) ?? null; },
    async put(key, value) { store.set(key, value); },
  };
}

test('metrics trips a per-IP rate limit instead of accepting unlimited writes', async () => {
  const kv = createKv();
  let last;
  for (let i = 0; i < 61; i += 1) {
    last = await onMetricsPost({ request: makeRequest({ kind: 'success' }, { ip: '203.0.113.21' }), env: { PUSH_KV: kv } });
  }
  assert.equal(last.status, 429, '61 件目は制限される');
  assert.equal((await last.json()).error.code, 'RATE_LIMIT_EXCEEDED');
  assert.equal(last.headers.get('Retry-After'), '60');
});

test('rate-limit counters use the metrics: prefix so the reminder worker skips them', async () => {
  const kv = createKv();
  await onMetricsPost({ request: makeRequest({ kind: 'success' }, { ip: '203.0.113.22' }), env: { PUSH_KV: kv } });
  const rateKeys = [...kv.store.keys()].filter((key) => key.includes('rl'));
  assert.equal(rateKeys.length >= 1, true, 'レート制限キーが作られる');
  for (const key of rateKeys) {
    assert.match(key, /^metrics:rl:/, '通知 Worker の走査対象外の接頭辞にする');
  }
});

test('metrics falls back to an in-process counter when no KV binding exists', async () => {
  let last;
  for (let i = 0; i < 61; i += 1) {
    last = await onMetricsPost({ request: makeRequest({ kind: 'success' }, { ip: '203.0.113.26' }), env: {} });
  }
  assert.equal(last.status, 429, 'KV が無い環境でもプロセス内カウンタで制限される');
});

test('a failing rate-limit KV does not turn into a 429', async () => {
  const brokenKv = {
    async get() { throw new Error('KV read failed'); },
    async put() { throw new Error('KV write failed'); },
  };
  const response = await onMetricsPost({
    request: makeRequest({ kind: 'success' }, { ip: '203.0.113.23' }),
    env: { PUSH_KV: brokenKv },
  });
  // 計測は可用性優先。レート制限判定はプロセス内へフォールバックし、
  // 書き込み側の失敗だけが 503 になる（制限で落とさない）。
  assert.notEqual(response.status, 429);
  assert.equal(response.status, 503);
});

test('an oversized metrics body is rejected with 413', async () => {
  const response = await onMetricsPost({
    request: makeRequest({ kind: 'success', pad: 'x'.repeat(2048) }, { ip: '203.0.113.24' }),
    env: { PUSH_KV: createKv() },
  });
  assert.equal(response.status, 413);
  assert.equal((await response.json()).error.code, 'PAYLOAD_TOO_LARGE');
});

test('metrics still rejects cross-origin requests', async () => {
  const response = await onMetricsPost({
    request: makeRequest({ kind: 'success' }, { ip: '203.0.113.25', origin: 'https://evil.example' }),
    env: { PUSH_KV: createKv() },
  });
  assert.equal(response.status, 403);
});
