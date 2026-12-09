import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeQuantity,
  normalizeQuantityText,
  bulkDeleteMessage,
  MAX_QUANTITY_LENGTH,
} from '../public/js/inventory.js';

test('quantity units are compared after case, space, and full-width normalization', () => {
  assert.equal(mergeQuantity('1mL', '2ml'), '3mL');
  assert.equal(mergeQuantity('1ml', '2mL'), '3ml');
  assert.equal(mergeQuantity('１mL', '２ml'), '3mL');
  assert.equal(mergeQuantity(' 1ML ', ' 2ml '), '3ML');
  assert.equal(mergeQuantity('１本', '２本'), '3本');
  assert.equal(normalizeQuantityText('　１．５ｋｇ　'), '1.5kg');
});

test('liters are converted to milliliters when the units differ', () => {
  assert.equal(mergeQuantity('1L', '500ml'), '1500ml');
  assert.equal(mergeQuantity('500ml', '1L'), '1500ml');
  assert.equal(mergeQuantity('1L', '1L'), '2L');
  assert.equal(mergeQuantity('1.5L', '0.5l'), '2L');
  assert.equal(mergeQuantity('0.25L', '250mL'), '500ml');
  assert.equal(mergeQuantity('2L', '3個'), '2L + 3個');
});

test('counting units still add up and unknown units are appended once', () => {
  assert.equal(mergeQuantity('1個', '2個'), '3個');
  assert.equal(mergeQuantity('1個', '2袋'), '1個 + 2袋');
  assert.equal(mergeQuantity('1個', '適量'), '1個 + 適量');
  assert.equal(mergeQuantity('1L', '適量'), '1L + 適量');
  // 換算できない単位を繰り返し足しても増殖しない。
  let quantity = '1個 + 2袋';
  for (let i = 0; i < 3; i += 1) quantity = mergeQuantity(quantity, '2袋');
  assert.equal(quantity, '1個 + 2袋');
  assert.ok(quantity.length <= MAX_QUANTITY_LENGTH);
});

test('quantity merge never exceeds the character cap even with unit conversion', () => {
  let quantity = '1L';
  for (const incoming of ['250ml', '3袋', '4枚', '5パック', '6ケース', '7箱', '8束']) {
    quantity = mergeQuantity(quantity, incoming);
    assert.ok(quantity.length <= MAX_QUANTITY_LENGTH, `length ${quantity.length}: ${quantity}`);
  }
});

test('bulk delete message reflects the selected reason', () => {
  const discarded = bulkDeleteMessage('discarded', 2);
  assert.equal(discarded.lead, '選択した2件の食材を削除し、「捨てた」として記録します。');
  assert.equal(discarded.toast, '2件の食材を削除し、「捨てた」として記録しました。');

  const eaten = bulkDeleteMessage('eaten', 3);
  assert.equal(eaten.lead, '選択した3件の食材を削除し、「食べた」として記録します。');
  assert.equal(eaten.toast, '3件の食材を削除し、「食べた」として記録しました。');
  assert.notEqual(eaten.toast, discarded.toast);

  // 件数が壊れていても文言は数値として出す（0 件以下にはしない）。
  assert.equal(bulkDeleteMessage('eaten', -5).toast, '0件の食材を削除し、「食べた」として記録しました。');
  assert.equal(bulkDeleteMessage('eaten', undefined).lead, '選択した0件の食材を削除し、「食べた」として記録します。');
});

test('bulk delete message rejects an unknown reason before anything is deleted', () => {
  assert.throws(() => bulkDeleteMessage('unknown', 1), /記録の種別が不正です/);
  assert.throws(() => bulkDeleteMessage('', 1), /記録の種別が不正です/);
});
