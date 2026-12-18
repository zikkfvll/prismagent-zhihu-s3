import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(PKG_ROOT, '..', '..')
// 冻结提交 2bd0b9e8，防止数据和随附哈希被一起替换。
const FROZEN = '7d0c530c1bf1d1366251e5ba80fbb03f8e0b8f9d6e7acb831bbbf138b4c71399'

export function han8gramsRaw(str: string): Set<string> {
  const out = new Set<string>()
  for (const run of str.matchAll(/[\u4e00-\u9fff]{8,}/g)) {
    const s = run[0]
    for (let i = 0; i <= s.length - 8; i++) out.add(s.slice(i, i + 8))
  }
  return out
}

export function han8gramsStripped(str: string): Set<string> {
  const out = new Set<string>()
  const only = str.replace(/[^\u4e00-\u9fff]/g, '')
  for (let i = 0; i <= only.length - 8; i++) out.add(only.slice(i, i + 8))
  return out
}

function collectJsonStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) collectJsonStrings(item, out)
  else if (value && typeof value === 'object') for (const v of Object.values(value)) collectJsonStrings(v, out)
  return out
}

function listFilesRecursive(targetPath: string): string[] {
  if (!fs.existsSync(targetPath)) return []
  const stat = fs.statSync(targetPath)
  if (stat.isFile()) return [targetPath]
  const out: string[] = []
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    out.push(...listFilesRecursive(path.join(targetPath, entry.name)))
  }
  return out
}

function extractFileGrams(files: readonly string[], mode: 'raw' | 'stripped'): Set<string> {
  const fn = mode === 'raw' ? han8gramsRaw : han8gramsStripped
  const out = new Set<string>()
  for (const file of files) {
    if (!fs.existsSync(file)) continue
    const content = fs.readFileSync(file, 'utf8')
    if (file.endsWith('.json')) {
      for (const s of collectJsonStrings(JSON.parse(content))) {
        for (const g of fn(s)) out.add(g)
      }
    } else if (file.endsWith('.jsonl')) {
      for (const line of content.split(/\r?\n/)) {
        if (!line.trim()) continue
        for (const s of collectJsonStrings(JSON.parse(line))) {
          for (const g of fn(s)) out.add(g)
        }
      }
    } else {
      for (const line of content.split(/\r?\n/)) {
        for (const g of fn(line)) out.add(g)
      }
    }
  }
  return out
}

export interface OverlapTargetResult {
  readonly name: string
  readonly paths: readonly string[]
  readonly fileCount: number
  readonly rawOverlap: readonly string[]
  readonly strippedOverlap: readonly string[]
}

export interface OverlapReport {
  readonly sha256Verified: boolean
  readonly expectedSha256: string
  readonly actualSha256: string
  readonly testRawGrams: number
  readonly testStrippedGrams: number
  readonly targets: readonly OverlapTargetResult[]
  readonly passed: boolean
}

export function runOverlapCheck(): OverlapReport {
  const testFile = path.join(PKG_ROOT, 'data', 'test.json')
  const shaFile = path.join(PKG_ROOT, 'data', 'SHA256.txt')
  const expectedSha256 = fs.readFileSync(shaFile, 'utf8').trim().split(/\s+/)[0] ?? ''
  const actualSha256 = crypto.createHash('sha256').update(fs.readFileSync(testFile)).digest('hex')
  const sha256Verified = expectedSha256 === FROZEN && actualSha256 === FROZEN

  const testRaw = extractFileGrams([testFile], 'raw')
  const testStripped = extractFileGrams([testFile], 'stripped')

  // 缺少其他分支时明确列为未测。提供仓外只读副本时，三组都要齐全。
  const peers = process.env.VERIFY_PEERS_ROOT
  const specs: readonly { name: string; relPaths: readonly string[]; peer?: boolean }[] = [
    { name: 'verify_src', relPaths: ['packages/verify/src'] },
    { name: 'verify_dev', relPaths: ['packages/verify/data/dev.json'] },
    { name: 'eval_r11', relPaths: ['packages/eval/r11'], peer: true },
    { name: 'memory_holdout_v2', relPaths: ['packages/eval/src/memory/corpus/holdout-v2.json'], peer: true },
    { name: 'delivery_labels', relPaths: ['packages/eval/fixtures/delivery-labels'], peer: true },
    {
      name: 'memory_holdout_and_corpus',
      relPaths: [
        'packages/eval/src/memory/corpus/holdout.json',
        'packages/eval/src/memory/corpus/calibration.json',
        'packages/eval/src/memory/corpus/development.json',
      ],
    },
    {
      name: 'retrieval_holdout_and_corpus',
      relPaths: [
        'packages/eval/src/retrieval/holdout.jsonl',
        'packages/eval/src/retrieval/fixtures.ts',
        'packages/eval/src/retrieval/bench-data.ts',
      ],
    },
    {
      name: 'other_eval_fixtures',
      relPaths: [
        'eval/fixtures/v1/cases.json',
        'eval/fixtures/v2/families.json',
        'packages/eval/src/real/stories.ts',
      ],
    },
  ]

  const targets: OverlapTargetResult[] = []
  let passed = sha256Verified

  for (const spec of specs) {
    const absFiles = spec.relPaths.flatMap(rel => {
      const files = listFilesRecursive(path.join(spec.peer && peers ? peers : REPO_ROOT, rel))
      if (!files.length && (!spec.peer || peers)) throw new Error(`missing_overlap_target:${rel}`)
      return files
    })
    const rawSet = extractFileGrams(absFiles, 'raw')
    const stripSet = extractFileGrams(absFiles, 'stripped')
    const rawOverlap = [...testRaw].filter(g => rawSet.has(g))
    const strippedOverlap = [...testStripped].filter(g => stripSet.has(g))
    if (rawOverlap.length || strippedOverlap.length) passed = false
    targets.push({
      name: spec.name,
      paths: spec.relPaths,
      fileCount: absFiles.length,
      rawOverlap,
      strippedOverlap,
    })
  }

  return {
    sha256Verified,
    expectedSha256,
    actualSha256,
    testRawGrams: testRaw.size,
    testStrippedGrams: testStripped.size,
    targets,
    passed,
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = runOverlapCheck()
  console.log(`Test SHA-256 verified: ${report.sha256Verified} (${report.actualSha256})`)
  console.log(`Test 8-grams: raw=${report.testRawGrams}, stripped=${report.testStrippedGrams}`)
  for (const t of report.targets) {
    const status = t.fileCount === 0 ? 'absent_in_tree' : `${t.fileCount} files`
    console.log(
      `- ${t.name} (${status}): raw_overlap=${t.rawOverlap.length}, stripped_overlap=${t.strippedOverlap.length}`,
    )
  }
  if (!report.passed) process.exit(1)
}
