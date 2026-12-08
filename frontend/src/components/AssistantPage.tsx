import { useEffect, useRef, useState } from 'react'
import { api, type Answer, type AssistantFeed, type AssistantMessage, type Slot, type WeekStats } from '../api'
import { hhmm, shortDay } from '../time'
import { JoinLink } from './JoinLink'
import { Spark } from './icons'
import './assistant-page.css'

const prompts = [
  ['Найти время для встречи', 'Поставь завтра 30 минут с '],
  ['Свободные окна', 'Свободные окна завтра'],
  ['Фокус-время', 'Забронируй фокус-время завтра на 1 час'],
  ['Аудит недели', 'Аудит нагрузки недели'],
]
const answers = { accept: 'Принято', tentative: 'Под вопросом', decline: 'Отклонено' }
const time = (slot: Slot) => `${hhmm(new Date(slot.start))}–${hhmm(new Date(slot.end))}`
const dateTime = (slot: Slot) => `${shortDay(new Date(slot.start))}, ${time(slot)}`
const eventLink = (id: string) => `/?event=${encodeURIComponent(id)}`

function Audit({ stats }: { stats: WeekStats }) {
  return <div className="assistant-audit">
    <strong>{stats.meetings_count} встреч · {stats.total_hours} ч · {stats.load_pct}% нагрузки</strong>
    <div>{stats.by_day.map(day => <span key={day.day}>{day.day} <b>{day.hours} ч</b></span>)}</div>
  </div>
}

function DraftCard({ message, busy, onCommit }: {
  message: Extract<AssistantMessage, { kind: 'draft' }>
  busy: boolean
  onCommit: (id: number, slot: number) => void
}) {
  const [selected, select] = useState(0)
  const draft = message.payload
  return <div className="assistant-card draft">
    <h3>{draft.subject}</h3>
    <p>{draft.duration} мин · {draft.attendees.length ? 'Встреча' : 'Личный блок'}{draft.online && ' · Jazz'}</p>
    {!!draft.attendees.length && <div className="assistant-actions">
      {draft.attendees.map(person => <span className="assistant-chip" key={person.email} title={person.email}>
        {person.name}{person.tz && ` · ${person.tz}`}
      </span>)}
    </div>}
    {draft.committed ? <div className="assistant-actions">
      <strong>✓ Добавлено в календарь{draft.committed_slot && ` · ${dateTime(draft.committed_slot)}`}</strong>
      {draft.event_id && <a className="link" href={eventLink(draft.event_id)} target="_blank" rel="noopener">Открыть</a>}
    </div> : <>
      <fieldset disabled={busy}>
        <legend>Время встречи</legend>
        {draft.slots.map((slot, index) => <label key={slot.start} className="assistant-slot">
          <input type="radio" name={`draft-${message.id}`} checked={selected === index} onChange={() => select(index)} />
          {dateTime(slot)}{slot.room_name && ` · ${slot.room_name}`}
        </label>)}
      </fieldset>
      <button className="btn primary" disabled={busy || !draft.slots[selected]} onClick={() => onCommit(message.id, selected)}>
        {draft.attendees.length ? 'Отправить приглашение' : 'Добавить в календарь'}
      </button>
    </>}
  </div>
}

