import { isBank, isPending, type CalEvent } from '../api'
import { JoinLink } from './JoinLink'
import { DAY, MIN, WD_SHORT, hhmm, range, sameDay, startOfDay, weekday } from '../time'
import { Spark } from './icons'

export interface Overlay { email: string; name: string; color: string; events: CalEvent[] }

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

export function WeekGrid({ days, events, overlays, hours, now, suggest, onEvent, onSuggest, selected }: Props) {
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
          const mine = events.filter(e => !e.all_day && Date.parse(e.start) < hi && Date.parse(e.end) > lo)
          const placed = layout(mine, e => clip(Date.parse(e.start), Date.parse(e.end)))
          const other = overlays.flatMap(o => o.events
            .filter(e => !e.all_day && Date.parse(e.start) < hi && Date.parse(e.end) > lo)
            .map(e => ({ o, e })))
          return (
            <div key={ds} className={`col${sameDay(d, now) ? ' cur' : ''}`} style={{ height: (h1 - h0) * HOUR }}>
              {other.map(({ o, e }, i) => {
                const [s, en] = clip(Date.parse(e.start), Date.parse(e.end))
                return (
                  <div key={`o${i}`} className="ev other" title={`${o.name}: ${e.subject || 'занят'}`}
                    style={{ top: y(s, ds), height: Math.max(16, y(en, ds) - y(s, ds) - 2), right: 4, width: 6, padding: 0, borderLeftColor: o.color, background: o.color }} />
                )
              })}
              {suggest && suggest[0] >= ds && suggest[0] < de && (
                <button className="ev suggest" style={{ top: y(suggest[0], ds), height: y(suggest[1], ds) - y(suggest[0], ds) - 2, left: 4, right: 14 }}
                  onClick={() => onSuggest(suggest[0], suggest[1])} title="Запланировать в это окно">
                  <Spark />Свободно {range(new Date(suggest[0]), new Date(suggest[1]))} — предложено ассистентом
                </button>
              )}
              {placed.map(({ item: e, s, e: en, lane, lanes }) => {
                const top = y(s, ds), h = Math.max(18, y(en, ds) - top - 2)
                const mini = h < 30
                const cls = ['ev',
                  isBank(e) ? 'bank' : isPending(e) ? 'pending' : e.free_busy === 'Free' ? 'free-ev' : e.free_busy === 'Tentative' ? 'tent' : '',
                  mini ? 'mini' : '', e.cancelled ? 'cancelled' : '', selected && e.id === selected ? 'sel' : ''].join(' ')
                // цвет категории: полоса слева и лёгкая заливка, как категории в Outlook
                const paint = e.color && !isBank(e) && !isPending(e)
                  ? { borderLeftColor: e.color, background: e.free_busy === 'Tentative' ? undefined : `${e.color}24` } : {}
                const w = 100 / lanes
                const start = new Date(Date.parse(e.start)), end = new Date(Date.parse(e.end))
                return (
                  <button key={(e.id ?? '') + e.start} className={cls} onClick={() => onEvent(e)}
                    title={`${e.subject}\n${range(start, end)}${e.location ? `\n${e.location}` : ''}${e.online ? `\n${e.online.url}` : ''}`}
                    style={{ ...paint, top, height: h, left: `calc(${lane * w}% + 4px)`, width: `calc(${w}% - ${lanes > 1 ? 6 : 8}px - ${other.length ? 8 : 0}px)` }}>
                    <b>{e.subject || '(без темы)'}</b>
                    {h > 44 && <small>{range(start, end)}{e.location && e.location !== e.online?.label ? ` · ${e.location}` : ''}</small>}
                    {e.online && h > 30 && <JoinLink link={e.online} inButton />}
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
