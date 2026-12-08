import { useEffect, useState } from 'react'
import { api, type Answer, type CalEvent, type Invite, type InviteDetail } from '../api'
import { advise } from '../assistant'
import { range, shortDay } from '../time'
import { Spark } from './icons'

interface Props {
  invites: Invite[]
  events: CalEvent[]
  me: string
  onPropose: (inv: Invite, answer: 'tentative' | 'decline') => void
  onRespond: (inv: Invite, answer: Answer, message?: string) => Promise<unknown>
  onHide: (inv: Invite) => void
  onRefresh: () => void
  onError: (e: unknown) => void
}

const when = (i: Invite) => {
  if (!i.start || !i.end) return ''
  const s = new Date(i.start), e = new Date(i.end)
  return i.all_day ? shortDay(s) : `${shortDay(s)}, ${range(s, e)}`
}

function Card({ inv, events, me, open, onOpen, ...p }: Omit<Props, 'invites' | 'onRefresh'> & { inv: Invite; open: boolean; onOpen: () => void }) {
  const [detail, setDetail] = useState<InviteDetail>()
  const [declining, setDeclining] = useState(false)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const send = (answer: Answer, msg?: string) => {
    setBusy(true)
    p.onRespond(inv, answer, msg).finally(() => setBusy(false))
  }
  useEffect(() => {
    if (!open || detail) return
    api.invite(inv.id).then(setDetail).catch(p.onError)
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  const conflicts = inv.conflicts ?? []
  const advice = advise(inv, events, detail)
  if (!open) {
    const others = [...inv.required, ...inv.optional].filter(x => x.email !== me)
    return (
      <button className="card small" onClick={onOpen}>
        <div style={{ minWidth: 0 }}>
          <b>{inv.subject}</b>
          <p className="meta">{inv.kind === 'cancel' ? 'Отмена · ' : ''}{when(inv)}{others.length ? ` · ${others.length} участн.` : ''}</p>
        </div>
        <span style={{ color: 'var(--outline)' }}>⌄</span>
      </button>
    )
  }
  // сама встреча в календаре участника — не занятость
  const busyOthers = detail?.attendees_busy.filter(a => a.conflicts.some(c =>
    !(inv.start && inv.end && Date.parse(c.start) === Date.parse(inv.start) && Date.parse(c.end) === Date.parse(inv.end)))) ?? []
  return (
    <div className={`card${inv.status === 'new' ? ' new' : ''}`}>
      <div>
        <h3>{inv.subject}</h3>
        <p className="meta">{inv.sender_name || inv.sender} · {when(inv)}{inv.location ? ` · ${inv.location}` : ''}</p>
      </div>
      {inv.kind === 'cancel' ? <span className="pill neutral">Встреча отменена</span>
        : advice.kind === 'decline' ? <span className="pill bad">{advice.text.split(' — ')[0]}</span>
        : conflicts.length ? <span className="pill bad">Пересекается: {conflicts.map(c => c.subject).join(', ')}</span>
        : inv.conflicts === null ? <span className="pill warn">Пересечения неизвестны</span>
        : <span className="pill ok">Время свободно</span>}
      {busyOthers.length > 0 && (
        <div className="people">Заняты: {busyOthers.map(a => <span key={a.email} className="busy">{a.email.split('@')[0]} </span>)}</div>
      )}
      <div className={`hint${advice.kind === 'accept' ? ' plain' : ''}`}>
        <Spark />
        <span>Ассистент: {advice.kind === 'decline' ? advice.text.split(' — ')[1] ?? advice.text : advice.text}</span>
      </div>
      {declining ? (
        <div className="reply">
          <textarea autoFocus rows={3} placeholder="Комментарий организатору (необязательно)" value={message}
            onChange={e => setMessage(e.target.value)} />
          <div className="acts">
            <button disabled={busy} onClick={() => setDeclining(false)}>Отмена</button>
            <button disabled={busy} onClick={() => send('tentative', message)}>Под вопросом</button>
            <button className="main danger" disabled={busy} onClick={() => send('decline', message)}>Отклонить</button>
          </div>
        </div>
      ) : (
      <div className="acts">
        {inv.kind === 'cancel' ? (
          <button className="main" onClick={() => p.onHide(inv)}>Понятно</button>
        ) : advice.kind === 'accept' ? (
          <>
            <button disabled={busy} onClick={() => setDeclining(true)}>Отклонить</button>
            <button className="main" disabled={busy} onClick={() => send('accept')}>{busy ? 'Отправляю…' : 'Принять'}</button>
          </>
        ) : (
          <>
            <button disabled={busy} onClick={() => send('accept')}>Принять</button>
            <button disabled={busy} onClick={() => setDeclining(true)}>Отклонить</button>
            <button className="main" disabled={busy || inv.allow_new_time === false}
              onClick={() => p.onPropose(inv, advice.kind === 'decline' ? 'decline' : 'tentative')}
              title={inv.allow_new_time === false ? 'Организатор запретил предлагать другое время' : ''}>
              Предложить время
            </button>
          </>
        )}
      </div>
      )}
    </div>
  )
}

export function Invites({ invites, onRefresh, ...p }: Props) {
  const open = invites.filter(i => i.status !== 'done')
  const [expanded, setExpanded] = useState<Set<number>>(new Set())
  const isOpen = (i: Invite, idx: number) => expanded.has(i.id) || (expanded.size === 0 && idx < 2)
  const fresh = open.filter(i => i.status === 'new').length
  return (
    <aside className="insp">
      <div className="head">
        <h2>Приглашения{open.length ? ` · ${fresh ? `${fresh} нов.` : open.length}` : ''}</h2>
        <button className="link" onClick={onRefresh} title="Проверить почту сейчас">Обновить</button>
      </div>
      {open.length === 0 && <div className="empty">Новых приглашений нет.<br />Ассистент проверяет почту в фоне.</div>}
      {open.map((inv, idx) => (
        <Card key={inv.id} inv={inv} {...p} open={isOpen(inv, idx)}
          onOpen={() => setExpanded(new Set([...(expanded.size ? expanded : new Set(open.slice(0, 2).map(i => i.id))), inv.id]))} />
      ))}
    </aside>
  )
}
