import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestPost as onAnalyzePost } from '../functions/api/analyze.js';
import { onRequestPost as onValidateKeyPost } from '../functions/api/validate-key.js';
import { analyzeReceipt } from '../public/js/apiClient.js';
import { analyzePayloads } from '../public/js/analysisFlow.js';

const ORIGIN = 'https://receipt-expiry-pwa.pages.dev';
const VALID_IMAGE = 'aGVsbG8=';
const GEMINI_URL_PREFIX = 'https://generativelanguage.googleapis.com/';

function makeRequest(path, body, { ip = '203.0.113.10' } = {}) {
  return new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: ORIGIN,
      'CF-Connecting-IP': ip,
    },
    body: JSON.stringify(body),
  });
}

function aiResponse(items = [{ name: '牛乳', storage: 'fridge', expiryDate: '2026-11-29', quantity: '1本' }]) {
  const text = JSON.stringify({ purchaseDate: '2026-11-22', items });
  return new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text }] } }],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function withMockFetch(t, implementation) {
  const original = globalThis.fetch;
  globalThis.fetch = implementation;
  t.after(() => { globalThis.fetch = original; });
}

/** Date.now を固定し、バケットの時刻依存を再現可能にする。 */
function withNow(t, now) {
  const original = Date.now;
  Date.now = () => now;
  t.after(() => { Date.now = original; });
}

function recordingKv(store = new Map()) {
  const puts = [];
  return {
    store,
    puts,
    async get(key) { return store.get(key) ?? null; },
    async put(key, value, options) {
      puts.push({ key, value, options });
      store.set(key, value);
    },
  };
}

function dayKeys(kv) {
  return kv.puts.filter((entry) => /:d:/.test(entry.key));
}

// #91 -------------------------------------------------------------------------

test('daily rate bucket uses the Asia/Tokyo date, not the UTC date', async (t) => {
  withMockFetch(t, async () => aiResponse());
  // JST 2026-12-10 00:30:20 == UTC 2026-12-09 15:30:20。UTC 日付だと 12-09 になる境界。
  const now = Date.UTC(2026, 11, 9, 15, 30, 20);
  withNow(t, now);
  const kv = recordingKv();

  const response = await onAnalyzePost({
    request: makeRequest('/api/analyze', { imageBase64: VALID_IMAGE, clientDate: '2026-12-10' }, { ip: '203.0.113.101' }),
    env: { GEMINI_API_KEY: 'shared-key', RATE_LIMIT_KV: kv },
  });
  assert.equal(response.status, 200);

  const [day] = dayKeys(kv);
  assert.ok(day, '日次バケットのキーが書き込まれること');
  assert.equal(day.key, 'rl:shared:203.0.113.101:d:2026-12-10');
  assert.ok(!day.key.includes('2026-12-09'), 'UTC 日付のキーを作らないこと');
});

test('daily bucket TTL expires at the next JST midnight', async (t) => {
  withMockFetch(t, async () => aiResponse());
  // JST 00:30:20 → 翌日 00:00 まで 23時間29分40秒 = 84580 秒。
  const now = Date.UTC(2026, 11, 9, 15, 30, 20);
  withNow(t, now);
  const kv = recordingKv();

  await onAnalyzePost({
    request: makeRequest('/api/analyze', { imageBase64: VALID_IMAGE, clientDate: '2026-12-10' }, { ip: '203.0.113.102' }),
    env: { GEMINI_API_KEY: 'shared-key', RATE_LIMIT_KV: kv },
  });

  const [day] = dayKeys(kv);
  assert.equal(day.options.expirationTtl, 84_580);

  // 分キーは分境界で失効させる（00:30:20 の書き込みなら残り40秒）。
  const [minute] = kv.puts.filter((entry) => /:m:/.test(entry.key));
  assert.equal(minute.options.expirationTtl, 40);
});

