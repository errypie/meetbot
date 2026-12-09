import { useEffect, useRef, useState } from 'react'
import { api, isBank, type Answer, type ReplyChoice, type AssistantFeed, type AssistantMessage, type CalEvent, type Health, type Invite, type Me, type Slot, type WeekStats } from '../api'
import { hhmm, longDay, shortDay } from '../time'
import { Composer, type Mention } from './Composer'
import { InviteCard } from './Invites'
import { ReplyCard } from './ReplyCard'
import { JoinLink } from './JoinLink'
import { Dots, Loading, Skeleton } from './Loader'
import { Avatar, MeCard } from './People'
import type { PlanPreset } from './PlanSheet'
import { Spark } from './icons'
import './assistant-page.css'

const prompts = [
  ['Найти время для встречи', 'Поставь завтра 30 минут с /'],
  ['Свободные окна', 'Свободные окна завтра'],
  ['Фокус-время', 'Забронируй фокус-время завтра на 1 час'],
  ['Аудит недели', 'Аудит нагрузки недели'],
  ['Разобрать приглашения', 'Ответь на приглашения по правилам категорий'],
]
const ANSWER_TEXT = { accept: 'принято', tentative: 'под вопросом', decline: 'отклонено' }
const DONE_TEXT = { accept: 'Принято', tentative: 'Под вопросом', decline: 'Отклонено' }
const time = (slot: Slot) => `${hhmm(new Date(slot.start))}–${hhmm(new Date(slot.end))}`
const dateTime = (slot: Slot) => `${shortDay(new Date(slot.start))}, ${time(slot)}`
const MIN = 60_000

interface Props {
  active: boolean
  me: Me
  health: Health | null
  /** Приглашения из календаря — свежее, чем в ленте: после ответа карточка сразу уходит */
  invites: Invite[]
  events: CalEvent[]
  /** Встреча, открытая в панели справа */
  selected: string | null
  onOpenEvent: (id: string, preview?: CalEvent) => void
  onRespond: (inv: Invite, answer: Answer, message?: string, slot?: { start: string; end: string }, send?: boolean) => Promise<unknown>
  onPropose: (inv: Invite, answer: 'tentative' | 'decline') => void
  onPlan: (p: PlanPreset) => void
  onHide: (inv: Invite) => void
  onRemoveCancelled: (inv: Invite) => Promise<unknown>
  onChanged: () => void
  onReport: (text: string, sub?: string) => void
  onError: (e: unknown) => void
  /** Перетаскивание разделителей колонок — те же ширины, что у колонок календаря */
  resizing: null | 'side' | 'insp'
  onResize: (which: 'side' | 'insp') => void
  onResetSize: (which: 'side' | 'insp') => void
  /** Перейти на страницу «Статистика» */
  onOpenStats?: () => void
}

/** Нагрузка недели: цифры и часы по дням столбиками. */
function Audit({ stats, onOpenStats }: { stats: WeekStats; onOpenStats?: () => void }) {
  const max = Math.max(1, ...stats.by_day.map(d => d.hours))
  return <div className="assistant-audit">
    <div className="audit-head">
      <span><b>{stats.meetings_count}</b> встреч</span>
      <span><b>{stats.total_hours}</b> ч на встречах</span>
      <span><b>{stats.focus_hours}</b> ч окон для фокуса</span>
      <span className={stats.load_pct > 70 ? 'hot' : ''}><b>{stats.load_pct}%</b> нагрузки</span>
    </div>
    <div className="audit-bars">
      {stats.by_day.map(day => <div key={day.day} className="audit-day" title={`${day.day}: ${day.hours} ч`}>
        <b>{day.hours}</b>
        <span><i style={{ height: `${Math.max(4, day.hours / max * 100)}%` }} className={day.hours >= 6 ? 'hot' : ''} /></span>
        <small>{day.day}</small>
      </div>)}
    </div>
    <p className="audit-foot">Только встречи с другими людьми{stats.solo_count ? ` — ${stats.solo_count} ${stats.solo_count === 1 ? 'запись' : stats.solo_count < 5 ? 'записи' : 'записей'}, где вы один, не учтены` : ''}.
      {onOpenStats && <> <button className="link" onClick={onOpenStats}>Подробная статистика →</button></>}</p>
  </div>
}

