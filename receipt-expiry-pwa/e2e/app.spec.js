import { test, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import {
  resetStorage,
  isoDaysFromToday,
  isoMonthDate,
  isoDateTimeDaysAgo,
  isoDatePart,
} from './helpers.js';

const ICON_PATH = fileURLToPath(new URL('../public/icons/icon-192.png', import.meta.url));

async function addItem(page, name, expiry) {
  await page.click('#add-btn');
  await page.fill('#edit-name', name);
  await page.fill('#edit-expiry', expiry);
  await page.click('#edit-form button[type="submit"]');
  await expect(page.locator('.item-name', { hasText: name })).toBeVisible();
}

test('inventory add, search, sort, consume, and backup round-trip', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);

  // 期限は「余裕あり（あとN日）」になる相対日付で作る（実行日で意味が変わらないように）。
  await addItem(page, 'テスト牛乳', isoDaysFromToday(30));
  await addItem(page, '食パン', isoDaysFromToday(10));
  await expect(page.locator('#item-count')).toHaveText('2件');

  await page.fill('#search-input', '牛乳');
  await expect(page.locator('.item-card')).toHaveCount(1);
  await expect(page.locator('.item-name')).toHaveText('テスト牛乳');
  await page.fill('#search-input', '');

  await page.selectOption('#sort-select', 'name');
  await expect(page.locator('.item-name').first()).toHaveText('テスト牛乳');

  await page.click('.item-card:has-text("食パン") .item-card-main');
  await page.click('#edit-delete');
  await expect(page.locator('#consume-item')).toContainText('食パン');
  await page.click('#consume-eaten');
  await expect(page.locator('#item-count')).toHaveText('1件');

  await page.click('#settings-btn');
  await expect(page.locator('#history-summary')).toContainText('食べた 1件');

  const downloadPromise = page.waitForEvent('download');
  await page.click('[data-settings-tab="data"]');

  await page.click('#export-backup-btn');
  await expect(page.locator('#backup-reminder')).toBeHidden();
  const download = await downloadPromise;
  const stream = await download.createReadStream();
  let text = '';
  for await (const chunk of stream) text += chunk.toString();
  const backup = JSON.parse(text);
  expect(backup.version).toBe(3);
  expect(backup.items).toHaveLength(1);
  expect(backup.history).toHaveLength(1);

  await page.keyboard.press('Escape');
  await resetStorage(page);
  await addItem(page, '一時', isoDaysFromToday(60));
  await page.click('#settings-btn');

  await page.click('[data-settings-tab="data"]');
  page.once('dialog', (dialog) => void dialog.accept());
  await page.setInputFiles('#backup-input', {
    name: 'backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(text),
  });
  await expect(page.locator('#backup-status')).toContainText('在庫1件・履歴1件');
  expect(backup.shopping).toEqual([]);
  expect(backup.settings.theme).toBeTruthy();
  await page.keyboard.press('Escape');
  await expect(page.locator('#item-count')).toHaveText('2件');
  await expect(page.locator('.item-name', { hasText: 'テスト牛乳' })).toBeVisible();
});


test('backup replacement commits all stores together and clears the analysis queue', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);
  const result = await page.evaluate(async () => {
    const db = await import('/js/db.js');
    await db.importItems([{ id: 'old-item', name: '旧データ' }]);
    await db.addConsumption({ id: 'old-history', consumedAt: Date.now(), name: '旧履歴' });
    await db.saveExpiryHint({ name: '旧ヒント', days: 4 });
    await db.addShoppingItems([{ id: 'old-shopping', name: '旧買い物' }]);
    await db.enqueueAnalysis({ id: 'old-queue', image: 'old' });

    await db.replaceAllData({
      items: [{ id: 'new-item', name: '新データ' }],
      history: [{ id: 'new-history', consumedAt: Date.now(), name: '新履歴' }],
      hints: [{ name: '新ヒント', days: 8 }],
      shopping: [{ id: 'new-shopping', name: '新買い物' }],
    });

    return {
      items: await db.getAllItems(),
      history: await db.listConsumption(),
      hints: await db.listExpiryHints(),
      shopping: await db.listShoppingItems(),
      queue: await db.listQueuedAnalyses(),
    };
  });
  expect(result.items.map((item) => item.id)).toEqual(['new-item']);
  expect(result.history.map((item) => item.id)).toEqual(['new-history']);
  expect(result.hints.map((item) => item.name)).toEqual(['新ヒント']);
  expect(result.shopping.map((item) => item.id)).toEqual(['new-shopping']);
  expect(result.queue).toEqual([]);
});

