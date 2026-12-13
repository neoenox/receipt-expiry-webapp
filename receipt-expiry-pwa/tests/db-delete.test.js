import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * 一括削除が「在庫削除 + 履歴追加」を1トランザクションで行うことを検証する。
 * node には IndexedDB が無いため、db.js が実際に使う API だけを持つ最小の代替を用意する。
 * トランザクションは書き込みをステージング用のコピーに対して行い、complete で確定、
 * abort で破棄する（rollback の再現）。
 */
function createFakeIndexedDB({ onPut } = {}) {
  const databases = new Map();

  class FakeStore {
    constructor(name, keyPath = 'id') {
      this.name = name;
      this.keyPath = keyPath;
      this.records = new Map();
      this.indexes = new Set();
      this.indexNames = { contains: (indexName) => this.indexes.has(indexName) };
    }

    clone() {
      const copy = new FakeStore(this.name, this.keyPath);
      copy.records = new Map([...this.records].map(([key, value]) => [key, structuredClone(value)]));
      copy.indexes = new Set(this.indexes);
      return copy;
    }

    createIndex(name) {
      this.indexes.add(name);
    }

    index() {
      return { getAll: () => this.getAll() };
    }

    put(value) {
      onPut?.(this.name, value);
      this.records.set(value[this.keyPath], structuredClone(value));
    }

    delete(key) {
      this.records.delete(key);
    }

    clear() {
      this.records.clear();
    }

    getAll() {
      const request = { result: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        request.result = [...this.records.values()].map((value) => structuredClone(value));
        request.onsuccess?.();
      });
      return request;
    }
  }

  class FakeTransaction {
    constructor(db, storeNames, mode) {
      this.db = db;
      this.mode = mode;
      this.settled = false;
      this.error = null;
      this.oncomplete = null;
      this.onerror = null;
      this.onabort = null;
      this.staging = new Map(storeNames.map((name) => [name, db.stores.get(name).clone()]));
      // 完了判定は各リクエストのコールバックより後に回す。
      setTimeout(() => this.commit(), 0);
    }

    objectStore(name) {
      const store = this.staging.get(name);
      if (!store) throw new Error(`store not found: ${name}`);
      return store;
    }

    abort() {
      if (this.settled) return;
      this.settled = true;
      this.error = new Error('transaction aborted');
      queueMicrotask(() => this.onabort?.());
    }

    commit() {
      if (this.settled) return;
      this.settled = true;
      for (const [name, store] of this.staging) this.db.stores.set(name, store);
      this.oncomplete?.();
    }
  }

  class FakeDB {
    constructor(name) {
      this.name = name;
      this.stores = new Map();
      this.onversionchange = null;
      this.objectStoreNames = { contains: (storeName) => this.stores.has(storeName) };
    }

    createObjectStore(name, options = {}) {
      const store = new FakeStore(name, options.keyPath || 'id');
      this.stores.set(name, store);
      return store;
    }

    close() {}

    transaction(storeNames, mode = 'readonly') {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      for (const name of names) {
        if (!this.stores.has(name)) throw new Error(`store not found: ${name}`);
      }
      return new FakeTransaction(this, names, mode);
    }
  }

  return {
    open(name) {
      const request = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, transaction: null };
      setTimeout(() => {
        let db = databases.get(name);
        const isNew = !db;
        if (isNew) {
          db = new FakeDB(name);
          databases.set(name, db);
        }
        request.result = db;
        request.transaction = { objectStore: (storeName) => db.stores.get(storeName) };
        if (isNew) request.onupgradeneeded?.();
        request.onsuccess?.();
      }, 0);
      return request;
    },
  };
}

const FAILING_NAME = '書き込み失敗する食材';

globalThis.indexedDB = createFakeIndexedDB({
  onPut: (storeName, value) => {
    if (storeName === 'consumptionHistory' && value.name === FAILING_NAME) {
      throw new Error('write failed');
    }
  },
});

const { deleteItemsWithHistory, importItems, getAllItems, listConsumption } = await import('../public/js/db.js');

const item = (id, name) => ({ id, name, storage: 'fridge', expiryDate: '2026-12-01', quantity: '1本' });

async function namesInStock() {
  return (await getAllItems()).map((entry) => entry.name);
}

