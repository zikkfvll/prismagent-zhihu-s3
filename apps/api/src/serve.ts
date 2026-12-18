import { startApi } from './start.ts'

function parsePort(raw = process.env.P1_API_PORT ?? '8790') {
  if (!/^\d+$/.test(raw)) throw new Error('P1_API_PORT 无效')
  const port = Number(raw)
  if (port < 1 || port > 65535) throw new Error('P1_API_PORT 超出范围')
  return port
}

export async function serve(env = process.env) {
  const port = parsePort(env.P1_API_PORT ?? '8790')
  const api = await startApi(env, port)
  const mode = env.MODEL_MODE ?? 'fake'
  const isolated = env.P2_ISOLATED === 'true'
  console.log(`prismagent-api listening origin=${api.origin} mode=${mode} isolated=${isolated}`)
  let closing: Promise<void> | undefined
  const shutdown = (signal: string) => {
    if (closing) return closing
    console.log(`prismagent-api stopping signal=${signal}`)
    closing = api.close().then(() => {
      console.log('prismagent-api stopped')
    })
    return closing
  }
  const onSigint = () => { void shutdown('SIGINT').finally(() => process.exit(0)) }
  const onSigterm = () => { void shutdown('SIGTERM').finally(() => process.exit(0)) }
  process.once('SIGINT', onSigint)
  process.once('SIGTERM', onSigterm)
  return {
    ...api,
    async stop() {
      process.off('SIGINT', onSigint)
      process.off('SIGTERM', onSigterm)
      await shutdown('manual')
    },
  }
}

if (import.meta.main) {
  serve().catch(error => {
    const message = error instanceof Error ? error.message : String(error)
    console.error('prismagent-api failed:', message)
    process.exitCode = 1
  })
}
