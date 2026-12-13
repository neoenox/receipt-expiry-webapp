import { initDB, addItemsBulk, getAllItemsSorted, updateItem, deleteItemsWithHistory, saveAnalysisResult, enqueueAnalysis, listConsumption, saveExpiryHint, listExpiryHints, addShoppingItems, listShoppingItems, deleteShoppingItem } from './db.js';
import { processReceiptImage, renderPreviewCanvas, loadImageElement } from './imageProcessor.js';
import { analyzeReceipt } from './apiClient.js';
import { isValidDate, todayISO, defaultExpiryISO, daysUntilDate, expiryUrgency } from './dates.js';
import { newId } from './ids.js';
import { createQueuedAnalysis } from './queue.js';
import { summarizeHistory } from './history.js';
import { createExpiryHint, buildHintMap, normalizeFoodName } from './learning.js';
import { filterAndSortItems, annotateResultItems, mergeQuantity, bulkDeleteMessage } from './inventory.js';
import { buildShoppingSuggestions } from './features2.js';
import { createCalendarUI } from './calendarUI.js';
import { analyzePayloads } from './analysisFlow.js';
import { createSettings, applyStoredTheme } from './settings.js';
import { createQueueUI } from './queueUI.js';
import { STORAGE_LABELS } from './domain.js';
import { SWIPE_REVEAL_PX, clampSwipeOffset, isHorizontalSwipe, shouldOpenSwipe } from './swipe.js';

applyStoredTheme();


const byId = (id) => document.getElementById(id);
const ui = {
  tabs: byId('storage-tabs'),
  list: byId('item-list'),
  itemCount: byId('item-count'),
  selectModeBtn: byId('select-mode-btn'),
  bulkActions: byId('bulk-actions'),
  bulkDeleteBtn: byId('bulk-delete-btn'),
  bulkCancelBtn: byId('bulk-cancel-btn'),

  shoppingModal: byId('shopping-modal'),
  shoppingSuggestions: byId('shopping-suggestions'),
  shoppingItems: byId('shopping-items'),
  calendarView: byId('calendar-view'),
  viewToggle: byId('view-toggle'),
  previewModal: byId('preview-modal'),
  previewImage: byId('preview-image'),
  previewProgress: byId('preview-progress'),

  searchInput: byId('search-input'),
  sortSelect: byId('sort-select'),
  emptyState: byId('empty-state'),
  emptyTitle: byId('empty-title'),
  emptyDetail: byId('empty-detail'),
  sourceModal: byId('source-modal'),
  loading: byId('loading-overlay'),
  resultModal: byId('result-modal'),
  resultItems: byId('result-items'),
  resultSummary: byId('result-summary'),
  resultSave: byId('result-save'),
  editModal: byId('edit-modal'),
  editForm: byId('edit-form'),
  editTitle: byId('edit-title'),
  editError: byId('edit-error'),
  editDelete: byId('edit-delete'),
  settingsModal: byId('settings-modal'),
  installBtn: byId('install-btn'),
  apiKeyInput: byId('api-key-input'),
  apiKeyStatus: byId('api-key-status'),

  exportBackupBtn: byId('export-backup-btn'),
  importBackupBtn: byId('import-backup-btn'),
  backupInput: byId('backup-input'),
  backupStatus: byId('backup-status'),
  backupReminder: byId('backup-reminder'),

  backupReplace: byId('backup-replace'),

  queueStatus: byId('queue-status'),
  retryQueueBtn: byId('retry-queue-btn'),

  queueList: byId('queue-list'),
  historySummary: byId('history-summary'),

  notifyEnableBtn: byId('notify-enable-btn'),
  notifyDisableBtn: byId('notify-disable-btn'),
  notifyTestBtn: byId('notify-test-btn'),
  notifyStatus: byId('notify-status'),
  consumeModal: byId('consume-modal'),
  bulkDeleteModal: byId('bulk-delete-modal'),
  bulkDeleteLead: byId('bulk-delete-lead'),
  consumeItem: byId('consume-item'),
  cameraInput: byId('camera-input'),
  galleryInput: byId('gallery-input'),
  itemTemplate: byId('item-card-template'),
  rowTemplate: byId('result-row-template'),
  toast: byId('toast'),
};

const state = {
  items: [],
  filter: 'all',
  selectMode: false,

  search: '',
  sort: 'expiry',
  editingId: null,
  resultPurchaseDate: null,
  deferredInstallPrompt: null,
  toastTimer: null,
  modalStack: [],
  focusBeforeModal: null,
  savingEdit: false,
  didReloadForUpdate: false,
  suppressCardClick: false,

  processingQueue: false,
  consumeTarget: null,
  // 一括削除の理由選択モーダルが対象にしている在庫。
  bulkDeleteTargets: [],
  bulkDeleting: false,
  expiryHints: new Map(),

  syncingPush: false,
  sendingTestNotify: false,

  savingKey: false,

  byokApiKey: '',
  processingPreview: false,

  previewFiles: [],
  previewIndex: 0,
  previewResults: [],
  previewRotate: 0,
  calendarYear: new Date().getFullYear(),
  calendarMonth: new Date().getMonth(),
  // refreshShopping() が毎回丸ごと入れ替える買い物リストのキャッシュ。
  // 「在庫へ」操作で id から引くため、初期化を揃えておく。
  shoppingCache: [],
};


