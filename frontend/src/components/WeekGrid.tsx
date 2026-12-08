import { isBank, isPending, type CalEvent } from '../api'
import { JoinLink } from './JoinLink'
import { DAY, MIN, WD_SHORT, hhmm, range, sameDay, startOfDay, weekday } from '../time'
import { Spark } from './icons'
import { Loading } from './Loader'

export interface Overlay { email: string; name: string; color: string; mode?: string; events: CalEvent[] }

/** В сетке рядом: моя встреча (o = null) или встреча коллеги; with — коллеги, у которых та же встреча, что у меня. */
interface Cell { e: CalEvent; o: Overlay | null; with: Overlay[] }

const same = (a: CalEvent, b: CalEvent) => !!a.subject && a.subject === b.subject && a.start === b.start && a.end === b.end
/** Место без «Jazz», когда рядом и так кнопка Jazz */
const place = (e: CalEvent) => e.online && e.location.endsWith(` · ${e.online.label}`)
  ? e.location.slice(0, -(e.online.label.length + 3)) : e.location === e.online?.label ? '' : e.location
const short = (name: string) => name.split(/\s+/).slice(0, 2).join(' ')

interface Props {
  days: Date[]
  events: CalEvent[]
  overlays: Overlay[]
  hours: [number, number]
  now: Date
  suggest: [number, number] | null
  onEvent: (e: CalEvent) => void
  /** Встреча, открытая в панели справа */
  selected?: string | null
  /** Неделя ещё грузится: поверх сетки — прыгающие точки */
  loading?: boolean
  onSuggest: (start: number, end: number) => void
}

const HOUR = 64

interface Placed<T> { item: T; s: number; e: number; lane: number; lanes: number }

/** Раскладка пересекающихся встреч по дорожкам внутри группы. */
function layout<T>(items: T[], span: (x: T) => [number, number]): Placed<T>[] {
  const sorted = items.map(item => { const [s, e] = span(item); return { item, s, e, lane: 0, lanes: 1 } })
    .sort((a, b) => a.s - b.s || b.e - a.e)
  const out: Placed<T>[] = []
  let group: Placed<T>[] = [], groupEnd = -Infinity, laneEnds: number[] = []
  const flush = () => { const n = laneEnds.length; group.forEach(p => (p.lanes = n)); out.push(...group); group = []; laneEnds = [] }
  for (const p of sorted) {
    if (p.s >= groupEnd) { flush(); groupEnd = -Infinity }
    let lane = laneEnds.findIndex(end => end <= p.s)
    if (lane < 0) { lane = laneEnds.length; laneEnds.push(p.e) } else laneEnds[lane] = p.e
    p.lane = lane
    group.push(p)
    groupEnd = Math.max(groupEnd, p.e)
  }
  flush()
  return out
}