test('failed backup replacement rolls back every store and preserves the previous data', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);
  const failureName = await page.evaluate(async () => {
    const db = await import('/js/db.js');
    await db.importItems([{ id: 'old-item', name: '旧データ' }]);
    await db.addConsumption({ id: 'old-history', consumedAt: Date.now(), name: '旧履歴' });
    await db.saveExpiryHint({ name: '旧ヒント', days: 4 });
    await db.addShoppingItems([{ id: 'old-shopping', name: '旧買い物' }]);
    await db.enqueueAnalysis({ id: 'old-queue', image: 'old' });

    const originalPut = IDBObjectStore.prototype.put;
    Object.defineProperty(IDBObjectStore.prototype, 'put', {
      configurable: true,
      value(value, ...args) {
        if (this.name === 'consumptionHistory' && value?.id === 'fail-history') {
          throw new DOMException('Injected quota failure', 'QuotaExceededError');
        }
        return originalPut.call(this, value, ...args);
      },
    });
    try {
      await db.replaceAllData({
        items: [{ id: 'new-item', name: '新データ' }],
        history: [{ id: 'fail-history', consumedAt: Date.now(), name: '失敗履歴' }],
        hints: [{ name: '新ヒント', days: 8 }],
        shopping: [{ id: 'new-shopping', name: '新買い物' }],
      });
      return 'unexpected-success';
    } catch (error) {
      return error.name;
    } finally {
      Object.defineProperty(IDBObjectStore.prototype, 'put', {
        configurable: true,
        value: originalPut,
      });
    }
  });
  expect(failureName).toBe('QuotaExceededError');

  const preserved = await page.evaluate(async () => {
    const db = await import('/js/db.js');
    return {
      items: await db.getAllItems(),
      history: await db.listConsumption(),
      hints: await db.listExpiryHints(),
      shopping: await db.listShoppingItems(),
      queue: await db.listQueuedAnalyses(),
    };
  });
  expect(preserved.items.map((item) => item.id)).toEqual(['old-item']);
  expect(preserved.history.map((item) => item.id)).toEqual(['old-history']);
  expect(preserved.hints.map((item) => item.name)).toEqual(['旧ヒント']);
  expect(preserved.shopping.map((item) => item.id)).toEqual(['old-shopping']);
  expect(preserved.queue.map((item) => item.id)).toEqual(['old-queue']);
});

test('stale backup reminder appears and clears after exporting', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);
  // 30 日前のバックアップ → stale（7日以上経過）としてリマインダが出る。
  const staleBackupAt = isoDateTimeDaysAgo(30);
  const staleBackupDate = isoDatePart(staleBackupAt);
  await page.evaluate(
    (value) => localStorage.setItem('receipt-expiry-last-backup', value),
    staleBackupAt,
  );
  await page.reload();

  await page.click('#settings-btn');
  await page.click('[data-settings-tab="data"]');
  // 表示は保存した ISO 日時の日付部分。
  await expect(page.locator('#backup-reminder')).toContainText(staleBackupDate);

  const downloadPromise = page.waitForEvent('download');
  await page.click('#export-backup-btn');
  await downloadPromise;
  await expect(page.locator('#backup-reminder')).toBeHidden();
});

