'use strict';
// Unified failed-task list + manual retry (item 22).
//
// Sources are aggregated read-only from existing state; nothing here keeps
// its own queue. Every entry is desensitized by construction: no email
// addresses, subjects, tokens, channel configs or raw error text cross
// this boundary — only kinds, counts, stages/codes and stable categories
// (health-status.safeFailure).
const { describe } = require('./backup-diagnostics');
const { safeFailure } = require('./health-status');

function parseStatus(raw) {
  try { const data = JSON.parse(raw); return data && typeof data === 'object' ? data : {}; }
  catch { return {}; }
}

function collect(storage, backupControl) {
  const db = storage.db;
  const tasks = [];

  // Backup failures (latest per kind) + pending WebDAV upload.
  const failures = db.prepare(
    `SELECT action, metadata, created_at FROM audit_events
     WHERE action LIKE 'backup.%.failed' ORDER BY rowid DESC LIMIT 20`).all();
  const seenKinds = new Set();
  for (const row of failures) {
    const kind = row.action.split('.')[1];
    if (seenKinds.has(kind)) continue;
    seenKinds.add(kind);
    let data = {};
    try { data = JSON.parse(row.metadata) || {}; } catch {}
    const detail = data.stage ? describe(data.stage, data.code) : { stage: null, code: 'UNKNOWN', retryable: true };
    tasks.push({
      id: 'backup:' + kind, kind: 'backup', state: 'failed', at: row.created_at,
      retryable: kind === 'manual' || kind === 'auto',
      reason: kind === 'preview' || kind === 'verify'
        ? '校验/演练失败需先核对备份文件本身，不自动重跑'
        : kind === 'restore' ? '恢复暂存失败需重新选择备份并确认'
        : kind === 'upload' ? '上传失败请在备份列表对该备份重新上传，或等待待补传任务' : null,
      detail: { backupKind: kind, stage: detail.stage, code: detail.code },
    });
  }
  const pending = backupControl?.davPending?.();
  if (pending) tasks.push({
    id: 'backup:upload-pending', kind: 'backup', state: 'pending', at: null,
    retryable: true, reason: null,
    detail: { backupKind: 'upload', backupId: pending.id, nextRetryAt: pending.after },
  });

  // Notification deliveries that failed (waiting or exhausted).
  const deliveries = db.prepare(
    `SELECT rowid, channel_id, status, created_at FROM notification_deliveries
     WHERE status LIKE '%"state":"failed"%' ORDER BY rowid DESC LIMIT 50`).all();
  for (const row of deliveries) {
    const meta = parseStatus(row.status);
    const attempts = Number.isInteger(meta.attempts) ? meta.attempts : 0;
    const channel = db.prepare('SELECT type FROM notification_channels WHERE id=?').get(row.channel_id);
    tasks.push({
      id: 'delivery:' + row.rowid, kind: 'notification', state: 'failed',
      at: meta.updatedAt || row.created_at, retryable: true, reason: null,
      detail: {
        channelType: channel?.type || 'unknown', attempts,
        exhausted: attempts >= 3,
        nextRetryAt: meta.nextRetryAt || null,
        failure: safeFailure(meta.error || '', 'delivery_failed').code,
      },
    });
  }

  // Mail accounts whose last sync failed.
  const accounts = db.prepare(
    `SELECT a.id, a.user_id, a.provider, a.payload FROM mail_accounts a
     JOIN users u ON u.id = a.user_id AND u.enabled = 1`).all();
  for (const row of accounts) {
    let account;
    try { account = storage.decrypt(row.payload); } catch { continue; }
    if (account.syncStatus !== 'failed') continue;
    tasks.push({
      id: 'sync:' + row.id, kind: 'sync', state: 'failed',
      at: account.lastSyncAt || null, retryable: true, reason: null,
      detail: {
        provider: row.provider,
        failures: Number.isInteger(account.syncFailures) ? account.syncFailures : 0,
        nextSyncAt: account.nextSyncAt || null,
        failure: safeFailure(account.lastSyncError || '', 'sync_failed').code,
      },
      _userId: row.user_id, _accountId: row.id,
    });
  }

  // Scheduled mail: blocked can be re-queued by the owner; uncertain must
  // never be auto-resent (duplicate-send risk) and is listed read-only.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scheduled_mail'").get()) {
    const rows = db.prepare(
      "SELECT id, state, due FROM scheduled_mail WHERE state IN ('blocked','uncertain','expired') ORDER BY due LIMIT 50").all();
    for (const row of rows) tasks.push({
      id: 'outbox:' + row.id, kind: 'scheduled-mail', state: row.state,
      at: new Date(row.due).toISOString(),
      retryable: row.state === 'blocked',
      reason: row.state === 'uncertain'
        ? '发送结果不确定，为避免重复发送不能直接重试，请先核对已发送邮件'
        : row.state === 'expired' ? '已过期，请在定时发件箱中重新编辑发送' : null,
      detail: { due: row.due },
    });
  }
  return tasks;
}

