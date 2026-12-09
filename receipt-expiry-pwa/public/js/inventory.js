import { normalizeFoodName } from './learning.js';

const SORTS = new Set(['expiry', 'name', 'createdAt', 'storage']);

/** 数量の追記で文字列が肥大化しないための上限。 */
export const MAX_QUANTITY_LENGTH = 40;
/** 「数値 + 単位」だけを加算対象にする（`1本` `1.5kg` `500ml`）。 */
const QUANTITY_PATTERN = /^(\d+(?:\.\d+)?)(.*)$/;
/** 追記の区切り。単位が揃わない数量を積み上げるときに使う。 */
const QUANTITY_JOINER = ' + ';

function parseQuantity(value) {
  const match = QUANTITY_PATTERN.exec(value);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return null;
  return { amount, unit: match[2].trim() };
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
 * - 片方が空 → もう片方をそのまま使う
 * - 単位が違う / 数値として読めない → `existing + incoming` で追記（重複追記なし・40文字上限）
 * DOMには触れないので、保存前の計算だけに使う。
 */
export function mergeQuantity(existing, incoming) {
  const current = String(existing ?? '').trim();
  const added = String(incoming ?? '').trim();
  if (!added) return current;
  if (!current) return added;

  const left = parseQuantity(current);
  const right = parseQuantity(added);
  if (left && right && left.unit === right.unit) {
    return `${formatAmount(left.amount + right.amount)}${left.unit}`;
  }

  // 同じ内容を何度も追記すると読み取り結果の再保存で増殖するため、既出ならそのまま返す。
  const parts = current.split(QUANTITY_JOINER).map((part) => part.trim());
  if (parts.includes(added)) return current;

  return truncateQuantity(`${current}${QUANTITY_JOINER}${added}`, MAX_QUANTITY_LENGTH);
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