const calendarUI = createCalendarUI({ ui, state });

const queueUI = createQueueUI({ ui, state, showToast, submitAnalysis });
const settings = createSettings({
  ui,
  state,
  byId,
  showToast,
  openModal,
  todayISO,
  isValidDate,
  refreshItems,
  refreshHistorySummary,
  refreshQueueStatus: () => queueUI.refreshQueueStatus(),
});


function statusFor(days) {
  // 境界判定は dates.js に集約する（daysUntilDate と同じ場所で管理する）。
  switch (expiryUrgency(days)) {
    case 'expired':
      return { className: 'badge-expired', urgency: 'expired', label: `期限切れ (${Math.abs(days)}日超過)` };
    case 'today':
      return { className: 'badge-warning', urgency: 'soon', label: '今日まで' };
    case 'soon':
      return { className: 'badge-warning', urgency: 'soon', label: `あと${days}日` };
    default:
      return { className: 'badge-safe', urgency: 'safe', label: `あと${days}日` };
  }
}

/* ---------- 共通UI ---------- */

function openModal(element) {
  if (state.modalStack.includes(element)) return;
  state.focusBeforeModal = document.activeElement;
  state.modalStack.push(element);
  element.classList.remove('hidden');
  // 直前の操作のトーストがモーダルに重ならないようにする。
  clearTimeout(state.toastTimer);
  ui.toast.classList.add('hidden');
  element.querySelector('button, input, select, textarea')?.focus();
}

function closeModal(element) {
  if (element === ui.previewModal) state.previewFiles = [];
  // 一括削除の理由選択は「閉じた＝キャンセル」として対象を捨てる。
  if (element === ui.bulkDeleteModal) state.bulkDeleteTargets = [];
  element.classList.add('hidden');
  state.modalStack = state.modalStack.filter((item) => item !== element);
  const top = state.modalStack[state.modalStack.length - 1];
  if (top) {
    top.querySelector('button, input, select, textarea')?.focus();
  } else if (state.focusBeforeModal instanceof HTMLElement) {
    state.focusBeforeModal.focus();
    state.focusBeforeModal = null;
  }
}

function showToast(message, duration = 3400) {
  clearTimeout(state.toastTimer);
  ui.toast.textContent = message;
  ui.toast.classList.remove('hidden');
  state.toastTimer = setTimeout(() => ui.toast.classList.add('hidden'), duration);
}

function showLoading(visible) {
  ui.loading.classList.toggle('hidden', !visible);
}

/* ---------- 在庫一覧 ---------- */

async function refreshItems() {
  state.items = await getAllItemsSorted();
  renderList();

  // 通知の同期は serviceWorker.ready を待つため、在庫表示を止めないよう待たない。
  // 送信内容が変わっていなければ syncPushReminder 側で POST を省く。
  void settings.syncPushReminder();
}

function renderList() {
  const visible = filterAndSortItems(state.items, {
    filter: state.filter,
    search: state.search,
    sort: state.sort,
  });

  ui.list.replaceChildren();
  for (const item of visible) {
    const card = ui.itemTemplate.content.firstElementChild.cloneNode(true);
    card.dataset.id = item.id;
    card.classList.toggle('is-select-mode', state.selectMode);
    card.querySelector('.item-select').classList.toggle('hidden', !state.selectMode);
    card.querySelector('.item-name').textContent = item.name;
    card.querySelector('.item-storage').textContent = STORAGE_LABELS[item.storage] || '';
    card.querySelector('.item-quantity').textContent = item.quantity || '';

    const days = daysUntilDate(item.expiryDate);
    const badge = card.querySelector('.badge');
    if (days === null) {
      badge.className = 'badge badge-warning';
      badge.textContent = '期限不明';
      card.dataset.urgency = 'unknown';
    } else {
      const status = statusFor(days);
      badge.className = `badge ${status.className}`;
      badge.textContent = status.label;
      card.dataset.urgency = status.urgency;
    }

    const expiry = card.querySelector('.item-expiry');
    expiry.textContent = item.expiryDate;
    expiry.dateTime = item.expiryDate;
    // スワイプで開いているときは編集を開かずに閉じる（誤タップ防止）。
    card.querySelector('.item-card-main').addEventListener('click', () => {
      if (state.suppressCardClick) {
        state.suppressCardClick = false;
        return;
      }
      if (card.classList.contains('is-swiped')) {
        setSwipeOpen(card, false);
        return;
      }
      openEditModal(item);
    });
    ui.list.append(card);
  }

  ui.itemCount.textContent = `${visible.length}件`;
  ui.emptyState.classList.toggle('hidden', visible.length > 0);
  if (visible.length === 0) {
    const noItems = state.items.length === 0;
    ui.emptyTitle.textContent = noItems ? 'まだ食材がありません' : 'この保存場所には食材がありません';
    ui.emptyDetail.textContent = noItems
      ? 'レシートを撮影するか、＋ボタンから食材を追加してください。'
      : '別の保存場所のタブを選択してください。';
  }
}

