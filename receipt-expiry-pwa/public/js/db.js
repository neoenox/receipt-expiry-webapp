import { newId } from './ids.js';
import { createConsumption } from './history.js';

const DB_NAME = 'ReceiptExpiryDB';
const DB_VERSION = 6;
const STORE = {
  items: 'food_items',
  queue: 'analysisQueue',
  history: 'consumptionHistory',
  hints: 'expiryHints',

  shopping: 'shoppingList',
};

let dbPromise = null;

/** DB接続を一度だけ確立し、CRUD操作をPromiseで提供する。 */
export function initDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('このブラウザはIndexedDBに対応していません。'));
        return;
      }
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = () => {
        const db = request.result;
        const items = db.objectStoreNames.contains(STORE.items)
          ? request.transaction.objectStore(STORE.items)
          : db.createObjectStore(STORE.items, { keyPath: 'id' });
        if (!items.indexNames.contains('idx_expiryDate')) {
          items.createIndex('idx_expiryDate', 'expiryDate');
        }
        if (!items.indexNames.contains('idx_storage')) {
          items.createIndex('idx_storage', 'storage');
        }
        if (!items.indexNames.contains('idx_expiry_created')) {
          items.createIndex('idx_expiry_created', ['expiryDate', 'createdAt']);
        }
        if (!db.objectStoreNames.contains(STORE.queue)) {
          db.createObjectStore(STORE.queue, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE.history)) {
          const history = db.createObjectStore(STORE.history, { keyPath: 'id' });
          history.createIndex('idx_consumedAt', 'consumedAt');
        }
        if (!db.objectStoreNames.contains(STORE.hints)) {
          db.createObjectStore(STORE.hints, { keyPath: 'name' });
        }

        if (!db.objectStoreNames.contains(STORE.shopping)) {
          db.createObjectStore(STORE.shopping, { keyPath: 'id' });
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        dbPromise = null;
        reject(request.error || new Error('データベースを開けませんでした。'));
      };
    });
  }
  return dbPromise;
}

/** トランザクション完了を待ってresolveする。setResultは読み取り結果の受け渡しに使う。 */
function withStore(mode, callback, storeName = STORE.items) {
  return initDB().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error('データベース処理に失敗しました。'));
    tx.onabort = () => reject(tx.error || new Error('データベース処理が中止されました。'));
    try {
      callback(store, (value) => { result = value; });
    } catch (error) {
      tx.abort();
      reject(error);
    }
  }));
}


/* ---------- 在庫 ---------- */

export function addItemsBulk(items) {
  const now = Date.now();
  return withStore('readwrite', (store) => {
    for (const [index, item] of items.entries()) {
      store.put({ ...item, id: newId('id'), createdAt: now + index });
    }
  });
}

export function getAllItemsSorted() {
  return withStore('readonly', (store, setResult) => {
    const request = store.index('idx_expiry_created').getAll();
    request.onsuccess = () => { setResult(request.result); };
  });
}

export function getAllItems() {
  return withStore('readonly', (store, setResult) => {
    const request = store.getAll();
    request.onsuccess = () => { setResult(request.result || []); };
  });
}

export function importItems(items) {
  return withStore('readwrite', (store) => {
    for (const item of items) store.put(item);
  });
}

export function updateItem(item) {
  return withStore('readwrite', (store) => { store.put(item); });
}

/** 1 トランザクションで書き込み、complete で resolve / 途中失敗は abort して reject する。 */
function runWriteTransaction(db, storeNames, writer) {
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(storeNames, 'readwrite');
    } catch (error) {
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('データベース処理に失敗しました。'));
    tx.onabort = () => reject(tx.error || new Error('データベース処理が中止されました。'));
    try {
      writer(tx);
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // abort済みでも元の原因を返す。
      }
      reject(error);
    }
  });
}

/**
 * 解析結果の保存（新規追加 + 既存マージ）を `food_items` の単一 readwrite トランザクションで行う。
 * 1件でも書き込みに失敗するとトランザクション全体が abort されるので、
 * 「新規だけ保存された / 先行更新だけ残った」という部分保存にならない。
 * 失敗時に何も残らないため、そのまま再試行しても重複登録されない。
 *
 * 新規項目の id と createdAt は addItemsBulk と同じ規則でここで採番する。
 * updates は id を持つ既存項目（マージ後の値）を想定する。
 *
 * @param {{ newItems?: Array<object>, updates?: Array<object> }} result
 * @returns {Promise<{ inserted: number, updated: number }>}
 */
export function saveAnalysisResult({ newItems = [], updates = [] } = {}) {
  if (!Array.isArray(newItems) || !Array.isArray(updates)) {
    return Promise.reject(new TypeError('解析結果の保存内容が不正です。'));
  }
  // 更新対象は既存の在庫なので、id が無いと keyPath に載せられない。書き込み前に止める。
  if (updates.some((item) => !item || typeof item.id !== 'string' || item.id === '')) {
    return Promise.reject(new TypeError('更新対象の食材情報が不正です。'));
  }

  const now = Date.now();
  const created = newItems
    .filter(Boolean)
    .map((item, index) => ({ ...item, id: newId('id'), createdAt: now + index }));
  if (created.length === 0 && updates.length === 0) {
    return Promise.resolve({ inserted: 0, updated: 0 });
  }

  return initDB()
    .then((db) => runWriteTransaction(db, STORE.items, (tx) => {
      const store = tx.objectStore(STORE.items);
      for (const item of created) store.put(item);
      for (const item of updates) store.put(item);
    }))
    .then(() => ({ inserted: created.length, updated: updates.length }));
}

export function deleteItem(id) {
  return withStore('readwrite', (store) => { store.delete(id); });
}

