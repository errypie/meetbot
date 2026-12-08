import { useEffect, useMemo, useRef, useState } from 'react'
import { api, isBank, type CalEvent, type FreeBusy, type Invite, type Person, type PersonBusy, type Recurrence, type WorkingHours, type RoomList, type Settings, type Slot } from '../api'
import { parseCommand } from '../assistant'
import { DAY, MIN, addDays, longDay, overlaps, parseHM, range, startOfDay } from '../time'
import { BuildingIco, CalIco, CheckIco, ClockIco, Spark } from './icons'
import { Panel } from './Panel'
import { Avatar } from './People'
import { PersonPicker } from './PersonPicker'
import { Dots, Loading } from './Loader'

export interface PlanPreset {
  text?: string
  people?: Person[]
  optional?: Person[]
  duration?: number
  subject?: string
  from?: Date
  days?: number
  /** Явно выбранное время (например, кликом по пустой ячейке сетки) */
  manualSlot?: { start: Date; end: Date; allDay?: boolean }
  /** Перенос существующей встречи вместо создания новой */
  reschedule?: { id: string; recurring?: boolean; location?: string; body?: string }
  /** Ответ на приглашение с другим временем вместо новой встречи */
  reply?: { invite: Invite; answer: 'tentative' | 'decline' }
}

export interface Draft {
  subject: string
  slot: Slot
  people: Person[]
  optional: Person[]
  room: string
  location: string
  online: boolean
  body: string
  all_day: boolean
  free_busy: FreeBusy
  private: boolean
  reminder: number | null
  categories: string[]
  recurrence: Recurrence | null
  scope?: 'occurrence' | 'series'
}

interface Props {
  preset: PlanPreset
  directory: Person[]
  myEvents: CalEvent[]
  myHours: WorkingHours | null
  settings: Settings | null
  rooms: RoomList[]
  now: Date
  onClose: () => void
  onSend: (draft: Draft) => Promise<unknown>
  onError: (e: unknown) => void
}

const COLORS = ['#5856d6', '#ac6300', '#006e28', '#004493', '#af52de', '#c41e3a']
const DURATIONS = [15, 30, 45, 60, 90, 120]
const FB_LIST: [FreeBusy, string][] = [['Busy', 'Занят'], ['Free', 'Свободен'], ['Tentative', 'Под вопросом'], ['OOF', 'Нет на месте'], ['WorkingElsewhere', 'В другом месте']]
const REMINDERS: [string, string][] = [['', 'Нет'], ['0', 'В начале'], ['5', '5 мин'], ['10', '10 мин'], ['15', '15 мин'], ['30', '30 мин'], ['60', '1 час']]
const inDayRange = (w: { start: string; end: string }, day: Date) =>
  Date.parse(w.start) < day.getTime() + DAY && Date.parse(w.end) > day.getTime()
