import * as defaultReact from 'react'
import { DEEPSEEK_API_URL } from '@prism/shared'
import {
  demoModelStatus,
  saveDemoModel,
  type ModelService,
  type ModelChange,
  type ModelStatus,
} from '../api/modelSettings'

export function ModelSettings({
  react = defaultReact,
  demo,
  used = 0,
  service,
  resumeDraft,
  isolated = false,
}: {
  react?: Pick<typeof defaultReact, 'useState' | 'useRef' | 'useEffect'>
  demo: boolean
  used?: number
  service?: ModelService
  resumeDraft?: () => void
  isolated?: boolean
}) {
  const [status, setStatus] = react.useState<ModelStatus | null>(null)
  const [editing, setEditing] = react.useState(false)
  const [busy, setBusy] = react.useState(false)
  const [error, setError] = react.useState('')
  const [notice, setNotice] = react.useState('')
  const [reload, setReload] = react.useState(0)
  const keyInput = react.useRef<HTMLInputElement>(null)
  const lock = react.useRef(false)
  react.useEffect(() => {
    let alive = true
    setStatus(null)
    setError('')
    setNotice('')
    async function read() {
      if (!demo && !service) throw Error('个人 API 服务暂时不可用。')
      const result = demo ? demoModelStatus(used) : await service!()
      if (alive) {
        setStatus(result)
        setEditing(!result.config)
      }
    }
    read().catch(() => {
      if (alive) setError('暂时无法读取配置，请重新载入。')
    })
    return () => {
      alive = false
    }
  }, [demo, used, service, reload])
  function edit() {
    setEditing(true)
    setError('')
    setNotice('')
  }
  async function save(remove: boolean) {
    if (!status || lock.current) return
    lock.current = true
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const key = keyInput.current?.value.trim() ?? ''
      let config: ModelChange['config'] = null
      if (!remove) {
        if (!(isolated ? /^[\x21-\x7e]{12,512}$/ : /^[\x21-\x7e]{8,2048}$/).test(key)) throw Error('请填写有效的 API Key。')
        config = { protocol: 'chat', baseUrl: DEEPSEEK_API_URL, model: 'deepseek-flash', key }
      }
      const change = { requestId: crypto.randomUUID(), revision: status.revision, config }
      const next = demo ? await saveDemoModel(change, used) : await service!(change, status.generation)
      if (keyInput.current) keyInput.current.value = ''
      setStatus(next)
      setEditing(!next.config)
      setNotice(remove ? '配置已移除。' : '配置已保存。')
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败，请重试。')
    } finally {
      if (isolated && keyInput.current) keyInput.current.value = ''
      lock.current = false
      setBusy(false)
    }
  }
  return (
    <section className="personal-model" aria-labelledby="personal-model-title">
      <header>
        <h2 id="personal-model-title">自定义 API</h2>
        <p className="model-trial">
          {status?.testerUntil ? '团队测试权限已启用' : <>首次使用，前 <strong>2</strong> 个决策事项免费</>}
        </p>
      </header>
      <p className="v2-profile-muted">{status?.testerUntil ? "此浏览器新建的测试事项可以继续使用团队 API。" : "每个新事项占用一次免费额度，同一事项内追问不扣次数。第三个新事项起需要个人 API。"}</p>
      {status && !status.testerUntil && (
        <p className="model-balance">
          剩余免费事项 <strong>{status.remaining} / 2</strong>
        </p>
      )}
      <p className="v2-profile-muted">目前仅支持 DeepSeek 官方 API。</p>
      {isolated && <p className="v2-profile-muted">密钥加密保存在服务器，仅用于向 DeepSeek 发起请求。移除后，使用个人密钥的事项将暂停调用。请勿将密钥发到聊天中。</p>}
      {demo && <p className="v2-profile-muted">当前为离线演示，可用示例密钥体验设置流程。</p>}
      {isolated && resumeDraft && <button type="button" className="v2-secondary" onClick={resumeDraft} disabled={busy}>返回刚才的问题</button>}
      {status?.config && !editing && (
        <div className="model-saved">
          <h3>已配置个人 API</h3>
          {!isolated && resumeDraft && (
            <button type="button" className="primary v2-main-button" onClick={resumeDraft} disabled={busy}>
              返回刚才的事项
            </button>
          )}
          <p>API Key　•••• {status.config.lastFour}</p>
          <div className="v2-profile-form-actions">
            <button type="button" onClick={edit} disabled={busy}>
              更换配置
            </button>
            <button type="button" onClick={() => save(true)} disabled={busy}>
              移除配置
            </button>
          </div>
        </div>
      )}
      {status && editing && (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void save(false)
          }}
        >
          <fieldset disabled={busy}>
            <label>
              API Key
              <input
                ref={keyInput}
                required
                type="password"
                autoComplete="new-password"
                maxLength={isolated ? 512 : 2048}
                spellCheck={false}
                placeholder={demo ? '输入示例密钥' : '输入 DeepSeek API Key'}
              />
            </label>
          </fieldset>
          {!demo && (
            <p className="v2-profile-muted">
              使用个人 API 的事项会将本次请求所需内容发送至 DeepSeek 官方接口。{isolated ? '密钥由服务端保存，浏览器不留存。' : '密钥加密保存在服务端。'}
            </p>
          )}
          <div className="v2-profile-form-actions">
            <button type="submit" className="primary" disabled={busy}>
              {busy ? '正在保存…' : '保存配置'}
            </button>
            {status.config && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setEditing(false)
                  setError('')
                }}
              >
                取消
              </button>
            )}
          </div>
        </form>
      )}
      {!status && !error && <p role="status">正在读取配置…</p>}
      {error && (
        <p role="alert">
          {error}{' '}
          <button type="button" onClick={() => setReload((v) => v + 1)}>
            重新载入
          </button>
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
    </section>
  )
}
