import { useEffect, useState } from 'react'
import { api, type Health, type LLMCheck, type Settings } from '../api'
import { WD_SHORT } from '../time'
import { Panel } from './Panel'
import { Loading, Skeleton } from './Loader'

export function SettingsSheet({ health, density, onDensity, onClose, onSaved, onError, onCategories }: {
  health: Health | null
  density: 'normal' | 'compact'
  onDensity: (d: 'normal' | 'compact') => void
  onClose: () => void; onSaved: (s: Settings) => void; onError: (e: unknown) => void
  onCategories: () => void
}) {
  const [s, setS] = useState<Settings>()
  const [result, setResult] = useState('')
  const [busy, setBusy] = useState(false)
  // значения по умолчанию — если сервер meetbot старее страницы и каких-то полей ещё не знает
  useEffect(() => { api.settings().then(r => setS({ llm_base: '', llm_login: '', llm_model: '', ...r })).catch(onError) }, []) // eslint-disable-line react-hooks/exhaustive-deps
  if (!s) return <Panel title="Настройки" onClose={onClose}><Loading /><Skeleton lines={6} /></Panel>
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => { setResult(''); setS({ ...s, [k]: v }) }
  const save = async () => {
    setResult('')
    setBusy(true)
    try {
      const saved = await api.saveSettings(s)
      setS(saved); onSaved(saved); setResult('✓ Настройки сохранены')
    } catch (e) { onError(e) } finally { setBusy(false) }
  }
  const test = async (what: 'exchange' | 'llm') => {
    setResult('')
    setBusy(true)
    try {
      if (what === 'exchange') setResult((await api.testExchange()).message || 'Exchange: подключено')
      else {
        const r = await api.llmCheck()
        setResult(r.ready ? `GigaCode готов (${r.latency_ms} мс)` : `${r.error ?? 'Не готов'}${r.hint ? ` — ${r.hint}` : ''}`)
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
  const foot = (
    <div className="row">
      <button className="btn ghost" disabled={busy} onClick={() => test('exchange')}>Проверить Exchange</button>
      <button className="btn ghost" disabled={busy} onClick={() => test('llm')}>Проверить модель</button>
      <span className="note" role="status">{result}</span>
      <button className="btn primary" disabled={busy} onClick={save}>Сохранить</button>
    </div>
  )
  return (
    <Panel title="Настройки" onClose={onClose} foot={foot} storeKey="meetbot.setMax">
      <section>
        <h4>Внешний вид</h4>
        <div className="field"><label>Плотность интерфейса</label>
          <div className="seg wide">
            <button className={density === 'normal' ? 'on' : ''} onClick={() => onDensity('normal')}>Стандартная</button>
            <button className={density === 'compact' ? 'on' : ''} onClick={() => onDensity('compact')}>Компактная</button>
          </div>
        </div>
      </section>
      <section>
        <h4>Ответы на приглашения</h4>
        <button className="toggle" onClick={() => set('auto_reply', !s.auto_reply)}>
          Авто-ответы по категориям <span className={`sw${s.auto_reply ? ' on' : ''}`}><i /></span>
        </button>
        <div className="help">{s.auto_reply ? 'Категории в авто-режиме отвечают сами' : 'Выключено: ассистент только предлагает ответ'} ·{' '}
          <button className="link" style={{ padding: 0 }} onClick={onCategories}>Настроить категории</button></div>
      </section>
      <section>
        <h4>Видеосвязь</h4>
        {field('Моя ссылка Jazz', 'jazz_link', 'Постоянная конференция SberJazz. Подставляется в новые встречи с видеосвязью')}
      </section>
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
      <GigaCodeSection s={s} set={set} onError={onError} />
    </Panel>
  )
}

const LLM_STATE: Record<LLMCheck['state'], [string, string]> = {
  ready: ['подключён', 'ok'], needs_login: ['нужен вход', 'warn'], not_configured: ['не настроен', 'neutral'],
  error: ['ошибка', 'bad'], idle: ['проверка…', 'neutral'],
}

/** GigaCode встроен в meetbot: контур и логин, вход один раз в браузере, дальше токен обновляется сам. */
function GigaCodeSection({ s, set, onError }: {
  s: Settings
  set: <K extends keyof Settings>(k: K, v: Settings[K]) => void
  onError: (e: unknown) => void
}) {
  const [llm, setLlm] = useState<LLMCheck | null>(null)
  const [waiting, setWaiting] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => { api.llmCheck().then(setLlm).catch(() => {}) }, [])
  // ждём подтверждения входа в браузере: meetbot сам заметит, мы только обновляем состояние
  useEffect(() => {
    if (!waiting) return
    const t = setInterval(() => api.llmCheck().then(r => { setLlm(r); if (r.state !== 'needs_login') setWaiting(false) }).catch(() => {}), 4000)
    return () => clearInterval(t)
  }, [waiting])
  const login = async () => {
    setBusy(true)
    try {
      const r = await api.llmLogin(s.llm_base, s.llm_login)
      setLlm(r)
      if (r.login_url) { window.open(r.login_url, '_blank', 'noopener'); setWaiting(true) }
    } catch (e) { onError(e) } finally { setBusy(false) }
  }
  const logout = async () => {
    setBusy(true)
    try { setLlm(await api.llmLogout()); setWaiting(false) } catch (e) { onError(e) } finally { setBusy(false) }
  }
  const [label, tone] = (llm && LLM_STATE[llm.state]) || (llm?.ready ? LLM_STATE.ready : LLM_STATE.idle)
  const models = llm?.models ?? []
  return (
    <section>
      <h4>GigaCode <span className={'pill ' + tone}>{label}</span></h4>
      <div className="settings-grid">
        <div className="field"><label>Контур</label>
          <input value={s.llm_base} onChange={e => set('llm_base', e.target.value)} placeholder="gigacode.sberbank.ru" />
        </div>
        <div className="field"><label>Логин</label>
          <input value={s.llm_login} onChange={e => set('llm_login', e.target.value)} placeholder="user@sigma.sbrf.ru" />
        </div>
        <div className="field full"><label>Модель</label>
          {models.length > 0 ? (
            <select value={s.llm_model} onChange={e => set('llm_model', e.target.value)}>
              <option value="">По умолчанию — {models[0]}</option>
              {models.map(m => <option key={m} value={m}>{m}</option>)}
              {s.llm_model && !models.includes(s.llm_model) && <option value={s.llm_model}>{s.llm_model} (нет в каталоге)</option>}
            </select>
          ) : (
            <input value={s.llm_model} onChange={e => set('llm_model', e.target.value)} placeholder="Пусто — первая модель каталога" />
          )}
        </div>
        <div className="field full">
          <div className="gc-actions">
            {llm?.state === 'ready'
              ? <button className="btn ghost" disabled={busy} onClick={logout}>Выйти из GigaCode</button>
              : <button className="btn" disabled={busy || !s.llm_base.trim() || !s.llm_login.trim()} onClick={login}>Войти в GigaCode</button>}
            {llm?.state === 'needs_login' && llm.login_url && waiting && (
              <a className="link" href={llm.login_url} target="_blank" rel="noopener noreferrer">Открыть страницу входа ещё раз</a>
            )}
          </div>
          <div className="help">
            {llm?.state === 'ready' ? `Вход выполнен${llm.login ? ` как ${llm.login}` : ''}. Токен обновляется сам, отдельный прокси не нужен.`
              : waiting ? 'Подтвердите вход доменной учёткой на открывшейся странице — meetbot заметит это сам.'
              : llm?.error && llm.state === 'error' ? `${llm.error}${llm.hint ? ` — ${llm.hint}` : ''}`
              : 'Вход нужен один раз: ссылка откроется в браузере. Отдельный прокси и CLI gigacode не нужны.'}
          </div>
        </div>
      </div>
    </section>
  )
}