test('daily bucket rolls over at JST midnight in both directions', async (t) => {
  withMockFetch(t, async () => aiResponse());
  const cases = [
    // JST 2026-12-10 23:59:00 == UTC 2026-12-10 14:59:00
    { now: Date.UTC(2026, 11, 10, 14, 59, 0), expected: '2026-12-10' },
    // JST 2026-12-11 00:01:00 == UTC 2026-12-10 15:01:00
    { now: Date.UTC(2026, 11, 10, 15, 1, 0), expected: '2026-12-11' },
  ];
  for (const [index, { now, expected }] of cases.entries()) {
    withNow(t, now);
    const kv = recordingKv();
    await onAnalyzePost({
      request: makeRequest('/api/analyze', { imageBase64: VALID_IMAGE, clientDate: '2026-12-11' }, { ip: `203.0.113.11${index}` }),
      env: { GEMINI_API_KEY: 'shared-key', RATE_LIMIT_KV: kv },
    });
    const [day] = dayKeys(kv);
    assert.equal(day.key, `rl:shared:203.0.113.11${index}:d:${expected}`);
  }
});

test('BYOK buckets also use the JST date', async (t) => {
  withMockFetch(t, async () => aiResponse());
  withNow(t, Date.UTC(2026, 11, 9, 15, 30, 20));
  const kv = recordingKv();

  await onAnalyzePost({
    request: makeRequest('/api/analyze', { imageBase64: VALID_IMAGE, customApiKey: 'user-key' }, { ip: '203.0.113.103' }),
    env: { GEMINI_API_KEY: 'shared-key', RATE_LIMIT_KV: kv },
  });

  const [day] = dayKeys(kv);
  assert.equal(day.key, 'rl:byok:203.0.113.103:d:2026-12-10');
});

test('KV counter is written before the limit decision and counts rejected requests', async (t) => {
  withMockFetch(t, async () => aiResponse());
  // 既に 5 回記録済み（共有キーの分上限）。次の1回は 6 回目 = 制限対象。
  const now = Date.UTC(2026, 11, 9, 15, 30, 20);
  withNow(t, now);
  const kv = recordingKv(new Map([
    [`rl:shared:203.0.113.104:m:${Math.floor(now / 60_000)}`, '5'],
  ]));

  const response = await onAnalyzePost({
    request: makeRequest('/api/analyze', { imageBase64: VALID_IMAGE }, { ip: '203.0.113.104' }),
    env: { GEMINI_API_KEY: 'shared-key', RATE_LIMIT_KV: kv },
  });

  assert.equal(response.status, 429);
  assert.equal((await response.json()).error.code, 'RATE_LIMIT_EXCEEDED');
  const [minute] = kv.puts.filter((entry) => /:m:/.test(entry.key));
  assert.equal(minute.value, '6', '拒否したリクエストも書き込み済みであること（書き込み→判定の順）');
});

test('KV write failure rejects the request instead of allowing it', async () => {
  // 書き込みが判定より先なので、書けないときは通さず fail closed になる。
  const response = await onAnalyzePost({
    request: makeRequest('/api/analyze', { imageBase64: VALID_IMAGE }, { ip: '203.0.113.105' }),
    env: {
      GEMINI_API_KEY: 'shared-key',
      RATE_LIMIT_KV: { async get() { return '5'; }, async put() { throw new Error('KV write failed'); } },
    },
  });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'RATE_LIMIT_UNAVAILABLE');
});

// #92 -------------------------------------------------------------------------

test('upstream Gemini 429 is returned as 429 with Retry-After, not as 502', async (t) => {
  withMockFetch(t, async () => new Response(
    JSON.stringify({ error: { message: 'Quota exceeded for quota metric' } }),
    { status: 429, headers: { 'Content-Type': 'application/json' } }
  ));

  const response = await onAnalyzePost({
    request: makeRequest('/api/analyze', { imageBase64: VALID_IMAGE }, { ip: '203.0.113.120' }),
    env: { GEMINI_API_KEY: 'shared-key' },
  });

  assert.equal(response.status, 429);
  assert.equal(response.headers.get('Retry-After'), '60');
  const body = await response.json();
  assert.equal(body.error.code, 'AI_QUOTA_EXCEEDED');
  assert.equal(typeof body.error.message, 'string');
  assert.ok(!body.error.message.includes('Quota exceeded'), '上流のエラー本文はそのまま返さない');
});

