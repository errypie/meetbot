import { useEffect, useRef, useState } from 'react'

const ICON = {
  popout: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  expand: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7',
  shrink: 'M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7',
  close: 'M6 6l12 12M18 6 6 18',
}
const Icon = ({ d }: { d: string }) => (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={d} /></svg>
)

/** Открыть адрес meetbot в отдельном окне браузера, как письмо в mail-tools. */
export function popout(path: string, name: string) {
  window.open(path, name.replace(/\W/g, '').slice(-40) || 'meetbot', 'width=1100,height=860')
}

/**
 * Панель справа вместо всплывающего окна: календарь остаётся виден и кликабелен.
 * «Развернуть» — на всю рабочую область, «В отдельном окне» — отдельная вкладка браузера (popoutUrl).
 * В отдельном окне (solo) панель занимает всё окно, а «Закрыть» закрывает окно.
 */
export function Panel({ title, color, size = 'normal', popoutUrl, solo, onClose, children, foot, storeKey = 'meetbot.panelMax' }: {
  title: React.ReactNode
  color?: string | null
  size?: 'normal' | 'wide'
  popoutUrl?: string
  solo?: boolean
  onClose: () => void
  children: React.ReactNode
  foot?: React.ReactNode
  storeKey?: string
}) {
  const panel = useRef<HTMLElement>(null)
  const [max, setMax] = useState(() => localStorage.getItem(storeKey) === '1')
  const widthKey = `${storeKey}.w.${size}`
  const [customW, setCustomW] = useState<number | null>(() => {
    const v = Number(localStorage.getItem(widthKey) || 0)
    return v >= 360 ? v : null
  })
  const [dragging, setDragging] = useState(false)
  useEffect(() => {
    if (!dragging) return
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    const onMove = (e: MouseEvent) => {
      const w = Math.max(360, Math.min(window.innerWidth - 40, window.innerWidth - e.clientX))
      setCustomW(w)
      localStorage.setItem(widthKey, String(w))
    }
    const onUp = () => setDragging(false)
    addEventListener('mousemove', onMove)
    addEventListener('mouseup', onUp)
    return () => {
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      removeEventListener('mousemove', onMove)
      removeEventListener('mouseup', onUp)
    }
  }, [dragging, widthKey])
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !panel.current?.getClientRects().length) return
      const t = e.target as HTMLElement
      if (t.closest?.('input, textarea, select') && (t as HTMLInputElement).value) return  // Esc в поле не теряет набранное
      onClose()
    }
    addEventListener('keydown', esc)
    return () => removeEventListener('keydown', esc)
  }, [onClose])
  const toggleMax = () => { setMax(!max); localStorage.setItem(storeKey, max ? '0' : '1') }
  return (
    <aside ref={panel} className={`panel ${size}${max && !solo ? ' max' : ''}${solo ? ' solo' : ''}`}
      style={!solo && !max && customW ? { width: `min(${customW}px, 100vw)` } : undefined}
      role="dialog" aria-label={typeof title === 'string' ? title : undefined}>
      {!solo && !max && (
        <div className={`panel-resizer${dragging ? ' active' : ''}`}
          title="Потяните за край, чтобы изменить ширину панели"
          onMouseDown={() => setDragging(true)}
          onDoubleClick={() => { setCustomW(null); localStorage.removeItem(widthKey) }} />
      )}
      <div className="p-bar" style={color ? { background: color } : undefined} />
      <header className="p-head">
        <h2>{title}</h2>
        {popoutUrl && !solo && (
          <button className="icon-btn" title="Открыть в отдельном окне" onClick={() => { popout(popoutUrl, popoutUrl); onClose() }}><Icon d={ICON.popout} /></button>
        )}
        {!solo && (
          <button className="icon-btn" title={max ? 'Свернуть до панели' : 'Развернуть на весь календарь'} onClick={toggleMax}>
            <Icon d={max ? ICON.shrink : ICON.expand} />
          </button>
        )}
        <button className="icon-btn" title={solo ? 'Закрыть окно' : 'Закрыть (Esc)'} onClick={onClose}><Icon d={ICON.close} /></button>
      </header>
      <div className="p-body">{children}</div>
      {foot && <footer className="p-foot">{foot}</footer>}
    </aside>
  )
}
