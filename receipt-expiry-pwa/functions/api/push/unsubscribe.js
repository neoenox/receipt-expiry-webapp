import { clientIp, json, readJsonWithLimit, requireSameOriginJson } from '../../shared/http.js';
import { SUBSCRIPTION_RATE } from '../../shared/limits.js';

const MAX_BODY_BYTES = 2048;
const SUB_COUNT_KEY = 'subcount:total';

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
