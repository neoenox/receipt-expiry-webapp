import { newId } from './ids.js';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_QUEUE_ATTEMPTS = 3;


/** APIキーは端末設定から再取得するため、キューには保存しない。 */
export function createQueuedAnalysis({ imageBase64, mimeType, clientDate }, { retryAfter = 0 } = {}) {
  if (typeof imageBase64 !== 'string' || !imageBase64) {
    throw new Error('画像データがありません。');
  }
  const delayMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0;
  return {
    id: newId('job'),
    imageBase64,
    // imageProcessor.js は WebP 対応ブラウザで image/webp を返す。
    // サーバーは image/png と image/webp を受け付けるので、実データと宣言がずれないよう保持する。
    mimeType: ['image/png', 'image/webp'].includes(mimeType) ? mimeType : 'image/jpeg',
    clientDate: DATE_PATTERN.test(clientDate || '') ? clientDate : new Date().toISOString().slice(0, 10),
    createdAt: Date.now(),
    attempts: 0,
    // 429 の Retry-After を保持し、バケット回復まで再試行しない。
    nextAttemptAt: Date.now() + delayMs,
  };
}

export function nextAttempt(job) {
  return { ...job, attempts: (Number(job.attempts) || 0) + 1, nextAttemptAt: 0 };
}

export function shouldDiscard(job) {
  return (Number(job.attempts) || 0) >= MAX_QUEUE_ATTEMPTS;
}

/** 失敗したジョブの扱い。呼び出し側が「打ち切る / 続ける」を判別できるようにする。 */
export const QUEUE_DISPOSITION = {
  /** 試行回数の上限に達した。ジョブは破棄する。 */
  DISCARDED: 'discarded',
  /** レート制限中。バケットが回復するまで待つ。 */
  RETRY_LATER: 'retry-later',
  /** 一時的な失敗。試行回数を消費して次のジョブへ進む。 */
  FAILED: 'failed',
};

/**
 * 失敗したジョブの扱いを決める純粋関数。
 * 429（retryAfter > 0）は待てば成功し得るので試行回数を消費しない。
 */
export function failureDisposition(job, error) {
  const retryAfter = Number(error?.retryAfter);
  if (Number.isFinite(retryAfter) && retryAfter > 0) return QUEUE_DISPOSITION.RETRY_LATER;
  return shouldDiscard(nextAttempt(job)) ? QUEUE_DISPOSITION.DISCARDED : QUEUE_DISPOSITION.FAILED;
}

/** setTimeout の上限（約24.8日）。極端に長い Retry-After でも溢れないようにする。 */
export const MAX_RETRY_DELAY_MS = 2 ** 31 - 1;

/**
 * 再試行待ちジョブの最短待ち時間(ms)を返す純粋関数。
 * 待機中のジョブが無ければ null（＝タイマーを張る必要が無い）。
 */
export function nextRetryDelayMs(jobs, now = Date.now()) {
  let delay = null;
  for (const job of Array.isArray(jobs) ? jobs : []) {
    const at = Number(job?.nextAttemptAt);
    if (!Number.isFinite(at) || at <= 0) continue;
    const remaining = at - Number(now);
    if (remaining <= 0) continue;
    const capped = Math.min(remaining, MAX_RETRY_DELAY_MS);
    delay = delay === null ? capped : Math.min(delay, capped);
  }
  return delay;
}
