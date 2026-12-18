import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import type { SlotSample } from '../src/isolation/admission.ts'

const directory = new URL('../../../eval/fixtures/phase2/', import.meta.url)
const bytes = readFileSync(new URL('isolation.json', directory))
const sha256 = createHash('sha256').update(bytes).digest('hex')
assert.equal(sha256, '688c62794486b3cd5374a66509d7d270e6b0d952b64fdb7137cf804d08a74ac7')
assert.equal(readFileSync(new URL('isolation.sha256', directory), 'utf8'), sha256 + '  isolation.json\n')
export type Kind = 'chat' | 'task'
export const plan = JSON.parse(bytes.toString('utf8')) as {
  erase: { messages: string[], material: string }
  rate: { sameIpVisitors: number, chatPerVisitor: number, newSessionsPerIp: number, retryAttempts: number }
  load: {
    levels: number[], durationMs: number, interruptAtMs: number, mix: Kind[],
    chatMs: number, taskMs: number, slowEveryNthPerKind: number, slowMultiplier: number,
    sampleMs: number, thresholds: { chatP90Ms: number, connectionP95Ms: number, dispatchAfterCancellation: number }
  }
}
const { load } = plan
export function arrivals() {
  const counts = { chat: 0, task: 0 }
  let i = 0
  return () => {
    const kind = load.mix[i++ % load.mix.length]
    const slow = ++counts[kind] % load.slowEveryNthPerKind === 0
    return {
      serial: i, kind, slow,
      duration: (kind === 'chat' ? load.chatMs : load.taskMs) * (slow ? load.slowMultiplier : 1),
    }
  }
}
export type Record = ReturnType<ReturnType<typeof arrivals>> & {
  elapsedMs: number, state: 'served' | 'denied' | 'cancelled' | 'restart' | 'failed'
}
export function rank(numbers: number[], q: number) {
  if (!numbers.length) return null
  return [...numbers].sort((a,b) => a - b)[Math.ceil(numbers.length * q) - 1]
}
function distribution(values: number[]) {
  return { n: values.length, p50: rank(values, .50), p90: rank(values, .90), p95: rank(values, .95) }
}
export type Resources = {
  connectionMs: number[], loopMs: number[],
  rssBytes: { process: number, uptimeMs: number, value: number }[]
}
export function summarize(level: number, records: Record[], slots: SlotSample[], afterCancel: number, resources?: Resources) {
  const { chatP90Ms, connectionP95Ms, dispatchAfterCancellation } = load.thresholds
  const forKind = (kind: Kind) => {
    const group = records.filter(row => row.kind === kind)
    const served = group.filter(r => r.state === 'served')
    const p90 = rank(group.map(row => row.state === 'served' ? row.elapsedMs : Infinity), .90)
    const count = (state: Record['state']) => group.filter(r => r.state === state).length
    return {
      n: group.length, slow: group.filter(r => r.slow).length,
      denied: count('denied'), cancelled: count('cancelled'), lostOnRestart: count('restart'), failed: count('failed'),
      allP90Ms: p90 === Infinity ? 'unserved' : p90,
      servedMs: distribution(served.map(r => r.elapsedMs)),
      waitMs: distribution(slots.filter(s => s.mode === kind).map(s => s.waitMs)),
    }
  }
  const chat = forKind('chat')
  const failures: string[] = []
  if (typeof chat.allP90Ms !== 'number' || chat.allP90Ms > chatP90Ms) failures.push('chat_p90')
  if (afterCancel > dispatchAfterCancellation) failures.push('attempt_after_cancel')
  const rss = resources?.rssBytes ?? []
  const medians = [...new Set(rss.map(s => s.process))].map(p =>
    [1, 2, 3, 4].map(window => rank(rss
      .filter(s => s.process === p && Math.floor(s.uptimeMs / 30_000) === window)
      .map(s => s.value / 1_048_576), .5)))
  if (resources) {
    if (!resources.connectionMs.length || rank(resources.connectionMs, .95)! > connectionP95Ms) failures.push('connection_p95')
    if (medians.length !== 2 || medians.some(group => group.includes(null))) failures.push('rss_sampling')
    if (medians.some(group => group.every((n, i) => !i || n! > group[i-1]!) && group[3]! - group[0]! > 16)) failures.push('rss_growth')
  }
  return {
    level, chat, task: forKind('task'), afterCancel, failures,
    peakActive: Math.max(0, ...slots.map(s => s.active)), peakTasks: Math.max(0, ...slots.map(s => s.tasks)),
    ...(resources && {
      connectionMs: distribution(resources.connectionMs), loopMs: distribution(resources.loopMs),
      medianRssMiB: medians, peakRssMiB: Math.max(...rss.map(s => s.value)) / 1_048_576,
    }),
  }
}
