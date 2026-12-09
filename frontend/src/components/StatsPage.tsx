import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, type StatsDashboard, type StatsMeeting, type StatsPart, type StatsReason } from '../api'
import { Loading } from './Loader'
import './stats-page.css'

/* Страница «Статистика»: встречи с другими людьми за неделю или месяц.
   Записи, где вы один (обед, напоминания, блоки на работу), сервер не считает и показывает строкой «не учтено». */

type Period = 'week' | 'month'
type Filter =
  | { kind: 'category'; value: string | null; label: string }
  | { kind: 'day'; value: string; label: string }
  | { kind: 'hour'; weekday: number; hour: number; label: string }
  | { kind: 'organizer'; value: string; label: string }
  | { kind: 'series'; subject: string; organizer: string; label: string }
  | { kind: 'size' | 'format' | 'response'; value: string; label: string }

const WD = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс']
const WD_LONG = ['понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота', 'воскресенье']
const MONTHS = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь']
const MONTHS_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря']
const NONE_COLOR = '#d0d4dd'  // «без категории» и «неизвестно» — светлее серой категории, чтобы их не путать
const ACCENT = '#0070eb'
const MUTED = '#c4c8d4'
// последовательная шкала одного оттенка: светлее — меньше времени на встречах
const RAMP = ['#b6d5f8', '#84b9f3', '#338ced', '#1b64be', '#0e3d7e']
const REASONS: Record<StatsReason, [string, string, string]> = {
  solo: ['запись, где вы один', 'записи, где вы один', 'записей, где вы один'],
  all_day: ['на весь день', 'на весь день', 'на весь день'],
  free: ['со статусом «Свободен»', 'со статусом «Свободен»', 'со статусом «Свободен»'],
  cancelled: ['отменённая', 'отменённые', 'отменённых'],
  declined: ['отклонённая', 'отклонённые', 'отклонённых'],
}
const PARTS: Record<'size' | 'format' | 'response', { title: string; labels: Record<string, string>; colors: Record<string, string> }> = {
  size: {
    title: 'Сколько людей',
    labels: { '1:1': 'Один на один', '3–5': '3–5 человек', '6–10': '6–10 человек', '11+': 'Больше 10', '?': 'Неизвестно' },
    colors: { '1:1': '#84b9f3', '3–5': '#338ced', '6–10': '#1b64be', '11+': '#0e3d7e', '?': NONE_COLOR },
  },
  format: {
    title: 'Формат',
    labels: { online: 'Онлайн', room: 'Очно', none: 'Место не указано' },
    colors: { online: '#257de0', room: '#00b894', none: NONE_COLOR },
  },
  response: {
    title: 'Мой ответ',
    labels: { organizer: 'Организую я', accepted: 'Принял', tentative: 'Под вопросом', none: 'Не ответил' },
    colors: { organizer: '#257de0', accepted: '#00b894', tentative: '#f47230', none: '#f2a600' },
  },
}

const plural = (n: number, forms: [string, string, string]) => {
  const a = Math.abs(n) % 100, b = a % 10
  return forms[a > 10 && a < 20 ? 2 : b === 1 ? 0 : b >= 2 && b <= 4 ? 1 : 2]
}
const meetingsWord = (n: number) => `${n} ${plural(n, ['встреча', 'встречи', 'встреч'])}`
/** 630 → «10 ч 30 мин» */
export const dur = (m: number) => {
  m = Math.round(m)
  if (!m) return '0'
  const h = Math.floor(m / 60), r = m % 60
  return h ? (r ? `${h} ч ${r} мин` : `${h} ч`) : `${r} мин`
}
/** Крупная длительность: цифры большие, единицы — мельче, чтобы «10 ч 30 мин» не переносилось */
function BigDur({ m }: { m: number }) {
  const h = Math.floor(m / 60), r = Math.round(m % 60)
  if (!m) return <strong>0</strong>
  return <strong aria-label={dur(m)}>{h > 0 && <>{h}<small> ч</small></>}{h > 0 && r > 0 && ' '}{(r > 0 || !h) && <>{r}<small> мин</small></>}</strong>
}
/** Для осей и подписей на столбиках: «10,5 ч» */
const hrs = (m: number) => `${(m / 60).toLocaleString('ru', { maximumFractionDigits: 1 })} ч`
const day = (iso: string) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d) }
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const hm = (s: string) => new Date(s).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' })
const orgKey = (email: string, name: string) => (email || name || '').trim().toLowerCase()
const norm = (s: string) => s.toLowerCase().split(/\s+/).filter(Boolean).join(' ')

