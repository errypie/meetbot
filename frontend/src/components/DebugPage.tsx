import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { api, type DebugCategory, type DebugItem, type DebugLLM, type DebugList, type DebugRow } from '../api'
import { Loading } from './Loader'
import './debug-page.css'

/* Страница «Отладка»: каждый запрос к модели (что ушло, что пришло, сколько заняло) и каждый выбор
   категории приглашения (какие правила проверялись, что подошло, что спросили у модели и что она ответила). */

type Filter = '' | 'llm' | 'category' | 'error'
const FILTERS: [Filter, string, keyof DebugList['counts']][] = [
  ['', 'Всё', 'all'], ['llm', 'Запросы к модели', 'llm'], ['category', 'Выбор категорий', 'category'], ['error', 'Ошибки', 'error'],
]
const ROLE: Record<string, string> = { system: 'Системный промпт', user: 'Запрос', assistant: 'Ответ модели (из истории)' }
const FIELD: Record<string, string> = { outlook: 'Категория Outlook', organizers: 'Организатор', words: 'Слова в теме и тексте' }
const BY: Record<string, string> = { rules: 'по правилам', model: 'решила модель', none: 'категория не выбрана' }
const SOURCE: Record<string, string> = { triage: 'новое приглашение', test: 'проверка на странице «Категории»' }

const time = (iso: string) => {
  const d = new Date(iso)
  const today = new Date().toDateString() === d.toDateString()
  return (today ? '' : d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }) + ', ') +
    d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}
const ms = (v: number | null) => v == null ? '' : v < 1000 ? v + ' мс' : (v / 1000).toFixed(1).replace('.', ',') + ' с'
const when = (start?: string, end?: string) => {
  if (!start) return ''
  const s = new Date(start), e = end ? new Date(end) : null
  return s.toLocaleString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) +
    (e ? '–' + e.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '')
}

function Copy({ text }: { text: string }) {
  const [done, setDone] = useState(false)
  return <button className="dbg-copy" onClick={() => {
    navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1200) })
  }}>{done ? 'Скопировано' : 'Копировать'}</button>
}

function Block({ title, text, tone, note }: { title: string; text: string; tone?: 'err' | 'answer' | 'system'; note?: ReactNode }) {
  return (
    <div className={'dbg-block' + (tone ? ' ' + tone : '')}>
      <div className="dbg-block-head"><b>{title}</b>{note && <span>{note}</span>}<span className="sp" /><span className="n">{text.length} симв.</span><Copy text={text} /></div>
      <pre>{text || '—'}</pre>
    </div>
  )
}

function LLMView({ d }: { d: DebugLLM }) {
  const params = Object.entries(d.request.params || {})
  const lastUser = d.request.messages.map(m => m.role).lastIndexOf('user')
  return (
    <>
      {d.request.messages.map((m, i) =>
        <Block key={i} title={m.role === 'user' && i < lastUser ? 'Ваша реплика (из истории)' : ROLE[m.role] ?? m.role}
          text={m.content} tone={m.role === 'system' ? 'system' : undefined} />)}
      {d.error ? <Block title="Ошибка" text={d.error} tone="err" /> : <Block title="Ответ модели" text={d.response} tone="answer" />}
      <div className="dbg-facts">
        <span>Модель в запросе: <b>{d.request.model}</b></span>
        {params.map(([k, v]) => <span key={k}>{k}: <b>{JSON.stringify(v)}</b></span>)}
        {d.usage && Object.entries(d.usage).filter(([, v]) => typeof v === 'number').map(([k, v]) => <span key={k}>{k}: <b>{v}</b></span>)}
        <span>Тайм-аут: <b>{d.timeout} с</b></span>
      </div>
      {d.raw && <details className="dbg-raw"><summary>Ответ контура целиком (JSON)</summary><Block title="JSON" text={d.raw} /></details>}
    </>
  )
}

