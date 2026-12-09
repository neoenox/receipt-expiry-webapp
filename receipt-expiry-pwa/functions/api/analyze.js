import { errorResponse, json, readJsonWithLimit, requireSameOriginJson, clientIp } from '../shared/http.js';
import { analysisLimits } from '../shared/limits.js';

const MAX_IMAGE_CHARS = 2_800_000;
const MAX_BODY_BYTES = MAX_IMAGE_CHARS + 4096;
const MAX_ITEMS = 50;
const GEMINI_TIMEOUT_MS = 20_000;
const VALID_STORAGE = new Set(['fridge', 'freezer', 'pantry']);

// Cloudflare では KV バインディングで全拠点共通のカウンタを使う。
// バインディングがない OCI / ローカルではプロセス内カウンタにフォールバックする。
const localRateBuckets = new Map();

// Asia/Tokyo は夏時間が無く常に UTC+9。日次バケットのキーと TTL を同じ境界に揃えるため、
// キーは toLocaleDateString、TTL は固定オフセットで計算する（両者は必ず一致する）。
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const MS_PER_DAY = 86_400_000;

const responseSchema = {
  type: 'OBJECT',
  properties: {
    purchaseDate: { type: 'STRING', description: 'レシートから読み取った購入日 (YYYY-MM-DD)' },
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING', description: '補正後の分かりやすい食材名' },
          storage: {
            type: 'STRING',
            enum: ['fridge', 'freezer', 'pantry'],
            description: '推奨保存場所',
          },
          expiryDate: { type: 'STRING', description: '予想賞味期限 (YYYY-MM-DD)' },
          quantity: { type: 'STRING', description: '数量や容量の補足（不明なら空文字）' },
        },
        required: ['name', 'storage', 'expiryDate', 'quantity'],
      },
    },
  },
  required: ['purchaseDate', 'items'],
};

/**
 * Base64 の先頭バイトから画像形式を推定する。
 * PNG / JPEG / WebP と判定できる場合のみ形式を返し、それ以外は null。
 * 分からない型式は宣言をそのまま信用するため、ここでは追加検証しない。
 */