function DraftCard({ message, busy, onCommit, onEdit, onOpen }: {
  message: Extract<AssistantMessage, { kind: 'draft' }>
  busy: boolean
  onCommit: (id: number, slot: number) => void
  onEdit: (slot: number) => void
  onOpen: (id: string) => void
}) {
  const [selected, select] = useState(0)
  const draft = message.payload
  const slot = draft.slots[selected]
  const other = draft.slots.length > 1 ? (selected + 1) % draft.slots.length : -1
  return <div className="assistant-card draft">
    <h3>{draft.subject}</h3>
    <p className="draft-when">
      {slot ? <>{longDay(new Date(slot.start))} · {time(slot)}</> : 'Окна не нашлось'} ({draft.duration} мин)
      {!!draft.attendees.length && slot && <span className="ok"> · ✓ Все свободны</span>}
    </p>
    {draft.body && <p className="draft-body">{draft.body}</p>}
    {!!draft.attendees.length && <div className="assistant-actions">
      {draft.attendees.map(person => <span className="assistant-person" key={person.email} title={person.email}>
        <Avatar p={person} size={22} />{person.name || person.email}{person.tz && <small> ({person.tz})</small>}
      </span>)}
    </div>}
    {(slot?.room_name || draft.online) && <div className="assistant-actions">
      {slot?.room_name && <span className="assistant-room">🏢 {slot.room_name} <small>(свободна)</small></span>}
      {draft.online && <span className="join j-jazz">Видеовстреча Jazz</span>}
    </div>}
    {draft.committed ? <div className="assistant-actions draft-done">
      <strong>✓ Добавлено в календарь{draft.committed_slot && ` · ${dateTime(draft.committed_slot)}`}</strong>
      {draft.event_id && <button className="link" onClick={() => onOpen(draft.event_id!)}>Открыть встречу</button>}
    </div> : <>
      {draft.slots.length > 1 && <div className="assistant-slots" role="radiogroup" aria-label="Время встречи">
        {draft.slots.map((s, index) => <button key={s.start} role="radio" aria-checked={selected === index} disabled={busy}
          className={`slot-chip${selected === index ? ' on' : ''}`} onClick={() => select(index)}>
          {dateTime(s)}{s.room_name && <small> · {s.room_name}</small>}
        </button>)}
      </div>}
      <div className="assistant-actions draft-foot">
        <button className="btn primary" disabled={busy || !slot} onClick={() => onCommit(message.id, selected)}>
          {busy ? <Dots size={5} count={3} /> : draft.attendees.length ? 'Подтвердить и отправить' : 'Добавить в календарь'}
        </button>
        {other >= 0 && <button className="btn" disabled={busy} onClick={() => select(other)}>
          Другой слот: {hhmm(new Date(draft.slots[other].start))}
        </button>}
        <button className="link" disabled={busy} onClick={() => onEdit(selected)}>Изменить…</button>
      </div>
    </>}
  </div>
}

