import { useEffect, useState } from 'react'
import { api, type Category } from '../api'
import { Panel } from './Panel'
import { Loading, Skeleton } from './Loader'

const FREE: [Category['when_free'], string][] = [
  ['', 'ничего не делать'], ['accept', 'принять'], ['accept_silent', 'принять без ответа'], ['tentative', 'под вопросом'],
]
const BUSY: [Category['when_busy'], string][] = [
  ['', 'ничего не делать'], ['accept_silent', 'принять без ответа'], ['tentative', 'под вопросом'],
  ['decline', 'отклонить'], ['propose', 'отклонить и предложить другое время'],
]
const PALETTE = ['#0070eb', '#5856d6', '#af52de', '#c41e3a', '#ac6300', '#34c759', '#00a3a3', '#8e8e93']
const blank = (n: number): Category => ({
  name: `Новая категория ${n}`, color: PALETTE[n % PALETTE.length], outlook: [], words: [], organizers: [], prompt: '',
  when_free: '', when_busy: '', mode: 'suggest', message: '',
})
const list = (v: string) => v.split(',').map(x => x.trim()).filter(Boolean)

/** Категории встреч: как определять и что делать с приглашением — как категории и промпты в mail-tools. */
export function CategoriesPanel({ autoReply, onClose, onSaved, onError, onDirty }: {
  autoReply: boolean
  onClose: () => void
  onSaved: () => void
  onError: (e: unknown) => void
  onDirty: () => void
}) {
  const [cats, setCats] = useState<Category[]>()
  const [sel, setSel] = useState(0)
  const [dirty, setDirty] = useState(false)
  const [result, setResult] = useState('')
  const markDirty = () => { setDirty(true); onDirty() }
  const [busy, setBusy] = useState(false)
  // поля-списки редактируются строкой, иначе запятую не напечатать
  const [raw, setRaw] = useState<Record<string, string>>({})
  useEffect(() => { api.categories().then(r => setCats(r.categories)).catch(onError) }, []) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setRaw({}) }, [sel])

  if (!cats) return <Panel title="Категории встреч" size="wide" onClose={onClose}><Loading /><Skeleton lines={6} /></Panel>
  const c = cats[sel]
  const set = (patch: Partial<Category>) => { setCats(cats.map((x, i) => i === sel ? { ...x, ...patch } : x)); markDirty() }
  const move = (d: number) => {
    const j = sel + d
    if (j < 0 || j >= cats.length) return
    const next = [...cats];[next[sel], next[j]] = [next[j], next[sel]]
    setCats(next); setSel(j); markDirty()
  }
  const save = async (retriage: boolean) => {
    setBusy(true)
    try {
      const r = await api.saveCategories(cats)
      setCats(r.categories); setDirty(false); setRaw({})
      if (retriage) {
        const t = await api.triage()
        setResult(`Разобрано приглашений: ${t.updated}. Отправлено ответов: ${t.sent}.`)
      } else setResult('✓ Категории сохранены')
      onSaved()
    } catch (e) { onError(e) } finally { setBusy(false) }
  }
  const listField = (key: 'outlook' | 'words' | 'organizers', label: string, help: string, ph: string) => (
    <div className="field">
      <label>{label}</label>
      <input value={raw[key] ?? c[key].join(', ')} placeholder={ph}
        onChange={e => { setRaw({ ...raw, [key]: e.target.value }); set({ [key]: list(e.target.value) }) }} />
      <div className="help">{help}</div>
    </div>
  )
  const foot = (
    <div className="row">
      <span className="note" role="status">{dirty ? 'Есть несохранённые изменения' : result || 'Правила проверяются сверху вниз: первая подходящая категория'}</span>
      <button className="btn" disabled={busy} onClick={() => save(false)}>Сохранить</button>
      <button className="btn primary" disabled={busy} onClick={() => save(true)}
        title="Сохранить и заново разобрать приглашения без ответа">Сохранить и переразобрать</button>
    </div>
  )
  return (
    <Panel title="Категории встреч" size="wide" onClose={onClose} foot={foot} storeKey="meetbot.catMax">
      <div className="cats">
        <nav className="cat-list">
          {cats.map((x, i) => (
            <button key={i} className={i === sel ? 'on' : ''} onClick={() => setSel(i)}>
              <i className="cdot" style={{ background: x.color }} />
              <span>{x.name}<small>{x.mode === 'auto' ? 'отвечает сам' : x.when_free || x.when_busy ? 'предлагает ответ' : 'только цвет'}</small></span>
            </button>
          ))}
          <button className="add" onClick={() => { setCats([...cats, blank(cats.length + 1)]); setSel(cats.length); markDirty() }}>+ Категория</button>
        </nav>
        {c ? (
          <div className="cat-form">
            <div className="cat-top">
              <input className="cat-name" value={c.name} onChange={e => set({ name: e.target.value })} aria-label="Название" />
              <div className="colors">
                {PALETTE.map(p => <button key={p} className={p === c.color ? 'on' : ''} style={{ background: p }} onClick={() => set({ color: p })} aria-label={p} />)}
                <input type="color" value={c.color} onChange={e => set({ color: e.target.value })} title="Свой цвет" />
              </div>
              <button className="icon-btn" title="Выше" onClick={() => move(-1)}>↑</button>
              <button className="icon-btn" title="Ниже" onClick={() => move(1)}>↓</button>
              <button className="btn danger" onClick={() => { setCats(cats.filter((_, i) => i !== sel)); setSel(Math.max(0, sel - 1)); markDirty() }}>Удалить</button>
            </div>

            <h4>Как определять</h4>
            <div className="settings-grid">
              {listField('outlook', 'Категории Outlook', 'Встреча с такой категорией в Outlook сразу попадает сюда', 'Общебанковское, Релиз')}
              {listField('organizers', 'Организаторы', 'Адреса или домены через запятую', 'events@bank.ru, @omega.ru')}
              <div className="full">{listField('words', 'Слова в теме или тексте', 'Достаточно начала слова: «релиз» найдёт и «релиза»', 'релиз, ПСИ, INC-')}</div>
              <div className="field full">
                <label>Когда выбирать — для модели</label>
                <textarea rows={2} value={c.prompt} onChange={e => set({ prompt: e.target.value })}
                  placeholder="Если правила выше не сработали, модель прочитает это описание и решит сама. Пусто — модель эту категорию не выбирает" />
              </div>
            </div>

            <h4>Что делать с приглашением</h4>
            <div className="settings-grid">
              <div className="field"><label>Если время свободно</label>
                <select value={c.when_free} onChange={e => set({ when_free: e.target.value as Category['when_free'] })}>
                  {FREE.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
                </select>
              </div>
              <div className="field"><label>Если накладывается на другую встречу</label>
                <select value={c.when_busy} onChange={e => set({ when_busy: e.target.value as Category['when_busy'] })}>
                  {BUSY.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
                </select>
              </div>
              <div className="field full"><label>Кто отправляет ответ</label>
                <div className="seg wide">
                  <button className={c.mode === 'suggest' ? 'on' : ''} onClick={() => set({ mode: 'suggest' })}>Ассистент предлагает, отправляю я</button>
                  <button className={c.mode === 'auto' ? 'on' : ''} onClick={() => set({ mode: 'auto' })}>Отвечать автоматически</button>
                </div>
                <div className="help">
                  {c.mode === 'auto'
                    ? autoReply ? 'Ответ уходит сразу, как приглашение пришло. На уже начавшиеся встречи и те, на которые вы ответили в Outlook, ассистент не отвечает'
                      : 'Авто-ответы выключены в настройках — пока ассистент только предлагает'
                    : 'Ассистент подсветит нужную кнопку в приглашении'}
                </div>
              </div>
              {c.when_busy && (
                <div className="field full"><label>Комментарий организатору, когда время занято</label>
                  <textarea rows={2} value={c.message} onChange={e => set({ message: e.target.value })} placeholder="Например: «Это время занято, предлагаю другое»" />
                </div>
              )}
            </div>
          </div>
        ) : <div className="empty">Категорий нет. Добавьте первую.</div>}
      </div>
    </Panel>
  )
}
