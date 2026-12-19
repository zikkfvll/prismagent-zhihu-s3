export function assertFakeOnly(env: NodeJS.ProcessEnv = process.env) {
  for (const key of ['MODEL_MODE', 'ZHIHU_MODE', 'PRISM_UPSTREAM_MODE']) {
    if (env[key] !== undefined && env[key] !== 'fake') throw new Error(`P1 仅支持 ${key}=fake`)
  }
  for (const key of ['DEEPSEEK_API_KEY', 'ZHIHU_ACCESS_SECRET']) {
    if (env[key]) throw new Error(`P1 不使用真实供应商，请移除 ${key}`)
  }
}

export function providerConfig(env: NodeJS.ProcessEnv = process.env): { modelMode: 'fake' | 'live' } {
  for (const key of ['ZHIHU_MODE', 'PRISM_UPSTREAM_MODE']) {
    if (env[key] !== undefined && env[key] !== 'fake') throw new Error(`当前仅支持 ${key}=fake`)
  }
  if (env.ZHIHU_ACCESS_SECRET) throw new Error('当前不使用知乎供应商，请移除 ZHIHU_ACCESS_SECRET')
  const mode = env.MODEL_MODE ?? 'fake'
  if (mode !== 'fake' && mode !== 'live') throw new Error('MODEL_MODE 仅支持 fake 或 live')
  if (mode === 'live') {
    if (!env.DEEPSEEK_API_KEY?.trim()) throw new Error('MODEL_MODE=live 需要配置 DEEPSEEK_API_KEY')
    return { modelMode: 'live' }
  }
  if (env.DEEPSEEK_API_KEY) throw new Error('P1 不使用真实供应商，请移除 DEEPSEEK_API_KEY')
  return { modelMode: 'fake' }
}

export function maxActiveChats(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.P2_MAX_ACTIVE_CHATS
  if (raw === undefined || raw === '') return undefined
  if (!/^[1-4]$/.test(raw)) throw new Error('P2_MAX_ACTIVE_CHATS 须为 1 至 4 的整数')
  return Number(raw)
}

export const dbHelp = 'MySQL 8.4 未就绪，请检查连接设置并依次运行 npm run db:p1 和 npm run migrate:p1'

if (import.meta.main) assertFakeOnly()
