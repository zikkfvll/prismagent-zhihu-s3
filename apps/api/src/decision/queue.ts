import type { Clock } from '@prism/agent-core'
import type { Reserve } from '../routes/types.ts'

interface Wait {
  clock:Clock, lease:number, until:number, remaining:number
  renew(ttl:number):Promise<unknown>
}

// 仅在等待执行槽期间续当前租约。进程时钟只负责唤醒，租约、代次和活动总时限仍由数据库检查。
export async function queuedSlot(input:Parameters<Reserve>[0],reserve:Reserve,wait:Wait) {
  const {clock,lease,until,remaining,renew}=wait
  const stop=new AbortController(), failed=new AbortController()
  const signal=AbortSignal.any([input.signal,failed.signal])
  const timer=AbortSignal.any([signal,stop.signal])
  const end=clock.now()+remaining
  async function maintain() {
    let delay=Math.min(lease/2,until-clock.now()-lease/2)
    while (!timer.aborted) {
      try { await clock.sleep(Math.max(1,Math.min(delay,end-clock.now())),timer) }
      catch (error) {if (!timer.aborted) failed.abort(error);return}
      if (timer.aborted) return
      try {
        const ttl=Math.min(lease,end-clock.now())
        if (ttl<=0) throw new Error('time')
        await renew(ttl)
      } catch (error) {failed.abort(error);return}
      delay=lease/2
    }
  }
  signal.throwIfAborted()
  if (remaining<=0) throw new Error('time')
  const keeping=maintain()
  let release
  try {release=await reserve({...input,signal})}
  finally {
    stop.abort()
    // 如果恰在领取槽位时续租，必须等续租结果。失败则归还刚拿到的槽位。
    await keeping
  }
  if (signal.aborted) {
    release()
    signal.throwIfAborted()
  }
  return release
}
