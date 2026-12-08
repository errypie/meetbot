import { useCallback, useEffect, useMemo, useState } from 'react'
import { ApiError, api, isBank, type Answer, type CalEvent, type Health, type Invite, type RoomList, type Me, type Settings } from './api'
import { buildDirectory, daySummary } from './assistant'
import { MonthGrid, monthRange } from './components/MonthGrid'
import { PlanSheet, type Draft, type PlanPreset } from './components/PlanSheet'
import { SettingsSheet } from './components/Sheets'
import { EventPanel } from './components/EventPanel'
import { CategoriesPanel } from './components/CategoriesPanel'
import { Sidebar, type Colleague } from './components/Sidebar'
import { Invites } from './components/Invites'
import { WeekGrid, type Overlay } from './components/WeekGrid'
import { Gear, Spark } from './components/icons'
import { DAY, MIN, addDays, hhmm, longDay, parseHM, periodTitle, range, startOfDay, startOfWeek } from './time'

type View = 'day' | 'week' | 'month'
interface Toast { id: number; text: string; sub?: string; err?: boolean }

const SOLO_EVENT = new URLSearchParams(location.search).get('event')  // встреча в отдельном окне
const SOLO_OWNER = new URLSearchParams(location.search).get('owner')  // …из календаря коллеги
const bus = typeof BroadcastChannel === 'function' ? new BroadcastChannel('meetbot') : null  // окна сообщают друг другу об ответах

const COLORS = ['#ac6300', '#006e28', '#5856d6', '#004493', '#af52de', '#c41e3a']
const load = <T,>(k: string, d: T): T => { try { return JSON.parse(localStorage.getItem(k) ?? '') as T } catch { return d } }