test('multiple items can be selected and deleted at once', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);
  // 既定の並び順は期限昇順。先頭=食パン(5日後)、中間=卵(12日後)、末尾=牛乳(30日後)になる
  // 日数を選び、「先頭と末尾を消すと中間が残る」意図を実行日に依存せず保つ。
  await addItem(page, '牛乳', isoDaysFromToday(30));
  await addItem(page, '食パン', isoDaysFromToday(5));
  await addItem(page, '卵', isoDaysFromToday(12));

  await page.click('#select-mode-btn');
  await expect(page.locator('#bulk-actions')).toBeVisible();
  await expect(page.locator('.item-select')).toHaveCount(3);

  await page.locator('.item-card').nth(0).click();
  await page.locator('.item-card').nth(2).click();
  await expect(page.locator('.item-select input:checked')).toHaveCount(2);

  await page.click('#bulk-delete-btn');
  // 理由選択モーダルでキャンセルすると在庫は残る。
  await expect(page.locator('#bulk-delete-modal')).toBeVisible();
  await page.click('#bulk-delete-cancel');
  await expect(page.locator('#bulk-delete-modal')).toBeHidden();
  await expect(page.locator('#item-count')).toHaveText('3件');

  await page.click('#bulk-delete-btn');
  await expect(page.locator('#bulk-delete-lead')).toContainText('2件');
  await page.click('#bulk-delete-discarded');
  await expect(page.locator('#item-count')).toHaveText('1件');
  await expect(page.locator('.item-name')).toHaveText('卵');
  await expect(page.locator('#bulk-actions')).toBeHidden();
  // 一括削除も履歴に残る（捨てた扱い）。
  await expect(page.locator('#history-summary')).toContainText('捨てた 2件');
});

test('bulk delete can record the selected items as eaten', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);
  await addItem(page, 'ヨーグルト', isoDaysFromToday(3));
  await addItem(page, '納豆', isoDaysFromToday(4));

  await page.click('#select-mode-btn');
  for (let index = 0; index < 2; index += 1) {
    await page.locator('.item-card').nth(index).click();
  }
  await expect(page.locator('.item-select input:checked')).toHaveCount(2);

  await page.click('#bulk-delete-btn');
  await expect(page.locator('#bulk-delete-modal')).toBeVisible();
  await page.click('#bulk-delete-eaten');

  await expect(page.locator('#bulk-delete-modal')).toBeHidden();
  await expect(page.locator('#item-count')).toHaveText('0件');
  await expect(page.locator('#toast')).toContainText('食べた');
  await expect(page.locator('#history-summary')).toContainText('食べた 2件');
  await expect(page.locator('#history-summary')).toContainText('捨てた 0件');
});

test('offline analysis is queued and retried after reconnection', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);

  // ネットワーク切断を明示的に注入し、ローカルサーバーが生きていても
  // 解析リクエストが確実に失敗するようにする。
  await page.route('**/api/analyze', (route) => route.abort('internetdisconnected'));
  await page.context().setOffline(true);
  await page.setInputFiles('#gallery-input', ICON_PATH);

  await expect(page.locator('#preview-modal')).toBeVisible();
  await page.click('#preview-confirm');
  await expect(page.locator('#toast')).toContainText('接続が戻ったら読み取ります');

  await page.click('#settings-btn');

  await page.click('[data-settings-tab="notify"]');
  await expect(page.locator('#queue-status')).toContainText('まだ読み取っていないレシート: 1件');
  await expect(page.locator('.queue-row')).toHaveCount(1);

  await page.unroute('**/api/analyze');
  await page.route('**/api/analyze', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      purchaseDate: isoDaysFromToday(-3),
      items: [{ name: 'キュー牛乳', storage: 'fridge', expiryDate: isoDaysFromToday(7), quantity: '' }],
    }),
  }));
  await page.context().setOffline(false);
  await expect(page.locator('#result-modal')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('#result-items .field-name')).toHaveValue('キュー牛乳');

  await page.keyboard.press('Escape');

  await expect(page.locator('#queue-status')).toContainText('読み取っていないレシートはありません');
});


