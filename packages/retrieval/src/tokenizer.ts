import { readFileSync } from 'node:fs'

interface AddedToken {
  id: number
  content: string
  special?: boolean
}

interface TokenizerJson {
  added_tokens?: AddedToken[]
  normalizer?: {
    type?: string
    clean_text?: boolean
    handle_chinese_chars?: boolean
    strip_accents?: boolean | null
    lowercase?: boolean
  }
  model?: {
    type?: string
    unk_token?: string
    continuing_subword_prefix?: string
    max_input_chars_per_word?: number
    vocab?: Record<string, number>
  }
}

export interface EncodedBatch {
  inputIds: BigInt64Array
  attentionMask: BigInt64Array
  tokenTypeIds: BigInt64Array
  batchSize: number
  seqLen: number
  ids: number[][]
}

function isWhitespace(cp: number, ch: string): boolean {
  return cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d || /\p{Zs}/u.test(ch)
}

function isControl(cp: number, ch: string): boolean {
  if (cp === 0x09 || cp === 0x0a || cp === 0x0d) return false
  return /\p{C}/u.test(ch)
}

function isChineseChar(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x20000 && cp <= 0x2a6df) ||
    (cp >= 0x2a700 && cp <= 0x2b73f) ||
    (cp >= 0x2b740 && cp <= 0x2b81f) ||
    (cp >= 0x2b820 && cp <= 0x2ceaf) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x2f800 && cp <= 0x2fa1f)
  )
}

function isBertPunctuation(cp: number, ch: string): boolean {
  if (
    (cp >= 33 && cp <= 47) ||
    (cp >= 58 && cp <= 64) ||
    (cp >= 91 && cp <= 96) ||
    (cp >= 123 && cp <= 126)
  ) return true
  return /\p{P}/u.test(ch)
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export class BertWordPieceTokenizer {
  readonly vocab: Map<string, number>
  readonly clsId: number
  readonly sepId: number
  readonly padId: number
  readonly unkId: number
  readonly prefix: string
  readonly maxChars: number
  readonly cleanText: boolean
  readonly handleChinese: boolean
  readonly lowercase: boolean
  readonly stripAccents: boolean
  readonly maxLength: number
  private readonly added: Map<string, number>
  private readonly addedSplit: RegExp | null

  constructor(config: TokenizerJson, maxLength = 512) {
    if (config.model?.type !== 'WordPiece' || !config.model.vocab) {
      throw new Error('unsupported_tokenizer_model')
    }
    this.vocab = new Map(Object.entries(config.model.vocab))
    const unk = config.model.unk_token ?? '[UNK]'
    this.unkId = this.vocab.get(unk) ?? 100
    this.clsId = this.vocab.get('[CLS]') ?? 101
    this.sepId = this.vocab.get('[SEP]') ?? 102
    this.padId = this.vocab.get('[PAD]') ?? 0
    this.prefix = config.model.continuing_subword_prefix ?? '##'
    this.maxChars = config.model.max_input_chars_per_word ?? 100
    this.cleanText = config.normalizer?.clean_text ?? true
    this.handleChinese = config.normalizer?.handle_chinese_chars ?? true
    this.lowercase = config.normalizer?.lowercase ?? false
    this.stripAccents = config.normalizer?.strip_accents ?? this.lowercase
    this.maxLength = maxLength
    this.added = new Map()
    for (const tok of config.added_tokens ?? []) {
      this.added.set(tok.content, tok.id)
    }
    const literals = [...this.added.keys()].sort((a, b) => b.length - a.length)
    this.addedSplit = literals.length ? new RegExp(`(${literals.map(escapeRegex).join('|')})`, 'g') : null
  }

  static fromFile(path: string, maxLength = 512): BertWordPieceTokenizer {
    return new BertWordPieceTokenizer(JSON.parse(readFileSync(path, 'utf8')) as TokenizerJson, maxLength)
  }

  private normalize(text: string): string {
    let out = ''
    for (const ch of text) {
      const cp = ch.codePointAt(0)!
      if (this.cleanText) {
        if (cp === 0 || cp === 0xfffd || isControl(cp, ch)) continue
        if (isWhitespace(cp, ch)) {
          out += ' '
          continue
        }
      }
      if (this.handleChinese && isChineseChar(cp)) {
        out += ' ' + ch + ' '
        continue
      }
      let piece = this.lowercase ? ch.toLowerCase() : ch
      if (this.stripAccents) piece = piece.normalize('NFD').replace(/\p{Mn}/gu, '')
      out += piece
    }
    return out
  }

  private preTokenize(text: string): string[] {
    const tokens: string[] = []
    let current = ''
    for (const ch of text) {
      const cp = ch.codePointAt(0)!
      if (isWhitespace(cp, ch)) {
        if (current) { tokens.push(current); current = '' }
      } else if (isBertPunctuation(cp, ch)) {
        if (current) { tokens.push(current); current = '' }
        tokens.push(ch)
      } else {
        current += ch
      }
    }
    if (current) tokens.push(current)
    return tokens
  }

  private wordPiece(word: string): number[] {
    const chars = Array.from(word)
    if (chars.length > this.maxChars) return [this.unkId]
    const ids: number[] = []
    let start = 0
    while (start < chars.length) {
      let end = chars.length
      let found: number | undefined
      while (start < end) {
        const sub = (start > 0 ? this.prefix : '') + chars.slice(start, end).join('')
        const id = this.vocab.get(sub)
        if (id !== undefined) {
          found = id
          break
        }
        end--
      }
      if (found === undefined) return [this.unkId]
      ids.push(found)
      start = end
    }
    return ids
  }

  encode(text: string): number[] {
    const body: number[] = []
    const segments = this.addedSplit ? text.split(this.addedSplit) : [text]
    for (const seg of segments) {
      if (!seg) continue
      const special = this.added.get(seg)
      if (special !== undefined) {
        body.push(special)
        continue
      }
      for (const word of this.preTokenize(this.normalize(seg))) {
        body.push(...this.wordPiece(word))
      }
    }
    const maxBody = Math.max(0, this.maxLength - 2)
    return [this.clsId, ...body.slice(0, maxBody), this.sepId]
  }

  encodeBatch(texts: readonly string[]): EncodedBatch {
    const ids = texts.map(t => this.encode(t))
    const batchSize = ids.length
    const seqLen = batchSize ? Math.max(...ids.map(r => r.length)) : 0
    const total = batchSize * seqLen
    const inputIds = new BigInt64Array(total)
    const attentionMask = new BigInt64Array(total)
    const tokenTypeIds = new BigInt64Array(total)
    if (this.padId !== 0) inputIds.fill(BigInt(this.padId))
    for (let i = 0; i < batchSize; i++) {
      const row = ids[i]
      const base = i * seqLen
      for (let j = 0; j < row.length; j++) {
        inputIds[base + j] = BigInt(row[j])
        attentionMask[base + j] = 1n
      }
    }
    return { inputIds, attentionMask, tokenTypeIds, batchSize, seqLen, ids }
  }
}
