import { createHmac, randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { fail, type CommandContext, type Reserve } from './types.ts'

// 单机入口先查旧回执，再扣新请求。每笔调用（含重试）另取槽，取消和手动命令不占。
export function basicLimits(maxChats?: number) {
  const starts = new Map<string,number[]>(), chatting = new Set<string>()
  const salt = randomBytes(32)
  const address = (req:IncomingMessage) => createHmac('sha256',salt).update(req.socket.remoteAddress ?? '').digest('hex')
  let active = 0, tasks = 0
  function admit(key:string, max:number, span:number) {
    const now = Date.now()
    const times = (starts.get(key) ?? []).filter(at => at > now - span)
    if (times.length >= max) fail(429,'rate_limited',Math.max(1,Math.ceil((times[0] + span - now) / 1000)))
    starts.set(key,[...times,now])
    if (starts.size > 512) for (const [k,t] of starts) if (t.at(-1)! <= now - 3600000) starts.delete(k)
  }
  function newSession(request:IncomingMessage) { admit('session/'+address(request),5,60_000) }
  async function beforeCommand({command,scope,request}:CommandContext) {
    const {userId} = scope
    if (command.kind === 'chat') {
      if (chatting.has(userId)) fail(429,'rate_limited',1)
      if (maxChats !== undefined && chatting.size >= maxChats) fail(429,'rate_limited',1)
      admit('chat/'+userId,6,60_000)
      admit('origin/'+address(request),30,60_000)
      chatting.add(userId)
      return () => { chatting.delete(userId) }
    }
    if (['task_start','task_migrate','decision_run'].includes(command.kind)) admit('task/'+userId,2,3600_000)
  }
  const reserve:Reserve = async ({profile,signal}) => {
    signal.throwIfAborted()
    const task = profile.mode === 'task'
    if (active >= 4 || task && tasks >= 2) fail(429,'rate_limited',1)
    admit('model',60,60_000)
    active++
    if (task) tasks++
    let open = true
    return () => { if (open) { open = false; active--; if (task) tasks-- } }
  }
  const status = () => ({ activeChats: chatting.size, active, tasks, waiting: 0 })
  return {beforeCommand,reserve,newSession,status}
}
