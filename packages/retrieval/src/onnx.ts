import { createHash } from 'node:crypto'
import { createReadStream, existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Tensor } from 'onnxruntime-node'
import { BertWordPieceTokenizer } from './tokenizer.ts'
import { uint, unit, type Encoder } from './types.ts'

export const BGE_MODEL_REPO = 'Xenova/bge-small-zh-v1.5'
export const BGE_MODEL_NAME = 'bge-small-zh-v1.5'
export const BGE_REVISION = '75c43b069aac4d136ba6bc1122f995fedcfd2781'
export const BGE_QUERY_PREFIX = '为这个句子生成表示以用于检索相关文章：'
export const BGE_DIMENSIONS = 512
export const BGE_ENCODER_VERSION = `${BGE_MODEL_REPO}@${BGE_REVISION}/quant-cls-prefix-v1`
export const BGE_ASSETS = [
  {
    remote: 'tokenizer.json',
    file: 'tokenizer.json',
    sha256: '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
    maxBytes: 16 * 1024 * 1024,
  },
  {
    remote: 'onnx/model_quantized.onnx',
    file: 'model_quantized.onnx',
    sha256: '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc',
    maxBytes: 64 * 1024 * 1024,
  },
] as const

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

export function assertOutsideCheckout(dir: string): string {
  const resolved = resolve(dir)
  // 目标目录可能还未创建。检查已存在的最近祖先，避免经软链接把模型写回仓库。
  let ancestor = resolved
  while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor)
  for (const path of [resolved, realpathSync(ancestor)]) {
    const rel = relative(repoRoot, path)
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) {
      throw new Error('model_dir_must_be_outside_checkout')
    }
  }
  return resolved
}

export function defaultModelDir(baseDir = process.env.PRISM_MODEL_DIR ?? join(homedir(), '.prismagent', 'models')): string {
  return assertOutsideCheckout(join(baseDir, BGE_MODEL_NAME, BGE_REVISION))
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

export async function verifyModelDir(folder = defaultModelDir()): Promise<{ folder: string, files: Record<string, string> }> {
  const resolved = assertOutsideCheckout(folder)
  const files: Record<string, string> = {}
  for (const asset of BGE_ASSETS) {
    const dest = assertOutsideCheckout(join(resolved, asset.file))
    if (!existsSync(dest)) throw new Error('missing_model_asset:' + asset.file)
    const actual = await sha256File(dest)
    if (actual !== asset.sha256) throw new Error(`sha256_mismatch:${asset.file}:${actual}`)
    files[asset.file] = dest
  }
  return { folder: resolved, files }
}

export interface OnnxEncoderOptions {
  modelDir?: string
  threads?: number
  batchSize?: number
  maxLength?: number
}

export interface OnnxEncoderHandle {
  encoder: Encoder
  tokenizer: BertWordPieceTokenizer
  modelDir: string
  threads: number
  close(): Promise<void>
}

export async function onnxEncoder(options: OnnxEncoderOptions = {}): Promise<OnnxEncoderHandle> {
  const threads = uint(options.threads ?? 2, 1, 32)
  const batchSize = uint(options.batchSize ?? 8, 1, 64)
  const maxLength = uint(options.maxLength ?? 512, 8, 512)
  const { folder, files } = await verifyModelDir(options.modelDir)
  const tokenizer = BertWordPieceTokenizer.fromFile(files['tokenizer.json'], maxLength)
  // 词法检索及默认记忆路径无需初始化原生库。
  const ort = await import('onnxruntime-node')
  const session = await ort.InferenceSession.create(files['model_quantized.onnx'], {
    executionProviders: ['cpu'],
    intraOpNumThreads: threads,
    interOpNumThreads: 1,
    executionMode: 'sequential',
    extra: { session: { intra_op: { allow_spinning: '0' } } },
  })
  const inputNames = new Set(session.inputNames)
  const outputName = session.outputNames[0]
  let closed = false
  let queue: Promise<unknown> = Promise.resolve()

  function infer(texts: readonly string[]): Promise<Float32Array[]> {
    const run = queue.then(() => inferSerial(texts))
    queue = run.then(() => {}, () => {})
    return run
  }

  async function inferSerial(texts: readonly string[]): Promise<Float32Array[]> {
    if (closed) throw new Error('encoder_closed')
    if (!texts.length) return []
    const batch = tokenizer.encodeBatch(texts)
    const dims = [batch.batchSize, batch.seqLen]
    const feeds: Record<string, Tensor> = {}
    if (inputNames.has('input_ids')) feeds.input_ids = new ort.Tensor('int64', batch.inputIds, dims)
    if (inputNames.has('attention_mask')) feeds.attention_mask = new ort.Tensor('int64', batch.attentionMask, dims)
    if (inputNames.has('token_type_ids')) feeds.token_type_ids = new ort.Tensor('int64', batch.tokenTypeIds, dims)
    const outputs = await session.run(feeds)
    const out = outputs[outputName]
    if (!out || !(out.data instanceof Float32Array)) throw new Error('invalid_onnx_output')
    const data = out.data
    const stride = batch.seqLen * BGE_DIMENSIONS
    const results: Float32Array[] = []
    for (let i = 0; i < batch.batchSize; i++) {
      const base = i * stride
      let normSq = 0
      for (let d = 0; d < BGE_DIMENSIONS; d++) {
        const v = data[base + d]
        if (!Number.isFinite(v)) throw new Error('non_finite_embedding')
        normSq += v * v
      }
      const inv = 1 / Math.sqrt(normSq)
      if (!Number.isFinite(inv)) throw new Error('zero_norm_embedding')
      const vec = new Float32Array(BGE_DIMENSIONS)
      for (let d = 0; d < BGE_DIMENSIONS; d++) vec[d] = data[base + d] * inv
      results.push(unit(vec, BGE_DIMENSIONS))
    }
    return results
  }

  const encoder: Encoder = {
    version: maxLength === 512 && batchSize === 8 ? BGE_ENCODER_VERSION :
      `${BGE_ENCODER_VERSION}/max-${maxLength}/batch-${batchSize}`,
    dimensions: BGE_DIMENSIONS,
    async query(text: string) {
      return (await infer([BGE_QUERY_PREFIX + text]))[0]
    },
    async documents(texts: string[]) {
      const results: Float32Array[] = []
      for (let i = 0; i < texts.length; i += batchSize) {
        results.push(...await infer(texts.slice(i, i + batchSize)))
      }
      return results
    },
  }

  return {
    encoder,
    tokenizer,
    modelDir: folder,
    threads,
    async close() {
      if (closed) return
      closed = true
      await queue
      await session.release()
    },
  }
}