function periodTitle(period: Period, start: string, end: string) {
  const a = day(start), b = day(end)
  if (period === 'month') return `${MONTHS[a.getMonth()]} ${a.getFullYear()}`
  if (a.getMonth() === b.getMonth()) return `${a.getDate()} – ${b.getDate()} ${MONTHS_GEN[b.getMonth()]} ${b.getFullYear()}`
  const y = a.getFullYear() === b.getFullYear() ? '' : ' ' + a.getFullYear()
  return `${a.getDate()} ${MONTHS_GEN[a.getMonth()]}${y} – ${b.getDate()} ${MONTHS_GEN[b.getMonth()]} ${b.getFullYear()}`
}
const dayTitle = (s: string) => { const d = day(s); return `${WD[(d.getDay() + 6) % 7]}, ${d.getDate()} ${MONTHS_GEN[d.getMonth()]}` }

function matches(m: StatsMeeting, f: Filter) {
  switch (f.kind) {
    case 'category': return (m.category ?? null) === f.value
    case 'day': return m.start.slice(0, 10) === f.value || iso(new Date(m.start)) === f.value
    case 'hour': {
      const s = new Date(m.start), e = new Date(m.end)
      if ((s.getDay() + 6) % 7 !== f.weekday) return false
      const a = new Date(s); a.setHours(f.hour, 0, 0, 0)
      const b = new Date(a); b.setHours(f.hour + 1)
      return s < b && e > a
    }
    case 'organizer': return !m.mine && orgKey(m.organizer, m.organizer_name) === f.value
    case 'series': return m.recurring && norm(m.subject) === f.subject && orgKey(m.organizer, m.organizer_name) === f.organizer
    case 'size': return m.size === f.value
    case 'format': return m.format === f.value
    case 'response': return m.response === f.value
  }
}
const same = (a: Filter | null, b: Filter) => !!a && a.label === b.label && a.kind === b.kind

/* --- подсказка у отметки графика (наведение и фокус с клавиатуры) --- */
type Tip = { x: number; y: number; node: ReactNode } | null
function useTip() {
  const [tip, setTip] = useState<Tip>(null)
  const bind = useCallback((node: ReactNode) => ({
    onPointerMove: (e: React.PointerEvent) => setTip({ x: e.clientX, y: e.clientY, node }),
    onPointerLeave: () => setTip(null),
    onFocus: (e: React.FocusEvent<HTMLElement>) => {
      const r = e.currentTarget.getBoundingClientRect()
      setTip({ x: r.left + r.width / 2, y: r.top, node })
    },
    onBlur: () => setTip(null),
  }), [])
  const view = tip && <div className="st-tip" role="tooltip"
    style={{ left: Math.min(Math.max(tip.x, 130), window.innerWidth - 130), top: tip.y }}>{tip.node}</div>
  return [view, bind] as const
}
type Bind = ReturnType<typeof useTip>[1]

type Vs = { to: string; same: string; label: string }
/** Изменение к прошлому периоду: стрелка и слово, цвет — лучше или хуже стало (good — куда «лучше»). */
function Delta({ cur, prev, good, vs, unit = 'min', compact = false }: {
  cur: number; prev: number; good: 'up' | 'down' | 'none'; vs: Vs; unit?: 'min' | 'n'; compact?: boolean
}) {
  const d = cur - prev
  if (!cur && !prev) return null
  const v = unit === 'min' ? dur(Math.abs(d)) : String(Math.abs(d))
  const full = d ? `${d > 0 ? 'Больше' : 'Меньше'} на ${v} ${vs.to}` : vs.same.replace(/^к/, 'как')
  if (!d) return compact ? <small className="st-delta" title={full}>=</small> : <span className="st-delta">{full}</span>
  const better = good === 'none' ? '' : (d > 0) === (good === 'up') ? ' good' : ' bad'
  if (compact) return <small className={'st-delta' + better} title={full}><span aria-hidden>{d > 0 ? '▲' : '▼'}</span> {v}</small>
  return <span className={'st-delta' + better}><span aria-hidden>{d > 0 ? '▲' : '▼'}</span> {d > 0 ? 'больше' : 'меньше'} на {v} {vs.to}</span>
}

function Card({ title, sub, children, table, className = '' }: {
  title: string; sub?: ReactNode; children: ReactNode; table?: () => ReactNode; className?: string
}) {
  const [asTable, setAsTable] = useState(false)
  return <section className={'st-card ' + className}>
    <header>
      <div><h2>{title}</h2>{sub && <p>{sub}</p>}</div>
      {table && <button className="st-toggle" aria-pressed={asTable} onClick={() => setAsTable(v => !v)}>{asTable ? 'Графиком' : 'Таблицей'}</button>}
    </header>
    {asTable && table ? <div className="st-table-wrap">{table()}</div> : children}
  </section>
}