test('BYOK key is validated before it is stored', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);
  await page.route('**/api/validate-key', (route) => route.fulfill({
    status: 400,
    contentType: 'application/json',
    body: JSON.stringify({ error: { code: 'INVALID_KEY' } }),
  }));
  await page.click('#settings-btn');

  await page.click('[data-settings-tab="data"]');

  expect(await page.locator('[data-settings-panel]:visible').count()).toBe(1);
  await page.fill('#api-key-input', 'bad-key');
  await page.click('#save-api-key');
  await expect(page.locator('#api-key-status')).toContainText('無効です');
  expect(await page.evaluate(() => localStorage.getItem('receipt-expiry-gemini-key'))).toBeNull();

  await page.unroute('**/api/validate-key');
  await page.route('**/api/validate-key', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true }),
  }));
  await page.fill('#api-key-input', 'valid-key');
  await page.click('#save-api-key');
  await expect(page.locator('#api-key-status')).toContainText('このセッションでのみ使用');
  expect(await page.evaluate(() => localStorage.getItem('receipt-expiry-gemini-key'))).toBeNull();
  await page.reload();
  await page.click('#settings-btn');
  await page.click('[data-settings-tab="data"]');
  await expect(page.locator('#api-key-status')).toContainText('共通キーで読み取ります');
});

test('BYOK key can be kept for the tab when requested', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);
  await page.route('**/api/validate-key', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true }),
  }));
  await page.click('#settings-btn');
  await page.click('[data-settings-tab="data"]');
  await page.check('#save-api-key-session');
  await page.fill('#api-key-input', 'kept-key');
  await page.click('#save-api-key');
  await expect(page.locator('#api-key-status')).toContainText('このタブを閉じるまで保持');

  await page.reload();
  await page.click('#settings-btn');
  await page.click('[data-settings-tab="data"]');
  await expect(page.locator('#api-key-status')).toContainText('このタブを閉じるまで保持');
  expect(await page.evaluate(() => localStorage.getItem('receipt-expiry-gemini-key'))).toBeNull();
});

test('dark mode changes the page background', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  await resetStorage(page);
  const background = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(background).not.toBe('rgb(243, 246, 245)');
});

test('notification opt-in succeeds with a subscribed push manager', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(Notification, 'permission', { get: () => 'granted' });
    Notification.requestPermission = async () => 'granted';
    const subscription = {
      endpoint: 'https://example.test/e2e',
      keys: { p256dh: 'AAA', auth: 'BBB' },
      toJSON() { return { endpoint: this.endpoint, keys: this.keys }; },
      unsubscribe: async () => true,
    };
    PushManager.prototype.subscribe = async () => subscription;
    // 実際のブラウザと同じく、subscribe 後は getSubscription が購読を返す。
    PushManager.prototype.getSubscription = async () => subscription;
  });
  await page.goto('/');
  await resetStorage(page);
  const milkExpiry = isoDaysFromToday(30);
  await addItem(page, '牛乳', milkExpiry);

  // 実 API（OCI サーバー）の push ルートを使い、購読が保存されることを確認する。
  const subscribeRequests = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/push/subscribe') && request.method() === 'POST') {
      subscribeRequests.push(JSON.parse(request.postData() || '{}'));
    }
  });

  await page.click('#settings-btn');
  await page.click('[data-settings-tab="notify"]');
  await page.click('#notify-enable-btn');
  await expect(page.locator('#notify-status')).toContainText('リマインダ通知は有効です');
  await expect.poll(() => subscribeRequests.length).toBeGreaterThan(0);
  expect(subscribeRequests[0].subscription.endpoint).toBe('https://example.test/e2e');
  expect(subscribeRequests[0].expiryDates).toContain(milkExpiry);

  await page.selectOption('#notify-hour', '8');
  await expect(page.locator('#notify-status')).toContainText('08:00');
  // syncPushReminder は直前の同期が進行中だと時刻変更をスキップするため、
  // 時刻が反映されたリクエストが飛ぶまで値を切り替えて再試行する。
  await expect.poll(async () => {
    if (!subscribeRequests.some((body) => body.notifyHour === 8)) {
      await page.selectOption('#notify-hour', '7');
      await page.selectOption('#notify-hour', '8');
    }
    return subscribeRequests.some((body) => body.notifyHour === 8);
  }, { timeout: 10_000 }).toBe(true);
});


