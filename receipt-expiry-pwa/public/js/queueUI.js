import { listQueuedAnalyses, updateQueuedAnalysis, deleteQueuedAnalysis } from './db.js';
import {
  nextAttempt, MAX_QUEUE_ATTEMPTS, QUEUE_DISPOSITION, failureDisposition, nextRetryDelayMs,
} from './queue.js';
export function createQueueUI({ ui, state, showToast, submitAnalysis }) {
  // 再試行タイマーは常に 1 本だけ保持する（多重スケジュール防止）。
  let retryTimer = null;

  function renderQueueList(jobs) {
    ui.queueList.replaceChildren();
    for (const job of jobs) {
      const row = document.createElement('div');
      row.className = 'queue-row';
      const info = document.createElement('span');
      info.className = 'queue-row-info';
      const created = new Date(job.createdAt || Date.now()).toLocaleString('ja-JP');
      info.textContent = `${created} ／ 試行 ${Number(job.attempts) || 0}/${MAX_QUEUE_ATTEMPTS}`;
      const actions = document.createElement('span');
      actions.className = 'queue-row-actions';
      for (const [action, label] of [['retry', '再試行'], ['delete', '削除']]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.action = action;
        button.dataset.id = job.id;
        button.textContent = label;
        actions.append(button);
      }
      row.append(info, actions);
      ui.queueList.append(row);
    }
  }

  async function refreshQueueStatus() {
    const jobs = await listQueuedAnalyses();
    ui.queueStatus.textContent = jobs.length ? `まだ読み取っていないレシート: ${jobs.length}件` : '読み取っていないレシートはありません。';
    ui.retryQueueBtn.disabled = jobs.length === 0;
    renderQueueList(jobs);
    return jobs;
  }

  /**
   * 待機中（nextAttemptAt が未来）のジョブがあればタイマーを 1 本だけ張り直す。
   * online イベントや手動再試行の挙動はそのままに、待つだけで放置されるのを防ぐ。
   */
  function scheduleAutoRetry(jobs) {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    const delay = nextRetryDelayMs(jobs);
    if (delay === null) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void processQueue();
    }, delay);
  }

  /**
   * 失敗理由に応じてジョブを更新し、扱いを返す。
   * - retry-later: 試行回数を消費せず次の試行時刻だけを遅らせる（レート制限中）。
   * - discarded: 上限に達したのでジョブを削除する。
   * - failed: 試行回数を 1 つ消費して保存する。
   */
  async function handleFailure(job, error) {
    const disposition = failureDisposition(job, error);
    if (disposition === QUEUE_DISPOSITION.RETRY_LATER) {
      const retryAfter = Number(error?.retryAfter) || 0;
      await updateQueuedAnalysis({ ...job, nextAttemptAt: Date.now() + retryAfter * 1000 });
      return disposition;
    }
    if (disposition === QUEUE_DISPOSITION.DISCARDED) {
      await deleteQueuedAnalysis(job.id);
      showToast('読み取れなかったレシートを削除しました。');
      return disposition;
    }
    await updateQueuedAnalysis(nextAttempt(job));
    showToast(`再試行できませんでした: ${error.message || '不明なエラー'}`);
    return disposition;
  }

  async function retryQueueJob(id) {
    if (state.processingQueue) return;
    state.processingQueue = true;
    try {
      const jobs = await listQueuedAnalyses();
      const job = jobs.find((entry) => entry.id === id);
      if (!job) return;
      if (job.nextAttemptAt && Date.now() < job.nextAttemptAt) {
        showToast('レート制限が解除されるまでお待ちください。');
        return;
      }
      try {
        await submitAnalysis({ imageBase64: job.imageBase64, mimeType: job.mimeType, clientDate: job.clientDate });
        await deleteQueuedAnalysis(id);
        showToast('レシートを読み取りました。');
      } catch (error) {
        await handleFailure(job, error);
      }
      const remaining = await refreshQueueStatus();
      scheduleAutoRetry(remaining);
    } finally {
      state.processingQueue = false;
    }
  }

  async function deleteQueueJob(id) {
    await deleteQueuedAnalysis(id);
    await refreshQueueStatus();
    showToast('保存したレシートを削除しました。');
  }

  async function processQueue() {
    if (state.processingQueue) return;
    state.processingQueue = true;
    try {
      const jobs = await listQueuedAnalyses();
      for (const job of jobs) {
        if (job.nextAttemptAt && Date.now() < job.nextAttemptAt) continue;
        try {
          await submitAnalysis({ imageBase64: job.imageBase64, mimeType: job.mimeType, clientDate: job.clientDate });
          await deleteQueuedAnalysis(job.id);
        } catch (error) {
          const disposition = await handleFailure(job, error);
          // レート制限中は同じバケットを使う残りジョブも失敗するだけなので打ち切る。
          if (disposition === QUEUE_DISPOSITION.RETRY_LATER) break;
        }
      }
      const remaining = await refreshQueueStatus();
      scheduleAutoRetry(remaining);
    } catch (error) {
      console.error('[queue]', error);
    } finally {
      state.processingQueue = false;
    }
  }

  function wire() {
    ui.retryQueueBtn.addEventListener('click', () => void processQueue());
    ui.queueList.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-action]');
      if (!button) return;
      if (button.dataset.action === 'retry') void retryQueueJob(button.dataset.id);
      if (button.dataset.action === 'delete') void deleteQueueJob(button.dataset.id);
    });
    window.addEventListener('online', () => void processQueue());
  }

  return { refreshQueueStatus, processQueue, wire };
}
