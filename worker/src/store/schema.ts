import initSql from '../../../scripts/sql/migrations/0001_init.sql'

import understandingSql from '../../../scripts/sql/migrations/0004_model_understanding.sql'
import strataReviewSql from '../../../scripts/sql/migrations/0003_strata_review.sql'
import chatNotesSql from '../../../scripts/sql/migrations/0005_chat_notes.sql'
import evidenceHeadlineSql from '../../../scripts/sql/migrations/0006_evidence_headline.sql'
import claimRevisionSql from '../../../scripts/sql/migrations/0007_claim_revision.sql'
import matterLedgerSql from '../../../scripts/sql/migrations/0008_matter_ledger.sql'
import ledgerDialogueSql from '../../../scripts/sql/migrations/0009_ledger_dialogue.sql'

import explanationsSql from '../../../scripts/sql/migrations/0010_explanations.sql'
import backgroundSourcesSql from '../../../scripts/sql/migrations/0011_background_sources.sql'

export interface SqlCursor {
  toArray(): Record<string, unknown>[]
  one(): Record<string, unknown>
}
export interface SqlExecutor {
  exec(query: string, ...bindings: unknown[]): SqlCursor
}

export interface Migration {
  version: number
  name: string
  sql: string
}

// 发布后不改写；后续改动追加 0002_…。
export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: '0001_init', sql: initSql },
  { version: 3, name: '0003_strata_review', sql: strataReviewSql },
  { version: 4, name: '0004_model_understanding', sql: understandingSql },
  { version: 5, name: '0005_chat_notes', sql: chatNotesSql },
  { version: 6, name: '0006_evidence_headline', sql: evidenceHeadlineSql },
  { version: 7, name: '0007_claim_revision', sql: claimRevisionSql },
  { version: 8, name: '0008_matter_ledger', sql: matterLedgerSql },
  { version: 9, name: '0009_ledger_dialogue', sql: ledgerDialogueSql },
  { version: 10, name: '0010_explanations', sql: explanationsSql },
  { version: 11, name: '0011_background_sources', sql: backgroundSourcesSql },
]

function hasTable(sql: SqlExecutor, name: string): boolean {
  return sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray().length > 0
}

function appliedVersion(sql: SqlExecutor): number {
  if (!hasTable(sql, 'schema_migration')) return 0
  const row = sql.exec('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migration').one()
  return Number(row.version ?? 0)
}

/**
 * 每个 DO 在第一个请求前调用。空库按顺序执行全部迁移；旧库只补未应用的版本。
 * 迁移脚本自带 schema_migration 表；执行后写入版本行。
 */
export type TransactionRunner = <T>(work: () => T) => T

export function ensureSchema(sql: SqlExecutor, now = Date.now(), transaction: TransactionRunner = (work) => work()): number {
  const current = appliedVersion(sql)
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue
    transaction(() => {
      sql.exec(migration.sql)
      const exists = hasTable(sql, 'schema_migration')
      if (!exists) throw new Error(`migration ${migration.name} did not create schema_migration`)
      sql.exec('INSERT OR IGNORE INTO schema_migration (version, name, applied_at) VALUES (?, ?, ?)', migration.version, migration.name, now)
    })
  }
  const pragma = sql.exec('PRAGMA foreign_keys').one()
  if (Number(pragma.foreign_keys) !== 1) throw new Error('foreign_keys is not enabled')
  return appliedVersion(sql)
}
