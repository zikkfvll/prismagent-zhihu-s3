import { fail } from '../routes/types.ts'

export const MAX_MATERIAL_FILE_BYTES = 256 * 1024
export const MAX_MATERIAL_CHARS = 100_000

const ALLOWED_EXT = /\.(?:txt|md)$/i
const BINARY_MAGIC: readonly Buffer[] = [
  Buffer.from('%PDF-'),
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), // PNG
  Buffer.from([0xff, 0xd8, 0xff]), // JPEG
  Buffer.from('GIF87a'),
  Buffer.from('GIF89a'),
  Buffer.from([0x50, 0x4b, 0x03, 0x04]), // ZIP / DOCX / XLSX
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]), // ELF
  Buffer.from([0x1f, 0x8b]), // GZIP
  Buffer.from([0xca, 0xfe, 0xba, 0xbe]), // Mach-O / Java class
  Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), // Mach-O 64
  Buffer.from([0x4d, 0x5a]), // PE / EXE
]
const CONTROL_CHAR = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/

export interface DecodedMaterial {
  text: string
  encoding: 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be' | 'gb18030'
  bytes: number
  filename?: string
}

function validateFilename(filename: unknown): string {
  if (typeof filename !== 'string') fail(400, 'invalid')
  const name = filename.trim()
  if (!name || name.length > 255 || /[/\\\x00]/.test(name)) fail(400, 'invalid')
  if (!ALLOWED_EXT.test(name)) fail(400, 'unsupported_file_type')
  return name
}

function isBinaryBuffer(buf: Buffer, hasUtf16Bom: boolean): boolean {
  for (const magic of BINARY_MAGIC) {
    if (buf.length >= magic.length && buf.subarray(0, magic.length).equals(magic)) return true
  }
  if (!hasUtf16Bom && buf.includes(0x00)) return true
  return false
}

function decodeBuffer(buf: Buffer): { text: string; encoding: DecodedMaterial['encoding'] } {
  const hasUtf8Bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
  const hasUtf16LeBom = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe
  const hasUtf16BeBom = buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff
  const hasUtf16Bom = hasUtf16LeBom || hasUtf16BeBom

  if (isBinaryBuffer(buf, hasUtf16Bom)) fail(400, 'binary_file')

  if (hasUtf8Bom) {
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(3)), encoding: 'utf-8-bom' }
    } catch { fail(400, 'invalid_encoding') }
  }
  if (hasUtf16LeBom) {
    try {
      return { text: new TextDecoder('utf-16le', { fatal: true }).decode(buf.subarray(2)), encoding: 'utf-16le' }
    } catch { fail(400, 'invalid_encoding') }
  }
  if (hasUtf16BeBom) {
    try {
      return { text: new TextDecoder('utf-16be', { fatal: true }).decode(buf.subarray(2)), encoding: 'utf-16be' }
    } catch { fail(400, 'invalid_encoding') }
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'utf-8' }
  } catch {
    try {
      return { text: new TextDecoder('gb18030', { fatal: true }).decode(buf), encoding: 'gb18030' }
    } catch { fail(400, 'invalid_encoding') }
  }
}

export function decodeMaterialInput(input: {
  text?: unknown
  filename?: unknown
  contentBase64?: unknown
}): DecodedMaterial {
  const filename = input.filename !== undefined ? validateFilename(input.filename) : undefined
  if (input.contentBase64 !== undefined) {
    if (input.text !== undefined || !filename || typeof input.contentBase64 !== 'string') fail(400, 'invalid')
    const compact = input.contentBase64.replace(/\s+/g, '')
    if (!compact || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) fail(400, 'invalid')
    const buf = Buffer.from(compact, 'base64')
    if (!buf.length) fail(400, 'invalid')
    if (buf.length > MAX_MATERIAL_FILE_BYTES) fail(413, 'too_large')
    const { text, encoding } = decodeBuffer(buf)
    if (CONTROL_CHAR.test(text)) fail(400, 'binary_file')
    if (!text.trim()) fail(400, 'invalid')
    if (text.length > MAX_MATERIAL_CHARS) fail(413, 'too_large')
    return { text, encoding, bytes: buf.length, filename }
  }
  if (typeof input.text !== 'string' || !input.text.trim()) fail(400, 'invalid')
  if (CONTROL_CHAR.test(input.text)) fail(400, 'binary_file')
  if (input.text.length > MAX_MATERIAL_CHARS) fail(413, 'too_large')
  return { text: input.text, encoding: 'utf-8', bytes: Buffer.byteLength(input.text, 'utf8'), filename }
}
