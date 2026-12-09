import { useState } from 'react'
import { photoUrl, type Health, type Person } from '../api'
import { BuildingIco } from './icons'

const missing = new Set<string>()  // у кого фото нет — больше не спрашиваем до перезагрузки

const initials = (p: Person) => {
  const parts = (p.name || p.email.split('@')[0]).replace(/[._-]+/g, ' ').trim().split(/\s+/)
  return ((parts[0]?.[0] ?? '') + (parts[1]?.[0] ?? '')).toUpperCase() || '?'
}
const hue = (s: string) => Math.abs([...s].reduce((a, c) => a * 31 + c.charCodeAt(0), 7)) % 360

/** Фото из Outlook, пока его нет — инициалы на цветном круге. */
export function Avatar({ p, size = 28 }: { p: Person; size?: number }) {
  const key = p.email.toLowerCase()
  // отказ помним по адресу: пока адрес ещё не пришёл, его отказ не должен прятать фото настоящего адреса
  const [failedFor, setFailedFor] = useState<string | null>(null)
  const failed = !key.includes('@') || failedFor === key || missing.has(key)
  const style = { width: size, height: size, fontSize: Math.round(size * 0.38), background: `hsl(${hue(p.email)} 55% 88%)`, color: `hsl(${hue(p.email)} 45% 30%)` }
  return (
    <span className="avatar" style={style} title={p.name ? `${p.name} <${p.email}>` : p.email}>
      {initials(p)}
      {!failed && <img src={photoUrl(p.email)} alt="" loading="lazy"
        onError={() => { missing.add(key); setFailedFor(key) }} />}
    </span>
  )
}

/** Несколько фото внахлёст и «+N». */
export function AvatarStack({ people, max = 5, size = 24 }: { people: Person[]; max?: number; size?: number }) {
  const shown = people.slice(0, max)
  return (
    <span className="ava-stack">
      {shown.map(p => <Avatar key={p.email} p={p} size={size} />)}
      {people.length > max && <span className="avatar more" style={{ width: size, height: size }}>+{people.length - max}</span>}
    </span>
  )
}

export const RESP_TEXT: Record<string, string> = {
  Accept: 'принял', Decline: 'отклонил', Tentative: 'под вопросом', NoResponseReceived: 'нет ответа', Unknown: 'нет ответа', Organizer: 'организатор', '': 'нет ответа',
}
const GROUPS: [string, string][] = [['Decline', 'Отклонили'], ['Tentative', 'Под вопросом'], ['None', 'Нет ответа'], ['Accept', 'Приняли']]
const groupOf = (r?: string) => (r === 'Accept' || r === 'Decline' || r === 'Tentative' ? r : 'None')

/**
 * Участники компактно, как в Outlook: сводка ответов и фото, а сами списки — в раскрывающихся группах.
 * Короткий список (до 6 человек) показывается целиком.
 */
export function PeopleBlock({ required, optional, rooms = [], organizer }: {
  required: Person[]; optional: Person[]; rooms?: Person[]; organizer?: Person | null
}) {
  const all = [...(required ?? []).map(p => ({ p, opt: false })), ...(optional ?? []).map(p => ({ p, opt: true }))]
  const counts: Record<string, number> = {}
  for (const { p } of all) counts[groupOf(p.response)] = (counts[groupOf(p.response)] ?? 0) + 1
  const short = all.length <= 6
  const [open, setOpen] = useState<Record<string, boolean>>({})  // группы закрыты: сводка выше уже говорит главное
  const row = ({ p, opt }: { p: Person; opt: boolean }) => (
    <li key={p.email} className="pp">
      <Avatar p={p} size={24} />
      <span className="nm" title={p.email}>{p.name || p.email}</span>
      <span className={`rs r-${groupOf(p.response)}`}>{[RESP_TEXT[p.response ?? ''] ?? p.response, opt ? 'по желанию' : ''].filter(Boolean).join(', ')}</span>
    </li>
  )
  return (
    <div className="people-block">
      {organizer && (
        <div className="pp org"><Avatar p={organizer} size={28} /><span className="nm">{organizer.name || organizer.email}<small>организатор</small></span></div>
      )}
      {all.length > 0 && (
        <div className="resp-sum">
          <AvatarStack people={all.map(x => x.p)} max={6} />
          <span><b>{all.length}</b> участн.</span>
          {GROUPS.map(([k, t]) => counts[k] ? <span key={k} className={`r-${k}`}><b>{counts[k]}</b> {t.toLowerCase()}</span> : null)}
        </div>
      )}
      {short ? <ul className="pp-list">{all.map(row)}</ul> : GROUPS.filter(([k]) => counts[k]).map(([k, t]) => (
        <details key={k} className="pp-group" open={!!open[k]} onToggle={e => setOpen(o => ({ ...o, [k]: (e.target as HTMLDetailsElement).open }))}>
          <summary><span className={`dot r-${k}`} />{t} <b>{counts[k]}</b></summary>
          <ul className="pp-list">{all.filter(x => groupOf(x.p.response) === k).map(row)}</ul>
        </details>
      ))}
      {rooms.length > 0 && <div className="rooms"><BuildingIco size={13} /> {rooms.map(r => r.name || r.email).join(', ')}</div>}
    </div>
  )
}

/** Кто я и что подключено — один и тот же блок внизу колонки календаря и ассистента. */
export function MeCard({ email, name, fake, health }: { email: string; name?: string; fake: boolean; health?: Health | null }) {
  const ex = health?.exchange, llm = health?.llm
  const exText = fake ? 'Тестовый календарь' : !ex ? 'Exchange · проверка…' : ex.state === 'ok' ? 'Exchange синхронизирован'
    : ex.state === 'connecting' ? 'Exchange · подключение…' : 'Exchange недоступен'
  const exState = fake || ex?.state === 'ok' ? 'ok' : ex?.state === 'connecting' || !ex ? 'warn' : 'err'
  const llmState = !llm ? '' : llm.ready ? 'ok' : llm.reachable ? 'warn' : 'err'
  return (
    <div className="me">
      <Avatar p={{ email: email || '', name: name ?? '' }} size={34} />
      <div className="who">
        <b title={email}>{name || email || '…'}</b>
        <small title={ex?.error ?? undefined}><i className={'sdot ' + exState} />{exText}</small>
        {llm && <small title={llm.error ?? undefined}><i className={'sdot ' + llmState} />GigaCode {llm.ready ? 'подключён' : 'недоступен'}</small>}
      </div>
    </div>
  )
}
