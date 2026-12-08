import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, api, isBank, type Answer, type CalEvent, type EventDetail, type Health, type Invite, type RoomList, type Me, type Settings } from './api'
import { buildDirectory, daySummary } from './assistant'
import { MonthGrid, monthRange } from './components/MonthGrid'
import { PlanSheet, type Draft, type PlanPreset } from './components/PlanSheet'
import { SettingsSheet } from './components/Sheets'
import { EventPanel } from './components/EventPanel'
import { CategoriesPanel } from './components/CategoriesPanel'
import { Sidebar, type Colleague } from './components/Sidebar'
import { Invites } from './components/Invites'
import { WeekGrid, type Overlay } from './components/WeekGrid'
import { JoinLink } from './components/JoinLink'
import { BellIco, Gear, MoonIco, SearchIco, Spark, SunIco } from './components/icons'
import { MIN, addDays, hhmm, longDay, parseHM, periodTitle, range, shortDay, startOfDay, startOfWeek } from './time'

type View = 'day' | 'workweek' | 'week' | 'month'
interface Toast { id: number; text: string; sub?: string; err?: boolean }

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
  const [summaryHidden, setSummaryHidden] = useState(false)
  const [plan, setPlan] = useState<PlanPreset | null>(null)
  const [opened, setOpened] = useState<{ id: string; preview?: CalEvent } | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [catsOpen, setCatsOpen] = useState(false)
  const [toasts, setToasts] = useState<Toast[]>([])
  const [theme, setTheme] = useState<'light' | 'dark'>(() => load('meetbot.theme', 'light'))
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
    document.documentElement.dataset.theme = theme
    localStorage.setItem('meetbot.theme', JSON.stringify(theme))
  }, [theme])
  useEffect(() => {
    document.documentElement.dataset.density = density
    localStorage.setItem('meetbot.density', JSON.stringify(density))
  }, [density])

  // поиск по календарю
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQ, setSearchQ] = useState('')
  const [searchRes, setSearchRes] = useState<CalEvent[]>([])
  const [searchBusy, setSearchBusy] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)

  // напоминания о скорых встречах
  const [reminderEv, setReminderEv] = useState<CalEvent | null>(null)
  const notified = useRef<Set<string>>(new Set())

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
  const openEvent = useCallback((id: string, preview?: CalEvent) => { show('event'); setOpened({ id, preview }) }, [show])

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

  // проверка напоминаний о скорых встречах
  useEffect(() => {
    const t = now.getTime()
    for (const e of events) {
      if (e.cancelled || e.all_day || !e.id) continue
      const rem = e.reminder === null || e.reminder === undefined ? null : e.reminder
      if (rem === null) continue
      const s = Date.parse(e.start)
      const key = `${e.id}:${e.start}`
      if (s > t && s - t <= Math.max(rem, 1) * MIN && !notified.current.has(key)) {
        notified.current.add(key)
        setReminderEv(e)
        if (typeof Notification === 'function' && Notification.permission === 'granted') {
          new Notification(e.subject || 'Скоро встреча', { body: `Начало в ${hhmm(new Date(e.start))}${e.location ? ` · ${e.location}` : ''}` })
        }
        break
      }
    }
  }, [now, events])

  // поиск по календарю
  useEffect(() => {
    const q = searchQ.trim()
    if (q.length < 2) { setSearchRes([]); setSearchBusy(false); return }
    let stop = false
    setSearchBusy(true)
    const t = setTimeout(() => {
      api.searchEvents(q).then(r => { if (!stop) setSearchRes(r.events) })
        .catch(() => { if (!stop) setSearchRes([]) })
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
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); if (!plan) openPlan({ text: '' }) }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault(); setSearchOpen(true); setTimeout(() => searchRef.current?.focus(), 0)
      }
      if (e.key === 'Escape' && searchOpen) { setSearchOpen(false); setSearchQ('') }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [plan, openPlan, searchOpen])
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
        toast(`${ANSWER_TEXT[answer]}: «${inv.subject}»`, !send ? 'Без ответа: организатор письма не получит'
          : slot ? `Организатору предложено ${longDay(new Date(slot.start))}, ${range(new Date(slot.start), new Date(slot.end))}`
          : `Ответ отправлен ${inv.organizer_name || inv.organizer || 'организатору'}`)
        loadInvites(); loadEvents(); bus?.postMessage('changed')
      })
      .catch(onError)

  const respondEvent = (eventId: string, subject: string, answer: Answer, message?: string, send = true, scope: 'occurrence' | 'series' = 'occurrence') =>
    api.respondEvent({ id: eventId, answer, message: send ? message : undefined, send, scope })
      .then(() => {
        toast(`${ANSWER_TEXT[answer]}: «${subject}»`, !send ? 'Без ответа: организатор письма не получит' : undefined)
        loadInvites(); loadEvents(); bus?.postMessage('changed')
      })
      .catch(onError)

  const send = (d: Draft) => {
    if (plan?.reply) {
      const { invite, answer } = plan.reply
      return respond(invite, answer, d.body, d.slot).then(() => setPlan(null))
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
        toast(`Перенесено: «${ev.subject}»`, `${longDay(new Date(ev.start))}, ${range(new Date(ev.start), new Date(ev.end))}`)
        setPlan(null); loadEvents(); bus?.postMessage('changed')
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
      toast(isPersonal ? `Событие «${ev.subject}» создано` : `Приглашение «${ev.subject}» отправлено`,
        `${longDay(new Date(ev.start))}${d.all_day ? ', весь день' : `, ${range(new Date(ev.start), new Date(ev.end))}`}${isPersonal ? '' : ` · ${d.people.length + d.optional.length} участн.`}`)
      setPlan(null)
      if (startOfDay(new Date(ev.start)) < rangeStart || new Date(ev.start) >= rangeEnd) setAnchor(startOfDay(new Date(ev.start)))
      loadEvents(); bus?.postMessage('changed')
    }).catch(onError)
  }

  const moveEvent = useCallback((e: CalEvent, start: Date, end: Date) => {
    if (!e.id) return
    api.updateEvent({ id: e.id, start: start.toISOString(), end: end.toISOString() })
      .then(() => {
        toast(`Время изменено: «${e.subject}»`, `${longDay(start)}, ${range(start, end)}`)
        loadEvents(); bus?.postMessage('changed')
      })
      .catch(onError)
  }, [loadEvents, onError, toast])

  const inviteFor = (calendarId: string) =>
    invites.find(i => i.kind === 'request' && i.calendar_id && i.calendar_id === calendarId)
  const hide = (inv: Invite) => api.setInviteStatus(inv.id, 'done').then(loadInvites).catch(onError)
  const removeCancelled = (inv: Invite) => api.removeCancelledInvite(inv.id)
    .then(() => { toast(`Удалено из календаря: «${inv.subject}»`); loadInvites(); loadEvents() })
    .catch(onError)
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
  const reschedule = (ev: EventDetail) => {
    const dur = Math.max(15, Math.round((Date.parse(ev.end) - Date.parse(ev.start)) / MIN))
    openPlan({
      people: ev.required.filter(p => p.email !== me.email).map(p => ({ email: p.email, name: p.name || p.email })),
      optional: ev.optional.filter(p => p.email !== me.email).map(p => ({ email: p.email, name: p.name || p.email })),
      duration: dur, subject: ev.subject, from: new Date(Math.max(now.getTime(), startOfDay(new Date(ev.start)).getTime())), days: 7,
      reschedule: { id: ev.id!, recurring: ev.recurring, location: ev.location, body: ev.body },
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
          onRespondEvent={(id, subj, a, m, s, sc) => respondEvent(id, subj, a, m, s, sc).then(() => window.close())}
          onReschedule={reschedule}
          onChanged={m => { if (m) toast(m); bus?.postMessage('changed') }}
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
          {([['day', 'День'], ['workweek', '5 дн.'], ['week', '7 дн.'], ['month', 'Месяц']] as [View, string][]).map(([v, label]) => (
            <button key={v} className={view === v ? 'on' : ''} onClick={() => setView(v)}>{label}</button>
          ))}
        </div>
        {searchOpen ? (
          <div className="search-box">
            <input ref={searchRef} value={searchQ} onChange={e => setSearchQ(e.target.value)}
              placeholder="Поиск встреч по теме, месту, организатору…" />
            <button className="arrow" onClick={() => { setSearchOpen(false); setSearchQ('') }} title="Закрыть">×</button>
            {searchQ.trim().length >= 2 && (
              <div className="search-results">
                {searchBusy && <div className="sr-empty">Ищу в календаре…</div>}
                {!searchBusy && !searchRes.length && <div className="sr-empty">Ничего не найдено</div>}
                {searchRes.map(e => (
                  <button key={(e.id ?? '') + e.start} className="sr-row" onClick={() => {
                    setAnchor(startOfDay(new Date(e.start)))
                    if (e.id) openEvent(e.id, e)
                    setSearchOpen(false); setSearchQ('')
                  }}>
                    <b>{e.subject || '(без темы)'}</b>
                    <small>{shortDay(new Date(e.start))}, {e.all_day ? 'весь день' : range(new Date(e.start), new Date(e.end))}{e.location ? ` · ${e.location}` : ''}</small>
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <button className="ask" onClick={() => openPlan({ text: '' })}>
            <Spark />
            <span className="ph">Спросите ассистента — «найди час с Петровой»</span>
            <span className="kbd">⌘K</span>
          </button>
        )}
        <div className="right">
          <button className="gear" title="Поиск по календарю (⌘F)"
            onClick={() => { setSearchOpen(v => !v); setTimeout(() => searchRef.current?.focus(), 0) }}><SearchIco /></button>
          <button className="btn primary" style={{ height: 32 }} onClick={() => openPlan({ text: '' })}>+ Событие</button>
          <div className="status">
            <span title={ex?.error ? `${ex.error}${ex.hint ? `\n${ex.hint}` : ''}` : ex?.fake ? 'Тестовый календарь' : `Exchange: ${ex?.state ?? 'нет связи с meetbot'}`}>
              <i className={`dot ${exDot}`} />Exchange{ex?.fake ? ' · тест' : ''}
            </span>
            <span title={health?.llm.error ? `${health.llm.error}${health.llm.hint ? `\n${health.llm.hint}` : ''}` : `Модель: ${health?.llm.backend ?? ''}`}>
              <i className={`dot ${llmDot}`} />GigaCode
            </span>
          </div>
          <button className="btn" style={{ height: 32 }} title="Категории встреч и авто-ответы" onClick={() => { show('categories'); setCatsOpen(true) }}>Категории</button>
          <button className="gear" title={theme === 'dark' ? 'Светлая тема' : 'Тёмная тема'} onClick={() => setTheme(t => t === 'dark' ? 'light' : 'dark')}>
            {theme === 'dark' ? <SunIco /> : <MoonIco />}
          </button>
          <button className="gear" title="Настройки" onClick={() => { show('settings'); setSettingsOpen(true) }}><Gear /></button>
        </div>
      </header>

      {reminderEv && (
        <div className="reminder-bar">
          <span className="rem-txt"><BellIco size={15} /> Скоро начнётся: <b>{reminderEv.subject}</b> ({hhmm(new Date(reminderEv.start))})</span>
          {reminderEv.online && <JoinLink link={reminderEv.online} text={`Подключиться к ${reminderEv.online.label}`} />}
          <button className="link" onClick={() => { if (reminderEv.id) openEvent(reminderEv.id, reminderEv); setReminderEv(null) }}>Открыть</button>
          <button className="link muted" onClick={() => setReminderEv(null)}>Скрыть</button>
        </div>
      )}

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

      <div className="work" style={{ '--side-w': `${sideW}px`, '--insp-w': `${inspW}px` } as React.CSSProperties}>
        <Sidebar anchor={anchor} visible={view === 'month' ? [] : days} now={now} me={me.email} myName={me.name} fake={me.fake}
          colleagues={colleagues} bankLayer={bankLayer} onBankLayer={setBankLayer}
          onPick={d => { setAnchor(startOfDay(d)); if (view === 'month') setView('workweek') }}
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
        <Invites invites={invites} loaded={invitesLoaded} events={events} me={me.email}
          onPropose={propose} onRespond={respond} onHide={hide} onRemoveCancelled={removeCancelled}
          onRefresh={refresh} onError={onError} onOpen={inv => inv.calendar_id && openEvent(inv.calendar_id)} />
      </div>

      {plan && (
        <PlanSheet preset={plan} directory={directory} myEvents={events} myHours={me.working_hours ?? null} settings={settings} rooms={rooms} now={now}
          onClose={() => setPlan(null)} onError={onError} onSend={send} />
      )}
      {opened && <EventPanel key={opened.id} eventId={opened.id} preview={opened.preview} onClose={() => setOpened(null)} onError={onError}
        invite={inviteFor(opened.id)} owner={owners[opened.preview?.owner ?? '']}
        onRespond={(inv, answer, message, slot, sendReply) => respond(inv, answer, message, slot, sendReply).then(() => setOpened(null))}
        onRespondEvent={(id, subj, a, m, s, sc) => respondEvent(id, subj, a, m, s, sc).then(() => setOpened(null))}
        onPropose={propose}
        onReschedule={reschedule}
        onChanged={m => { if (m) toast(m); loadEvents(); loadInvites() }} />}
      {settingsOpen && <SettingsSheet health={health} theme={theme} density={density} onTheme={setTheme} onDensity={setDensity}
        onClose={() => setSettingsOpen(false)} onError={onError} toast={t => toast(t)}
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
