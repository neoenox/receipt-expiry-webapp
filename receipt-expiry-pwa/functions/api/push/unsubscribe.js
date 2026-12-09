import { clientIp, json, readJsonWithLimit, requireSameOriginJson } from '../../shared/http.js';
import { SUBSCRIPTION_RATE } from '../../shared/limits.js';

const MAX_BODY_BYTES = 2048;
const SUB_COUNT_KEY = 'subcount:total';
// 購読数カウンタを保持する Durable Object のインスタンス名。subscribe と同じ実体。
const CAP_INSTANCE_NAME = 'subscription-cap';
const CAP_URL = 'https://subscription-cap/';

function validEndpoint(endpoint) {
  if (!endpoint || endpoint.length > 1000) return false;
  try {
    const url = new URL(endpoint);
    return (url.protocol === 'https:' || url.protocol === 'http:') && Boolean(url.hostname);
  } catch {
    return false;
  }
}

function matchesSubscription(raw, endpoint) {
  if (typeof raw !== 'string' || !raw) return false;
  try {
    const entry = JSON.parse(raw);
    return entry?.subscription?.endpoint === endpoint;
  } catch {
    return false;
  }
}

/**
 * 購読数の枠を 1 つ戻す（#80）。
 *
 * `SUBSCRIPTION_CAP_DO` がある環境（Cloudflare Pages）では subscribe と同じ共有
 * インスタンスで減算する。無い環境（OCI / ローカル）では null を返し、呼び出し側が
 * 従来どおり KV を減算する（原子的ではないため best-effort）。
 *
 * ここで失敗しても購読レコードは既に削除済みなので 200 を返す。カウンタが実際より
 * 大きく残る＝上限が早く尽きる方向にしかずれないため、緩む方向の失敗は起きない。
 */
async function releaseCapSlot(env) {
  const durable = env?.SUBSCRIPTION_CAP_DO;
  if (!durable || typeof durable.idFromName !== 'function') return null;
  try {
    const stub = durable.get(durable.idFromName(CAP_INSTANCE_NAME));
    const response = await stub.fetch(CAP_URL, {
      method: 'POST',
      body: JSON.stringify({ op: 'release' }),
    });
    if (!response.ok) return null;
    const result = await response.json();
    return { total: Number(result?.total) };
  } catch {
    return null;
  }
}

export async function onRequestPost({ request, env }) {
  const rejected = requireSameOriginJson(request, env?.PUBLIC_ORIGIN);
  if (rejected) return rejected;

  const parsed = await readJsonWithLimit(request, MAX_BODY_BYTES);
  if (parsed.invalid) return json({ error: { code: 'INVALID_REQUEST' } }, 400);
  const endpoint = typeof parsed.body?.endpoint === 'string' ? parsed.body.endpoint : '';
  if (!validEndpoint(endpoint)) {
    return json({ error: { code: 'INVALID_SUBSCRIPTION' } }, 400);
  }

  const kv = env?.PUSH_KV;
  if (
    !kv
    || typeof kv.get !== 'function'
    || typeof kv.put !== 'function'
    || typeof kv.delete !== 'function'
  ) {
    return json({ ok: true });
  }

  try {
    // Share the subscribe route's per-IP/hour bucket so unsubscribe cannot be
    // used as an unmetered way to manipulate the global subscription cap.
    const ip = clientIp(request);
    const window = Math.floor(Date.now() / (SUBSCRIPTION_RATE.windowSeconds * 1000));
    const rateKey = `subrate:${ip}:${window}`;
    const rateCount = Number(await kv.get(rateKey) || 0) + 1;
    if (!Number.isFinite(rateCount) || rateCount > SUBSCRIPTION_RATE.perHour) {
      return json({ error: { code: 'RATE_LIMIT_EXCEEDED' } }, 429);
    }
    await kv.put(rateKey, String(rateCount), { expirationTtl: SUBSCRIPTION_RATE.windowSeconds });

    const existingRaw = await kv.get(endpoint);
    if (!matchesSubscription(existingRaw, endpoint)) {
      return json({ ok: true });
    }

    await kv.delete(endpoint);

    const released = await releaseCapSlot(env);
    if (released) {
      // KV 側にも反映しておく（監視・フォールバック時の初期値）。失敗は無視する。
      if (Number.isFinite(released.total)) {
        await kv.put(SUB_COUNT_KEY, String(released.total)).catch(() => {});
      }
      return json({ ok: true });
    }

    // If the counter is absent/corrupt, remove it so the next subscribe
    // rebuilds it from KV instead of trusting a potentially stale value.
    const totalRaw = await kv.get(SUB_COUNT_KEY);
    if (totalRaw != null) {
      const total = Number(totalRaw);
      if (Number.isFinite(total) && total > 0) {
        await kv.put(SUB_COUNT_KEY, String(total - 1));
      } else {
        await kv.delete(SUB_COUNT_KEY);
      }
    }
    return json({ ok: true });
  } catch {
    return json({ error: { code: 'STORE_UNAVAILABLE' } }, 503);
  }
}
