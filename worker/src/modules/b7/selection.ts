import { CURRENT_TOPIC } from '../b1/core/topic-revision'
import { V2ProfileSuggestions } from '@prism/shared/domain/profile'
import { ApiError } from '../../lib/errors'
import type { SqlExecutor } from '../../store/schema'

export interface SelectedProfile {
  id: string
  category: string
  slot: string | null
  text: string
  revision: number
  sourceMatterId: string | null
  sourceMessageId: string | null
}

export function selectProfiles(sql: SqlExecutor, userId: string, topic: string, selectedProfileIds: unknown): SelectedProfile[] {
  const columns = `SELECT profile_id AS id,category,slot,text,revision,source_matter_id AS sourceMatterId,
    source_message_id AS sourceMessageId FROM profile WHERE user_id=?`
  if (Array.isArray(selectedProfileIds)) {
    return [...new Set(selectedProfileIds)].map(id => {
      const found = sql.exec(columns + ' AND profile_id=?', userId, id).toArray()[0]
      if (!found) throw new ApiError(404, 'NOT_FOUND', '所选档案不存在。')
      return found as unknown as SelectedProfile
    })
  }
  const rows = sql.exec(columns + ' ORDER BY updated_at DESC,profile_id', userId).toArray() as unknown as SelectedProfile[]
  const suggested = new Set(V2ProfileSuggestions(rows, topic))
  return rows.filter(row => suggested.has(row.id))
}

export function installSelectedProfiles(sql: SqlExecutor, matterId: string, profiles: SelectedProfile[], now: number) {
  const constraints = profiles.filter(p => !p.slot && p.category === 'constraints')
  for (const item of profiles) {
    sql.exec(`INSERT INTO profile_snapshot(matter_id,profile_id,profile_revision_number,category,slot,text,source_matter_id,
      source_message_id,selected_at) VALUES(?,?,?,?,?,?,?,?,?)`, matterId, item.id, item.revision, item.category, item.slot,
      item.text, item.sourceMatterId, item.sourceMessageId, now)
    // The shared checklist accepts one unambiguous standing constraint as the limit slot.
    const slot = item.slot ?? (constraints.length === 1 && constraints[0].id === item.id &&
      !profiles.some(p => p.slot === 'limit') ? 'limit' : null)
    if (!slot) continue
    // A selected profile may cover the same slot as another profile. Keep the final selection
    // for that slot. The topic explicitly entered for this matter always takes precedence.
    sql.exec(`INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,profile_id,updated_at,topic_revision)
      VALUES(?, ?, ?, 'confirmed','profile',?,?,${CURRENT_TOPIC}) ON CONFLICT(matter_id,topic_revision,slot) DO UPDATE SET carried_from_topic_revision=NULL,
      value_text=excluded.value_text,profile_id=excluded.profile_id,source_message_id=NULL,note_status=NULL,
      background_sources_json=NULL,updated_at=excluded.updated_at
      WHERE checklist_item.origin='profile'`, matterId, slot, item.text, item.id, now)
  }
}

// Versions and archives keep the selected revision and provenance, including when the
// original profile, its revisions or the source matter are subsequently removed.
export function freezeProfiles(sql: SqlExecutor, matterId: string) {
  return sql.exec(`SELECT profile_id AS id,profile_revision_number AS revision,category,slot,text,
    source_matter_id AS sourceMatterId,source_message_id AS sourceMessageId,selected_at AS selectedAt
    FROM profile_snapshot WHERE matter_id=? ORDER BY selected_at,profile_id`, matterId).toArray().map(row => ({
      id: String(row.id), revision: Number(row.revision), category: String(row.category), text: String(row.text),
      ...(row.slot ? { slot: String(row.slot) } : {}),
      sourceMatterId: row.sourceMatterId, sourceMessageId: row.sourceMessageId,
      created: Number(row.selectedAt), updated: Number(row.selectedAt), selectedAt: Number(row.selectedAt),
    }))
}
