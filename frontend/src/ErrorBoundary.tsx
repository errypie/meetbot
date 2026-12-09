import { Component, type ErrorInfo, type ReactNode } from 'react'

/** Ошибка в интерфейсе — не белый экран, а понятное сообщение с текстом ошибки и кнопкой «Обновить». */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null; where: string }> {
  state = { error: null as Error | null, where: '' }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('meetbot: ошибка интерфейса', error, info.componentStack)
    this.setState({ where: (info.componentStack || '').trim().split('\n').slice(0, 4).join('\n') })
  }

  render() {
    const { error, where } = this.state
    if (!error) return this.props.children
    const details = `${error.name}: ${error.message}\n${where}`
    return (
      <div className="crash" role="alert">
        <h2>Интерфейс meetbot сломался</h2>
        <p>Обычно это значит, что страница обновилась, а сервер meetbot ещё работает на старой версии.
          Перезапустите meetbot и обновите страницу. Если не помогло — пришлите текст ниже.</p>
        <pre>{details}</pre>
        <div className="crash-actions">
          <button className="btn primary" onClick={() => location.reload()}>Обновить страницу</button>
          <button className="btn" onClick={() => { navigator.clipboard?.writeText(details).catch(() => {}) }}>Скопировать ошибку</button>
          <button className="btn ghost" onClick={() => { location.href = '/' }}>На главную</button>
        </div>
      </div>
    )
  }
}
