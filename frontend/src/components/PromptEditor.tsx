import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'

/** Редактор промптов и текстов — как в mail-tools: подсветка разметки прямо в поле, текущая строка,
 *  панель оформления, кнопки-переменные, предпросмотр рядом и счётчик символов. */

// `код`, **жирный**, {переменная}
const INLINE_RE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\{[^{}\s]{1,30}\})/g

function paintInline(line: string, vars: Set<string> | null, key = ''): ReactNode[] {
  const out: ReactNode[] = []
  let last = 0
  for (const m of line.matchAll(INLINE_RE)) {
    const i = m.index ?? 0
    if (i > last) out.push(line.slice(last, i))
    const k = key + i
    if (m[3]) {
      const known = !vars || vars.has(m[3].slice(1, -1))
      out.push(<span key={k} className={vars ? (known ? 't-var' : 't-bad') : undefined}
        title={vars && !known ? 'Неизвестная переменная — уйдёт организатору как есть' : undefined}>{m[3]}</span>)
    } else if (m[2]) out.push(<span key={k} className="t-bold">{m[2]}</span>)
    else out.push(<span key={k} className="t-code">{m[1]}</span>)
    last = i + m[0].length
  }
  if (last < line.length) out.push(line.slice(last))
  return out
}

function paintLines(text: string, vars: Set<string> | null, cur: number) {
  let fence = false
  return text.split('\n').map((line, i) => {
    const on = i === cur ? ' cur' : ''
    if (/^\s*```/.test(line)) { fence = !fence; return <div key={i} className={'ln t-fence' + on}>{line}</div> }
    if (fence) return <div key={i} className={'ln t-block' + on}>{line}</div>
    if (/^#{1,6}\s/.test(line)) return <div key={i} className={'ln t-head' + on}>{paintInline(line, vars)}</div>
    if (/^\s*>/.test(line)) return <div key={i} className={'ln t-quote' + on}>{paintInline(line, vars)}</div>
    const list = line.match(/^(\s*)([-*+]|\d+\.)(\s.*)$/)
    if (list) return <div key={i} className={'ln' + on}>{list[1]}<span className="t-mark">{list[2]}</span>{paintInline(list[3], vars)}</div>
    return <div key={i} className={'ln' + on}>{paintInline(line, vars)}</div>
  })
}

function mdInline(text: string): ReactNode[] {
  const out: ReactNode[] = []
  let last = 0
  for (const m of text.matchAll(INLINE_RE)) {
    const i = m.index ?? 0
    if (i > last) out.push(text.slice(last, i))
    if (m[1]) out.push(<code key={i}>{m[1].slice(1, -1)}</code>)
    else if (m[2]) out.push(<strong key={i}>{m[2].slice(2, -2)}</strong>)
    else out.push(<span key={i} className="var">{m[3]}</span>)
    last = i + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

/** Оформленный текст: заголовки, списки, цитаты, код. */
export function Markdown({ text, empty = 'Здесь появится оформленный текст' }: { text: string; empty?: string }) {
  const lines = text.split('\n'), out: ReactNode[] = []
  const isBlock = (l: string) => /^(\s*```|#{1,6}\s|\s*>|\s*([-*+]|\d+\.)\s|\s*$|-{3,}\s*$)/.test(l)
  for (let i = 0; i < lines.length;) {
    const line = lines[i]
    let m: RegExpMatchArray | null
    if (/^\s*```/.test(line)) {
      const code: string[] = []
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i])
      i++
      out.push(<pre key={i}><code>{code.join('\n')}</code></pre>)
    } else if ((m = line.match(/^(#{1,4})#*\s+(.*)$/))) {
      const H = `h${m[1].length + 2}` as 'h3'
      out.push(<H key={i}>{mdInline(m[2])}</H>); i++
    } else if (/^-{3,}\s*$/.test(line)) { out.push(<hr key={i} />); i++ }
    else if (/^\s*>/.test(line)) {
      const parts: string[] = []
      const at = i
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) parts.push(lines[i].replace(/^\s*>\s?/, ''))
      out.push(<blockquote key={at}>{mdInline(parts.join(' '))}</blockquote>)
    } else if ((m = line.match(/^\s*([-*+]|\d+\.)\s/))) {
      const ordered = /\d/.test(m[1]), items: ReactNode[] = []
      const at = i
      for (; i < lines.length && /^\s*([-*+]|\d+\.)\s/.test(lines[i]); i++)
        items.push(<li key={i}>{mdInline(lines[i].replace(/^\s*([-*+]|\d+\.)\s+/, ''))}</li>)
      out.push(ordered ? <ol key={at}>{items}</ol> : <ul key={at}>{items}</ul>)
    } else if (!line.trim()) i++
    else {
      const parts: string[] = []
      const at = i
      for (; i < lines.length && (!parts.length || !isBlock(lines[i])); i++) parts.push(lines[i])
      out.push(<p key={at} style={{ whiteSpace: 'pre-wrap' }}>{mdInline(parts.join('\n'))}</p>)
    }
  }
  return out.length ? <>{out}</> : <div className="blank">{empty}</div>
}

export interface EditorVar { name: string; title: string }

export function PromptEditor({ value, onChange, label, placeholder, limit, vars, preview, previewTitle = 'Как это выглядит',
  storeKey, rows = 8 }: {
  value: string
  onChange: (v: string) => void
  label: string
  placeholder?: string
  limit?: number
  /** кнопки-переменные; заданы — неизвестные {…} подсвечиваются как ошибка */
  vars?: EditorVar[]
  /** свой предпросмотр вместо оформленного текста */
  preview?: (text: string) => ReactNode
  previewTitle?: string
  /** где запомнить, открыт ли предпросмотр */
  storeKey: string
  rows?: number
}) {
  const ta = useRef<HTMLTextAreaElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const [cur, setCur] = useState({ line: 0, col: 0 })
  const [showPreview, setShowPreview] = useState(() => localStorage.getItem(storeKey) !== '0')
  const [side, setSide] = useState(true)  // предпросмотр справа, если места хватает, иначе снизу
  const known = vars ? new Set(vars.map(v => v.name)) : null

  useLayoutEffect(() => {
    const el = box.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => setSide(el.clientWidth >= 720))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  useEffect(() => { localStorage.setItem(storeKey, showPreview ? '1' : '0') }, [storeKey, showPreview])

  const caret = () => {
    const t = ta.current
    if (!t) return
    const before = t.value.slice(0, t.selectionStart).split('\n')
    setCur({ line: before.length - 1, col: before[before.length - 1].length })
  }
  const insert = (text: string) => {
    const t = ta.current
    if (!t) return
    t.focus()
    // execCommand сохраняет Ctrl+Z; если браузер его не умеет — вставляем вручную
    if (!document.execCommand('insertText', false, text)) {
      t.setRangeText(text, t.selectionStart, t.selectionEnd, 'end')
      t.dispatchEvent(new Event('input', { bubbles: true }))
    }
    caret()
  }
  const wrap = (before: string, after: string, sample: string) => {
    const t = ta.current
    if (!t) return
    const s = t.selectionStart, text = t.value.slice(s, t.selectionEnd) || sample
    insert(before + text + after)
    t.setSelectionRange(s + before.length, s + before.length + text.length)
  }
  const eachLine = (fn: (l: string, i: number) => string) => {
    const t = ta.current
    if (!t) return
    const s = t.selectionStart ? t.value.lastIndexOf('\n', t.selectionStart - 1) + 1 : 0
    let e = t.value.indexOf('\n', t.selectionEnd)
    if (e < 0) e = t.value.length
    const text = t.value.slice(s, e).split('\n').map(fn).join('\n')
    t.setSelectionRange(s, e)
    if (text !== t.value.slice(s, e)) insert(text)
    t.setSelectionRange(s, s + text.length)
    caret()
  }
  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const t = e.currentTarget, mod = e.ctrlKey || e.metaKey
    if (mod && e.key.toLowerCase() === 'b') { e.preventDefault(); wrap('**', '**', 'текст') }
    else if (e.key === 'Tab' && !mod) {
      e.preventDefault()
      if (e.shiftKey) eachLine(l => l.replace(/^ {1,2}/, ''))
      else if (t.value.slice(t.selectionStart, t.selectionEnd).includes('\n')) eachLine(l => '  ' + l)
      else insert('  ')
    } else if (e.key === 'Enter' && !mod && !e.shiftKey && t.selectionStart === t.selectionEnd) {
      const pos = t.selectionStart, start = pos ? t.value.lastIndexOf('\n', pos - 1) + 1 : 0, line = t.value.slice(start, pos)
      const m = line.match(/^(\s*)(?:([-*+])|(\d+)\.)(\s+)(.*)$/)
      if (m && !m[5]) { e.preventDefault(); t.setSelectionRange(start, pos); insert('\n') }  // пустой пункт завершает список
      else if (m) { e.preventDefault(); insert('\n' + m[1] + (m[2] || Number(m[3]) + 1 + '.') + m[4]) }
      else if (/^\s+/.test(line)) { e.preventDefault(); insert('\n' + line.match(/^\s+/)![0]) }
    }
  }

  const over = limit !== undefined && value.length > limit
  const tool = (text: string, title: string, fn: () => void) =>
    <button type="button" title={title} onMouseDown={e => e.preventDefault()} onClick={fn}>{text}</button>
  return (
    <div className="pe" ref={box}>
      <div className="pe-tools" role="toolbar" aria-label={'Оформление: ' + label}>
        {tool('Заголовок', 'Заголовок раздела', () => eachLine(l => '## ' + l.replace(/^#+\s*/, '')))}
        {tool('Жирный', 'Ctrl+B', () => wrap('**', '**', 'текст'))}
        {tool('Список', 'Маркированный список', () => eachLine(l => '- ' + l.replace(/^\s*[-*+]\s+/, '')))}
        {tool('1. 2.', 'Нумерованный список', () => eachLine((l, i) => `${i + 1}. ` + l.replace(/^\s*\d+\.\s+/, '')))}
        {tool('Цитата', 'Цитата', () => eachLine(l => '> ' + l))}
        <span className="sep" />
        {tool('Код', 'Код или точное значение', () => wrap('`', '`', 'код'))}
        <span className="gap" />
        <button type="button" className={showPreview ? 'on' : ''} aria-pressed={showPreview}
          onClick={() => setShowPreview(!showPreview)}>Просмотр</button>
      </div>
      {vars && vars.length > 0 && <div className="pe-vars" aria-label="Переменные">
        {vars.map(v => <button key={v.name} type="button" title={v.title} onMouseDown={e => e.preventDefault()}
          onClick={() => insert(`{${v.name}}`)}>{`{${v.name}}`}<small>{v.title}</small></button>)}
      </div>}
      <div className={'pe-split' + (showPreview ? side ? ' side' : ' below' : '')}>
        <div className="pe-scroll" style={{ minHeight: `${rows * 1.65 + 1.4}em` }}>
          <div className="pe-stack">
            <div className="pe-back" aria-hidden="true">{paintLines(value, known, cur.line)}</div>
            <textarea ref={ta} className="pe-input" value={value} spellCheck={false} aria-label={label} placeholder={placeholder}
              onChange={e => { onChange(e.target.value); caret() }}
              onKeyDown={onKey} onKeyUp={caret} onClick={caret} onFocus={caret} onSelect={caret} />
          </div>
        </div>
        {showPreview && <div className="pe-preview" aria-label={previewTitle}>
          <div className="pe-preview-title">{previewTitle}</div>
          {preview ? preview(value) : <Markdown text={value} />}
        </div>}
      </div>
      <div className="pe-foot">
        <span>Стр {cur.line + 1}, стб {cur.col + 1}</span>
        <span className={over ? 'over' : ''}>{value.length}{limit !== undefined && <Fragment> / {limit}</Fragment>} символов</span>
      </div>
    </div>
  )
}
