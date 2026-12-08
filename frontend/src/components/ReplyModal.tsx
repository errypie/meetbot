import { useEffect, useState } from 'react'
import type { Answer } from '../api'
import { Dots } from './Loader'

export function ReplyModal({ subject, organizer, initialMessage = '', defaultFocus = 'accept', busy = false, onSend, onClose }: {
  subject: string
  organizer: string
  initialMessage?: string
  defaultFocus?: Answer
  busy?: boolean
  onSend: (answer: Answer, message: string) => void
  onClose: () => void
}) {
  const [text, setText] = useState(initialMessage)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose() }
    }
    addEventListener('keydown', onKey, true)
    return () => removeEventListener('keydown', onKey, true)
  }, [onClose])

  return (
    <div className="modal-backdrop" onClick={e => e.stopPropagation()}
      onMouseDown={e => { if (e.target === e.currentTarget && !busy) onClose() }}>
      <div className="modal-card" role="dialog" aria-modal="true" aria-label="Ответ организатору">
        <header className="modal-head">
          <div>
            <h3>Ответ организатору</h3>
            <small>Кому: <b>{organizer || 'Организатор'}</b> · «{subject || '(без темы)'}»</small>
          </div>
          <button className="icon-btn" disabled={busy} onClick={onClose} aria-label="Закрыть">×</button>
        </header>
        <div className="modal-body">
          <textarea
            autoFocus
            rows={5}
            value={text}
            onChange={e => setText(e.target.value)}
            placeholder="Напишите комментарий к вашему ответу (необязательно)…"
          />
        </div>
        <footer className="modal-foot">
          <button className="btn" disabled={busy} onClick={onClose}>Отмена</button>
          <span className="note" />
          <button className={`btn${defaultFocus === 'accept' ? ' primary' : ''}`} disabled={busy}
            onClick={() => onSend('accept', text.trim())}>
            {busy && defaultFocus === 'accept' ? <Dots size={5} count={3} /> : 'Принять с ответом'}
          </button>
          <button className={`btn${defaultFocus === 'tentative' ? ' primary' : ''}`} disabled={busy}
            onClick={() => onSend('tentative', text.trim())}>
            Под вопросом
          </button>
          <button className={`btn ${defaultFocus === 'decline' ? 'danger-fill' : 'danger'}`} disabled={busy}
            onClick={() => onSend('decline', text.trim())}>
            {busy && defaultFocus === 'decline' ? <Dots size={5} count={3} /> : 'Отклонить'}
          </button>
        </footer>
      </div>
    </div>
  )
}