test('notify status warns when a push subscription is gone (410 from subscribe API)', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(Notification, 'permission', { get: () => 'granted' });
    Notification.requestPermission = async () => 'granted';
    const subscription = {
      endpoint: 'https://example.test/e2e-gone',
      keys: { p256dh: 'AAA', auth: 'BBB' },
      toJSON() { return { endpoint: this.endpoint, keys: this.keys }; },
      unsubscribe: async () => true,
    };
    PushManager.prototype.getSubscription = async () => subscription;
  });
  await page.goto('/');
  await resetStorage(page);

  await page.route('**/api/push/subscribe', (route) => route.fulfill({
    status: 410,
    contentType: 'application/json',
    body: JSON.stringify({ error: { code: 'SUBSCRIPTION_GONE' } }),
  }));

  await page.click('#settings-btn');
  await page.click('[data-settings-tab="notify"]');
  // 410 が実際に返るのを待つ。同期が進行中で 1 回目が吸収された場合でも、
  // やり直しの POST をここで確実に捕捉する（テキスト不一致ではなく原因が分かる形で落とす）。
  const gone = page.waitForResponse(
    (response) => response.url().includes('/api/push/subscribe') && response.status() === 410,
    { timeout: 10_000 },
  );
  await page.click('#notify-enable-btn');
  await gone;
  await expect(page.locator('#notify-status')).toContainText('通知を一度無効にしてから有効にしてください');
  await page.click('#settings-close');
  await page.click('#settings-btn');
  await page.click('[data-settings-tab="notify"]');
  await expect(page.locator('#notify-status')).toContainText('通知を一度無効にしてから有効にしてください');
});

test('test notification button reports success and configuration errors', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(Notification, 'permission', { get: () => 'granted' });
    Notification.requestPermission = async () => 'granted';
    const subscription = {
      endpoint: 'https://example.test/e2e-test-notify',
      keys: { p256dh: 'AAA', auth: 'BBB' },
      toJSON() { return { endpoint: this.endpoint, keys: this.keys }; },
      unsubscribe: async () => true,
    };
    PushManager.prototype.getSubscription = async () => subscription;
  });
  await page.goto('/');
  await resetStorage(page);
  await addItem(page, 'テスト牛乳', isoDaysFromToday(2));

  const testRequests = [];
  await page.route('**/api/push/test', async (route) => {
    testRequests.push(route.request().postDataJSON());
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true }),
    });
  });

  await page.click('#settings-btn');
  await page.click('[data-settings-tab="notify"]');
  await page.click('#notify-enable-btn');
  await expect(page.locator('#notify-status')).toContainText('リマインダ通知は有効です');

  await expect(page.locator('#notify-test-btn')).toBeVisible();
  await page.click('#notify-test-btn');
  await expect(page.locator('#notify-status')).toContainText('テスト通知を送信しました');
  await expect.poll(() => testRequests.length).toBe(1);
  expect(testRequests[0].subscription.endpoint).toBe('https://example.test/e2e-test-notify');
  expect(testRequests[0].daysUntil).toBe(2);

  // サーバー側の VAPID 鍵が未設定（#110）でも、黙って何も起きずにはしない。
  await page.unroute('**/api/push/test');
  await page.route('**/api/push/test', (route) => route.fulfill({
    status: 503,
    contentType: 'application/json',
    body: JSON.stringify({ error: { code: 'VAPID_NOT_CONFIGURED' } }),
  }));
  await page.click('#notify-test-btn');
  await expect(page.locator('#notify-status')).toContainText('サーバー側の通知鍵が未設定です');

  // 購読が見つからない場合も操作を案内する。
  await page.unroute('**/api/push/test');
  await page.route('**/api/push/test', (route) => route.fulfill({
    status: 410,
    contentType: 'application/json',
    body: JSON.stringify({ error: { code: 'SUBSCRIPTION_GONE' } }),
  }));
  await page.click('#notify-test-btn');
  await expect(page.locator('#notify-status')).toContainText('通知を一度無効にしてから有効にしてください');
});