function CategoryView({ d, onOpen }: { d: DebugCategory; onOpen: (id: number) => void }) {
  const r = d.result
  const winner = d.steps.findIndex(st => st.hits.length > 0)
  return (
    <>
      <div className="dbg-card">
        <div className="dbg-meet">
          <b>{d.item.subject || 'Без темы'}</b>
          <span>{when(d.item.start, d.item.end)}</span>
          <span>Организатор: {d.item.organizer_name ? `${d.item.organizer_name} · ${d.item.organizer}` : d.item.organizer || '—'}</span>
          {!!d.item.categories?.length && <span>Категории Outlook: {d.item.categories.join(', ')}</span>}
          <span>Откуда: {SOURCE[d.source] ?? d.source}</span>
        </div>
        <div className={'dbg-result ' + r.by}>
          {r.category ? <><i style={{ background: r.color ?? undefined }} /><b>{r.category}</b></> : <b>Без категории</b>}
          <span>{BY[r.by]}{r.why && r.by === 'rules' ? ': ' + r.why : ''}</span>
        </div>
      </div>

      <h3 className="dbg-h">1. Правила категорий — по порядку, сверху вниз</h3>
      {!d.steps.length && <p className="dbg-muted">Категорий нет — выбирать не из чего.</p>}
      <ol className="dbg-steps">
        {d.steps.map((st, i) => {
          const rules = (['outlook', 'organizers', 'words'] as const).filter(f => st.rules[f].length)
          const state = i === winner ? 'win' : st.hits.length ? 'late' : winner >= 0 && i > winner ? 'skip' : 'miss'
          return (
            <li key={i} className={state}>
              <div className="dbg-step-head">
                <i style={{ background: st.color }} /><b>{st.name || 'Без названия'}</b>
                <span className="tag">{state === 'win' ? 'выбрана — первая подошедшая'
                  : state === 'late' ? 'тоже подошла бы, но выше уже выбрана другая'
                  : state === 'skip' ? 'не проверялась — выше уже выбрана'
                  : rules.length ? 'ни одно правило не подошло' : st.has_prompt ? 'правил нет — выбирает только модель' : 'нет ни правил, ни описания'}</span>
              </div>
              {rules.map(f => (
                <div key={f} className="dbg-rule"><span>{FIELD[f]}:</span>
                  {st.rules[f].map(v => {
                    const hit = st.hits.some(h => h.field === f && h.value.toLowerCase() === v.toLowerCase())
                    return <code key={v} className={hit ? 'hit' : ''} title={hit ? 'совпало' : 'не нашлось'}>{hit ? '✓ ' : ''}{v}</code>
                  })}
                </div>
              ))}
              {st.has_prompt && <div className="dbg-rule"><span>Описание для модели:</span><em>{st.prompt}</em></div>}
            </li>
          )
        })}
      </ol>

      <h3 className="dbg-h">2. Модель</h3>
      {winner >= 0 ? <p className="dbg-muted">Не спрашивали — категорию выбрали правила.</p>
        : d.llm.no_descriptions ? <p className="dbg-muted">Не спрашивали — ни у одной категории нет описания «когда выбирать», модели не из чего выбирать.</p>
        : d.llm.skipped ? <p className="dbg-muted">Не спрашивали — проверка запускалась без модели. Промпт, который ушёл бы:</p>
        : null}
      {d.llm.prompt && winner < 0 && <Block title="Промпт" text={d.llm.prompt} />}
      {d.llm.asked && (d.llm.error ? <Block title="Ошибка модели" text={d.llm.error} tone="err" />
        : <Block title="Ответ модели" text={d.llm.answer ?? ''} tone="answer"
            note={r.by === 'model' ? `→ «${r.category}»` : '→ ни одна категория не подошла или название не совпало'} />)}
      {d.llm.asked && r.by !== 'model' && !d.llm.error &&
        <p className="dbg-muted">Модель должна ответить JSON вида {'{"category": "название"}'}; название сравнивается без учёта регистра и только среди категорий с описанием.</p>}
      {d.llm.log_id && <button className="btn" onClick={() => onOpen(d.llm.log_id!)}>Открыть этот запрос к модели целиком</button>}

      {d.body && <details className="dbg-raw"><summary>Текст приглашения (по нему искались слова)</summary><Block title="Тема и текст" text={d.body} /></details>}
    </>
  )
}

