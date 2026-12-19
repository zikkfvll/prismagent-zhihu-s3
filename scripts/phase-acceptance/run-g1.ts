import { runG1 } from './g1-p1-core.ts'
import { cliFlags, runStage } from './runner.ts'

export async function main() {
  const { mode, all } = cliFlags()
  await runStage('g1-p1-core', mode, options => runG1({ ...options, includeP1Demo: all }))
}
if (import.meta.main) await main()
