import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'

/**
 * Окно поверх страницы: затемнение, по центру карточка с заголовком, телом и подвалом.
 * Закрывается крестиком, Esc и щелчком по затемнению. Фокус уходит внутрь и возвращается на кнопку, что открыла окно.
 */
export function Modal({ title, onClose, children, foot, className = '' }: {
  title: React.ReactNode
  onClose: () => void
  children: React.ReactNode
  foot?: React.ReactNode
  className?: string
}) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null
    box.current?.focus()
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      const t = e.target as HTMLElement
      if (t.closest?.('input, textarea, select') && (t as HTMLInputElement).value && t !== box.current) {
        (t as HTMLElement).blur()  // первый Esc в поле только снимает фокус и не теряет набранное
        return
      }
      onClose()
    }
    addEventListener('keydown', onKey)
    return () => {
      removeEventListener('keydown', onKey)
      document.body.style.overflow = prevOverflow
      opener?.focus?.()
    }
  }, [onClose])
  return createPortal(
    <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div ref={box} className={`modal ${className}`} role="dialog" aria-modal="true" tabIndex={-1}
        aria-label={typeof title === 'string' ? title : undefined}>
        <header className="modal-head">
          <h2>{title}</h2>
          <button className="modal-close" aria-label="Закрыть" title="Закрыть (Esc)" onClick={onClose}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </header>
        <div className="modal-body">{children}</div>
        {foot && <footer className="modal-foot">{foot}</footer>}
      </div>
    </div>,
    document.body,
  )
}