test('test notification button explains when there is no subscription', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);

  await page.click('#settings-btn');
  await page.click('[data-settings-tab="notify"]');
  await page.click('#notify-test-btn');
  await expect(page.locator('#notify-status')).toContainText('先に「通知を有効にする」を押してください');
});

test('notify status warns when getSubscription returns null after enabling', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(Notification, 'permission', { get: () => 'granted' });
    Notification.requestPermission = async () => 'granted';
    const subscription = {
      endpoint: 'https://example.test/e2e-null',
      keys: { p256dh: 'AAA', auth: 'BBB' },
      toJSON() { return { endpoint: this.endpoint, keys: this.keys }; },
      unsubscribe: async () => true,
    };
    window.__subscriptionExists = true;
    PushManager.prototype.getSubscription = async () => (window.__subscriptionExists ? subscription : null);
    const originalUnsubscribe = subscription.unsubscribe.bind(subscription);
    subscription.unsubscribe = async () => {
      window.__subscriptionExists = false;
      return originalUnsubscribe();
    };
  });
  await page.goto('/');
  await resetStorage(page);

  await page.click('#settings-btn');
  await page.click('[data-settings-tab="notify"]');
  await page.click('#notify-enable-btn');
  await expect(page.locator('#notify-status')).toContainText('リマインダ通知は有効です');

  // ブラウザ側の購読が消えた状態を再現し、設定を開き直す。
  // addInitScript はリロード時に再実行されるため、フラグはページ側のグローバルに置いて維持する。
  await page.reload();
  await page.evaluate(() => { window.__subscriptionExists = false; });
  await page.click('#settings-btn');
  await page.click('[data-settings-tab="notify"]');
  await expect(page.locator('#notify-status')).toContainText('通知を一度無効にしてから有効にしてください');
});

test('multiple receipts are previewed and merged into one result', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);
  await page.route('**/api/analyze', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      purchaseDate: isoDaysFromToday(-3),
      items: [{ name: '牛乳', storage: 'fridge', expiryDate: isoDaysFromToday(7), quantity: '' }],
    }),
  }));

  await page.setInputFiles('#gallery-input', [ICON_PATH, ICON_PATH]);
  await expect(page.locator('#preview-progress')).toHaveText('1/2');
  await page.click('#preview-confirm');
  await expect(page.locator('#preview-progress')).toHaveText('2/2');
  await page.click('#preview-confirm');
  await expect(page.locator('#result-items .result-row')).toHaveCount(2);
});

test('preview rotation and crop sliders update the canvas', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);
  await page.setInputFiles('#gallery-input', ICON_PATH);
  await expect(page.locator('#preview-modal')).toBeVisible();

  const before = await page.evaluate(() => document.querySelector('#preview-image').toDataURL());
  await page.click('#preview-rotate');
  await expect.poll(() => page.evaluate(() => document.querySelector('#preview-image').toDataURL()))
    .not.toBe(before);

  const rotated = await page.evaluate(() => document.querySelector('#preview-image').toDataURL());
  await page.locator('#crop-left').fill('20');
  await expect.poll(() => page.evaluate(() => document.querySelector('#preview-image').toDataURL()))
    .not.toBe(rotated);
});

