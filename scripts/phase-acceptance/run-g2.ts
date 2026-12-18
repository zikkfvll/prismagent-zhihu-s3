import { runG2 } from './g2-p2-decision.ts'
import { cliFlags, runStage } from './runner.ts'

export async function main() {
  const { mode } = cliFlags()
  await runStage('g2-p2-decision', mode, runG2)
}
if (import.meta.main) await main()