export function WeekGrid({ days, events, overlays, hours, now, suggest, onEvent, onSuggest, selected, loading }: Props) {
  const [h0, h1] = hours
  const cols = `56px repeat(${days.length}, minmax(0, 1fr))`
  const y = (t: number, ds: number) => ((t - ds) / MIN / 60 - h0) * HOUR
  const allDay = (d: Date) => {
    const ds = startOfDay(d).getTime()
    return events.filter(e => e.all_day && Date.parse(e.start) < ds + DAY && Date.parse(e.end) > ds)
  }
  const hasAllDay = days.some(d => allDay(d).length)

  return (
    <main className="cal-main">
      {loading && <div className="grid-loading"><Loading kind="calendar" /></div>}
      <div className="days" style={{ gridTemplateColumns: cols }}>
        <div />
        {days.map(d => (
          <div key={d.getTime()} className={sameDay(d, now) ? 'cur' : ''}>
            <small>{WD_SHORT[weekday(d)]}</small><b>{d.getDate()}</b>
          </div>
        ))}
      </div>
      {hasAllDay && (
        <div className="allday" style={{ gridTemplateColumns: cols }}>
          <div className="lbl">весь день</div>
          {days.map(d => (
            <div key={d.getTime()}>
              {allDay(d).map(e => (
                <button key={(e.id ?? '') + e.start} className="chip" title={e.subject} onClick={() => onEvent(e)}>{e.subject}</button>
              ))}
            </div>
          ))}
        </div>
      )}
      <div className="grid" style={{ gridTemplateColumns: cols }}>
        <div className="axis">
          {Array.from({ length: h1 - h0 }, (_, i) => (
            <div key={i}><span>{String(h0 + i).padStart(2, '0')}:00</span></div>
          ))}
        </div>
        {days.map(d => {
          const ds = startOfDay(d).getTime(), de = ds + DAY
          const lo = ds + h0 * 60 * MIN, hi = ds + h1 * 60 * MIN
          const clip = (s: number, e: number): [number, number] => [Math.max(s, lo), Math.min(e, hi)]
          const inDay = (e: CalEvent) => !e.all_day && Date.parse(e.start) < hi && Date.parse(e.end) > lo
          const cells: Cell[] = events.filter(inDay).map(e => ({ e, o: null, with: [] }))
          // встречи коллег — в общих дорожках со своими, как наложение календарей в Outlook;
          // общая со мной встреча не дублируется, а помечается точкой цвета коллеги
          for (const o of overlays) {
            for (const e of o.events.filter(inDay)) {
              const twin = cells.find(c => (!c.o || c.o.email !== o.email) && same(c.e, e))
              if (twin) twin.with.push(o)
              else cells.push({ e, o, with: [] })
            }
          }
          const placed = layout(cells, c => clip(Date.parse(c.e.start), Date.parse(c.e.end)))
          return (
            <div key={ds} className={`col${sameDay(d, now) ? ' cur' : ''}`} style={{ height: (h1 - h0) * HOUR }}>
              {suggest && suggest[0] >= ds && suggest[0] < de && (
                <button className="ev suggest" style={{ top: y(suggest[0], ds), height: y(suggest[1], ds) - y(suggest[0], ds) - 2, left: 4, right: 14 }}
                  onClick={() => onSuggest(suggest[0], suggest[1])} title="Запланировать в это окно">
                  <Spark />Свободно {range(new Date(suggest[0]), new Date(suggest[1]))} — предложено ассистентом
                </button>
              )}
              {placed.map(({ item: { e, o, with: also }, s, e: en, lane, lanes }) => {
                const top = y(s, ds), h = Math.max(18, y(en, ds) - top - 2)
                const mini = h < 30
                const w = 100 / lanes
                const box = { top, height: h, left: `calc(${lane * w}% + 4px)`, width: `calc(${w}% - ${lanes > 1 ? 6 : 8}px)` }
                const start = new Date(Date.parse(e.start)), end = new Date(Date.parse(e.end))
                if (o) {
                  const open = o.mode === 'full' && !!e.id
                  const tip = `${o.name}: ${e.subject || 'занят'}\n${range(start, end)}${e.location ? `\n${e.location}` : ''}${open ? '' : '\nВидна только занятость'}`
                  const body = <>
                    <b>{e.subject || 'Занят'}</b>
                    {!mini && <small className="who-cal">{short(o.name)}{h > 44 ? ` · ${range(start, end)}` : ''}</small>}
                    {e.online && open && <JoinLink link={e.online} inButton icon={h <= 44} />}
                  </>
                  const style = { ...box, borderLeftColor: o.color, '--oc': o.color } as React.CSSProperties
                  return open
                    ? <button key={`${o.email}${e.id}${e.start}`} className={`ev colleague${mini ? ' mini' : ''}${selected === e.id ? ' sel' : ''}`}
                        style={style} title={tip} onClick={() => onEvent({ ...e, owner: o.email })}>{body}</button>
                    : <div key={`${o.email}${e.start}${lane}`} className={`ev colleague busy-only${mini ? ' mini' : ''}`} style={style} title={tip}>{body}</div>
                }
                const cls = ['ev',
                  isBank(e) ? 'bank' : isPending(e) ? 'pending' : e.free_busy === 'Free' ? 'free-ev' : e.free_busy === 'Tentative' ? 'tent' : '',
                  mini ? 'mini' : '', e.cancelled ? 'cancelled' : '', selected && e.id === selected ? 'sel' : ''].join(' ')
                // цвет категории: полоса слева и лёгкая заливка, как категории в Outlook
                const paint = e.color && !isBank(e) && !isPending(e)
                  ? { borderLeftColor: e.color, background: e.free_busy === 'Tentative' ? undefined : `${e.color}24` } : {}
                return (
                  <button key={(e.id ?? '') + e.start} className={cls} onClick={() => onEvent(e)}
                    title={`${e.subject}\n${range(start, end)}${e.location ? `\n${e.location}` : ''}${e.online ? `\n${e.online.url}` : ''}${also.length ? `\nТакже у: ${also.map(x => x.name).join(', ')}` : ''}`}
                    style={{ ...paint, ...box }}>
                    {also.length > 0 && <span className="also">{also.map(x => <i key={x.email} style={{ background: x.color }} />)}</span>}
                    <b>{e.subject || '(без темы)'}</b>
                    {h > 44 && <small>{range(start, end)}{place(e) ? ` · ${place(e)}` : ''}</small>}
                    {e.online && <JoinLink link={e.online} inButton icon={h <= 30} />}
                    {h > 70 && (isBank(e) || e.category) && <><br /><span className="tag">{isBank(e) ? 'Общебанковское' : e.category}</span></>}
                  </button>
                )
              })}
              {sameDay(d, now) && now.getHours() >= h0 && now.getHours() < h1 && (
                <div className="now" style={{ top: y(now.getTime(), ds) }} title={hhmm(now)}><i /><em /></div>
              )}
            </div>
          )
        })}
      </div>
    </main>
  )
}
