import { useEffect, useState } from 'react'

/** Прыгающие точки: волна из пяти точек, у пола приплющиваются, тень под ними дышит. */
export function Dots({ size = 8, count = 5 }: { size?: number; count?: number }) {
  return (
    <span className="dots" style={{ '--d': `${size}px` } as React.CSSProperties} role="progressbar" aria-label="Загрузка">
      {Array.from({ length: count }, (_, i) => (
        <span key={i} className="dot" style={{ '--i': i } as React.CSSProperties}><i /><b /></span>
      ))}
    </span>
  )
}

const PHRASES: Record<string, string[]> = {
  calendar: ['Листаю календарь', 'Спрашиваю Exchange', 'Раскладываю встречи по дорожкам', 'Ищу ссылки Jazz', 'Почти готово'],
  event: ['Открываю встречу', 'Собираю участников', 'Рисую описание как в Outlook', 'Ищу ссылку Jazz'],
  people: ['Ищу в адресной книге', 'Листаю справочник', 'Сверяю фамилии'],
  slots: ['Сверяю расписания', 'Ищу общее окно', 'Двигаю встречи в уме'],
  invites: ['Проверяю почту', 'Разбираю приглашения', 'Сверяю с календарём'],
  default: ['Загружаю', 'Ещё секунду', 'Почти готово'],
}

/** Точки и меняющаяся подпись — чтобы ожидание не казалось зависанием. */
export function Loading({ kind = 'default', inline = false, className = '' }: { kind?: keyof typeof PHRASES; inline?: boolean; className?: string }) {
  const phrases = PHRASES[kind] ?? PHRASES.default
  const [n, setN] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setN(x => x + 1), 1600)
    return () => clearInterval(t)
  }, [])
  return (
    <div className={`loader${inline ? ' inline' : ''} ${className}`}>
      <Dots size={inline ? 6 : 9} count={inline ? 3 : 5} />
      <span key={n} className="loader-text">{phrases[n % phrases.length]}…</span>
    </div>
  )
}

/** Серые «заготовки» строк с бегущим бликом, пока нет содержимого. */
export function Skeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div className="skel" aria-hidden>
      {Array.from({ length: lines }, (_, i) => <span key={i} style={{ width: `${92 - ((i * 23) % 40)}%` }} />)}
    </div>
  )
}
