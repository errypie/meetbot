import { useEffect, useState } from 'react'
import { api, attachmentUrl, isBank, type Answer, type CalEvent, type EventDetail, type FreeBusy, type Invite, type Person } from '../api'
import { longDay, range } from '../time'
import { DocFrame } from './DocFrame'
import { JoinLink } from './JoinLink'
import { BellIco, CheckIco, ClockIco, LockIco, PaperclipIco, PinIco, Spark, TagIco } from './icons'
import { Panel } from './Panel'
import { ReplyForm } from './ReplyForm'
import { Loading, Skeleton } from './Loader'
import { Avatar, PeopleBlock, RESP_TEXT } from './People'

const FB_LABELS: Record<string, string> = {
  Busy: 'Занят', Free: 'Свободен', Tentative: 'Под вопросом', OOF: 'Нет на месте', WorkingElsewhere: 'Работаю в другом месте',
}
const REMINDERS: [string, string][] = [['', 'Без напоминания'], ['0', 'В момент начала'], ['5', 'За 5 мин'], ['10', 'За 10 мин'], ['15', 'За 15 мин'], ['30', 'За 30 мин'], ['60', 'За 1 час']]

const fmtSize = (b: number) => b < 1024 ? `${b} Б` : b < 1024 * 1024 ? `${Math.round(b / 1024)} КБ` : `${(b / 1048576).toFixed(1)} МБ`
const toLocalDate = (iso: string) => {
  const d = new Date(iso)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const toLocalHM = (iso: string) => {
  const d = new Date(iso)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** Встреча в панели справа (или в отдельном окне): детали, редактирование, отмена/удаление, вложения, ответ. */
export function EventPanel({ eventId, preview, invite, owner, solo, onClose, onReschedule, onRespond, onRespondEvent, onPropose, onChanged, onError }: {
  eventId: string
  preview?: CalEvent | null
  invite?: Invite
  /** Встреча из календаря коллеги: только просмотр, без ответа и переноса */
  owner?: Person
  solo?: boolean
  onClose: () => void
  onReschedule: (ev: EventDetail) => void
  onRespond: (inv: Invite, answer: Answer, message?: string, slot?: { start: string; end: string }, send?: boolean) => Promise<unknown>
  onRespondEvent: (eventId: string, subject: string, answer: Answer, message?: string, send?: boolean, scope?: 'occurrence' | 'series') => Promise<unknown>
  onPropose?: (inv: Invite, answer: 'tentative' | 'decline') => void
  onChanged: (msg?: string) => void
  onError: (e: unknown) => void
}) {
  const [d, setD] = useState<EventDetail>()
  const [gone, setGone] = useState('')  // встречу не загрузить (удалена, нет доступа) — вместо вечной «загрузки»
  const [busy, setBusy] = useState(false)
  const [comment, setComment] = useState('')
  const [showComment, setShowComment] = useState(false)
  const [scope, setScope] = useState<'occurrence' | 'series'>('occurrence')
  const [editing, setEditing] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [cancelMsg, setCancelMsg] = useState('')

  // поля формы редактирования
  const [edSubj, setEdSubj] = useState('')
  const [edDate, setEdDate] = useState('')
  const [edStart, setEdStart] = useState('')
  const [edEnd, setEdEnd] = useState('')
  const [edAllDay, setEdAllDay] = useState(false)
  const [edLoc, setEdLoc] = useState('')
  const [edFb, setEdFb] = useState<FreeBusy>('Busy')
  const [edPriv, setEdPriv] = useState(false)
  const [edRem, setEdRem] = useState('15')
  const [edBody, setEdBody] = useState('')
  const [edCats, setEdCats] = useState('')

  useEffect(() => {
    setD(undefined); setGone(''); setEditing(false); setDeleting(false); setShowComment(false); setScope('occurrence')
    api.event(eventId).then(x => { setD(x); if (solo) document.title = `${x.subject || '(без темы)'} — meetbot` })
      .catch(e => { if (preview) onError(e); else setGone(e?.message || String(e)) })
  }, [eventId]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setComment(invite?.decision?.message ?? '') }, [invite?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const ev = d ?? preview
  const openEdit = () => {
    if (!ev) return
    setEdSubj(ev.subject)
    setEdDate(toLocalDate(ev.start))
    setEdStart(toLocalHM(ev.start))
    setEdEnd(toLocalHM(ev.end))
    setEdAllDay(ev.all_day)
    setEdLoc(ev.location_raw || ev.location || '')
    setEdFb((ev.free_busy as FreeBusy) || 'Busy')
    setEdPriv(!!ev.private)
    setEdRem(ev.reminder === null || ev.reminder === undefined ? '' : String(ev.reminder))
    setEdBody(d?.body ?? '')
    setEdCats((ev.categories ?? []).join(', '))
    setEditing(true); setDeleting(false)
  }

  const saveEdit = () => {
    if (!ev || !edSubj.trim()) return
    setBusy(true)
    const startDt = edAllDay ? new Date(`${edDate}T00:00:00`) : new Date(`${edDate}T${edStart}:00`)
    const endDt = edAllDay ? new Date(startDt.getTime() + 86400_000) : new Date(`${edDate}T${edEnd}:00`)
    api.updateEvent({
      id: eventId, scope, subject: edSubj.trim(), start: startDt.toISOString(), end: endDt.toISOString(),
      all_day: edAllDay, location: edLoc.trim(), free_busy: edFb, private: edPriv,
      reminder: edRem === '' ? null : Number(edRem),
      categories: edCats.split(',').map(x => x.trim()).filter(Boolean),
      body: d?.doc ? undefined : edBody,
    }).then(() => {
      setEditing(false)
      onChanged(`Сохранено: «${edSubj.trim()}»`)
      api.event(eventId).then(setD).catch(() => {})
    }).catch(onError).finally(() => setBusy(false))
  }

  const doDelete = () => {
    if (!ev) return
    setBusy(true)
    api.deleteEvent(eventId, scope, cancelMsg.trim() || undefined)
      .then(r => {
        onChanged(r.cancelled ? `Встреча «${ev.subject}» отменена` : `Событие «${ev.subject}» удалено из календаря`)
        onClose()
      })
      .catch(onError).finally(() => setBusy(false))
  }

  const [replyError, setReplyError] = useState('')
  const answer = (a: Answer, sendReply = true, slot?: { start: string; end: string } | null, msgOverride?: string) => {
    if (!ev) return
    setBusy(true)
    const msg = (msgOverride !== undefined ? msgOverride : comment).trim() || undefined
    const p = invite && invite.status !== 'done' && scope === 'occurrence'
      ? onRespond(invite, a, sendReply ? msg : undefined, sendReply ? slot ?? undefined : undefined, sendReply)
      : onRespondEvent(eventId, ev.subject, a, sendReply ? msg : undefined, sendReply, scope)
    setReplyError('')
    p.catch(e => setReplyError(e.message || String(e))).finally(() => setBusy(false))
  }

  if (!ev) {
    return <Panel title="Встреча" solo={solo} onClose={onClose}>
      {gone ? <div className="empty">{gone}</div> : <><Loading kind="event" /><Skeleton lines={5} /></>}
    </Panel>
  }

  const s = new Date(ev.start), e = new Date(ev.end)
  // «К32 · 512 · Jazz» → «К32 · 512»: про Jazz и так говорит зелёная кнопка выше
  const place = ev.online && ev.location.endsWith(` · ${ev.online.label}`)
    ? ev.location.slice(0, -(ev.online.label.length + 3)) : ev.location === ev.online?.label ? '' : ev.location
  const organizer = ev.organizer || ev.organizer_name ? { email: ev.organizer || ev.organizer_name, name: ev.organizer_name } : null
  const dec = invite?.decision
  const color = ev.color ?? invite?.category_color
  const category = ev.category ?? invite?.category
  const isOrganizer = !owner && (!ev.is_meeting || ev.my_response === 'Organizer')
  const canEdit = !owner && !ev.cancelled && isOrganizer
  const isFutureOrSeries = e.getTime() > Date.now() || ev.recurring
  const canAnswer = !owner && !ev.cancelled && ev.is_meeting && ev.my_response !== 'Organizer' && !isBank(ev) && isFutureOrSeries

  const scopeSwitch = ev.recurring && (
    <div className="seg" style={{ marginRight: 6 }}>
      <button className={scope === 'occurrence' ? 'on' : ''} onClick={() => setScope('occurrence')}>Эта встреча</button>
      <button className={scope === 'series' ? 'on' : ''} onClick={() => setScope('series')}>Вся серия</button>
    </div>
  )

  const foot = editing ? (
    <div className="row">
      {scopeSwitch}
      <span className="note" />
      <button className="btn" disabled={busy} onClick={() => setEditing(false)}>Отмена</button>
      <button className="btn primary" disabled={busy || !edSubj.trim()} onClick={saveEdit}>Сохранить</button>
    </div>
  ) : deleting ? (
    <>
      {scopeSwitch}
      {ev.is_meeting && isOrganizer && (
        <textarea rows={2} placeholder="Сообщение участникам об отмене (необязательно)" value={cancelMsg} onChange={x => setCancelMsg(x.target.value)} />
      )}
      <div className="row">
        <span className="note">{ev.is_meeting && isOrganizer ? 'Участники получат уведомление об отмене' : 'Событие будет удалено из календаря'}</span>
        <button className="btn" disabled={busy} onClick={() => setDeleting(false)}>Назад</button>
        <button className="btn danger" disabled={busy} onClick={doDelete}>
          {ev.is_meeting && isOrganizer ? 'Отменить встречу' : 'Удалить'}
        </button>
      </div>
    </>
  ) : canAnswer && showComment ? (
    <>
      {replyError && <p className="reply-error" role="alert">{replyError}</p>}
      <ReplyForm organizer={ev.organizer_name || ev.organizer || 'Организатор'} message={comment}
        onChange={setComment} busy={busy} onClose={() => setShowComment(false)}
        onSend={(a, msg) => answer(a, true, undefined, msg)} />
    </>
  ) : canAnswer ? (
    <div className="row wrap">
      {replyError && <p className="reply-error" role="alert">{replyError}</p>}
      {scopeSwitch}
      <button className="btn" style={{ marginRight: 'auto' }} disabled={busy} onClick={() => setShowComment(true)}>
        Написать ответ
      </button>
      <button className={`btn${dec?.answer === 'accept' ? ' primary' : ''}`} disabled={busy} onClick={() => answer('accept', false)}
        title="Встреча останется принятой в вашем календаре, организатор письма не получит">Принять без ответа</button>
      <button className={`btn${dec?.answer === 'tentative' && !dec.proposed ? ' primary' : ''}`} disabled={busy} onClick={() => answer('tentative', true)}>Под вопросом</button>
      <button className={`btn${dec?.answer === 'decline' && !dec.proposed ? ' primary' : ''}`} disabled={busy} onClick={() => answer('decline', true)}>Отклонить</button>
      {dec?.proposed ? (
        <button className="btn primary" disabled={busy} onClick={() => answer(dec.answer, true, dec.proposed)}
          title="Отклонить и предложить окно, когда свободны все участники">
          Предложить {longDay(new Date(dec.proposed.start)).toLowerCase()}, {range(new Date(dec.proposed.start), new Date(dec.proposed.end))}
        </button>
      ) : invite && onPropose && invite.allow_new_time !== false && (
        <button className="btn ghost" disabled={busy} onClick={() => onPropose(invite, 'tentative')}>Другое время…</button>
      )}
    </div>
  ) : !owner ? (
    <div className="row">
      <button className="btn danger" disabled={busy} onClick={() => setDeleting(true)}>
        {ev.cancelled ? 'Удалить из календаря' : ev.is_meeting && isOrganizer ? 'Отменить встречу' : 'Удалить'}
      </button>
      <span className="note" />
      {canEdit && <button className="btn" disabled={busy} onClick={openEdit}>Изменить</button>}
      {canEdit && d && (
        <button className="btn primary" disabled={busy} onClick={() => onReschedule(d)}>Перенести…</button>
      )}
    </div>
  ) : undefined

  return (
    <Panel title={editing ? 'Редактирование' : (ev.subject || '(без темы)')} color={color} solo={solo} onClose={onClose} foot={foot}
      size={d?.doc && !editing ? 'wide' : 'normal'}
      popoutUrl={`/?event=${encodeURIComponent(eventId)}${owner ? `&owner=${encodeURIComponent(owner.email)}` : ''}`}>
      {editing ? (
        <div className="settings-grid">
          <div className="field full"><label>Тема</label><input value={edSubj} onChange={x => setEdSubj(x.target.value)} /></div>
          <div className="field"><label>Дата</label><input type="date" value={edDate} onChange={x => setEdDate(x.target.value)} /></div>
          <div className="field"><label>Режим</label>
            <label className="check" style={{ height: 34 }}><input type="checkbox" checked={edAllDay} onChange={x => setEdAllDay(x.target.checked)} /> Весь день</label>
          </div>
          {!edAllDay && <>
            <div className="field"><label>Начало</label><input type="time" value={edStart} onChange={x => setEdStart(x.target.value)} /></div>
            <div className="field"><label>Конец</label><input type="time" value={edEnd} onChange={x => setEdEnd(x.target.value)} /></div>
          </>}
          <div className="field full"><label>Место / ссылка</label><input value={edLoc} onChange={x => setEdLoc(x.target.value)} placeholder="Переговорная или ссылка Jazz" /></div>
          <div className="field"><label>Показать как</label>
            <select value={edFb} onChange={x => setEdFb(x.target.value as FreeBusy)}>
              {Object.entries(FB_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
          <div className="field"><label>Напоминание</label>
            <select value={edRem} onChange={x => setEdRem(x.target.value)}>
              {REMINDERS.map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
          <div className="field"><label>Категории Outlook</label><input value={edCats} onChange={x => setEdCats(x.target.value)} placeholder="Через запятую" /></div>
          <div className="field"><label>Приватность</label>
            <label className="check" style={{ height: 34 }}><input type="checkbox" checked={edPriv} onChange={x => setEdPriv(x.target.checked)} /> Личное событие</label>
          </div>
          {!d?.doc && (
            <div className="field full"><label>Описание / повестка</label><textarea rows={4} value={edBody} onChange={x => setEdBody(x.target.value)} /></div>
          )}
        </div>
      ) : (
        <>
          <div className="ep-rows">
            {owner && (
              <div className="ep-row owner"><span className="ic"><Avatar p={owner} size={20} /></span>
                <div>Календарь коллеги: <b>{owner.name || owner.email}</b><small className="why"> · только просмотр</small></div></div>
            )}
            <div className="ep-row"><span className="ic"><ClockIco /></span><div>{longDay(s)}{ev.all_day ? ', весь день' : `, ${range(s, e)}`}{ev.recurring ? ' · повторяется' : ''}</div></div>
            {ev.online && (
              <div className="ep-row"><span className="ic" /><div><JoinLink link={ev.online} big text={`Подключиться к ${ev.online.label}`} />
                <small className="why join-url">{ev.online.url}</small></div></div>
            )}
            {place && <div className="ep-row"><span className="ic"><PinIco /></span><div>{place}</div></div>}
            <div className="ep-row"><span className="ic"><TagIco /></span><div className="ep-badges">
              {ev.free_busy && <span className="pill neutral">{FB_LABELS[ev.free_busy] ?? ev.free_busy}</span>}
              {ev.private && <span className="pill warn"><LockIco size={12} /> Личное</span>}
              {ev.reminder !== null && ev.reminder !== undefined && <span className="pill neutral"><BellIco size={12} /> за {ev.reminder} мин</span>}
              {(category || isBank(ev)) && (
                <span className="cat-pill" style={color ? { background: `${color}22`, color, borderColor: `${color}55` } : undefined}>{category ?? 'Общебанковское'}</span>
              )}
              {invite?.category_reason && <small className="why">{invite.category_reason}</small>}
            </div></div>
            {ev.is_meeting && ev.my_response && ev.my_response !== 'Organizer' && (
              <div className="ep-row"><span className="ic"><CheckIco /></span><div>{owner ? 'Ответ коллеги' : 'Ваш ответ'}: {RESP_TEXT[ev.my_response] ?? ev.my_response}
                {invite?.answered?.by === 'auto' && <small className="why"> · ответил ассистент по правилу категории</small>}
                {invite?.answered?.sent === false && <small className="why"> · без отправки ответа организатору</small>}</div></div>
            )}
          </div>
          {dec && canAnswer && (
            <div className={`hint${dec.answer === 'accept' ? ' plain' : ''}`}><Spark />
              <span>Ассистент: {dec.reason}{dec.auto ? '. Категория в авто-режиме — ответ уйдёт сам' : ''}</span></div>
          )}
          {invite?.auto_error && <div className="hint bad">Авто-ответ не отправлен: {invite.auto_error}</div>}
          {d?.attachments && d.attachments.length > 0 && (
            <div className="att-list">
              <h4>Вложения ({d.attachments.length})</h4>
              <div className="att-chips">
                {d.attachments.map(a => (
                  <a key={a.id} className="att-chip" href={attachmentUrl(eventId, a.id)} download={a.name}>
                    <PaperclipIco size={13} /> <span>{a.name}</span> <small>{fmtSize(a.size)}</small>
                  </a>
                ))}
              </div>
            </div>
          )}
          <div className={d?.doc ? 'ep-grid' : 'ep-stack'}>
            {d?.doc ? (
              <DocFrame doc={d.doc} />
            ) : d?.body ? <div className="ep-text">{d.body}</div> : null}
            {d ? <PeopleBlock required={d.required} optional={d.optional} rooms={d.rooms} organizer={organizer} />
              : <div><Loading kind="event" inline /><Skeleton lines={4} /></div>}
          </div>
        </>
      )}
    </Panel>
  )
}
