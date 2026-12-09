import { clientIp, errorResponse, json, readJsonWithLimit, requireSameOriginJson } from '../shared/http.js';
import { VALIDATE_RATE_PER_MINUTE } from '../shared/limits.js';

const TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 4096;
const localBuckets = new Map();

async function isRateLimited(request, env) {
  const ip = `validate:${clientIp(request)}`;
  const now = Date.now();
  const kv = env?.RATE_LIMIT_KV;
  const key = `validate-rl:${ip}:${Math.floor(now / 60_000)}`;
  if (kv && typeof kv.get === 'function' && typeof kv.put === 'function') {
    try {
      const count = Number(await kv.get(key) || 0) + 1;
      await kv.put(key, String(count), { expirationTtl: 60 });
      return count > VALIDATE_RATE_PER_MINUTE;
    } catch {
      throw new Error('RATE_LIMIT_STORAGE_UNAVAILABLE');
    }
  }
  const bucket = localBuckets.get(ip) || { count: 0, until: now + 60_000 };
  if (now >= bucket.until) {
    bucket.count = 0;
    bucket.until = now + 60_000;
  }
  bucket.count += 1;
  localBuckets.set(ip, bucket);
  return bucket.count > VALIDATE_RATE_PER_MINUTE;
}

export async function onRequestPost({ request, env }) {
  const rejected = requireSameOriginJson(request, env?.PUBLIC_ORIGIN);
  if (rejected) return rejected;

  try {
    if (await isRateLimited(request, env)) {
      return errorResponse(429, 'RATE_LIMIT_EXCEEDED', 'キー検証の上限に達しました。1分後にお試しください。');
    }
  } catch {
    return errorResponse(503, 'RATE_LIMIT_UNAVAILABLE', 'キー検証の受付状態を確認できません。しばらくして再度お試しください。');
  }

  const parsed = await readJsonWithLimit(request, MAX_BODY_BYTES);
  if (parsed.tooLarge) return errorResponse(413, 'PAYLOAD_TOO_LARGE', 'リクエストが大きすぎます。');
  if (parsed.invalid) return errorResponse(400, 'INVALID_REQUEST', 'リクエストの形式が正しくありません。');

  const apiKey = typeof parsed.body?.apiKey === 'string' ? parsed.body.apiKey.trim().slice(0, 256) : '';
  if (!apiKey) return errorResponse(400, 'INVALID_KEY', 'APIキーを入力してください。');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
      {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Reply with OK' }] }] }),
      }
    );
    // 上流の 400/403 だけが「キーが無効」。429/5xx はキーの妥当性と無関係なので
    // INVALID_KEY にせず AI_UNAVAILABLE として返し、設定画面に誤った案内を出さない。
    if (response.ok) return json({ ok: true });
    if (response.status === 400 || response.status === 403) {
      return errorResponse(400, 'INVALID_KEY', 'APIキーが無効です。入力内容を確認してください。');
    }
    return errorResponse(503, 'AI_UNAVAILABLE', 'AIサービスが混雑しています。しばらくして再度お試しください。');
  } catch {
    return errorResponse(503, 'AI_UNAVAILABLE', 'AIサービスに接続できませんでした。しばらくして再度お試しください。');
  } finally {
    clearTimeout(timer);
  }
}
