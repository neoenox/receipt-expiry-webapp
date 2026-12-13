/**
 * 在庫カードのスワイプ操作で使う純粋関数と定数。
 * DOM に触れないので、しきい値の挙動をユニットテストで固定できる。
 */

/** スワイプで開いたときにカードを左へずらす量（px）。CSS の `translateX(-9rem)` と一致させる。 */
export const SWIPE_REVEAL_PX = 144;

/** 離したときに「開いた」状態にするしきい値（px）。 */
export const SWIPE_OPEN_THRESHOLD_PX = 72;

/** これ未満の移動はタップとして扱う（px）。 */
export const SWIPE_AXIS_THRESHOLD_PX = 10;

/**
 * ドラッグ中のシフト量を `-reveal 〜 0` に丸める。
 * 既に開いているカードを右へ引くと閉じる方向に動く。
 */
export function clampSwipeOffset(dx, wasOpen = false, reveal = SWIPE_REVEAL_PX) {
  const base = wasOpen ? -reveal : 0;
  const next = base + Number(dx || 0);
  return Math.min(0, Math.max(-reveal, next));
}

/** 離した位置で「開いた」状態にするか。 */
export function shouldOpenSwipe(offset, threshold = SWIPE_OPEN_THRESHOLD_PX) {
  return Number(offset) <= -threshold;
}

/**
 * 横スワイプとして扱うか。
 * 縦方向の移動が大きい場合はスクロールを優先して false を返す。
 */
export function isHorizontalSwipe(dx, dy, threshold = SWIPE_AXIS_THRESHOLD_PX) {
  const x = Math.abs(Number(dx) || 0);
  const y = Math.abs(Number(dy) || 0);
  return x >= threshold && x > y;
}