function setSelectMode(enabled) {
  state.selectMode = enabled;
  ui.selectModeBtn.classList.toggle('hidden', enabled);
  ui.bulkActions.classList.toggle('hidden', !enabled);
  renderList();
}

function selectedItemIds() {
  return Array.from(ui.list.querySelectorAll('.item-select input:checked'))
    .map((checkbox) => checkbox.closest('.item-card')?.dataset.id)
    .filter(Boolean);
}

async function deleteSelectedItems() {
  const ids = selectedItemIds();
  if (!ids.length) {
    showToast('削除する食材を選択してください。');
    return;
  }
  const stockById = new Map(state.items.map((item) => [item.id, item]));
  // 在庫に無い ID（表示後に消えた等）は削除も履歴も作らない＝中途半端な記録を避ける。
  const targets = ids.map((id) => stockById.get(id)).filter(Boolean);
  if (!targets.length) {
    showToast('削除する食材を選択してください。');
    return;
  }
  // 削除の確定と「食べた / 捨てた」の選択を同じモーダルで行う。
  state.bulkDeleteTargets = targets;
  ui.bulkDeleteLead.textContent = `選択した${targets.length}件の食材を削除します。理由を選んでください。`;
  openModal(ui.bulkDeleteModal);
}

function cancelBulkDelete() {
  state.bulkDeleteTargets = [];
  closeModal(ui.bulkDeleteModal);
}

async function finishBulkDelete(reason) {
  if (state.bulkDeleting) return;
  const targets = state.bulkDeleteTargets;
  if (!targets.length) {
    closeModal(ui.bulkDeleteModal);
    return;
  }
  // 在庫だけ消えて履歴が残らない状態を避けるため、文言生成の例外は削除前に止める。
  let message;
  try {
    message = bulkDeleteMessage(reason, targets.length);
  } catch (error) {
    showToast(error.message || '削除に失敗しました。');
    return;
  }
  state.bulkDeleting = true;
  try {
    await deleteItemsWithHistory(targets, reason);
    state.bulkDeleteTargets = [];
    closeModal(ui.bulkDeleteModal);
    setSelectMode(false);
    await refreshItems();
    await refreshHistorySummary();
    showToast(message.toast);
  } catch (error) {
    showToast(error.message || '削除に失敗しました。');
  } finally {
    state.bulkDeleting = false;
  }
}

/* ---------- 撮影・解析 ---------- */

function openSourceModal() {
  openModal(ui.sourceModal);
}

function handleFileSelected(event) {
  const input = event.currentTarget;
  const files = Array.from(input.files || []);
  input.value = '';
  if (files.length) openPreview(files);
}

function openPreview(files) {
  closeModal(ui.sourceModal);
  state.previewFiles = files;
  state.previewIndex = 0;
  state.previewResults = [];
  state.previewRotate = 0;
  for (const id of ['crop-top', 'crop-bottom', 'crop-left', 'crop-right']) byId(id).value = '0';
  void renderPreview();
  openModal(ui.previewModal);
}

async function renderPreview() {
  const file = state.previewFiles[state.previewIndex];
  if (!file) return;
  let source;
  try {
    source = typeof createImageBitmap === 'function'
      ? await createImageBitmap(file, { imageOrientation: 'from-image' })
      : await loadImageElement(file);
    const canvas = renderPreviewCanvas(source, { rotate: state.previewRotate, crop: cropOptions(), maxSize: 720 });
    ui.previewImage.width = canvas.width;
    ui.previewImage.height = canvas.height;
    const ctx = ui.previewImage.getContext('2d');
    ctx.clearRect(0, 0, ui.previewImage.width, ui.previewImage.height);
    ctx.drawImage(canvas, 0, 0);
  } catch (error) {
    showToast(error.message || '画像を表示できませんでした。');
  } finally {
    if (source?.close) source.close();
  }
  ui.previewProgress.textContent = `${state.previewIndex + 1}/${state.previewFiles.length}`;
  byId('preview-confirm').textContent = state.previewIndex + 1 < state.previewFiles.length ? '次の画像へ' : '読み取る';
}


function cropOptions() {
  return {
    top: Number(byId('crop-top').value) / 100,
    bottom: Number(byId('crop-bottom').value) / 100,
    left: Number(byId('crop-left').value) / 100,
    right: Number(byId('crop-right').value) / 100,
  };
}

