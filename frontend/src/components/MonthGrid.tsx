import { isBank, type CalEvent } from '../api'
import { DAY, WD_SHORT, addDays, hhmm, sameDay, startOfDay, startOfWeek } from '../time'

interface Props { anchor: Date; events: CalEvent[]; now: Date; onDay: (d: Date) => void }

export function monthRange(anchor: Date): [Date, Date] {
  const first = startOfWeek(new Date(anchor.getFullYear(), anchor.getMonth(), 1))
  return [first, addDays(first, 42)]
}

export function MonthGrid({ anchor, events, now, onDay }: Props) {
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
          const evs = events.filter(e => Date.parse(e.start) < ds + DAY && Date.parse(e.end) > ds)
            .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
          return (
            <div key={ds} className={`${d.getMonth() !== anchor.getMonth() ? 'dim' : ''} ${sameDay(d, now) ? 'today' : ''}`} onClick={() => onDay(d)}>
              <div className="num"><span>{d.getDate()}</span></div>
              {evs.slice(0, 3).map(e => (
                <div key={(e.id ?? '') + e.start} className={`m-ev${isBank(e) ? ' bank' : ''}`} title={e.subject}>
                  {e.all_day ? '' : `${hhmm(new Date(e.start))} `}{e.subject}
                </div>
              ))}
              {evs.length > 3 && <div className="more">ещё {evs.length - 3}</div>}
            </div>
          )
        })}
      </div>
    </main>
  )
}
