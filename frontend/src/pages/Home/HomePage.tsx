import { useEffect, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { imageApi, mobileReviewApi, type MobileReviewRuntimeState } from '../../api/client'
import { subscribeJobOutput, useJobStore } from '../../stores/jobStore'
import { imagePreviewUrl, shortJobId, type ImageDTO } from '../../types/workbench'
import { QueuePanel } from '../Generate/components/QueuePanel'
import { newestFirst, RecentQuickReview } from './RecentQuickReview'
import './home.css'

const noImages: ImageDTO[] = []

const bridgeLabels: Record<MobileReviewRuntimeState, string> = {
  RUNNING: '在线',
  STOPPED: '离线',
  STARTING: '启动中',
  STOPPING: '停止中',
  PORT_CONFLICT: '端口冲突',
  ERROR: '故障',
}

export default function HomePage() {
  const { queue, snapshotFailed, sseConnected } = useJobStore()
  const running = snapshotFailed ? null : queue?.running
  const { hash } = useLocation()
  const runningId = running?.id
  const stage = running?.stages.find(item => item.status === 'RUNNING')
  const produced = running ? new Set(running.items.flatMap(item => item.image_id ? [item.image_id] : [])).size : null
  const [images, setImages] = useState<ImageDTO[] | null>(null)
  const [quickReview, setQuickReview] = useState<{ selected: ImageDTO | null } | null>(null)
  const [imageReload, setImageReload] = useState(0)
  const rejected = useRef(new Set<string>())
  const completedCount = running?.completed_count

  const [failed, setFailed] = useState(false)
  const [reload, setReload] = useState(0)

  const [rate, setRate] = useState<number | 'offline' | null>(null)
  const [bridge, setBridge] = useState<MobileReviewRuntimeState | null>(null)

  useEffect(() => {
    let request: AbortController | undefined
    function refresh() {
      if (document.visibilityState === 'hidden') return
      request?.abort()
      const current = new AbortController()
      request = current
      if (!navigator.onLine) {
        setRate('offline')
        setBridge(null)
        return
      }
      void imageApi.recentProduction(current.signal).then(
        result => { if (!current.signal.aborted) setRate(result.total) },
        () => { if (!current.signal.aborted) setRate(null) },
      )
      void mobileReviewApi.runtime(current.signal).then(
        result => { if (!current.signal.aborted) setBridge(result.state) },
        () => { if (!current.signal.aborted) setBridge(null) },
      )
    }
    refresh()
    const timer = window.setInterval(refresh, 60_000)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('online', refresh)
    window.addEventListener('offline', refresh)
    return () => {
      request?.abort()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('online', refresh)
      window.removeEventListener('offline', refresh)
    }
  }, [reload])

  useEffect(() => {
    let timer: number | undefined
    function output() {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => setImageReload(value => value + 1), 300)
    }
    const unsubscribe = subscribeJobOutput(output)
    return () => { unsubscribe(); window.clearTimeout(timer) }
  }, [])

  useEffect(() => {
    function refreshImages() {
      if (document.visibilityState === 'visible') setImageReload(value => value + 1)
    }
    const timer = sseConnected ? undefined : window.setInterval(refreshImages, 30_000)
    document.addEventListener('visibilitychange', refreshImages)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refreshImages)
    }
  }, [sseConnected])

  useEffect(() => {
    let active = true
    void Promise.all((['NEW', 'KEEP', 'ARCHIVED'] as const).map(status => imageApi.list({
      status, sort: 'created_desc', page: 1, page_size: 6,
    }))).then(pages => {
      if (!active) return
      const unique = new Map(pages.flatMap(page => page.items.map(image => [image.id, image] as const)))
      setImages([...unique.values()].filter(image => !rejected.current.has(image.id)).sort(newestFirst).slice(0, 6))
      setFailed(false)
    }, () => {
      if (active) setFailed(true)
    })
    return () => { active = false }
  }, [runningId, completedCount, reload, imageReload, sseConnected])

  useEffect(() => {
    if (hash === '#production-queue') document.getElementById('production-queue')?.scrollIntoView()
  }, [hash])

  const [desktop, setDesktop] = useState(() => window.matchMedia?.('(min-width: 901px)').matches ?? false)
  useEffect(() => {
    const media = window.matchMedia?.('(min-width: 901px)')
    if (!media) return
    const update = () => setDesktop(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])

  function onRejected(id: string) {
    rejected.current.add(id)
    setImages(list => list?.filter(image => image.id !== id) ?? null)
  }

  const overview = <>
      <section className="production__status" aria-label="服务概况">
        <span data-tone={snapshotFailed || !queue ? 'unknown' : queue.worker.running ? 'ok' : 'error'}>
          队列 Worker · {snapshotFailed || !queue ? '未知' : queue.worker.running ? '在线' : '离线'}
        </span>
        <span data-tone={snapshotFailed || !queue ? 'unknown' : queue.worker.queue_paused ? 'warn' : queue.worker.running ? 'ok' : 'error'}>
          {snapshotFailed || !queue ? '队列状态未知' : queue.worker.queue_paused ? '队列已暂停' : queue.worker.running ? '队列可调度' : '队列未运行'}
        </span>
        <span data-tone={bridge === 'RUNNING' ? 'ok' : bridge === 'ERROR' || bridge === 'PORT_CONFLICT' ? 'error' : 'unknown'}>
          手机审核桥 · {bridge ? bridgeLabels[bridge] : '未知'}
        </span>
        <Link className="ds-btn ds-btn--ghost ds-btn--sm" to="/settings?section=runtime">管理手机审核桥</Link>
        <span data-tone="unknown">过滤口 · 未接入</span>
      </section>
      <div className="production__metrics">
        <section aria-labelledby="production-rate">
          <h2 id="production-rate">最近 10 分钟出图</h2>
          {typeof rate === 'number' ? <>
            <p className="production__count"><strong>{(rate / 10).toFixed(1)}</strong> 张 / 分钟</p>
            <p>{rate} 张成品入库</p>
          </> : <p>{rate === 'offline' ? '连接离线' : '统计未知'}</p>}
        </section>
        <section aria-labelledby="production-current">
          <h2 id="production-current">当前批次</h2>
          {snapshotFailed || !queue ? <p role="status">{snapshotFailed ? '队列状态暂不可用' : '正在读取队列'}</p> : running ? <>
            <p className="production__count">已出 <strong>{produced}</strong> / 计划 {running.requested_count} 张</p>
            <progress aria-label="本批出图进度" value={produced ?? 0} max={running.requested_count} />
            <p>批次 {shortJobId(running.id)}{stage && <> · {stage.module_id}</>}</p>
          </> : <p>暂无运行批次</p>}
        </section>
        <section aria-labelledby="production-waiting">
          <h2 id="production-waiting">待运行</h2>
          {snapshotFailed || !queue ? <p>状态未知</p> : <>
            <p className="production__count"><strong>{queue.queued.length}</strong> 批</p>
            <p>{queue.paused.length} 批暂停</p>
          </>}
        </section>
      </div>
  </>

  return (
    <div className="production">
      {!desktop && overview}
      <div className="production__columns">
        {desktop ? <RecentQuickReview inline images={images ?? noImages} selected={null} onClose={() => {}} onRejected={onRejected}
          loading={!images && !failed} loadFailed={failed} onRetryLoad={() => {
            setFailed(false)
            setImageReload(value => value + 1)
          }} /> :
        <section className="production__panel production__mobile-preview" aria-labelledby="production-recent">
          <div className="production__links">
            <h2 id="production-recent">最近入库</h2>
            <button type="button" className="ds-btn ds-btn--secondary ds-btn--sm"
              onClick={() => setQuickReview({ selected: images?.[0] ?? null })}>快审</button>
            <Link className="ds-btn ds-btn--ghost ds-btn--sm" to="/gallery">打开图库</Link>
            <Link className="ds-btn ds-btn--ghost ds-btn--sm" to="/gallery?status=NEW&review=1">继续审核</Link>
            <button type="button" className="ds-btn ds-btn--ghost ds-btn--sm" onClick={() => setReload(value => value + 1)}>刷新</button>
          </div>
          {failed && <p role="alert">最近入库读取失败</p>}
          {!failed && !images?.length && <p>{images ? '暂无入库作品' : '正在读取最近入库'}</p>}
          {!!images?.length && <div className="production__strip">
            {images.map((image, index) => (
              <button type="button" key={image.id} onClick={() => setQuickReview({ selected: image })}
                aria-label={'快审入库作品 ' + (index + 1)}>
                <img src={imagePreviewUrl(image.id)} alt="" loading="lazy" />
              </button>
            ))}
          </div>}
        </section>}
        <div id="production-queue" className="production__panel">
          {desktop && overview}
          {!snapshotFailed && queue ? <QueuePanel compactMaintenance /> : <h2>生产队列</h2>}
        </div>
      </div>
      {quickReview && <RecentQuickReview images={images ?? noImages} selected={quickReview.selected}
        onClose={() => setQuickReview(null)} onRejected={onRejected} />}
      <div className="production__tools">
        <details><summary>手动补单</summary><Link to="/generate">打开手动工作台</Link></details>
        <details><summary>更多工具</summary><div className="production__links">

          <Link to="/prompts">词库、配方与历史</Link><Link to="/assets">素材</Link><Link to="/settings">设置</Link>
        </div></details>
      </div>
    </div>
  )
}
