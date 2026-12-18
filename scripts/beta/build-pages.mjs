// 内测子域的静态页：同一份定稿美术稿，数据走 /api/p1 适配层（构建开关 backend=p1）。旧站构建不受影响。
//   node scripts/beta/build-pages.mjs --out <目录>
import { mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { buildCompetitionPages } from '../competition-pages.mjs'

export const repoRoot = resolve(import.meta.dirname, '../..')

export async function buildBetaPages(out) {
  await rm(out, { recursive: true, force: true })
  await mkdir(out, { recursive: true })
  await buildCompetitionPages(repoRoot, out, { backend: 'p1' })
  return join(out, 'index.html')
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { out: { type: 'string' } } })
  if (!values.out) throw Error('用法：node scripts/beta/build-pages.mjs --out <目录>')
  await buildBetaPages(resolve(values.out))
  console.log('beta pages built')
}
