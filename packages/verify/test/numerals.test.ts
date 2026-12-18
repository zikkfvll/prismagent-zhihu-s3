import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { extractQuantities, parseZhNumber } from '../src/numbers.ts'
import { extractClocks, extractDates } from '../src/time.ts'

const raw = readFileSync(new URL('fixtures/numerals.json', import.meta.url))
const digest = readFileSync(new URL('fixtures/SHA256.txt', import.meta.url), 'utf8').split(/\s+/)[0]
assert.equal(digest, '9645dd7d0f5c021f83a6d3fa2845778807e517f5e250598e2f37edb8460486c0')
assert.equal(createHash('sha256').update(raw).digest('hex'), digest)
const fixtures: {
  quantities: [string, number, string][]
  digits: [string, number][]
  dates: [string, number, number, number][]
  clocks: [string, number][]
} = JSON.parse(raw.toString('utf8'))

for (const [text, value, unit] of fixtures.quantities) {
  test(`中文数量 · ${text}`, () => {
    const qs = extractQuantities(text, 3)
    assert.equal(qs.length, 1)
    assert.equal(qs[0].value, value)
    assert.equal(qs[0].unitRaw, unit)
    assert.deepEqual(qs[0].span, { start: 3, end: 3 + text.length, text })
    assert.deepEqual(extractClocks(text), [])
  })
}
for (const [text, value] of fixtures.digits) {
  test(`中文数字 · ${text}`, () => assert.equal(parseZhNumber(text), value))
}
for (const [text, year, month, day] of fixtures.dates) {
  test(`中文日期 · ${text}`, () => {
    assert.deepEqual(extractDates(text).map(d => [d.year, d.month, d.day]), [[year, month, day]])
    assert.deepEqual(extractQuantities(text), [])
  })
}
for (const [text, minutes] of fixtures.clocks) {
  test(`中文时刻 · ${text}`, () => {
    assert.deepEqual(extractClocks(text).map(c => c.minutes), [minutes])
    assert.deepEqual(extractQuantities(text), [])
  })
}

test('中文数量支持数字与单位间空白（如 48 万元 / 35 分钟）', () => {
  const q1 = extractQuantities('总年包 48 万元，通勤单程 35 分钟')
  assert.equal(q1.length, 2)
  assert.equal(q1[0].value, 48)
  assert.equal(q1[0].unitRaw, '万元')
  assert.equal(q1[1].value, 35)
  assert.equal(q1[1].unitRaw, '分钟')
})
