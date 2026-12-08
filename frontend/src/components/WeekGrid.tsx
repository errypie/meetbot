import { useEffect, useRef, useState } from 'react'
import { isBank, isPending, type CalEvent } from '../api'
import { JoinLink } from './JoinLink'
import { DAY, MIN, WD_SHORT, hhmm, range, sameDay, startOfDay, weekday } from '../time'
import { LockIco, Spark } from './icons'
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
  /** Рабочие часы в минутах от начала дня [startMin, endMin] — внерабочее время слегка приглушается, но доступно */
  workHours?: [number, number]
  now: Date
  suggest: [number, number] | null
  onEvent: (e: CalEvent) => void
  onCreateSlot: (start: Date, end: Date) => void
  onMoveEvent: (e: CalEvent, start: Date, end: Date) => void
  /** Встреча, открытая в панели справа */
  selected?: string | null
  /** Неделя ещё грузится: поверх сетки — прыгающие точки */
  loading?: boolean
  hourPx?: number
  onSuggest: (start: number, end: number) => void
}

const SNAP_MIN = 15

interface Placed<T> { item: T; s: number; e: number; lane: number; lanes: number }
interface DragState { e: CalEvent; mode: 'move' | 'resize'; startY: number; origS: number; origE: number; curS: number; curE: number; moved: boolean }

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

