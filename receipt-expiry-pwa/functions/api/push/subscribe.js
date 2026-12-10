import { clientIp, json, readJsonWithLimit, requireSameOriginJson } from '../../shared/http.js';
import { SUBSCRIPTION_RATE, isSubscriptionRateLimited } from '../../shared/limits.js';
import { jstDate } from '../../shared/schedule.js';
import { isAllowedPushEndpoint, parsePushAllowlist } from '../../shared/webpush.js';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_BODY_BYTES = 4096;
const SUB_COUNT_KEY = 'subcount:total';
// 購読数カウンタを保持する Durable Object のインスタンス名。全リクエストで共有する。
const CAP_INSTANCE_NAME = 'subscription-cap';
const CAP_URL = 'https://subscription-cap/';


// 送信先として許可してよい endpoint か（SSRF 対策）。既定の Push Service + 環境変数の追加分。
function validEndpoint(endpoint, extraHosts) {
  return isAllowedPushEndpoint(endpoint, extraHosts);
}

function validDates(value) {
  return Array.isArray(value)
    ? [...new Set(value.filter((date) => DATE_PATTERN.test(date || '')))].sort().slice(0, 20)
    : [];
}

function validNotifiedDates(value) {
  return Array.isArray(value)
    ? [...new Set(value.filter((date) => DATE_PATTERN.test(date || '')))].sort().slice(-20)
    : [];
}

function parseStoredEntry(raw) {
  if (!raw) return {};
  try {
    const entry = JSON.parse(raw);
    return entry && typeof entry === 'object' ? entry : {};
  } catch {
    return {};
  }
}

function daysUntilDate(date, today) {
  return date ? Math.round((Date.parse(date) - Date.parse(today)) / 86_400_000) : null;
}

function usableKv(kv) {
  return Boolean(kv && typeof kv.get === 'function' && typeof kv.put === 'function');
}

/** 購読数の上限判定を委譲する Durable Object があるか。 */
function hasCapDo(env) {
  const durable = env?.SUBSCRIPTION_CAP_DO;
  return Boolean(durable && typeof durable.idFromName === 'function');
}

/**
 * 既存キーを数えて `subcount:total` を初期化する（metrics:* / subrate:* は除外）。
 * 走査結果は永続化する。TTL は付けない (付けるとまた期限切れで走査が復活する)。
 */
