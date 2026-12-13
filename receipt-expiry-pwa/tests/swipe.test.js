import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SWIPE_AXIS_THRESHOLD_PX,
  SWIPE_OPEN_THRESHOLD_PX,
  SWIPE_REVEAL_PX,
  clampSwipeOffset,
  isHorizontalSwipe,
  shouldOpenSwipe,
} from '../public/js/swipe.js';

test('clampSwipeOffset keeps the card between closed and fully revealed', () => {
  assert.equal(clampSwipeOffset(0), 0);
  assert.equal(clampSwipeOffset(-40), -40);
  assert.equal(clampSwipeOffset(-9999), -SWIPE_REVEAL_PX, 'reveal を超えて開かない');
  assert.equal(clampSwipeOffset(50), 0, '右方向へは動かない');
  assert.equal(clampSwipeOffset(-9999, true), -SWIPE_REVEAL_PX, '開いた状態からさらに左へ引いても上限');
  assert.equal(clampSwipeOffset(200, true), 0, '開いた状態から右へ引くと閉じる方向へ戻る');
});

test('shouldOpenSwipe uses the threshold symmetrically', () => {
  assert.equal(shouldOpenSwipe(-SWIPE_OPEN_THRESHOLD_PX - 1), true);
  assert.equal(shouldOpenSwipe(-SWIPE_OPEN_THRESHOLD_PX), true);
  assert.equal(shouldOpenSwipe(-SWIPE_OPEN_THRESHOLD_PX + 1), false);
  assert.equal(shouldOpenSwipe(0), false);
});

test('isHorizontalSwipe prefers vertical scrolling', () => {
  assert.equal(isHorizontalSwipe(SWIPE_AXIS_THRESHOLD_PX + 5, 0), true);
  assert.equal(isHorizontalSwipe(-30, 4), true);
  assert.equal(isHorizontalSwipe(4, 40), false, '縦スクロール中は反応しない');
  assert.equal(isHorizontalSwipe(2, 1), false, 'タップは無視する');
  assert.equal(isHorizontalSwipe(20, 21), false, '斜めはスクロール優先');
});

test('thresholds stay in a usable range for phone widths', () => {
  assert.ok(SWIPE_REVEAL_PX >= 2 * 64, 'ボタン2つ分の幅がある');
  assert.ok(SWIPE_OPEN_THRESHOLD_PX < SWIPE_REVEAL_PX, '少し引けば開く');
  assert.ok(SWIPE_OPEN_THRESHOLD_PX > SWIPE_AXIS_THRESHOLD_PX, 'タップと区別できる');
});
