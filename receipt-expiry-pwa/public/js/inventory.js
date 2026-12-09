import { normalizeFoodName } from './learning.js';
import { CONSUMPTION_REASONS } from './domain.js';

const SORTS = new Set(['expiry', 'name', 'createdAt', 'storage']);

/** 数量の追記で文字列が肥大化しないための上限。 */
export const MAX_QUANTITY_LENGTH = 40;
/** 「数値 + 単位」だけを加算対象にする（`1本` `1.5kg` `500ml`）。 */
const QUANTITY_PATTERN = /^(\d+(?:\.\d+)?)(.*)$/;
/** 追記の区切り。単位が揃わない数量を積み上げるときに使う。 */
const QUANTITY_JOINER = ' + ';
/** 体積として換算できる単位（キーは正規化後の表記）。基準は ml。 */
const VOLUME_FACTORS = new Map([['ml', 1], ['l', 1000]]);
/** 一括削除の理由ごとの表示名。 */
const REASON_LABELS = Object.freeze({ eaten: '食べた', discarded: '捨てた' });

/**
 * 数量の表記ゆれを吸収する。
 * 全角の英数字・全角スペースを半角にし、前後の空白を落とす。
 */
export function normalizeQuantityText(value) {
  return String(value ?? '')
    .replace(/[\uFF01-\uFF5E]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ')
    .trim();
}

/**
 * 単位の比較キー。`ml` と `mL` は同じ、`L` は体積（1000ml）として扱う。
 * それ以外は小文字化した表記だけで比較する。
 */
function unitKey(unit) {
  const lower = unit.toLowerCase();
  return VOLUME_FACTORS.has(lower) ? 'volume' : lower;
}

function parseQuantity(value) {
  const match = QUANTITY_PATTERN.exec(normalizeQuantityText(value));
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return null;
  const unit = match[2].trim();
  const lower = unit.toLowerCase();
  return {
    amount,
    unit,
    key: unitKey(unit),
    factor: VOLUME_FACTORS.get(lower) || 1,
  };
}

function formatAmount(amount) {
  // 0.1 + 0.2 のような誤差を持ち込まないように丸める。
  return String(Math.round(amount * 1000) / 1000);
}

function truncateQuantity(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

/**
 * 既存の数量と入荷した数量を1つの文字列にまとめる。
 * - 両方が「数値 + 同じ単位」→ 数値を加算して単位を保つ（`1本` + `2本` → `3本`）
 * - 体積の単位違い（`L` と `ml`）→ ml に換算して加算（`1L` + `500ml` → `1500ml`）
 * - 片方が空 → もう片方をそのまま使う
 * - 単位が違う / 数値として読めない → `existing + incoming` で追記（重複追記なし・40文字上限）
 * 大文字小文字・前後の空白・全角数字は正規化してから比較する。
 * DOMには触れないので、保存前の計算だけに使う。
 */
export function mergeQuantity(existing, incoming) {
  const current = normalizeQuantityText(existing);
  const added = normalizeQuantityText(incoming);
  if (!added) return current;
  if (!current) return added;

  const left = parseQuantity(current);
  const right = parseQuantity(added);
  if (left && right && left.key === right.key) {
    // 同じ単位表記なら元の表記を保つ（`1mL` + `2ml` → `3mL`）。
    if (left.unit.toLowerCase() === right.unit.toLowerCase()) {
      return `${formatAmount(left.amount + right.amount)}${left.unit}`;
    }
    // L と ml のような換算可能な組み合わせは小さい単位（ml）に揃える。
    const total = left.amount * left.factor + right.amount * right.factor;
    return `${formatAmount(total)}ml`;
  }

  // 同じ内容を何度も追記すると読み取り結果の再保存で増殖するため、既出ならそのまま返す。
  const parts = current.split(QUANTITY_JOINER).map((part) => part.trim());
  if (parts.includes(added)) return current;

  return truncateQuantity(`${current}${QUANTITY_JOINER}${added}`, MAX_QUANTITY_LENGTH);
}

/**
 * 一括削除の理由選択から、確認モーダルとトーストの文言を作る。純粋関数。
 * reason が不正なら createConsumption() と同じく例外にする（在庫だけ消えるのを防ぐ）。
 */
export function bulkDeleteMessage(reason, count) {
  if (!CONSUMPTION_REASONS.includes(reason)) throw new Error('記録の種別が不正です。');
  const label = REASON_LABELS[reason];
  const total = Math.max(0, Math.trunc(Number(count) || 0));
  return {
    lead: `選択した${total}件の食材を削除し、「${label}」として記録します。`,
    toast: `${total}件の食材を削除し、「${label}」として記録しました。`,
  };
}

/**
 * 解析結果の各行に、既存在庫との重複と学習済み期限との差分を注記する。
 * DOM には触れず、表示側がそのまま使えるメタデータだけを返す。
 */
export function annotateResultItems(items, { stockItems = [], hints = new Map() } = {}) {
  const stockByKey = new Map(
    (stockItems || []).map((stock) => [`${normalizeFoodName(stock.name)}|${stock.expiryDate || ''}`, stock])
  );
  return (items || []).map((item) => {
    const name = normalizeFoodName(item.name || '');
    const hint = hints instanceof Map ? hints.get(name) : null;
    const matched = name ? stockByKey.get(`${name}|${item.expiryDate || ''}`) : null;
    return {
      item,
      duplicate: Boolean(matched),
      matchedStock: matched || null,
      hint,
      hintDiffers: Boolean(hint && item.expiryDate && hint !== item.expiryDate),
      selected: !matched,
    };
  });
}

export function filterAndSortItems(items, { filter = 'all', search = '', sort = 'expiry' } = {}) {
  const keyword = String(search || '').trim().toLowerCase();
  const filtered = (items || []).filter((item) => {
    if (filter !== 'all' && item.storage !== filter) return false;
    if (!keyword) return true;
    return `${item.name || ''} ${item.quantity || ''}`.toLowerCase().includes(keyword);
  });

  const order = SORTS.has(sort) ? sort : 'expiry';
  return filtered.slice().sort((a, b) => {
    if (order === 'name') {
      const aName = String(a.name || '');
      const bName = String(b.name || '');
      return aName < bName ? -1 : (aName > bName ? 1 : 0);
    }
    if (order === 'createdAt') return (b.createdAt || 0) - (a.createdAt || 0);
    if (order === 'storage') {
      const byStorage = String(a.storage || '').localeCompare(String(b.storage || ''));
      return byStorage || String(a.expiryDate || '').localeCompare(String(b.expiryDate || ''));
    }
    return String(a.expiryDate || '').localeCompare(String(b.expiryDate || ''))
      || (a.createdAt || 0) - (b.createdAt || 0);
  });
}