test('upstream 400 still maps to 502 so key errors stay opaque', async (t) => {
  withMockFetch(t, async () => new Response(
    JSON.stringify({ error: { message: 'API key not valid. Please pass a valid API key.' } }),
    { status: 400, headers: { 'Content-Type': 'application/json' } }
  ));

  const response = await onAnalyzePost({
    request: makeRequest('/api/analyze', { imageBase64: VALID_IMAGE }, { ip: '203.0.113.121' }),
    env: { GEMINI_API_KEY: 'shared-key' },
  });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).error.code, 'AI_REQUEST_REJECTED');
});

test('client waits and re-queues on 429 without consuming a retry attempt', async (t) => {
  // /api/analyze は実物の Pages Function、Gemini だけを 429 に差し替えて
  // 「上流429 → クライアント 429 → 待機・キュー送り」の経路をそのまま通す。
  let geminiCalls = 0;
  withMockFetch(t, async (url, options) => {
    if (String(url).startsWith(GEMINI_URL_PREFIX)) {
      geminiCalls += 1;
      return new Response(JSON.stringify({ error: { message: 'RESOURCE_EXHAUSTED' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return onAnalyzePost({
      request: makeRequest('/api/analyze', JSON.parse(options.body), { ip: '203.0.113.122' }),
      env: { GEMINI_API_KEY: 'shared-key' },
    });
  });

  let analyzeCalls = 0;
  const errors = [];
  const { items, results, errors: errorCount } = await analyzePayloads(
    [{ imageBase64: VALID_IMAGE, mimeType: 'image/jpeg', clientDate: '2026-11-22' }],
    {
      analyzeReceipt: (payload) => {
        analyzeCalls += 1;
        return analyzeReceipt(payload);
      },
      getApiKey: () => '',
      onError: (error) => errors.push(error),
    }
  );

  assert.equal(geminiCalls, 1, '429 で即座に再試行しないこと');
  assert.equal(analyzeCalls, 1, '429 は試行回数を消費しない（待機してキューへ戻す）');
  assert.equal(items.length, 0);
  assert.equal(errorCount, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].status, 429);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].retryAfter, 60, 'Retry-After をキューへ引き継ぐこと');
});

// #93 -------------------------------------------------------------------------

test('validate-key maps upstream 400/403 to INVALID_KEY', async (t) => {
  for (const [index, status] of [400, 403].entries()) {
    withMockFetch(t, async () => new Response(
      JSON.stringify({ error: { message: 'API key not valid' } }),
      { status, headers: { 'Content-Type': 'application/json' } }
    ));
    const response = await onValidateKeyPost({
      request: makeRequest('/api/validate-key', { apiKey: 'bad-key' }, { ip: `203.0.113.13${index}` }),
      env: {},
    });
    assert.equal(response.status, 400, `上流 ${status} は 400 で返す`);
    assert.equal((await response.json()).error.code, 'INVALID_KEY');
  }
});

test('validate-key maps upstream 429 and 5xx to AI_UNAVAILABLE', async (t) => {
  let index = 0;
  for (const status of [429, 500, 502, 503]) {
    index += 1;
    withMockFetch(t, async () => new Response(
      JSON.stringify({ error: { message: 'upstream unavailable' } }),
      { status, headers: { 'Content-Type': 'application/json' } }
    ));
    const response = await onValidateKeyPost({
      request: makeRequest('/api/validate-key', { apiKey: 'some-key' }, { ip: `203.0.113.14${index}` }),
      env: {},
    });
    assert.equal(response.status, 503, `上流 ${status} は 503 で返す`);
    const body = await response.json();
    assert.equal(body.error.code, 'AI_UNAVAILABLE', `上流 ${status} を INVALID_KEY にしない`);
  }
});

test('validate-key keeps AI_UNAVAILABLE when the upstream call fails', async (t) => {
  withMockFetch(t, async () => { throw new Error('network down'); });
  const response = await onValidateKeyPost({
    request: makeRequest('/api/validate-key', { apiKey: 'some-key' }, { ip: '203.0.113.150' }),
    env: {},
  });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'AI_UNAVAILABLE');
});

test('validate-key still accepts a valid key', async (t) => {
  withMockFetch(t, async () => new Response('{"candidates":[]}', { status: 200 }));
  const response = await onValidateKeyPost({
    request: makeRequest('/api/validate-key', { apiKey: 'good-key' }, { ip: '203.0.113.151' }),
    env: {},
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
});