/* --- ранжированный список: имя, полоса, значение --- */
function Rank({ rows, bind, filter, onPick }: {
  rows: { key: string; name: string; sub: string; minutes: number; color: string; bar?: string; filter: Filter; tip: ReactNode; extra?: ReactNode }[]
  bind: Bind; filter: Filter | null; onPick: (f: Filter) => void
}) {
  const max = Math.max(1, ...rows.map(r => r.minutes))
  return <ol className="st-rank">
    {rows.map(r => <li key={r.key}>
      <button className={same(filter, r.filter) ? 'on' : ''} aria-pressed={same(filter, r.filter)} onClick={() => onPick(r.filter)} {...bind(r.tip)}>
        <span className="st-rank-name"><i className="st-sw" style={{ background: r.color }} /><span><b>{r.name}</b><small>{r.sub}</small></span></span>
        <span className="st-track"><i style={{ width: `${Math.max(r.minutes ? 1.5 : 0, r.minutes / max * 100)}%`, background: r.bar ?? r.color }} /></span>
        <span className="st-rank-val"><b>{dur(r.minutes)}</b>{r.extra}</span>
      </button>
    </li>)}
  </ol>
}

/* --- по дням: столбики, разделённые по категориям --- */
function DaysChart({ data, color, bind, filter, onPick }: {
  data: StatsDashboard; color: (name: string | null) => string; bind: Bind; filter: Filter | null; onPick: (f: Filter) => void
}) {
  const days = data.days
  const workday = useMemo(() => {
    const c = new Map<number, number>()
    for (const d of days) if (d.work_minutes) c.set(d.work_minutes, (c.get(d.work_minutes) ?? 0) + 1)
    return [...c.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0
  }, [days])
  const peak = Math.max(60, workday, ...days.map(d => d.minutes))
  const step = peak <= 240 ? 60 : peak <= 600 ? 120 : 180
  const top = Math.ceil(peak / step) * step
  const ticks = Array.from({ length: top / step + 1 }, (_, i) => i * step)
  const order = data.categories.map(c => c.name ?? '')
  const maxDay = days.reduce((a, d) => d.minutes > a.minutes ? d : a, days[0])
  const few = days.length <= 7
  const present = data.categories.filter(c => c.minutes)
  return <div className="st-days">
    {present.length > 1 && <ul className="st-legend">
      {present.map(c => <li key={c.name ?? ''}><i style={{ background: color(c.name) }} />{c.name ?? 'Без категории'}</li>)}
    </ul>}
    <div className="st-plot">
      {ticks.map(t => <div key={t} className="st-gridline" style={{ bottom: `${t / top * 100}%` }}><span>{t ? hrs(t) : '0'}</span></div>)}
      {workday > 0 && <div className="st-ref" style={{ bottom: `${workday / top * 100}%` }}><span>рабочий день · {dur(workday)}</span></div>}
      <div className="st-cols" style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}>
        {days.map(d => {
          const f: Filter = { kind: 'day', value: d.date, label: dayTitle(d.date) }
          const label = d.off ? 'отпуск' : d.minutes ? hrs(d.minutes) : ''
          return <button key={d.date} className={'st-col' + (same(filter, f) ? ' on' : '') + (d.date === data.today ? ' today' : '')}
            aria-label={`${dayTitle(d.date)}: ${d.off ? 'отпуск' : dur(d.minutes)}`} aria-pressed={same(filter, f)}
            onClick={() => d.count && onPick(f)}
            {...bind(<>
              <b>{d.off ? 'Отпуск' : dur(d.minutes)}</b><span>{dayTitle(d.date)}{d.count ? ` · ${meetingsWord(d.count)}` : ''}</span>
              {order.filter(k => d.categories[k]).map(k => <span key={k} className="st-tip-row"><i style={{ background: color(k || null) }} /><b>{dur(d.categories[k])}</b> {k || 'Без категории'}</span>)}
              {d.work_minutes > 0 && d.minutes > 0 && <span>{Math.round(d.minutes * 100 / d.work_minutes)}% рабочего дня</span>}
            </>)}>
            <span className="st-stack" style={{ height: `${d.minutes / top * 100}%` }}>
              {order.filter(k => d.categories[k]).map(k => <i key={k} style={{ flexGrow: d.categories[k], background: color(k || null) }} />)}
            </span>
            {label && (few || d === maxDay || d.off) && <b className={'st-cap' + (d.off ? ' off' : '')} style={{ bottom: `calc(${d.minutes / top * 100}% + 4px)` }}>{label}</b>}
          </button>
        })}
      </div>
    </div>
    <div className="st-xaxis" style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}>
      {days.map(d => { const x = day(d.date); return <span key={d.date} className={d.date === data.today ? 'today' : x.getDay() === 1 && !few ? 'monday' : ''}>
        {few ? <>{WD[d.weekday]} <b>{x.getDate()}</b></> : x.getDate()}</span> })}
    </div>
  </div>
}

