import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  assertOutsideCheckout, BGE_DIMENSIONS, BGE_ENCODER_VERSION, BGE_REVISION, BertWordPieceTokenizer,
  defaultModelDir, dot, onnxEncoder, verifyModelDir,
} from '../src/index.ts'

test('编码器版本包含模型修订号，模型目录校验拒绝仓库内路径和错误哈希', async () => {
  assert.ok(BGE_ENCODER_VERSION.includes(BGE_REVISION))
  assert.throws(() => assertOutsideCheckout(join(process.cwd(), 'models')), /model_dir_must_be_outside_checkout/)
  assert.throws(() => assertOutsideCheckout(process.cwd()), /model_dir_must_be_outside_checkout/)
  const dir = mkdtempSync(join(tmpdir(), 'prism-onnx-check-'))
  try {
    symlinkSync(process.cwd(), join(dir, 'via-link'), 'junction')
    assert.throws(() => assertOutsideCheckout(join(dir, 'via-link', 'not-made')), /model_dir_must_be_outside_checkout/)
    await assert.rejects(() => verifyModelDir(dir), /missing_model_asset/)
    writeFileSync(join(dir, 'tokenizer.json'), '{}', 'utf8')
    writeFileSync(join(dir, 'model_quantized.onnx'), 'bad', 'utf8')
    await assert.rejects(() => verifyModelDir(dir), /sha256_mismatch/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('BertWordPieceTokenizer 处理中文、标点、子词、超长词、截断与批对齐', () => {
  const tok = new BertWordPieceTokenizer({
    added_tokens: [
      { id: 0, content: '[PAD]', special: true },
      { id: 100, content: '[UNK]', special: true },
      { id: 101, content: '[CLS]', special: true },
      { id: 102, content: '[SEP]', special: true },
    ],
    normalizer: { type: 'BertNormalizer', clean_text: true, handle_chinese_chars: true, strip_accents: null, lowercase: false },
    model: {
      type: 'WordPiece', unk_token: '[UNK]', continuing_subword_prefix: '##', max_input_chars_per_word: 10,
      vocab: {
        '[PAD]': 0, '[UNK]': 100, '[CLS]': 101, '[SEP]': 102,
        '我': 10, '们': 11, '。': 12, 'play': 13, '##ing': 14, 'A': 15, '-': 16,
      },
    },
  }, 6)
  assert.deepEqual(tok.encode('我们playing。'), [101, 10, 11, 13, 14, 102])
  assert.deepEqual(tok.encode('A-playing'), [101, 15, 16, 13, 14, 102])
  assert.deepEqual(tok.encode('abcdefghijk'), [101, 100, 102])
  assert.deepEqual(tok.encode('我们\u0000\uFFFD。'), [101, 10, 11, 12, 102])
  assert.deepEqual(tok.encode('我们[UNK]'), [101, 10, 11, 100, 102])
  const batch = tok.encodeBatch(['我', '我们。'])
  assert.equal(batch.batchSize, 2)
  assert.equal(batch.seqLen, 5)
  assert.deepEqual(Array.from(batch.inputIds), [101n, 10n, 102n, 0n, 0n, 101n, 10n, 11n, 12n, 102n])
  assert.deepEqual(Array.from(batch.attentionMask), [1n, 1n, 1n, 0n, 0n, 1n, 1n, 1n, 1n, 1n])
  assert.deepEqual(Array.from(batch.tokenTypeIds), Array(10).fill(0n))
})

test('本地存在固定模型时，进程内 ONNX 编码器返回 512 维单位向量并支持关闭', async t => {
  const folder = defaultModelDir()
  if (!existsSync(join(folder, 'model_quantized.onnx')) || !existsSync(join(folder, 'tokenizer.json'))) {
    t.skip('model weights not fetched locally')
    return
  }
  const handle = await onnxEncoder({ modelDir: folder, threads: 2 })
  try {
    assert.equal(handle.encoder.dimensions, BGE_DIMENSIONS)
    assert.equal(handle.encoder.version, BGE_ENCODER_VERSION)
    const q = await handle.encoder.query('汇报语言')
    const [a, b] = await handle.encoder.documents(['我的汇报语言选英语。', '门开在南侧。'])
    assert.equal(q.length, 512)
    assert.ok(dot(q, a) > dot(q, b))
    assert.deepEqual(await handle.encoder.documents([]), [])
  } finally {
    await handle.close()
  }
  await assert.rejects(() => handle.encoder.query('已关闭'), /encoder_closed/)
})
