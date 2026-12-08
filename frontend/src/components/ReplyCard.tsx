import { useState } from 'react'
import type { AssistantMessage, ReplyChoice, ReplyItem } from '../api'
import { hhmm, shortDay } from '../time'
import { Dots } from './Loader'

const LABEL: Record<ReplyChoice, string> = {
  decline: 'Отклонить', decline_silent: 'Отклонить без ответа', propose: 'Отклонить и предложить время',
  tentative: 'Под вопросом', accept: 'Принять', accept_silent: 'Принять без ответа',
}
const DONE: Record<ReplyChoice, string> = {
  decline: 'Отклонено', decline_silent: 'Отклонено без ответа', propose: 'Отклонено, предложено время',
  tentative: 'Под вопросом', accept: 'Принято', accept_silent: 'Принято без ответа',
}
const ORDER: ReplyChoice[] = ['decline', 'propose', 'decline_silent', 'tentative', 'accept', 'accept_silent']
const when = (it: { start: string; end: string }) => `${shortDay(new Date(it.start))}, ${hhmm(new Date(it.start))}–${hhmm(new Date(it.end))}`
const silent = (c: ReplyChoice) => c.endsWith('_silent')

/**
 * Карточка «Ответить на встречи» из чата: ассистент нашёл встречи и предложил ответ каждой, человек отмечает
 * нужные, при желании меняет ответ и комментарий — и только потом ответы уходят организаторам.
 */
export function ReplyCard({ message, answered, busy, onCommit, onOpen }: {
  message: Extract<AssistantMessage, { kind: 'respond' }>
  /** Приглашения, на которые уже ответили (в календаре, другой карточкой, правилом): их не отправляем второй раз */
  answered: Set<number>
  busy: boolean
  onCommit: (id: number, items: { index: number; choice: ReplyChoice }[], comment: string | null) => void
  onOpen: (eventId: string) => void
}) {
  const card = message.payload
  const [picked, setPicked] = useState(() => new Set(card.items.flatMap((it, i) => it.selected && !it.done ? [i] : [])))
  const [choice, setChoice] = useState<Record<number, ReplyChoice>>(() => Object.fromEntries(card.items.map((it, i) => [i, it.choice])))
  const [comment, setComment] = useState(card.message)
  const [edited, setEdited] = useState(false)
  const stale = (it: ReplyItem) => !it.done && it.invite_id != null && answered.has(it.invite_id)
  const open = (i: number) => !card.items[i].done && !stale(card.items[i])
  const chosen = [...picked].filter(open)
  const writes = chosen.some(i => !silent(choice[i]))
  // пока поле не трогали, у каждой встречи свой текст (из команды или категории) — показываем его в строке
  const fromCategory = !edited && !card.message && chosen.some(i => card.items[i].message && !silent(choice[i]))
  const toggle = (i: number) => setPicked(cur => { const next = new Set(cur); if (next.has(i)) next.delete(i); else next.add(i); return next })

  const row = (it: ReplyItem, i: number) => {
    const options = ORDER.filter(c => c !== 'propose' || it.proposed)
    const old = stale(it)
    return <div key={`${it.event_id ?? it.invite_id}-${i}`} className={`reply-row${it.done || old ? ' done' : ''}${it.error ? ' failed' : ''}`}>
      <input type="checkbox" aria-label={`Ответить на «${it.subject}»`} checked={it.done || (!old && picked.has(i))}
        disabled={it.done || old || busy} onChange={() => toggle(i)} />
      <i className="cdot" style={{ background: it.category_color ?? 'var(--outline)' }} />
      <div className="reply-main">
        <button type="button" className="reply-subject" disabled={!it.event_id} onClick={() => it.event_id && onOpen(it.event_id)}
          title="Открыть встречу">{it.subject || '(без темы)'}</button>
        <small>{when(it)}{it.organizer_name && ` · ${it.organizer_name}`}{it.category && ` · ${it.category}`}</small>
        {it.note && <small className="reply-note">{it.note}</small>}
        {choice[i] === 'propose' && it.proposed && <small className="reply-propose">Предложу: {when(it.proposed)}</small>}
        {fromCategory && picked.has(i) && it.message && !silent(choice[i]) && <small className="reply-msg">«{it.message}»</small>}
        {it.error && <small className="bad">{it.error}</small>}
      </div>
      {it.done ? <span className="reply-done">✓ {DONE[it.choice]}</span>
        : old ? <span className="reply-done muted">уже отвечено</span>
        : <select aria-label="Ответ" value={choice[i]} disabled={busy}
          onChange={e => { setChoice(c => ({ ...c, [i]: e.target.value as ReplyChoice })); setPicked(cur => new Set(cur).add(i)) }}>
          {options.map(c => <option key={c} value={c}>{c === 'propose' && it.proposed
            ? `Отклонить, предложить ${shortDay(new Date(it.proposed.start))} ${hhmm(new Date(it.proposed.start))}` : LABEL[c]}</option>)}
        </select>}
    </div>
  }

  return <div className="assistant-card reply-card">
    <h3>{card.title}</h3>
    <div className="reply-list">{card.items.map(row)}</div>
    {card.committed ? <div className="assistant-actions draft-done"><strong>✓ Ответы отправлены</strong></div> : <>
      {writes && <textarea className="reply-comment" rows={2} maxLength={4000} value={comment} disabled={busy}
        placeholder={fromCategory ? 'Свой комментарий всем вместо текстов категорий' : 'Комментарий организатору (необязательно)'}
        onChange={e => { setComment(e.target.value); setEdited(true) }} />}
      <div className="assistant-actions draft-foot">
        <button className="btn primary" disabled={busy || !chosen.length}
          onClick={() => onCommit(message.id, chosen.map(i => ({ index: i, choice: choice[i] })),
            edited ? comment.trim() : null)}>
          {busy ? <Dots size={5} count={3} /> : chosen.length > 1 ? `Отправить ответы (${chosen.length})` : 'Отправить ответ'}
        </button>
        {!chosen.length && <small className="muted">Отметьте встречи, на которые ответить</small>}
      </div>
    </>}
  </div>
}