/* --- когда: день недели × час --- */
function Heatmap({ data, bind, filter, onPick }: { data: StatsDashboard; bind: Bind; filter: Filter | null; onPick: (f: Filter) => void }) {
  const { hours, rows } = data.heatmap
  const max = Math.max(1, ...rows.flatMap(r => r.cells.map(c => c.minutes)))
  const shade = (m: number) => m ? RAMP[Math.min(RAMP.length - 1, Math.floor(m / max * RAMP.length - 1e-9))] : undefined
  return <div className="st-heat-wrap">
    <div className="st-heat" style={{ gridTemplateColumns: `30px repeat(${hours.length}, minmax(0, 1fr))` }}>
      <span />
      {hours.map(h => <span key={h} className="st-hh">{h}</span>)}
      {rows.map(r => <div key={r.weekday} className="st-heat-row" role="group" aria-label={WD_LONG[r.weekday]}>
        <span className="st-hd">{WD[r.weekday]}</span>
        {r.cells.map((c, i) => {
          const h = hours[i]
          const f: Filter = { kind: 'hour', weekday: r.weekday, hour: h, label: `${WD[r.weekday]}, ${h}:00–${h + 1}:00` }
          return <button key={h} className={'st-cell' + (same(filter, f) ? ' on' : '')} style={{ background: shade(c.minutes) }}
            aria-label={`${WD_LONG[r.weekday]}, ${h}:00–${h + 1}:00: ${dur(c.minutes)}`} aria-pressed={same(filter, f)}
            onClick={() => c.count && onPick(f)}
            {...bind(<><b>{dur(c.minutes)}</b><span>{WD_LONG[r.weekday]}, {h}:00–{h + 1}:00</span>
              {c.count > 0 && <span>{meetingsWord(c.count)} за {data.period === 'week' ? 'неделю' : 'месяц'}</span>}</>)} />
        })}
      </div>)}
    </div>
    <div className="st-scale" aria-hidden>
      <span>меньше</span><i style={{ background: 'var(--low)' }} />{RAMP.map(c => <i key={c} style={{ background: c }} />)}<span>больше · до {dur(max)} в час</span>
    </div>
  </div>
}

/* --- тренд по неделям --- */
function Trend({ data, bind, onWeek }: { data: StatsDashboard; bind: Bind; onWeek: (start: string) => void }) {
  const t = data.trend
  const peak = Math.max(60, ...t.map(w => w.minutes))
  const step = peak <= 600 ? 120 : peak <= 1200 ? 240 : 600
  const top = Math.ceil(peak / step) * step
  const past = t.filter(w => !w.future)
  const avg = past.length ? Math.round(past.reduce((a, w) => a + w.minutes, 0) / past.length) : 0
  return <div className="st-trend">
    <div className="st-plot small">
      {Array.from({ length: top / step + 1 }, (_, i) => i * step).map(v =>
        <div key={v} className="st-gridline" style={{ bottom: `${v / top * 100}%` }}><span>{v ? hrs(v) : '0'}</span></div>)}
      <div className="st-cols" style={{ gridTemplateColumns: `repeat(${t.length}, minmax(0, 1fr))` }}>
        {t.map(w => {
          const s = day(w.start), e = new Date(s); e.setDate(e.getDate() + 6)
          const range = periodTitle('week', w.start, iso(e))
          const fill = w.in_period ? (w.future ? '#9dc8f7' : ACCENT) : (w.future ? '#e3e5ec' : MUTED)
          return <button key={w.start} className="st-col" onClick={() => onWeek(w.start)} aria-label={`${range}: ${dur(w.minutes)}`}
            {...bind(<><b>{dur(w.minutes)}</b><span>{range}{w.future ? ' · запланировано' : ''}</span>
              <span>{meetingsWord(w.count)}{w.load_pct !== null ? ` · ${w.load_pct}% рабочего времени` : ''}</span>
              <span>фокус-время {dur(w.focus_minutes)}</span><span className="st-tip-hint">Открыть эту неделю</span></>)}>
            <span className="st-stack" style={{ height: `${w.minutes / top * 100}%` }}><i style={{ flexGrow: 1, background: fill }} /></span>
            {w.in_period && w.minutes > 0 && <b className="st-cap" style={{ bottom: `calc(${w.minutes / top * 100}% + 4px)` }}>{hrs(w.minutes)}</b>}
          </button>
        })}
      </div>
    </div>
    <div className="st-xaxis" style={{ gridTemplateColumns: `repeat(${t.length}, minmax(0, 1fr))` }}>
      {t.map(w => { const s = day(w.start); return <span key={w.start} className={w.in_period ? 'today' : ''}>{s.getDate()}.{String(s.getMonth() + 1).padStart(2, '0')}</span> })}
    </div>
    {avg > 0 && <p className="st-note">В среднем {dur(avg)} в неделю{past.length < t.length ? ' по прошедшим неделям' : ''}. Нажмите на неделю, чтобы открыть её.</p>}
  </div>
}

