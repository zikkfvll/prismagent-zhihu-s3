import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultVerifyDir, ensureRestrictedDir, Halt, openLedger, type MeterLedger, type StageId } from './ledger.ts'

export type Mode = 'live' | 'fake'
export type Progress = (step: string, details?: Record<string, unknown>) => void
export interface RunOptions { mode: Mode; ledger: MeterLedger; progress: Progress }

// Only local source locations, never upstream messages, assertion payloads or HTTP bodies.
export function diagnostic(error: unknown) {
  const e = error instanceof Error ? error : new Error()
  const location = e.stack?.match(/phase-acceptance\/([\w.-]+\.ts:\d+:\d+)/)?.[1]
  const first = e.message.split('\n', 1)[0]
  const pause = /^pause_(timeout|early_end):([a-z0-9_.:-]{1,80})$/.exec(first)
  const command = /^command ([a-z_]{1,32}) failed ([1-5]\d{2})(?: ([a-z0-9_-]{1,48}))?$/.exec(first)
  const safeHalt = e instanceof Halt && /^[a-z0-9_]{1,48}$/.test(e.code) ? e.code : undefined
  const code = safeHalt ?? (pause
    ? `pause_${pause[1]}:${pause[2]}`
    : command
      ? `command ${command[1]} failed ${command[2]}${command[3] ? ` ${command[3]}` : ''}`
      : ['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError', 'EvalError', 'AssertionError', 'AbortError'].includes(e.name) ? e.name : 'Error')
  const operator = 'operator' in e && typeof e.operator === 'string' &&
    ['==', '!=', '===', '!==', 'deepEqual', 'deepStrictEqual', 'notDeepEqual', 'notDeepStrictEqual',
      'equal', 'notEqual', 'strictEqual', 'notStrictEqual', 'match', 'doesNotMatch', 'ok', 'fail',
      'throws', 'doesNotThrow', 'rejects', 'doesNotReject'].includes(e.operator) ? e.operator : undefined
  return { code, location, ...(operator && { operator }) }
}

export async function runStage(stage: StageId, mode: Mode, execute: (input: RunOptions) => Promise<{passed: boolean}>) {
  const root = ensureRestrictedDir(defaultVerifyDir())
  const dir = mode === 'fake' ? mkdtempSync(join(root, 'fake-')) : root
  const ledger = openLedger({ dir, enforceWindow: !/^(long50|cross10)-/.test(stage) })
  const output = join(dir, stage + '.json')
  const progress: Progress = (step, details) => appendFileSync(join(dir, stage + '.jsonl'),
    JSON.stringify({ at: new Date().toISOString(), step, ...details }) + '\n', { mode: 0o600 })
  let running = false
  try {
    if (mode === 'live' && !process.env.DEEPSEEK_API_KEY?.trim()) throw new Halt('missing_key')
    ledger.initSession('382680669fde')
    ledger.beginStage(stage)
    running = true
    progress('start', { stage, mode })
    const result = await execute({ ledger, mode, progress })
    writeFileSync(output, JSON.stringify(result, null, 2), { mode: 0o600, flag: 'wx' })
    const state = result.passed ? 'completed' : 'failed'
    ledger.finishStage(stage, state)
    running = false
    progress(state)
    console.log(JSON.stringify({ stage, mode, state, output, totals: ledger.queryTotals(stage) }))
    if (!result.passed) process.exitCode = 1
  } catch (error) {
    const info = diagnostic(error)
    if (running) {
      progress('failed', info)
      ledger.finishStage(stage, 'failed', JSON.stringify(info))
    }
    console.error(JSON.stringify({ stage, mode, output, ...info }))
    process.exitCode = 1
  } finally { ledger.close() }
}

export function cliFlags(args = process.argv.slice(2)) {
  if (args.some(arg => !['--live', '--all'].includes(arg))) throw new Error('Expected [--live] [--all]')
  return { mode: args.includes('--live') ? 'live' as const : 'fake' as const, all: args.includes('--all') }
}
