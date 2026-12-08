import type { OnlineLink } from '../api'

const Camera = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <rect x="2" y="6" width="14" height="12" rx="2" /><path d="m16 10 6-3v10l-6-3z" />
  </svg>
)

/** Кнопка подключения к видеовстрече: открывает Jazz (или Teams/Zoom) в новой вкладке. */
export function JoinLink({ link, big = false, text, inButton = false, icon = false }: {
  link: OnlineLink; big?: boolean; text?: string; inButton?: boolean
  /** только значок — для коротких встреч в сетке */
  icon?: boolean
}) {
  if (inButton) {  // внутри кнопки встречи ссылка <a> недопустима — открываем сами
    return (
      <span className={`join j-${link.kind}${icon ? ' icon' : ''}`} role="link" title={`Подключиться к ${link.label}: ${link.url}`}
        aria-label={`Подключиться к ${link.label}`}
        onClick={e => { e.stopPropagation(); window.open(link.url, '_blank', 'noopener,noreferrer') }}>
        <Camera />{icon ? null : text ?? link.label}
      </span>
    )
  }
  return (
    <a className={`join j-${link.kind}${big ? ' big' : ''}`} href={link.url} target="_blank" rel="noopener noreferrer"
      title={link.url} onClick={e => e.stopPropagation()}>
      <Camera />{text ?? link.label}
    </a>
  )
}
