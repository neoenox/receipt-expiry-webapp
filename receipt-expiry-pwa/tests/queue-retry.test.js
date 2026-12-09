import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_QUEUE_ATTEMPTS,
  MAX_RETRY_DELAY_MS,
  QUEUE_DISPOSITION,
  nextAttempt,
  shouldDiscard,
  failureDisposition,
  nextRetryDelayMs,
} from '../public/js/queue.js';

function job(overrides = {}) {
  return { id: 'job-1', attempts: 0, nextAttemptAt: 0, ...overrides };
}

function rateLimited(retryAfter) {
  const error = new Error('rate limited');
  error.retryAfter = retryAfter;
  return error;
}

/* ---------- failureDisposition ---------- */

test('failureDisposition: 429 は試行回数を消費せず retry-later', () => {
  assert.equal(failureDisposition(job({ attempts: MAX_QUEUE_ATTEMPTS - 1 }), rateLimited(30)), QUEUE_DISPOSITION.RETRY_LATER);
  // 上限に達していても、レート制限は破棄の理由にならない。
  assert.equal(failureDisposition(job({ attempts: MAX_QUEUE_ATTEMPTS }), rateLimited(1)), QUEUE_DISPOSITION.RETRY_LATER);
});

test('failureDisposition: retryAfter が 0 / 不正ならレート制限として扱わない', () => {
  assert.equal(failureDisposition(job(), rateLimited(0)), QUEUE_DISPOSITION.FAILED);
  assert.equal(failureDisposition(job(), { retryAfter: Number.NaN }), QUEUE_DISPOSITION.FAILED);
  assert.equal(failureDisposition(job(), {}), QUEUE_DISPOSITION.FAILED);
  assert.equal(failureDisposition(job(), null), QUEUE_DISPOSITION.FAILED);
});

test('failureDisposition: 上限到達で discarded、未到達なら failed', () => {
  assert.equal(failureDisposition(job({ attempts: 0 }), new Error('boom')), QUEUE_DISPOSITION.FAILED);
  assert.equal(failureDisposition(job({ attempts: 1 }), new Error('boom')), QUEUE_DISPOSITION.FAILED);
  // nextAttempt で 1 消費した結果が上限に達するケース。
  assert.equal(failureDisposition(job({ attempts: MAX_QUEUE_ATTEMPTS - 1 }), new Error('boom')), QUEUE_DISPOSITION.DISCARDED);
  assert.equal(failureDisposition(job({ attempts: MAX_QUEUE_ATTEMPTS }), new Error('boom')), QUEUE_DISPOSITION.DISCARDED);
});

test('failureDisposition: discarded は shouldDiscard(nextAttempt(job)) と一致する', () => {
  for (let attempts = 0; attempts <= MAX_QUEUE_ATTEMPTS + 1; attempts += 1) {
    const target = job({ attempts });
    const expected = shouldDiscard(nextAttempt(target));
    assert.equal(
      failureDisposition(target, new Error('boom')) === QUEUE_DISPOSITION.DISCARDED,
      expected,
      `attempts=${attempts}`,
    );
  }
});

test('failureDisposition: 純粋関数（ジョブを書き換えない）', () => {
  const target = job({ attempts: 1, nextAttemptAt: 1234 });
  failureDisposition(target, rateLimited(10));
  failureDisposition(target, new Error('boom'));
  assert.deepEqual(target, { id: 'job-1', attempts: 1, nextAttemptAt: 1234 });
});

/* ---------- nextRetryDelayMs ---------- */

test('nextRetryDelayMs: 待機中ジョブが無ければ null', () => {
  assert.equal(nextRetryDelayMs([]), null);
  assert.equal(nextRetryDelayMs(null), null);
  assert.equal(nextRetryDelayMs(undefined), null);
  assert.equal(nextRetryDelayMs([job({ nextAttemptAt: 0 })]), null);
  assert.equal(nextRetryDelayMs([job({ nextAttemptAt: undefined })]), null);
  assert.equal(nextRetryDelayMs([job({ nextAttemptAt: Number.NaN })]), null);
});

test('nextRetryDelayMs: 期限を過ぎたジョブは対象外', () => {
  const now = 1_000_000;
  assert.equal(nextRetryDelayMs([job({ nextAttemptAt: now })], now), null);
  assert.equal(nextRetryDelayMs([job({ nextAttemptAt: now - 1 })], now), null);
});

test('nextRetryDelayMs: 最も近い再試行時刻までの残り時間を返す', () => {
  const now = 1_000_000;
  const jobs = [
    job({ id: 'a', nextAttemptAt: now + 60_000 }),
    job({ id: 'b', nextAttemptAt: now + 5_000 }),
    job({ id: 'c', nextAttemptAt: 0 }),
    job({ id: 'd', nextAttemptAt: now + 900_000 }),
  ];
  assert.equal(nextRetryDelayMs(jobs, now), 5_000);
});

test('nextRetryDelayMs: 上限でクランプする', () => {
  const now = 0;
  const jobs = [job({ nextAttemptAt: MAX_RETRY_DELAY_MS * 10 })];
  assert.equal(nextRetryDelayMs(jobs, now), MAX_RETRY_DELAY_MS);
});

test('nextRetryDelayMs: now を省略すると Date.now() を使う', () => {
  const delay = nextRetryDelayMs([job({ nextAttemptAt: Date.now() + 30_000 })]);
  assert.ok(delay > 0 && delay <= 30_000, String(delay));
});

/* ---------- 配線の確認（IndexedDB を組み立てずにソースで担保する） ---------- */

test('processQueue はレート制限のときだけ打ち切り、待機ジョブの再開を 1 本のタイマーに任せる', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const source = fs.readFileSync(path.join(root, 'public/js/queueUI.js'), 'utf8');
  // 429 以外は次のジョブへ継続する。
  assert.match(source, /if \(disposition === QUEUE_DISPOSITION\.RETRY_LATER\) break;/);
  // 待機中のジョブがあれば 1 本だけタイマーを張り直す。
  assert.match(source, /clearTimeout\(retryTimer\)/);
  assert.match(source, /const delay = nextRetryDelayMs\(jobs\);/);
  assert.match(source, /scheduleAutoRetry\(remaining\)/);
  // online イベントと手動再試行の入口は残す。
  assert.match(source, /window\.addEventListener\('online'/);
  assert.match(source, /ui\.retryQueueBtn\.addEventListener\('click'/);
});