test('duplicate results are unselected and only selected rows are saved', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);
  // 重複判定は「食材名 + 期限日」なので、在庫と解析結果で同じ期限日を使う。
  const milkExpiry = isoDaysFromToday(7);
  await addItem(page, '牛乳', milkExpiry);

  await page.route('**/api/analyze', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      purchaseDate: isoDaysFromToday(-3),
      items: [
        { name: '牛乳', storage: 'fridge', expiryDate: milkExpiry, quantity: '' },
        { name: 'パン', storage: 'pantry', expiryDate: isoDaysFromToday(3), quantity: '' },
      ],
    }),
  }));

  await page.setInputFiles('#gallery-input', ICON_PATH);
  await page.click('#preview-confirm');

  const rows = page.locator('#result-items .result-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).locator('.row-notice')).toContainText('在庫に同じ食材');
  await expect(rows.nth(0).locator('.field-selected')).not.toBeChecked();
  await expect(rows.nth(1).locator('.field-selected')).toBeChecked();
  await expect(page.locator('#result-summary')).toContainText('2件中 1件を登録します');

  await page.click('#result-save');
  await expect(page.locator('#item-count')).toHaveText('2件');
  await expect(page.locator('.item-name', { hasText: 'パン' })).toBeVisible();
});

test('selecting a duplicate result adds to the existing quantity', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);
  // 在庫と同じ期限日を解析結果に返すと重複扱いになる。
  const milkExpiry = isoDaysFromToday(7);
  await addItem(page, '牛乳', milkExpiry);
  await page.click('.item-card-main');
  await page.fill('#edit-quantity', '2本');
  await page.click('#edit-form button[type="submit"]');

  await page.route('**/api/analyze', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      purchaseDate: isoDaysFromToday(-3),
      items: [{ name: '牛乳', storage: 'fridge', expiryDate: milkExpiry, quantity: '1本' }],
    }),
  }));

  await page.setInputFiles('#gallery-input', ICON_PATH);
  await page.click('#preview-confirm');
  const row = page.locator('#result-items .result-row');
  await expect(row.locator('.field-selected')).not.toBeChecked();
  await row.locator('.field-selected').check();
  await page.click('#result-save');

  await expect(page.locator('#item-count')).toHaveText('1件');
  await expect(page.locator('.item-quantity')).toHaveText('3本');
});

test('multiple result rows that match the same stock sum into one value', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);
  const milkExpiry = isoDaysFromToday(7);
  await addItem(page, '牛乳', milkExpiry);
  await page.click('.item-card-main');
  await page.fill('#edit-quantity', '2本');
  await page.click('#edit-form button[type="submit"]');

  await page.route('**/api/analyze', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      purchaseDate: isoDaysFromToday(-3),
      items: [
        { name: '牛乳', storage: 'fridge', expiryDate: milkExpiry, quantity: '1本' },
        { name: '牛乳', storage: 'fridge', expiryDate: milkExpiry, quantity: '2本' },
      ],
    }),
  }));

  await page.setInputFiles('#gallery-input', ICON_PATH);
  await page.click('#preview-confirm');
  const rows = page.locator('#result-items .result-row');
  await expect(rows).toHaveCount(2);
  for (const row of await rows.all()) await row.locator('.field-selected').check();
  await page.click('#result-save');

  await expect(page.locator('#item-count')).toHaveText('1件');
  await expect(page.locator('.item-quantity')).toHaveText('5本');
});

test('shopping list suggestions come from consumed items', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);
  await addItem(page, '牛乳', isoDaysFromToday(30));
  await page.click('.item-card-main');
  await page.click('#edit-delete');
  await page.click('#consume-eaten');
  await expect(page.locator('#item-count')).toHaveText('0件');

  await page.click('#shopping-btn');
  await expect(page.locator('#shopping-suggestions')).toContainText('牛乳');
  await page.click('#shopping-suggestions button');
  await expect(page.locator('#shopping-items')).toContainText('牛乳');
  await page.click('#shopping-items button[data-add]');
  await page.click('#shopping-close');
  await expect(page.locator('.item-name')).toHaveText('牛乳');
  await expect(page.locator('.item-card')).toContainText('冷蔵');
});