test('bulk delete removes items and records a discarded history entry per item', async () => {
  const items = [item('bulk-milk', '一括牛乳'), item('bulk-bread', '一括食パン')];
  await importItems(items);

  const entries = await deleteItemsWithHistory(items, 'discarded');

  const stock = await namesInStock();
  assert.equal(stock.includes('一括牛乳'), false);
  assert.equal(stock.includes('一括食パン'), false);

  const history = (await listConsumption()).filter((entry) => entry.name.startsWith('一括'));
  assert.deepEqual(history.map((entry) => entry.name).sort(), ['一括牛乳', '一括食パン'].sort());
  assert.ok(history.every((entry) => entry.reason === 'discarded'));
  assert.ok(history.every((entry) => typeof entry.id === 'string' && entry.id.length > 0));
  assert.equal(new Set(history.map((entry) => entry.id)).size, 2);
  assert.deepEqual(entries.map((entry) => entry.id).sort(), history.map((entry) => entry.id).sort());
  assert.ok(history.every((entry) => entry.consumedAt > 0));
});

test('a failing history write aborts the whole transaction and keeps the items', async () => {
  const items = [item('fail-target', FAILING_NAME), item('fail-keep', '巻き添え回避')];
  await importItems(items);

  await assert.rejects(() => deleteItemsWithHistory(items, 'discarded'), /write failed/);

  const stock = await namesInStock();
  assert.equal(stock.includes(FAILING_NAME), true);
  assert.equal(stock.includes('巻き添え回避'), true);
  const history = (await listConsumption()).filter((entry) => entry.name === FAILING_NAME);
  assert.equal(history.length, 0);
});

test('invalid items reject before anything is deleted', async () => {
  await importItems([item('invalid-target', '不正対象')]);

  await assert.rejects(() => deleteItemsWithHistory([{ id: 'invalid-target' }], 'discarded'), /食材情報が不正/);

  assert.equal((await namesInStock()).includes('不正対象'), true);
  assert.equal((await listConsumption()).filter((entry) => entry.name === '不正対象').length, 0);
});

test('an empty selection resolves without touching the database', async () => {
  await importItems([item('empty-target', '空選択の食材')]);
  assert.deepEqual(await deleteItemsWithHistory([], 'discarded'), []);
  assert.equal((await namesInStock()).includes('空選択の食材'), true);
});

/* ---------- 個別（1件）の「食べた／捨てた」 ---------- */

test('a single item consume deletes the item and records history together', async () => {
  const target = item('single-eaten', '個別牛乳');
  await importItems([target, item('single-keep', '個別残す')]);

  const entries = await deleteItemsWithHistory([target], 'eaten');

  assert.equal(entries.length, 1);
  assert.equal(entries[0].reason, 'eaten');

  const stock = await namesInStock();
  assert.equal(stock.includes('個別牛乳'), false);
  assert.equal(stock.includes('個別残す'), true);

  const history = (await listConsumption()).filter((entry) => entry.name === '個別牛乳');
  assert.equal(history.length, 1);
  assert.equal(history[0].reason, 'eaten');
  assert.equal(history[0].id, entries[0].id);
  assert.ok(history[0].consumedAt > 0);
});

test('a failing history write keeps a single item in stock and adds no history', async () => {
  await importItems([item('single-fail', FAILING_NAME)]);

  await assert.rejects(() => deleteItemsWithHistory([item('single-fail', FAILING_NAME)], 'eaten'), /write failed/);

  assert.equal((await namesInStock()).includes(FAILING_NAME), true);
  assert.equal((await listConsumption()).filter((entry) => entry.name === FAILING_NAME).length, 0);
});

test('the individual consume flow uses the single-transaction delete', () => {
  const source = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');

  // finishConsume は共通処理に委譲し、スワイプ操作と同じ経路を通る。
  const consumeStart = source.indexOf('async function finishConsume');
  assert.ok(consumeStart >= 0, 'finishConsume が見つからない');
  const consumeBody = source.slice(consumeStart, source.indexOf('\n}', consumeStart));
  assert.match(consumeBody, /await recordConsumption\(item, reason\)/);

  // 実際の削除は recordConsumption の中で単一トランザクションで行う。
  const recordStart = source.indexOf('async function recordConsumption');
  assert.ok(recordStart >= 0, 'recordConsumption が見つからない');
  const recordBody = source.slice(recordStart, source.indexOf('\n}', recordStart));
  assert.match(recordBody, /await deleteItemsWithHistory\(\[item\], reason\)/);
  // 別トランザクションの組み合わせに戻ると、履歴だけ残って在庫が残る。
  assert.doesNotMatch(recordBody, /await addConsumption\(/);
  assert.doesNotMatch(recordBody, /await deleteItem\(/);
});