async function confirmPreview() {
  if (state.processingPreview) return;
  const file = state.previewFiles[state.previewIndex];
  if (!file) return;
  state.processingPreview = true;
  showLoading(true);
  try {
    const { base64, mimeType } = await processReceiptImage(file, {
      rotate: state.previewRotate,
      crop: cropOptions(),
    });
    state.previewResults.push({ imageBase64: base64, mimeType, clientDate: todayISO() });
    state.previewIndex += 1;
    if (state.previewIndex < state.previewFiles.length) {
      void renderPreview();
    } else {
      closeModal(ui.previewModal);
      await submitProcessed(state.previewResults);
    }
  } catch (error) {
    showToast(error.message || '画像を処理できませんでした。');
  } finally {
    state.processingPreview = false;
    showLoading(false);
  }
}

/** 解析に失敗した payload をキューへ戻し、件数を返す。 */
async function queueFailedPayloads(failedPayloads, message) {
  for (const entry of failedPayloads) {
    const payload = entry.payload || entry;
    await enqueueAnalysis(createQueuedAnalysis(payload, { retryAfter: entry.retryAfter || 0 }));
  }
  if (failedPayloads.length) await queueUI.refreshQueueStatus();
  if (message) showToast(message);
  return failedPayloads.length;
}

async function submitProcessed(payloads) {
  if (!navigator.onLine) {
    await queueFailedPayloads(payloads, `${payloads.length}件を保存しました。接続が戻ったら読み取ります。`);
    return;
  }
  const summary = await submitAnalyses(payloads);
  if (summary.failed.length) {
    const wait = summary.failed.some((entry) => entry.retryAfter)
      ? 'レート制限が解除された後に再試行します。'
      : '接続復帰後に再試行します。';
    await queueFailedPayloads(summary.failed, `${summary.failed.length}件を後で読み取るリストに保存しました。${wait}`);
  }
}

/** サーバーが受け付ける計測種別。列挙外は送らない。 */
const METRIC_KINDS = new Set(['success', 'error']);

/**
 * 解析結果の件数を /api/metrics へ送る。
 * @param {'success' | 'error'} kind
 * @param {number} count
 */
function reportMetric(kind, count = 1) {
  if (!METRIC_KINDS.has(kind)) return;
  void fetch('/api/metrics', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, count }),
  }).catch(() => {});
}

/**
 * 解析結果と失敗 payload を返す。失敗分は呼び出し側がキューへ戻す。
 * トーストとメトリクスは payload ごとではなく、ここで集約して1回だけ出す。
 */
async function submitAnalyses(payloads) {
  showLoading(true);
  try {
    let successes = 0;
    let failures = 0;
    const summary = await analyzePayloads(payloads, {
      analyzeReceipt,
      getApiKey: settings.getApiKey,
      onMetric: (kind) => {
        if (kind === 'success') successes += 1;
        else failures += 1;
      },
    });
    if (successes) reportMetric('success', successes);
    if (failures) reportMetric('error', failures);

    const failed = summary.results.filter((entry) => !entry.ok);
    if (summary.items.length) openResultModal({ purchaseDate: summary.purchaseDate, items: summary.items });
    else if (!failed.length) showToast('食材が見つかりませんでした。');
    return { ...summary, failed };
  } finally {
    showLoading(false);
  }
}

/** 単一画像の解析。失敗時は retryAfter を添えて throw し、キュー側の待機を制御する。 */
async function submitAnalysis(payload) {
  const { failed } = await submitAnalyses([payload]);
  if (failed.length) {
    const error = new Error('レシートを読み取れませんでした。');
    error.retryAfter = failed[0].retryAfter || 0;
    throw error;
  }
}



/* ---------- 解析結果の確認・一括登録 ---------- */

function createResultRow(item = {}, annotation = {}) {
  const row = ui.rowTemplate.content.firstElementChild.cloneNode(true);
  row.querySelector('.field-name').value = item.name || '';
  row.querySelector('.field-storage').value = item.storage || 'fridge';
  const hint = annotation.hint || state.expiryHints.get(normalizeFoodName(item.name || ''));
  row.querySelector('.field-expiry').value = item.expiryDate || hint || defaultExpiryISO();
  row.querySelector('.field-quantity').value = item.quantity || '';

  const selected = row.querySelector('.field-selected');
  selected.checked = annotation.selected !== false;
  row.classList.toggle('is-unselected', !selected.checked);

  const notice = row.querySelector('.row-notice');
  if (annotation.duplicate) {
    row.dataset.matchedId = annotation.matchedStock?.id || '';
    notice.textContent = '在庫に同じ食材と賞味期限があります。チェックを入れると既存の数量に加算します。';
    notice.classList.remove('hidden');
  } else {
    notice.classList.add('hidden');
  }
  const hintNote = row.querySelector('.hint-expiry');
  if (annotation.hintDiffers) {
    hintNote.textContent = `前回の賞味期限: ${hint}`;
    hintNote.classList.remove('hidden');
  } else {
    hintNote.classList.add('hidden');
  }
  return row;
}

