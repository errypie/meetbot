import { useEffect, useState } from 'react'
import { api, isBank, type Answer, type CalEvent, type Health, type Invite, type Person, type Settings } from '../api'
import { WD_SHORT, longDay, range } from '../time'

function Veil({ children, onClose, narrow = true }: { children: React.ReactNode; onClose: () => void; narrow?: boolean }) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    addEventListener('keydown', esc)
    return () => removeEventListener('keydown', esc)
  }, [onClose])
  return (
    <div className="veil" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className={`sheet${narrow ? ' narrow' : ''}`} role="dialog">{children}</div>
    </div>
  )
}

const RESP: Record<string, string> = {
  Accept: 'принял', Decline: 'отклонил', Tentative: 'под вопросом', NoResponseReceived: 'нет ответа', Unknown: 'нет ответа', Organizer: 'организатор',
}

export function EventSheet({ event, invite, onClose, onPlan, onRespond, onError }: {
  event: CalEvent; invite?: Invite; onClose: () => void; onPlan: (people: Person[], duration: number, subject: string) => void
  onRespond: (inv: Invite, answer: Answer) => Promise<unknown>; onError: (e: unknown) => void
}) {
  const [busy, setBusy] = useState(false)
  const answer = (a: Answer) => { if (!invite) return; setBusy(true); onRespond(invite, a).finally(() => setBusy(false)) }
  const [d, setD] = useState<Awaited<ReturnType<typeof api.event>>>()
  useEffect(() => { if (event.id) api.event(event.id).then(setD).catch(onError) }, [event.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const s = new Date(event.start), e = new Date(event.end)
  const people = [...(d?.required ?? []), ...(d?.optional ?? [])]
  return (
    <Veil onClose={onClose}>
      <section className="ev-detail">
        <h4>{event.subject || '(без темы)'}{isBank(event) && <span className="pill neutral">Общебанковское</span>}</h4>
        <p>{longDay(s)}{event.all_day ? ', весь день' : `, ${range(s, e)}`}{event.recurring ? ' · повторяется' : ''}</p>
        {event.location && <p>🏢 {event.location}</p>}
        {event.organizer_name && <p>Организатор: {event.organizer_name}</p>}
        {people.length > 0 && (
          <p className="people">{people.map((p, i) => (
            <span key={p.email}>{i ? ', ' : ''}{p.name || p.email}{p.response && RESP[p.response] ? ` (${RESP[p.response]})` : ''}</span>
          ))}</p>
        )}
        {d?.body && <div className="body">{d.body}</div>}
        {!d && event.id && <p className="loading">Загружаю…</p>}
      </section>
      <section className="foot">
        {invite && <>
          <button className="btn" disabled={busy} onClick={() => answer('decline')}>Отклонить</button>
          <button className="btn" disabled={busy} onClick={() => answer('tentative')}>Под вопросом</button>
          <button className="btn primary" disabled={busy} onClick={() => answer('accept')}>Принять</button>
          <span className="note" />
        </>}
        <button className="btn" onClick={onClose}>Закрыть</button>
        {people.length > 0 && !invite && (
          <button className="btn primary" onClick={() => onPlan(people.map(p => ({ email: p.email, name: p.name || p.email })),
            Math.round((e.getTime() - s.getTime()) / 60000), event.subject)}>Перенести…</button>
        )}
      </section>
    </Veil>
  )
}

export function SettingsSheet({ health, onClose, onSaved, onError, toast }: {
  health: Health | null; onClose: () => void; onSaved: (s: Settings) => void; onError: (e: unknown) => void; toast: (t: string) => void
}) {
  const [s, setS] = useState<Settings>()
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { api.settings().then(setS).catch(onError) }, []) // eslint-disable-line react-hooks/exhaustive-deps
  if (!s) return <Veil onClose={onClose}><section className="loading">Загружаю настройки…</section></Veil>
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setS({ ...s, [k]: v })
  const save = async () => {
    setBusy(true)
    try {
      const { llm_api_key_set: _a, llm_backends: _b, ...rest } = s
      const saved = await api.saveSettings(key ? { ...rest, llm_api_key: key } : rest)
      onSaved(saved); toast('Настройки сохранены'); onClose()
    } catch (e) { onError(e) } finally { setBusy(false) }
  }
  const test = async (what: 'exchange' | 'llm') => {
    setBusy(true)
    try {
      if (what === 'exchange') toast((await api.testExchange()).message || 'Exchange: подключено')
      else {
        const r = await api.llmCheck()
        toast(r.ready ? `Модель готова (${r.backend}, ${r.latency_ms} мс)` : `${r.error ?? 'Не готова'}${r.hint ? ` — ${r.hint}` : ''}`)
      }
    } catch (e) { onError(e) } finally { setBusy(false) }
  }
  const field = (label: string, k: keyof Settings, help?: string, type = 'text') => (
    <div className="field">
      <label>{label}</label>
      <input type={type} value={String(s[k] ?? '')} onChange={e => set(k, (type === 'number' ? +e.target.value : e.target.value) as never)} />
      {help && <div className="help">{help}</div>}
    </div>
  )
  return (
    <Veil onClose={onClose}>
      <section>
        <h4>Рабочее время</h4>
        <div className="settings-grid">
          <div className="field full"><label>Откуда брать</label>
            <select value={s.work_hours_source} onChange={e => set('work_hours_source', e.target.value as Settings['work_hours_source'])}>
              <option value="outlook">Из Outlook — моё и каждого участника</option>
              <option value="settings">Только эти часы</option>
            </select>
            <div className="help">{s.work_hours_source === 'outlook'
              ? 'Часы ниже — запасные: для меня, если в Outlook рабочее время не задано'
              : 'Окна ищутся в этих часах для всех участников'}</div>
          </div>
          {field('Начало дня', 'work_start', undefined, 'time')}
          {field('Конец дня', 'work_end', undefined, 'time')}
          <div className="field full"><label>Рабочие дни</label>
            <div className="days-pick">{WD_SHORT.map((d, i) => (
              <button key={d} className={s.work_days.includes(i) ? 'on' : ''}
                onClick={() => set('work_days', s.work_days.includes(i) ? s.work_days.filter(x => x !== i) : [...s.work_days, i].sort())}>{d}</button>
            ))}</div>
          </div>
        </div>
      </section>
      <section>
        <h4>Exchange {health?.exchange.fake && <span className="pill warn">тестовый календарь</span>}</h4>
        <div className="settings-grid">
          {field('Сервер', 'ews_server', 'Только имя, без https://')}
          {field('Почта', 'ews_email')}
          <div className="full">{field('Корневой сертификат', 'ca_bundle', 'Путь к файлу; пусто — системные')}</div>
        </div>
      </section>
      <section>
        <h4>Модель</h4>
        <div className="settings-grid">
          <div className="field full"><label>Сервис</label>
            <select value={s.llm_backend} onChange={e => set('llm_backend', e.target.value as Settings['llm_backend'])}>
              <option value="proxy">giga-proxy (по умолчанию)</option>
              <option value="serve">gigacode-serve</option>
            </select>
          </div>
          {s.llm_backend === 'proxy' ? field('Адрес giga-proxy', 'llm_proxy_url') : field('Адрес gigacode-serve', 'llm_serve_url')}
          {field('Модель', 'llm_model', 'Пусто — модель по умолчанию')}
          {s.llm_backend === 'proxy' && (
            <div className="field full"><label>Ключ giga-proxy</label>
              <input type="password" value={key} onChange={e => setKey(e.target.value)} placeholder={s.llm_api_key_set ? 'задан — оставьте пустым, чтобы не менять' : 'если прокси запущен с --api-key'} />
            </div>
          )}
        </div>
      </section>
      <section className="foot">
        <button className="btn ghost" disabled={busy} onClick={() => test('exchange')}>Проверить Exchange</button>
        <button className="btn ghost" disabled={busy} onClick={() => test('llm')}>Проверить модель</button>
        <span className="note" />
        <button className="btn" onClick={onClose}>Отмена</button>
        <button className="btn primary" disabled={busy} onClick={save}>Сохранить</button>
      </section>
    </Veil>
  )
}
