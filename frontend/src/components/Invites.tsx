import { useEffect, useState } from 'react'
import { api, type Answer, type CalEvent, type Invite, type InviteDetail } from '../api'
import { advise } from '../assistant'
import { range, shortDay } from '../time'
import { Spark } from './icons'
import { AvatarStack } from './People'
import { JoinLink } from './JoinLink'
import { Dots, Loading } from './Loader'

interface Props {
  invites: Invite[]
  /** первый ответ сервера уже пришёл — до него вместо «нет приглашений» прыгают точки */
  loaded?: boolean
  events: CalEvent[]
  me: string
  onPropose: (inv: Invite, answer: 'tentative' | 'decline') => void
  onRespond: (inv: Invite, answer: Answer, message?: string, slot?: { start: string; end: string }, send?: boolean) => Promise<unknown>
  onHide: (inv: Invite) => void
  onRemoveCancelled: (inv: Invite) => Promise<unknown>
  /** Открыть встречу в панели справа: описание, все участники */
  onOpen: (inv: Invite) => void
  onRefresh: () => void
  onError: (e: unknown) => void
}

const when = (i: Invite) => {
  if (!i.start || !i.end) return ''
  const s = new Date(i.start), e = new Date(i.end)
  return i.all_day ? shortDay(s) : `${shortDay(s)}, ${range(s, e)}`
}

