import { useId, useLayoutEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import { G } from '../../ui/glyphs'

/** Native modality keeps the keyboard and screen reader inside the active sheet. */
export function Dialog({ title, close, children, wide }: {
  title: string
  close: () => void
  children: ReactNode
  wide?: boolean
}) {
  const id = useId()
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    const previous = document.activeElement
    dialog.showModal()
    return () => {
      dialog.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])
  return (
    <dialog ref={ref} className={'p2-dialog' + (wide ? ' p2-wide' : '')} aria-labelledby={id}
      onCancel={event => { event.preventDefault(); close() }}>
      <div className="p2-row p2-dialog-head">
        <h2 id={id}>{title}</h2>
        <button type="button" className="p2-plain" aria-label="关闭" onClick={close}><G name="x" /></button>
      </div>
      <div className="p2-dialog-body">{children}</div>
    </dialog>
  )
}
