import { useEffect, useState } from 'react'
import { api, isBank, type Answer, type CalEvent, type EventDetail, type Invite, type Person } from '../api'
import { longDay, range } from '../time'
import { DocFrame } from './DocFrame'
import { JoinLink } from './JoinLink'
import { Spark } from './icons'
import { Panel } from './Panel'
import { Loading, Skeleton } from './Loader'
import { Avatar, PeopleBlock, RESP_TEXT } from './People'

/** Встреча в панели справа (или в отдельном окне): участники, описание как в Outlook, ответ на приглашение. */
export function EventPanel({ eventId, preview, invite, owner, solo, onClose, onPlan, onRespond, onPropose, onError }: {
  eventId: string
  preview?: CalEvent | null
  invite?: Invite
  /** Встреча из календаря коллеги: только просмотр, без ответа и переноса */
  owner?: Person
  solo?: boolean
  onClose: () => void
  onPlan: (people: Person[], duration: number, subject: string) => void
  onRespond: (inv: Invite, answer: Answer, message?: string, slot?: { start: string; end: string }, send?: boolean) => Promise<unknown>
  onPropose?: (inv: Invite, answer: 'tentative' | 'decline') => void
  onError: (e: unknown) => void
}) {
  const [d, setD] = useState<EventDetail>()
  const [busy, setBusy] = useState(false)
  const [comment, setComment] = useState('')
  const [reply, setReply] = useState(true)  // false — «Не отправлять ответ», как в Outlook
  useEffect(() => {
    setD(undefined)
    api.event(eventId).then(x => { setD(x); if (solo) document.title = `${x.subject || '(без темы)'} — meetbot` }).catch(onError)
  }, [eventId]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setComment(invite?.decision?.message ?? '') }, [invite?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const ev = d ?? preview
  const answer = (a: Answer, slot?: { start: string; end: string } | null) => {
    if (!invite) return
    setBusy(true)
    onRespond(invite, a, reply ? comment.trim() || undefined : undefined, reply ? slot ?? undefined : undefined, reply)
      .finally(() => setBusy(false))
  }
  if (!ev) {
    return <Panel title="Встреча" solo={solo} onClose={onClose}><Loading kind="event" /><Skeleton lines={5} /></Panel>
  }
  const s = new Date(ev.start), e = new Date(ev.end)
  const people = [...(d?.required ?? []), ...(d?.optional ?? [])]
  const organizer = ev.organizer || ev.organizer_name ? { email: ev.organizer || ev.organizer_name, name: ev.organizer_name } : null
  const dec = invite?.decision
  const color = ev.color ?? invite?.category_color
  const category = ev.category ?? invite?.category
  const canAnswer = !owner && !!invite && invite.kind === 'request' && invite.status !== 'done' && e.getTime() > Date.now()
  const foot = canAnswer ? (
    <>
      {reply && <textarea rows={2} placeholder={`Комментарий для ${invite.organizer_name || invite.organizer || 'организатора'}, необязательно`}
        value={comment} onChange={x => setComment(x.target.value)} />}
      <label className="check" title="Как «Не отправлять ответ» в Outlook: встреча останется в календаре, организатор письма не получит">
        <input type="checkbox" checked={reply} onChange={x => setReply(x.target.checked)} />
        Отправить ответ организатору{invite.organizer_name ? ` (${invite.organizer_name})` : ''}
      </label>
      <div className="row">
        <button className={`btn${dec?.answer === 'accept' ? ' primary' : ''}`} disabled={busy} onClick={() => answer('accept')}>Принять</button>
        <button className={`btn${dec?.answer === 'tentative' && !dec.proposed ? ' primary' : ''}`} disabled={busy} onClick={() => answer('tentative')}>Под вопросом</button>
        <button className={`btn${dec?.answer === 'decline' && !dec.proposed ? ' primary' : ''}`} disabled={busy} onClick={() => answer('decline')}>Отклонить</button>
        {!reply ? null : dec?.proposed ? (
          <button className="btn primary" disabled={busy} onClick={() => answer(dec.answer, dec.proposed)}
            title="Отклонить и предложить окно, когда свободны все участники">
            Предложить {longDay(new Date(dec.proposed.start)).toLowerCase()}, {range(new Date(dec.proposed.start), new Date(dec.proposed.end))}
          </button>
        ) : onPropose && invite.allow_new_time !== false && (
          <button className="btn ghost" disabled={busy} onClick={() => onPropose(invite, 'tentative')}>Другое время…</button>
        )}
      </div>
    </>
  ) : people.length > 0 && !invite && !owner ? (
    <div className="row">
      <span className="note" />
      <button className="btn primary" onClick={() => onPlan(people.map(p => ({ email: p.email, name: p.name || p.email })),
        Math.round((e.getTime() - s.getTime()) / 60000), ev.subject)}>Перенести…</button>
    </div>
  ) : undefined

  return (
    <Panel title={ev.subject || '(без темы)'} color={color} solo={solo} onClose={onClose} foot={foot}
      size={d?.doc ? 'wide' : 'normal'}
      popoutUrl={`/?event=${encodeURIComponent(eventId)}${owner ? `&owner=${encodeURIComponent(owner.email)}` : ''}`}>
      <div className="ep-rows">
        {owner && (
          <div className="ep-row owner"><span className="ic"><Avatar p={owner} size={20} /></span>
            <div>Календарь коллеги: <b>{owner.name || owner.email}</b><small className="why"> · только просмотр</small></div></div>
        )}
        <div className="ep-row"><span className="ic">🕘</span><div>{longDay(s)}{ev.all_day ? ', весь день' : `, ${range(s, e)}`}{ev.recurring ? ' · повторяется' : ''}</div></div>
        {ev.online && (
          <div className="ep-row"><span className="ic" /><div><JoinLink link={ev.online} big text={`Подключиться к ${ev.online.label}`} />
            <small className="why join-url">{ev.online.url}</small></div></div>
        )}
        {ev.location && ev.location !== ev.online?.label && <div className="ep-row"><span className="ic">📍</span><div>{ev.location}</div></div>}
        {(category || isBank(ev)) && (
          <div className="ep-row"><span className="ic">🏷</span><div>
            <span className="cat-pill" style={color ? { background: `${color}22`, color, borderColor: `${color}55` } : undefined}>{category ?? 'Общебанковское'}</span>
            {invite?.category_reason && <small className="why"> · {invite.category_reason}</small>}
          </div></div>
        )}
        {ev.is_meeting && ev.my_response && ev.my_response !== 'Organizer' && (
          <div className="ep-row"><span className="ic">✓</span><div>{owner ? 'Ответ коллеги' : 'Ваш ответ'}: {RESP_TEXT[ev.my_response] ?? ev.my_response}
            {invite?.answered?.by === 'auto' && <small className="why"> · ответил ассистент по правилу категории</small>}
            {invite?.answered?.sent === false && <small className="why"> · без отправки ответа организатору</small>}</div></div>
        )}
      </div>
      {dec && canAnswer && reply && (
        <div className={`hint${dec.answer === 'accept' ? ' plain' : ''}`}><Spark />
          <span>Ассистент: {dec.reason}{dec.auto ? '. Категория в авто-режиме — ответ уйдёт сам' : ''}</span></div>
      )}
      {invite?.auto_error && <div className="hint bad">Авто-ответ не отправлен: {invite.auto_error}</div>}
      <div className={d?.doc ? 'ep-grid' : 'ep-stack'}>
        {d?.doc ? (
          <DocFrame doc={d.doc} />
        ) : d?.body ? <div className="ep-text">{d.body}</div> : null}
        {d ? <PeopleBlock required={d.required} optional={d.optional} rooms={d.rooms} organizer={organizer} />
          : <div><Loading kind="event" inline /><Skeleton lines={4} /></div>}
      </div>
    </Panel>
  )
}
