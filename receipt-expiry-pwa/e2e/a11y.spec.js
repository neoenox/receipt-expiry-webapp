import { test, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { resetStorage, isoDaysFromToday } from './helpers.js';

const ICON_PATH = fileURLToPath(new URL('../public/icons/icon-192.png', import.meta.url));

/**
 * ブロッキング対象の impact。
 *
 * moderate / minor は現状ノイズ（軽微なマークアップ上の指摘）が多いため対象外とし、
 * 操作・読み上げを実際に妨げる serious / critical だけを 0 件必須にする。
 */
const BLOCKING_IMPACTS = ['serious', 'critical'];

/**
 * 既知のコントラスト Debt（この PR では修正しない）。
 *
 * `color-contrast` は serious で出るが、原因は CSS の配色（公開デザイン）にあり、
 * アプリの DOM 構造の問題ではない。このレーンの担当範囲外なので、
 * ブロッキング判定からは外しつつ件数を毎回ログに出して Debt を見える状態に保つ。
 * 修正は別対応（別 Issue）。直したら KNOWN_CONTRAST_DEBT を空にして
 * この除外を消すこと。
 */
const KNOWN_CONTRAST_DEBT = ['color-contrast'];

/** 失敗時に「どのルールがどの要素で出たか」が分かる形に整形する。 */
function formatViolations(violations) {
  return violations
    .map((violation) => {
      const targets = violation.nodes.map((node) => `      ${node.target.join(' ')}`).join('\n');
      return `    - [${violation.impact}] ${violation.id}: ${violation.help}\n${targets}`;
    })
    .join('\n');
}

/**
 * 対象画面を axe でスキャンし、serious / critical の違反が 0 件であることを検証する。
 * label は失敗メッセージ用の画面名。
 */
async function expectNoBlockingViolations(page, label) {
  const results = await new AxeBuilder({ page }).disableRules(KNOWN_CONTRAST_DEBT).analyze();
  const blocking = results.violations.filter((violation) =>
    BLOCKING_IMPACTS.includes(violation.impact),
  );
  const detail = blocking.length > 0 ? `\n${formatViolations(blocking)}` : '';
  expect(blocking, `${label} に serious / critical の axe 違反があります。${detail}`).toEqual([]);
  return results;
}

/**
 * ブロッキング対象外の既知 Debt（color-contrast）を数えてログに残す。
 * 合否には影響しない（修正は別対応）。件数が増えたことに気付けるようにするための出力。
 */
async function reportContrastDebt(page, label) {
  const results = await new AxeBuilder({ page }).withRules(KNOWN_CONTRAST_DEBT).analyze();
  const nodes = results.violations.flatMap((violation) => violation.nodes);
  if (nodes.length === 0) return 0;
  console.warn(
    `[a11y-debt] ${label}: color-contrast ${nodes.length} 件（修正は別対応）\n` +
      nodes.map((node) => `  ${node.target.join(' ')}`).join('\n'),
  );
  return nodes.length;
}

/** 在庫 1 件を手動追加する。 */
async function addItem(page, name, expiry) {
  await page.click('#add-btn');
  await page.fill('#edit-name', name);
  await page.fill('#edit-expiry', expiry);
  await page.click('#edit-form button[type="submit"]');
  await expect(page.locator('.item-name', { hasText: name })).toBeVisible();
}

/**
 * モーダルの開閉アニメーション中は opacity が補間され、axe の色コントラスト判定が
 * 実際より低い値になる（誤検知）。対象要素のサブツリーからアニメーションと半透明状態が
 * 消えるまで待ってからスキャンする。
 */
async function waitForSettled(page, selector) {
  await page.waitForFunction(
    (sel) => {
      const root = document.querySelector(sel);
      if (!root) return true;
      const nodes = [root, ...root.querySelectorAll('*')];
      const animating = nodes.some((node) =>
        node.getAnimations().some((animation) => animation.playState === 'running'),
      );
      const transparent = nodes.some((node) => Number(getComputedStyle(node).opacity) < 1);
      return !animating && !transparent;
    },
    selector,
    { timeout: 10_000, polling: 50 },
  );
}

async function scan(page, label, selector) {
  await waitForSettled(page, selector);
  await expectNoBlockingViolations(page, label);
  await reportContrastDebt(page, label);
}

test('在庫一覧に serious / critical の axe 違反がない', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);

  // 期限バッジ（余裕あり / まもなく / 期限切れ）が揃った状態を作る。
  await addItem(page, 'アクセシビリティ牛乳', isoDaysFromToday(14));
  await addItem(page, 'アクセシビリティ食パン', isoDaysFromToday(1));
  await addItem(page, 'アクセシビリティ豆腐', isoDaysFromToday(-2));
  await expect(page.locator('#item-count')).toHaveText('3件');

  await scan(page, '在庫一覧', '.app-shell');
});

test('設定モーダルに serious / critical の axe 違反がない', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);
  await addItem(page, 'アクセシビリティ牛乳', isoDaysFromToday(14));

  await page.click('#settings-btn');
  await expect(page.locator('#settings-modal')).toBeVisible();

  // タブごとに表示される DOM が変わるため、全パネルを順に開いて確認する。
  for (const tab of ['basic', 'notify', 'data', 'support']) {
    await page.click(`[data-settings-tab="${tab}"]`);
    await expect(page.locator('[data-settings-panel]:visible')).toHaveCount(1);
    await scan(page, `設定モーダル（${tab} タブ）`, '#settings-modal');
  }
});

test('画像プレビューと結果確認モーダルに serious / critical の axe 違反がない', async ({ page }) => {
  await page.goto('/');
  await resetStorage(page);

  // 解析 API はモックし、結果確認モーダルまで実際の DOM を組み立てる。
  await page.route('**/api/analyze', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        purchaseDate: isoDaysFromToday(-3),
        items: [
          { name: '牛乳', storage: 'fridge', expiryDate: isoDaysFromToday(7), quantity: '1本' },
          { name: '食パン', storage: 'pantry', expiryDate: isoDaysFromToday(3), quantity: '' },
        ],
      }),
    }),
  );

  await page.setInputFiles('#gallery-input', ICON_PATH);
  await expect(page.locator('#preview-modal')).toBeVisible();
  await scan(page, '画像プレビューモーダル', '#preview-modal');

  await page.click('#preview-confirm');
  await expect(page.locator('#result-modal')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('#result-items .result-row')).toHaveCount(2);
  await scan(page, '結果確認モーダル', '#result-modal');

  await page.click('#result-cancel');
  await expect(page.locator('#result-modal')).toBeHidden();
});
