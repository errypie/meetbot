// Разбор команды ассистента и подсказки по приглашениям.
// Пока правилами, без модели: длительность, участники, период. Модель подключим на этапе 2.

import { isBank, type CalEvent, type Invite, type InviteDetail, type Person } from './api'
import { addDays, DAY, MIN, overlaps, shortDay, hhmm, startOfDay, startOfWeek } from './time'

export interface PlanQuery {
  duration: number
  people: Person[]
  from: Date
  days: number
  noBank: boolean
  unknown: string[]
}

const norm = (w: string) => w.toLowerCase().replace(/ё/g, 'е')
/** Склонения: «Петровой», «Петрову» ~ «Петрова»; «Сидоровым» ~ «Сидоров» — общий префикс почти во всё слово. */
function sameName(word: string, part: string) {
  const a = norm(word), b = norm(part)
  if (b.length < 4) return false
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  return i >= Math.max(4, b.length - 2)
}

export function parseCommand(text: string, directory: Person[], now: Date): PlanQuery {
  const t = text.toLowerCase().replace(/ё/g, 'е')
  let duration = 30
  const m = t.match(/(\d+)\s*(мин|м(?![а-я]))/)
  const h = t.match(/(\d+(?:[.,]\d+)?)\s*(час|ч(?![а-я]))/)
  if (m) duration = +m[1]
  else if (h) duration = Math.round(parseFloat(h[1].replace(',', '.')) * 60)
  else if (/полчаса/.test(t)) duration = 30
  else if (/полтора час/.test(t)) duration = 90
  else if (/(^|[^а-я])час[ау]?(?![а-я])/.test(t)) duration = 60  // \b в JS не видит кириллицу
  duration = Math.min(480, Math.max(5, duration))

  let from = now
  let days = 7
  if (/завтра/.test(t)) { from = addDays(startOfDay(now), 1); days = 1 }
  else if (/сегодня/.test(t)) { days = 1 }
  else if (/следующ\w* недел/.test(t)) { from = addDays(startOfWeek(now), 7); days = 5 }
  else if (/эт\w* недел/.test(t)) {
    const end = addDays(startOfWeek(now), 5).getTime()
    days = Math.max(1, Math.ceil((end - now.getTime()) / DAY))
  }

  const people: Person[] = []
  const add = (p: Person) => { if (!people.some(x => x.email === p.email)) people.push(p) }
  for (const e of t.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) ?? []) {
    add(directory.find(p => p.email.toLowerCase() === e) ?? { email: e, name: e })
  }
  const unknown: string[] = []
  const words = text.replace(/[,.;!?«»"]/g, ' ').split(/\s+/).filter(w => /^[А-ЯЁ][а-яё]{3,}/.test(w))
  for (const w of words) {
    const hit = directory.find(p => (p.name || '').split(/\s+/).some(part => sameName(w, part)))
    if (hit) add(hit)
    else if (!/^(Найди|Найти|Поставь|Созвон|Встреча|Сегодня|Завтра|Сделай|Нужно|Нужен|Запланируй)/.test(w)) unknown.push(w)
  }
  return { duration, people, from, days, noBank: true, unknown }
}

/** Все известные люди: участники приглашений и добавленные календари коллег. */
export function buildDirectory(invites: Invite[], extra: Person[], me: string): Person[] {
  const map = new Map<string, Person>()
  const put = (p: Person) => {
    if (!p.email || p.email === me) return
    const old = map.get(p.email)
    if (!old || (!old.name && p.name)) map.set(p.email, { email: p.email, name: p.name || p.email })
  }
  for (const i of invites) {
    put({ email: i.sender, name: i.sender_name })
    ;[...(i.required ?? []), ...(i.optional ?? [])].forEach(put)
  }
  extra.forEach(put)
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru'))
}

export type Advice =
  | { kind: 'accept'; text: string }
  | { kind: 'propose'; text: string; slot?: { start: string; end: string } }
  | { kind: 'decline'; text: string; slot?: { start: string; end: string } }
  | { kind: 'info'; text: string }

/** Совет ассистента по приглашению: пересечения с моими встречами и общебанковскими мероприятиями. */
export function advise(inv: Invite, events: CalEvent[], detail?: InviteDetail): Advice {
  if (inv.kind === 'cancel') return { kind: 'info', text: 'Встречу отменили — уберите её из календаря' }
  if (!inv.start || !inv.end) return { kind: 'info', text: 'Нет времени встречи' }
  const s = Date.parse(inv.start), e = Date.parse(inv.end)
  const bank = events.find(ev => isBank(ev) && overlaps(s, e, Date.parse(ev.start), Date.parse(ev.end)))
  const slot = detail?.free_slots?.[0]
  const slotText = slot ? ` ${shortDay(new Date(slot.start))} ${hhmm(new Date(slot.start))}` : ' другое время'
  if (bank) return { kind: 'decline', text: `Пересекается с «${bank.subject}» — отклонить и предложить${slotText}`, slot }
  if (inv.conflicts === null) return { kind: 'info', text: 'Календарь сейчас недоступен — пересечения неизвестны' }
  if (inv.conflicts.length) {
    return { kind: 'propose', text: `Предложить${slotText}${slot ? ' — все свободны' : ''}`, slot }
  }
  return { kind: 'accept', text: 'Время свободно — принять' }
}

/** Мини-сводка дня для полосы ассистента. */
export function daySummary(events: CalEvent[], invites: Invite[], day: Date, workStart: number, workEnd: number, now: Date) {
  const ds = startOfDay(day).getTime(), de = ds + DAY
  const today = events.filter(e => !e.cancelled && !e.all_day && Date.parse(e.start) < de && Date.parse(e.end) > ds)
  const busy = today.filter(e => e.free_busy !== 'Free')
  let conflicts = 0
  const sorted = busy.map(e => [Date.parse(e.start), Date.parse(e.end)] as [number, number]).sort((a, b) => a[0] - b[0])
  for (let i = 1; i < sorted.length; i++) if (sorted[i][0] < sorted[i - 1][1]) conflicts++
  const open = invites.filter(i => i.status !== 'done' && i.kind === 'request')
  const withConflicts = open.filter(i => i.conflicts?.length).length
  const bankHits = open.filter(i => i.start && i.end && events.some(ev => isBank(ev) &&
    overlaps(Date.parse(i.start!), Date.parse(i.end!), Date.parse(ev.start), Date.parse(ev.end)))).length
  const from = Math.max(now.getTime(), ds)
  let free: [number, number] | null = null
  let cur = Math.max(from, ds + workStart * MIN)
  cur = Math.ceil(cur / (15 * MIN)) * 15 * MIN
  const end = ds + workEnd * MIN
  for (const [s, e] of sorted) {
    if (e <= cur) continue
    if (s - cur >= 30 * MIN) break
    cur = Math.max(cur, e)
  }
  if (end - cur >= 30 * MIN) {
    const next = sorted.find(([s]) => s >= cur)
    free = [cur, Math.min(end, next ? next[0] : end)]
  }
  return { meetings: busy.length, conflicts: conflicts + withConflicts, bankHits, free, invites: open.length }
}