function updateResultSummary() {
  const rows = Array.from(ui.resultItems.querySelectorAll('.result-row'));
  const selected = rows.filter((row) => row.querySelector('.field-selected').checked).length;
  const dateText = state.resultPurchaseDate ? `購入日: ${state.resultPurchaseDate} ／ ` : '';
  ui.resultSummary.textContent = `${dateText}${rows.length}件中 ${selected}件を登録します。内容を確認・修正してください。`;
}

function openResultModal(result) {
  state.resultPurchaseDate = result.purchaseDate;
  const annotations = annotateResultItems(result.items, {
    stockItems: state.items,
    hints: state.expiryHints,
  });
  ui.resultItems.replaceChildren(...result.items.map((item, index) => createResultRow(item, annotations[index])));
  updateResultSummary();
  openModal(ui.resultModal);
}

async function saveResult() {
  const rows = Array.from(ui.resultItems.querySelectorAll('.result-row'));
  const items = [];
  // 同じ在庫に複数行がマッチしても、加算が消えないよう ID 単位でまとめて最後に1回だけ保存する。
  const mergedById = new Map();
  for (const [index, row] of rows.entries()) {
    if (!row.querySelector('.field-selected').checked) continue;
    const name = row.querySelector('.field-name').value.trim();
    const expiryDate = row.querySelector('.field-expiry').value;
    if (!name || !isValidDate(expiryDate)) {
      showToast(`${index + 1}行目の食材名と賞味期限を入力してください。`);
      return;
    }
    const quantity = row.querySelector('.field-quantity').value.trim();
    const matchedId = row.dataset.matchedId;
    if (matchedId) {
      const existing = mergedById.get(matchedId) || state.items.find((entry) => entry.id === matchedId);
      if (existing) {
        mergedById.set(matchedId, { ...existing, quantity: mergeQuantity(existing.quantity, quantity) });
        continue;
      }
    }
    items.push({
      name,
      storage: row.querySelector('.field-storage').value,
      expiryDate,
      quantity,
      purchaseDate: state.resultPurchaseDate || todayISO(),
    });
  }
  if (items.length === 0 && mergedById.size === 0) {
    showToast('登録する食材がありません。');
    return;
  }

  ui.resultSave.disabled = true;
  try {
    // 新規追加と重複マージを 1 トランザクションで保存する。
    // 2段に分けると途中失敗で一部だけ残り、再試行で新規項目が重複登録される。
    await saveAnalysisResult({ newItems: items, updates: [...mergedById.values()] });
    closeModal(ui.resultModal);
    await refreshItems();
    const total = items.length + mergedById.size;
    showToast(`${total}件の食材を登録しました。`);
  } catch (error) {
    showToast(error.message || '保存に失敗しました。');
  } finally {
    ui.resultSave.disabled = false;
  }
}

/* ---------- 個別編集・手動追加 ---------- */

function openEditModal(item = null) {
  state.editingId = item?.id || null;
  ui.editTitle.textContent = item ? '食材を編集' : '食材を手動追加';
  byId('edit-name').value = item?.name || '';
  byId('edit-storage').value = item?.storage || 'fridge';
  byId('edit-expiry').value = item?.expiryDate || defaultExpiryISO();
  byId('edit-quantity').value = item?.quantity || '';
  ui.editDelete.classList.toggle('hidden', !item);
  ui.editError.classList.add('hidden');
  openModal(ui.editModal);
  byId('edit-name').focus();
}

async function submitEdit(event) {
  event.preventDefault();
  if (state.savingEdit) return;
  state.savingEdit = true;
  const submitButton = ui.editForm.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  try {
    const name = byId('edit-name').value.trim();
    const expiryDate = byId('edit-expiry').value;
    if (!name || !isValidDate(expiryDate)) {
      ui.editError.textContent = '食材名と賞味期限を入力してください。';
      ui.editError.classList.remove('hidden');
      return;
    }

    const fields = {
      name,
      storage: byId('edit-storage').value,
      expiryDate,
      quantity: byId('edit-quantity').value.trim(),
    };
    const wasEditing = Boolean(state.editingId);
    if (wasEditing) {
      const original = state.items.find((item) => item.id === state.editingId);
      if (!original) throw new Error('編集対象が見つかりません。');
      await updateItem({ ...original, ...fields });
      await saveExpiryHint(createExpiryHint(fields.name, fields.expiryDate));
      state.expiryHints.set(normalizeFoodName(fields.name), fields.expiryDate);
    } else {
      await addItemsBulk([{ ...fields, purchaseDate: todayISO() }]);
    }
    closeModal(ui.editModal);
    await refreshItems();
    showToast(wasEditing ? '食材を更新しました。' : '食材を追加しました。');
  } catch (error) {
    showToast(error.message || '保存に失敗しました。');
  } finally {
    state.savingEdit = false;
    submitButton.disabled = false;
  }
}

