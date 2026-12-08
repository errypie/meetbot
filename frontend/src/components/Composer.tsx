import { useEffect, useRef, useState, type RefObject } from 'react'
import { api, type DirectoryPerson, type Person } from '../api'
import { Dots } from './Loader'
import { Avatar } from './People'

/** Человек, выбранный через «/Фамилия»: label — слово, которое осталось в тексте («Лыковым»). */
export interface Mention extends Person { label: string }

type Option = DirectoryPerson & { source?: string }

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/

/** «/Лык» прямо перед курсором: где начинается и что ищем. */
function tokenAt(value: string, caret: number) {
  const m = /(^|\s)\/([^\s/]*)$/.exec(value.slice(0, caret))
  return m ? { start: caret - m[2].length - 1, q: m[2] } : null
}

/** Что оставить в тексте: начатую фамилию дописываем («/Лык» → «Лыков»), падежную форму не трогаем («Лыковым»). */
function labelFor(person: Person, q: string) {
  if (EMAIL.test(q) || q.includes('@')) return person.email
  const head = q.toLowerCase().slice(0, 4)
  const word = (person.name || '').split(/\s+/).find(w => w.toLowerCase().startsWith(head))
  return word && q.length < word.length ? word : q
}

const SOURCE = { contacts: 'мои контакты', outlook: 'Outlook', address: 'адрес' } as Record<string, string>

/**
 * Поле ввода ассистента с упоминаниями: «/Лыков» или «/name@sber.ru» открывает список — сначала мои контакты
 * (с кем уже были встречи), потом адресная книга Outlook. Выбранные люди — чипы над полем, уходят в запрос
 * точными адресами: ассистент проверит их занятость при подборе времени.
 */
export function Composer({ value, onChange, mentions, onMentions, onSubmit, busy, canSend, inputRef, placeholder }: {
  value: string
  onChange: (v: string) => void
  mentions: Mention[]
  onMentions: (m: Mention[]) => void
  onSubmit: () => void
  busy: boolean
  canSend: boolean
  inputRef: RefObject<HTMLTextAreaElement>
  placeholder: string
}) {
  const [token, setToken] = useState<{ start: number; q: string } | null>(null)
  const [items, setItems] = useState<Option[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [active, setActive] = useState(0)
  const seq = useRef(0)

  const sync = () => {
    const el = inputRef.current
    setToken(el && document.activeElement === el ? tokenAt(el.value, el.selectionStart ?? el.value.length) : null)
  }
  useEffect(sync, [value]) // eslint-disable-line react-hooks/exhaustive-deps

  // поиск с задержкой: не на каждую букву; ответ на устаревший запрос отбрасываем
  const q = token?.q ?? ''
  useEffect(() => {
    const id = ++seq.current
    if (q.length < 2) { setItems([]); setLoading(false); setError(''); return }
    setLoading(true)
    const t = setTimeout(() => {
      api.people(q)
        .then(r => { if (id === seq.current) { setItems(r.people); setError(''); setActive(0) } })
        .catch(e => { if (id === seq.current) { setItems([]); setError(e instanceof Error ? e.message : 'Поиск недоступен') } })
        .finally(() => { if (id === seq.current) setLoading(false) })
    }, 200)
    return () => clearTimeout(t)
  }, [q])

  const chosen = new Set(mentions.map(m => m.email.toLowerCase()))
  const typed: Option[] = EMAIL.test(q) && !items.some(i => i.email.toLowerCase() === q.toLowerCase())
    ? [{ email: q, name: q, source: 'address' }] : []
  const options = [...typed, ...items].filter(o => !chosen.has(o.email.toLowerCase()))
  const at = Math.min(active, Math.max(0, options.length - 1))

  const choose = (person: Option) => {
    if (!token) return
    const label = labelFor(person, token.q)
    const end = token.start + 1 + token.q.length
    const pos = token.start + label.length + 1
    onChange(value.slice(0, token.start) + label + ' ' + value.slice(end).replace(/^\s+/, ''))
    onMentions([...mentions, { email: person.email, name: person.name || person.email, label }])
    setToken(null)
    requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.setSelectionRange(pos, pos) })
  }

  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (token && options.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        setActive((at + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); choose(options[at]); return }
    }
    if (token && e.key === 'Escape') { e.preventDefault(); setToken(null); return }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); onSubmit() }
  }

  return <div className="composer">
    {mentions.length > 0 && <div className="mention-chips" aria-label="Участники">
      {mentions.map(m => <span className="mention-chip" key={m.email} title={m.email}>
        <Avatar p={m} size={18} />{m.name}
        <button type="button" aria-label={`Убрать ${m.name}`} onClick={() => onMentions(mentions.filter(x => x !== m))}>×</button>
      </span>)}
    </div>}
    {token && <div className="mention-pop" role="listbox" aria-label="Кого упомянуть">
      {q.length < 2 ? <div className="mention-hint">Начните фамилию или адрес: <b>/Лыков</b>, <b>/name@sber.ru</b></div>
        : !options.length ? <div className={`mention-hint${error ? ' bad' : ''}`}>
          {loading ? <><Dots size={4} count={3} /> Ищу в моих контактах и Outlook…</>
            : error || <>Никого не нашлось. Впишите адрес целиком: <b>/name@sber.ru</b></>}</div>
          : options.map((o, i) => <button type="button" role="option" aria-selected={i === at} key={o.email}
            className={i === at ? 'on' : ''} onMouseDown={e => { e.preventDefault(); choose(o) }} onMouseEnter={() => setActive(i)}>
            <Avatar p={o} size={26} />
            <span className="mention-text"><b>{o.name || o.email}</b><small>{[o.title, o.department].filter(Boolean).join(' · ') || o.email}</small></span>
            <em className={`src ${o.source ?? 'outlook'}`}>{SOURCE[o.source ?? 'outlook']}</em>
          </button>)}
    </div>}
    <form onSubmit={e => { e.preventDefault(); onSubmit() }}>
      <textarea ref={inputRef} rows={1} aria-label="Сообщение ассистенту" maxLength={2000} placeholder={placeholder}
        value={value} onChange={e => onChange(e.target.value)} onKeyDown={onKey}
        onSelect={sync} onFocus={() => requestAnimationFrame(sync)} onBlur={() => setToken(null)} />
      <button type="submit" className="btn primary send" disabled={!canSend} aria-label="Отправить">
        {busy ? <Dots size={4} count={3} /> : '↑'}</button>
    </form>
  </div>
}
