import { useEffect, useState } from 'react'
import { api, type Health, type Settings } from '../api'
import { WD_SHORT } from '../time'
import { Panel } from './Panel'
import { Loading, Skeleton } from './Loader'

export function SettingsSheet({ health, theme, density, onTheme, onDensity, onClose, onSaved, onError, toast, onCategories }: {
  health: Health | null
  theme: 'light' | 'dark'
  density: 'normal' | 'compact'
  onTheme: (t: 'light' | 'dark') => void
  onDensity: (d: 'normal' | 'compact') => void
  onClose: () => void; onSaved: (s: Settings) => void; onError: (e: unknown) => void; toast: (t: string) => void
  onCategories: () => void
}) {
  const [s, setS] = useState<Settings>()
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { api.settings().then(setS).catch(onError) }, []) // eslint-disable-line react-hooks/exhaustive-deps
  if (!s) return <Panel title="Настройки" onClose={onClose}><Loading /><Skeleton lines={6} /></Panel>
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setS({ ...s, [k]: v })
  const save = async () => {
    setBusy(true)
    try {
      const { llm_api_key_set: _a, llm_backends: _b, ...rest } = s
      const saved = await api.saveSettings(key ? { ...rest, llm_api_key: key } : rest)
      onSaved(saved); toast('Настройки сохранены')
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
  const foot = (
    <div className="row">
      <button className="btn ghost" disabled={busy} onClick={() => test('exchange')}>Проверить Exchange</button>
      <button className="btn ghost" disabled={busy} onClick={() => test('llm')}>Проверить модель</button>
      <span className="note" />
      <button className="btn primary" disabled={busy} onClick={save}>Сохранить</button>
    </div>
  )
  return (
    <Panel title="Настройки" onClose={onClose} foot={foot} storeKey="meetbot.setMax">
      <section>
        <h4>Внешний вид</h4>
        <div className="settings-grid">
          <div className="field"><label>Тема</label>
            <div className="seg wide">
              <button className={theme === 'light' ? 'on' : ''} onClick={() => onTheme('light')}>Светлая</button>
              <button className={theme === 'dark' ? 'on' : ''} onClick={() => onTheme('dark')}>Тёмная</button>
            </div>
          </div>
          <div className="field"><label>Плотность интерфейса</label>
            <div className="seg wide">
              <button className={density === 'normal' ? 'on' : ''} onClick={() => onDensity('normal')}>Стандартная</button>
              <button className={density === 'compact' ? 'on' : ''} onClick={() => onDensity('compact')}>Компактная</button>
            </div>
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
    </Panel>
  )
}
