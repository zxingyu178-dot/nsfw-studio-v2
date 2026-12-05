import { useEffect, useRef, useState } from 'react'
import { imageApi } from '../../api/client'
import { ImageLightbox } from '../../components/ImageLightbox'
import { Link } from 'react-router-dom'
import { Modal } from '../../components/ui/Modal'
import { imageContentUrl, imageThumbUrl, normalizeImageStatus, type ImageDTO } from '../../types/workbench'

export function newestFirst(a: ImageDTO, b: ImageDTO): number {
  return Date.parse(b.created_at) - Date.parse(a.created_at) || b.id.localeCompare(a.id)
}

interface ReviewState {
  images: ImageDTO[]
  current: ImageDTO | null
  handled: Set<string>
}

export function RecentQuickReview({ images, selected, onClose, onRejected, inline, loading, loadFailed, onRetryLoad }: {
  images: ImageDTO[]
  selected: ImageDTO | null
  onClose: () => void
  onRejected: (id: string) => void
  inline?: boolean
  loading?: boolean
  loadFailed?: boolean
  onRetryLoad?: () => void
}) {
  const [review, setReview] = useState<ReviewState>({ images, current: selected, handled: new Set() })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<'reject' | 'favorite' | 'keep' | null>(null)
  const [timing, setTiming] = useState<{ id: string; label: string } | null>(null)
  const id = review.current?.id

  useEffect(() => {
    setReview(previous => {
      const merged = new Map(previous.images.map(image => [image.id, image]))
      const arrivals = images.filter(image => !merged.has(image.id) && !previous.handled.has(image.id))
      for (const image of arrivals) merged.set(image.id, image)
      return {
        ...previous,
        images: [...merged.values()].sort(newestFirst),
        current: previous.current ?? arrivals.sort(newestFirst)[0] ?? null,
      }
    })
  }, [images])

  useEffect(() => {
    if (!id) return
    let active = true
    void imageApi.executionTiming(id).then(result => {
      if (active && result && Number.isFinite(result.duration_ms)) {
        const label = result.kind === 'generation' ? '生成执行用时' : '产出阶段执行用时'
        setTiming({ id, label: label + ' · ' + (result.duration_ms / 1000).toFixed(1) + ' 秒' })
      }
    }).catch(() => {})
    return () => { active = false }
  }, [id])

  async function apply(action: 'reject' | 'favorite' | 'keep') {
    const current = review.current
    if (!current || busy) return
    setBusy(true)
    setError(null)
    try {
      if (action === 'favorite') await imageApi.favorite(current.id, true)
      else await imageApi.setStatus(current.id, { status: action === 'keep' ? 'KEEP' : 'REJECT' })
      setReview(previous => {
        const handled = new Set(previous.handled).add(current.id)
        return {
          ...previous,
          handled,
          current: previous.images.find(image => !handled.has(image.id) && newestFirst(current, image) < 0) ?? null,
        }
      })
      if (action === 'reject') onRejected(current.id)
    } catch {
      setError(action)
    } finally {
      setBusy(false)
    }
  }

  const available = review.images.filter(image => !review.handled.has(image.id))
  const [fullscreen, setFullscreen] = useState(false)
  const [detail, setDetail] = useState(false)
  const [view, setView] = useState<{ id: string; zoom: number; x: number; y: number } | null>(null)
  const canvas = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x: number; y: number } | null>(null)
  const current = review.current
  const zoom = view?.id === id ? view?.zoom ?? 1 : 1
  const x = view?.id === id ? view?.x ?? 0 : 0
  const y = view?.id === id ? view?.y ?? 0 : 0
  const index = available.findIndex(image => image.id === id)
  const latest = available[0]
  const arrivals = current ? available.filter(image => newestFirst(image, current) < 0).length : 0
  function choose(image?: ImageDTO) {
    if (!image || busy) return
    setView(null)
    setError(null)
    setReview(previous => ({ ...previous, current: image }))
  }
  useEffect(() => {
    const node = canvas.current
    if (!node || !id) return
    function wheel(event: WheelEvent) {
      event.preventDefault()
      event.stopPropagation()
      setView(previous => {
        const old = previous?.id === id ? previous : null
        return { id: id!, zoom: Math.min(4, Math.max(.5, (old?.zoom ?? 1) + (event.deltaY < 0 ? .15 : -.15))), x: old?.x ?? 0, y: old?.y ?? 0 }
      })
    }
    node.addEventListener('wheel', wheel, { passive: false })
    return () => node.removeEventListener('wheel', wheel)
  }, [id, inline])

  if (inline) {
    const timingLabel = timing?.id === id ? timing?.label : '执行用时 · 未记录'
    return <section className="production-canvas" aria-label="最近入库">
      <div className="production-canvas__stage" ref={canvas}
        onPointerDown={event => {
          if (event.button !== 0 || (event.target as HTMLElement).closest('button,a') || !id) return
          event.currentTarget.setPointerCapture(event.pointerId)
          drag.current = { x: event.clientX - x, y: event.clientY - y }
        }}
        onPointerMove={event => {
          if (drag.current && id) setView({ id, zoom, x: event.clientX - drag.current.x, y: event.clientY - drag.current.y })
        }}
        onLostPointerCapture={() => { drag.current = null }}>
        {current ? <img className="production-canvas__image" src={imageContentUrl(current.id)}
          alt="" draggable={false} style={{ transform: 'translate('+x+'px,'+y+'px) scale('+zoom+')' }} /> :
          !loadFailed && <div className="production-canvas__empty">{loading ? '正在读取最近入库' : '暂无待审作品'} {latest && <button className="ds-btn ds-btn--secondary" onClick={() => choose(latest)}>回看最新</button>}</div>}
        {arrivals > 0 && <button className="ds-btn ds-btn--primary ds-btn--sm production-canvas__incoming" onClick={() => choose(latest)}>较新图片 +{arrivals} · 查看最新</button>}
        {current && <div className="production-canvas__hud">
          <span>{Math.round(zoom * 100)}%</span>
          <button className="ds-btn ds-btn--ghost ds-btn--sm" onClick={() => setView(null)}>适应</button>
          <button className="ds-btn ds-btn--ghost ds-btn--sm" onClick={() => {
            const node = canvas.current
            if (node) setView({ id: current.id, zoom: Math.max(1, current.width / Math.min(current.width, node.clientWidth * .94, node.clientHeight * .94 * current.width / current.height)), x: 0, y: 0 })
          }}>1:1</button>
          <button className="ds-btn ds-btn--ghost ds-btn--sm" onClick={() => setFullscreen(true)}>全屏</button>
          <button className="ds-btn ds-btn--ghost ds-btn--sm" aria-expanded={detail} onClick={() => setDetail(value => !value)}>详情</button>
        </div>}
        {current && detail && <div className="production-canvas__detail">{current.id}<br />{current.width}×{current.height}<br />{timingLabel}</div>}
        {error && <div className="production-canvas__failure" role="alert">保存失败 <button className="ds-btn ds-btn--secondary ds-btn--sm" disabled={busy} onClick={() => void apply(error)}>重试</button></div>}
      </div>
      {loadFailed && <div className="production-canvas__load-error" role="alert">
        最近入库读取失败
        <button type="button" className="ds-btn ds-btn--secondary ds-btn--sm" onClick={onRetryLoad}>
          重试读取最近入库
        </button>
      </div>}
      <div className="production-canvas__bar">
        <div className="production-canvas__metadata">{current ? <><span title={current.id}>#{current.id.slice(0,8)}</span><span>{current.width}×{current.height}</span><span>{timingLabel}</span><span>{({ NEW: '待审', KEEP: '已保留', REJECT: '已淘汰', ARCHIVED: '已归档' } as Record<string, string>)[normalizeImageStatus(current)] ?? '未记录'}</span></> : null}</div>
        <div className="production-canvas__actions">
          <button className="ds-btn ds-btn--secondary ds-btn--sm" aria-label="上一张" disabled={busy || index <= 0} onClick={() => choose(available[index-1])}>←</button>
          <button className="ds-btn ds-btn--secondary ds-btn--sm" disabled={busy || !current} onClick={() => void apply('keep')}>✓ 保留</button>
          <button className="ds-btn ds-btn--secondary ds-btn--sm" disabled={busy || !current} onClick={() => void apply('favorite')}>{current?.favorite ? '★' : '☆'} 收藏</button>
          <button className="ds-btn ds-btn--danger ds-btn--sm" disabled={busy || !current} onClick={() => void apply('reject')}>✕ 淘汰</button>
          <button className="ds-btn ds-btn--secondary ds-btn--sm" aria-label="下一张" disabled={busy || index < 0 || index >= available.length-1} onClick={() => choose(available[index+1])}>→</button>
        </div>
        <span>{index+1} / {available.length}</span>
      </div>
      <div className="production-canvas__film">
        {available.map((image, i) => <button key={image.id} aria-label={'快审入库作品 ' + (i+1)} aria-pressed={id === image.id} onClick={() => choose(image)}><img src={imageThumbUrl(image.id)} alt="" /></button>)}
        <Link to="/gallery">打开图库 →</Link>
      </div>
      {fullscreen && index >= 0 && <ImageLightbox images={available} index={index} onNavigate={i => choose(available[i])} onClose={() => setFullscreen(false)} />}
    </section>
  }

  if (id) {
    return <ImageLightbox images={available} index={available.findIndex(image => image.id === id)}
      onNavigate={index => {
        if (!busy && available[index]) {
          setError(null)
          setReview(previous => ({ ...previous, current: available[index] }))
        }
      }}
      onClose={onClose} allowClose={!busy} renderActions={loading => <>
        <span>{timing?.id === id ? timing.label : '执行用时 · 未记录'}</span>
        <button type="button" className="ds-btn ds-btn--secondary" disabled={busy || loading} onClick={() => void apply('reject')}>淘汰</button>
        <button type="button" className="ds-btn ds-btn--primary" disabled={busy || loading} onClick={() => void apply('favorite')}>收藏</button>
        {error && <span role="alert">操作失败，请重试。</span>}
      </>} />
  }
  return (
    <Modal open onClose={onClose} title="最近入库快审">
      <div role="status">
        <p>没有更早的待快审作品。新图入库后会自动显示。</p>
        {available[0] && <button type="button" className="ds-btn ds-btn--secondary"
          onClick={() => setReview(previous => ({ ...previous, current: available[0] }))}>查看剩余作品</button>}
      </div>
    </Modal>
  )
}