export default function App() {
  const [now, setNow] = useState(() => new Date())
  const [view, setView] = useState<View>(() => load('meetbot.view', 'week'))
  const [anchor, setAnchor] = useState(() => startOfDay(new Date()))
  const [settings, setSettings] = useState<Settings | null>(null)
  const [health, setHealth] = useState<Health | null>(null)
  const [me, setMe] = useState<Me>({ email: '', fake: false })
  const [events, setEvents] = useState<CalEvent[]>([])
  const [loadedRange, setLoadedRange] = useState('')  // какая неделя уже показана — пока другая, крутятся точки
  const [invitesLoaded, setInvitesLoaded] = useState(false)
  const [eventsError, setEventsError] = useState<ApiError | null>(null)
  const [invites, setInvites] = useState<Invite[]>([])
  const [rooms, setRooms] = useState<RoomList[]>([])
  const [colleagues, setColleagues] = useState<Colleague[]>(() => load('meetbot.colleagues', []))
  const [shared, setShared] = useState<Record<string, CalEvent[]>>({})
  const [bankLayer, setBankLayer] = useState(() => load('meetbot.bank', true))
  const [summaryHidden, setSummaryHidden] = useState(false)
  const [plan, setPlan] = useState<PlanPreset | null>(null)
  const [opened, setOpened] = useState<{ id: string; preview?: CalEvent } | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [catsOpen, setCatsOpen] = useState(false)
  const [toasts, setToasts] = useState<Toast[]>([])

  const toast = useCallback((text: string, sub?: string, err = false) => {
    const id = Date.now() + Math.random()
    setToasts(t => [...t, { id, text, sub, err }])
    setTimeout(() => setToasts(t => t.filter(x => x.id !== id)), err ? 7000 : 4500)
  }, [])
  const onError = useCallback((e: unknown) => {
    if (e instanceof ApiError) toast(e.message, e.hint, true)
    else toast(String(e), undefined, true)
  }, [toast])

  // справа одна панель: новая закрывает предыдущую
  const show = useCallback((what: 'plan' | 'event' | 'settings' | 'categories') => {
    if (what !== 'plan') setPlan(null)
    if (what !== 'event') setOpened(null)
    if (what !== 'settings') setSettingsOpen(false)
    if (what !== 'categories') setCatsOpen(false)
  }, [])
  const openPlan = useCallback((p: PlanPreset) => { show('plan'); setPlan(p) }, [show])
  const openEvent = (id: string, preview?: CalEvent) => { show('event'); setOpened({ id, preview }) }

  useEffect(() => localStorage.setItem('meetbot.view', JSON.stringify(view)), [view])
  useEffect(() => localStorage.setItem('meetbot.colleagues',
    JSON.stringify(colleagues.map(c => ({ email: c.email, name: c.name, color: c.color, on: c.on })))), [colleagues])
  useEffect(() => localStorage.setItem('meetbot.bank', JSON.stringify(bankLayer)), [bankLayer])

  // видимые дни
  // рабочее время: из Outlook (через /api/me), иначе из настроек
  const hoursSrc = me.working_hours ?? (settings ? { days: settings.work_days, start: settings.work_start, end: settings.work_end } : null)
  const workKey = (hoursSrc?.days ?? [0, 1, 2, 3, 4]).join()
  const days = useMemo(() => {
    if (view === 'day') return [anchor]
    const wd = workKey.split(',').map(Number)
    const all = Array.from({ length: 7 }, (_, i) => addDays(startOfWeek(anchor), i))
    const work = all.filter((_, i) => wd.includes(i))
    return work.length ? work : all
  }, [view, anchor, workKey])
  const [rangeStart, rangeEnd] = useMemo<[Date, Date]>(() => view === 'month' ? monthRange(anchor)
    : view === 'day' ? [anchor, addDays(anchor, 1)] : [startOfWeek(anchor), addDays(startOfWeek(anchor), 7)], [view, anchor])

  // данные
  const rangeKey = `${rangeStart.getTime()}-${rangeEnd.getTime()}`
  const loadEvents = useCallback(() => api.events(rangeStart, rangeEnd)
    .then(r => { setEvents(r.events); setEventsError(null); setLoadedRange(`${rangeStart.getTime()}-${rangeEnd.getTime()}`) })
    .catch(e => setEventsError(e instanceof ApiError ? e : new ApiError(String(e), 'error'))), [rangeStart, rangeEnd])
  const loadInvites = useCallback(() => api.invites().then(r => setInvites(r.invites)).catch(() => {})
    .finally(() => setInvitesLoaded(true)), [])
  const loadHealth = useCallback(() => api.health().then(setHealth).catch(() => setHealth(null)), [])

  useEffect(() => {
    api.settings().then(setSettings).catch(onError)
    api.me().then(setMe).catch(() => {})
    api.rooms().then(r => setRooms(r.lists)).catch(() => {})
  }, [onError])
  useEffect(() => { loadEvents(); const t = setInterval(loadEvents, 60_000); return () => clearInterval(t) }, [loadEvents])
  useEffect(() => { loadInvites(); const t = setInterval(loadInvites, 20_000); return () => clearInterval(t) }, [loadInvites])
  useEffect(() => { loadHealth(); const t = setInterval(loadHealth, 15_000); return () => clearInterval(t) }, [loadHealth])
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 30_000); return () => clearInterval(t) }, [])

  // календари коллег
  const colKey = colleagues.map(c => c.email + c.on).join()
  useEffect(() => {
    for (const c of colleagues.filter(c => c.on)) {
      api.shared(c.email, rangeStart, rangeEnd).then(r => {
        setShared(s => ({ ...s, [c.email]: r.events }))
        // ФИО из адресной книги вместо логина или адреса, сохранённого раньше
        setColleagues(cs => cs.map(x => x.email === c.email
          ? { ...x, error: r.error, mode: r.mode, denied: r.denied, name: r.name || x.name } : x))
      }).catch(e => setColleagues(cs => cs.map(x => x.email === c.email ? { ...x, error: e.message } : x)))
    }
  }, [rangeStart, rangeEnd, colKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // ⌘K открывает ассистента
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); if (!plan) openPlan({ text: '' }) }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [plan, openPlan])
  useEffect(() => {
    if (!bus) return
    const on = () => { loadInvites(); loadEvents() }
    bus.addEventListener('message', on)
    return () => bus.removeEventListener('message', on)
  }, [loadInvites, loadEvents])

  const directory = useMemo(() => buildDirectory(invites, colleagues, me.email), [invites, colleagues, me.email])
  const visible = bankLayer ? events : events.filter(e => !isBank(e))
  const overlays: Overlay[] = colleagues.filter(c => c.on).map(c => ({ ...c, events: shared[c.email] ?? [] }))
  const owners = Object.fromEntries(colleagues.map(c => [c.email, c]))
  const ws = parseHM(hoursSrc?.start ?? '09:00'), we = parseHM(hoursSrc?.end ?? '18:00')
  const hours = useMemo<[number, number]>(() => {
    let h0 = Math.floor(ws / 60), h1 = Math.ceil(we / 60)
    for (const e of events) {
      if (e.all_day) continue
      const s = new Date(e.start), en = new Date(e.end)
      if (!days.some(d => d.getTime() <= s.getTime() && s.getTime() < d.getTime() + DAY)) continue
      h0 = Math.min(h0, s.getHours())
      const endH = startOfDay(en).getTime() > startOfDay(s).getTime() ? 24 : en.getHours() + (en.getMinutes() ? 1 : 0)
      h1 = Math.max(h1, endH)
    }
    return [h0, h1]
  }, [events, days, ws, we])
  const today = startOfDay(now)
  const sum = daySummary(events, invites, today, ws, we, now)
  const showSuggest = view !== 'month' && days.some(d => d.getTime() === today.getTime())

  const go = (dir: number) => setAnchor(a => view === 'month' ? new Date(a.getFullYear(), a.getMonth() + dir, 1)
    : addDays(a, dir * (view === 'day' ? 1 : 7)))
  const title = view === 'month'
    ? periodTitle(new Date(anchor.getFullYear(), anchor.getMonth(), 1), new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0))
    : periodTitle(days[0], days[days.length - 1])

  const ANSWER_TEXT: Record<Answer, string> = { accept: 'Принято', tentative: 'Отмечено «под вопросом»', decline: 'Отклонено' }
  const respond = (inv: Invite, answer: Answer, message?: string, slot?: { start: string; end: string }, send = true) =>
    api.respond(inv.id, send
      ? { answer, message: message || undefined, proposed_start: slot?.start, proposed_end: slot?.end }
      : { answer, send: false })
      .then(() => {
        toast(`${ANSWER_TEXT[answer]}: «${inv.subject}»`, !send ? 'Без ответа: организатор ничего не получит'
          : slot ? `Организатору предложено ${longDay(new Date(slot.start))}, ${range(new Date(slot.start), new Date(slot.end))}`
          : `Ответ отправлен ${inv.organizer_name || inv.organizer || 'организатору'}`)
        loadInvites(); loadEvents(); bus?.postMessage('changed')
      })
      .catch(onError)
  const send = (d: Draft) => {
    if (plan?.reply) {
      const { invite, answer } = plan.reply
      return respond(invite, answer, d.body, d.slot).then(() => setPlan(null))
    }
    const roomName = rooms.flatMap(l => l.rooms).find(r => r.email === d.room)?.name
    return api.createMeeting({
      subject: d.subject, start: d.slot.start, end: d.slot.end, attendees: d.people.map(p => p.email),
      room: d.room || undefined, location: roomName || undefined, online: d.online,
      body: d.body || undefined,
    }).then(ev => {
      toast(`Приглашение «${ev.subject}» отправлено`,
        `${longDay(new Date(ev.start))}, ${range(new Date(ev.start), new Date(ev.end))} · ${d.people.length} участн.${d.online && !settings?.jazz_link ? ' · свою ссылку Jazz укажите в настройках' : ''}`)
      setPlan(null)
      if (startOfDay(new Date(ev.start)) < rangeStart || new Date(ev.start) >= rangeEnd) setAnchor(startOfDay(new Date(ev.start)))
      loadEvents()
    }).catch(onError)
  }
  const inviteFor = (calendarId: string) =>
    invites.find(i => i.kind === 'request' && i.calendar_id && i.calendar_id === calendarId)
  const hide = (inv: Invite) => api.setInviteStatus(inv.id, 'done').then(loadInvites).catch(onError)
  const propose = (inv: Invite, answer: 'tentative' | 'decline') => {
    const s = inv.start ? Date.parse(inv.start) : now.getTime()
    const dur = inv.start && inv.end ? Math.round((Date.parse(inv.end) - s) / MIN) : 30
    openPlan({
      people: [...inv.required, ...inv.optional].filter(p => p.email !== me.email && !p.email.startsWith('room-'))
        .map(p => ({ email: p.email, name: p.name || p.email })),
      duration: dur, subject: inv.subject, from: new Date(Math.max(now.getTime(), startOfDay(new Date(s)).getTime())), days: 7,
      reply: { invite: inv, answer },
    })
  }
  const refresh = () => api.poll().then(r => {
    loadInvites(); loadEvents()
    toast(r.error ? `Почта недоступна: ${r.error}` : r.added ? `Новых приглашений: ${r.added}` : 'Новых приглашений нет', undefined, !!r.error)
  }).catch(onError)

  const ex = health?.exchange
  const exDot = !health ? 'err' : ex?.state === 'ok' ? 'ok' : ex?.state === 'connecting' ? 'warn' : 'err'
  const llmDot = !health ? '' : health.llm.ready ? 'ok' : health.llm.reachable ? 'warn' : 'err'

  if (SOLO_EVENT) {
    return (
      <div className="app solo">
        <EventPanel eventId={SOLO_EVENT} solo onClose={() => window.close()} onError={onError} invite={inviteFor(SOLO_EVENT)}
          owner={SOLO_OWNER ? owners[SOLO_OWNER] ?? { email: SOLO_OWNER, name: SOLO_OWNER } : undefined}
          onRespond={(inv, answer, message, slot, sendReply) => respond(inv, answer, message, slot, sendReply).then(() => window.close())}
          onPlan={(people, duration, subject) => openPlan({ people: people.filter(p => p.email !== me.email), duration, subject })}
          onPropose={propose} />
        {plan && (
          <PlanSheet preset={plan} directory={directory} myEvents={events} myHours={me.working_hours ?? null} settings={settings} rooms={rooms} now={now}
            onClose={() => setPlan(null)} onError={onError} onSend={send} />
        )}
        <div className="toasts">
          {toasts.map(t => <div key={t.id} className={`toast${t.err ? ' err' : ''}`}>{t.text}{t.sub && <small>{t.sub}</small>}</div>)}
        </div>
      </div>
    )
  }

  return (
    <div className="app">
      <header className="top">
        <div className="nav">
          <button className="btn" onClick={() => setAnchor(startOfDay(new Date()))}>Сегодня</button>
          <div>
            <button className="arrow" onClick={() => go(-1)} aria-label="Назад">‹</button>
            <button className="arrow" onClick={() => go(1)} aria-label="Вперёд">›</button>
          </div>
          <h1 className="period">{title}</h1>
        </div>
        <div className="seg" role="tablist">
          {(['day', 'week', 'month'] as View[]).map(v => (
            <button key={v} className={view === v ? 'on' : ''} onClick={() => setView(v)}>{{ day: 'День', week: 'Неделя', month: 'Месяц' }[v]}</button>
          ))}
        </div>
        <button className="ask" onClick={() => openPlan({ text: '' })}>
          <Spark />
          <span className="ph">Спросите ассистента — «найди час с Петровой»</span>
          <span className="kbd">⌘K</span>
        </button>
        <div className="right">
          <button className="btn primary" style={{ height: 32 }} onClick={() => openPlan({ text: '' })}>+ Запланировать встречу</button>
          <div className="status">
            <span title={ex?.error ? `${ex.error}${ex.hint ? `\n${ex.hint}` : ''}` : ex?.fake ? 'Тестовый календарь' : `Exchange: ${ex?.state ?? 'нет связи с meetbot'}`}>
              <i className={`dot ${exDot}`} />Exchange{ex?.fake ? ' · тест' : ''}
            </span>
            <span title={health?.llm.error ? `${health.llm.error}${health.llm.hint ? `\n${health.llm.hint}` : ''}` : `Модель: ${health?.llm.backend ?? ''}`}>
              <i className={`dot ${llmDot}`} />GigaCode
            </span>
          </div>
          <button className="btn" style={{ height: 32 }} title="Категории встреч и авто-ответы" onClick={() => { show('categories'); setCatsOpen(true) }}>Категории</button>
          <button className="gear" title="Настройки" onClick={() => { show('settings'); setSettingsOpen(true) }}><Gear /></button>
        </div>
      </header>

      {eventsError ? (
        <div className="summary error">
          <span className="text"><b>{eventsError.message}</b>{eventsError.hint ? ` — ${eventsError.hint}` : ''}</span>
          <button className="link" onClick={() => { show('settings'); setSettingsOpen(true) }}>Настройки</button>
          <button className="link" onClick={loadEvents}>Повторить</button>
        </div>
      ) : !summaryHidden && (
        <div className="summary">
          <Spark />
          <div className="text">
            Сегодня <b>{sum.meetings} {plural(sum.meetings, 'встреча', 'встречи', 'встреч')}</b>
            {sum.conflicts > 0 && <><span className="sep">·</span><span className="warn"><b>{sum.conflicts} {plural(sum.conflicts, 'конфликт', 'конфликта', 'конфликтов')}</b></span></>}
            {sum.bankHits > 0 && <><span className="sep">·</span>{sum.bankHits} {plural(sum.bankHits, 'приглашение пересекается', 'приглашения пересекаются', 'приглашений пересекаются')} с общебанковскими мероприятиями</>}
            <span className="sep">·</span>
            {sum.free ? <>свободно: <b>{hhmm(new Date(sum.free[0]))}–{hhmm(new Date(sum.free[1]))}</b></> : 'свободных окон сегодня нет'}
          </div>
          {sum.invites > 0 && (
            <button className="link" onClick={() => document.querySelector('aside.insp')?.scrollTo({ top: 0, behavior: 'smooth' })}>
              Разобрать приглашения ({sum.invites})
            </button>
          )}
          <button className="link muted" onClick={() => setSummaryHidden(true)}>Скрыть</button>
        </div>
      )}

      <div className="work">
        <Sidebar anchor={anchor} visible={view === 'month' ? [] : days} now={now} me={me.email} myName={me.name} fake={me.fake}
          colleagues={colleagues} bankLayer={bankLayer} onBankLayer={setBankLayer}
          onPick={d => { setAnchor(startOfDay(d)); if (view === 'month') setView('week') }}
          onToggleColleague={email => setColleagues(cs => cs.map(c => c.email === email ? { ...c, on: !c.on } : c))}
          onRemoveColleague={email => setColleagues(cs => cs.filter(c => c.email !== email))}
          directory={directory}
          onAddColleague={({ email, name }) => {
            if (colleagues.some(c => c.email.toLowerCase() === email.toLowerCase())) return
            setColleagues(cs => [...cs, { email, name: name || email, color: COLORS[cs.length % COLORS.length], on: true }])
          }} />
        {view === 'month'
          ? <MonthGrid anchor={anchor} events={visible} now={now} onDay={d => { setAnchor(d); setView('day') }} />
          : <WeekGrid days={days} events={visible} overlays={overlays} hours={hours} now={now}
              suggest={showSuggest && sum.free ? [sum.free[0], Math.min(sum.free[1], sum.free[0] + 60 * MIN)] : null}
              onEvent={e => e.id && openEvent(e.id, e)} selected={opened?.id ?? null}
              loading={loadedRange !== rangeKey && !eventsError}
              onSuggest={s => openPlan({ text: '', from: new Date(s), days: 1, duration: 60 })} />}
        <Invites invites={invites} loaded={invitesLoaded} events={events} me={me.email} onPropose={propose} onRespond={respond} onHide={hide}
          onRefresh={refresh} onError={onError} onOpen={inv => inv.calendar_id && openEvent(inv.calendar_id)} />
      </div>

      {plan && (
        <PlanSheet preset={plan} directory={directory} myEvents={events} myHours={me.working_hours ?? null} settings={settings} rooms={rooms} now={now}
          onClose={() => setPlan(null)} onError={onError}
          onSend={send} />
      )}
      {opened && <EventPanel key={opened.id} eventId={opened.id} preview={opened.preview} onClose={() => setOpened(null)} onError={onError}
        invite={inviteFor(opened.id)} owner={owners[opened.preview?.owner ?? '']}
        onRespond={(inv, answer, message, slot, sendReply) => respond(inv, answer, message, slot, sendReply).then(() => setOpened(null))}
        onPropose={propose}
        onPlan={(people, duration, subject) => openPlan({ people: people.filter(p => p.email !== me.email), duration, subject })} />}
      {settingsOpen && <SettingsSheet health={health} onClose={() => setSettingsOpen(false)} onError={onError} toast={t => toast(t)}
        onCategories={() => { show('categories'); setCatsOpen(true) }}
        onSaved={s => { setSettings(s); loadEvents(); loadHealth(); api.me().then(setMe).catch(() => {}) }} />}
      {catsOpen && <CategoriesPanel autoReply={settings?.auto_reply ?? true} onClose={() => setCatsOpen(false)} onError={onError}
        toast={(t, sub) => toast(t, sub)} onSaved={() => { loadEvents(); loadInvites() }} />}

      <div className="toasts">
        {toasts.map(t => <div key={t.id} className={`toast${t.err ? ' err' : ''}`}>{t.text}{t.sub && <small>{t.sub}</small>}</div>)}
      </div>
    </div>
  )
}

function plural(n: number, one: string, few: string, many: string) {
  const m10 = n % 10, m100 = n % 100
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many
}
