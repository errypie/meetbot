// Даты в местном поясе браузера. Сервер отдаёт UTC, показываем местное время.

export const MIN = 60_000
export const DAY = 86_400_000

export const MONTHS_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря']
export const MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь']
export const WD_SHORT = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс']
export const WD_LOWER = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс']

export const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate())
export const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours(), d.getMinutes())
/** 0 — понедельник */
export const weekday = (d: Date) => (d.getDay() + 6) % 7
export const startOfWeek = (d: Date) => addDays(startOfDay(d), -weekday(d))
export const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()

export const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
export const range = (s: Date, e: Date) => `${hhmm(s)}–${hhmm(e)}`
/** «ср 10 дек» */
export const shortDay = (d: Date) => `${WD_LOWER[weekday(d)]} ${d.getDate()} ${MONTHS_GEN[d.getMonth()].slice(0, 3)}`
/** «Чт, 10 декабря» */
export const longDay = (d: Date) => `${WD_SHORT[weekday(d)]}, ${d.getDate()} ${MONTHS_GEN[d.getMonth()]}`

export const parseHM = (s: string) => {
  const [h, m] = s.split(':').map(Number)
  return h * 60 + (m || 0)
}

/** «8 – 12 декабря 2026», «29 декабря – 2 января 2027» */
export function periodTitle(first: Date, last: Date): string {
  if (sameDay(first, last)) return `${first.getDate()} ${MONTHS_GEN[first.getMonth()]} ${first.getFullYear()}`
  if (first.getMonth() === last.getMonth())
    return `${first.getDate()} – ${last.getDate()} ${MONTHS_GEN[last.getMonth()]} ${last.getFullYear()}`
  const y = first.getFullYear() === last.getFullYear() ? '' : ` ${first.getFullYear()}`
  return `${first.getDate()} ${MONTHS_GEN[first.getMonth()]}${y} – ${last.getDate()} ${MONTHS_GEN[last.getMonth()]} ${last.getFullYear()}`
}

export const overlaps = (aS: number, aE: number, bS: number, bE: number) => aS < bE && bS < aE

/** Свободные окна в рабочее время дня среди занятых интервалов (мс). */
export function freeWindows(day: Date, busy: [number, number][], workStart: number, workEnd: number, from: number, minMin = 30) {
  const ds = startOfDay(day).getTime()
  let cur = Math.max(ds + workStart * MIN, from)
  const end = ds + workEnd * MIN
  const out: [number, number][] = []
  for (const [s, e] of [...busy].sort((a, b) => a[0] - b[0])) {
    if (e <= cur) continue
    if (s >= end) break
    if (s - cur >= minMin * MIN) out.push([cur, s])
    cur = Math.max(cur, e)
  }
  if (end - cur >= minMin * MIN) out.push([cur, end])
  return out
}
