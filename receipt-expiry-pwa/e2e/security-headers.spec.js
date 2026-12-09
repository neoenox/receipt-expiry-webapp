import { test, expect } from '@playwright/test';
import { isoDaysFromToday, resetStorage } from './helpers.js';

/**
 * webServer は SECURITY_HEADERS=1 で起動しているため、このテストは本番
 * （Cloudflare Pages の _headers / OCI の nginx）と同じ CSP の下で動く。
 * CSP 違反はコンソールにしか現れないので、違反を集めて最後に 0 件を確認する。
 */
function collectCspViolations(page) {
  const violations = [];
  page.on('console', (message) => {
    const text = message.text();
    if (/content security policy/i.test(text)) violations.push(text);
  });
  page.on('pageerror', (error) => violations.push(error.message));
  return violations;
}

test('セキュリティヘッダが付与され、CSP がアプリを壊さない', async ({ page }) => {
  const violations = collectCspViolations(page);

  const response = await page.goto('/');
  expect(response).not.toBeNull();
  const headers = response.headers();
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
  expect(headers['x-frame-options']).toBe('DENY');
  expect(headers['permissions-policy']).toBe('geolocation=(), microphone=(), camera=()');
  expect(headers['content-security-policy']).toContain("default-src 'self'");
  expect(headers['content-security-policy']).toContain("worker-src 'self'");

  // module script（/js/app.js）が実行されないと一覧が描画されない。
  await resetStorage(page);
  await page.click('#add-btn');
  await page.fill('#edit-name', 'CSPテスト牛乳');
  await page.fill('#edit-expiry', isoDaysFromToday(30));
  await page.click('#edit-form button[type="submit"]');
  await expect(page.locator('.item-name', { hasText: 'CSPテスト牛乳' })).toBeVisible();
  await expect(page.locator('#item-count')).toHaveText('1件');

  expect(violations).toEqual([]);
});

test('CSP の下で Service Worker が有効化される', async ({ page }) => {
  const violations = collectCspViolations(page);
  await page.goto('/');

  const state = await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return 'unsupported';
    const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 15_000));
    const registration = await Promise.race([navigator.serviceWorker.ready, timeout]);
    return registration?.active?.state ?? 'missing';
  });

  // worker-src 'self' が無いと登録自体が CSP に弾かれる。
  expect(['activating', 'activated']).toContain(state);
  expect(violations).toEqual([]);
});

test('CSP の下で canvas と data:/blob: の画像が使える', async ({ page }) => {
  const violations = collectCspViolations(page);
  await page.goto('/');

  const result = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 8;
    canvas.height = 8;
    canvas.getContext('2d').fillRect(0, 0, 8, 8);

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const sources = {
      data: canvas.toDataURL('image/png'),
      blob: URL.createObjectURL(blob),
    };

    const load = (src) => new Promise((resolve) => {
      const image = new Image();
      image.onload = () => resolve({ ok: true, width: image.naturalWidth });
      image.onerror = () => resolve({ ok: false, width: 0 });
      image.src = src;
    });

    const loaded = { data: await load(sources.data), blob: await load(sources.blob) };
    URL.revokeObjectURL(sources.blob);
    return loaded;
  });

  // レシート写真のプレビュー（imageProcessor.js）はこの 2 経路に依存している。
  expect(result.data.ok).toBe(true);
  expect(result.blob.ok).toBe(true);
  expect(violations).toEqual([]);
});
