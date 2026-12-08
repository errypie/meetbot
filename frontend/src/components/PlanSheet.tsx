import { useEffect, useMemo, useRef, useState } from 'react'
import { api, isBank, type CalEvent, type Invite, type Person, type PersonBusy, type WorkingHours, type RoomList, type Settings, type Slot } from '../api'
import { parseCommand } from '../assistant'
import { DAY, MIN, addDays, hhmm, longDay, overlaps, parseHM, range, startOfDay } from '../time'
import { Spark } from './icons'

export interface PlanPreset {
  text?: string; people?: Person[]; duration?: number; subject?: string; from?: Date; days?: number
  /** Ответ на приглашение с другим временем вместо новой встречи */
  reply?: { invite: Invite; answer: 'tentative' | 'decline' }
}

export interface Draft { subject: string; slot: Slot; people: Person[]; room: string; online: boolean; body: string }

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
const inDayRange = (w: { start: string; end: string }, day: Date) =>
  Date.parse(w.start) < day.getTime() + DAY && Date.parse(w.end) > day.getTime()
const fmtDur = (m: number) => (m % 60 ? `${m} мин` : m === 60 ? '1 час' : `${m / 60} ч`)

export function PlanSheet({ preset, directory, myEvents, myHours, settings, rooms, now, onClose, onSend, onError }: Props) {
  const parsed = useMemo(() => parseCommand(preset.text ?? '', directory, now), []) // eslint-disable-line react-hooks/exhaustive-deps
  const [text, setText] = useState(preset.text ?? '')
  const [duration, setDuration] = useState(preset.duration ?? parsed.duration)
  const [people, setPeople] = useState<Person[]>(preset.people ?? parsed.people)
  const [from, setFrom] = useState<Date>(preset.from ?? parsed.from)
  const [days, setDays] = useState(preset.days ?? parsed.days)
  const [unknown, setUnknown] = useState<string[]>(parsed.unknown)
  const [slots, setSlots] = useState<Slot[] | null>(null)
  const [errors, setErrors] = useState<string[]>([])
  const [sel, setSel] = useState(0)
  const [roomFor, setRoomFor] = useState<Record<string, string>>({})
  const [fb, setFb] = useState<Record<string, PersonBusy>>({})
  const [subject, setSubject] = useState(preset.subject ?? '')
  const [room, setRoom] = useState('')
  const [online, setOnline] = useState(true)
  const [adding, setAdding] = useState(false)
  const [addText, setAddText] = useState('')
  const [loading, setLoading] = useState(false)
  const [body, setBody] = useState('')
  const [sending, setSending] = useState(false)
  const reply = preset.reply
  const inputRef = useRef<HTMLInputElement>(null)

  const allRooms = rooms.flatMap(l => l.rooms)
  const roomName = (email: string) => allRooms.find(r => r.email === email)?.name ?? email
  const color = (email: string) => COLORS[Math.abs([...email].reduce((a, c) => a * 31 + c.charCodeAt(0), 7)) % COLORS.length]

  // поиск окон при любом изменении параметров
  useEffect(() => {
    if (!people.length) { setSlots(null); return }
    let stop = false
    setLoading(true)
    api.slots({ attendees: people.map(p => p.email), duration, from: from.toISOString(), days, count: 3 })
      .then(async r => {
        if (stop) return
        setSlots(r.slots); setSel(0)
        setErrors(r.attendees.filter(a => !a.ok).map(a => `${a.email}: ${a.error ?? 'занятость недоступна'}`))
        if (r.slots.length && allRooms.length) { // первая свободная переговорная для каждого окна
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

  const slot = slots?.[sel]
  const slotDay = slot ? startOfDay(new Date(slot.start)) : null

  // занятость участников в день выбранного окна
  useEffect(() => {
    if (!slotDay || !people.length) return
    api.freebusy(people.map(p => p.email), slotDay, addDays(slotDay, 1)).then(r => setFb(r.people)).catch(onError)
  }, [slotDay?.getTime(), people]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { if (slot) setRoom(roomFor[slot.start] ?? '') }, [slot?.start, roomFor]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    addEventListener('keydown', esc)
    return () => removeEventListener('keydown', esc)
  }, [onClose])

  const run = () => {
    const q = parseCommand(text, directory, now)
    setDuration(q.duration); setFrom(q.from); setDays(q.days); setUnknown(q.unknown)
    if (q.people.length) setPeople(q.people)
    if (!subject && q.people.length) setSubject(`Встреча: ${q.people.map(p => p.name.split(' ')[0]).join(', ')}`)
  }
  const addPerson = () => {
    const v = addText.trim().toLowerCase()
    if (!v) return
    const hit = directory.find(p => p.email.toLowerCase() === v || p.name.toLowerCase().includes(v))
      ?? (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? { email: v, name: v } : null)
    if (hit && !people.some(p => p.email === hit.email)) setPeople([...people, hit])
    setAddText(''); setAdding(false)
  }

  // временная шкала: рабочие часы из настроек
  const hStart = myHours?.start ?? settings?.work_start ?? '09:00', hEnd = myHours?.end ?? settings?.work_end ?? '18:00'
  // шкала шире моего дня, если у участников из других поясов рабочий день сдвинут
  const otherWork = Object.values(fb).flatMap(i => i.work ?? []).filter(w => slotDay && inDayRange(w, slotDay))
  const ws = Math.min(Math.floor(parseHM(hStart) / 60), ...otherWork.map(w => new Date(w.start).getHours()))
  const we = Math.max(Math.ceil(parseHM(hEnd) / 60), ...otherWork.map(w => { const d = new Date(w.end); return d.getHours() + (d.getMinutes() ? 1 : 0) || 24 }))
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
      {slot && <div className="pick" style={{ left: `${pct(Date.parse(slot.start))}%`, width: `${pct(Date.parse(slot.end)) - pct(Date.parse(slot.start))}%` }} />}
    </div>
  )
  // нерабочее время участника: дополнение его рабочих интервалов внутри дня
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

  return (
    <div className="veil" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="sheet" role="dialog" aria-label="Планирование встречи">
        <section>
          <label className="ask big">
            <Spark size={20} />
            <input ref={inputRef} autoFocus value={text} onChange={e => setText(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') run() }}
              placeholder={reply ? `Другое время для «${reply.invite.subject}»: «завтра», «на следующей неделе», «45 минут»`
                : 'Найди 60 минут с Петровой и Волковой на этой неделе'} />
            <span className="kbd">⌘K</span>
            <button className="kbd" onClick={run} title="Найти">↵</button>
          </label>
          <div className="chips">
            <span className="chip-p">⏱
              <select value={duration} onChange={e => setDuration(+e.target.value)}>
                {[...new Set([...DURATIONS, duration])].sort((a, b) => a - b).map(d => <option key={d} value={d}>{fmtDur(d)}</option>)}
              </select>
            </span>
            {people.map(p => (
              <span key={p.email} className="chip-p" title={p.email}>
                <i className="pdot" style={{ background: color(p.email) }} />{p.name}
                <button className="x" onClick={() => setPeople(people.filter(x => x.email !== p.email))} aria-label="Убрать">×</button>
              </span>
            ))}
            {adding ? (
              <span className="chip-p add">
                <input autoFocus list="people-dir" placeholder="имя или почта" value={addText} onChange={e => setAddText(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') addPerson(); if (e.key === 'Escape') { e.stopPropagation(); setAdding(false) } }} onBlur={addPerson} />
                <datalist id="people-dir">{directory.map(p => <option key={p.email} value={p.email}>{p.name}</option>)}</datalist>
              </span>
            ) : <button className="chip-p add" onClick={() => setAdding(true)}>+ участник</button>}
            <span className="chip-p" title={myHours?.source === 'outlook' ? 'Рабочее время участников из Outlook' : 'Рабочее время из настроек'}>
              📅 {myHours?.source === 'outlook' ? 'рабочее время из Outlook' : `${hStart}–${hEnd}`}, {days === 1 ? longDay(from) : `${days} дн. с ${hhmm(from) === '00:00' ? longDay(from) : 'сейчас'}`}</span>
            <span className="chip-p">⦸ без общебанковских</span>
          </div>
          {unknown.length > 0 && <div className="unknown">Не нашёл в справочнике: {unknown.join(', ')} — добавьте почтой через «+ участник».</div>}
          {errors.map(e => <div key={e} className="unknown">{e}</div>)}
        </section>

        <section>
          <h4>Варианты {loading && <span className="loading" style={{ padding: 0, fontWeight: 400 }}>ищу…</span>}</h4>
          {!people.length ? <div className="empty">Добавьте участников — ассистент найдёт общее окно с учётом рабочих часов и общебанковских мероприятий.</div>
            : slots && !slots.length && !loading ? <div className="empty">Общих окон не нашлось. Попробуйте короче встречу или «на следующей неделе».</div>
            : (
              <div className="slots">
                {(slots ?? []).map((s, i) => {
                  const st = new Date(s.start), en = new Date(s.end)
                  return (
                    <button key={s.start} className={`slot${i === sel ? ' sel' : ''}`} onClick={() => setSel(i)}>
                      <span className="d"><span>{longDay(st)}</span>{i === 0 && <span className="best">Лучший</span>}</span>
                      <span className="t">{range(st, en)}</span>
                      <span className="ok">✓ Все свободны</span>
                      {!reply && roomFor[s.start] && <span className="room">🏢 {roomName(roomFor[s.start])}</span>}
                    </button>
                  )
                })}
              </div>
            )}
        </section>

        {slot && slotDay && (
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
                    <i className="pdot" style={{ background: color(p.email) }} /><span>{p.name}</span>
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
            <div className="field"><label>Тема</label><input value={subject} onChange={e => setSubject(e.target.value)} placeholder="О чём встреча" /></div>
            <div className="field"><label>Переговорная</label>
              <select value={room} onChange={e => setRoom(e.target.value)}>
                <option value="">Без переговорной</option>
                {rooms.map(l => (
                  <optgroup key={l.email} label={l.name}>{l.rooms.map(r => <option key={r.email} value={r.email}>{r.name}</option>)}</optgroup>
                ))}
              </select>
            </div>
            <div className="field"><label>Видеосвязь</label>
              <button className="toggle" onClick={() => setOnline(!online)} title="Ссылку Teams EWS не создаёт: место будет «Teams», ссылку добавьте в Outlook">
                Teams <span className={`sw${online ? ' on' : ''}`}><i /></span>
              </button>
            </div>
          </div>
          <div className="field" style={{ marginTop: 14 }}><label>Повестка</label>
            <textarea rows={2} value={body} onChange={e => setBody(e.target.value)} placeholder="Необязательно" />
          </div>
        </section>
        )}
        <section className="foot">
          <span className="note">{slot ? `${longDay(new Date(slot.start))}, ${range(new Date(slot.start), new Date(slot.end))} · ${people.length + 1} участн.` : 'Esc — закрыть'}</span>
          <button className="btn" onClick={onClose}>Отмена</button>
          <button className="btn primary" disabled={!slot || (!reply && !subject.trim()) || sending}
            onClick={() => {
              if (!slot) return
              setSending(true)
              onSend({ subject: subject.trim(), slot, people, room, online, body: body.trim() }).finally(() => setSending(false))
            }}>
            {sending ? 'Отправляю…' : !reply ? 'Отправить приглашение'
              : reply.answer === 'decline' ? 'Отклонить и предложить это время' : 'Предложить это время'}
          </button>
        </section>
      </div>
    </div>
  )
}