function publicTask(task) {
  const { _userId, _accountId, ...rest } = task;
  return rest;
}

function registerTasks(app, { storage, auth, backupControl, retryNotifications, syncAccount }) {
  const url = '/api/v1/system/tasks';
  function owner(req, res) {
    res.set('Cache-Control', 'private, no-store');
    if (req.user?.role !== 'owner') { res.status(403).json({ message: '仅限 Owner' }); return false; }
    return true;
  }
  app.get(url, (req, res) => {
    if (!owner(req, res)) return;
    try {
      const tasks = collect(storage, backupControl).map(publicTask);
      res.json({
        success: true, tasks,
        summary: {
          total: tasks.length,
          retryable: tasks.filter(t => t.retryable).length,
          byKind: Object.fromEntries([...new Set(tasks.map(t => t.kind))]
            .map(kind => [kind, tasks.filter(t => t.kind === kind).length])),
        },
      });
    } catch { res.status(503).json({ success: false, message: '任务列表暂时不可用，请稍后重试。' }); }
  });

  app.post(url + '/:id/retry', async (req, res) => {
    if (!owner(req, res)) return;
    const id = req.params.id;
    const task = collect(storage, backupControl).find(t => t.id === id);
    if (!task) return res.status(404).json({ success: false, message: '任务不存在或已恢复' });
    if (!task.retryable)
      return res.status(409).json({ success: false, message: task.reason || '该任务不能直接重试' });
    try {
      let result = {};
      if (task.kind === 'backup') {
        const kind = task.detail.backupKind;
        result = kind === 'upload'
          ? await backupControl.retry(req.user, 'upload', task.detail.backupId)
          : await backupControl.retry(req.user, 'manual');
        result = { backupId: result.id || null };
      } else if (task.kind === 'notification') {
        const rowid = Number(id.split(':')[1]);
        const row = storage.db.prepare('SELECT status FROM notification_deliveries WHERE rowid=?').get(rowid);
        const meta = parseStatus(row?.status);
        if (meta.state !== 'failed') return res.status(409).json({ success: false, message: '投递状态已变化，请刷新' });
        // Manual retry grants a fresh attempt budget while keeping the
        // prior attempt count on record.
        storage.db.prepare('UPDATE notification_deliveries SET status=? WHERE rowid=?')
          .run(JSON.stringify({ ...meta, state: 'failed', attempts: 0, priorAttempts: meta.attempts || 0,
            nextRetryAt: 0, manualRetryAt: new Date().toISOString(), error: null }), rowid);
        await retryNotifications();
        const after = parseStatus(storage.db.prepare('SELECT status FROM notification_deliveries WHERE rowid=?').get(rowid)?.status);
        result = { state: after.state || 'unknown', attempts: after.attempts ?? null };
      } else if (task.kind === 'sync') {
        await syncAccount(task._userId, task._accountId);
        result = { state: 'sync-requested' };
      } else if (task.kind === 'scheduled-mail') {
        const outboxId = id.slice('outbox:'.length);
        const changed = storage.db.prepare(
          "UPDATE scheduled_mail SET state='pending', due=? WHERE id=? AND state='blocked'")
          .run(Date.now(), outboxId).changes;
        if (!changed) return res.status(409).json({ success: false, message: '定时邮件状态已变化，请刷新' });
        result = { state: 'pending' };
      }
      auth.audit(req.user, 'task.retry', 'instance', id, { kind: task.kind });
      res.json({ success: true, id, kind: task.kind, result });
    } catch (error) {
      auth.audit(req.user, 'task.retry.failed', 'instance', id, { kind: task.kind });
      const busy = error.code === 'TASK_BUSY';
      res.status(busy ? 409 : 502).json({ success: false,
        message: busy ? '已有备份任务进行中，请稍后重试' : '重试未完成，请刷新任务列表核对状态' });
    }
  });
}

module.exports = { registerTasks, collect };