/* --- части целого: тонкая полоса и строки с цифрами --- */
function Parts({ kind, parts, total, filter, onPick, bind }: {
  kind: 'size' | 'format' | 'response'; parts: StatsPart[]; total: number; filter: Filter | null; onPick: (f: Filter) => void; bind: Bind
}) {
  const meta = PARTS[kind]
  const sum = Math.max(1, parts.reduce((a, p) => a + p.minutes, 0))
  const order = Object.keys(meta.labels)
  const list = [...parts].sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key))
  return <div className="st-parts">
    <h3>{meta.title}</h3>
    <div className="st-seg" role="img" aria-label={list.map(p => `${meta.labels[p.key]}: ${Math.round(p.minutes * 100 / sum)}%`).join(', ')}>
      {list.map(p => <i key={p.key} style={{ flexGrow: p.minutes, background: meta.colors[p.key] }} />)}
    </div>
    <ul>
      {list.map(p => {
        const f: Filter = { kind, value: p.key, label: meta.labels[p.key] }
        return <li key={p.key}><button className={same(filter, f) ? 'on' : ''} aria-pressed={same(filter, f)} onClick={() => onPick(f)}
          {...bind(<><b>{dur(p.minutes)}</b><span>{meta.labels[p.key]} · {meetingsWord(p.count)}</span></>)}>
          <i className="st-sw" style={{ background: meta.colors[p.key] }} />
          <span>{meta.labels[p.key]}</span><small>{p.count}</small><b>{Math.round(p.minutes * 100 / sum)}%</b>
        </button></li>
      })}
    </ul>
    {total > 0 && parts.length === 0 && <p className="st-note">Нет данных</p>}
  </div>
}

/* --- список встреч справа: все за период или выбранные на графике --- */
function MeetingList({ data, filter, onClear, onOpen, color }: {
  data: StatsDashboard; filter: Filter | null; onClear: () => void; onOpen: (id: string) => void; color: (n: string | null) => string
}) {
  const shown = filter ? data.meetings.filter(m => matches(m, filter)) : data.meetings
  const byDay = new Map<string, StatsMeeting[]>()
  for (const m of shown) { const k = iso(new Date(m.start)); byDay.set(k, [...(byDay.get(k) ?? []), m]) }
  const groups = [...byDay.entries()]
  const total = shown.reduce((a, m) => a + m.minutes, 0)
  return <aside className="st-list" aria-label="Встречи периода">
    <header>
      <h2>Встречи <span>{shown.length} · {dur(total)}</span></h2>
      {filter && <button className="st-chip" onClick={onClear} title="Показать все встречи периода">{filter.label}<span aria-hidden>×</span></button>}
    </header>
    <div className="st-list-body">
      {!shown.length && <p className="st-empty">Встреч нет</p>}
      {groups.map(([d, items]) => <section key={d}>
        <h3>{dayTitle(d)}</h3>
        {items.map(m => <button key={(m.id ?? m.subject) + m.start} className="st-mt" disabled={!m.id} onClick={() => m.id && onOpen(m.id)}>
          <time>{hm(m.start)}<small>{hm(m.end)}</small></time>
          <span className="st-mt-main">
            <b>{m.subject}</b>
            <small><i className="st-sw" style={{ background: color(m.category) }} />{m.category ?? 'Без категории'}
              {' · '}{m.mine ? 'организую я' : m.organizer_name}{m.people !== null ? ` · ${m.people + 1} чел.` : ''}{m.recurring ? ' · регулярная' : ''}</small>
          </span>
          <em>{dur(m.minutes)}</em>
        </button>)}
      </section>)}
    </div>
  </aside>
}