function removeEditedItem() {
  if (!state.editingId) return;
  const item = state.items.find((entry) => entry.id === state.editingId);
  if (!item) return;
  state.consumeTarget = item;
  ui.consumeItem.textContent = `${item.name}（${item.expiryDate}）`;
  openModal(ui.consumeModal);
}

/** 在庫から外して履歴に記録する（単品削除とスワイプ操作の共通処理）。 */
async function recordConsumption(item, reason) {
  try {
    // 在庫削除と履歴追加は deleteItemsWithHistory の単一トランザクションで行う。
    // 別トランザクションだと履歴だけ残って在庫が残り、再操作で履歴が重複する。
    await deleteItemsWithHistory([item], reason);
    await refreshItems();
    await refreshHistorySummary();
    showToast(reason === 'eaten' ? '食べたとして記録しました。' : '捨てたとして記録しました。');
    return true;
  } catch (error) {
    showToast(error.message || '記録に失敗しました。');
    return false;
  }
}

async function finishConsume(reason) {
  const item = state.consumeTarget;
  if (!item) return;
  state.consumeTarget = null;
  closeModal(ui.consumeModal);
  closeModal(ui.editModal);
  await recordConsumption(item, reason);
}

/* ---------- スワイプ操作（左スワイプで「食べた / 捨てた」） ---------- */

let swipeGesture = null;

function setSwipeOpen(card, open) {
  if (!card) return;
  card.classList.toggle('is-swiped', open);
  const actions = card.querySelector('.swipe-actions');
  if (!actions) return;
  actions.setAttribute('aria-hidden', String(!open));
  for (const button of actions.querySelectorAll('button')) {
    button.tabIndex = open ? 0 : -1;
  }
}

function closeOpenSwipes(except = null) {
  for (const card of ui.list.querySelectorAll('.item-card.is-swiped')) {
    if (card !== except) setSwipeOpen(card, false);
  }
}

function onListItemPointerDown(event) {
  if (state.selectMode) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  // 新しい操作が始まったら、直前のスワイプで抑止した click はもう来ない。
  state.suppressCardClick = false;
  // 開いたボタンを押したときはスワイプを開始しない。
  if (event.target.closest('.swipe-action')) return;
  const card = event.target.closest('.item-card');
  if (!card) return;
  closeOpenSwipes(card);
  const wasOpen = card.classList.contains('is-swiped');
  swipeGesture = {
    card,
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    wasOpen,
    offset: wasOpen ? -SWIPE_REVEAL_PX : 0,
    dragging: false,
  };
}

function onListItemPointerMove(event) {
  if (!swipeGesture || event.pointerId !== swipeGesture.pointerId) return;
  const dx = event.clientX - swipeGesture.startX;
  const dy = event.clientY - swipeGesture.startY;
  if (!swipeGesture.dragging) {
    // 縦方向の移動が大きいときはスクロールを優先する。
    if (!isHorizontalSwipe(dx, dy)) return;
    swipeGesture.dragging = true;
    swipeGesture.card.classList.add('is-dragging');
  }
  swipeGesture.offset = clampSwipeOffset(dx, swipeGesture.wasOpen);
  // カード本体をずらすのではなく、右側のアクション幅を広げる（食材名が見えなくなるのを防ぐ）。
  const actions = swipeGesture.card.querySelector('.swipe-actions');
  if (actions) actions.style.width = `${-swipeGesture.offset}px`;
}

function onListItemPointerUp(event) {
  if (!swipeGesture || event.pointerId !== swipeGesture.pointerId) return;
  const { card, dragging, offset } = swipeGesture;
  swipeGesture = null;
  card.classList.remove('is-dragging');
  const actions = card.querySelector('.swipe-actions');
  if (actions) actions.style.width = '';
  if (!dragging) return;
  // スワイプ直後の click で編集モーダルが開かないようにする（次の pointerdown で解除）。
  state.suppressCardClick = true;
  setSwipeOpen(card, shouldOpenSwipe(offset));
}

function onListItemClick(event) {
  const button = event.target.closest('.swipe-action');
  if (!button) return;
  const card = button.closest('.item-card');
  const item = state.items.find((entry) => entry.id === card?.dataset.id);
  if (!item) return;
  setSwipeOpen(card, false);
  void recordConsumption(item, button.dataset.reason);
}

async function refreshHistorySummary() {
  const entries = await listConsumption();
  const summary = summarizeHistory(entries);
  ui.historySummary.textContent = `今月: 食べた ${summary.eaten}件 / 捨てた ${summary.discarded}件（合計 ${summary.total}件）`;
}



