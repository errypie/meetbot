import { useCallback, useEffect, useMemo, useState } from 'react'
import { ApiError, api, type Category, type CategoryItem, type CategoryPreview, type CategoryTest } from '../api'
import { MONTHS_GEN, WD_LOWER, hhmm, range, shortDay, weekday } from '../time'
import { Loading, Skeleton } from './Loader'
import { PromptEditor } from './PromptEditor'
import { TagInput, type TagSuggestion } from './TagInput'
import './categories-page.css'

const FREE: [Category['when_free'], string][] = [
  ['', 'ничего не делать'], ['accept', 'принять'], ['accept_silent', 'принять без ответа'], ['tentative', 'под вопросом'],
]
const BUSY: [Category['when_busy'], string][] = [
  ['', 'ничего не делать'], ['accept_silent', 'принять без ответа'], ['tentative', 'под вопросом'],
  ['decline', 'отклонить'], ['propose', 'отклонить и предложить другое время'],
]
const ANSWER: Record<string, string> = { accept: 'Принять', tentative: 'Под вопросом', decline: 'Отклонить' }
const PALETTE = ['#0070eb', '#5856d6', '#af52de', '#c41e3a', '#ac6300', '#34c759', '#00a3a3', '#8e8e93']
const ORG_RE = /^[^@\s]+@[^@\s]+$|^@[^@\s]+$/
type Tab = 'rules' | 'reply' | 'test' | 'preview'
interface Entry { key: number; data: Category; saved: string | null }

let seq = 0
const entry = (data: Category, saved: boolean): Entry => ({ key: ++seq, data, saved: saved ? JSON.stringify(data) : null })
const blank = (n: number): Category => ({
  name: '', color: PALETTE[n % PALETTE.length], outlook: [], words: [], organizers: [], prompt: '',
  when_free: '', when_busy: '', mode: 'suggest', message: '',
})
const title = (c: Category) => c.name.trim() || 'Без названия'
const keyOf = (it: CategoryItem) => it.invite_id !== null ? 'i' + it.invite_id : 'e' + it.event_id
const summary = (c: Category) => c.mode === 'auto' && (c.when_free || c.when_busy) ? 'отвечает сам'
  : c.when_free || c.when_busy ? 'предлагает ответ' : 'только цвет'
const when = (s: string, e: string) => `${shortDay(new Date(s))}, ${range(new Date(s), new Date(e))}`
const longWhen = (s: string, e: string) => {
  const a = new Date(s)
  return `${WD_LOWER[weekday(a)]} ${a.getDate()} ${MONTHS_GEN[a.getMonth()]}, ${hhmm(a)}–${hhmm(new Date(e))}`
}
const plural = (n: number, one: string, few: string, many: string) => {
  const m10 = n % 10, m100 = n % 100
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many
}

/** Комментарий организатору с подставленными переменными — так же, как это делает сервер. */
function renderMessage(text: string, it: CategoryItem | undefined, proposed: { start: string; end: string } | null) {
  const who = it?.organizer_name || it?.organizer || 'Петрова Анна'
  const parts = who.split(/\s+/)
  const values: Record<string, string> = {
    'организатор': who, 'имя': parts.length >= 2 && !who.includes('@') ? parts[1] : who,
    'тема': it?.subject ?? 'Тема встречи', 'когда': it ? longWhen(it.start, it.end) : 'чт 10 декабря, 16:30–17:30',
    'новое_время': proposed ? longWhen(proposed.start, proposed.end) : '',
  }
  return text.replace(/\{([^{}\s]{1,30})\}/g, (m, k: string) => values[k] ?? m)
    .replace(/ +([,.!?:;])/g, '$1').replace(/[ \t]{2,}/g, ' ').trim()
}

