import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * 解析結果の保存（新規追加 + 既存マージ）が `food_items` の単一トランザクションで
 * 行われることを検証する。
 * node には IndexedDB が無いため、db.js が実際に使う API だけを持つ最小の代替を用意する。
 * トランザクションは書き込みをステージング用のコピーに対して行い、complete で確定、
 * abort で破棄する（rollback の再現）。
 * `controls.failAtPut` に件数を入れると、その回の put で例外を投げて途中失敗を再現できる。
 */
function createFakeIndexedDB(controls) {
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
      controls.puts += 1;
      if (controls.failAtPut !== null && controls.puts === controls.failAtPut) {
        throw new Error('write failed');
      }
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

const controls = { puts: 0, failAtPut: null };
globalThis.indexedDB = createFakeIndexedDB(controls);

const { saveAnalysisResult, importItems, getAllItems } = await import('../public/js/db.js');

const stock = (id, name, quantity = '1本') => ({ id, name, storage: 'fridge', expiryDate: '2026-12-01', quantity });
const newItem = (name, quantity = '1本') => ({ name, storage: 'fridge', expiryDate: '2026-12-01', quantity });

/** put 失敗の再現設定をリセットする（importItems などの準備用の書き込みを数えない）。 */
function arm({ failAtPut = null } = {}) {
  controls.puts = 0;
  controls.failAtPut = failAtPut;
}

async function byName() {
  const entries = await getAllItems();
  return new Map(entries.map((entry) => [entry.name, entry]));
}

test('saving new items and merged updates applies both in one transaction', async () => {
  await importItems([stock('merge-milk', 'マージ牛乳', '2本')]);

  arm();
  const result = await saveAnalysisResult({
    newItems: [newItem('新規ヨーグルト', '1個')],
    updates: [{ ...stock('merge-milk', 'マージ牛乳', '3本') }],
  });

  assert.deepEqual(result, { inserted: 1, updated: 1 });
  const items = await byName();
  assert.equal(items.get('マージ牛乳').quantity, '3本');
  const yogurt = items.get('新規ヨーグルト');
  assert.ok(yogurt);
  assert.equal(typeof yogurt.id, 'string');
  assert.ok(yogurt.id.length > 0);
  assert.equal(typeof yogurt.createdAt, 'number');
});

test('a failing write rolls back every new item and every update', async () => {
  await importItems([stock('rollback-milk', '失敗時の牛乳', '2本')]);

  // 1件目（新規）は成功し、3件目の書き込みで失敗させる。
  arm({ failAtPut: 3 });
  await assert.rejects(() => saveAnalysisResult({
    newItems: [newItem('失敗ヨーグルト'), newItem('失敗パン')],
    updates: [{ ...stock('rollback-milk', '失敗時の牛乳', '3本') }],
  }), /write failed/);

  const items = await byName();
  assert.equal(items.get('失敗時の牛乳').quantity, '2本');
  assert.equal(items.has('失敗ヨーグルト'), false);
  assert.equal(items.has('失敗パン'), false);
});

test('retrying after a failure does not register duplicates', async () => {
  await importItems([stock('retry-milk', '再試行牛乳', '2本')]);
  const payload = () => ({
    newItems: [newItem('再試行ヨーグルト'), newItem('再試行パン')],
    updates: [{ ...stock('retry-milk', '再試行牛乳', '4本') }],
  });

  arm({ failAtPut: 2 });
  await assert.rejects(() => saveAnalysisResult(payload()), /write failed/);
  const afterFailure = await getAllItems();
  assert.deepEqual(afterFailure.filter((entry) => entry.name.startsWith('再試行')).map((entry) => entry.name), ['再試行牛乳']);
  assert.equal(afterFailure.find((entry) => entry.name === '再試行牛乳').quantity, '2本');

  // 失敗時に何も残っていないので、同じ内容でやり直しても重複しない。
  arm();
  await saveAnalysisResult(payload());

  const entries = (await getAllItems()).filter((entry) => entry.name.startsWith('再試行'));
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map((entry) => entry.name).sort(), ['再試行パン', '再試行ヨーグルト', '再試行牛乳'].sort());
  assert.equal(new Set(entries.map((entry) => entry.name)).size, 3);
  assert.equal(entries.find((entry) => entry.name === '再試行牛乳').quantity, '4本');
});

test('updates without an id reject before anything is written', async () => {
  await importItems([stock('invalid-target', '不正対象', '1本')]);

  arm();
  await assert.rejects(
    () => saveAnalysisResult({ newItems: [newItem('書かないヨーグルト')], updates: [{ name: 'id無し' }] }),
    /更新対象の食材情報が不正/,
  );

  const items = await byName();
  assert.equal(items.get('不正対象').quantity, '1本');
  assert.equal(items.has('書かないヨーグルト'), false);
});

test('an empty result resolves without touching the database', async () => {
  arm();
  assert.deepEqual(await saveAnalysisResult({ newItems: [], updates: [] }), { inserted: 0, updated: 0 });
});

test('saveResult wires the analysis save through one transaction', () => {
  const source = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function saveResult');
  assert.ok(start >= 0, 'saveResult が見つからない');
  const body = source.slice(start, source.indexOf('\n}', start));

  assert.match(body, /await saveAnalysisResult\(\{ newItems: items, updates: \[\.\.\.mergedById\.values\(\)\] \}\)/);
  // 2段に戻すと途中失敗で部分保存になり、再試行で重複する。
  assert.doesNotMatch(body, /await addItemsBulk\(/);
  assert.doesNotMatch(body, /await updateItem\(/);
});
