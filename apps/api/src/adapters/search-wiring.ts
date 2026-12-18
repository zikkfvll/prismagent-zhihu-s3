import { mysqlRunStore, searchLedger, type Db } from '@prism/db'
import { isPersonalMatter, metered, modelCredential } from '../model-access.ts'
import type { ApiOptions } from '../routes/types.ts'
import { cleanQueries, runSearch, searchConfig, searchEnabled, searchOwner, sweepSearch, type Platform } from './search.ts'

// 在 FEATURE_WEB_SEARCH 与 FEATURE_RETRIEVAL_CHAT 同时开启时，把联网搜索接成对话的 originals 来源。
// 测试或宿主已经给了 originals 就不覆盖。关闭时原样返回，不出网、不建表。
export function withWebSearch(db: Db, env: NodeJS.ProcessEnv, options: ApiOptions): ApiOptions {
  if (!searchEnabled(env) || options.originals) return options
  const cfg = searchConfig(env, options.webSearch)
  const sweep = options.sweep, owns = options.ownsTask, recover = options.recoverTask
  return {
    ...options,
    ownsTask: run => !!owns?.(run) || searchOwner(run),
    // 承载搜索的小任务租约过期（进程中断）：不重发，把已预留未回的外发转待核，请求记为中断。
    async recoverTask(ctx, run) {
      if (!searchOwner(run)) return recover?.(ctx, run)
      const runs = mysqlRunStore(ctx.db, ctx.session), { runId } = run
      const due = (await runs.recoverable(ctx.scope)).find(t => t.runId === runId && t.expectedVersion === run.version)
      if (!due) return
      await runs.expire(due, 'blocked_version')
      for (const a of await runs.unsettled(ctx.scope)) {
        if (a.runId === runId && a.state === 'started') {
          await runs.finishAttempt({ kind: 'charge_only', reason: 'reconcile', receipt: null, runId, step: a.step, attempt: a.attempt })
        }
      }
      await searchLedger(ctx.db).interruptCarrier(ctx.scope.userId, runId)
    },
    async sweep(d) {
      await sweep?.(d)
      await sweepSearch(d)
    },
    async originals(ctx) {
      const { scope, session, requestId, signal, publish } = ctx
      const permission = ctx.permission as { search?: { queries?: unknown, platforms?: unknown } }
      const queries = cleanQueries(permission.search?.queries, cfg.maxQueries)
      const platforms = (Array.isArray(permission.search?.platforms) ? permission.search.platforms : [])
        .filter((p): p is Platform => p === 'web' || p === 'zhihu')
      if (!queries || !platforms.length) {
        return { originals: [], search: { requestId, state: 'failed', reason: 'invalid_queries', queries: [], sources: [],
          paidMicros: 0, pendingMicros: 0, gaps: ['搜索词不符合要求，本次没有联网核对。'] } }
      }
      const personal = metered(env) && await isPersonalMatter(db, scope.userId, scope.matterId)
      const apiKey = personal ? await modelCredential(db, scope.userId, env) : env.DEEPSEEK_API_KEY?.trim() || undefined
      const { originals, view } = await runSearch(cfg, options.webSearch ?? {}, env, {
        db, session, scope, requestId, permissionRunId: ctx.permissionRunId, queries, platforms,
        funding: personal ? 'personal' : 'team', apiKey, signal, publish, check: ctx.check,
      })
      return { originals, search: view }
    },
  }
}
