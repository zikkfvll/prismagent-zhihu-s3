import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  assertOutsideCheckout, BGE_ASSETS, BGE_MODEL_REPO, BGE_REVISION, defaultModelDir, sha256File, verifyModelDir,
} from '../src/onnx.ts'

export async function fetchModel(options: { dir?: string, verifyOnly?: boolean } = {}) {
  const folder = assertOutsideCheckout(options.dir ?? defaultModelDir())
  if (options.verifyOnly) return verifyModelDir(folder)
  mkdirSync(folder, { recursive: true })
  const files: Record<string, string> = {}
  for (const asset of BGE_ASSETS) {
    const dest = assertOutsideCheckout(join(folder, asset.file))
    if (existsSync(dest)) {
      const actual = await sha256File(dest)
      if (actual !== asset.sha256) throw new Error(`cached_sha256_mismatch:${asset.file}:${actual}`)
      files[asset.file] = dest
      continue
    }
    const url = `https://huggingface.co/${BGE_MODEL_REPO}/resolve/${BGE_REVISION}/${asset.remote}`
    const tmp = join(folder, `.${asset.file}.${process.pid}.${Date.now()}.tmp`)
    try {
      const res = await fetch(url, { redirect: 'follow' })
      if (!res.ok || !res.body) throw new Error(`download_failed:${asset.file}:HTTP_${res.status}`)
      let bytes = 0
      const hash = createHash('sha256')
      const out = createWriteStream(tmp)
      const reader = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream<Uint8Array>)
      reader.on('data', (chunk: Buffer) => {
        bytes += chunk.byteLength
        if (bytes > asset.maxBytes) reader.destroy(new Error(`asset_too_large:${asset.file}`))
        hash.update(chunk)
      })
      await pipeline(reader, out)
      const actual = hash.digest('hex')
      if (actual !== asset.sha256) throw new Error(`download_sha256_mismatch:${asset.file}:${actual}`)
      renameSync(tmp, dest)
      files[asset.file] = dest
    } catch (error) {
      rmSync(tmp, { force: true })
      throw error
    }
  }
  return { folder, files }
}

if (import.meta.main) {
  const verifyOnly = process.argv.includes('--verify-only')
  const dirArg = process.argv.find(a => a.startsWith('--dir='))?.slice('--dir='.length)
  const result = await fetchModel({ dir: dirArg, verifyOnly })
  console.log(JSON.stringify({ ok: true, repo: BGE_MODEL_REPO, revision: BGE_REVISION, ...result }, null, 2))
}