export function CategoriesPage({ active, autoReply, onError, onReport, onSaved, onDirty }: {
  active: boolean
  autoReply: boolean
  onError: (e: unknown) => void
  onReport: (text: string) => void
  onSaved: () => void
  onDirty: (dirty: boolean) => void
}) {
  const [entries, setEntries] = useState<Entry[]>()
  const [savedKeys, setSavedKeys] = useState<number[]>([])
  const [sel, setSel] = useState<number | null>(null)
  const [tab, setTab] = useState<Tab>('rules')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [state, setState] = useState('')
  const [preview, setPreview] = useState<CategoryPreview | null>(null)
  const [previewError, setPreviewError] = useState('')
  const [drag, setDrag] = useState<{ key: number; over: number | null; after: boolean } | null>(null)
  const [wide, setWide] = useState(() => window.innerWidth >= 1280)
  const [testKey, setTestKey] = useState('')  // встреча на вкладке «Проверка»

  const load = useCallback(() => api.categories().then(r => {
    const list = r.categories.map(c => entry(c, true))
    setEntries(list)
    setSavedKeys(list.map(e => e.key))
    setSel(s => list.some(e => e.key === s) ? s : list[0]?.key ?? null)
  }).catch(onError), [onError])
  useEffect(() => { load() }, [load])
  useEffect(() => {
    const r = () => setWide(window.innerWidth >= 1280)
    addEventListener('resize', r)
    return () => removeEventListener('resize', r)
  }, [])
  useEffect(() => { if (wide && tab === 'preview') setTab('rules') }, [wide, tab])

  const list = useMemo(() => entries?.map(e => e.data) ?? [], [entries])
  const index = entries?.findIndex(e => e.key === sel) ?? -1
  const cur = index >= 0 ? entries![index] : null
  const changed = entries?.filter(e => e.saved !== JSON.stringify(e.data)) ?? []
  const removed = savedKeys.filter(k => !entries?.some(e => e.key === k)).length
  const reordered = !!entries && savedKeys.filter(k => entries.some(e => e.key === k)).join() !==
    entries.filter(e => e.saved !== null).map(e => e.key).join()
  const dirty = changed.length > 0 || removed > 0 || reordered
  useEffect(() => { onDirty(dirty) }, [dirty, onDirty])
  useEffect(() => {
    if (!dirty) return
    const guard = (e: BeforeUnloadEvent) => { e.preventDefault() }
    addEventListener('beforeunload', guard)
    return () => removeEventListener('beforeunload', guard)
  }, [dirty])

  // живой предпросмотр: какие встречи попадут в категории черновика
  const draftKey = JSON.stringify(list)
  useEffect(() => {
    if (!entries || !active) return
    let stale = false
    const t = setTimeout(() => {
      api.categoryPreview(list).then(r => { if (!stale) { setPreview(r); setPreviewError('') } })
        .catch(e => { if (!stale) setPreviewError(e instanceof Error ? e.message : String(e)) })
    }, 350)
    return () => { stale = true; clearTimeout(t) }
  }, [draftKey, active]) // eslint-disable-line react-hooks/exhaustive-deps

  const set = (patch: Partial<Category>) => {
    if (!cur) return
    setEntries(entries!.map(e => e.key === cur.key ? { ...e, data: { ...e.data, ...patch } } : e))
    setState('')
  }
  const add = () => {
    const e = entry(blank(entries!.length), false)
    setEntries([...entries!, e]); setSel(e.key); setTab('rules')
    setTimeout(() => document.querySelector<HTMLInputElement>('.cp-name')?.focus(), 0)
  }
  const remove = () => {
    if (!cur) return
    if (!window.confirm(`Удалить категорию «${title(cur.data)}»? Она пропадёт после сохранения.`)) return
    const next = entries!.filter(e => e.key !== cur.key)
    setEntries(next); setSel(next[Math.max(0, index - 1)]?.key ?? null)
  }
  const move = (key: number, to: number) => {
    const from = entries!.findIndex(e => e.key === key)
    if (from < 0 || to < 0 || to > entries!.length) return
    const next = [...entries!]
    const [it] = next.splice(from, 1)
    next.splice(to > from ? to - 1 : to, 0, it)
    setEntries(next)
  }
  const save = async (retriage: boolean) => {
    if (!entries) return
    setBusy(true); setError('')
    try {
      const r = await api.saveCategories(list)
      const next = entries.map((e, i) => ({ ...e, data: r.categories[i], saved: JSON.stringify(r.categories[i]) }))
      setEntries(next); setSavedKeys(next.map(e => e.key))
      let text = 'Сохранено в ' + hhmm(new Date())
      if (retriage) {
        const t = await api.triage()
        text += ` · разобрано приглашений: ${t.updated}, отправлено ответов: ${t.sent}`
      }
      setState(text); onReport(retriage ? 'Категории сохранены, приглашения разобраны заново' : 'Категории сохранены')
      onSaved()
    } catch (e) {
      const msg = e instanceof ApiError || e instanceof Error ? e.message : String(e)
      setError(msg)
      // ошибка про конкретную категорию — сразу показываем её
      const bad = entries.find(x => x.data.name && msg.includes(`«${x.data.name}»`))
      if (bad) { setSel(bad.key); setTab(/комментари/.test(msg) ? 'reply' : 'rules') }
    } finally { setBusy(false) }
  }
  const revert = () => {
    if (window.confirm('Вернуть сохранённые категории? Несохранённые правки пропадут.')) { setError(''); load() }
  }
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); if (!busy) save(false) }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  })

  if (!entries) return <div className="cats-page"><div className="cp-loading"><Loading /><Skeleton lines={8} /></div></div>

  const items = preview?.items ?? []
  const mine = items.filter(it => it.category === index)
  const taken = items.filter(it => it.category !== index && it.also.some(a => a.index === index))
  const unsorted = items.filter(it => it.category === null)
  const counts = preview?.counts[index]
  const countOf = (i: number) => items.filter(it => it.category === i).length
  const sample = mine.find(it => it.kind === 'invite') ?? mine[0] ?? items.find(it => it.kind === 'invite')

  const state_ = error ? '' : dirty
    ? 'Не сохранено: ' + [changed.length && `${changed.length} ${plural(changed.length, 'категория', 'категории', 'категорий')}`,
      removed && `удалено ${removed}`, reordered && 'порядок'].filter(Boolean).join(', ')
    : state

  const previewList = <PreviewColumn cat={cur?.data ?? null} index={index} mine={mine} taken={taken} unsorted={unsorted}
    list={list} total={items.length} loading={!preview && !previewError} error={previewError} days={preview?.days ?? 14}
    onPick={it => { setTestKey(keyOf(it)); setTab('test') }} />

  return (
    <div className="cats-page">
      <header className="cp-top">
        <h1>Категории встреч</h1>
        <span className={'cp-state' + (dirty ? ' dirty' : '')} role="status">{state_}</span>
        {dirty && <button className="btn ghost" disabled={busy} onClick={revert}>Отменить правки</button>}
        <button className="btn" disabled={busy} onClick={() => save(false)} aria-keyshortcuts="Control+S Meta+S">Сохранить</button>
        <button className="btn primary" disabled={busy} onClick={() => save(true)}
          title="Сохранить и заново разобрать приглашения без ответа">Сохранить и переразобрать</button>
      </header>
      {error && <div className="cp-error" role="alert">{error}<button aria-label="Скрыть" onClick={() => setError('')}>×</button></div>}
      <div className={'cp-body' + (wide ? ' wide' : '')}>
        <aside className="cp-list" aria-label="Категории">
          <ol>
            {entries.map((e, i) => {
              const on = e.key === sel
              const isDirty = e.saved !== JSON.stringify(e.data)
              const n = preview ? countOf(i) : null
              const mark = drag && drag.over === e.key ? drag.after ? ' drop-after' : ' drop-before' : ''
              return <li key={e.key} className={'cp-row' + (on ? ' on' : '') + (drag?.key === e.key ? ' dragging' : '') + mark}
                title="Перетащите, чтобы поменять порядок (или Alt+↑ / Alt+↓)" draggable onDragStart={ev => { ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', String(e.key)); setDrag({ key: e.key, over: null, after: false }) }}
                onDragOver={ev => {
                  if (!drag) return
                  ev.preventDefault()
                  const r = ev.currentTarget.getBoundingClientRect()
                  setDrag({ ...drag, over: e.key, after: ev.clientY > r.top + r.height / 2 })
                }}
                onDrop={ev => { ev.preventDefault(); if (drag && drag.over !== null) move(drag.key, i + (drag.after ? 1 : 0)); setDrag(null) }}
                onDragEnd={() => setDrag(null)}>
                <button className="cp-pick" onClick={() => setSel(e.key)} aria-current={on ? 'true' : undefined}
                  onKeyDown={ev => {
                    if (ev.altKey && ev.key === 'ArrowUp') { ev.preventDefault(); move(e.key, i - 1) }
                    if (ev.altKey && ev.key === 'ArrowDown') { ev.preventDefault(); move(e.key, i + 2) }
                  }}
                  aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown">
                  <span className="grip" aria-hidden="true">⋮⋮</span>
                  <i className="cdot fill" style={{ color: e.data.color }} />
                  <span className="cp-row-text"><b>{title(e.data)}</b><small>{summary(e.data)}</small></span>
                  {n !== null && <span className={'cp-count' + (n ? '' : ' zero')} title={`Встреч за ${preview?.days ?? 14} дней`}>{n}</span>}
                  {isDirty && <span className="cp-dirty" title={e.saved === null ? 'Новая, не сохранена' : 'Не сохранено'} />}
                </button>
              </li>
            })}
          </ol>
          <button className="cp-add" onClick={add}>+ Новая категория</button>
          <p className="cp-hint">Встреча попадает в первую подходящую категорию сверху. Порядок меняется перетаскиванием.</p>
        </aside>

        {cur ? <main className="cp-main">
          <div className="cp-head">
            <input className="cp-name" value={cur.data.name} placeholder="Название категории" aria-label="Название категории"
              onChange={e => set({ name: e.target.value })} />
            <div className="colors" role="group" aria-label="Цвет">
              {PALETTE.map(p => <button key={p} className={p === cur.data.color ? 'on' : ''} style={{ background: p }}
                onClick={() => set({ color: p })} aria-label={'Цвет ' + p} aria-pressed={p === cur.data.color} />)}
              <input type="color" value={cur.data.color} onChange={e => set({ color: e.target.value })} title="Свой цвет" aria-label="Свой цвет" />
            </div>
            <button className="btn danger" onClick={remove}>Удалить</button>
          </div>
          <nav className="cp-tabs" role="tablist">
            {([['rules', 'Как определять'], ['reply', 'Ответ на приглашения'], ['test', 'Проверка'],
              ...(wide ? [] : [['preview', `Попадут${preview ? ` · ${mine.length}` : ''}`]])] as [Tab, string][]).map(([t, label]) =>
              <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{label}</button>)}
          </nav>
          <div className="cp-panel">
            {tab === 'rules' && <RulesTab cat={cur.data} set={set} preview={preview} counts={counts} />}
            {tab === 'reply' && <ReplyTab cat={cur.data} set={set} autoReply={autoReply} vars={preview?.variables ?? []} sample={sample} />}
            {tab === 'test' && <TestTab list={list} index={index} items={items} pick={testKey} setPick={setTestKey} />}
            {tab === 'preview' && previewList}
          </div>
        </main> : <main className="cp-main"><div className="empty">Категорий нет. <button className="link" onClick={add}>Добавить первую</button></div></main>}

        {wide && cur && <aside className="cp-preview">{previewList}</aside>}
      </div>
    </div>
  )
}

function RulesTab({ cat, set, preview, counts }: {
  cat: Category
  set: (p: Partial<Category>) => void
  preview: CategoryPreview | null
  counts?: { outlook: Record<string, number>; organizers: Record<string, number>; words: Record<string, number> }
}) {
  const outlook: TagSuggestion[] = (preview?.outlook ?? []).map(o => ({ value: o.value, hint: `${o.count} ${plural(o.count, 'встреча', 'встречи', 'встреч')}` }))
  const orgs: TagSuggestion[] = (preview?.organizers ?? []).map(o => ({ value: o.email, label: o.name || undefined, hint: `${o.count} ${plural(o.count, 'встреча', 'встречи', 'встреч')}` }))
  const searchPeople = useCallback((q: string) => q.startsWith('@') ? Promise.resolve([] as TagSuggestion[])
    : api.people(q).then(r => r.people.map(p => ({ value: p.email.toLowerCase(), label: p.name, hint: p.title || p.department || '' }))), [])
  // домены организаторов — для правила «@домен»
  const domains = [...new Set((preview?.organizers ?? []).map(o => '@' + o.email.split('@')[1]))]
    .map(d => ({ value: d, hint: 'весь домен' }))
  return <div className="cp-form">
    <p className="cp-lead">Правила проверяются в таком порядке: категория Outlook, организатор, слова. Достаточно одного совпадения.
      Число на плашке — сколько встреч правило находит за две недели.</p>
    <div className="cp-field">
      <label>Категория в Outlook</label>
      <TagInput label="Категории Outlook" values={cat.outlook} onChange={v => set({ outlook: v })} suggestions={outlook}
        counts={counts?.outlook} placeholder="Например: Общебанковское" />
      <div className="help">Встреча с такой категорией в Outlook сразу попадает сюда.</div>
    </div>
    <div className="cp-field">
      <label>Организатор</label>
      <TagInput label="Организаторы" values={cat.organizers} onChange={v => set({ organizers: v })}
        suggestions={[...orgs, ...domains]} search={searchPeople} counts={counts?.organizers}
        normalize={v => v.toLowerCase()} validate={v => ORG_RE.test(v) ? null : 'Нужен адрес почты (name@bank.ru) или домен (@omega.ru)'}
        placeholder="Фамилия, адрес или @домен" />
      <div className="help">Начните вводить фамилию — найдётся в Outlook и ваших контактах. «@домен» — все организаторы из него.</div>
    </div>
    <div className="cp-field">
      <label>Слова в теме или тексте приглашения</label>
      <TagInput label="Слова" values={cat.words} onChange={v => set({ words: v })} counts={counts?.words}
        placeholder="релиз, ПСИ, INC-" />
      <div className="help">Регистр не важен, достаточно начала слова: «релиз» найдёт и «релиза».</div>
    </div>
    <div className="cp-field">
      <label>Когда выбирать — описание для модели</label>
      <p className="help top">Если ни одно правило не сработало, модель читает описания всех категорий и выбирает сама.
        Опишите, чем эта категория отличается от похожих. Пусто — модель её не выбирает.</p>
      <PromptEditor label="Когда выбирать" value={cat.prompt} onChange={v => set({ prompt: v })} limit={2000} rows={6}
        storeKey="meetbot.cat.promptPreview"
        placeholder={'Например:\n- приёмка и ПСИ релизов, выкатка на прод\n- организаторы — команда релиз-менеджмента\n- **не** сюда: демо для бизнеса'} />
    </div>
  </div>
}

function ReplyTab({ cat, set, autoReply, vars, sample }: {
  cat: Category
  set: (p: Partial<Category>) => void
  autoReply: boolean
  vars: { name: string; title: string }[]
  sample?: CategoryItem
}) {
  const sends = ['tentative', 'decline', 'propose'].includes(cat.when_busy)
  const proposed = sample && cat.when_busy === 'propose'
    ? { start: new Date(new Date(sample.start).getTime() + 86_400_000).toISOString(), end: new Date(new Date(sample.end).getTime() + 86_400_000).toISOString() }
    : null
  const free = FREE.find(([v]) => v === cat.when_free)![1], busyText = BUSY.find(([v]) => v === cat.when_busy)![1]
  return <div className="cp-form">
    <div className="cp-field">
      <label>Если время свободно</label>
      <div className="cp-choice" role="radiogroup" aria-label="Если время свободно">
        {FREE.map(([v, t]) => <button key={v} role="radio" aria-checked={cat.when_free === v} className={cat.when_free === v ? 'on' : ''}
          onClick={() => set({ when_free: v })}>{t}</button>)}
      </div>
    </div>
    <div className="cp-field">
      <label>Если накладывается на другую встречу</label>
      <div className="cp-choice" role="radiogroup" aria-label="Если время занято">
        {BUSY.map(([v, t]) => <button key={v} role="radio" aria-checked={cat.when_busy === v} className={cat.when_busy === v ? 'on' : ''}
          onClick={() => set({ when_busy: v })}>{t}</button>)}
      </div>
    </div>
    <div className="cp-field">
      <label>Кто отправляет ответ</label>
      <div className="seg wide">
        <button className={cat.mode === 'suggest' ? 'on' : ''} onClick={() => set({ mode: 'suggest' })}>Ассистент предлагает, отправляю я</button>
        <button className={cat.mode === 'auto' ? 'on' : ''} onClick={() => set({ mode: 'auto' })}>Отвечать автоматически</button>
      </div>
      <div className="help">{cat.mode === 'auto'
        ? autoReply ? 'Ответ уходит сразу, как приглашение пришло. На начавшиеся встречи и те, на которые вы ответили в Outlook, ассистент не отвечает.'
          : 'Авто-ответы выключены в настройках — пока ассистент только предлагает.'
        : 'Ассистент подсветит нужную кнопку в приглашении и в чате.'}</div>
    </div>
    <p className="cp-sum">Итог: если время свободно — <b>{free}</b>; если занято — <b>{busyText}</b>.
      {(cat.when_free || cat.when_busy) && (cat.mode === 'auto' && autoReply ? ' Ассистент отвечает сам.' : ' Отправляете вы.')}</p>
    <div className="cp-field">
      <label>Комментарий организатору, когда время занято</label>
      {!sends && <p className="help top warn">{cat.when_busy === 'accept_silent'
        ? 'Сейчас при занятом времени ассистент принимает без ответа — комментарий не уйдёт.'
        : 'Сейчас при занятом времени ассистент ничего не делает — комментарий не уйдёт.'}</p>}
      <PromptEditor label="Комментарий организатору" value={cat.message} onChange={v => set({ message: v })} limit={4000} rows={5}
        vars={vars} storeKey="meetbot.cat.messagePreview" previewTitle="Что получит организатор"
        placeholder={'Например: {имя}, спасибо за приглашение! В это время у меня другая встреча.\nПредлагаю {новое_время}.'}
        preview={text => <div className="cp-letter">
          <div className="cp-letter-head">
            <span>Кому: <b>{sample?.organizer_name || sample?.organizer || 'организатору'}</b></span>
            <span>{ANSWER[cat.when_busy === 'propose' ? 'decline' : cat.when_busy] ?? 'Ответ'}: {sample?.subject ?? 'Тема встречи'}</span>
          </div>
          {text.trim() ? <p>{renderMessage(text, sample, proposed)}</p> : <p className="blank">Ответ уйдёт без комментария</p>}
          {cat.when_busy === 'propose' && <small className="cp-letter-note">Предложенное время ассистент подберёт сам — когда свободны все участники.</small>}
          {!sample && <small className="cp-letter-note">Пример на выдуманной встрече: в этой категории пока нет приглашений.</small>}
        </div>} />
    </div>
  </div>
}

function TestTab({ list, index, items, pick, setPick }: {
  list: Category[]
  index: number
  items: CategoryItem[]
  /** выбранная встреча; клик по встрече в предпросмотре тоже выбирает её здесь */
  pick: string
  setPick: (key: string) => void
}) {
  const [llm, setLlm] = useState(false)
  const [res, setRes] = useState<CategoryTest | null>(null)
  const [err, setErr] = useState('')
  const [running, setRunning] = useState(false)
  // по умолчанию — приглашение из этой категории, иначе первое приглашение
  const chosen = items.find(it => keyOf(it) === pick)
    ?? items.find(it => it.category === index && it.kind === 'invite') ?? items.find(it => it.kind === 'invite') ?? items[0]
  const draft = JSON.stringify(list)
  const run = useCallback((withModel: boolean) => {
    if (!chosen) return
    setRunning(true); setErr('')
    api.categoryTest(list, chosen.invite_id !== null ? { invite_id: chosen.invite_id } : { event_id: chosen.event_id! }, withModel)
      .then(r => { setRes(r); setLlm(withModel) })
      .catch(e => { setRes(null); setErr(e instanceof Error ? e.message : String(e)) })
      .finally(() => setRunning(false))
  }, [chosen?.invite_id, chosen?.event_id, draft]) // eslint-disable-line react-hooks/exhaustive-deps
  // правила проверяются сразу при каждой правке; модель — только по кнопке
  useEffect(() => { const t = setTimeout(() => run(false), 300); return () => clearTimeout(t) }, [run])

  const invites = items.filter(it => it.kind === 'invite'), events = items.filter(it => it.kind === 'event')
  const option = (it: CategoryItem) => <option key={keyOf(it)} value={keyOf(it)}>
    {when(it.start, it.end)} · {it.subject || 'Без темы'}{it.organizer_name ? ' — ' + it.organizer_name : ''}
    {it.category !== null ? `  → ${list[it.category]?.name || 'без названия'}` : ''}
  </option>
  const cat = res && res.category !== null ? list[res.category] : null
  const d = res?.decision
  return <div className="cp-form">
    <p className="cp-lead">Проверка на настоящей встрече с текущими правками — даже несохранёнными. Ничего не отправляется.</p>
    <div className="cp-test-bar">
      <select value={chosen ? keyOf(chosen) : ''} onChange={e => setPick(e.target.value)} aria-label="Встреча для проверки">
        {!items.length && <option value="">Нет встреч за две недели</option>}
        {invites.length > 0 && <optgroup label="Приглашения из почты">{invites.map(option)}</optgroup>}
        {events.length > 0 && <optgroup label="Встречи в календаре">{events.map(option)}</optgroup>}
      </select>
      <button className="btn" disabled={!chosen || running} onClick={() => run(true)}
        title="Если правила не сработали, спросить модель — как при разборе нового приглашения">Проверить с моделью</button>
    </div>
    {err && <div className="cp-error inline" role="alert">{err}</div>}
    {res && <div className={'cp-result' + (running ? ' stale' : '')}>
      <div className="cp-result-row">
        <span className="k">Категория</span>
        <span>{cat ? <><i className="cdot fill" style={{ color: cat.color }} /><b>{cat.name || 'Без названия'}</b>
          {res.category !== index && <em className="cp-other"> — не эта категория</em>}</> : <b>Ни одна категория не подошла</b>}
          <small>{res.by === 'rules' ? `Правило: ${res.why}` : res.by === 'model' ? 'Так решила модель по описаниям категорий'
            : res.llm_prompt ? llm ? res.llm_error ? 'Правила не сработали' : 'Правила не сработали, модель тоже не выбрала категорию'
              : 'Правила не сработали — нажмите «Проверить с моделью»'
            : 'Правила не сработали, а описаний для модели ни у одной категории нет'}</small>
          {res.llm_error && <small className="warn">Модель недоступна: {res.llm_error}</small>}
        </span>
      </div>
      {cat && <div className="cp-result-row">
        <span className="k">Время</span>
        <span>{res.busy === null ? 'Не удалось проверить календарь' : res.busy
          ? <>Занято: {res.conflicts.map(c => `«${c.subject || 'встреча'}» ${range(new Date(c.start), new Date(c.end))}`).join(', ')}</>
          : 'Свободно'}</span>
      </div>}
      {cat && <div className="cp-result-row">
        <span className="k">Ответ</span>
        <span>{d ? <>
          <b>{ANSWER[d.answer]}{!d.send && ' без ответа организатору'}{d.proposed && `, предложить ${longWhen(d.proposed.start, d.proposed.end)}`}</b>
          <small>{d.auto ? res.auto_reply ? 'Ассистент отправит сам' : 'Авто-ответы выключены в настройках — ассистент предложит' : 'Ассистент предложит, отправите вы'}</small>
          {d.message && <blockquote>{d.message}</blockquote>}
        </> : <>Ничего не делать<small>У категории нет действия, когда время {res.busy ? 'занято' : 'свободно'}</small></>}</span>
      </div>}
      {res.kind === 'event' && cat && <p className="help">Это встреча из календаря: правила ответа действуют на новые приглашения из почты.
        Выше — как ассистент ответил бы на такое приглашение.</p>}
      {res.llm_prompt && <details className="cp-prompt"><summary>Что получит модель</summary><pre>{res.llm_prompt}</pre></details>}
    </div>}
  </div>
}

function PreviewColumn({ cat, index, mine, taken, unsorted, list, total, loading, error, days, onPick }: {
  cat: Category | null
  index: number
  mine: CategoryItem[]
  taken: CategoryItem[]
  unsorted: CategoryItem[]
  list: Category[]
  total: number
  loading: boolean
  error: string
  days: number
  onPick: (it: CategoryItem) => void
}) {
  const [all, setAll] = useState(false)
  const shown = all ? mine : mine.slice(0, 12)
  const fromModel = unsorted.filter(it => it.model_category && cat && it.model_category.toLowerCase() === cat.name.trim().toLowerCase())
  const row = (it: CategoryItem, extra?: React.ReactNode) =>
    <li key={(it.invite_id ?? '') + (it.event_id ?? '')}>
      <button onClick={() => onPick(it)} title="Проверить на этой встрече">
        <span className="when">{when(it.start, it.end)}</span>
        <b>{it.subject || 'Без темы'}</b>
        <small>{[it.kind === 'invite' ? it.answered ? 'приглашение, отвечено' : 'приглашение' : it.mine ? 'вы организатор' : null,
          it.organizer_name].filter(Boolean).join(' · ')}</small>
        {extra}
      </button>
    </li>
  return <div className="cp-prev">
    <h2>Попадут в «{cat ? cat.name.trim() || 'Без названия' : '—'}»<small>за {days} {plural(days, 'день', 'дня', 'дней')} · {mine.length} из {total}</small></h2>
    {error && <div className="cp-error inline">{error}</div>}
    {loading ? <Skeleton lines={5} /> : <>
      {mine.length ? <ul className="cp-items">{shown.map(it => row(it, <em className="why">{it.why}</em>))}</ul>
        : <p className="empty small">Правила пока не находят ни одной встречи.</p>}
      {mine.length > 12 && <button className="link" onClick={() => setAll(!all)}>{all ? 'Свернуть' : `Показать все ${mine.length}`}</button>}
      {taken.length > 0 && <>
        <h3>Забирают категории выше · {taken.length}</h3>
        <ul className="cp-items">{taken.map(it => {
          const by = it.category !== null ? list[it.category] : null
          return row(it, <em className="why">подходит: {it.also.find(a => a.index === index)?.why} → уходит в
            <span className="pill" style={{ color: by?.color }}><i className="cdot fill" style={{ color: by?.color }} />{by?.name || 'без названия'}</span></em>)
        })}</ul>
      </>}
      {cat?.prompt.trim() && <>
        <h3>Без категории · {unsorted.length}</h3>
        <p className="help">Их разберёт модель по описаниям категорий — только приглашения из почты.
          {fromModel.length > 0 && ` При прошлом разборе сюда попали: ${fromModel.map(it => '«' + it.subject + '»').join(', ')}.`}</p>
      </>}
    </>}
  </div>
}
