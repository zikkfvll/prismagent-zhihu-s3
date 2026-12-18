import { bm25, byRank, dot, fuse, sha256, unit, type Encoder, type Ranked } from '@prism/retrieval'
import type { Invalidate, Invalidation, RankItem, Ranker } from './types.ts'

export type RankMode = 'rrf' | 'vector' | 'lexical'

export interface MemoryRankerOptions {
  mode?: RankMode
  limit?: number
  maxCacheEntries?: number
}

export interface MemoryRanker {
  readonly rank: Ranker
  readonly invalidate: Invalidate
  readonly cacheSize: () => number
  readonly clear: () => void
}

function itemBody(item: Readonly<RankItem>): string {
  return [item.subject, item.slot, item.value, item.unit, item.quote].filter(Boolean).join(' ')
}

function contentHash(item: Readonly<RankItem>): string {
  return sha256(JSON.stringify([item.subject, item.slot, item.value, item.unit, item.polarity, item.quote]))
}

function cacheKey(encoderVersion: string, hash: string): string {
  return `${encoderVersion}\0${hash}`
}

export function createMemoryRanker(encoder: Encoder, options: MemoryRankerOptions = {}): MemoryRanker {
  const mode = options.mode ?? 'rrf'
  const limit = options.limit ?? 3
  const maxCache = options.maxCacheEntries ?? 4096
  if (!['rrf', 'vector', 'lexical'].includes(mode)) throw new Error('invalid_rank_mode')
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new Error('invalid_rank_limit')
  if (!Number.isSafeInteger(maxCache) || maxCache < 1) throw new Error('invalid_cache_limit')

  const cache = new Map<string, { key: string, vector: Float32Array }>()
  const seenEvents = new Set<string>()
  let generation = 0

  function put(id: string, key: string, vector: Float32Array) {
    cache.delete(id)
    cache.set(id, { key, vector })
    while (cache.size > maxCache) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }

  async function vectorRank(query: string, items: readonly Readonly<RankItem>[]): Promise<Ranked[]> {
    const startGen = generation
    const vectors = new Array<Float32Array>(items.length)
    const missing: { index: number, id: string, key: string, body: string }[] = []

    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      const key = cacheKey(encoder.version, contentHash(item))
      const cached = cache.get(item.id)
      if (cached && cached.key === key) {
        put(item.id, key, cached.vector)
        vectors[i] = cached.vector
      } else {
        missing.push({ index: i, id: item.id, key, body: itemBody(item) })
      }
    }

    const qVec = unit(await encoder.query(query), encoder.dimensions)
    const encoded = missing.length ? await encoder.documents(missing.map(m => m.body)) : []
    if (encoded.length !== missing.length) throw new Error('incomplete_embedding_batch')

    for (let i = 0; i < missing.length; i++) {
      const vec = unit(encoded[i], encoder.dimensions)
      const target = missing[i]
      vectors[target.index] = vec
      if (generation === startGen) put(target.id, target.key, vec)
    }

    return items.map((item, i) => ({
      key: item.id,
      score: dot(vectors[i], qVec),
    })).sort(byRank).slice(0, 20)
  }

  const rank: Ranker = async (query, items) => {
    if (!items.length || !query.trim()) return []
    const lexical = mode === 'vector'
      ? []
      : bm25(query, items.map(item => ({ key: item.id, body: itemBody(item) })))
    const vector = mode === 'lexical' ? [] : await vectorRank(query, items)
    const merged = mode === 'rrf' ? fuse([lexical, vector]) : (mode === 'lexical' ? lexical : vector)
    return merged.slice(0, limit).map(r => r.key)
  }

  const invalidate: Invalidate = async (event: Readonly<Invalidation>) => {
    if (seenEvents.has(event.eventId)) return
    seenEvents.add(event.eventId)
    if (seenEvents.size > maxCache) {
      const oldest = seenEvents.values().next().value
      if (oldest !== undefined) seenEvents.delete(oldest)
    }
    if (event.reason === 'revoke' || event.reason === 'delete' || event.reason === 'correct') {
      generation++
      for (const id of event.factIds) cache.delete(id)
    }
  }

  return {
    rank,
    invalidate,
    cacheSize: () => cache.size,
    clear: () => { generation++; cache.clear() },
  }
}
