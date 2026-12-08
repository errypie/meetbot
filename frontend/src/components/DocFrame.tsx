import { useEffect, useRef, useState } from 'react'

/**
 * Описание встречи как в Outlook: стили, таблицы, баннеры, вставленные картинки и картинки из интернета.
 * HTML очищен сервером; в iframe скрипты не выполняются (sandbox без allow-scripts и CSP документа).
 */
export function DocFrame({ doc }: { doc: string }) {
  const ref = useRef<HTMLIFrameElement>(null)
  const [height, setHeight] = useState(160)
  useEffect(() => {
    const fr = ref.current
    if (!fr) return
    // высота по содержимому: allow-same-origin нужен только чтобы прочитать размер документа
    const fit = () => { try { setHeight(Math.min(4000, (fr.contentDocument?.documentElement.scrollHeight ?? 160) + 4)) } catch { /* нет доступа */ } }
    fr.addEventListener('load', fit)
    const t = setTimeout(fit, 400)
    return () => { fr.removeEventListener('load', fit); clearTimeout(t) }
  }, [doc])
  return (
    <div className="doc">
      <iframe ref={ref} title="Описание встречи" srcDoc={doc} style={{ height }}
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" referrerPolicy="no-referrer" />
    </div>
  )
}
