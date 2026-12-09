import { analysisLimits, SUBSCRIPTION_RATE } from '../functions/shared/limits.js';

/** 購読数カウンタを保持するストレージキー。 */
const SUBSCRIPTION_TOTAL_KEY = 'subscriptionTotal';

function jsonResponse(value) {
  return new Response(JSON.stringify(value), {
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * レート制限と購読数上限を担う単一クラスの Durable Object。
 *
 * リクエストボディの `op` で処理を切り替える。`op` が無い従来のリクエストは
 * 解析 API のレート制限として扱うため、呼び出し側の互換性は保たれる。
 */
export class RateLimiter {
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    const body = (await request.json().catch(() => ({}))) || {};
    if (body.op === 'reserve' || body.op === 'release') {
      return this.subscriptionCap(body);
    }
    return this.analysisBucket(body);
  }

  async analysisBucket(body) {
    // クライアントから渡された時刻を信用しない。過去時刻でバケットを
    // リセットされるため、Durable Object 内で現在時刻を生成する。
    const now = Date.now();
    const byok = body.byok === true;
    const { minuteLimit, dayLimit } = analysisLimits(byok);

    let bucket = await this.state.storage.get('bucket');

    if (!bucket || now >= bucket.minuteUntil) {
      bucket = {
        minuteCount: 0,
        minuteUntil: now + 60_000,
        dayCount: bucket?.dayCount || 0,
        dayUntil: bucket?.dayUntil || now + 86_400_000,
      };
    }
    if (now >= bucket.dayUntil) {
      bucket.dayCount = 0;
      bucket.dayUntil = now + 86_400_000;
    }

    bucket.minuteCount += 1;
    bucket.dayCount += 1;
    await this.state.storage.put('bucket', bucket);

    return jsonResponse({
      limited: bucket.minuteCount > minuteLimit || bucket.dayCount > dayLimit,
    });
  }

  /**
   * 購読数カウンタ（#80）。
   *
   * KV の read-modify-write では同時購読が上限を超えるため、全リクエストで共有する
   * 単一インスタンス（`idFromName('subscription-cap')`）に「登録 / 解除」を委譲する。
   * このインスタンス内ではストレージの read と write の間に中断点が無いので、
   * 同時リクエストでも数え落としが起きない。
   *
   * - `op: 'reserve'`: 枠を 1 つ確保する。上限に達していれば `allowed: false`。
   * - `op: 'release'`: 枠を 1 つ戻す（0 未満にはしない）。
   *
   * Durable Object のストレージが空のときだけ、`seedTotal`（KV 側 `subcount:total`
   * の値）を初期値として受け取る。既存データがある環境へ移行するための経路。
   */
  async subscriptionCap(body) {
    const stored = await this.state.storage.get(SUBSCRIPTION_TOTAL_KEY);
    const seeded = typeof stored === 'number' && Number.isFinite(stored) && stored >= 0;
    const current = seeded
      ? stored
      : Math.max(0, Math.round(Number(body.seedTotal) || 0));

    if (body.op === 'release') {
      const total = Math.max(0, current - 1);
      await this.state.storage.put(SUBSCRIPTION_TOTAL_KEY, total);
      return jsonResponse({ total });
    }

    if (current >= SUBSCRIPTION_RATE.total) {
      // 拒否したときも初期値を永続化する。次回の reserve が KV の古い値を
      // 種として読み直し、上限をすり抜けるのを防ぐ。
      if (!seeded) await this.state.storage.put(SUBSCRIPTION_TOTAL_KEY, current);
      return jsonResponse({ allowed: false, total: current });
    }

    const total = current + 1;
    await this.state.storage.put(SUBSCRIPTION_TOTAL_KEY, total);
    return jsonResponse({ allowed: true, total });
  }
}

export default {
  fetch() {
    return new Response('receipt-expiry-rate-limiter: ok');
  },
};
