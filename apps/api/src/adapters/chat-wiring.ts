import { memoryRead, sameScope, type ContextRead, type ContextRow, type ResolvedSource, type Scope } from '@prism/agent-core'
import { mysqlRunStore, type Db, type Session } from '@prism/db'
import type { Materials } from './materials.ts'
import { memoryBinding, recallMemory, validMemories, type Selection } from './memory.ts'

export interface Wiring {
  db:Db, session:Session, scope:Scope, currentId:string, rows:ContextRow[], memory:boolean, materials?:Materials, selected?:Selection, turn?:string
}

// 每轮新建。排序只执行一次，后续步骤、重试和出段均重验原绑定，不把换版条目配到旧代号。
export async function chatWiring({db,session,scope,currentId,rows,memory,materials,selected,turn}:Wiring) {
  const current = rows.find(r => r.id === currentId && r.kind === 'message' && r.role === 'user')
  if (!current) throw new Error('missing_current')
  const at = (connection:Db) => memoryBinding(connection,session,scope,turn ?? currentId)
  const memories = memory ? await recallMemory(at(db),scope,current.text,selected) : []
  const verifyExternal = async (tx:Db, target:Scope, sources:ResolvedSource[], now:number) => {
    if (!sameScope(scope,target)) return false
    const remembered = sources.filter(s => s.kind === 'memory')
    const material = sources.filter(s => s.kind !== 'memory')
    return (!remembered.length || memory && await validMemories(at(tx),remembered,now,selected)) &&
      (!material.length || !!materials && await materials.verify(tx,material))
  }
  const runs = mysqlRunStore(db,session,{verifyExternal,
    dependencies: () => [...memories,...materials?.rows ?? []].map(row=>row.evidence!),
  })
  const read:ContextRead = {scoped(target,signal) {
    if (!sameScope(scope,target)) throw new Error('stale_authority')
    const bound = [...memories,...materials?.rows ?? []]
    const reader = memoryRead([...rows,...bound]).scoped(target)
    return { ...reader, searchMaterials:materials?.searchMaterials, async snapshot(filter) {
      signal?.throwIfAborted()
      const dependencies = [...memories,...materials?.rows ?? []].map(r => r.evidence!)
      if (dependencies.length && !await verifyExternal(db,target,dependencies,filter.nowMs)) throw new Error('stale_reference')
      return reader.snapshot(filter)
    }, async relevant(query) {
      const other = await reader.relevant(query)
      return [...bound,...other.filter(r => !bound.some(b => b.id === r.id))]
    }}
  }}
  // 本地协议模拟器只按本次工具目录已给出的代号摘一句，实际发布仍须通过 D 的冻结窗口校验。
  const excerpt = (ref:string) => {
    const index = Number(ref.slice(1))-1
    if (ref.startsWith('u')) return memories[index]?.text
    if (ref.startsWith('s')) return materials?.rows[index]?.text
    if (ref.startsWith('m')) return current.text
  }
  return {runs,read,excerpt}
}
