import type { Answer } from '../api'

export function ReplyForm({ organizer, message, onChange, busy, onClose, onSend }: {
  organizer: string
  message: string
  onChange: (value: string) => void
  busy: boolean
  onClose: () => void
  onSend: (answer: Answer, message: string) => void
}) {
  return <section className="reply-form" onClick={e => e.stopPropagation()} onKeyDown={e => {
    if (e.key === 'Escape') { e.stopPropagation(); if (!busy) onClose() }
  }}>
    <label>Ответ для {organizer}
      <textarea autoFocus rows={3} disabled={busy} value={message} onChange={e => onChange(e.target.value)}
        placeholder="Комментарий к ответу" />
    </label>
    <div className="reply-actions">
      <button className="btn primary" disabled={busy} onClick={() => onSend('accept', message.trim())}>Принять с ответом</button>
      <button className="btn" disabled={busy} onClick={() => onSend('tentative', message.trim())}>Под вопросом</button>
      <button className="btn danger" disabled={busy} onClick={() => onSend('decline', message.trim())}>Отклонить</button>
      <button className="link" disabled={busy} onClick={onClose}>Свернуть</button>
    </div>
  </section>
}
