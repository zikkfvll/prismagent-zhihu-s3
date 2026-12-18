import { createHash, randomBytes } from 'node:crypto'
import { createGuest, DataError, verifySession, type Db, type Session } from '@prism/db'

const name = 'prism_visitor'
type Access = { session: Session, setCookie?: string }

// 只有本地 HTTP 开发入口显式关闭 Secure。对外只传随机令牌，库中只存摘要。
export async function sessionFor(db: Db, cookie?: string, secure = true, create = true, beforeCreate?:()=>void): Promise<Access> {
  const matches = (cookie ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith(name + '='))
  if (matches.length > 1 || !create && !matches.length) throw new DataError('unauthenticated')
  const token = matches.length ? matches[0].slice(name.length + 1) : randomBytes(32).toString('base64url')
  if (!/^[\w-]{43}$/.test(token)) throw new DataError('unauthenticated')
  const session = { tokenHash: createHash('sha256').update(token).digest('hex') }
  if (matches.length) {
    await verifySession(db, session)
    return { session }
  }
  beforeCreate?.()
  await createGuest(db, session)
  return { session, setCookie: `${name}=${token}; HttpOnly; SameSite=Strict; Path=/${secure ? '; Secure' : ''}` }
}