const fmtDur = (m: number) => (m % 60 ? `${m} мин` : m === 60 ? '1 час' : `${m / 60} ч`)
const toDateStr = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const toTimeStr = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`

export function PlanSheet({ preset, directory, myEvents, myHours, settings, rooms, now, onClose, onSend, onError }: Props) {
  const parsed = useMemo(() => parseCommand(preset.text ?? '', directory, now), []) // eslint-disable-line react-hooks/exhaustive-deps
  const initStart = useMemo(() => {
    if (preset.manualSlot) return preset.manualSlot.start
    const d = new Date(Math.ceil(now.getTime() / (30 * MIN)) * 30 * MIN)
    return d
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const [text, setText] = useState(preset.text ?? '')
  const [parsingLLM, setParsingLLM] = useState(false)
  const [duration, setDuration] = useState(preset.duration ?? parsed.duration)
  const [people, setPeople] = useState<Person[]>(preset.people ?? parsed.people)
  const [optional, setOptional] = useState<Person[]>(preset.optional ?? [])
  const [from, setFrom] = useState<Date>(preset.from ?? parsed.from)
  const [days, setDays] = useState(preset.days ?? parsed.days)
  const [unknown, setUnknown] = useState<string[]>(parsed.unknown)
  const [slots, setSlots] = useState<Slot[] | null>(null)
  const [errors, setErrors] = useState<string[]>([])
  const [sel, setSel] = useState(0)
  const [useManual, setUseManual] = useState(!!preset.manualSlot || !(preset.people ?? parsed.people).length)
  const [manDate, setManDate] = useState(toDateStr(initStart))
  const [manStart, setManStart] = useState(toTimeStr(initStart))
  const [manEnd, setManEnd] = useState(toTimeStr(preset.manualSlot?.end ?? new Date(initStart.getTime() + (preset.duration ?? parsed.duration) * MIN)))
  const [allDay, setAllDay] = useState(!!preset.manualSlot?.allDay)

  const [roomFor, setRoomFor] = useState<Record<string, string>>({})
  const [fb, setFb] = useState<Record<string, PersonBusy>>({})
  const [subject, setSubject] = useState(preset.subject ?? '')
  const [room, setRoom] = useState('')
  const [location, setLocation] = useState(preset.reschedule?.location ?? '')
  const [online, setOnline] = useState(!preset.manualSlot || !!(preset.people?.length))
  const [adding, setAdding] = useState<false | 'req' | 'opt'>(false)
  const [loading, setLoading] = useState(false)
  const [body, setBody] = useState(preset.reschedule?.body ?? '')
  const [freeBusy, setFreeBusy] = useState<FreeBusy>('Busy')
  const [priv, setPriv] = useState(false)
  const [reminder, setReminder] = useState('15')
  const [catInput, setCatInput] = useState('')
  const [recFreq, setRecFreq] = useState<'' | 'daily' | 'weekly' | 'monthly'>('')
  const [recCount, setRecCount] = useState(4)
  const [scope, setScope] = useState<'occurrence' | 'series'>('occurrence')
  const [sending, setSending] = useState(false)

  const reply = preset.reply
  const reschedule = preset.reschedule
  const inputRef = useRef<HTMLInputElement>(null)

  const allRooms = rooms.flatMap(l => l.rooms)
  const roomName = (email: string) => allRooms.find(r => r.email === email)?.name ?? email
  const color = (email: string) => COLORS[Math.abs([...email].reduce((a, c) => a * 31 + c.charCodeAt(0), 7)) % COLORS.length]

  // поиск окон при изменении параметров, если есть участники
  useEffect(() => {
    if (!people.length) { setSlots(null); return }
    let stop = false
    setLoading(true)
    api.slots({ attendees: people.map(p => p.email), duration, from: from.toISOString(), days, count: 3 })
      .then(async r => {
        if (stop) return
        setSlots(r.slots); setSel(0)
        if (r.slots.length && !preset.manualSlot) setUseManual(false)
        setErrors(r.attendees.filter(a => !a.ok).map(a => `${a.email}: ${a.error ?? 'занятость недоступна'}`))
        if (r.slots.length && allRooms.length) {
          const s0 = Math.min(...r.slots.map(s => Date.parse(s.start))), e0 = Math.max(...r.slots.map(s => Date.parse(s.end)))
          const busy = await api.freebusy(allRooms.map(x => x.email), new Date(s0), new Date(e0)).catch(() => null)
          if (stop || !busy) return
          const pick: Record<string, string> = {}
          for (const s of r.slots) {
            const free = allRooms.find(x => !(busy.people[x.email]?.blocks ?? []).some(b =>
              b.busy_type !== 'Free' && overlaps(Date.parse(b.start), Date.parse(b.end), Date.parse(s.start), Date.parse(s.end))))
            if (free) pick[s.start] = free.email
          }
          setRoomFor(pick)
        }
      })
      .catch(e => { if (!stop) { onError(e); setSlots([]) } })
      .finally(() => { if (!stop) setLoading(false) })
    return () => { stop = true }
  }, [people, duration, from, days]) // eslint-disable-line react-hooks/exhaustive-deps

  const manualSlot = useMemo<Slot | null>(() => {
    if (!manDate) return null
    const st = allDay ? new Date(`${manDate}T00:00:00`) : new Date(`${manDate}T${manStart || '09:00'}:00`)
    const en = allDay ? new Date(st.getTime() + DAY) : new Date(`${manDate}T${manEnd || '10:00'}:00`)
    if (isNaN(st.getTime()) || isNaN(en.getTime()) || en <= st) return null
    return { start: st.toISOString(), end: en.toISOString() }
  }, [manDate, manStart, manEnd, allDay])

  const slot = useManual ? manualSlot : (slots?.[sel] ?? manualSlot)
  const slotDay = slot ? startOfDay(new Date(slot.start)) : null

  useEffect(() => {
    if (!slotDay || !people.length) return
    api.freebusy(people.map(p => p.email), slotDay, addDays(slotDay, 1)).then(r => setFb(r.people)).catch(onError)
  }, [slotDay?.getTime(), people]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { if (slot && !useManual) setRoom(roomFor[slot.start] ?? '') }, [slot?.start, roomFor, useManual]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    addEventListener('keydown', esc)
    return () => removeEventListener('keydown', esc)
  }, [onClose])

  const run = async () => {
    const q = parseCommand(text, directory, now)
    setDuration(q.duration); setFrom(q.from); setDays(q.days); setUnknown(q.unknown)
    if (q.people.length) { setPeople(q.people); setUseManual(false) }
    if (!subject && q.people.length) setSubject(`Встреча: ${q.people.map(p => p.name.split(' ')[0]).join(', ')}`)
    // пробуем также умный разбор через GigaCode, если модель подключена
    if (text.trim().length >= 4) {
      setParsingLLM(true)
      try {
        const llm = await api.parseCommandLLM(text, directory)
        if (llm.used_llm) {
          if (llm.duration && llm.duration >= 5 && llm.duration <= 480) setDuration(llm.duration)
          if (llm.subject) setSubject(llm.subject)
          if (llm.body) setBody(llm.body)
          if (typeof llm.all_day === 'boolean') setAllDay(llm.all_day)
          if (typeof llm.online === 'boolean') setOnline(llm.online)
          if (llm.from_date) {
            const d = new Date(`${llm.from_date}T00:00:00`)
            if (!isNaN(d.getTime())) { setFrom(d); setManDate(llm.from_date) }
          }
          if (llm.days && llm.days >= 1 && llm.days <= 31) setDays(llm.days)
          if (llm.attendees?.length) {
            setPeople(llm.attendees.map(e => directory.find(p => p.email.toLowerCase() === e.toLowerCase()) ?? { email: e, name: e }))
            setUseManual(false)
          }
          if (llm.optional?.length) {
            setOptional(llm.optional.map(e => directory.find(p => p.email.toLowerCase() === e.toLowerCase()) ?? { email: e, name: e }))
          }
          if (llm.recurrence?.freq) {
            setRecFreq(llm.recurrence.freq)
            if (llm.recurrence.count) setRecCount(llm.recurrence.count)
          }
        }
      } catch { /* мягкий fallback на локальный парсер */ }
      finally { setParsingLLM(false) }
    }
  }

  // временная шкала
  const hStart = myHours?.start ?? settings?.work_start ?? '09:00', hEnd = myHours?.end ?? settings?.work_end ?? '18:00'
  const otherWork = Object.values(fb).flatMap(i => i.work ?? []).filter(w => slotDay && inDayRange(w, slotDay))
  const slotHours = slot && !allDay ? [new Date(slot.start).getHours(), Math.min(24, new Date(slot.end).getHours() + (new Date(slot.end).getMinutes() ? 1 : 0))] : []
  const ws = Math.min(Math.floor(parseHM(hStart) / 60), ...otherWork.map(w => new Date(w.start).getHours()), ...(slotHours.length ? [slotHours[0]] : []))
  const we = Math.max(Math.ceil(parseHM(hEnd) / 60), ...otherWork.map(w => { const d = new Date(w.end); return d.getHours() + (d.getMinutes() ? 1 : 0) || 24 }), ...(slotHours.length ? [slotHours[1]] : []))
  const hours = Array.from({ length: we - ws }, (_, i) => ws + i)
  const pct = (t: number) => slotDay ? ((t - slotDay.getTime()) / MIN / 60 - ws) / (we - ws) * 100 : 0
  const inDay = (s: number, e: number) => slotDay && s < slotDay.getTime() + DAY && e > slotDay.getTime()
  const track = (blocks: { s: number; e: number; label: string; cls?: string }[]) => (
    <div className="tl-track">
      {hours.map(h => <div key={h} className="hr" style={{ left: `${(h - ws) / (we - ws) * 100}%` }} />)}
      {blocks.filter(b => inDay(b.s, b.e)).map((b, i) => {
        const l = Math.max(0, pct(b.s)), r = Math.min(100, pct(b.e))
        return r > l && <div key={i} className={`blk ${b.cls ?? ''}`} style={{ left: `${l}%`, width: `${r - l}%` }} title={b.label}>{b.label}</div>
      })}
      {slot && !allDay && <div className="pick" style={{ left: `${pct(Date.parse(slot.start))}%`, width: `${pct(Date.parse(slot.end)) - pct(Date.parse(slot.start))}%` }} />}
    </div>
  )
  const offHours = (work?: { start: string; end: string }[]) => {
    if (!work || !slotDay) return []
    const ds = slotDay.getTime(), de = ds + DAY
    const ints = work.map(w => [Date.parse(w.start), Date.parse(w.end)] as [number, number]).filter(([a, b]) => a < de && b > ds)
    const out: { s: number; e: number; label: string; cls: string }[] = []
    let cur = ds
    for (const [a, b] of ints.sort((x, y) => x[0] - y[0])) {
      if (a > cur) out.push({ s: cur, e: a, label: 'нерабочее', cls: 'off' })
      cur = Math.max(cur, b)
    }
    if (cur < de) out.push({ s: cur, e: de, label: 'нерабочее', cls: 'off' })
    return out
  }
  const myOff = myHours && slotDay && myHours.periods.some(p => p.days.includes((slotDay.getDay() + 6) % 7))
    ? offHours(myHours.periods.filter(p => p.days.includes((slotDay.getDay() + 6) % 7)).map(p => ({
      start: new Date(slotDay.getTime() + parseHM(p.start) * MIN).toISOString(),
      end: new Date(slotDay.getTime() + parseHM(p.end) * MIN).toISOString() })))
    : []
  const myOffset = -new Date().getTimezoneOffset()
  const tzShift = (email: string) => {
    const o = fb[email]?.working_hours?.utc_offset
    if (o === undefined || o === myOffset) return ''
    const h = (o - myOffset) / 60
    return `${h > 0 ? '+' : '−'}${Math.abs(h)} ч`
  }
  const hoursTitle = (email: string) => {
    const w = fb[email]?.working_hours
    return w ? `${email}\nРабочее время в Outlook: ${w.start}–${w.end} по своему времени` : `${email}\nРабочее время в Outlook не задано`
  }
  const mine = myEvents.filter(e => !isBank(e) && e.free_busy !== 'Free' && !e.all_day)
  const bank = myEvents.filter(isBank)

  const submitLabel = sending ? <Dots size={5} count={3} />
    : reply ? (reply.answer === 'decline' ? 'Отклонить и предложить это время' : 'Предложить это время')
    : reschedule ? 'Сохранить новое время'
    : people.length || optional.length || room ? 'Отправить приглашение' : 'Создать событие'

  const foot = (
    <div className="row">
      <span className="note">{slot ? `${longDay(new Date(slot.start))}${allDay ? ', весь день' : `, ${range(new Date(slot.start), new Date(slot.end))}`}${people.length ? ` · ${people.length + optional.length + 1} участн.` : ' · личное'}` : 'Esc — закрыть'}</span>
      <button className="btn primary" disabled={!slot || (!reply && !subject.trim()) || sending}
        onClick={() => {
          if (!slot) return
          setSending(true)
          const recurrence: Recurrence | null = recFreq ? { freq: recFreq, interval: 1, count: recCount } : null
          onSend({
            subject: subject.trim(), slot, people, optional, room, location: location.trim(), online,
            body: body.trim(), all_day: allDay, free_busy: freeBusy, private: priv,
            reminder: reminder === '' ? null : Number(reminder),
            categories: catInput.split(',').map(x => x.trim()).filter(Boolean),
            recurrence, scope: reschedule?.recurring ? scope : undefined,
          }).finally(() => setSending(false))
        }}>
        {submitLabel}
      </button>
    </div>
  )

  return (
    <Panel title={reply ? `Другое время: ${reply.invite.subject}` : reschedule ? `Перенос: ${subject}` : 'Новая встреча / событие'}
      size="wide" onClose={onClose} foot={foot} storeKey="meetbot.planMax">
      {reschedule?.recurring && (
        <div className="seg" style={{ alignSelf: 'flex-start' }}>
          <button className={scope === 'occurrence' ? 'on' : ''} onClick={() => setScope('occurrence')}>Только эту встречу</button>
          <button className={scope === 'series' ? 'on' : ''} onClick={() => setScope('series')}>Всю серию</button>
        </div>
      )}
      <section>
        <label className="ask big">
          <Spark size={20} />
          <input ref={inputRef} autoFocus={!preset.manualSlot} value={text} onChange={e => setText(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') run() }}
            placeholder={reply ? `Другое время для «${reply.invite.subject}»: «завтра», «на следующей неделе»`
              : 'Найди 60 минут с Петровой и Волковой на этой неделе (или поставьте время вручную ниже)'} />
          {parsingLLM ? <Dots size={5} count={3} /> : <span className="kbd">⌘K</span>}
          <button className="kbd" onClick={run} title="Разобрать запрос">↵</button>
        </label>
        <div className="chips">
          <span className="chip-p"><ClockIco size={13} />
            <select value={duration} onChange={e => {
              const d = +e.target.value; setDuration(d)
              if (manDate && manStart) {
                const st = new Date(`${manDate}T${manStart}:00`)
                if (!isNaN(st.getTime())) setManEnd(toTimeStr(new Date(st.getTime() + d * MIN)))
              }
            }}>
              {[...new Set([...DURATIONS, duration])].sort((a, b) => a - b).map(d => <option key={d} value={d}>{fmtDur(d)}</option>)}
            </select>
          </span>
          {people.map(p => (
            <span key={p.email} className="chip-p person" title={`Обязательный: ${p.email}`}>
              <Avatar p={p} size={22} /><i className="pdot" style={{ background: color(p.email) }} />{p.name}
              <button className="x" onClick={() => setPeople(people.filter(x => x.email !== p.email))} aria-label="Убрать">×</button>
            </span>
          ))}
          {optional.map(p => (
            <span key={p.email} className="chip-p person opt" title={`Необязательный: ${p.email}`}>
              <Avatar p={p} size={20} />{p.name} <small>(по желанию)</small>
              <button className="x" onClick={() => setOptional(optional.filter(x => x.email !== p.email))} aria-label="Убрать">×</button>
            </span>
          ))}
          {adding ? (
            <span className="chip-p add picking">
              <PersonPicker known={directory} exclude={[...people, ...optional].map(x => x.email)}
                placeholder={adding === 'opt' ? 'Необязательный участник' : 'Фамилия участника'}
                onPick={x => {
                  const p = { email: x.email, name: x.name || x.email }
                  if (adding === 'opt') setOptional(ps => ps.some(y => y.email === p.email) ? ps : [...ps, p])
                  else setPeople(ps => ps.some(y => y.email === p.email) ? ps : [...ps, p])
                }}
                onCancel={() => setAdding(false)} />
            </span>
          ) : (
            <>
              <button className="chip-p add" onClick={() => setAdding('req')}>+ участник</button>
              {!reply && <button className="chip-p add" onClick={() => setAdding('opt')}>+ по желанию</button>}
            </>
          )}
          <span className="chip-p" title={myHours?.source === 'outlook' ? 'Рабочее время участников из Outlook' : 'Рабочее время из настроек'}>
            <CalIco size={13} /> {myHours?.source === 'outlook' ? 'рабочее время из Outlook' : `${hStart}–${hEnd}`}</span>
        </div>
        {unknown.length > 0 && <div className="unknown">Не нашёл в справочнике: {unknown.join(', ')} — добавьте почтой через «+ участник».</div>}
        {errors.map(e => <div key={e} className="unknown">{e}</div>)}
      </section>

      <section>
        <div className="row" style={{ marginBottom: 8 }}>
          <h4 style={{ margin: 0 }}>Время {loading && <Loading kind="slots" inline />}</h4>
          <span className="note" />
          <div className="seg">
            {people.length > 0 && <button className={!useManual ? 'on' : ''} onClick={() => setUseManual(false)}>Автоподбор</button>}
            <button className={useManual || !people.length ? 'on' : ''} onClick={() => setUseManual(true)}>Выбрать вручную</button>
          </div>
        </div>
        {!useManual && people.length > 0 ? (
          slots && !slots.length && !loading ? (
            <div className="empty">Общих окон не нашлось. Попробуйте короче встречу или переключитесь на «Выбрать вручную».</div>
          ) : (
            <div className="slots">
              {(slots ?? []).map((s, i) => {
                const st = new Date(s.start), en = new Date(s.end)
                return (
                  <button key={s.start} className={`slot${i === sel ? ' sel' : ''}`} onClick={() => { setSel(i); setUseManual(false) }}>
                    <span className="d"><span>{longDay(st)}</span>{i === 0 && <span className="best">Лучший</span>}</span>
                    <span className="t">{range(st, en)}</span>
                    <span className="ok"><CheckIco size={13} /> Все свободны</span>
                    {!reply && roomFor[s.start] && <span className="room"><BuildingIco size={13} /> {roomName(roomFor[s.start])}</span>}
                  </button>
                )
              })}
            </div>
          )
        ) : (
          <div className="settings-grid">
            <div className="field"><label>Дата</label><input type="date" value={manDate} onChange={e => setManDate(e.target.value)} /></div>
            <div className="field"><label>Режим</label>
              <label className="check" style={{ height: 34 }}><input type="checkbox" checked={allDay} onChange={e => setAllDay(e.target.checked)} /> Весь день</label>
            </div>
            {!allDay && <>
              <div className="field"><label>Начало</label><input type="time" value={manStart} onChange={e => setManStart(e.target.value)} /></div>
              <div className="field"><label>Конец</label><input type="time" value={manEnd} onChange={e => setManEnd(e.target.value)} /></div>
            </>}
          </div>
        )}
      </section>

      {slot && slotDay && !allDay && people.length > 0 && (
        <section>
          <h4>Занятость участников <span className="chip-p" style={{ fontWeight: 500, fontSize: 12 }}>{longDay(slotDay)}</span></h4>
          <div className="tl">
            <div className="tl-row head">
              <div className="tl-name">Участник</div>
              <div className="tl-track">
                {hours.map(h => <div key={h} className="hr" style={{ left: `${(h - ws) / (we - ws) * 100}%`, borderLeft: 0 }}><span>{String(h).padStart(2, '0')}</span></div>)}
              </div>
            </div>
            <div className="tl-row">
              <div className="tl-name"><b>Вы</b></div>
              {track([...myOff, ...mine.map(e => ({ s: Date.parse(e.start), e: Date.parse(e.end), label: e.subject, cls: e.free_busy === 'Tentative' ? 'tent' : '' }))])}
            </div>
            {people.map(p => (
              <div key={p.email} className="tl-row">
                <div className="tl-name" title={hoursTitle(p.email)}>
                  <i className="pdot" style={{ background: color(p.email) }} /><Avatar p={p} size={22} /><span>{p.name}</span>
                  {tzShift(p.email) && <small className="tz">{tzShift(p.email)}</small>}
                </div>
                {fb[p.email]?.error ? <div className="tl-err">{fb[p.email].error}</div>
                  : track([...offHours(fb[p.email]?.work), ...(fb[p.email]?.blocks ?? []).filter(b => b.busy_type !== 'Free').map(b => ({
                    s: Date.parse(b.start), e: Date.parse(b.end), label: b.subject || (b.busy_type === 'Tentative' ? 'под вопросом' : 'занят'),
                    cls: b.busy_type === 'Tentative' ? 'tent' : '' }))])}
              </div>
            ))}
            <div className="tl-row">
              <div className="tl-name" style={{ color: 'var(--on-var)' }}>Общебанковские</div>
              {track(bank.map(e => ({ s: Date.parse(e.start), e: Date.parse(e.end), label: e.subject, cls: 'bank' })))}
            </div>
          </div>
        </section>
      )}

      {reply ? (
        <section>
          <div className="field">
            <label>Комментарий для {reply.invite.organizer_name || reply.invite.organizer}</label>
            <textarea rows={2} value={body} onChange={e => setBody(e.target.value)}
              placeholder={reply.answer === 'decline' ? 'Не смогу в это время: пересекается с общебанковским мероприятием' : 'Можно перенести?'} />
          </div>
        </section>
      ) : (
        <section>
          <div className="form">
            <div className="field"><label>Тема</label><input autoFocus={!!preset.manualSlot} value={subject} onChange={e => setSubject(e.target.value)} placeholder="О чём встреча или событие" /></div>
            <div className="field"><label>Переговорная</label>
              <select value={room} onChange={e => setRoom(e.target.value)}>
                <option value="">Без переговорной</option>
                {rooms.map(l => (
                  <optgroup key={l.email} label={l.name}>{l.rooms.map(r => <option key={r.email} value={r.email}>{r.name}</option>)}</optgroup>
                ))}
              </select>
            </div>
            <div className="field"><label>Видеосвязь</label>
              <button className="toggle" onClick={() => setOnline(!online)}
                title={settings?.jazz_link ? `В приглашение попадёт ваша ссылка: ${settings.jazz_link}` : 'Укажите свою ссылку Jazz в настройках'}>
                Jazz <span className={`sw${online ? ' on' : ''}`}><i /></span>
              </button>
            </div>
          </div>
          {!reschedule && (
            <div className="settings-grid" style={{ marginTop: 12 }}>
              <div className="field"><label>Повторение</label>
                <div className="row" style={{ gap: 6 }}>
                  <select value={recFreq} onChange={e => setRecFreq(e.target.value as typeof recFreq)} style={{ flex: 1 }}>
                    <option value="">Не повторяется</option>
                    <option value="daily">Ежедневно</option>
                    <option value="weekly">Еженедельно</option>
                    <option value="monthly">Ежемесячно</option>
                  </select>
                  {recFreq && <input type="number" min={2} max={52} value={recCount} onChange={e => setRecCount(Math.max(2, +e.target.value))} style={{ width: 64 }} title="Сколько раз" />}
                </div>
              </div>
              <div className="field"><label>Показать как</label>
                <select value={freeBusy} onChange={e => setFreeBusy(e.target.value as FreeBusy)}>
                  {FB_LIST.map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </div>
              <div className="field"><label>Напоминание</label>
                <select value={reminder} onChange={e => setReminder(e.target.value)}>
                  {REMINDERS.map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </div>
              <div className="field"><label>Место / Категория</label>
                <div className="row" style={{ gap: 6 }}>
                  <input value={location} onChange={e => setLocation(e.target.value)} placeholder="Место" style={{ flex: 1 }} />
                  <input value={catInput} onChange={e => setCatInput(e.target.value)} placeholder="Категория" style={{ flex: 1 }} />
                </div>
              </div>
              <div className="field full">
                <label className="check"><input type="checkbox" checked={priv} onChange={e => setPriv(e.target.checked)} /> Личное событие (скрыть тему от коллег с доступом к календарю)</label>
              </div>
            </div>
          )}
          <div className="field" style={{ marginTop: 12 }}><label>Повестка</label>
            <textarea rows={2} value={body} onChange={e => setBody(e.target.value)} placeholder="Необязательно" />
          </div>
        </section>
      )}
    </Panel>
  )
}