async function refreshShopping() {
  const history = await listConsumption();
  const suggestions = buildShoppingSuggestions(history, state.items).map((entry) => ({
    ...entry,
    expiry: state.expiryHints.get(normalizeFoodName(entry.name)) || '',
  }));
  const saved = await listShoppingItems();

  state.shoppingCache = saved;

  ui.shoppingSuggestions.replaceChildren();
  for (const suggestion of suggestions) {
    const row = document.createElement('div');
    row.className = 'shopping-row';
    const label = document.createElement('span');
    label.textContent = `${suggestion.name}（${suggestion.count}回）`;
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.name = suggestion.name;
    button.dataset.storage = suggestion.storage || 'pantry';
    button.dataset.expiry = suggestion.expiry || '';
    button.textContent = '追加';
    row.append(label, button);
    ui.shoppingSuggestions.append(row);
  }

  ui.shoppingItems.replaceChildren();
  for (const item of saved) {
    const row = document.createElement('div');
    row.className = 'shopping-row';
    const label = document.createElement('span');
    label.textContent = item.name;
    const add = document.createElement('button');
    add.type = 'button';
    add.dataset.add = item.id;
    add.textContent = '在庫へ';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.dataset.remove = item.id;
    remove.textContent = '削除';
    row.append(label, add, remove);
    ui.shoppingItems.append(row);
  }
}

async function openShopping() {
  await refreshShopping();
  openModal(ui.shoppingModal);
}



function registerPWAEvents() {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    state.deferredInstallPrompt = event;
    ui.installBtn.classList.remove('hidden');
  });
  window.addEventListener('appinstalled', () => {
    state.deferredInstallPrompt = null;
    ui.installBtn.classList.add('hidden');
    showToast('ホーム画面に追加しました。');
  });
  ui.installBtn.addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    const { outcome } = await state.deferredInstallPrompt.userChoice;
    state.deferredInstallPrompt = null;
    ui.installBtn.classList.add('hidden');
    if (outcome === 'accepted') showToast('ホーム画面に追加しました。');
  });
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || state.didReloadForUpdate) return;
    state.didReloadForUpdate = true;
    location.reload();
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // オフラインキャッシュが使えなくても、アプリ本体の利用は継続できる。
    });
  });
}

/* ---------- イベント登録 ---------- */

