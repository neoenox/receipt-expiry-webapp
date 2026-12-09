import { expect } from '@playwright/test';

const DAY_MS = 86_400_000;

/** Date をローカル日付の YYYY-MM-DD に変換する（アプリの dates.js と同じ規則）。 */
function formatLocalDate(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * 基準日（今日）。正午に固定して DST の切り替えで日付がずれないようにする。
 *
 * タイムゾーンは「テストを実行しているマシンのローカル」を使う。
 * アプリ側の期限判定（public/js/dates.js の daysUntilDate）はブラウザのローカル日付
 * 基準なので、Playwright を動かす Node と同じタイムゾーンで計算すれば必ず一致する。
 * Asia/Tokyo 固定にすると UTC ランナー（GitHub Actions）の 15:00–24:00 UTC で
 * ブラウザ側の「今日」と 1 日ずれてバッジ期待値が壊れるため、固定しない。
 */
function baseDate() {
  const date = new Date();
  date.setHours(12, 0, 0, 0);
  return date;
}

/**
 * 今日 + days 日の YYYY-MM-DD（JST など実行環境のローカル日付基準）。
 * days が負なら過去日。例: isoDaysFromToday(0) は今日、isoDaysFromToday(-1) は昨日。
 */
export function isoDaysFromToday(days) {
  const date = baseDate();
  date.setDate(date.getDate() + days);
  return formatLocalDate(date);
}

/**
 * 当月 + monthOffset ヶ月の day 日の YYYY-MM-DD（カレンダー表示用）。
 * 月初を経由してから日を設定するので、月末（31日など）でも翌月へ繰り上がらない。
 * day は 1–28 を渡すこと（29 以上は月によって翌月へ繰り上がる）。
 */
export function isoMonthDate(monthOffset, day) {
  const base = baseDate();
  const date = new Date(base.getFullYear(), base.getMonth() + monthOffset, 1, 12, 0, 0, 0);
  date.setDate(day);
  return formatLocalDate(date);
}

/**
 * days 日前の ISO 日時（UTC）。例: 30 日前なら "<日付>T00:00:00.000Z" 形式の文字列。
 * バックアップ鮮度のように「日時」で保存される値に使う。
 */
export function isoDateTimeDaysAgo(days) {
  return new Date(Date.now() - days * DAY_MS).toISOString();
}

/**
 * ISO 日時が画面に表示されるときの日付部分。
 * アプリの formatLastBackupDate() は UTC の ISO 文字列の先頭 10 文字を出す。
 */
export function isoDatePart(isoDateTime) {
  return new Date(isoDateTime).toISOString().slice(0, 10);
}

/** 同意済みの空状態にしてテストを開始する。 */
export async function resetStorage(page) {
  await page.evaluate(async () => {
    await new Promise((resolve) => {
      const request = indexedDB.deleteDatabase('ReceiptExpiryDB');
      request.onsuccess = request.onerror = request.onblocked = resolve;
    });
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem('receipt-expiry-ad-consent', 'granted');
  });
  await page.reload();
  await expect(page.locator('#item-count')).toHaveText('0件');
}