export function WeekGrid({ days, events, overlays, hours, workHours, now, suggest, onEvent, onCreateSlot, onMoveEvent, onSuggest, selected, loading, hourPx: HOUR = 64 }: Props) {
  const [h0, h1] = hours
  const cols = `56px repeat(${days.length}, minmax(0, 1fr))`
  const gridRef = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<DragState | null>(null)
  const suppressClick = useRef(false)

  // автопрокрутка к началу рабочего дня (на час раньше, чтобы сразу видеть и утро, и вечер)
  useEffect(() => {
    if (!gridRef.current) return
    const workStartH = workHours ? Math.floor(workHours[0] / 60) : 9
    const targetH = Math.max(h0, Math.min(h1 - 4, workStartH - 1))
    gridRef.current.scrollTop = Math.max(0, (targetH - h0) * HOUR)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // обработка перетаскивания / изменения длительности встречи
  useEffect(() => {
    if (!drag) return
    const onMove = (ev: MouseEvent) => {
      const dy = ev.clientY - drag.startY
      if (!drag.moved && Math.abs(dy) < 6) return
      const dMin = Math.round((dy / HOUR * 60) / SNAP_MIN) * SNAP_MIN
      const dMs = dMin * MIN
      setDrag(prev => {
        if (!prev) return null
        if (prev.mode === 'move') return { ...prev, curS: prev.origS + dMs, curE: prev.origE + dMs, moved: true }
        return { ...prev, curE: Math.max(prev.origS + 15 * MIN, prev.origE + dMs), moved: true }
      })
    }
    const onUp = () => {
      if (drag.moved && (drag.curS !== drag.origS || drag.curE !== drag.origE)) {
        suppressClick.current = true
        setTimeout(() => { suppressClick.current = false }, 50)
        onMoveEvent(drag.e, new Date(drag.curS), new Date(drag.curE))
      }
      setDrag(null)
    }
    addEventListener('mousemove', onMove)
    addEventListener('mouseup', onUp)
    return () => { removeEventListener('mousemove', onMove); removeEventListener('mouseup', onUp) }
  }, [drag, onMoveEvent])

  const y = (t: number, ds: number) => ((t - ds) / MIN / 60 - h0) * HOUR
  const allDay = (d: Date) => {
    const ds = startOfDay(d).getTime()
    return events.filter(e => e.all_day && Date.parse(e.start) < ds + DAY && Date.parse(e.end) > ds)
  }
  const hasAllDay = days.some(d => allDay(d).length)

  const handleColDoubleClick = (ev: React.MouseEvent<HTMLDivElement>, ds: number) => {
    if (ev.target !== ev.currentTarget) return
    const rect = ev.currentTarget.getBoundingClientRect()
    const mins = Math.floor(((ev.clientY - rect.top) / HOUR) * 60 / 30) * 30
    const st = new Date(ds + (h0 * 60 + mins) * MIN)
    const en = new Date(st.getTime() + 60 * MIN)
    onCreateSlot(st, en)
  }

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
      <div className="grid" ref={gridRef} style={{ gridTemplateColumns: cols }}>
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
          for (const o of overlays) {
            for (const e of o.events.filter(inDay)) {
              const twin = cells.find(c => (!c.o || c.o.email !== o.email) && same(c.e, e))
              if (twin) twin.with.push(o)
              else cells.push({ e, o, with: [] })
            }
          }
          const placed = layout(cells, c => {
            const isDragging = !c.o && drag && drag.e.id && drag.e.id === c.e.id
            return clip(isDragging ? drag.curS : Date.parse(c.e.start), isDragging ? drag.curE : Date.parse(c.e.end))
          })
          return (
            <div key={ds} className={`col${sameDay(d, now) ? ' cur' : ''}`} style={{ height: (h1 - h0) * HOUR }}
              title="Двойной клик — создать встречу в это время"
              onDoubleClick={ev => handleColDoubleClick(ev, ds)}>
              {workHours && workHours[0] > h0 * 60 && (
                <div className="off-band" style={{ top: 0, height: ((workHours[0] / 60) - h0) * HOUR }} />
              )}
              {workHours && workHours[1] < h1 * 60 && (
                <div className="off-band" style={{ top: ((workHours[1] / 60) - h0) * HOUR, bottom: 0 }} />
              )}
              {suggest && suggest[0] >= ds && suggest[0] < de && (
                <button className="ev suggest" style={{ top: y(suggest[0], ds), height: y(suggest[1], ds) - y(suggest[0], ds) - 2, left: 4, right: 14 }}
                  onClick={() => onSuggest(suggest[0], suggest[1])} title="Запланировать в это окно">
                  <Spark />Свободно {range(new Date(suggest[0]), new Date(suggest[1]))} — предложено ассистентом
                </button>
              )}
              {placed.map(({ item: { e, o, with: also }, s, e: en, lane, lanes }) => {
                const isDragging = !o && drag && drag.e.id && drag.e.id === e.id
                const top = y(s, ds), h = Math.max(18, y(en, ds) - top - 2)
                const mini = h < 30
                const w = 100 / lanes
                const box = { top, height: h, left: `calc(${lane * w}% + 4px)`, width: `calc(${w}% - ${lanes > 1 ? 6 : 8}px)` }
                const start = new Date(isDragging ? drag.curS : Date.parse(e.start))
                const end = new Date(isDragging ? drag.curE : Date.parse(e.end))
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
                const canDrag = !!e.id && !e.cancelled && (!e.is_meeting || e.my_response === 'Organizer')
                const cls = ['ev',
                  isBank(e) ? 'bank' : isPending(e) ? 'pending' : e.free_busy === 'Free' ? 'free-ev' : e.free_busy === 'Tentative' ? 'tent' : '',
                  mini ? 'mini' : '', e.cancelled ? 'cancelled' : '', selected && e.id === selected ? 'sel' : '',
                  isDragging ? 'dragging' : ''].join(' ')
                const paint = e.color && !isBank(e) && !isPending(e)
                  ? { borderLeftColor: e.color, background: e.free_busy === 'Tentative' ? undefined : `${e.color}24` } : {}
                return (
                  <button key={(e.id ?? '') + e.start} className={cls}
                    onMouseDown={canDrag ? ev => {
                      if (ev.button !== 0 || (ev.target as HTMLElement).closest('a, .resize-h')) return
                      setDrag({ e, mode: 'move', startY: ev.clientY, origS: Date.parse(e.start), origE: Date.parse(e.end), curS: Date.parse(e.start), curE: Date.parse(e.end), moved: false })
                    } : undefined}
                    onClick={() => { if (!suppressClick.current) onEvent(e) }}
                    title={`${e.subject}\n${range(start, end)}${e.location ? `\n${e.location}` : ''}${e.online ? `\n${e.online.url}` : ''}${also.length ? `\nТакже у: ${also.map(x => x.name).join(', ')}` : ''}${canDrag ? '\nПотяните, чтобы перенести время' : ''}`}
                    style={{ ...paint, ...box }}>
                    {also.length > 0 && <span className="also">{also.map(x => <i key={x.email} style={{ background: x.color }} />)}</span>}
                    <b>{e.private && <LockIco size={11} />}{e.subject || '(без темы)'}</b>
                    {h > 44 && <small>{range(start, end)}{place(e) ? ` · ${place(e)}` : ''}</small>}
                    {e.online && <JoinLink link={e.online} inButton icon={h <= 30} />}
                    {h > 70 && (isBank(e) || e.category) && <><br /><span className="tag">{isBank(e) ? 'Общебанковское' : e.category}</span></>}
                    {canDrag && !mini && (
                      <span className="resize-h" onMouseDown={ev => {
                        ev.stopPropagation()
                        setDrag({ e, mode: 'resize', startY: ev.clientY, origS: Date.parse(e.start), origE: Date.parse(e.end), curS: Date.parse(e.start), curE: Date.parse(e.end), moved: false })
                      }} />
                    )}
                  </button>
                )
              })}
              {sameDay(d, now) && now.getHours() >= h0 && now.getHours() < h1 && (
                <div className="now-line" style={{ top: y(now.getTime(), ds) }} title={hhmm(now)}><i /><em /></div>
              )}
            </div>
          )
        })}
      </div>
    </main>
  )
}