function Card({ inv, events, me, open, onExpand, ...p }: Omit<Props, 'invites' | 'onRefresh' | 'loaded'> & { inv: Invite; open: boolean; onExpand: () => void }) {
  const [detail, setDetail] = useState<InviteDetail>()
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [declining, setDeclining] = useState(false)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const send = (answer: Answer, msg?: string, slot?: { start: string; end: string } | null) => {
    setBusy(true)
    p.onRespond(inv, answer, msg, slot ?? undefined).finally(() => setBusy(false))
  }
  /** «Не отправлять ответ», как в Outlook: встреча в календаре, организатор письма не получает */
  const silent = () => { setBusy(true); p.onRespond(inv, 'accept', undefined, undefined, false).finally(() => setBusy(false)) }
  const dec = inv.decision
  useEffect(() => {
    if (!open || detail || inv.kind !== 'request') return
    let stop = false
    setLoadingDetail(true)
    api.invite(inv.id)
      .then(d => { if (!stop) setDetail(d) })
      .catch(e => { if (!stop) p.onError(e) })
      .finally(() => { if (!stop) setLoadingDetail(false) })
    return () => { stop = true }
  }, [open, inv.id, inv.kind]) // eslint-disable-line react-hooks/exhaustive-deps

  const conflicts = inv.conflicts ?? []
  const advice = advise(inv, events, detail)
  if (!open) {
    const others = [...inv.required, ...inv.optional].filter(x => x.email !== me)
    return (
      <button className="card small" onClick={onExpand}>
        <div style={{ minWidth: 0 }}>
          <b>{inv.category_color && <i className="cdot" style={{ background: inv.category_color }} />}{inv.subject}</b>
          <p className="meta">{inv.kind === 'cancel' ? 'Отмена · ' : ''}{when(inv)}</p>
        </div>
        {others.length > 0 && <AvatarStack people={others} max={3} size={22} />}
      </button>
    )
  }
  // сама встреча в календаре участника — не занятость
  const busyOthers = detail?.attendees_busy.filter(a => a.conflicts.some(c =>
    !(inv.start && inv.end && Date.parse(c.start) === Date.parse(inv.start) && Date.parse(c.end) === Date.parse(inv.end)))) ?? []
  const canOpen = inv.kind === 'request' && !!inv.calendar_id
  const handleCardClick = (ev: React.MouseEvent) => {
    if (!canOpen) return
    if ((ev.target as HTMLElement).closest('button, a, textarea, input, select')) return
    p.onOpen(inv)
  }
  return (
    <div className={`card${inv.status === 'new' ? ' new' : ''}${canOpen ? ' clickable' : ''}`}
      onClick={handleCardClick}
      title={canOpen ? 'Нажмите на карточку, чтобы открыть встречу' : undefined}>
      <div>
        <h3>{inv.subject}</h3>
        <p className="meta">{inv.sender_name || inv.sender} · {when(inv)}{inv.location && inv.location !== inv.online?.label ? ` · ${inv.location}` : ''}
          {inv.online && <> · <JoinLink link={inv.online} /></>}</p>
      </div>
      <div className="card-row">
        {inv.category && <span className="cat-pill" style={{ background: `${inv.category_color}22`, color: inv.category_color ?? undefined, borderColor: `${inv.category_color}55` }}
          title={inv.category_reason ?? ''}>{inv.category}</span>}
        <AvatarStack people={[...inv.required, ...inv.optional].filter(x => x.email !== me)} max={5} size={22} />
      </div>
      {inv.kind === 'cancel' ? <span className="pill neutral">Встреча отменена</span>
        : advice.kind === 'decline' ? <span className="pill bad">{advice.text.split(' — ')[0]}</span>
        : conflicts.length ? <span className="pill bad">Пересекается: {conflicts.map(c => c.subject).join(', ')}</span>
        : inv.conflicts === null ? <span className="pill warn">Пересечения неизвестны</span>
        : <span className="pill ok">Время свободно</span>}
      {loadingDetail && <div className="people"><Loading kind="slots" inline /></div>}
      {busyOthers.length > 0 && (
        <div className="people">Заняты: {busyOthers.map(a => <span key={a.email} className="busy" title={a.email}>{a.name || a.email}</span>)}</div>
      )}
      <div className={`hint${(dec ? dec.answer : advice.kind) === 'accept' ? ' plain' : ''}`}>
        <Spark />
        <span>Ассистент: {dec ? dec.reason : advice.kind === 'decline' ? advice.text.split(' — ')[1] ?? advice.text : advice.text}</span>
      </div>
      {inv.auto_error && <div className="hint bad">Авто-ответ не отправлен: {inv.auto_error}</div>}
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
          <>
            <button disabled={busy} onClick={() => p.onHide(inv)}>Скрыть</button>
            <button className="main danger" disabled={busy} onClick={() => { setBusy(true); p.onRemoveCancelled(inv).finally(() => setBusy(false)) }}>
              {busy ? <Dots size={5} count={3} /> : 'Удалить из календаря'}
            </button>
          </>
        ) : dec ? (
          <>
            {dec.answer !== 'decline' && <button disabled={busy} onClick={() => setDeclining(true)}>Отклонить</button>}
            {dec.answer !== 'accept' && (
              <button disabled={busy} onClick={silent}
                title="Встреча появится в календаре принятой, организатор письма не получит">Принять без ответа</button>
            )}
            <button className={`main${dec.answer === 'decline' ? ' danger' : ''}`} disabled={busy}
              onClick={() => dec.answer === 'accept' ? silent() : send(dec.answer, dec.message || undefined, dec.proposed)}
              title={dec.answer === 'accept' ? 'Встреча появится в календаре принятой, организатор письма не получит' : dec.message ? `Комментарий: ${dec.message}` : ''}>
              {busy ? <Dots size={5} count={3} /> : dec.answer === 'accept' ? 'Принять без ответа'
                : dec.proposed ? `Предложить ${shortDay(new Date(dec.proposed.start))}, ${range(new Date(dec.proposed.start), new Date(dec.proposed.end))}`
                : { tentative: 'Под вопросом', decline: 'Отклонить' }[dec.answer]}
            </button>
          </>
        ) : advice.kind === 'accept' ? (
          <>
            <button disabled={busy} onClick={() => setDeclining(true)}>Отклонить</button>
            <button className="main" disabled={busy} onClick={silent}
              title="Встреча появится в календаре принятой, организатор письма не получит">{busy ? <Dots size={5} count={3} /> : 'Принять без ответа'}</button>
          </>
        ) : (
          <>
            <button disabled={busy} onClick={silent}
              title="Встреча появится в календаре принятой, организатор письма не получит">Принять без ответа</button>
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

export function Invites({ invites, onRefresh, loaded = true, ...p }: Props) {
  const open = invites.filter(i => i.status !== 'done')
  const [expanded, setExpanded] = useState<Set<number>>(new Set())
  const isOpen = (i: Invite, idx: number) => expanded.has(i.id) || (expanded.size === 0 && idx < 2)
  const fresh = open.filter(i => i.status === 'new').length
  const dayAgo = Date.now() - 2 * 86400_000
  const auto = invites.filter(i => i.answered?.by === 'auto' && Date.parse(i.answered.at) > dayAgo)
  return (
    <aside className="insp">
      <div className="head">
        <h2>Приглашения{open.length ? ` · ${fresh ? `${fresh} нов.` : open.length}` : ''}</h2>
        <button className="link" onClick={onRefresh} title="Проверить почту сейчас">Обновить</button>
      </div>
      {!loaded && <Loading kind="invites" />}
      {loaded && open.length === 0 && <div className="empty">Новых приглашений нет.<br />Ассистент проверяет почту в фоне.</div>}
      {open.map((inv, idx) => (
        <Card key={inv.id} inv={inv} {...p} open={isOpen(inv, idx)}
          onExpand={() => setExpanded(new Set([...(expanded.size ? expanded : new Set(open.slice(0, 2).map(i => i.id))), inv.id]))} />
      ))}
      {auto.length > 0 && (
        <details className="auto-done">
          <summary>Ассистент ответил сам · {auto.length}</summary>
          {auto.map(i => (
            <button key={i.id} className="auto-row" onClick={() => p.onOpen(i)}>
              <i className="cdot" style={{ background: i.category_color ?? 'var(--outline)' }} />
              <span><b>{i.subject}</b><small>{{ accept: i.answered?.sent === false ? 'принято без ответа' : 'принято', tentative: 'под вопросом', decline: 'отклонено' }[i.answered!.answer]}
                {i.answered?.proposed_start ? ', предложено другое время' : ''} · {i.category}</small></span>
            </button>
          ))}
        </details>
      )}
    </aside>
  )
}