test('calendar view groups items by expiry date and advances one month per click', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);
  // カレンダーは当月を初期表示するので、どの月でも 5 日は存在する当月 5 日を使う。
  await addItem(page, '牛乳', isoMonthDate(0, 5));
  await page.click('#view-toggle');
  await expect(page.locator('#calendar-view')).toBeVisible();
  await expect(page.locator('#calendar-view')).toContainText('牛乳');

  const label = page.locator('#calendar-view .calendar-header strong');
  const before = await label.textContent();
  await page.locator('[data-calendar="next"]').click();
  const after = await label.textContent();
  const [year, month] = before.match(/(\d+)年 (\d+)月/).slice(1).map(Number);
  const expectedMonth = month === 12 ? 1 : month + 1;
  const expectedYear = month === 12 ? year + 1 : year;
  expect(after).toBe(`${expectedYear}年 ${expectedMonth}月`);

  await page.click('#view-toggle');
  await expect(page.locator('#item-list')).toBeVisible();
});


test('support tab exposes sponsor link and ad status', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);
  await page.click('#settings-btn');
  await page.click('[data-settings-tab="support"]');
  await expect(page.locator('#support-link')).toHaveAttribute('href', 'https://github.com/sponsors/neoenox');
  await expect(page.locator('#ad-status')).toContainText('広告');
});


test('ad consent is required before ads load', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.removeItem('receipt-expiry-ad-consent'));
  await page.reload();
  await expect(page.locator('#ad-consent')).toBeVisible();
  await page.click('#ad-consent-decline');
  await expect(page.locator('#ad-consent')).toBeHidden();
  await expect(page.locator('#ad-status')).toContainText('無効');
});

test('swiping a card left reveals actions and records the reason', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);
  await addItem(page, 'スワイプ牛乳', isoDaysFromToday(3));

  const card = page.locator('.item-card', { hasText: 'スワイプ牛乳' });
  await expect(card).toBeVisible();
  const box = await card.boundingBox();

  // 左へスワイプ（マウスでも pointer イベントで同じ経路を通る）。
  await page.mouse.move(box.x + box.width - 24, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 160, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();

  await expect(card).toHaveClass(/is-swiped/);
  await expect(card.locator('.swipe-action.is-eaten')).toBeVisible();

  // 開いた状態でカード本体を押しても編集モーダルは開かず、閉じるだけ。
  await card.locator('.item-card-main').click();
  await expect(card).not.toHaveClass(/is-swiped/);
  await expect(page.locator('#edit-modal')).toHaveClass(/hidden/);

  // もう一度スワイプして「捨てた」を押す。
  await page.mouse.move(box.x + box.width - 24, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 160, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(card).toHaveClass(/is-swiped/, { timeout: 5000 });
  await expect(card.locator('.swipe-action.is-discarded')).toBeVisible();
  await card.locator('.swipe-action.is-discarded').click({ timeout: 5000 });

  await expect(page.locator('.item-card', { hasText: 'スワイプ牛乳' })).toHaveCount(0);
  await page.click('#settings-btn');
  await expect(page.locator('#history-summary')).toContainText('捨てた 1件');
  await page.click('#settings-close');
});

test('a short tap does not open the swipe actions', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);
  await addItem(page, 'タップ卵', isoDaysFromToday(5));

  const card = page.locator('.item-card', { hasText: 'タップ卵' });
  const box = await card.boundingBox();
  await page.mouse.move(box.x + box.width - 40, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 46, box.y + box.height / 2, { steps: 2 });
  await page.mouse.up();

  await expect(card).not.toHaveClass(/is-swiped/);
  await expect(page.locator('#edit-modal')).toHaveClass(/hidden/);
});