function detectImageMimeType(base64) {
  let header;
  try {
    header = atob(base64.slice(0, 64));
  } catch {
    return null;
  }
  const bytes = new Uint8Array(header.length);
  for (let i = 0; i < header.length; i += 1) bytes[i] = header.charCodeAt(i);

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  // WebP: "RIFF" + 4byte size + "WEBP"
  if (bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF'
    && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

function isValidDateString(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Asia/Tokyo 基準の日付 (YYYY-MM-DD)。日次バケットと解析基準日で同じ定義を使う。 */
function jstDateString(now) {
  return new Date(now).toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
}

function todayString() {
  return jstDateString(Date.now());
}

function addDays(dateString, days) {
  const [year, month, day] = dateString.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
}

function bucketKeys(ip, now) {
  const minute = Math.floor(now / 60_000);
  return {
    minuteKey: `rl:${ip}:m:${minute}`,
    dayKey: `rl:${ip}:d:${jstDateString(now)}`,
    // キーが分境界で切り替わるので、TTL も書き込み時刻から60秒ではなく分境界までにする。
    minuteTtl: Math.max(1, 60 - Math.floor((now % 60_000) / 1000)),
    // 日次キーは JST の翌日 00:00 に失効させる（UTC 境界だと日次枠が 09:00 JST に切り替わる）。
    dayTtl: Math.max(60, Math.ceil((MS_PER_DAY - ((now + JST_OFFSET_MS) % MS_PER_DAY)) / 1000)),
  };
}

/** 共有キーは厳しく、BYOK は緩い枠で常にレート制限する（バイパス防止）。 */
async function isRateLimited(request, env, byok) {
  const ip = `${byok ? 'byok' : 'shared'}:${clientIp(request)}`;
  const now = Date.now();
  const { minuteLimit, dayLimit } = analysisLimits(byok);

  const durable = env?.RATE_LIMITER_DO;
  if (durable && typeof durable.idFromName === 'function') {
    try {
      const id = durable.idFromName(ip);
      const stub = durable.get(id);
      // now は送らない。Durable Object 側で時刻を生成しないと過去時刻でリセットできる。
      const response = await stub.fetch('https://rate-limiter/', {
        method: 'POST',
        body: JSON.stringify({ byok }),
      });
      const result = await response.json();
      return Boolean(result.limited);
    } catch {
      throw new Error('RATE_LIMIT_STORAGE_UNAVAILABLE');
    }
  }

  const { minuteKey, dayKey, minuteTtl, dayTtl } = bucketKeys(ip, now);
  const kv = env?.RATE_LIMIT_KV;

  if (kv && typeof kv.get === 'function' && typeof kv.put === 'function') {
    try {
      const [minuteRaw, dayRaw] = await Promise.all([
        kv.get(minuteKey),
        kv.get(dayKey),
      ]);
      const minuteCount = Number(minuteRaw || 0) + 1;
      const dayCount = Number(dayRaw || 0) + 1;
      // KV には原子的なインクリメントが無いため、この read-modify-write は best-effort。
      // 同時リクエストでは互いの更新を取りこぼして過小カウントになり得る（上限が緩む方向）。
      // ただし「書き込み → 判定」の順序は守るので、カウンタが実績より遅れたまま
      // 判定されることはない。厳密な上限が必要な環境では RATE_LIMITER_DO を使う。
      await Promise.all([
        kv.put(minuteKey, String(minuteCount), { expirationTtl: minuteTtl }),
        kv.put(dayKey, String(dayCount), { expirationTtl: dayTtl }),
      ]);
      return minuteCount > minuteLimit || dayCount > dayLimit;
    } catch {
      // Shared-key requests must fail closed when the global counter is unavailable.
      throw new Error('RATE_LIMIT_STORAGE_UNAVAILABLE');
    }
  }

  const bucket = localRateBuckets.get(ip) || { minuteCount: 0, minuteUntil: now + 60_000, dayCount: 0, dayUntil: now + 86_400_000 };
  if (now >= bucket.minuteUntil) {
    bucket.minuteCount = 0;
    bucket.minuteUntil = now + 60_000;
  }
  if (now >= bucket.dayUntil) {
    bucket.dayCount = 0;
    bucket.dayUntil = now + 86_400_000;
  }
  bucket.minuteCount += 1;
  bucket.dayCount += 1;
  if (localRateBuckets.size > 1000) {
    for (const [key, value] of localRateBuckets) {
      if (value.minuteUntil < now && value.dayUntil < now) localRateBuckets.delete(key);
    }
  }
  localRateBuckets.set(ip, bucket);
  return bucket.minuteCount > minuteLimit || bucket.dayCount > dayLimit;
}

function buildPrompt(clientDate) {
  return `あなたは日本のスーパーやコンビニのレシートを解析する専門家です。
画像から「食品・飲料」のみを抽出し、JSON形式で出力してください。

【ルール】
1. レシートに記載された購入日を読み取り purchaseDate (YYYY-MM-DD) に設定してください。読み取れない場合は基準日（${clientDate}）を使用してください。
2. 半角カタカナや略称商品名は、一般的で分かりやすい日本語の食材名に補正してください（例: ﾄｸﾉｳｷﾞｭｳﾆｭｳ -> 特濃牛乳）。
3. レジ袋、ティッシュ、洗剤、割り箸などの日用品・非食品や、小計・消費税・ポイント表記は完全に除外してください。
4. 各食材について、purchaseDate を起点とした一般的な日持ち日数から予想賞味期限（expiryDate: YYYY-MM-DD）を算出してください。
   - 生鮮肉・魚介類: 2〜3日後
   - 葉物野菜・カット野菜: 3〜5日後
   - 根菜類（じゃがいも・玉ねぎ等）: 14〜30日後
   - 牛乳・乳製品・卵: 7〜14日後
   - パン・惣菜: 1〜4日後
   - 冷凍食品・缶詰・乾物・調味料: 30〜180日後
5. 適切な保存場所を fridge（冷蔵）、freezer（冷凍）、pantry（常温）のいずれかで判定してください。
6. 必ず指定されたスキーマに従う JSON オブジェクトのみを出力し、説明文やコードフェンスは付けないでください。`;
}

function normalizeAIResult(data, fallbackDate) {
  const purchaseDate = isValidDateString(data?.purchaseDate) ? data.purchaseDate : fallbackDate;
  const rawItems = Array.isArray(data?.items) ? data.items : [];
  const items = [];

  for (const raw of rawItems) {
    if (items.length >= MAX_ITEMS) break;
    if (!raw || typeof raw !== 'object') continue;
    const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 80) : '';
    if (!name) continue;
    items.push({
      name,
      storage: VALID_STORAGE.has(raw.storage) ? raw.storage : 'pantry',
      expiryDate: isValidDateString(raw.expiryDate) ? raw.expiryDate : addDays(purchaseDate, 7),
      quantity: typeof raw.quantity === 'string' ? raw.quantity.trim().slice(0, 40) : '',
    });
  }
  return { purchaseDate, items };
}

function extractJsonText(payload) {
  const parts = payload?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) throw new Error('no parts');
  const text = parts.map((part) => (typeof part.text === 'string' ? part.text : '')).join('').trim();
  const withoutFence = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return withoutFence;
}

async function geminiFailureMessage(response, usingCustomKey) {
  let reason = '';
  try {
    const payload = await response.json();
    if (typeof payload?.error?.message === 'string') reason = payload.error.message.toLowerCase();
  } catch {
    // エラー本文がJSONでない場合はステータスコードのみで判定する。
  }
  if (response.status === 429 || reason.includes('quota') || reason.includes('resource_exhausted')) {
    return usingCustomKey
      ? '設定したGemini APIの利用上限に達しました。プランや課金設定を確認してください。'
      : 'AIの利用上限に達しました。設定画面からご自身のAPIキーをご利用ください。';
  }
  if (response.status === 403 || reason.includes('api key not valid') || reason.includes('api_key_invalid') || reason.includes('api key expired')) {
    return 'Gemini APIキーが無効です。設定画面のキーを確認してください。';
  }
  if (reason.includes('model') && reason.includes('not found')) {
    return '指定されたGeminiモデルが利用できません。APIキーの権限を確認してください。';
  }
  // 上流のエラー本文は内部情報を含み得るためクライアントへ返さない。
  return usingCustomKey
    ? '設定したGemini APIキーでリクエストが拒否されました。キーと権限を確認してください。'
    : 'AIがリクエストを受理しませんでした。しばらくして再度お試しください。';
}


export async function onRequestPost(context) {
  const { request, env } = context;

  const rejected = requireSameOriginJson(request, env?.PUBLIC_ORIGIN);
  if (rejected) return rejected;

  const parsed = await readJsonWithLimit(request, MAX_BODY_BYTES);
  if (parsed.tooLarge) {
    return errorResponse(413, 'PAYLOAD_TOO_LARGE', '画像データが大きすぎます。');
  }
  if (parsed.invalid) {
    return errorResponse(400, 'INVALID_REQUEST', 'リクエストの形式が正しくありません。');
  }
  const body = parsed.body;

  const imageBase64 = typeof body?.imageBase64 === 'string' ? body.imageBase64.trim() : '';
  if (!imageBase64 || imageBase64.length > MAX_IMAGE_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(imageBase64)) {
    return errorResponse(400, 'INVALID_IMAGE', '画像データが正しくありません。');
  }

  const customApiKey = typeof body?.customApiKey === 'string' ? body.customApiKey.trim().slice(0, 256) : '';
  const sharedApiKey = typeof env?.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY.trim() : '';
  const apiKey = customApiKey || sharedApiKey;
  if (!apiKey) {
    return errorResponse(500, 'API_KEY_NOT_CONFIGURED', '解析用のAPIキーが未設定です。設定画面からご自身のGemini APIキーを登録するか、運用者に共通キーの設定を依頼してください。');
  }
  // BYOK でも共有キーでも必ず制限する。customApiKey を付けるだけで
  // 共有キー枠を回避できると、無料枠がいくらでも消費されてしまう。
  try {
    if (await isRateLimited(request, env, Boolean(customApiKey))) {
      return errorResponse(429, 'RATE_LIMIT_EXCEEDED', '解析リクエストの上限に達しました。しばらく待ってから再度お試しください。');
    }
  } catch {
    return errorResponse(503, 'RATE_LIMIT_UNAVAILABLE', '利用制限を確認できません。しばらくして再度お試しください。');
  }

  const clientDate = isValidDateString(body.clientDate) ? body.clientDate : todayString();
  const mimeType = ['image/png', 'image/webp'].includes(body.mimeType) ? body.mimeType : 'image/jpeg';
  // キュー保存時に WebP が JPEG へ正規化される等、宣言と実データがずれていると
  // Gemini 側でデコード失敗するため、判別できた場合だけ不一致を弾く。
  const detectedMimeType = detectImageMimeType(imageBase64);
  if (detectedMimeType && detectedMimeType !== mimeType) {
    return errorResponse(400, 'INVALID_IMAGE', '画像の形式が正しくありません。');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);
  let geminiResponse;
  try {
    geminiResponse = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
      {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          contents: [{
            role: 'user',
            parts: [
              { text: buildPrompt(clientDate) },
              { inline_data: { mime_type: mimeType, data: imageBase64 } },
            ],
          }],
          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema,
          },
        }),
      }
    );
  } catch {
    return errorResponse(502, 'AI_UNAVAILABLE', 'AIサービスに接続できませんでした。しばらくして再度お試しください。');
  } finally {
    clearTimeout(timeout);
  }

  if (!geminiResponse.ok) {
    const message = await geminiFailureMessage(geminiResponse, Boolean(customApiKey));
    // 上流の 429 はクライアントの再試行制御に必要な情報なので 429 のまま返す。
    // errorResponse が Retry-After を付けるので、キューは待機してから再試行できる。
    // 502 に潰すとクライアント側の待機経路（analysisFlow の 429 分岐）が働かない。
    if (geminiResponse.status === 429) {
      return errorResponse(429, 'AI_QUOTA_EXCEEDED', message);
    }
    const code = geminiResponse.status === 400 || geminiResponse.status === 403 ? 'AI_REQUEST_REJECTED' : 'AI_ERROR';
    return errorResponse(502, code, message);
  }

  let result;
  try {
    const payload = await geminiResponse.json();
    result = normalizeAIResult(JSON.parse(extractJsonText(payload)), clientDate);
  } catch {
    return errorResponse(502, 'INVALID_AI_RESPONSE', '解析結果を読み取れませんでした。再度お試しください。');
  }

  if (result.items.length === 0) {
    return errorResponse(422, 'NO_FOOD_ITEMS', 'レシートから食材を検出できませんでした。');
  }
  return json(result);
}
