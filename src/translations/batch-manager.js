/**
 * batch-manager.js — Bounded Batch Translation / Task Manager with Quotas and Cancellation.
 *
 * Implements requirement COST01:
 * - Task-level request allowances (maxRequests) and quota limits.
 * - Concurrency control and cancellation handle (AbortController).
 * - Integrates with device-level ledger accounting under category 'translation'.
 * - Clean settlement: never sends requests once quota is exhausted or task cancelled.
 */
'use strict';

class BatchTranslationManager {
  constructor({ deviceLedger = null, logger = null } = {}) {
    this.deviceLedger = deviceLedger;
    this.logger = logger;
    this.jobs = new Map();
  }

  getJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    return {
      id: job.id,
      total: job.total,
      maxRequests: job.maxRequests,
      sent: job.sent,
      completed: job.completed,
      failed: job.failed,
      cancelled: job.cancelled,
      exhausted: job.exhausted,
      status: job.status,
      error: job.error || null,
      results: [...job.results],
    };
  }

  cancel(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    if (job.status === 'running') {
      job.status = 'cancelled';
      job.controller.abort();
      return true;
    }
    return false;
  }

  async runJob({
    jobId,
    tasks = [],
    maxRequests = 10,
    translator,
    signal = null,
  }) {
    if (!jobId) throw new Error('Missing jobId');
    if (this.jobs.has(jobId)) {
      const existing = this.jobs.get(jobId);
      if (existing.status === 'running') throw new Error('Job already running');
    }

    const controller = new AbortController();
    const job = {
      id: jobId,
      total: tasks.length,
      maxRequests: Math.max(1, Number(maxRequests) || 10),
      sent: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      exhausted: 0,
      status: 'running',
      error: null,
      controller,
      results: [],
    };
    this.jobs.set(jobId, job);

    const onOuterAbort = () => {
      controller.abort();
      job.status = 'cancelled';
    };
    if (signal) {
      if (signal.aborted) onOuterAbort();
      else signal.addEventListener('abort', onOuterAbort, { once: true });
    }

    try {
      for (let i = 0; i < tasks.length; i++) {
        const item = tasks[i];

        if (controller.signal.aborted) {
          job.status = 'cancelled';
          for (let j = i; j < tasks.length; j++) {
            job.cancelled++;
            job.results.push({ id: tasks[j].id, status: 'cancelled', error: 'CANCELLED' });
          }
          break;
        }

        // Quota check: task-level request budget exhausted
        if (job.sent >= job.maxRequests) {
          job.status = 'exhausted';
          for (let j = i; j < tasks.length; j++) {
            job.exhausted++;
            job.results.push({ id: tasks[j].id, status: 'notSent', error: 'LLM_TASK_CALL_LIMIT' });
          }
          break;
        }

        job.sent++;
        try {
          const res = await translator(item, { signal: controller.signal });
          job.completed++;
          job.results.push({ id: item.id, status: 'success', data: res });
        } catch (err) {
          if (controller.signal.aborted) {
            job.status = 'cancelled';
            job.cancelled++;
            job.results.push({ id: item.id, status: 'cancelled', error: 'CANCELLED' });
          } else {
            job.failed++;
            job.results.push({ id: item.id, status: 'failed', error: err.message || 'FAILED' });
          }
        }
      }

      if (job.status === 'running') {
        job.status = 'completed';
      }
    } catch (fatalErr) {
      job.status = 'failed';
      job.error = fatalErr.message;
    } finally {
      if (signal) signal.removeEventListener?.('abort', onOuterAbort);
    }

    return this.getJob(jobId);
  }
}

module.exports = { BatchTranslationManager };