export function DebugPage({ active, onError }: { active: boolean; onError: (e: unknown) => void }) {
  const [filter, setFilter] = useState<Filter>('')
  const [q, setQ] = useState('')
  const [list, setList] = useState<DebugList | null>(null)
  const [more, setMore] = useState<DebugRow[]>([])
  const [end, setEnd] = useState(false)
  const [sel, setSel] = useState<number | null>(null)
  const [item, setItem] = useState<DebugItem | null>(null)
  const [missing, setMissing] = useState(false)
  const [busy, setBusy] = useState(false)
  const fq = useRef({ filter, q })
  fq.current = { filter, q }

  const args = (f: Filter, query: string) => ({ kind: f === 'llm' || f === 'category' ? f : '', status: f === 'error' ? 'error' : '', q: query.trim() })
  const load = useCallback(async () => {
    const { filter: f, q: query } = fq.current
    try {
      const res = await api.debugLog(args(f, query))
      if (fq.current.filter === f && fq.current.q === query) setList(res)
    } catch (e) { onError(e) }
  }, [onError])

  useEffect(() => { setMore([]); setEnd(false); const t = setTimeout(load, q ? 250 : 0); return () => clearTimeout(t) }, [filter, q, load])
  useEffect(() => {
    if (!active) return
    load()
    const t = setInterval(() => { if (!document.hidden) load() }, 4000)
    return () => clearInterval(t)
  }, [active, load])

  const rows = [...(list?.items ?? []), ...more]
  useEffect(() => { if (sel == null && rows.length) setSel(rows[0].id) }, [rows.length, sel])  // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (sel == null) { setItem(null); return }
    let live = true
    setMissing(false)
    api.debugItem(sel).then(r => { if (live) setItem(r) }).catch(() => { if (live) { setItem(null); setMissing(true) } })
    return () => { live = false }
  }, [sel])

  const loadMore = async () => {
    const last = rows[rows.length - 1]
    if (!last) return
    setBusy(true)
    try {
      const res = await api.debugLog({ ...args(filter, q), before: last.id })
      setMore(m => [...m, ...res.items])
      if (res.items.length < 100) setEnd(true)
    } catch (e) { onError(e) } finally { setBusy(false) }
  }
  const toggle = async () => {
    if (!list) return
    try { await api.saveSettings({ debug_log: !list.enabled }); load() } catch (e) { onError(e) }
  }
  const clear = async () => {
    if (!confirm('Очистить журнал отладки? Записи удалятся без возможности восстановить.')) return
    try { await api.debugClear(); setSel(null); setItem(null); setMore([]); load() } catch (e) { onError(e) }
  }

  return (
    <div className="debug-page">
      <div className="dbg-top">
        <h1>Отладка</h1>
        <div className="seg">
          {FILTERS.map(([f, label, key]) => (
            <button key={f} className={filter === f ? 'on' : ''} onClick={() => { setFilter(f); setSel(null) }}>
              {label}{list && <span className="cnt">{list.counts[key]}</span>}
            </button>
          ))}
        </div>
        <input className="dbg-search" type="search" placeholder="Поиск по запросам, ответам, темам" value={q} onChange={e => { setQ(e.target.value); setSel(null) }} />
        <span className="sp" />
        {list && <label className="dbg-switch" title="Записывать запросы к модели и выбор категорий">
          <input type="checkbox" checked={list.enabled} onChange={toggle} /> Записывать
        </label>}
        <button className="btn ghost" onClick={clear} disabled={!list?.counts.all}>Очистить</button>
      </div>
      {list && !list.enabled && <div className="dbg-note">Журнал выключен — новые запросы не записываются. Включите «Записывать», чтобы видеть их здесь.</div>}
      <div className="dbg-body">
        <div className="dbg-list" role="listbox" aria-label="Записи журнала">
          {!list ? <div className="dbg-empty"><Loading inline /></div>
            : !rows.length ? <div className="dbg-empty">{q || filter ? 'Ничего не нашлось.' : 'Пока пусто. Задайте вопрос ассистенту или проверьте категорию — запросы появятся здесь.'}</div>
            : rows.map(r => (
              <button key={r.id} role="option" aria-selected={sel === r.id} className={'dbg-row' + (sel === r.id ? ' on' : '')} onClick={() => setSel(r.id)}>
                <span className={'dbg-kind ' + r.kind + (r.status === 'error' ? ' err' : '')}>{r.status === 'error' ? 'ошибка' : r.kind === 'llm' ? 'модель' : 'категория'}</span>
                <span className="dbg-row-main">
                  <b>{r.purpose}</b>
                  <span>{r.title || '—'}</span>
                </span>
                <span className="dbg-row-meta"><span>{time(r.at)}</span><span>{ms(r.ms)}</span></span>
              </button>
            ))}
          {rows.length >= 100 && !end && <button className="btn dbg-more" onClick={loadMore} disabled={busy}>{busy ? 'Загружаю…' : 'Показать раньше'}</button>}
        </div>
        <div className="dbg-detail">
          {missing ? <div className="dbg-empty">Записи уже нет — журнал хранит последние 1000.</div>
            : !item ? (rows.length ? <div className="dbg-empty"><Loading inline /></div> : null)
            : <>
              <div className="dbg-detail-head">
                <h2>{item.purpose}</h2>
                <span>{time(item.at)}</span>
                {item.ms != null && <span>{ms(item.ms)}</span>}
                {item.model && <span>модель {item.model}</span>}
                <span className={'pill ' + (item.status === 'error' ? 'err' : 'ok')}>{item.status === 'error' ? 'ошибка' : 'успешно'}</span>
              </div>
              {item.kind === 'llm' ? <LLMView d={item.data} /> : <CategoryView d={item.data} onOpen={setSel} />}
            </>}
        </div>
      </div>
    </div>
  )
}
