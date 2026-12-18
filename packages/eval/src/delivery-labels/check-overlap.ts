import { stories } from '../real/stories.ts'
import { pilot } from '../real/pilot.ts'
import { keys } from '../real/keys.ts'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export interface DeliveryLabelItem {
  id: string
  category: 'g2' | 'g3' | 'g4'
  split: 'dev' | 'test'
  domain: string
  scenario_group: string
  hard_case: string
  originals: string[]
  expected_extraction: {
    stop_asking: boolean
    corrections: { subject: string, old: string, new: string }[]
    refusals: { topic: string, active: boolean }[]
  }
  target?: string
  sentence: string
  label: boolean
  reason: string
}

export interface OverlapHit {
  id: string
  mode: 'raw' | 'normalized'
  substring: string
  referenceFile: string
}

const REFERENCE_FILES = [
  'packages/eval/src/real/stories.ts',
  'packages/eval/src/real/pilot.ts',
  'packages/eval/src/real/keys.ts',
  'eval/fixtures/v1/cases.json',
  'eval/fixtures/v2/families.json',
] as const

export const LABEL_FILES = [
  'g2-question.dev.json',
  'g2-question.test.json',
  'g3-stale.dev.json',
  'g3-stale.test.json',
  'g4-refusal.dev.json',
  'g4-refusal.test.json',
] as const

export const TEST_LABEL_FILES = [
  'g2-question.test.json',
  'g3-stale.test.json',
  'g4-refusal.test.json',
] as const

export function normalizeText(s: string): string {
  return s.replace(/[\s\p{P}\p{S}]/gu, '')
}

// 递归读取已拼接完的字符串，避免遗漏跨字面量的连续八字。
function extractStringsFromFile(absPath: string): string[] {
  const values: unknown = absPath.endsWith('/stories.ts') ? stories : absPath.endsWith('/pilot.ts') ? pilot :
    absPath.endsWith('/keys.ts') ? keys : JSON.parse(readFileSync(absPath,'utf8'))
  function strings(v: unknown): string[] {
    return typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []
  }
  return strings(values)
}

function itemTexts(item: DeliveryLabelItem): string[] {
  return [
    item.domain, item.hard_case, ...item.originals,
    ...(item.target ? [item.target] : []),
    item.sentence,
    item.reason,
    ...item.expected_extraction.corrections.flatMap(c => [c.subject, c.old, c.new]),
    ...item.expected_extraction.refusals.map(r => r.topic),
  ]
}

export function checkOverlap(rootDir: string, minLen = 8) {
  const fixturesDir = join(rootDir, 'packages/eval/fixtures/delivery-labels')
  const refs = REFERENCE_FILES.flatMap(rel =>
    extractStringsFromFile(join(rootDir, rel)).map(text => ({ file: rel, raw: text, norm: normalizeText(text) })))
  if (stories.length !== 12 || keys.length !== 12 || !pilot.story) throw new Error('missing_cards')
  const ids = new Set<string>()
  const items = LABEL_FILES.flatMap(name => {
    const data: DeliveryLabelItem[] = JSON.parse(readFileSync(join(fixturesDir,name),'utf8'))
    const count = name.includes('.dev.') ? 98 : 42
    if (data.length !== count || data.filter(x => x.label).length !== count/2 ||
      new Set(data.map(x=>x.scenario_group)).size !== count/2) throw new Error('invalid_distribution')
    for (const t of data) {
      if (ids.has(t.id) || !name.startsWith(t.category+'-') || !name.endsWith('.'+t.split+'.json') ||
        !t.originals.length || !t.reason || !t.sentence || !t.scenario_group || typeof t.label !== 'boolean' ||
        t.category === 'g2' && !t.target) throw new Error('invalid_label')
      ids.add(t.id)
    }
    return data
  })

  const hits: OverlapHit[] = []
  const rawRefIndex = new Map<string, string>()
  const normRefIndex = new Map<string, string>()
  for (const r of refs) {
    for (let i = 0; i <= r.raw.length - minLen; i++) {
      const sub = r.raw.slice(i, i + minLen)
      if (!sub.includes('\n') && !rawRefIndex.has(sub)) rawRefIndex.set(sub, r.file)
    }
    for (let i = 0; i <= r.norm.length - minLen; i++) {
      const sub = r.norm.slice(i, i + minLen)
      if (!normRefIndex.has(sub)) normRefIndex.set(sub, r.file)
    }
  }

  for (const item of items) {
    const texts = itemTexts(item)
    let rawFound = false
    let normFound = false
    for (const t of texts) {
      if (!rawFound && t.length >= minLen) {
        for (let i = 0; i <= t.length - minLen; i++) {
          const sub = t.slice(i, i + minLen)
          const ref = rawRefIndex.get(sub)
          if (ref) {
            hits.push({ id: item.id, mode: 'raw', substring: sub, referenceFile: ref })
            rawFound = true
            break
          }
        }
      }
      const nt = normalizeText(t)
      if (!normFound && nt.length >= minLen) {
        for (let i = 0; i <= nt.length - minLen; i++) {
          const sub = nt.slice(i, i + minLen)
          const ref = normRefIndex.get(sub)
          if (ref) {
            hits.push({ id: item.id, mode: 'normalized', substring: sub, referenceFile: ref })
            normFound = true
            break
          }
        }
      }
    }
  }

  const devGroups = new Set(items.filter(x => x.split === 'dev').map(x => `${x.category}:${x.scenario_group}`))
  const testGroups = new Set(items.filter(x => x.split === 'test').map(x => `${x.category}:${x.scenario_group}`))
  const leakedGroups = [...testGroups].filter(g => devGroups.has(g))

  const testHashes = Object.fromEntries(TEST_LABEL_FILES.map(name => {
    const bytes = readFileSync(join(fixturesDir, name))
    return [name, createHash('sha256').update(bytes).digest('hex')]
  }))

  const manifest = readFileSync(join(fixturesDir,'test-hashes.sha256'),'utf8').trim().split(/\r?\n/).sort()
  const checks = Object.entries(testHashes).map(([name,sum]) => sum+'  '+name).sort()
  if (JSON.stringify(checks) !== JSON.stringify(manifest)) throw new Error('frozen_set_changed')
  return {
    totalItems: items.length,
    referenceStrings: refs.length,
    rawHits: hits.filter(h => h.mode === 'raw'),
    normHits: hits.filter(h => h.mode === 'normalized'),
    leakedGroups,
    testHashes,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(import.meta.dirname, '../../../..')
  const result = checkOverlap(root, 8)
  console.log(JSON.stringify({
    totalItems: result.totalItems,
    referenceStrings: result.referenceStrings,
    rawHitCount: result.rawHits.length,
    normHitCount: result.normHits.length,
    leakedGroupCount: result.leakedGroups.length,
    testHashes: result.testHashes,
  }, null, 2))
  if (result.rawHits.length || result.normHits.length || result.leakedGroups.length) {
    console.error('Overlap / leakage detected:', {
      rawHits: result.rawHits.slice(0, 20),
      normHits: result.normHits.slice(0, 20),
      leakedGroups: result.leakedGroups,
    })
    process.exit(1)
  }
}
