import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, api, isBank, type Answer, type CalEvent, type EventDetail, type Health, type Invite, type RoomList, type Me, type Settings } from './api'
import { buildDirectory, daySummary } from './assistant'
import { AssistantPage } from './components/AssistantPage'
import { Panel } from './components/Panel'
import { MonthGrid, monthRange } from './components/MonthGrid'
import { PlanSheet, type Draft, type PlanPreset } from './components/PlanSheet'
import { SettingsSheet } from './components/Sheets'
import { EventPanel } from './components/EventPanel'
import { CategoriesPage } from './components/CategoriesPage'
import { StatsPage } from './components/StatsPage'
import { DebugPage } from './components/DebugPage'
import { Sidebar, type Colleague } from './components/Sidebar'
import { Invites } from './components/Invites'
import { WeekGrid, type Overlay } from './components/WeekGrid'
import { JoinLink } from './components/JoinLink'
import { BellIco, Gear, SearchIco, Spark } from './components/icons'
import logo from './assets/logo.png'
import { MIN, addDays, hhmm, longDay, parseHM, periodTitle, range, shortDay, startOfDay, startOfWeek } from './time'

type View = 'day' | 'workweek' | 'week' | 'month'
const views: [View, string][] = [['day', 'День'], ['workweek', '5 дней'], ['week', '7 дней'], ['month', 'Месяц']]
type Section = 'calendar' | 'assistant' | 'categories' | 'stats' | 'debug'
const sectionOf = (): Section => {
  const q = new URLSearchParams(location.search)
  return q.has('assistant') ? 'assistant' : q.has('categories') ? 'categories' : q.has('stats') ? 'stats' : q.has('debug') ? 'debug' : 'calendar'
}
const URLS: Record<Section, string> = { calendar: '/', assistant: '/?assistant', categories: '/?categories', stats: '/?stats', debug: '/?debug' }
const errorText = (e: unknown) => e instanceof ApiError && e.hint ? e.message + ' · ' + e.hint : e instanceof Error ? e.message : String(e)

const SOLO_EVENT = new URLSearchParams(location.search).get('event')  // встреча в отдельном окне
const SOLO_OWNER = new URLSearchParams(location.search).get('owner')  // …из календаря коллеги
const bus = typeof BroadcastChannel === 'function' ? new BroadcastChannel('meetbot') : null  // окна сообщают друг другу об ответах

const COLORS = ['#ac6300', '#006e28', '#5856d6', '#004493', '#af52de', '#c41e3a']
const load = <T,>(k: string, d: T): T => { try { return JSON.parse(localStorage.getItem(k) ?? '') as T } catch { return d } }