export function StatsPage({ active, onError, onOpenEvent }: {
  active: boolean
  onError: (e: unknown) => void
  onOpenEvent: (id: string) => void
}) {
  const [period, setPeriod] = useState<Period>(() => (localStorage.getItem('meetbot.statsPeriod') as Period) || 'week')
  const [anchor, setAnchor] = useState<string>(() => iso(new Date()))
  const [data, setData] = useState<StatsDashboard>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState<Filter | null>(null)
  const [tip, bind] = useTip()
  const loadedAt = useRef(0)
  const seq = useRef(0)

  useEffect(() => { localStorage.setItem('meetbot.statsPeriod', period) }, [period])
  const load = useCallback(() => {
    const n = ++seq.current
    setLoading(true)
    api.stats(period, anchor)
      .then(d => { if (n === seq.current) { setData(d); setError(''); loadedAt.current = Date.now() } })
      .catch(e => { if (n === seq.current) { setError(e instanceof Error ? e.message : String(e)); onError(e) } })
      .finally(() => { if (n === seq.current) setLoading(false) })
  }, [period, anchor, onError])
  // при смене периода — сразу; при возвращении на страницу — если цифрам больше минуты
  useEffect(() => { if (active) load() }, [load])
  useEffect(() => { if (active && Date.now() - loadedAt.current > 60_000) load() }, [active])
  useEffect(() => setFilter(null), [period, anchor])

  const shift = (dir: -1 | 1) => {
    const d = day(anchor)
    if (period === 'week') d.setDate(d.getDate() + 7 * dir)
    else { d.setDate(1); d.setMonth(d.getMonth() + dir) }
    setAnchor(iso(d))
  }
  const today = iso(new Date())
  const isCurrent = !!data && data.start <= today && today <= data.end
  const pick = (f: Filter) => setFilter(cur => same(cur, f) ? null : f)
  const colors = useMemo(() => new Map((data?.categories ?? []).map(c => [c.name ?? '', c.color || NONE_COLOR])), [data])
  const color = useCallback((name: string | null) => (name ? colors.get(name) : undefined) || NONE_COLOR, [colors])
  const vs: Vs = period === 'week' ? { to: 'к прошлой неделе', same: 'как на прошлой неделе', label: 'Прошлая неделя' }
    : { to: 'к прошлому месяцу', same: 'как в прошлом месяце', label: 'Прошлый месяц' }

  const head = <div className="st-top">
    <h1>Статистика встреч</h1>
    <div className="seg" role="group" aria-label="Период">
      {(['week', 'month'] as Period[]).map(p => <button key={p} className={period === p ? 'on' : ''} aria-pressed={period === p} onClick={() => setPeriod(p)}>{p === 'week' ? 'Неделя' : 'Месяц'}</button>)}
    </div>
    <button className="arrow" aria-label={period === 'week' ? 'Предыдущая неделя' : 'Предыдущий месяц'} onClick={() => shift(-1)}>‹</button>
    <button className="arrow" aria-label={period === 'week' ? 'Следующая неделя' : 'Следующий месяц'} onClick={() => shift(1)}>›</button>
    <h2 className="st-period">{data ? periodTitle(data.period, data.start, data.end) : ''}</h2>
    {data && !isCurrent && <button className="btn" onClick={() => setAnchor(today)}>{period === 'week' ? 'Эта неделя' : 'Этот месяц'}</button>}
    {loading && data && <Loading inline kind="calendar" className="st-loading" />}
  </div>

  if (!data) return <div className="stats-page">{head}
    {error ? <div className="st-error" role="alert"><b>Не удалось посчитать статистику.</b> {error} <button className="btn" onClick={load}>Повторить</button></div>
      : <div className="st-first"><Loading kind="calendar" /></div>}
  </div>

  const t = data.totals, p = data.prev.totals
  const load_pct = t.load_pct ?? 0
  const excluded = data.excluded
  const recurringPct = t.minutes ? Math.round(t.recurring_minutes * 100 / t.minutes) : 0
  const solo = excluded.find(x => x.reason === 'solo')

  return <div className="stats-page">
    {head}
    {error && <div className="st-error" role="alert">Показаны прежние цифры: {error}</div>}
    <div className="st-scope">
      <span><b>Учтены встречи с другими людьми.</b>{' '}
        {excluded.length ? <>Не учтено: {excluded.map((x, i) => <span key={x.reason}>{i ? ' · ' : ''}{x.count} {plural(x.count, REASONS[x.reason])}
          {x.reason === 'solo' && x.examples.length ? <> ({x.examples.slice(0, 3).map(e => e.count > 1 ? `${e.subject} ×${e.count}` : e.subject).join(', ')})</> : null}
          {x.minutes ? `, ${dur(x.minutes)}` : ''}</span>)}.</> : 'Личных записей, где вы один, в этом периоде нет.'}</span>
      <details>
        <summary>Как считается</summary>
        <ul>
          <li>Встреча учитывается, если на ней есть кто-то кроме вас: участник или организатор.</li>
          <li>Не учитываются записи, где вы один (обед, напоминания, блоки на работу), встречи на весь день, со статусом «Свободен», отменённые и отклонённые.</li>
          <li>Рабочее время — {data.work.start}–{data.work.end}, {data.work.days.map(d => WD[d].toLowerCase()).join(', ')}; дни отпуска на весь день из него вычитаются.</li>
          <li>Фокус-время — окна от {data.rules.focus_min} минут в рабочее время без встреч. Обед и другие ваши записи «Свободен» от {data.rules.break_min} минут — перерыв, а не фокус.</li>
          <li>«Без перерыва» — следующая встреча начинается меньше чем через {data.rules.gap_min} минут после предыдущей.</li>
          <li>Категории — по правилам со страницы «Категории», как цвета в календаре.</li>
        </ul>
      </details>
    </div>

    <div className={'st-layout' + (loading ? ' stale' : '')}>
      <div className="st-main">
        <div className="st-kpis">
          <div className="st-tile hero">
            <span className="st-label">Время на встречах</span>
            <BigDur m={t.minutes} />
            {t.work_minutes > 0 && <div className="st-meter" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={load_pct} aria-label="Доля рабочего времени на встречах">
              <i className={load_pct >= 70 ? 'hot' : load_pct >= 50 ? 'warm' : ''} style={{ width: `${Math.min(100, load_pct)}%` }} /></div>}
            <span className="st-sub">{t.work_minutes ? <><b>{load_pct}%</b> рабочего времени</> : 'Рабочего времени в периоде нет'} · {meetingsWord(t.count)}
              {isCurrent && t.upcoming_minutes > 0 ? ` · впереди ${dur(t.upcoming_minutes)}` : ''}</span>
            <Delta cur={t.minutes} prev={p.minutes} good="down" vs={vs} />
          </div>
          <div className="st-tile">
            <span className="st-label">Фокус-время</span>
            <strong>{dur(t.focus_minutes)}</strong>
            <span className="st-sub">окна от часа без встреч</span>
            <Delta cur={t.focus_minutes} prev={p.focus_minutes} good="up" vs={vs} />
          </div>
          <div className="st-tile">
            <span className="st-label">Встреч</span>
            <strong>{t.count}</strong>
            <span className="st-sub">в среднем {dur(t.avg_minutes)}</span>
            <Delta cur={t.count} prev={p.count} good="none" vs={vs} unit="n" />
          </div>
          <div className="st-tile">
            <span className="st-label">Без перерыва</span>
            <strong>{t.back_to_back}</strong>
            <span className="st-sub">{plural(t.back_to_back, ['переход', 'перехода', 'переходов'])} встык{t.overlaps ? ` · ${t.overlaps} ${plural(t.overlaps, ['пересечение', 'пересечения', 'пересечений'])}` : ''}</span>
          </div>
          <div className="st-tile">
            <span className="st-label">Регулярные</span>
            <strong>{recurringPct}%</strong>
            <span className="st-sub">{dur(t.recurring_minutes)} из {dur(t.minutes)}</span>
          </div>
          <div className="st-tile">
            <span className="st-label">Вне рабочего времени</span>
            <strong>{dur(t.outside_minutes)}</strong>
            <span className="st-sub">раньше {data.work.start} и позже {data.work.end}</span>
          </div>
          <div className="st-tile">
            <span className="st-label">Организую я</span>
            <strong>{t.organized_count}</strong>
            <span className="st-sub">{t.organized_count ? `${plural(t.organized_count, ['встреча', 'встречи', 'встреч'])} · ${dur(t.organized_minutes)}` : 'своих встреч нет'}</span>
          </div>
        </div>

        {!t.count ? <div className="st-card st-nothing">
          <h2>За {period === 'week' ? 'эту неделю' : 'этот месяц'} встреч с другими людьми нет</h2>
          {solo && <p>Есть только ваши личные записи — их статистика не считает.</p>}
        </div> : <>
          <div className="st-row">
            <Card title="По категориям" sub={`Сколько времени забирает каждая категория и как изменилось ${vs.to}`} className="grow"
              table={() => <table className="st-table"><thead><tr><th>Категория</th><th>Встреч</th><th>Время</th><th>Доля</th><th>{vs.label}</th></tr></thead>
                <tbody>{data.categories.map(c => <tr key={c.name ?? ''}><td>{c.name ?? 'Без категории'}</td><td>{c.count}</td><td>{dur(c.minutes)}</td><td>{c.share_pct}%</td><td>{dur(c.prev_minutes)}</td></tr>)}</tbody></table>}>
              <Rank bind={bind} filter={filter} onPick={pick} rows={data.categories.map(c => ({
                key: c.name ?? '', name: c.name ?? 'Без категории', color: color(c.name), minutes: c.minutes,
                sub: c.count ? `${meetingsWord(c.count)} · ${c.share_pct}%` : 'в этом периоде нет',
                filter: { kind: 'category', value: c.name, label: c.name ?? 'Без категории' },
                tip: <><b>{dur(c.minutes)}</b><span>{c.name ?? 'Без категории'} · {meetingsWord(c.count)}</span><span>{vs.label}: {dur(c.prev_minutes)}</span></>,
                extra: <Delta cur={c.minutes} prev={c.prev_minutes} good="none" vs={vs} compact />,
              }))} />
            </Card>
            <Card title="8 недель" sub="Время на встречах по неделям" className="trend"
              table={() => <table className="st-table"><thead><tr><th>Неделя</th><th>Встреч</th><th>Время</th><th>Нагрузка</th><th>Фокус</th></tr></thead>
                <tbody>{data.trend.map(w => <tr key={w.start}><td>{dayTitle(w.start)}{w.future ? ' (план)' : ''}</td><td>{w.count}</td><td>{dur(w.minutes)}</td><td>{w.load_pct ?? '—'}%</td><td>{dur(w.focus_minutes)}</td></tr>)}</tbody></table>}>
              <Trend data={data} bind={bind} onWeek={s => { setPeriod('week'); setAnchor(s) }} />
            </Card>
          </div>

          <Card title="По дням" sub={period === 'week' ? 'Часы встреч в каждый день, по категориям' : 'Часы встреч в каждый рабочий день месяца, по категориям'}
            table={() => <table className="st-table"><thead><tr><th>День</th><th>Встреч</th><th>Время</th><th>Рабочий день</th>{data.categories.map(c => <th key={c.name ?? ''}>{c.name ?? 'Без категории'}</th>)}</tr></thead>
              <tbody>{data.days.map(d => <tr key={d.date}><td>{dayTitle(d.date)}</td><td>{d.count}</td><td>{d.off ? 'отпуск' : dur(d.minutes)}</td><td>{dur(d.work_minutes)}</td>
                {data.categories.map(c => <td key={c.name ?? ''}>{dur(d.categories[c.name ?? ''] ?? 0)}</td>)}</tr>)}</tbody></table>}>
            <DaysChart data={data} color={color} bind={bind} filter={filter} onPick={pick} />
          </Card>

          <div className="st-row">
            <Card title="Когда проходят встречи" sub="Время на встречах по дням недели и часам — где искать окна для фокуса" className="grow"
              table={() => <table className="st-table"><thead><tr><th />{data.heatmap.hours.map(h => <th key={h}>{h}:00</th>)}</tr></thead>
                <tbody>{data.heatmap.rows.map(r => <tr key={r.weekday}><td>{WD[r.weekday]}</td>{r.cells.map((c, i) => <td key={i}>{c.minutes ? dur(c.minutes) : '—'}</td>)}</tr>)}</tbody></table>}>
              <Heatmap data={data} bind={bind} filter={filter} onPick={pick} />
            </Card>
            <Card title="С кем" sub={t.organized_count ? `Организаторы встреч. Ещё ${meetingsWord(t.organized_count)} на ${dur(t.organized_minutes)} организуете вы` : 'Организаторы встреч, на которые вас позвали'}>
              {data.organizers.length ? <Rank bind={bind} filter={filter} onPick={pick} rows={data.organizers.map(o => {
                const key = orgKey(o.email, o.name)
                return { key, name: o.name, sub: meetingsWord(o.count), minutes: o.minutes, color: ACCENT,
                  filter: { kind: 'organizer', value: key, label: o.name },
                  tip: <><b>{dur(o.minutes)}</b><span>{o.name}{o.email ? ` · ${o.email}` : ''}</span><span>{meetingsWord(o.count)}</span></> }
              })} /> : <p className="st-note">Все встречи периода организуете вы.</p>}
              {data.organizers_more > 0 && <p className="st-note">И ещё {data.organizers_more} {plural(data.organizers_more, ['организатор', 'организатора', 'организаторов'])}</p>}
            </Card>
          </div>

          <div className="st-row">
            <Card title="Регулярные встречи" sub={data.series.length ? `Серии забирают ${recurringPct}% времени на встречах — их проще всего сократить` : undefined} className="grow">
              {data.series.length ? <Rank bind={bind} filter={filter} onPick={pick} rows={data.series.map(x => {
                const subject = norm(x.subject), organizer = data.meetings.find(m => m.recurring && norm(m.subject) === subject)
                const ok = organizer ? orgKey(organizer.organizer, organizer.organizer_name) : ''
                return { key: subject + '|' + ok, name: x.subject, minutes: x.minutes, color: color(x.category), bar: ACCENT,
                  sub: `${x.mine ? 'организую я' : x.organizer_name} · ${x.count} ${plural(x.count, ['раз', 'раза', 'раз'])} · до ${x.people} чел.`,
                  filter: { kind: 'series', subject, organizer: ok, label: x.subject },
                  tip: <><b>{dur(x.minutes)}</b><span>{x.subject}</span><span>{x.count} {plural(x.count, ['раз', 'раза', 'раз'])} по {dur(Math.round(x.minutes / x.count))}</span></> }
              })} /> : <p className="st-note">Регулярных встреч в этом периоде нет.</p>}
              {data.series_more > 0 && <p className="st-note">И ещё {data.series_more} {plural(data.series_more, ['серия', 'серии', 'серий'])}</p>}
            </Card>
            <Card title="Состав встреч" sub="Доли времени на встречах">
              <div className="st-parts-grid">
                <Parts kind="size" parts={data.sizes} total={t.count} filter={filter} onPick={pick} bind={bind} />
                <Parts kind="format" parts={data.formats} total={t.count} filter={filter} onPick={pick} bind={bind} />
                <Parts kind="response" parts={data.responses} total={t.count} filter={filter} onPick={pick} bind={bind} />
              </div>
            </Card>
          </div>
        </>}
      </div>
      <MeetingList data={data} filter={filter} onClear={() => setFilter(null)} onOpen={onOpenEvent} color={color} />
    </div>
    {tip}
  </div>
}
