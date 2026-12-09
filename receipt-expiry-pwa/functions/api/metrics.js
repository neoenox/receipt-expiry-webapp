import { clientIp, errorResponse, json, readJsonWithLimit, requireSameOriginJson } from '../shared/http.js';
import { METRICS_RATE_PER_MINUTE } from '../shared/limits.js';

const MAX_BODY_BYTES = 1024;
// 解析のレート制限とは別枠。正常なアプリ利用は 1 解析あたり 1 リクエストなので、
// 60/分あれば通常利用では弾かれず、計測値の水増しは抑えられる。

// KV が使えない環境（OCI / ローカル / KV 障害時）向けのプロセス内カウンタ。
const localBuckets = new Map();

/**
 * 計測リクエストを IP 単位で制限する。
 * 計測は可用性優先なので、KV 障害時はプロセス内カウンタへフォールバックする
 * （解析のように fail-closed にはしない。落としても失うのは計測値だけ）。
 */
async function isRateLimited(request, env) {
  const ip = clientIp(request);
  const now = Date.now();
  const kv = env?.PUSH_KV;

  if (kv && typeof kv.get === 'function' && typeof kv.put === 'function') {
    try {
      // `metrics:` 接頭辞は通知 Worker の走査対象外（reminder.js の isBookkeepingKey）。
      const window = Math.floor(now / 60_000);
      const key = `metrics:rl:${ip}:${window}`;
      const count = Number(await kv.get(key) || 0) + 1;
      await kv.put(key, String(count), { expirationTtl: 60 });
      return count > METRICS_RATE_PER_MINUTE;
    } catch {
      // KV 障害時は下のプロセス内カウンタへ。
    }
  }

  const bucket = localBuckets.get(ip) || { count: 0, until: now + 60_000 };
  if (now >= bucket.until) {
    bucket.count = 0;
    bucket.until = now + 60_000;
  }
  bucket.count += 1;
  if (localBuckets.size > 1000) {
    for (const [key, value] of localBuckets) {
      if (value.until <= now) localBuckets.delete(key);
    }
  }
  localBuckets.set(ip, bucket);
  return bucket.count > METRICS_RATE_PER_MINUTE;
}

export async function onRequestPost({ request, env }) {
  const rejected = requireSameOriginJson(request, env?.PUBLIC_ORIGIN);
  if (rejected) return rejected;

  const parsed = await readJsonWithLimit(request, MAX_BODY_BYTES);
  if (parsed.tooLarge) return json({ error: { code: 'PAYLOAD_TOO_LARGE' } }, 413);
  if (parsed.invalid) return json({ error: { code: 'INVALID_REQUEST' } }, 400);

  // 本文の検証が済んでから数える。壊れたリクエストにレート枠を消費させない。
  try {
    if (await isRateLimited(request, env)) {
      return errorResponse(429, 'RATE_LIMIT_EXCEEDED', '計測リクエストの上限に達しました。');
    }
  } catch {
    // 判定に失敗しても計測は受け付ける（落としても失うのは計測値だけ）。
  }

  const kind = parsed.body?.kind === 'error' ? 'error' : 'success';
  // count は受け付けるが無視する。呼び出し側の値に関わらず 1 リクエスト = 1 加算。
  const increment = 1;
  const kv = env?.PUSH_KV;
  if (!kv || typeof kv.get !== 'function' || typeof kv.put !== 'function') return json({ ok: true });

  try {
    const key = `metrics:${kind}:${new Date().toISOString().slice(0, 10)}`;
    const count = Number(await kv.get(key)) + increment;
    await kv.put(key, String(count), { expirationTtl: 30 * 86_400 });
    return json({ ok: true });
  } catch {
    return json({ ok: false }, 503);
  }
}