export default function App() {
  const [now, setNow] = useState(() => new Date())
  const [view, setView] = useState<View>(() => load('meetbot.view', 'workweek'))
  const [anchor, setAnchor] = useState(() => startOfDay(new Date()))
  const [settings, setSettings] = useState<Settings | null>(null)
  const [health, setHealth] = useState<Health | null>(null)
  const [me, setMe] = useState<Me>({ email: '', fake: false })
  const [events, setEvents] = useState<CalEvent[]>([])
  const [loadedRange, setLoadedRange] = useState('')
  const [invitesLoaded, setInvitesLoaded] = useState(false)
  const [eventsError, setEventsError] = useState<ApiError | null>(null)
  const [invites, setInvites] = useState<Invite[]>([])
  const [rooms, setRooms] = useState<RoomList[]>([])
  const [colleagues, setColleagues] = useState<Colleague[]>(() => load('meetbot.colleagues', []))
  const [shared, setShared] = useState<Record<string, CalEvent[]>>({})
  const [bankLayer, setBankLayer] = useState(() => load('meetbot.bank', true))
  const [section, setSection] = useState<Section>(sectionOf)
  const assistant = section === 'assistant'
  // разделы остаются в памяти после первого открытия: черновики категорий не теряются при переходах
  const [visited, setVisited] = useState(() => ({ assistant: sectionOf() === 'assistant', categories: sectionOf() === 'categories', stats: sectionOf() === 'stats', debug: sectionOf() === 'debug' }))
  const [catsDirty, setCatsDirty] = useState(false)
  const [width, setWidth] = useState(window.innerWidth)
  const [left, setLeft] = useState<boolean | null>(null)
  const [right, setRight] = useState<boolean | null>(null)
  const [sync, setSync] = useState('')
  const dirty = useRef(false)
  const navigate = useCallback((next: Section) => {
    if (next !== sectionOf()) history.pushState(null, '', URLS[next])
    if (next !== 'calendar') setVisited(v => v[next] ? v : { ...v, [next]: true })
    setSection(next)
  }, [])
  useEffect(() => {
    const back = () => navigate(sectionOf())
    const resize = () => {
      setWidth(window.innerWidth)
    }
    addEventListener('popstate', back)
    addEventListener('resize', resize)
    return () => {
      removeEventListener('popstate', back)
      removeEventListener('resize', resize)
    }
  }, [navigate])
  const [plan, setPlan] = useState<PlanPreset | null>(null)
  const [opened, setOpened] = useState<{ id: string; preview?: CalEvent } | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const layout = width < 760 ? 'mobile' : width < 1000 ? 'small' : width < 1320 ? 'medium' : 'large'
  useEffect(() => { setLeft(null); setRight(null) }, [layout])
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null)
  const [density, setDensity] = useState<'normal' | 'compact'>(() => load('meetbot.density', 'normal'))
  const [sideW, setSideW] = useState<number>(() => load('meetbot.sideW', 236))
  const [inspW, setInspW] = useState<number>(() => load('meetbot.inspW', 348))
  const [resizing, setResizing] = useState<null | 'side' | 'insp'>(null)

  useEffect(() => { localStorage.setItem('meetbot.sideW', JSON.stringify(sideW)) }, [sideW])
  useEffect(() => { localStorage.setItem('meetbot.inspW', JSON.stringify(inspW)) }, [inspW])
  useEffect(() => {
    if (!resizing) return
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    const onMove = (e: MouseEvent) => {
      if (resizing === 'side') setSideW(Math.max(170, Math.min(460, e.clientX)))
      else setInspW(Math.max(270, Math.min(600, window.innerWidth - e.clientX)))
    }
    const onUp = () => setResizing(null)
    addEventListener('mousemove', onMove)
    addEventListener('mouseup', onUp)
    return () => {
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      removeEventListener('mousemove', onMove)
      removeEventListener('mouseup', onUp)
    }
  }, [resizing])

  useEffect(() => {
    delete document.documentElement.dataset.theme
    localStorage.removeItem('meetbot.theme')
  }, [])
  useEffect(() => {
    document.documentElement.dataset.density = density
    localStorage.setItem('meetbot.density', JSON.stringify(density))
  }, [density])

  // поиск по календарю
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQ, setSearchQ] = useState('')
  const [searchRes, setSearchRes] = useState<CalEvent[]>([])
  const [searchError, setSearchError] = useState('')
  const [searchBusy, setSearchBusy] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)

  // напоминания о скорых встречах
  const [reminderEv, setReminderEv] = useState<CalEvent | null>(null)
  const notified = useRef<Set<string>>(new Set())

  const report = useCallback((text: string, sub?: string) => {
    setNotice({ text: [text, sub].filter(Boolean).join(' · '), error: false })
  }, [])
  useEffect(() => {
    if (!notice || notice.error) return
    const timer = setTimeout(() => setNotice(null), 3500)
    return () => clearTimeout(timer)
  }, [notice])
  const onError = useCallback((e: unknown) => setNotice({ text: errorText(e), error: true }), [])
  const show = useCallback((what: 'plan' | 'event' | 'settings' | 'search' | 'none') => {
    if (dirty.current && !window.confirm('Закрыть панель и потерять несохранённые изменения?')) return false
    dirty.current = false
    setNotice(null)
    setPlan(null)
    if (!SOLO_EVENT) setOpened(null)
    setSettingsOpen(what === 'settings')
    setSearchOpen(what === 'search')
    return true
  }, [])
  const openPlan = useCallback((p: PlanPreset) => { if (show('plan')) setPlan(p) }, [show])
  const openEvent = useCallback((id: string, preview?: CalEvent) => { if (show('event')) setOpened({ id, preview }) }, [show])
  const closePanel = () => { show('none') }
  const feedback = notice && <div className={'feedback' + (notice.error ? ' failed' : '')} role={notice.error ? 'alert' : 'status'}>
    <span>{notice.text}</span><button aria-label="Скрыть сообщение" onClick={() => setNotice(null)}>×</button>
  </div>

  useEffect(() => localStorage.setItem('meetbot.view', JSON.stringify(view)), [view])
  useEffect(() => localStorage.setItem('meetbot.colleagues',
    JSON.stringify(colleagues.map(c => ({ email: c.email, name: c.name, color: c.color, on: c.on })))), [colleagues])
  useEffect(() => localStorage.setItem('meetbot.bank', JSON.stringify(bankLayer)), [bankLayer])

  // видимые дни
  const hoursSrc = me.working_hours ?? (settings ? { days: settings.work_days, start: settings.work_start, end: settings.work_end } : null)
  const workKey = (hoursSrc?.days ?? [0, 1, 2, 3, 4]).join()
  const days = useMemo(() => {
    if (view === 'day') return [anchor]
    const all = Array.from({ length: 7 }, (_, i) => addDays(startOfWeek(anchor), i))
    if (view === 'week') return all
    const wd = workKey.split(',').map(Number)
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

  // При просмотре другой недели сводка и напоминания всё равно относятся к сегодняшнему дню.
  const todayKey = startOfDay(now).getTime()
  const coversToday = rangeStart.getTime() <= todayKey && rangeEnd.getTime() > todayKey
  const [separateToday, setSeparateToday] = useState<CalEvent[] | null>(null)
  useEffect(() => {
    if (coversToday) return
    let active = true
    const day = new Date(todayKey)
    const update = () => api.events(day, addDays(day, 1))
      .then(r => { if (active) setSeparateToday(r.events) }).catch(() => { if (active) setSeparateToday(null) })
    update()
    const timer = setInterval(update, 60_000)
    return () => { active = false; clearInterval(timer) }
  }, [coversToday, todayKey])
  const todayEvents = coversToday ? events : separateToday ?? []
  useEffect(() => {
    const upcoming = todayEvents.filter(e => !e.cancelled && !e.all_day && e.id && e.reminder != null &&
      Date.parse(e.start) > now.getTime() && Date.parse(e.start) - now.getTime() <= Math.max(e.reminder, 1) * MIN)
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
    const next = upcoming[0]
    if (!next) { setReminderEv(null); return }
    const key = next.id + ':' + next.start
    if (notified.current.has(key)) return
    notified.current.add(key)
    setReminderEv(next)
    if (document.hidden && typeof Notification === 'function' && Notification.permission === 'granted') {
      new Notification(next.subject || 'Скоро встреча', { body: 'Начало в ' + hhmm(new Date(next.start)), tag: key })
    }
  }, [now, todayEvents])

  // поиск по календарю
  useEffect(() => {
    setSearchError('')
    const q = searchQ.trim()
    if (q.length < 2) { setSearchRes([]); setSearchBusy(false); return }
    let stop = false
    setSearchBusy(true)
    const t = setTimeout(() => {
      api.searchEvents(q).then(r => { if (!stop) setSearchRes(r.events) })
        .catch(e => { if (!stop) { setSearchRes([]); setSearchError(errorText(e)) } })
        .finally(() => { if (!stop) setSearchBusy(false) })
    }, 250)
    return () => { stop = true; clearTimeout(t) }
  }, [searchQ])

  // календари коллег
  const colKey = colleagues.map(c => c.email + c.on).join()
  useEffect(() => {
    for (const c of colleagues.filter(c => c.on)) {
      api.shared(c.email, rangeStart, rangeEnd).then(r => {
        setShared(s => ({ ...s, [c.email]: r.events }))
        setColleagues(cs => cs.map(x => x.email === c.email
          ? { ...x, error: r.error, mode: r.mode, denied: r.denied, name: r.name || x.name } : x))
      }).catch(e => setColleagues(cs => cs.map(x => x.email === c.email ? { ...x, error: e.message } : x)))
    }
  }, [rangeStart, rangeEnd, colKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // ⌘K — планирование, ⌘F — поиск по календарю
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (SOLO_EVENT || !(e.metaKey || e.ctrlKey)) return
      if (e.key.toLowerCase() === 'k') {
        e.preventDefault()
        if (plan) navigate('calendar')
        else openPlan({ text: '' })
      }
      if (e.key.toLowerCase() === 'f') {
        e.preventDefault()
        if (!searchOpen || assistant) show('search')
        searchRef.current?.focus()
      }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [plan, openPlan, searchOpen, assistant, navigate, show])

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
  const hours: [number, number] = [0, 24]
  const today = startOfDay(now)
  const sum = daySummary(todayEvents, invites, today, ws, we, now)
  const showSuggest = view !== 'month' && days.some(d => d.getTime() === today.getTime())

  const go = (dir: number) => setAnchor(a => view === 'month' ? new Date(a.getFullYear(), a.getMonth() + dir, 1)
    : addDays(a, dir * (view === 'day' ? 1 : 7)))
  const title = view === 'month'
    ? periodTitle(new Date(anchor.getFullYear(), anchor.getMonth(), 1), new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0))
    : periodTitle(days[0], days[days.length - 1])

  const changed = () => {
    loadInvites()
    loadEvents()
    bus?.postMessage('changed')
  }
  const respond = (inv: Invite, answer: Answer, message?: string, slot?: { start: string; end: string }, send = true) =>
    api.respond(inv.id, send
      ? { answer, message: message || undefined, proposed_start: slot?.start, proposed_end: slot?.end }
      : { answer, send: false }).then(changed)

  const respondEvent = (eventId: string, _subject: string, answer: Answer, message?: string, send = true, scope: 'occurrence' | 'series' = 'occurrence') =>
    api.respondEvent({ id: eventId, answer, message: send ? message : undefined, send, scope }).then(changed)

  const send = (d: Draft) => {
    if (plan?.reply) {
      const { invite, answer } = plan.reply
      return respond(invite, answer, d.body, d.slot).then(() => { dirty.current = false; setPlan(null) }).catch(onError)
    }
    const roomName = rooms.flatMap(l => l.rooms).find(r => r.email === d.room)?.name
    const loc = [d.location, roomName].filter(Boolean).join(' · ') || undefined
    if (plan?.reschedule) {
      return api.updateEvent({
        id: plan.reschedule.id, scope: d.scope, subject: d.subject,
        start: d.slot.start, end: d.slot.end, all_day: d.all_day,
        attendees: d.people.map(p => p.email), optional: d.optional.map(p => p.email),
        room: d.room || undefined, location: loc, online: d.online, body: d.body || undefined,
      }).then(ev => {
        report(`Перенесено: «${ev.subject}»`, `${longDay(new Date(ev.start))}, ${range(new Date(ev.start), new Date(ev.end))}`)
        dirty.current = false; setPlan(null); loadEvents(); bus?.postMessage('changed')
      }).catch(onError)
    }
    return api.createMeeting({
      subject: d.subject, start: d.slot.start, end: d.slot.end,
      attendees: d.people.map(p => p.email), optional: d.optional.map(p => p.email),
      room: d.room || undefined, location: loc, online: d.online, body: d.body || undefined,
      all_day: d.all_day, free_busy: d.free_busy, private: d.private,
      reminder: d.reminder, categories: d.categories, recurrence: d.recurrence,
    }).then(ev => {
      const isPersonal = !d.people.length && !d.optional.length && !d.room
      report(isPersonal ? `Событие «${ev.subject}» создано` : `Приглашение «${ev.subject}» отправлено`,
        `${longDay(new Date(ev.start))}${d.all_day ? ', весь день' : `, ${range(new Date(ev.start), new Date(ev.end))}`}${isPersonal ? '' : ` · ${d.people.length + d.optional.length} участн.`}`)
      dirty.current = false
      setPlan(null)
      if (startOfDay(new Date(ev.start)) < rangeStart || new Date(ev.start) >= rangeEnd) setAnchor(startOfDay(new Date(ev.start)))
      loadEvents(); bus?.postMessage('changed')
    }).catch(onError)
  }

  const moveEvent = useCallback((e: CalEvent, start: Date, end: Date) => {
    if (!e.id) return
    api.updateEvent({ id: e.id, start: start.toISOString(), end: end.toISOString() })
      .then(() => {
        loadEvents(); bus?.postMessage('changed')
      })
      .catch(onError)
  }, [loadEvents, onError])

  const inviteFor = (calendarId: string) =>
    invites.find(i => i.kind === 'request' && i.calendar_id && i.calendar_id === calendarId)
  const hide = (inv: Invite) => api.setInviteStatus(inv.id, 'done').then(loadInvites).catch(onError)
  const removeCancelled = (inv: Invite) => api.removeCancelledInvite(inv.id)
    .then(() => { report(`Удалено из календаря: «${inv.subject}»`); loadInvites(); loadEvents() })
    .catch(onError)
  const propose = (inv: Invite, answer: 'tentative' | 'decline') => {
    const s = inv.start ? Date.parse(inv.start) : now.getTime()
    const dur = inv.start && inv.end ? Math.round((Date.parse(inv.end) - s) / MIN) : 30
    openPlan({
      people: [...(inv.required ?? []), ...(inv.optional ?? [])].filter(p => p.email !== me.email && !p.email.startsWith('room-'))
        .map(p => ({ email: p.email, name: p.name || p.email })),
      duration: dur, subject: inv.subject, from: new Date(Math.max(now.getTime(), startOfDay(new Date(s)).getTime())), days: 7,
      reply: { invite: inv, answer },
    })
  }
  const reschedule = (ev: EventDetail) => {
    const dur = Math.max(15, Math.round((Date.parse(ev.end) - Date.parse(ev.start)) / MIN))
    openPlan({
      people: (ev.required ?? []).filter(p => p.email !== me.email).map(p => ({ email: p.email, name: p.name || p.email })),
      optional: (ev.optional ?? []).filter(p => p.email !== me.email).map(p => ({ email: p.email, name: p.name || p.email })),
      duration: dur, subject: ev.subject, from: new Date(Math.max(now.getTime(), startOfDay(new Date(ev.start)).getTime())), days: 7,
      reschedule: { id: ev.id!, recurring: ev.recurring, location: ev.location, body: ev.body },
    })
  }
  const refresh = () => api.poll().then(r => {
    loadInvites(); loadEvents()
    if (r.error) onError(r.error)
    else setSync('Проверено в ' + hhmm(new Date()))
  }).catch(onError)

  const editing = !!(plan || opened || settingsOpen || searchOpen)
  const mobile = width < 760
  const inboxVisible = !editing && (right ?? width >= 1000)
  const sideVisible = !editing && (left ?? width >= 1320)
  const count = invites.filter(i => i.status !== 'done').length
  const toggleInbox = () => {
    if (editing && !show('none')) return
    setRight(!inboxVisible)
    if (width < 1320) setLeft(false)
  }
  const toggleSide = () => {
    if (editing && !show('none')) return
    setLeft(!sideVisible)
    if (width < 1320) setRight(false)
  }
  const reminder = reminderEv && <div className="next-meeting">
    <button className="next-title" onClick={() => reminderEv.id && openEvent(reminderEv.id, reminderEv)}>
      <BellIco /> {hhmm(new Date(reminderEv.start))} · {reminderEv.subject}
    </button>
    {reminderEv.online && <JoinLink link={reminderEv.online} text={'Подключиться к ' + reminderEv.online.label} />}
    <button aria-label="Скрыть напоминание" onClick={() => setReminderEv(null)}>×</button>
  </div>
  const ex = health?.exchange
  const status = ex?.fake ? 'Тестовый календарь' : ex?.error || ex?.state || 'Проверка подключения'

  // панели справа открываются там, где вы сейчас: в календаре или в ассистенте
  const panels = <>
        {searchOpen && <Panel title="Поиск встреч" onClose={closePanel} storeKey="meetbot.searchMax">
          <input className="search-field" ref={searchRef} autoFocus value={searchQ} onChange={e => setSearchQ(e.target.value)}
            aria-label="Поиск по календарю" placeholder="Тема, место или организатор" />
          {searchBusy && <p>Ищу встречи…</p>}
          {searchError && <p className="reply-error" role="alert">{searchError}</p>}
          {!searchError && !searchBusy && searchQ.trim().length >= 2 && !searchRes.length && <p>Встреч не найдено</p>}
          {!searchBusy && searchRes.map(e => <button key={(e.id ?? '') + e.start} className="sr-row" onClick={() => {
            setAnchor(startOfDay(new Date(e.start)))
            if (e.id) openEvent(e.id, e)
          }}>
            <b>{e.subject || 'Без темы'}</b>
            <small>{shortDay(new Date(e.start))}, {e.all_day ? 'весь день' : range(new Date(e.start), new Date(e.end))}{e.location && ' · ' + e.location}</small>
          </button>)}
        </Panel>}
        {plan && (
          <PlanSheet preset={plan} directory={directory} myEvents={events} myHours={me.working_hours ?? null} settings={settings} rooms={rooms} now={now}
            onClose={closePanel} onError={onError} onSend={send} />
        )}
        {opened && <EventPanel key={opened.id} eventId={opened.id} preview={opened.preview} onClose={closePanel} onError={onError}
          invite={inviteFor(opened.id)} owner={owners[opened.preview?.owner ?? '']}
          onRespond={(inv, answer, message, slot, sendReply) => respond(inv, answer, message, slot, sendReply).then(() => { dirty.current = false; setOpened(null) })}
          onRespondEvent={(id, subj, a, m, s, sc) => respondEvent(id, subj, a, m, s, sc).then(() => { dirty.current = false; setOpened(null) })}
          onPropose={propose}
          onReschedule={reschedule}
          onChanged={m => { dirty.current = false; if (m) report(m); loadEvents(); loadInvites() }} />}
        {settingsOpen && <SettingsSheet health={health} density={density} onDensity={setDensity}
          onClose={closePanel} onError={onError}
          onCategories={() => { if (show('none')) navigate('categories') }}
          onSaved={s => { dirty.current = false; setSettings(s); loadEvents(); loadHealth(); api.me().then(setMe).catch(() => {}) }} />}
  </>

  if (SOLO_EVENT) {
    return (
      <div className="app solo">
        <EventPanel eventId={SOLO_EVENT} solo onClose={() => window.close()} onError={onError} invite={inviteFor(SOLO_EVENT)}
          owner={SOLO_OWNER ? owners[SOLO_OWNER] ?? { email: SOLO_OWNER, name: SOLO_OWNER } : undefined}
          onRespond={(inv, answer, message, slot, sendReply) => respond(inv, answer, message, slot, sendReply).then(() => window.close())}
          onRespondEvent={(id, subj, a, m, s, sc) => respondEvent(id, subj, a, m, s, sc).then(() => window.close())}
          onReschedule={reschedule}
          onChanged={m => { dirty.current = false; if (m) report(m); bus?.postMessage('changed') }}
          onPropose={propose} />
        {plan && (
          <PlanSheet preset={plan} directory={directory} myEvents={events} myHours={me.working_hours ?? null} settings={settings} rooms={rooms} now={now}
            onClose={closePanel} onError={onError} onSend={send} />
        )}
        {feedback}
      </div>
    )
  }

  return (
    <div className="app">
      <header className="global-bar">
        <strong className="brand"><img src={logo} width={34} height={34} alt="" />meetbot</strong>
        <nav className="mode-switch" aria-label="Раздел приложения">
          <button aria-current={section === 'calendar' ? 'page' : undefined} onClick={() => navigate('calendar')}>Календарь</button>
          <button aria-current={assistant ? 'page' : undefined} onClick={() => navigate('assistant')}><Spark />Ассистент</button>
          <button aria-current={section === 'categories' ? 'page' : undefined} onClick={() => navigate('categories')}
            title={catsDirty ? 'Категории — есть несохранённые правки' : 'Категории встреч: правила и ответы на приглашения'}>
            Категории{catsDirty && <i className="nav-dirty" aria-label="есть несохранённые правки" />}</button>
          <button aria-current={section === 'stats' ? 'page' : undefined} onClick={() => navigate('stats')}
            title="Статистика встреч: время, категории, дни, люди">Статистика</button>
          <button aria-current={section === 'debug' ? 'page' : undefined} onClick={() => navigate('debug')}
            title="Отладка: запросы к модели, её ответы и почему выбрана категория">Отладка</button>
        </nav>
        {(assistant || !inboxVisible) && width >= 1050 && reminder}
        <div className="global-actions">
          <button className="gear" title="Поиск встреч (⌘F)" aria-label="Поиск встреч" onClick={() => show('search')}><SearchIco size={19} /></button>
          <button className="btn primary create-event" aria-label="Создать событие" title="Создать событие (⌘K)"
            onClick={() => openPlan({ text: '' })}>+<span> Событие</span></button>
          <button className="gear settings-entry" aria-label="Настройки" title={'Настройки · ' + status}
            onClick={() => show('settings')}><Gear size={19} /><i className={'dot ' + (ex?.state === 'ok' ? 'ok' : 'warn')} /></button>
        </div>
      </header>
      {(assistant || !inboxVisible) && width < 1050 && reminder}
      {visited.assistant && <div className="mode-content" hidden={!assistant}>
        {assistant && feedback}
        <div className="work assistant-work" style={{ '--side-w': sideW + 'px', '--insp-w': inspW + 'px' } as React.CSSProperties}>
          <AssistantPage active={assistant} me={me} health={health} invites={invites} events={events} onError={onError} onReport={report}
            onRespond={respond} onPropose={propose} onPlan={openPlan} onHide={hide} onRemoveCancelled={removeCancelled}
            onOpenEvent={openEvent} selected={opened?.id ?? null} onChanged={changed}
            resizing={resizing} onResize={setResizing} onResetSize={w => w === 'side' ? setSideW(236) : setInspW(348)} />
          {assistant && panels}
        </div>
      </div>}
      {visited.categories && <div className="mode-content" hidden={section !== 'categories'}>
        {section === 'categories' && feedback}
        <div className="work cats-work">
          <CategoriesPage active={section === 'categories'} autoReply={settings?.auto_reply ?? true} onError={onError} onReport={report}
            onSaved={() => { loadEvents(); loadInvites() }} onDirty={setCatsDirty} />
          {section === 'categories' && panels}
        </div>
      </div>}
      {visited.stats && <div className="mode-content" hidden={section !== 'stats'}>
        {section === 'stats' && feedback}
        <div className="work stats-work">
          <StatsPage active={section === 'stats'} onError={onError} onOpenEvent={id => openEvent(id)} />
          {section === 'stats' && panels}
        </div>
      </div>}
      {visited.debug && <div className="mode-content" hidden={section !== 'debug'}>
        {section === 'debug' && feedback}
        <div className="work stats-work">
          <DebugPage active={section === 'debug'} onError={onError} />
          {section === 'debug' && panels}
        </div>
      </div>}
      <div className="mode-content" hidden={section !== 'calendar'}>
      <div className="calendar-tools">
        <button className="rail-toggle" aria-pressed={sideVisible} title="Мини-календарь и календари коллег" aria-label="Календари"
          onClick={toggleSide}><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="2" y="3" width="16" height="14" rx="2"/><path d="M7 3v14"/></svg></button>
        <button className="btn today-button" onClick={() => setAnchor(startOfDay(new Date()))}>Сегодня</button>
        <div className="date-nav">
          <button className="arrow" onClick={() => go(-1)} aria-label="Назад">‹</button>
          <button className="arrow" onClick={() => go(1)} aria-label="Вперёд">›</button>
          <h1 className="period" title={title}>{title}</h1>
        </div>
        <div className="seg period-switch" role="group" aria-label="Вид календаря">
          {views.map(([v, label]) => <button key={v} aria-pressed={view === v} className={view === v ? 'on' : ''} onClick={() => setView(v)}>{label}</button>)}
        </div>
        <select className="period-select" aria-label="Вид календаря" value={view} onChange={e => setView(e.target.value as View)}>
          {views.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
        </select>
        <button className="rail-toggle inbox-toggle" aria-pressed={inboxVisible} onClick={toggleInbox}>
          Приглашения{count > 0 && <b>{count}</b>}
        </button>
      </div>
      {eventsError && <div className="feedback failed" role="alert">{errorText(eventsError)}
        <button className="link" onClick={loadEvents}>Повторить</button>
      </div>}
      {feedback}
      <div className={['work', sideVisible && 'with-side', inboxVisible && 'with-inbox', editing && 'editing'].filter(Boolean).join(' ')}
        onChangeCapture={e => { if (!searchOpen && (e.target as HTMLElement).closest('.panel')) dirty.current = true }}
        style={{ '--side-w': sideW + 'px', '--insp-w': inspW + 'px' } as React.CSSProperties}>
        <Sidebar summary={(coversToday ? loadedRange !== rangeKey || eventsError : !separateToday) ? null : <section className="today-brief">
          <button onClick={() => setAnchor(today)}>Сегодня · {sum.meetings} {plural(sum.meetings, 'встреча', 'встречи', 'встреч')}</button>
          {!!sum.conflicts && <button className="conflict-link" onClick={() => { setAnchor(today); setRight(true); if (width < 1320) setLeft(false) }}>
            {sum.conflicts} {plural(sum.conflicts, 'конфликт', 'конфликта', 'конфликтов')}
          </button>}
          {sum.free && <button className="link" onClick={() => {
            const slot = sum.free!
            openPlan({ manualSlot: { start: new Date(slot[0]), end: new Date(Math.min(slot[1], slot[0] + 60 * MIN)) } })
          }}>Свободно {range(new Date(sum.free[0]), new Date(sum.free[1]))}</button>}
        </section>} anchor={anchor} visible={view === 'month' ? [] : days} now={now} me={me.email} myName={me.name} fake={me.fake} health={health}
          colleagues={colleagues} bankLayer={bankLayer} onBankLayer={setBankLayer}
          onPick={d => { if (mobile) setLeft(false); setAnchor(startOfDay(d)); if (view === 'month') setView('workweek') }}
          onToggleColleague={email => setColleagues(cs => cs.map(c => c.email === email ? { ...c, on: !c.on } : c))}
          onRemoveColleague={email => setColleagues(cs => cs.filter(c => c.email !== email))}
          directory={directory}
          onAddColleague={({ email, name }) => {
            if (colleagues.some(c => c.email.toLowerCase() === email.toLowerCase())) return
            setColleagues(cs => [...cs, { email, name: name || email, color: COLORS[cs.length % COLORS.length], on: true }])
          }} />
        <div className={`splitter${resizing === 'side' ? ' active' : ''}`}
          title="Потяните, чтобы изменить ширину колонки календарей (двойной клик — сброс)"
          onMouseDown={() => setResizing('side')}
          onDoubleClick={() => setSideW(236)} />
        {view === 'month'
          ? <MonthGrid anchor={anchor} events={visible} overlays={overlays} now={now}
              onDay={d => { setAnchor(d); setView('day') }}
              onEvent={e => e.id && openEvent(e.id, e)} />
          : <WeekGrid days={days} events={visible} overlays={overlays} hours={hours} workHours={[ws, we]} now={now}
              suggest={showSuggest && sum.free ? [sum.free[0], Math.min(sum.free[1], sum.free[0] + 60 * MIN)] : null}
              onEvent={e => e.id && openEvent(e.id, e)}
              onCreateSlot={(start, end) => openPlan({ manualSlot: { start, end }, duration: Math.round((end.getTime() - start.getTime()) / MIN) })}
              onMoveEvent={moveEvent}
              selected={opened?.id ?? null}
              loading={loadedRange !== rangeKey && !eventsError}
              hourPx={density === 'compact' ? 52 : 64}
              onSuggest={s => openPlan({ text: '', from: new Date(s), days: 1, duration: 60 })} />}
        <div className={`splitter${resizing === 'insp' ? ' active' : ''}`}
          title="Потяните, чтобы изменить ширину колонки приглашений (двойной клик — сброс)"
          onMouseDown={() => setResizing('insp')}
          onDoubleClick={() => setInspW(348)} />
        <Invites reminder={reminder} sync={sync} invites={invites} loaded={invitesLoaded} events={events} me={me.email}
          onPropose={propose} onRespond={respond} onHide={hide} onRemoveCancelled={removeCancelled}
          onRefresh={refresh} onError={onError} onOpen={inv => inv.calendar_id && openEvent(inv.calendar_id)} />

        {section === 'calendar' && panels}
      </div>

      </div>
    </div>
  )
}

function plural(n: number, one: string, few: string, many: string) {
  const m10 = n % 10, m100 = n % 100
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many
}
