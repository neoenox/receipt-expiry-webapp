import { clientIp, errorResponse, json, readJsonWithLimit, requireSameOriginJson } from '../../shared/http.js';
import { REMINDER_TITLE, buildReminderBody } from '../../shared/reminder.js';
import { isAllowedPushEndpoint, parsePushAllowlist, sendNotification } from '../../shared/webpush.js';

/**
 * テスト通知の送信 API。
 * 設定画面の「テスト通知を送る」から 1 通だけ送り、通知が届く経路かを確認できるようにする。
 * 食材名は送らない（本番のリマインダと同じく期限の日数だけを使う）。
 */

const MAX_BODY_BYTES = 4096;
/** 同一 IP あたりの 1 分間の送信上限。 */
const PER_MINUTE_LIMIT = 3;
const MINUTE_MS = 60_000;
// 既存の購読レート制限と同じ接頭辞にして、リマインダ Worker の購読走査から除外させる。
const RATE_KEY_PREFIX = 'subrate:test:';
// KV が使えない環境（ローカル実行・KV 未バインド時）向けのプロセス内フォールバック。
const localHits = new Map();

// 送信先として許可してよい endpoint か（SSRF 対策）。既定の Push Service + 環境変数の追加分。
function validEndpoint(endpoint, extraHosts) {
  return isAllowedPushEndpoint(endpoint, extraHosts);
}

/** base64url の鍵として読める形かだけを検証する（長さの厳密判定は暗号化側で行う）。 */
function validKey(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 200
    && /^[A-Za-z0-9_-]+={0,2}$/.test(value);
}

/** body から購読を取り出す。壊れていれば null。 */
function readSubscription(body, extraHosts) {
  const subscription = body?.subscription;
  const endpoint = typeof subscription?.endpoint === 'string' ? subscription.endpoint : '';
  const p256dh = typeof subscription?.keys?.p256dh === 'string' ? subscription.keys.p256dh : '';
  const auth = typeof subscription?.keys?.auth === 'string' ? subscription.keys.auth : '';
  if (!validEndpoint(endpoint, extraHosts) || !validKey(p256dh) || !validKey(auth)) return null;
  return { endpoint, keys: { p256dh, auth } };
}

/** 送る本文。テストであることが分かるように test フラグを付ける。 */
export function testNotificationPayload(daysUntil) {
  return JSON.stringify({
    title: REMINDER_TITLE,
    body: buildReminderBody(daysUntil),
    url: '/',
    test: true,
  });
}

function localRateLimited(ip, now) {
  for (const [key, entry] of localHits) {
    if (now - entry.windowStart >= MINUTE_MS) localHits.delete(key);
  }
  const entry = localHits.get(ip);
  if (!entry || now - entry.windowStart >= MINUTE_MS) {
    localHits.set(ip, { windowStart: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > PER_MINUTE_LIMIT;
}

async function kvRateLimited(kv, ip, now) {
  const window = Math.floor(now / MINUTE_MS);
  const key = `${RATE_KEY_PREFIX}${ip}:${window}`;
  const count = Number(await kv.get(key) || 0) + 1;
  if (count > PER_MINUTE_LIMIT) return true;
  await kv.put(key, String(count), { expirationTtl: 2 * 60 });
  return false;
}

async function isRateLimited({ env, ip, now }) {
  const kv = env?.PUSH_KV;
  if (kv && typeof kv.get === 'function' && typeof kv.put === 'function') {
    try {
      return await kvRateLimited(kv, ip, now);
    } catch {
      // KV 障害時もテスト通知自体は止めない（プロセス内カウンタで代替する）。
      return localRateLimited(ip, now);
    }
  }
  return localRateLimited(ip, now);
}

export async function onRequestPost({ request, env }) {
  const rejected = requireSameOriginJson(request, env?.PUBLIC_ORIGIN);
  if (rejected) return rejected;

  const parsed = await readJsonWithLimit(request, MAX_BODY_BYTES);
  if (parsed.tooLarge) {
    return errorResponse(413, 'PAYLOAD_TOO_LARGE', 'リクエストが大きすぎます。');
  }
  if (parsed.invalid) {
    return errorResponse(400, 'INVALID_REQUEST', 'リクエストが正しくありません。');
  }

  const allowedHosts = parsePushAllowlist(env?.PUSH_ENDPOINT_ALLOWLIST);
  const subscription = readSubscription(parsed.body, allowedHosts);
  if (!subscription) {
    return errorResponse(400, 'INVALID_SUBSCRIPTION', '通知の購読情報が正しくありません。');
  }

  // 鍵は送信前に確認する。未設定のまま送信待ちにしない（#110 の状態でも明示的に失敗させる）。
  const publicKey = env?.VAPID_PUBLIC_KEY || '';
  const privateKey = env?.VAPID_PRIVATE_KEY || '';
  if (!publicKey || !privateKey) {
    return errorResponse(503, 'VAPID_NOT_CONFIGURED', 'サーバー側の通知鍵が未設定です。');
  }

  const now = Date.now();
  if (await isRateLimited({ env, ip: clientIp(request), now })) {
    return errorResponse(
      429,
      'RATE_LIMIT_EXCEEDED',
      'テスト通知の送信回数が上限に達しました。しばらく待ってからお試しください。',
    );
  }

  const daysUntil = Number.isFinite(parsed.body?.daysUntil)
    ? Math.max(-365, Math.min(365, Math.round(parsed.body.daysUntil)))
    : null;
  try {
    await sendNotification(subscription, testNotificationPayload(daysUntil), {
      publicKey,
      privateKey,
      subject: env?.VAPID_SUBJECT || 'mailto:admin@localhost',
      allowedHosts,
    });
  } catch (error) {
    const status = Number(error?.statusCode);
    if (status === 404 || status === 410) {
      return errorResponse(410, 'SUBSCRIPTION_GONE', 'この端末の通知の登録が見つかりません。');
    }
    if (error?.message === 'Invalid subscription keys' || error?.message === 'Invalid endpoint') {
      return errorResponse(400, 'INVALID_SUBSCRIPTION', '通知の購読情報が正しくありません。');
    }
    console.error('[push-test]', error?.message || error);
    return errorResponse(502, 'PUSH_FAILED', 'テスト通知を送信できませんでした。');
  }

  return json({ ok: true });
}
