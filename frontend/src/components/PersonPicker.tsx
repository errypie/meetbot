import { useEffect, useRef, useState } from 'react'
import { api, type DirectoryPerson, type Person } from '../api'
import { Avatar } from './People'
import { Loading } from './Loader'

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
const norm = (s: string) => s.toLowerCase().replace(/ё/g, 'е')
/** Каждое слово запроса — начало слова в имени или почте: «петр ан», «volkova». */
const matches = (p: Person, q: string) => {
  const hay = [...norm(p.name).split(/\s+/), norm(p.email)]
  return norm(q).split(/\s+/).filter(Boolean).every(w => hay.some(h => h.startsWith(w)))
}

/**
 * Выбор человека, как в Outlook: печатаете фамилию — снизу подсказки с фото, должностью и отделом
 * из адресной книги Exchange. Сначала люди, с которыми вы уже встречались, потом остальные.
 * Стрелки — выбор, Enter — добавить, Esc — закрыть. Можно вписать почту целиком.
 */
export function PersonPicker({ known = [], exclude = [], placeholder = 'Фамилия, имя или почта', onPick, onCancel, autoFocus = true }: {
  known?: Person[]
  exclude?: string[]
  placeholder?: string
  onPick: (p: DirectoryPerson) => void
  onCancel?: () => void
  autoFocus?: boolean
}) {
  const [text, setText] = useState('')
  const [remote, setRemote] = useState<DirectoryPerson[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [sel, setSel] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const q = text.trim()
  // список поверх всего: боковая колонка и панель прокручиваются и обрезали бы его
  const [at, setAt] = useState<React.CSSProperties>({})
  useEffect(() => {
    if (!q) return
    const place = () => {
      const r = input.current?.getBoundingClientRect()
      if (!r) return
      const width = Math.max(r.width, 320)
      setAt({ position: 'fixed', top: r.bottom + 4, left: Math.min(r.left, innerWidth - width - 8), width })
    }
    place()
    addEventListener('resize', place)
    addEventListener('scroll', place, true)
    return () => { removeEventListener('resize', place); removeEventListener('scroll', place, true) }
  }, [q])

  useEffect(() => {
    setError('')
    if (q.length < 2 || EMAIL_RE.test(q)) { setRemote([]); setLoading(false); return }
    let stop = false
    setLoading(true)
    const t = setTimeout(() => {
      api.people(q).then(r => { if (!stop) setRemote(r.people) })
        .catch(e => { if (!stop) { setRemote([]); setError(e.message) } })
        .finally(() => { if (!stop) setLoading(false) })
    }, 200)
    return () => { stop = true; clearTimeout(t) }
  }, [q])
  useEffect(() => { setSel(0) }, [q, remote])

  const skip = new Set(exclude.map(e => e.toLowerCase()))
  const seen = new Set<string>()
  const list: DirectoryPerson[] = []
  const put = (p: DirectoryPerson) => {
    const k = p.email.toLowerCase()
    if (skip.has(k)) return
    if (seen.has(k)) { const i = list.findIndex(x => x.email.toLowerCase() === k); if (i >= 0 && !list[i].title) list[i] = { ...list[i], ...p }; return }
    seen.add(k); list.push(p)
  }
  if (q) known.filter(p => matches(p, q)).slice(0, 5).forEach(put)
  remote.forEach(put)
  if (EMAIL_RE.test(q) && !seen.has(q.toLowerCase()) && !skip.has(q.toLowerCase())) list.push({ email: q, name: q })
  const shown = list.slice(0, 10)

  const pick = (p?: DirectoryPerson) => { if (!p) return; onPick(p); setText(''); setRemote([]) }
  return (
    <div className="picker" ref={box}
      onBlur={e => { if (!box.current?.contains(e.relatedTarget as Node) && !text) onCancel?.() }}>
      <input ref={input} autoFocus={autoFocus} value={text} placeholder={placeholder} aria-autocomplete="list"
        onChange={e => setText(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setSel(s => Math.min(s + 1, shown.length - 1)) }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setSel(s => Math.max(s - 1, 0)) }
          else if (e.key === 'Enter') { e.preventDefault(); pick(shown[sel]) }
          else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (text) setText(''); else onCancel?.() }
        }} />
      {q && (
        <ul className="picker-list" role="listbox" style={at}>
          {shown.map((p, i) => (
            <li key={p.email} role="option" aria-selected={i === sel} className={i === sel ? 'on' : ''}
              onMouseEnter={() => setSel(i)} onMouseDown={e => { e.preventDefault(); pick(p) }}>
              <Avatar p={p} size={32} />
              <span className="who"><b>{p.name || p.email}</b>
                <small>{[p.title, p.department].filter(Boolean).join(' · ') || p.email}</small></span>
            </li>
          ))}
          {!shown.length && <li className="hint-row">{loading ? <Loading kind="people" inline /> : error || (q.length < 2 ? 'Ещё букву…' : 'Никого не нашёл')}</li>}
          {shown.length > 0 && loading && <li className="hint-row"><Loading kind="people" inline /></li>}
        </ul>
      )}
    </div>
  )
}