export function AssistantPage({ active }: { active: boolean }) {
  const [feed, setFeed] = useState<AssistantFeed>()
  const [text, setText] = useState('')
  const [pending, setPending] = useState('')
  const [error, setError] = useState('')
  const [section, setSection] = useState<'chat' | 'invites' | 'audit'>('chat')
  const [connection, setConnection] = useState<{ name: string; fake: boolean; model: boolean }>()
  const inputRef = useRef<HTMLInputElement>(null)
  const endRef = useRef<HTMLDivElement>(null)
  const request = useRef(false)
  const scrollOnReply = useRef(false)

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

  const refresh = () => perform('Обновляю ленту…', async () => setFeed(await api.assistantFeed()))
  useEffect(() => {
    if (!active) return
    void refresh()
    Promise.all([api.me(), api.llmCheck()]).then(([me, llm]) => {
      setConnection({ name: me.name || me.email, fake: me.fake, model: llm.ready })
    }).catch(() => {})
  }, [active])
  useEffect(() => {
    if (scrollOnReply.current && section === 'chat') {
      endRef.current?.scrollIntoView({ block: 'nearest' })
      scrollOnReply.current = false
    }
  }, [feed, section])

  const prompt = (value: string) => {
    setSection('chat')
    setText(value)
    inputRef.current?.focus()
  }

  const send = () => {
    const message = text.trim()
    if (!message) return
    endRef.current?.scrollIntoView({ block: 'nearest' })
    void perform('Готовлю ответ…', async () => {
      const result = await api.assistantChat(message)
      scrollOnReply.current = true
      setFeed(current => current && { ...current, messages: [...current.messages, result.user, result.reply] })
      setText(current => current.trim() === message ? '' : current)
    })
  }

  const updateCalendar = async () => {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel('meetbot')
      channel.postMessage('changed')
      channel.close()
    }
    setFeed(await api.assistantFeed())
  }

  const commit = (id: number, slot: number) => void perform('Добавляю встречу…', async () => {
    const result = await api.assistantCommit(id, slot)
    setFeed(current => current && { ...current, messages: current.messages.map(m => m.id === id ? result.message : m) })
    await updateCalendar()
  })

  const respond = (id: number, answer: Answer, proposed?: Slot) => void perform('Сохраняю ответ…', async () => {
    await api.respond(id, { answer, proposed_start: proposed?.start, proposed_end: proposed?.end })
    setFeed(current => {
      if (!current) return current
      const invites = { ...current.invites }
      delete invites[id]
      return { ...current, invites, open_count: Object.keys(invites).length }
    })
    await updateCalendar()
  })

  const inviteCard = (id: number) => {
    const inv = feed?.invites[id]
    if (!inv) return null
    const proposed = inv.suggested_slot
    return <article className="assistant-card" key={id}>
      <div className="assistant-actions">
        <span className={`assistant-chip${inv.conflicts?.length ? ' conflict' : ''}`}>
          {inv.conflicts?.length ? 'Пересечение в календаре' : 'Приглашение'}
        </span>
        {inv.category && <span className="assistant-chip">{inv.category}</span>}
        {inv.online && <JoinLink link={inv.online} />}
      </div>
      <h3>{inv.subject || 'Без темы'}</h3>
      <p>{inv.start && inv.end && dateTime({ start: inv.start, end: inv.end })} · {inv.organizer_name || inv.organizer || inv.sender_name}</p>
      {inv.summary && <blockquote><strong>Саммари приглашения</strong><br />{inv.summary}</blockquote>}
      {!!inv.conflicts?.length && <p>Пересекается с {inv.conflicts.map(c => `«${c.subject}»`).join(', ')}</p>}
      <div className="assistant-actions">
        <button className="btn primary" disabled={!!pending} onClick={() => respond(id, 'accept')}>Принять</button>
        {proposed && inv.allow_new_time !== false && <button className="btn" disabled={!!pending}
          onClick={() => respond(id, 'decline', proposed)}>Предложить {dateTime(proposed)}</button>}
        <button className="btn" disabled={!!pending} onClick={() => respond(id, 'tentative')}>Под вопросом</button>
        <button className="btn" disabled={!!pending} onClick={() => respond(id, 'decline')}>Отклонить</button>
        {inv.calendar_id && <a className="link" href={eventLink(inv.calendar_id)} target="_blank" rel="noopener">Подробнее</a>}
      </div>
    </article>
  }

  return <div className="assistant-page">
    <div className="assistant-layout">
      <nav className="assistant-nav" aria-label="Разделы ассистента">
        <div>
          {feed && <div className="assistant-card assistant-mini-brief">
            <strong>Сегодня · {feed.briefing.date_label}</strong>
            <small>Встреч: {feed.briefing.meetings} · конфликтов: {feed.briefing.conflicts}</small>
            {feed.briefing.free_window && <small>Окно {feed.briefing.free_window.label}</small>}
          </div>}
          <button className={section === 'chat' ? 'active' : ''} onClick={() => setSection('chat')}>Лента ассистента</button>
          <button className={section === 'invites' ? 'active' : ''} onClick={() => setSection('invites')}>
            Приглашения {feed?.open_count ? <span className="assistant-chip">{feed.open_count}</span> : null}
          </button>
          <button className={section === 'audit' ? 'active' : ''} onClick={() => setSection('audit')}>Аудит нагрузки недели</button>
          <button onClick={() => prompt(prompts[2][1])}>Фокус-время</button>
        </div>
        <div className="assistant-utilities">
        <button className="btn" onClick={refresh} disabled={!!pending}>Обновить</button>
        <button className="btn" disabled={!!pending || !feed?.messages.some(m => m.role === 'user')}
          onClick={() => {
            if (window.confirm('Очистить историю чата и черновики?')) {
              void perform('Очищаю чат…', async () => setFeed(await api.assistantClear()))
            }
          }}>Очистить чат</button>
        </div>
        {connection && <div className="assistant-profile">
          <strong>{connection.name}</strong>
          <small>{connection.fake ? 'Тестовый календарь' : 'Exchange'} · {connection.model ? 'GigaCode подключён' : 'GigaCode недоступен'}</small>
        </div>}
      </nav>
      <main className="assistant-main">
        <div className="assistant-feed">
          <div className="assistant-thread">
            {feed && section === 'chat' && <>
              <div className="assistant-message">
                <span className="assistant-avatar"><Spark /></span>
                <div className="assistant-brief"><small>{feed.briefing.date_label}</small><p>{feed.briefing.text}</p></div>
              </div>
              {feed.messages.map(message => {
                if (message.kind === 'invite' && !feed.invites[message.payload.invite_id]) return null
                if (message.role === 'user') return <div className="assistant-user" key={message.id}>{message.text}</div>
                return <div className="assistant-message" key={message.id}>
                  <span className="assistant-avatar"><Spark /></span>
                  <div className="assistant-message-content">
                    {message.kind === 'invite' ? inviteCard(message.payload.invite_id) : <>
                      <p className="assistant-text">{message.text}</p>
                      {message.kind === 'draft' && <DraftCard message={message} busy={!!pending} onCommit={commit} />}
                      {message.kind === 'audit' && <Audit stats={message.payload} />}
                    </>}
                  </div>
                </div>
              })}
            </>}
            {feed && section === 'invites' && <>
              <h2>Приглашения</h2>
              {feed.open_count ? Object.values(feed.invites).map(inv => inviteCard(inv.id)) : <p>Нет приглашений, ожидающих ответа.</p>}
            </>}
            {feed && section === 'audit' && <><h2>Аудит нагрузки недели</h2><Audit stats={feed.week_stats} /></>}
            {pending && <p className="assistant-status" role="status">{pending}</p>}
            {error && <p className="assistant-error" role="alert">{error}</p>}
            <div ref={endRef} />
          </div>
        </div>
        {section === 'chat' && <div className="assistant-compose">
          <div className="assistant-actions">
            {prompts.map(([label, value]) => <button key={label} type="button" className="assistant-chip" onClick={() => prompt(value)}>{label}</button>)}
          </div>
          <form onSubmit={e => { e.preventDefault(); send() }}>
            <input ref={inputRef} aria-label="Сообщение ассистенту" placeholder="Напишите ассистенту…" maxLength={2000}
              value={text} onChange={e => setText(e.target.value)} />
            <button type="submit" className="btn primary" disabled={!feed || !!pending || !text.trim()} aria-label="Отправить">↑</button>
          </form>
        </div>}
      </main>
      <aside className="assistant-context">
        {feed && <>
          <h2>Повестка сегодня</h2>
          {!feed.agenda.length && <p>Сегодня в повестке ничего нет.</p>}
          {feed.agenda.map((item, index) => <div className={`assistant-card agenda ${item.kind}`} key={`${item.start}-${index}`}>
            <small>{time(item)}</small>
            {item.kind === 'free' ? <strong>Свободное окно</strong> : <>
              {item.event.id
                ? <a href={eventLink(item.event.id)} target="_blank" rel="noopener">{item.event.subject || 'Без темы'}</a>
                : <strong>{item.event.subject || 'Без темы'}</strong>}
              {item.event.online && <JoinLink link={item.event.online} />}
            </>}
          </div>)}
          <h2>Последние ответы</h2>
          {feed.auto_actions.filter(inv => inv.answered).map(inv => <div className="assistant-card agenda" key={inv.id}>
            <strong>{inv.subject}</strong>
            <small>{inv.answered && answers[inv.answered.answer]}{inv.answered?.by === 'auto' ? ' · автоматически' : ''}</small>
          </div>)}
          {!feed.auto_actions.some(inv => inv.answered) && <p>Ответов пока нет.</p>}
        </>}
      </aside>
    </div>
  </div>
}
