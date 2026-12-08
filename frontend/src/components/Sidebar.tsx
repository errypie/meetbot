import { useState } from 'react'
import type { Person } from '../api'
import { Avatar } from './People'
import { PersonPicker } from './PersonPicker'
import { MONTHS, WD_SHORT, addDays, sameDay, startOfWeek } from '../time'

export interface Colleague { email: string; name: string; color: string; on: boolean; error?: string | null; mode?: string }

interface Props {
  anchor: Date
  visible: Date[]
  now: Date
  me: string
  fake: boolean
  colleagues: Colleague[]
  bankLayer: boolean
  onPick: (d: Date) => void
  onToggleColleague: (email: string) => void
  onAddColleague: (p: Person) => void
  /** Люди из приглашений — их подсказываем первыми */
  directory: Person[]
  onRemoveColleague: (email: string) => void
  onBankLayer: (on: boolean) => void
}

export function Sidebar(p: Props) {
  const [month, setMonth] = useState(() => new Date(p.anchor.getFullYear(), p.anchor.getMonth(), 1))
  const [adding, setAdding] = useState(false)
  const [shownFor, setShownFor] = useState(p.anchor.getTime())
  if (shownFor !== p.anchor.getTime()) { // при переходе по неделям мини-календарь следует за ней
    setShownFor(p.anchor.getTime())
    setMonth(new Date(p.anchor.getFullYear(), p.anchor.getMonth(), 1))
  }
  const first = startOfWeek(month)
  const cells = Array.from({ length: 42 }, (_, i) => addDays(first, i))
  const rows = cells[35].getMonth() === month.getMonth() ? 6 : 5
  const initials = p.me.split('@')[0].split('.')[0].slice(0, 2).toUpperCase()

  return (
    <aside className="side">
      <div>
        <div className="mm-head">
          <b>{MONTHS[month.getMonth()]} {month.getFullYear()}</b>
          <span>
            <button onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))} aria-label="Предыдущий месяц">‹</button>
            <button onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))} aria-label="Следующий месяц">›</button>
          </span>
        </div>
        <div className="mm">
          {WD_SHORT.map(d => <span key={d} className="h">{d}</span>)}
          {cells.slice(0, rows * 7).map((d, i) => {
            const cls = [d.getMonth() !== month.getMonth() ? 'dim' : i % 7 >= 5 ? 'we' : '',
              p.visible.some(v => sameDay(v, d)) ? 'sel' : '', sameDay(d, p.now) ? 'today' : ''].join(' ')
            return <button key={i} className={cls} onClick={() => p.onPick(d)}><span>{d.getDate()}</span></button>
          })}
        </div>

        <div className="sect">
          <h2>Календари <button title="Добавить календарь коллеги" onClick={() => setAdding(!adding)}>+</button></h2>
          <div className="cal on"><i className="cdot fill" style={{ color: 'var(--primary-c)' }} /><span className="name">Мой календарь</span></div>
          {p.colleagues.map(c => (
            <div key={c.email} className="cal" role="button" tabIndex={0} onClick={() => p.onToggleColleague(c.email)}
              title={c.mode === 'busy' ? 'Видна только занятость' : c.email}>
              <i className={`cdot${c.on ? ' fill' : ''}`} style={{ color: c.color }} />
              <Avatar p={c} size={20} />
              <span className="name">{c.name}{c.on && c.error && <span className="err">{c.error}</span>}</span>
              <button className="x" title="Убрать" onClick={ev => { ev.stopPropagation(); p.onRemoveColleague(c.email) }}>×</button>
            </div>
          ))}
          {adding ? (
            <div className="add-cal">
              <PersonPicker known={p.directory} exclude={[p.me, ...p.colleagues.map(c => c.email)]} placeholder="Фамилия коллеги"
                onPick={x => { p.onAddColleague(x); setAdding(false) }} onCancel={() => setAdding(false)} />
            </div>
          ) : (
            <button className="cal add-link" onClick={() => setAdding(true)}>+ Открыть календарь коллеги</button>
          )}
        </div>

        <div className="sect">
          <h2>Слои</h2>
          <button className="layer" onClick={() => p.onBankLayer(!p.bankLayer)}>
            <span>Общебанковские мероприятия</span>
            <span className={`sw${p.bankLayer ? ' on' : ''}`}><i /></span>
          </button>
        </div>
      </div>

      <div className="me">
        <div className="ava">{initials}</div>
        <div className="who"><b title={p.me}>{p.me || '…'}</b><small>{p.fake ? 'Тестовый календарь' : 'Exchange · синхронизация'}</small></div>
      </div>
    </aside>
  )
}
