import { randomBytes } from 'node:crypto'
import {
  appendFileSync, closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync,
  renameSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { sql } from 'kysely'
import type { Db, ErasedPart } from '@prism/db'
import { hash } from './access.ts'

const valid = (value: string) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const random = () => randomBytes(32).toString('hex')
function read(file: string) {
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.mode & 0o077) throw new Error('unsafe_journal_file')
  return readFileSync(file, 'utf8')
}

function replace(dir: string, name: string, text: string) {
  const temp = join(dir, random() + '.tmp')
  writeFileSync(temp, text, { flag: 'wx', mode: 0o600, flush: true })
  renameSync(temp, join(dir, name))
  const descriptor = openSync(dir, 'r')
  try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
}

export function ratePersistence(dir: string, established=false) {
  const path=join(dir,'rate.key'), state=join(dir,'rate.windows')
  const keyPresent=existsSync(path), dataPresent=existsSync(state)
  if ((!keyPresent && dataPresent) || established && (!keyPresent || !dataPresent)) throw new Error('missing_rate_snapshot')
  if (!keyPresent) replace(dir,'rate.key',random())
  if (!dataPresent) replace(dir,'rate.windows','[]')
  const key=read(path)
  if (!valid(key)) throw new Error('invalid_rate_key')
  return {
    key: Buffer.from(key, 'hex'),
    load: () => read(state),
    save: (data: string) => replace(dir, 'rate.windows', data),
  }
}

export type Item = { parent:string, topic:number, kind:ErasedPart }
export type Marker = { target: string, requestHash: string, createdAt: number, part?:Item }
export const targetKey = (owner: string, matter: string) => hash(owner + '/' + matter)
export const objectHash = (target: string, kind: string, id: string) => hash(JSON.stringify([target, kind, id]))

function chain(previous: string, entry: Marker) {
  const part = entry.part
  return hash(JSON.stringify([previous,entry.target,entry.requestHash,entry.createdAt,
    ...(part ? [part.parent,part.topic,part.kind] : [])]))
}

// Only hashes and a timestamp, outside MySQL and outside content backups.
// Appending + fsync precedes the seal transaction's commit. A crash between
// append and head replacement is recoverable. Losing any prefix fails closed.
export class DeletionJournal {
  #dir: string
  #file: string
  #head: string
  #size: number
  #entries = new Map<string, Marker>()

  constructor(dir: string, seed: string) {
    this.#dir = dir
    this.#file = join(dir, 'deletions.log')
    const contents = read(this.#file)
    this.#size = Buffer.byteLength(contents)
    const lines = contents.split('\n')
    if (!valid(seed) || lines.shift() !== seed || lines.pop() !== '') throw new Error('invalid_deletion_log')
    const head = read(join(dir, 'deletions.head'))
    let previous = seed
    let matched = previous === head
    for (const line of lines) {
      const { entry, digest } = JSON.parse(line)
      const item = entry.part
      if (item !== undefined && (!item || !valid(item.parent) || !Number.isSafeInteger(item.topic) || item.topic<1 ||
          !['fact','sharing','archive','source','version'].includes(item.kind))) throw new Error('invalid_deletion_log')
      if (!valid(entry.target) || !valid(entry.requestHash) || !Number.isSafeInteger(entry.createdAt) ||
          entry.createdAt < 0 || this.#entries.has(entry.target) || chain(previous, entry) !== digest) {
        throw new Error('invalid_deletion_log')
      }
      previous = digest
      matched ||= previous === head
      this.#entries.set(entry.target, entry)
    }
    if (!matched) throw new Error('missing_deletion_record')
    if (previous !== head) replace(dir, 'deletions.head', previous)
    this.#head = previous
  }

  get(target: string) { return this.#entries.get(target) }
  values() { return this.#entries.values() }

  append(entry: Marker) {
    const known = this.get(entry.target)
    if (known) {
      if (entry.requestHash !== known.requestHash) throw new Error('conflicting_deletion')
      return
    }
    if (read(join(this.#dir, 'deletions.head')) !== this.#head) throw new Error('stale_deletion_writer')
    const digest = chain(this.#head, entry)
    const stat = lstatSync(this.#file)
    if (!stat.isFile() || stat.mode & 0o077 || stat.size !== this.#size) throw new Error('missing_deletion_record')
    const line = JSON.stringify({ entry, digest }) + '\n'
    appendFileSync(this.#file, line, { flush: true, mode: 0o600 })
    this.#size += Buffer.byteLength(line)
    this.#entries.set(entry.target, entry)
    this.#head = digest
    replace(this.#dir, 'deletions.head', digest)
  }
}

export async function openJournal(db: Db, dir: string) {
  const { rows: [origin] } = await sql<{ seed: string }>`select seed from isolation_origin where singleton=1`.execute(db)
  let seed = origin?.seed
  if (!seed) {
    if ((await sql`select 1 from matter limit 1`.execute(db)).rows.length ||
        (await sql`select 1 from isolation_tombstone limit 1`.execute(db)).rows.length ||
        existsSync(join(dir, 'deletions.head')) || existsSync(join(dir, 'deletions.log'))) {
      throw new Error('missing_journal_binding')
    }
    seed = random()
    writeFileSync(join(dir, 'deletions.log'), seed + '\n', { flag: 'wx', mode: 0o600, flush: true })
    replace(dir, 'deletions.head', seed)
    await sql`insert into isolation_origin values(1, ${seed})`.execute(db)
  }
  const journal = new DeletionJournal(dir, seed)
  const { rows } = await sql<{ target: string, request_hash: string }>`select target, request_hash from isolation_tombstone`.execute(db)
  if (rows.some(row => journal.get(row.target)?.requestHash !== row.request_hash)) throw new Error('missing_deletion_record')
  return journal
}
