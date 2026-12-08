import { useEffect, useRef, useState } from 'react'

/**
 * Описание встречи как в Outlook: стили, таблицы, баннеры и вставленные картинки.
 * HTML очищен сервером; iframe без скриптов и без доступа к странице. Картинки из интернета —
 * по кнопке: по ним организатор узнаёт, что описание открыли.
 */
export function DocFrame({ doc, blocked, onShowImages }: { doc: string; blocked: number; onShowImages?: () => Promise<unknown> }) {
  const ref = useRef<HTMLIFrameElement>(null)
  const [height, setHeight] = useState(160)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const fr = ref.current
    if (!fr) return
    // высота по содержимому: allow-same-origin нужен только чтобы прочитать размер документа;
    // скрипты в нём запрещены и sandbox (нет allow-scripts), и CSP документа, и очисткой на сервере
    const fit = () => { try { setHeight(Math.min(4000, (fr.contentDocument?.documentElement.scrollHeight ?? 160) + 4)) } catch { /* нет доступа */ } }
    fr.addEventListener('load', fit)
    const t = setTimeout(fit, 400)
    return () => { fr.removeEventListener('load', fit); clearTimeout(t) }
  }, [doc])
  return (
    <div className="doc">
      {blocked > 0 && onShowImages && (
        <div className="doc-bar">
          <span>Картинки из интернета скрыты ({blocked}): по ним организатор узнает, что описание открыли</span>
          <button className="link" disabled={busy} onClick={() => { setBusy(true); onShowImages().finally(() => setBusy(false)) }}>Показать картинки</button>
        </div>
      )}
      <iframe ref={ref} title="Описание встречи" srcDoc={doc} style={{ height }}
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" referrerPolicy="no-referrer" />
    </div>
  )
}
