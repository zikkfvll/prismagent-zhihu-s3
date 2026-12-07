import { ApiError } from '../../../lib/errors'
import type { SqlExecutor } from '../../../store/schema'
import { enqueueJob } from './jobs'

export const DRAFT_WEEK_MS = 7 * 24 * 60 * 60 * 1000

type Row = Record<string, unknown>
const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const number = (value: unknown): number => Number(value ?? 0)

export interface DraftReconcileResult {
  visible: boolean
  expiresAt: number | null
  /** 回查 RPC 失败/结果不明：保留目录行与正文，等下一轮 alarm 重试，不能误清理。 */
  needsCleanup?: boolean
  uncertain?: boolean
}

/**
 * 03 §3.2：目录到期后先回查 MatterDO 的 last_user_commit_at，再按 max(旧期限, 首次提交+7天)
 * 条件更新同一未保存、未删除、期限仍为旧值的目录行。不能把旧许可直接当成仍然有效。
 */
export async function reconcileExpiredDraft(
  sql: SqlExecutor,
  userId: string,
  matterId: string,
  now: number,
  lastUserCommitAt: () => Promise<number | null | undefined>,
): Promise<DraftReconcileResult> {
  const row = sql.exec('SELECT * FROM matter WHERE matter_id = ? AND deleted_at IS NULL', matterId).toArray()[0]
  if (!row || text(row.user_id) !== userId) return { visible: false, expiresAt: null }
  if (number(row.is_saved) === 1) return { visible: true, expiresAt: row.expires_at === null ? null : number(row.expires_at) }
  const oldExpires = row.expires_at === null || row.expires_at === undefined ? null : number(row.expires_at)
  if (oldExpires !== null && now < oldExpires) return { visible: true, expiresAt: oldExpires }

  const last = await lastUserCommitAt()
  if (last === undefined) return { visible: false, expiresAt: null, uncertain: true }
  if (last !== null) {
    const extended = Math.max(oldExpires ?? 0, last + DRAFT_WEEK_MS)
    if (extended > now) {
      sql.exec(`UPDATE matter SET expires_at = ?, updated_at = ?
        WHERE matter_id = ? AND user_id = ? AND is_saved = 0 AND deleted_at IS NULL AND expires_at IS ?`,
      extended, now, matterId, userId, oldExpires)
      const reread = sql.exec('SELECT is_saved, expires_at, deleted_at FROM matter WHERE matter_id = ?', matterId).toArray()[0]
      if (reread?.is_saved === 1 && reread.deleted_at === null) return { visible: true, expiresAt: null }
      if (reread && reread.deleted_at === null && number(reread.expires_at) > now) {
        return { visible: true, expiresAt: number(reread.expires_at) }
      }
      return { visible: false, expiresAt: null }
    }
  }

  // 核查期间另一路有效操作可能已续期：标记删除前再读一次当前目录。
  const current = sql.exec('SELECT is_saved, expires_at, deleted_at FROM matter WHERE matter_id = ? AND user_id = ?', matterId, userId).toArray()[0]
  if (current?.is_saved === 1 && current.deleted_at === null) return { visible: true, expiresAt: null }
  if (current && current.deleted_at === null && Number(current.expires_at) > now) {
    return { visible: true, expiresAt: Number(current.expires_at) }
  }
  if (!current || current.deleted_at !== null) return { visible: false, expiresAt: null }
  return { visible: false, expiresAt: oldExpires, needsCleanup: true }
}

/** The visitor queue calls this only after binding its cleanup generation. */
export function retireExpiredDraft(sql: SqlExecutor, userId: string, matterId: string, now: number, expiresAt: number | null) {
  const updated = sql.exec(`UPDATE matter SET deleted_at = ?, updated_at = ?
    WHERE matter_id = ? AND user_id = ? AND is_saved = 0 AND deleted_at IS NULL AND expires_at IS ? RETURNING matter_id`,
  now, now, matterId, userId, expiresAt).toArray().length > 0
  if (updated) {
    revokeDraftComparisons(sql, userId, matterId, now)
    enqueueJob(sql, 'purge_matter', userId, { matterId }, now)
  }
  return updated
}

export function revokeDraftComparisons(sql: SqlExecutor, userId: string, matterId: string, now: number) {
  sql.exec("DELETE FROM comparison_confirmation WHERE user_id=? AND target_kind='matter' AND target_id=?", userId, matterId)
  sql.exec(`UPDATE authorization_record SET status='revoked',revoked_at=? WHERE user_id=?
    AND purpose='judgment_comparison' AND target_kind='matter' AND target_id=? AND status='authorized'`,
    now, userId, matterId)
}

export function assertDraftDeletable(row: Row | undefined, userId: string): Row {
  if (!row || text(row.user_id) !== userId || row.deleted_at) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
  if (number(row.is_saved) === 1) throw new ApiError(422, 'RULE_VIOLATION', '事项已保存。', { reason: 'matter_saved' })
  return row
}
