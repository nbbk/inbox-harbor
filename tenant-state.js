const { UserRepository } = require('./repository');

// Compatibility projection for the pre-v2 handlers.  It is intentionally built
// from relation rows on every request boundary: no process-global gData may be
// used to authorize a tenant resource.
function loadTenantState(storage, userId) {
  const repo = new UserRepository(storage, userId);
  // Cache only within this projection. Sync mutates its mail array between reads.
  let accounts,mails,channels,rules,tombstones;
  return {
    repo,
    get accounts(){return accounts??=repo.list('accounts').map((row) => ({ ...row.payload, id: row.id, storageCreatedAt: row.created_at, storageUpdatedAt: row.updated_at }));},
    get mails(){return mails??=repo.list('messages').map(projectMail);},
    get channels(){return channels??=repo.list('channels').map((row) => ({ ...row.payload, id: row.id, type: row.type }));},
    get rules(){return rules??=repo.list('rules').map((row) => ({ ...row.payload, id: row.id }));},
    get tombstones(){return tombstones??=repo.list('tombstones').map((row) => row.mail_id);}
  };
}
function projectMail(row){
    // id is the local relational id used by the API. Preserve the provider's id
    // separately so dedupe and tombstones survive a database UUID assignment.
    const sourceId = String(row.payload.sourceId || row.payload.providerMessageId || row.payload.id || row.id);
    const provider = row.payload.provider || '';
    const accountId = row.account_id || row.payload.accountId || null;
    return { ...row.payload, id: row.id, sourceId, providerMessageId: sourceId, sourceKey: row.payload.sourceKey || `${accountId || ''}:${provider}:${sourceId}`, accountId, storageCreatedAt: row.created_at, storageUpdatedAt: row.updated_at };
}
function enforceQuota(storage, userId, kind) {
  const quota = require("./quota-groups").effective(storage.db,userId);
  const table = kind === 'accounts' ? 'mail_accounts' : 'notification_channels';
  const limit = kind === 'accounts' ? quota.mail_account_limit : quota.notification_limit;
  if (Number.isInteger(limit) && limit >= 0 && storage.db.prepare(`SELECT count(*) AS count FROM ${table} WHERE user_id=?`).get(userId).count >= limit) throw new Error('已达到当前账户配额');
}
module.exports = { projectMail, loadTenantState, enforceQuota };
