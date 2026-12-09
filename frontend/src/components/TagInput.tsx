import { useEffect, useId, useRef, useState } from 'react'

export interface TagSuggestion { value: string; label?: string; hint?: string }

/** Поле-теги: значение — отдельная плашка, рядом сколько встреч оно находит; подсказки при вводе. */
export function TagInput({ values, onChange, label, placeholder, suggestions = [], search, counts, normalize = v => v,
  validate, countTitle = 'встреч за 2 недели' }: {
  values: string[]
  onChange: (v: string[]) => void
  label: string
  placeholder?: string
  /** подсказки, которые фильтруются по набранному тексту */
  suggestions?: TagSuggestion[]
  /** подсказки с сервера, когда набрано хотя бы две буквы */
  search?: (q: string) => Promise<TagSuggestion[]>
  /** сколько встреч находит каждое значение; нет числа — ещё не посчитано */
  counts?: Record<string, number>
  normalize?: (v: string) => string
  /** текст ошибки или null */
  validate?: (v: string) => string | null
  countTitle?: string
}) {
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  const [text, setText] = useState('')
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const [remote, setRemote] = useState<TagSuggestion[]>([])
  const [error, setError] = useState('')
  const has = (v: string) => values.some(x => x.toLowerCase() === v.toLowerCase())

  useEffect(() => {
    const q = text.trim()
    if (!search || q.length < 2) { setRemote([]); return }
    let stale = false
    const t = setTimeout(() => {
      search(q).then(r => { if (!stale) setRemote(r) }).catch(() => { if (!stale) setRemote([]) })
    }, 250)
    return () => { stale = true; clearTimeout(t) }
  }, [text, search])

  const q = text.trim().toLowerCase()
  const seen = new Set<string>()
  const options = [...suggestions.filter(s => !q || s.value.toLowerCase().includes(q) || (s.label ?? '').toLowerCase().includes(q)), ...remote]
    .filter(s => { const k = s.value.toLowerCase(); if (seen.has(k) || has(s.value)) return false; seen.add(k); return true })
    .slice(0, 8)

  const add = (raw: string) => {
    const parts = raw.split(/[,;\n]/).map(x => normalize(x.trim())).filter(Boolean)
    const next = [...values]
    for (const v of parts) {
      const bad = validate?.(v)
      if (bad) { setError(bad); setText(v); return false }
      if (!next.some(x => x.toLowerCase() === v.toLowerCase())) next.push(v)
    }
    setError('')
    if (next.length !== values.length) onChange(next)
    setText('')
    setActive(0)
    return true
  }
  const remove = (v: string) => { onChange(values.filter(x => x !== v)); input.current?.focus() }
  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' && options.length) { e.preventDefault(); setOpen(true); setActive((active + 1) % options.length) }
    else if (e.key === 'ArrowUp' && options.length) { e.preventDefault(); setActive((active - 1 + options.length) % options.length) }
    else if (e.key === 'Enter' || (e.key === 'Tab' && text.trim()) || e.key === ',') {
      if (!text.trim() && e.key !== 'Enter') return
      e.preventDefault()
      if (open && options[active] && (e.key !== ',' || !text.trim())) add(options[active].value)
      else if (text.trim()) add(text)
    } else if (e.key === 'Backspace' && !text && values.length) onChange(values.slice(0, -1))
    else if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false) }
  }

  return (
    <div className={'tags' + (error ? ' invalid' : '')} onClick={() => input.current?.focus()}>
      {values.map(v => {
        const n = counts ? counts[v] ?? 0 : undefined  // нет в подсчёте — правило ничего не нашло
        return <span key={v} className={'tag-chip' + (n === 0 ? ' zero' : '')}
          title={n === undefined ? v : n ? `${v}: ${n} ${countTitle}` : `${v}: ни одной встречи ${countTitle.replace(/^встреч /, '')}`}>
          {v}{n !== undefined && <b>{n}</b>}
          <button type="button" aria-label={`Убрать ${v}`} onClick={e => { e.stopPropagation(); remove(v) }}>×</button>
        </span>
      })}
      <input ref={input} id={id} value={text} aria-label={label} placeholder={values.length ? '' : placeholder}
        role="combobox" aria-expanded={open && options.length > 0} aria-controls={id + '-list'} aria-autocomplete="list"
        onChange={e => { setText(e.target.value); setOpen(true); setActive(0); setError('') }}
        onFocus={() => setOpen(true)}
        onBlur={() => { setTimeout(() => setOpen(false), 120); if (text.trim()) add(text) }}
        onPaste={e => {
          const t = e.clipboardData.getData('text')
          if (/[,;\n]/.test(t)) { e.preventDefault(); add(text + t) }
        }}
        onKeyDown={onKey} />
      {open && options.length > 0 && <ul className="tag-list" id={id + '-list'} role="listbox">
        {options.map((o, i) => <li key={o.value} role="option" aria-selected={i === active} className={i === active ? 'on' : ''}
          onMouseDown={e => { e.preventDefault(); add(o.value) }} onMouseEnter={() => setActive(i)}>
          <span>{o.label ? <>{o.label} <small>{o.value}</small></> : o.value}</span>
          {o.hint && <em>{o.hint}</em>}
        </li>)}
      </ul>}
      {error && <div className="tag-error" role="alert">{error}</div>}
    </div>
  )
}