export function AssistantPage(p: Props) {
  const { active } = p
  const [feed, setFeed] = useState<AssistantFeed>()
  const [text, setText] = useState('')
  const [mentions, setMentions] = useState<Mention[]>([])
  const [pending, setPending] = useState('')
  const [error, setError] = useState('')
  const [section, setSection] = useState<'chat' | 'invites' | 'audit' | 'agenda'>('chat')
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const endRef = useRef<HTMLDivElement>(null)
  const request = useRef(false)
  const scrollOnReply = useRef(false)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t) }, [])

  const perform = async (label: string, action: () => Promise<void>) => {
    if (request.current) return
    request.current = true
    setPending(label)
    setError('')
    try {
      await action()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось выполнить запрос')
    } finally {
      request.current = false
      setPending('')
    }
  }

  const refresh = () => perform('refresh', async () => setFeed(await api.assistantFeed()))
  useEffect(() => {
    if (!active) return
    void refresh()
  }, [active]) // eslint-disable-line react-hooks/exhaustive-deps
  // календарь изменился (ответ, новая встреча) — лента следует за ним без кнопки «Обновить»
  const invKey = p.invites.map(i => i.id + i.status).join()
  useEffect(() => { if (active && feed) api.assistantFeed().then(setFeed).catch(() => {}) }, [invKey]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (scrollOnReply.current && section === 'chat') {
      endRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      scrollOnReply.current = false
    }
  }, [feed, section, pending])

  const prompt = (value: string) => {
    setSection('chat')
    setText(value)
    requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.setSelectionRange(value.length, value.length) })
  }

  const send = () => {
    const message = text.trim()
    if (!message || request.current) return
    const people = mentions
    setText('')
    setMentions([])
    scrollOnReply.current = true
    // сообщение видно сразу, пока ассистент думает
    setFeed(current => current && { ...current, messages: [...current.messages,
      { id: -1, role: 'user', kind: 'text', text: message, payload: { mentions: people } }] })
    void perform('chat', async () => {
      try {
        const result = await api.assistantChat(message, people)
        scrollOnReply.current = true
        setFeed(current => current && { ...current, messages: [...current.messages.filter(m => m.id !== -1), result.user, result.reply] })
      } catch (e) {
        setFeed(current => current && { ...current, messages: current.messages.filter(m => m.id !== -1) })
        setText(message)
        setMentions(people)
        throw e
      }
    })
  }

  const commit = (id: number, slot: number) => void perform('commit', async () => {
    const result = await api.assistantCommit(id, slot)
    setFeed(current => current && { ...current, messages: current.messages.map(m => m.id === id ? result.message : m) })
    const d = result.message.kind === 'draft' ? result.message.payload : null
    if (d) p.onReport(d.attendees.length ? `Приглашение «${d.subject}» отправлено` : `Событие «${d.subject}» создано`,
      d.committed_slot ? dateTime(d.committed_slot) : undefined)
    p.onChanged()
  })
  const reply = (id: number, items: { index: number; choice: ReplyChoice }[], comment: string | null) => void perform('reply', async () => {
    const result = await api.assistantRespond(id, items, comment)
    setFeed(current => current && { ...current, messages: current.messages.map(m => m.id === id ? result.message : m) })
    if (result.message.kind === 'respond') {
      const all = result.message.payload.items
      const sent = items.filter(x => all[x.index]?.done).length, failed = items.length - sent
      if (sent) p.onReport(sent > 1 ? `Отправлено ответов: ${sent}` : `Ответ отправлен: «${all[items[0].index].subject}»`,
        failed ? `не удалось: ${failed}` : undefined)
    }
    p.onChanged()
  })
  const editDraft = (m: Extract<AssistantMessage, { kind: 'draft' }>, slot: number) => {
    const d = m.payload, s = d.slots[slot]
    p.onPlan({
      subject: d.subject, duration: d.duration, body: d.body,
      people: d.attendees.map(a => ({ email: a.email, name: a.name || a.email })),
      ...(s ? { manualSlot: { start: new Date(s.start), end: new Date(s.end) } } : { from: new Date(), days: 7 }),
    })
  }

  // приглашения: состояние — свежее из календаря, саммари — из ленты
  const live = new Map(p.invites.map(i => [i.id, i]))
  const inviteOf = (id: number) => {
    const fromFeed = feed?.invites[id]
    const fresh = live.get(id)
    if (fresh?.status === 'done' || (!fresh && !fromFeed)) return null
    return { inv: { ...fromFeed, ...fresh } as Invite, summary: fromFeed?.summary }
  }
  const openInvites = p.invites.filter(i => i.status !== 'done' && i.kind === 'request')
  const answeredIds = new Set(p.invites.filter(i => i.status === 'done').map(i => i.id))
  const inviteCard = (id: number) => {
    const found = inviteOf(id)
    if (!found) return null
    const { inv, summary } = found
    return <InviteCard key={id} inv={inv} events={p.events} me={p.me.email} open onExpand={() => {}}
      extra={summary && <blockquote className="assistant-summary"><Spark /><span><b>Саммари приглашения</b>{summary}</span></blockquote>}
      onPropose={p.onPropose} onHide={p.onHide} onRemoveCancelled={p.onRemoveCancelled} onError={p.onError}
      onOpen={i => i.calendar_id && p.onOpenEvent(i.calendar_id)}
      onRespond={(i, answer, message, slot, sendReply) => p.onRespond(i, answer, message, slot, sendReply).then(() => {
        p.onReport(`${DONE_TEXT[answer]}: «${i.subject}»`,
          sendReply === false ? 'без ответа организатору' : slot ? `предложено ${dateTime(slot)}` : undefined)
      })} />
  }

  // повестка: что идёт сейчас и что следующее
  const agenda = feed?.agenda ?? []
  const current = agenda.find(a => a.kind === 'event' && Date.parse(a.start) <= now && Date.parse(a.end) > now)
  const next = agenda.find(a => a.kind === 'event' && Date.parse(a.start) > now)
  const answered = p.invites.filter(i => i.answered && Date.parse(i.answered.at) > now - 2 * 86400_000)
    .sort((a, b) => Date.parse(b.answered!.at) - Date.parse(a.answered!.at)).slice(0, 6)
  const freeSlot = (s: Slot) => p.onPlan({ manualSlot: { start: new Date(s.start), end: new Date(Math.min(Date.parse(s.end), Date.parse(s.start) + 60 * MIN)) } })

  const context = <>
        <h2>Повестка сегодня</h2>
        {!feed && <Skeleton lines={5} />}
        {feed && !agenda.length && <div className="empty">Сегодня в повестке ничего нет.</div>}
        {agenda.map((item, index) => {
          if (item.kind === 'free') return <button key={`f${item.start}`} className="assistant-card agenda free" onClick={() => freeSlot(item)}
            title="Запланировать в это окно">
            <small>{time(item)}</small><strong>Свободное окно</strong>
          </button>
          const ev = item.event
          const past = Date.parse(item.end) <= now
          const color = ev.color ?? (isBank(ev) ? 'var(--outline)' : undefined)
          const place = ev.location && ev.location !== ev.online?.label ? ev.location.replace(` · ${ev.online?.label}`, '') : ''
          return <div key={`${item.start}-${index}`} role="button" tabIndex={0}
            className={['assistant-card agenda', item === current && 'is-now', item === next && 'next', past && 'past', p.selected === ev.id && 'sel'].filter(Boolean).join(' ')}
            style={color ? { borderLeftColor: color } : undefined}
            onClick={() => ev.id && p.onOpenEvent(ev.id, ev)}
            onKeyDown={e => { if (e.key === 'Enter' && ev.id) p.onOpenEvent(ev.id, ev) }}>
            <div className="agenda-top">
              <small>{time(item)}{item === current ? ' · идёт сейчас'
                : item === next ? ` · через ${Math.max(1, Math.round((Date.parse(item.start) - now) / MIN))} мин` : ''}</small>
              {ev.online && <JoinLink link={ev.online} />}
            </div>
            <strong>{ev.subject || 'Без темы'}</strong>
            {(place || ev.category) && <small className="agenda-meta">
              {ev.category && <i className="cdot" style={{ background: ev.color ?? undefined }} />}
              {[ev.category, place].filter(Boolean).join(' · ')}</small>}
          </div>
        })}
        <h2>Из почты и авто-ответы</h2>
        {!answered.length && <div className="empty">Ответов пока нет.</div>}
        {answered.map(inv => <button key={inv.id} className="assistant-card agenda answered" onClick={() => inv.calendar_id && p.onOpenEvent(inv.calendar_id)}>
          <span className="answered-title"><i className="cdot" style={{ background: inv.category_color ?? 'var(--outline)' }} /><strong>{inv.subject}</strong></span>
          <small>✓ {ANSWER_TEXT[inv.answered!.answer]}{inv.answered!.sent === false ? ' без ответа' : ''}
            {inv.answered!.by === 'auto' ? ` · правило «${inv.category ?? 'категории'}»` : ''} · {hhmm(new Date(inv.answered!.at))}</small>
        </button>)}
  </>

  return <div className="assistant-page">
    <div className="assistant-layout">
      <nav className="assistant-nav" aria-label="Разделы ассистента">
        <div>
          {feed ? <div className="assistant-card assistant-mini-brief">
            <strong>Сегодня · {feed.briefing.date_label}</strong>
            <small>{feed.briefing.meetings} встр.{feed.briefing.conflicts > 0 && <> · <span className="bad">{feed.briefing.conflicts} конфл.</span></>}</small>
            {feed.briefing.free_window && <button className="link" onClick={() => freeSlot(feed.briefing.free_window!)}
              title="Запланировать в это окно">Окно {feed.briefing.free_window.label}</button>}
          </div> : <div className="assistant-card assistant-mini-brief"><Skeleton lines={3} /></div>}
          <small className="nav-title">Потоки и сценарии</small>
          <button className={section === 'chat' ? 'active' : ''} onClick={() => setSection('chat')}>
            <span title="Лента ассистента"><Spark /><em>Лента ассистента</em></span>{openInvites.length > 0 && <b className="count">{openInvites.length}</b>}
          </button>
          <button className={section === 'invites' ? 'active' : ''} onClick={() => setSection('invites')}>
            <span title="Приглашения"><i>✉️</i><em>Приглашения</em></span>{openInvites.length > 0 && <b className="count muted">{openInvites.length}</b>}
          </button>
          <button className={section === 'audit' ? 'active' : ''} onClick={() => setSection('audit')}><span title="Аудит нагрузки недели"><i>📊</i><em>Аудит нагрузки недели</em></span></button>
          <button className={`narrow-only${section === 'agenda' ? ' active' : ''}`} onClick={() => setSection('agenda')}>
            <span title="Повестка сегодня"><i>📅</i><em>Повестка</em></span></button>
          <button onClick={() => prompt(prompts[2][1])}><span title="Защита фокус-времени"><i>🛡️</i><em>Защита фокус-времени</em></span></button>
        </div>
        <div className="assistant-utilities">
          <button className="link" onClick={refresh} disabled={!!pending}>Обновить ленту</button>
          <button className="link muted" disabled={!!pending || !feed?.messages.some(m => m.role === 'user')}
            onClick={() => {
              if (window.confirm('Очистить историю чата и черновики?')) {
                void perform('clear', async () => setFeed(await api.assistantClear()))
              }
            }}>Очистить чат</button>
        </div>
        <MeCard email={p.me.email} name={p.me.name} fake={p.me.fake} health={p.health} />
      </nav>
      <div className={`splitter${p.resizing === 'side' ? ' active' : ''}`} onMouseDown={() => p.onResize('side')}
        onDoubleClick={() => p.onResetSize('side')} title="Потяните, чтобы изменить ширину (двойной клик — сброс)" />
      <main className="assistant-main">
        <div className="assistant-feed">
          <div className="assistant-thread">
            {!feed && <Loading kind="calendar" />}
            {feed && section === 'chat' && <>
              <div className="assistant-message">
                <span className="assistant-avatar"><Spark /></span>
                <div className="assistant-brief">
                  <small>{feed.briefing.date_label}</small>
                  <p>{feed.briefing.text}</p>
                  {feed.briefing.free_window && <div className="assistant-actions">
                    <button className="assistant-chip" onClick={() => freeSlot(feed.briefing.free_window!)}>
                      Запланировать в окно {feed.briefing.free_window.label}</button>
                    <button className="assistant-chip" onClick={() => prompt('Забронируй фокус-время сегодня в ' + hhmm(new Date(feed.briefing.free_window!.start)))}>
                      Забронировать фокус-время</button>
                  </div>}
                </div>
              </div>
              {feed.messages.map(message => {
                if (message.kind === 'invite' && !inviteOf(message.payload.invite_id)) return null
                if (message.role === 'user') {
                  const people = (message.payload as { mentions?: Mention[] }).mentions ?? []
                  return <div className={`assistant-user${message.id === -1 ? ' sending' : ''}`} key={message.id}>
                    {message.text}
                    {people.length > 0 && <small className="user-mentions">{people.map(m => <span key={m.email} title={m.email}>
                      <Avatar p={m} size={16} />{m.name}</span>)}</small>}
                  </div>
                }
                return <div className={`assistant-message${message.kind === 'invite' ? ' invite' : ''}`} key={message.id}>
                  <span className="assistant-avatar">{message.kind === 'invite' ? '✉️' : <Spark />}</span>
                  <div className="assistant-message-content">
                    {message.kind === 'invite' ? inviteCard(message.payload.invite_id) : <>
                      <p className="assistant-text">{message.text}</p>
                      {message.kind === 'draft' && <DraftCard message={message} busy={pending === 'commit'} onCommit={commit}
                        onEdit={slot => editDraft(message, slot)} onOpen={id => p.onOpenEvent(id)} />}
                      {message.kind === 'audit' && <Audit stats={message.payload} onOpenStats={p.onOpenStats} />}
                      {message.kind === 'respond' && <ReplyCard message={message} answered={answeredIds} busy={pending === 'reply'} onCommit={reply}
                        onOpen={id => p.onOpenEvent(id)} />}
                    </>}
                  </div>
                </div>
              })}
              {pending === 'chat' && <div className="assistant-message typing">
                <span className="assistant-avatar"><Spark /></span>
                <div className="assistant-typing"><Loading kind="slots" inline /></div>
              </div>}
            </>}
            {feed && section === 'invites' && <>
              <h2>Приглашения{openInvites.length ? ` · ${openInvites.length}` : ''}</h2>
              {openInvites.length ? openInvites.map(inv => inviteCard(inv.id))
                : <div className="empty">Нет приглашений, ожидающих ответа.<br />Ассистент проверяет почту в фоне.</div>}
            </>}
            {feed && section === 'audit' && <><h2>Аудит нагрузки недели</h2><Audit stats={feed.week_stats} onOpenStats={p.onOpenStats} /></>}
            {section === 'agenda' && <div className="assistant-context inline">{context}</div>}
            {pending === 'refresh' && feed && <Loading kind="calendar" inline className="assistant-status" />}
            {error && <p className="assistant-error" role="alert">{error}</p>}
            <div ref={endRef} />
          </div>
        </div>
        {section === 'chat' && <div className="assistant-compose">
          <div className="assistant-actions">
            {prompts.map(([label, value]) => <button key={label} type="button" className="assistant-chip" onClick={() => prompt(value)}>{label}</button>)}
          </div>
          <Composer value={text} onChange={setText} mentions={mentions} onMentions={setMentions} onSubmit={send}
            inputRef={inputRef} busy={pending === 'chat'} canSend={!!feed && !pending && !!text.trim()}
            placeholder="Напишите ассистенту: «поставь встречу завтра после 14:00 с /Лыковым». / — участник" />
        </div>}
      </main>
      <div className={`splitter${p.resizing === 'insp' ? ' active' : ''}`} onMouseDown={() => p.onResize('insp')}
        onDoubleClick={() => p.onResetSize('insp')} title="Потяните, чтобы изменить ширину (двойной клик — сброс)" />
      <aside className="assistant-context">
        {context}
      </aside>
    </div>
  </div>
}
