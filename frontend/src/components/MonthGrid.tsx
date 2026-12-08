import { isBank, type CalEvent } from '../api'
import { DAY, WD_SHORT, addDays, hhmm, sameDay, startOfDay, startOfWeek } from '../time'
import type { Overlay } from './WeekGrid'

interface Props {
  anchor: Date
  events: CalEvent[]
  overlays: Overlay[]
  now: Date
  onDay: (d: Date) => void
  onEvent: (e: CalEvent) => void
}

export function monthRange(anchor: Date): [Date, Date] {
  const first = startOfWeek(new Date(anchor.getFullYear(), anchor.getMonth(), 1))
  return [first, addDays(first, 42)]
}

export function MonthGrid({ anchor, events, overlays, now, onDay, onEvent }: Props) {
  const [first] = monthRange(anchor)
  const cells = Array.from({ length: 42 }, (_, i) => addDays(first, i))
  return (
    <main className="cal-main">
      <div className="days" style={{ gridTemplateColumns: 'repeat(7, minmax(0, 1fr))' }}>
        {WD_SHORT.map(d => <div key={d}><small>{d}</small></div>)}
      </div>
      <div className="month">
        {cells.map(d => {
          const ds = startOfDay(d).getTime()
          const myEvs = events.filter(e => Date.parse(e.start) < ds + DAY && Date.parse(e.end) > ds)
            .map(e => ({ e, colColor: e.color ?? undefined, owner: undefined as string | undefined }))
          const colEvs = overlays.flatMap(o => o.events
            .filter(e => Date.parse(e.start) < ds + DAY && Date.parse(e.end) > ds)
            .map(e => ({ e: { ...e, owner: o.email }, colColor: o.color, owner: o.name })))
          const evs = [...myEvs, ...colEvs].sort((a, b) => Date.parse(a.e.start) - Date.parse(b.e.start))
          return (
            <div key={ds} className={`${d.getMonth() !== anchor.getMonth() ? 'dim' : ''} ${sameDay(d, now) ? 'today' : ''}`} onClick={() => onDay(d)}>
              <div className="num"><span>{d.getDate()}</span></div>
              {evs.slice(0, 3).map(({ e, colColor, owner }) => (
                <button key={(e.id ?? '') + (owner ?? '') + e.start}
                  className={`m-ev${isBank(e) ? ' bank' : ''}`}
                  style={colColor && !isBank(e) ? { background: `${colColor}24`, borderLeft: `2px solid ${colColor}` } : undefined}
                  title={owner ? `${owner}: ${e.subject || 'Занят'}` : e.subject}
                  onClick={ev => { ev.stopPropagation(); if (e.id) onEvent(e); else onDay(d) }}>
                  {e.all_day ? '' : `${hhmm(new Date(e.start))} `}{e.subject || (owner ? `${owner}: занят` : '(без темы)')}
                </button>
              ))}
              {evs.length > 3 && <div className="more">ещё {evs.length - 3}</div>}
            </div>
          )
        })}
      </div>
    </main>
  )
}
