import type { DecisionChecks } from '@prism/db'
import type { FakeOptions } from '@prism/search-mcp'
import type { WebSearchOptions } from '../adapters/search.ts'
import type { ExpertOptions } from './model.ts'

export type { Context, CommandContext, TaskContext } from '../routes/types.ts'
export interface Options extends DecisionChecks, ExpertOptions {
  providers?:Partial<Record<'alpha'|'beta',Pick<FakeOptions,'records'|'respond'>>>
  webSearch?: WebSearchOptions
}