async function countExistingSubscriptions(kv) {
  if (typeof kv.list !== 'function') return 0;
  let total = 0;
  let cursor;
  do {
    const page = await kv.list({ cursor, limit: 1000 });
    total += page.keys.filter((key) => !key.name.startsWith('metrics:')
      && !key.name.startsWith('subrate:')
      && key.name !== SUB_COUNT_KEY).length;
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  await kv.put(SUB_COUNT_KEY, String(total));
  return total;
}

async function capRequest(env, payload) {
  const durable = env.SUBSCRIPTION_CAP_DO;
  const stub = durable.get(durable.idFromName(CAP_INSTANCE_NAME));
  const response = await stub.fetch(CAP_URL, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error('SUBSCRIPTION_CAP_UNAVAILABLE');
  return response.json();
}

/**
 * 上限の枠を 1 つ確保する。
 *
 * - `SUBSCRIPTION_CAP_DO` がある環境（Cloudflare Pages）: 共有インスタンスで直列化して
 *   判定するので原子的。同時購読でも上限を超えない。
 * - 無い環境（OCI / ローカル）: null を返し、呼び出し側が従来どおり KV で判定する。
 *   KV には原子的なインクリメントが無いため、この経路は **best-effort**。同時購読では
 *   更新を取りこぼして過小カウントになり得る（＝上限が緩む方向にだけずれる）。
 *   「書き込み → 判定」の順序は守るので、カウンタが実績より遅れたまま判定はされない。
 */
async function reserveCapSlot(env, seedTotal) {
  if (!hasCapDo(env)) return null;
  const result = await capRequest(env, { op: 'reserve', seedTotal });
  return { allowed: result?.allowed !== false, total: Number(result?.total) };
}

/** 確保した枠を戻す（KV 書き込み失敗時の巻き戻し）。失敗しても過大カウントに倒れるだけなので投げない。 */
async function releaseCapSlot(env) {
  if (!hasCapDo(env)) return null;
  try {
    const result = await capRequest(env, { op: 'release' });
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
  const body = parsed.body;

  const subscription = body?.subscription;
  const endpoint = typeof subscription?.endpoint === 'string' ? subscription.endpoint : '';
  const p256dh = typeof subscription?.keys?.p256dh === 'string' ? subscription.keys.p256dh : '';
  const auth = typeof subscription?.keys?.auth === 'string' ? subscription.keys.auth : '';
  if (!validEndpoint(endpoint, parsePushAllowlist(env?.PUSH_ENDPOINT_ALLOWLIST)) || !p256dh || !auth) {
    return json({ error: { code: 'INVALID_SUBSCRIPTION' } }, 400);
  }

  const kv = env?.PUSH_KV;
  const useCapDo = hasCapDo(env);
  // Durable Object が空のときに使う初期値（KV 側の現在の件数）。
  let seedTotal = 0;

  if (usableKv(kv)) {
    try {
      const ip = clientIp(request);
      const window = Math.floor(Date.now() / 3_600_000);
      const rateKey = `subrate:${ip}:${window}`;
      const [rateRaw, totalRaw] = await Promise.all([
        kv.get(rateKey),
        kv.get(SUB_COUNT_KEY),
      ]);
      // 初回は既存キーを数えてカウンタを初期化する。
      let total = Number(totalRaw || 0);
      if (!totalRaw) {
        total = await countExistingSubscriptions(kv);
      }
      seedTotal = total;
      const count = Number(rateRaw || 0) + 1;
      // 総数の判定は Durable Object がある環境ではそちらへ委譲する。
      // 無い環境だけここで一緒に判定する（従来の挙動）。
      if (isSubscriptionRateLimited(count, useCapDo ? 0 : total)) {
        return json({ error: { code: 'RATE_LIMIT_EXCEEDED' } }, 429);
      }
      await kv.put(rateKey, String(count), { expirationTtl: SUBSCRIPTION_RATE.windowSeconds });
    } catch {
      return json({ error: { code: 'STORE_UNAVAILABLE' } }, 503);
    }
  }

  const requestedExpiry = DATE_PATTERN.test(body.nextExpiry || '') ? body.nextExpiry : null;
  const expiryDates = validDates(body.expiryDates);
  // クライアントから届く daysUntil は使わない。送信時の残日数は nextExpiry と today から再計算する
  // （登録時点の値を信じると、期限日に古い日数で通知してしまう）。
  const notifyHour = Number.isFinite(body.notifyHour) ? Math.max(0, Math.min(23, Math.round(body.notifyHour))) : 6;
  if (!kv) return json({ ok: true });

  try {
    const existingRaw = await kv.get(endpoint);
    const previous = parseStoredEntry(existingRaw);
    const today = jstDate(new Date());
    const notified = new Set(validNotifiedDates(previous.notifiedExpiryDates));
    const previousExpiryDates = validDates(previous.expiryDates);

    // Legacy records stored notifiedAt but not the expiry date. When the
    // client re-registers an expiry that was already in the old date list
    // after the worker advanced/cleared nextExpiry, retain that notification.
    const legacyNotified = Boolean(
      previous.notifiedAt
      && requestedExpiry
      && previous.nextExpiry !== requestedExpiry
      && previousExpiryDates.includes(requestedExpiry)
    );
    if (legacyNotified) notified.add(requestedExpiry);

    const dates = validDates([...expiryDates, requestedExpiry].filter(Boolean));
    const nextExpiry = requestedExpiry && !notified.has(requestedExpiry)
      ? requestedExpiry
      : dates.filter((date) => date >= today && !notified.has(date)).sort()[0] || null;
    const entry = {
      subscription: { endpoint, keys: { p256dh, auth } },
      nextExpiry,
      expiryDates: dates,
      daysUntil: nextExpiry ? daysUntilDate(nextExpiry, today) : null,
      notifyHour,
      notifiedExpiryDates: [...notified].sort().slice(-20),
      ...(previous.notifiedAt ? { notifiedAt: previous.notifiedAt } : {}),
      updatedAt: Date.now(),
    };

    // 新規登録のときだけ枠を確保する。同じ endpoint の再登録では数えない。
    // （同時に同じ endpoint を登録すると過大カウントに倒れるが、上限が緩む方向には
    //  ずれないので安全側。）
    const reservation = existingRaw ? null : await reserveCapSlot(env, seedTotal);
    if (reservation && !reservation.allowed) {
      return json({ error: { code: 'RATE_LIMIT_EXCEEDED' } }, 429);
    }

    try {
      await kv.put(endpoint, JSON.stringify(entry));
    } catch (error) {
      // 登録に失敗したら確保した枠を戻す（枠の漏れで上限が早く尽きるのを防ぐ）。
      if (reservation) await releaseCapSlot(env);
      throw error;
    }

    if (reservation) {
      // DO の値を KV にも反映しておく。KV 側だけを見る監視や、DO を外した環境へ
      // 戻したときの初期値として使う。失敗しても DO が正なので無視する。
      if (Number.isFinite(reservation.total)) {
        await kv.put(SUB_COUNT_KEY, String(reservation.total)).catch(() => {});
      }
    } else if (!existingRaw) {
      // KV フォールバック（best-effort）。原子的でないため同時購読では数え落とし得る。
      const total = Number(await kv.get(SUB_COUNT_KEY) || 0) + 1;
      await kv.put(SUB_COUNT_KEY, String(total));
    }
  } catch {
    return json({ error: { code: 'STORE_UNAVAILABLE' } }, 503);
  }
  return json({ ok: true });
}
