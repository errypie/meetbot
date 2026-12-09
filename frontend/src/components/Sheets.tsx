import { useEffect, useState } from 'react'
import { api, type Health, type LLMCheck, type Settings } from '../api'
import { WD_SHORT } from '../time'
import { Modal } from './Modal'
import { Loading, Skeleton } from './Loader'

type Tab = 'general' | 'hours' | 'exchange' | 'gigacode'
const TABS: { id: Tab; label: string; hint: string }[] = [
  { id: 'general', label: 'Общие', hint: 'Вид, ответы, видеосвязь' },
  { id: 'hours', label: 'Рабочее время', hint: 'Часы и рабочие дни' },
  { id: 'exchange', label: 'Exchange', hint: 'Календарь и почта' },
  { id: 'gigacode', label: 'GigaCode', hint: 'Модель ассистента' },
]

/** Все настройки в одном окне поверх страницы: разделы слева, поля справа, «Сохранить» внизу. */
export function SettingsSheet({ health, density, onDensity, onClose, onSaved, onError, onCategories }: {
  health: Health | null
  density: 'normal' | 'compact'
  onDensity: (d: 'normal' | 'compact') => void
  onClose: () => void; onSaved: (s: Settings) => void; onError: (e: unknown) => void
  onCategories: () => void
}) {
  const [s, setS] = useState<Settings>()
  const [saved, setSaved] = useState<Settings>()
  const [tab, setTab] = useState<Tab>(() => (localStorage.getItem('meetbot.setTab') as Tab) || 'general')
  const [result, setResult] = useState('')
  const [busy, setBusy] = useState(false)
  // значения по умолчанию — если сервер meetbot старее страницы и каких-то полей ещё не знает
  useEffect(() => {
    api.settings().then(r => { const v = { llm_base: '', llm_login: '', llm_model: '', llm_ca_file: '', ...r }; setS(v); setSaved(v) }).catch(onError)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const pick = (t: Tab) => { setTab(t); setResult(''); localStorage.setItem('meetbot.setTab', t) }
  const dirty = !!s && !!saved && JSON.stringify(s) !== JSON.stringify(saved)
  const close = () => { if (!dirty || window.confirm('Закрыть настройки без сохранения изменений?')) onClose() }
  if (!s) return <Modal title="Настройки" className="settings-modal" onClose={onClose}><div className="set-loading"><Loading /><Skeleton lines={6} /></div></Modal>
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => { setResult(''); setS({ ...s, [k]: v }) }
  const save = async () => {
    setResult('')
    setBusy(true)
    try {
      const r = await api.saveSettings(s)
      setS(r); setSaved(r); onSaved(r); setResult('✓ Сохранено')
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
  const field = (label: string, k: keyof Settings, help?: string, type = 'text', placeholder?: string) => (
    <div className="field">
      <label>{label}</label>
      <input type={type} value={String(s[k] ?? '')} placeholder={placeholder}
        onChange={e => set(k, (type === 'number' ? +e.target.value : e.target.value) as never)} />
      {help && <div className="help">{help}</div>}
    </div>
  )
  const ex = health?.exchange, llm = health?.llm
  const dot = (t: Tab) => t === 'exchange' ? (ex?.fake || ex?.state === 'ok' ? 'ok' : ex?.state === 'connecting' || !ex ? 'warn' : 'err')
    : t === 'gigacode' ? (!llm ? '' : llm.ready ? 'ok' : llm.reachable ? 'warn' : 'err') : ''
  const foot = <>
    <span className="note" role="status">{result || (dirty ? 'Есть несохранённые изменения' : '')}</span>
    {tab === 'exchange' && <button className="btn ghost" disabled={busy} onClick={() => test('exchange')}>Проверить подключение</button>}
    {tab === 'gigacode' && <button className="btn ghost" disabled={busy} onClick={() => test('llm')}>Проверить модель</button>}
    <button className="btn" onClick={close}>{dirty ? 'Отмена' : 'Закрыть'}</button>
    <button className="btn primary" disabled={busy || !dirty} onClick={save}>Сохранить</button>
  </>
  return (
    <Modal title="Настройки" className="settings-modal" onClose={close} foot={foot}>
      <nav className="set-nav" aria-label="Разделы настроек">
        {TABS.map(t => (
          <button key={t.id} className={tab === t.id ? 'on' : ''} aria-current={tab === t.id ? 'page' : undefined} onClick={() => pick(t.id)}>
            <span><b>{t.label}</b><small>{t.hint}</small></span>
            {dot(t.id) && <i className={'sdot ' + dot(t.id)} />}
          </button>
        ))}
      </nav>
      <div className="set-pane">
        {tab === 'general' && <>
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
              <button className="link" style={{ padding: 0 }} onClick={() => { if (!dirty || window.confirm('Перейти к категориям без сохранения изменений?')) onCategories() }}>Настроить категории</button></div>
          </section>
          <section>
            <h4>Видеосвязь</h4>
            {field('Моя ссылка Jazz', 'jazz_link', 'Постоянная конференция SberJazz. Подставляется в новые встречи с видеосвязью', 'text', 'https://jazz.sberbank.ru/…')}
          </section>
        </>}
        {tab === 'hours' && <section>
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
        </section>}
        {tab === 'exchange' && <section>
          <h4>Exchange {ex?.fake && <span className="pill warn">тестовый календарь</span>}</h4>
          <div className="settings-grid">
            {field('Сервер', 'ews_server', 'Только имя, без https://', 'text', 'mail.example.ru')}
            {field('Почта', 'ews_email', undefined, 'text', 'user@sberbank.ru')}
            <div className="full">{field('Корневой сертификат', 'ca_bundle', 'Путь к файлу; пусто — системные. Подходит и для GigaCode, если там не указан свой')}</div>
          </div>
          {ex?.error && !ex.fake && <p className="set-error">{ex.error}</p>}
        </section>}
        {tab === 'gigacode' && <GigaCodeSection s={s} set={set} onError={onError} />}
      </div>
    </Modal>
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
  const catalog = llm?.model_list ?? (llm?.models ?? []).map(id => ({ id, label: '' }))
  const ids = catalog.map(m => m.id)
  const nameOf = (m: { id: string; label: string }) => m.label ? `${m.label} · ${m.id}` : m.id
  const ready = llm?.state === 'ready'
  const [loadingModels, setLoadingModels] = useState(false)
  const reloadModels = async () => {
    setLoadingModels(true)
    try { setLlm(await api.llmCheck(true)) } catch (e) { onError(e) } finally { setLoadingModels(false) }
  }
  return (
    <section>
      <h4>GigaCode <span className={'pill ' + tone}>{label}</span></h4>
      <div className="settings-grid">
        <div className="field"><label>Контур</label>
          <input value={s.llm_base} onChange={e => set('llm_base', e.target.value)} placeholder="gigacode.sberbank.ru" />
        </div>
        <div className="field"><label>Логин</label>
          <input value={s.llm_login} onChange={e => set('llm_login', e.target.value)} placeholder="user@sigma.sbrf.ru" />
          <div className="help">Подставляется сам — по доменной учётке этой машины</div>
        </div>
        <div className="field full"><label>Корневой сертификат</label>
          <input value={s.llm_ca_file} onChange={e => set('llm_ca_file', e.target.value)}
            placeholder={s.ca_bundle ? `Как у Exchange: ${s.ca_bundle}` : '/путь/к/корневому-сертификату.crt'} />
          <div className="help">Файл .crt/.pem или папка с сертификатами компании — нужен, если вход падает с ошибкой SSL.
            Пусто — сертификат из раздела Exchange и системные</div>
        </div>
        <div className="field full"><label>Модель</label>
          <div className="model-pick">
            <select value={s.llm_model} disabled={!catalog.length && !s.llm_model} onChange={e => set('llm_model', e.target.value)}>
              <option value="">{catalog.length ? `По умолчанию — ${nameOf(catalog[0])}`
                : !llm ? 'Загружаю список моделей…' : 'Войдите в GigaCode — список моделей придёт с контура'}</option>
              {catalog.map(m => <option key={m.id} value={m.id}>{nameOf(m)}</option>)}
              {s.llm_model && !ids.includes(s.llm_model) && <option value={s.llm_model}>{s.llm_model} (нет в каталоге)</option>}
            </select>
            <button className="btn" disabled={!ready || loadingModels} onClick={reloadModels}
              title="Заново прочитать каталог моделей контура">{loadingModels ? 'Обновляю…' : 'Обновить'}</button>
          </div>
          <div className="help">{catalog.length
            ? `${catalog.length} ${catalog.length === 1 ? 'модель' : catalog.length < 5 ? 'модели' : 'моделей'} в каталоге контура. «По умолчанию» — первая из них`
            : 'Список берётся из конфигурации контура (/api/v2/config) после входа'}</div>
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