/**
 * 複数の食材を削除し、同じトランザクションで消費・廃棄履歴を残す。
 * `food_items` の削除と `consumptionHistory` の追加が片方だけ成功することはなく、
 * 1件でも書き込みに失敗するとトランザクション全体が abort されて在庫は消えない。
 *
 * reason は現状 'discarded' 固定（一括削除＝捨てた扱い）。将来 UI から
 * 「食べた / 捨てた」を選べるようにするときは、この引数へ選択値を渡す。
 *
 * @returns {Promise<Array>} 追加した履歴エントリ（id はここで採番される）
 */
export function deleteItemsWithHistory(items, reason = 'discarded') {
  const targets = (items || []).filter(Boolean);
  if (targets.length === 0) return Promise.resolve([]);

  // 履歴の生成を DB を開く前に済ませる。食材情報が不正なとき、在庫だけ消えるのを防ぐ。
  let entries;
  try {
    entries = targets.map((item) => createConsumption(item, reason));
  } catch (error) {
    return Promise.reject(error);
  }

  return initDB().then((db) => new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction([STORE.items, STORE.history], 'readwrite');
    } catch (error) {
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(entries);
    tx.onerror = () => reject(tx.error || new Error('データベース処理に失敗しました。'));
    tx.onabort = () => reject(tx.error || new Error('データベース処理が中止されました。'));
    try {
      const itemStore = tx.objectStore(STORE.items);
      const historyStore = tx.objectStore(STORE.history);
      for (const item of targets) itemStore.delete(item.id);
      for (const entry of entries) historyStore.put(entry);
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // abort済みでも元の原因を返す。
      }
      reject(error);
    }
  }));
}

/* ---------- オフライン解析キュー ---------- */

export function enqueueAnalysis(job) {
  return withStore('readwrite', (store) => { store.put(job); }, STORE.queue);
}

export function listQueuedAnalyses() {
  return withStore('readonly', (store, setResult) => {
    const request = store.getAll();
    request.onsuccess = () => { setResult(request.result || []); };
  }, STORE.queue);
}

export function updateQueuedAnalysis(job) {
  return withStore('readwrite', (store) => { store.put(job); }, STORE.queue);
}

export function deleteQueuedAnalysis(id) {
  return withStore('readwrite', (store) => { store.delete(id); }, STORE.queue);
}

/* ---------- 消費・廃棄履歴 ---------- */

export function addConsumption(entry) {
  return withStore('readwrite', (store) => { store.put(entry); }, STORE.history);
}

export function listConsumption() {
  return withStore('readonly', (store, setResult) => {
    const request = store.index('idx_consumedAt').getAll();
    request.onsuccess = () => { setResult(request.result || []); };
  }, STORE.history);
}

export function importConsumption(entries) {
  return withStore('readwrite', (store) => {
    for (const entry of entries) store.put(entry);
  }, STORE.history);
}


/* ---------- 賞味期限の学習 ---------- */

export function saveExpiryHint(hint) {
  return withStore('readwrite', (store) => { store.put(hint); }, STORE.hints);
}

export function listExpiryHints() {
  return withStore('readonly', (store, setResult) => {
    const request = store.getAll();
    request.onsuccess = () => { setResult(request.result || []); };
  }, STORE.hints);
}

export function importExpiryHints(hints) {
  return withStore('readwrite', (store) => {
    for (const hint of hints) store.put(hint);
  }, STORE.hints);
}


/**
 * バックアップ置換を全ストア1トランザクションで実行する。
 * 途中でrequestが失敗・abortした場合は、既存データも含めて全変更がrollbackされる。
 */
export function replaceAllData({ items, history, hints, shopping }) {
  const collections = { items, history, hints, shopping };
  for (const [name, value] of Object.entries(collections)) {
    if (!Array.isArray(value)) {
      return Promise.reject(new TypeError(`バックアップの${name}が配列ではありません。`));
    }
  }

  const stores = Object.values(STORE);
  return initDB().then((db) => new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(stores, 'readwrite');
    } catch (error) {
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('データベース処理に失敗しました。'));
    tx.onabort = () => reject(tx.error || new Error('データベース処理が中止されました。'));
    try {
      for (const name of stores) tx.objectStore(name).clear();
      for (const item of items) tx.objectStore(STORE.items).put(item);
      for (const entry of history) tx.objectStore(STORE.history).put(entry);
      for (const hint of hints) tx.objectStore(STORE.hints).put(hint);
      for (const item of shopping) tx.objectStore(STORE.shopping).put(item);
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // abort済みでも元の原因を返す。
      }
      reject(error);
    }
  }));
}


/** 全ストアを1トランザクションで空にする（途中終了で中途半端な状態にならない）。 */
export function clearAllData() {
  const stores = Object.values(STORE);
  return initDB().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(stores, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('データベース処理に失敗しました。'));
    tx.onabort = () => reject(tx.error || new Error('データベース処理が中止されました。'));
    try {
      for (const name of stores) tx.objectStore(name).clear();
    } catch (error) {
      tx.abort();
      reject(error);
    }
  }));
}


export function addShoppingItems(items) {
  return withStore('readwrite', (store) => {
    for (const item of items) store.put(item);
  }, STORE.shopping);
}

export function listShoppingItems() {
  return withStore('readonly', (store, setResult) => {
    const request = store.getAll();
    request.onsuccess = () => { setResult(request.result || []); };
  }, STORE.shopping);
}

export function deleteShoppingItem(id) {
  return withStore('readwrite', (store) => { store.delete(id); }, STORE.shopping);
}

export function clearShoppingItems() {
  return withStore('readwrite', (store) => { store.clear(); }, STORE.shopping);
}