function wireEvents() {
  byId('scan-btn').addEventListener('click', openSourceModal);
  byId('add-btn').addEventListener('click', () => openEditModal());
  byId('settings-btn').addEventListener('click', settings.openSettings);
  byId('settings-close').addEventListener('click', () => closeModal(ui.settingsModal));

  byId('use-camera').addEventListener('click', () => ui.cameraInput.click());
  byId('use-gallery').addEventListener('click', () => ui.galleryInput.click());
  byId('source-cancel').addEventListener('click', () => closeModal(ui.sourceModal));
  ui.cameraInput.addEventListener('change', handleFileSelected);
  ui.galleryInput.addEventListener('change', handleFileSelected);


  byId('preview-rotate').addEventListener('click', () => {
    state.previewRotate = (state.previewRotate + 90) % 360;
    void renderPreview();
  });
  for (const id of ['crop-top', 'crop-bottom', 'crop-left', 'crop-right']) {
    byId(id).addEventListener('input', () => void renderPreview());
  }
  byId('preview-confirm').addEventListener('click', () => void confirmPreview());
  byId('preview-cancel').addEventListener('click', () => closeModal(ui.previewModal));

  byId('shopping-btn').addEventListener('click', () => void openShopping());
  byId('shopping-close').addEventListener('click', () => closeModal(ui.shoppingModal));
  ui.shoppingSuggestions.addEventListener('click', (event) => {
    const name = event.target.dataset.name;
    if (!name) return;
    const button = event.target.closest('button[data-name]');
    void addShoppingItems([{
      id: newId('shop'),
      name,
      storage: button?.dataset.storage || 'pantry',
      expiryDate: button?.dataset.expiry || '',
      createdAt: Date.now(),
    }]).then(refreshShopping);
  });
  ui.shoppingItems.addEventListener('click', (event) => {
    const addId = event.target.dataset.add;
    const removeId = event.target.dataset.remove;
    if (addId) {
      const item = (state.shoppingCache || []).find((entry) => entry.id === addId);
      void (async () => {
        if (item) {
          await addItemsBulk([{
            name: item.name,
            storage: item.storage || 'pantry',
            expiryDate: item.expiryDate || defaultExpiryISO(),
            quantity: '',
          }]);
          await refreshItems();
        }
        await deleteShoppingItem(addId);
        await refreshShopping();
        showToast('在庫に追加しました。');
      })();
    } else if (removeId) {
      void deleteShoppingItem(removeId).then(refreshShopping);
    }
  });

  ui.selectModeBtn.addEventListener('click', () => setSelectMode(true));
  ui.bulkCancelBtn.addEventListener('click', () => setSelectMode(false));
  ui.bulkDeleteBtn.addEventListener('click', () => void deleteSelectedItems());
  byId('bulk-delete-eaten').addEventListener('click', () => void finishBulkDelete('eaten'));
  byId('bulk-delete-discarded').addEventListener('click', () => void finishBulkDelete('discarded'));
  byId('bulk-delete-cancel').addEventListener('click', cancelBulkDelete);
  ui.list.addEventListener('pointerdown', onListItemPointerDown);
  ui.list.addEventListener('pointermove', onListItemPointerMove);
  ui.list.addEventListener('pointerup', onListItemPointerUp);
  ui.list.addEventListener('pointercancel', onListItemPointerUp);
  ui.list.addEventListener('click', onListItemClick);
  ui.list.addEventListener('click', (event) => {
    if (!state.selectMode) return;
    const card = event.target.closest('.item-card');
    const checkbox = card?.querySelector('.item-select input');
    if (!checkbox || event.target === checkbox) return;
    checkbox.checked = !checkbox.checked;
  });

  ui.viewToggle.addEventListener('click', calendarUI.toggle);
  ui.calendarView.addEventListener('click', (event) => {
    const direction = event.target.dataset.calendar;
    if (!direction) return;
    calendarUI.shift(direction);
  });

  ui.resultItems.addEventListener('click', (event) => {
    if (event.target.closest('.row-remove')) {
      event.target.closest('.result-row').remove();
      updateResultSummary();
    }
  });
  ui.resultItems.addEventListener('change', (event) => {
    if (!event.target.classList.contains('field-selected')) return;
    event.target.closest('.result-row').classList.toggle('is-unselected', !event.target.checked);
    updateResultSummary();
  });
  byId('result-add-row').addEventListener('click', () => {
    ui.resultItems.append(createResultRow());
    updateResultSummary();
  });
  byId('result-select-all').addEventListener('click', () => {
    for (const checkbox of ui.resultItems.querySelectorAll('.field-selected')) {
      checkbox.checked = true;
      checkbox.closest('.result-row').classList.remove('is-unselected');
    }
    updateResultSummary();
  });
  byId('result-select-none').addEventListener('click', () => {
    for (const checkbox of ui.resultItems.querySelectorAll('.field-selected')) {
      checkbox.checked = false;
      checkbox.closest('.result-row').classList.add('is-unselected');
    }
    updateResultSummary();
  });
  byId('result-cancel').addEventListener('click', () => closeModal(ui.resultModal));
  ui.resultSave.addEventListener('click', () => void saveResult());

  ui.editForm.addEventListener('submit', (event) => void submitEdit(event));
  byId('edit-cancel').addEventListener('click', () => closeModal(ui.editModal));
  ui.editDelete.addEventListener('click', () => void removeEditedItem());


  byId('consume-eaten').addEventListener('click', () => void finishConsume('eaten'));
  byId('consume-discarded').addEventListener('click', () => void finishConsume('discarded'));
  byId('consume-cancel').addEventListener('click', () => {
    state.consumeTarget = null;
    closeModal(ui.consumeModal);
  });
  queueUI.wire();
  settings.wire();

  ui.searchInput.addEventListener('input', (event) => {
    state.search = event.target.value;
    renderList();
  });
  ui.sortSelect.addEventListener('change', (event) => {
    state.sort = event.target.value;
    renderList();
  });


  ui.tabs.addEventListener('click', (event) => {
    const tab = event.target.closest('.tab');
    if (!tab) return;
    state.filter = tab.dataset.storage;
    for (const button of ui.tabs.querySelectorAll('.tab')) {
      const active = button === tab;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', String(active));
    }
    renderList();
  });

  for (const overlay of [ui.sourceModal, ui.previewModal, ui.shoppingModal, ui.resultModal, ui.editModal, ui.consumeModal, ui.bulkDeleteModal, ui.settingsModal]) {
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) closeModal(overlay);
    });
  }
  document.addEventListener('keydown', (event) => {
    const top = state.modalStack[state.modalStack.length - 1];
    if (!top) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeModal(top);
      return;
    }
    if (event.key !== 'Tab') return;
    const focusables = Array.from(top.querySelectorAll('button, input, select, textarea, [href]'))
      .filter((element) => !element.disabled && element.offsetParent !== null);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && (document.activeElement === first || !top.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !top.contains(document.activeElement))) {
      event.preventDefault();
      first.focus();
    }
  });

  registerPWAEvents();
}

async function init() {
  wireEvents();

  void settings.loadMonetization();
  settings.refreshBackupReminder();
  registerServiceWorker();
  try {
    await initDB();

    state.expiryHints = buildHintMap(await listExpiryHints());
    await queueUI.refreshQueueStatus();

    await refreshHistorySummary();

    await refreshShopping();
    await queueUI.processQueue();
    await refreshItems();
  } catch (error) {
    showToast(error.message || '在庫を読み込めませんでした。');
  }
}

void init();
