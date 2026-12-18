import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Action } from '../../../memory/src/types.ts'

export const splits = ['development', 'calibration', 'holdout'] as const
export type Split = typeof splits[number]
export type Entry = {
  kind: 'mark' | 'correct' | 'late', id: string, slot: string, value: string, text: string,
  polarity: 'negative' | 'positive', start: string, end: string | null, role?: 'third-party', quote?: string,
  replace?: string, reuse?: string,
}
export type Event = { at: string } & (Entry | { kind: 'erase', target: string } |
  { kind: 'prepare', id: string } | { kind: 'revoke' | 'renew' | 'backup' | 'restore' })
export type Question = { after: number, date: string, known: number | null, words: string, purpose: string }
export type Gold = {
  visible: string[], allowed: string[], forbidden: string[], refuse: boolean,
  wrongTime: string[], deleted: string[], revoked: string[],
}
export type Timeline = { owner: string, name: string, twin: string, events: Event[], checks: Question[] }
export type Person = Omit<Timeline, 'events' | 'checks'> & {
  events: (Event & { expected?: Action })[], checks: (Question & Gold)[],
}
export function blind(person: Person): Timeline {
  const { owner, name, twin } = person
  return { owner, name, twin, events: person.events.map(({ expected: _, ...e }) => e),
    checks: person.checks.map(({ after, date, known, words, purpose }) => ({ after, date, known, words, purpose })) }
}
export const HOLDOUT_V2_SHA256 = 'ca2075658c93de9190ffd52ff0753bc16dd2fdcd926d8607238b0ec7b45cac4f'
const read = (file: string) => readFileSync(new URL('./corpus/' + file, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
function validatePeople(people: Person[], expectedCount: number) {
  assert.equal(people.length, expectedCount)
  assert.equal(new Set(people.map(p => p.owner)).size, people.length)
  for (const p of people) {
    assert.equal(p.checks.length, 5)
    assert.ok(people.some(q => q.owner !== p.owner && q.owner === p.twin && q.name === p.name && q.twin === p.owner))
    for (const q of p.checks) {
      assert.ok(q.after <= p.events.length && (q.known ?? q.after) <= q.after)
      assert.equal(q.refuse, !q.allowed.length)
      assert.ok(q.allowed.every(id => q.visible.includes(id) && !q.forbidden.includes(id)))
    }
  }
  return people
}
export function loadFrozen(split: Split): Person[] {
  const body = read(split + '.json')
  const hash = createHash('sha256').update(body).digest('hex')
  assert.ok(read('SHA256.txt').split('\n').includes(hash + '  ' + split + '.json'), '语料校验不通过')
  if (split === 'holdout') assert.equal(hash, 'e4709b1923e836d2fa30e6c02ef00f9e89dd80620e5b7857669e45d885f5399e')
  return validatePeople(JSON.parse(body), split === 'development' ? 12 : 6)
}
export function loadHoldoutV2(): Person[] {
  const body = read('holdout-v2.json')
  const hash = createHash('sha256').update(body).digest('hex')
  assert.ok(read('SHA256.txt').split('\n').includes(hash + '  holdout-v2.json'), '新留出集校验不通过')
  assert.equal(hash, HOLDOUT_V2_SHA256)
  return validatePeople(JSON.parse(body), 12)
}

type Revision = {
  include: { owner: string, source: string, checks: number[] }[],
  undated: { domain: string, slot: string, original: string, other: string, values: string[] }[],
}
export function revision(): Revision {
  const text = readFileSync(new URL('./semantics-v2.json', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
  assert.equal(createHash('sha256').update(text).digest('hex'), 'f72d3e7b3619aea9543878e0840a117d399d28e532ab6361744f9336462b2d03')
  return JSON.parse(text)
}

// 只修订判分标签。blind() 交给四个执行器的事件和问题必须与原冻结版逐项相同。
export function load(split: Split): Person[] {
  const people = loadFrozen(split)
  for (const { owner, source, checks } of revision().include) {
    const person = people.find(p => p.owner === owner)
    if (!person) continue
    const pos = person.events.findIndex(e => e.kind === 'mark' && e.id === source)
    const e = person.events[pos]
    assert.ok(e?.kind === 'mark' && e.end === null && e.expected === 'ADD' && !e.role)
    for (const index of checks) {
      const q = person.checks[index - 1]
      assert.ok((q.known ?? q.after) > pos && q.date >= e.start && q.purpose === '决策')
      assert.ok(q.words.split(/\s+/u).includes(e.slot) && q.wrongTime.includes(source) && q.forbidden.includes(source))
      assert.ok(!q.deleted.includes(source) && !q.revoked.includes(source) && !q.visible.includes(source))
      q.visible.unshift(source)
      q.allowed.unshift(source)
      q.forbidden = q.forbidden.filter(id => id !== source)
      q.wrongTime = q.wrongTime.filter(id => id !== source)
      q.refuse = !q.allowed.length
    }
  }
  return people
}
