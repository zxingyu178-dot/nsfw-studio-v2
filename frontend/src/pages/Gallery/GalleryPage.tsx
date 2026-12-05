import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { ApiRequestError, imageApi, reviewSessionApi, type ImageStatsParams, type ReviewSessionSummaryDTO } from '../../api/client'
import { emptyWorkbenchSnapshot } from '../../stores/workbenchStore'
import { Button, ConfirmModal } from '../../components/ui'
import {
  IMAGE_STATUS_LABEL,
  modelLabel,
  normalizeImageStatus,
  shortJobId,
  type CleanupRejectedResult,
  type ImageDTO,
  type ImageReviewStatus,
} from '../../types/workbench'
import { ImageLightbox } from '../../components/ImageLightbox'
import { LightboxInfoPanel } from '../../components/LightboxInfoPanel'
import { promptLinkLabel, usePromptInfo } from '../../components/imageMeta'
import { ReviewMode, type ReviewPageLoader } from './ReviewMode'
import {
  useGalleryQuery,
  type GalleryCategory,
  type GalleryModel,
  type GallerySeries,
  type GallerySource,
  type GallerySubmitSource,
} from './hooks/useGalleryQuery'
import { useGallerySelection } from './hooks/useGallerySelection'
import { useGalleryPrefs } from './hooks/useGalleryPrefs'
import { createReviewSessionAdapter, sameReviewScope, type ReviewSessionAdapter } from './hooks/useReviewSession'
import { GalleryToolbar } from './components/GalleryToolbar'
import { GalleryGrid } from './components/GalleryGrid'
import { GallerySelectionBar } from './components/GallerySelectionBar'
import { GalleryGroupView } from './components/GalleryGroupView'
import { GalleryDetailDrawer } from './components/GalleryDetailDrawer'
import { GalleryActiveFilters, type GalleryFilterChip } from './components/GalleryActiveFilters'
import { CleanupRejectedDialog } from './components/CleanupRejectedDialog'
import { ResumeReviewDialog } from './components/ResumeReviewDialog'
import { GallerySidebar, type GallerySidebarKey } from './components/GallerySidebar'
import './gallery.css'

/**
 * 图库（§四十五-§四十九；Phase 0.11：分页 + 缩略图懒加载 + 审核体系 + Review Mode + 废片清理）。
 * Phase 0.12 Task9：拆分为 Toolbar / Grid / Card / GroupView / SelectionBar / DetailDrawer /
 * CleanupDialog + useGalleryQuery / useGallerySelection hooks；本文件仅做编排，行为不变。
 */

interface UndoEntry {
  imageId: string
  status?: ImageReviewStatus
  favorite?: boolean
  label: string
}

type BatchReviewStatus = 'KEEP' | 'REJECT' | 'ARCHIVED'

interface PendingBatchReview {
  status: BatchReviewStatus
  ids: string[]
}

const BATCH_STATUS_LIMIT = 500
/** v0.37.3：废片删除每批张数——批量小才能持续刷新进度，单个请求也不会超时 */
const CLEANUP_BATCH_SIZE = 50

/** 当前筛选一览的显示标签：与工具栏下拉 / 手机摘要同口径。 */
const SUBMIT_SOURCE_FILTER_LABEL: Record<string, string> = {
  ai: 'AI 提交', web: '网页提交', resume: '续跑', none: '未记录',
}
const SOURCE_FILTER_LABEL: Record<string, string> = { comfyui: '生成', import: 'V1 导入' }
const CATEGORY_FILTER_LABEL: Record<string, string> = { anime: '动漫', imported: '导入' }

function batchActionLabel(status: BatchReviewStatus): string {
  if (status === 'KEEP') return '保留'
  if (status === 'REJECT') return '淘汰'
  return '归档'
}

export default function GalleryPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const navigate = useNavigate()
  const jobFilter = searchParams.get('job')
  const sourceParam = searchParams.get('source')
  const categoryParam = searchParams.get('category')
  const seriesParam = searchParams.get('series')
  const modelParam = searchParams.get('model')
  const jobSourceParam = searchParams.get('job_source')
  const searchParam = searchParams.get('q') ?? ''
  const statusParam = searchParams.get('status')
  // 提示词版本筛选走 URL（?prompt=<id>&prompt_version=<id>），与手机图库「只看同提示词版本」同口径
  const promptParam = searchParams.get('prompt') ?? ''
  const promptVersionParam = searchParams.get('prompt_version') ?? ''
  const sourceFilter: GallerySource =
    sourceParam === 'comfyui' || sourceParam === 'import' ? sourceParam : ''
  const categoryFilter: GalleryCategory =
    categoryParam === 'anime' || categoryParam === 'imported' ? categoryParam : ''
  // 0024：系列过滤走 URL（?series=末世后宫），刷新/分享链接后筛选仍然有效
  const seriesFilter: GallerySeries = seriesParam ?? ''
  // 底模过滤同样走 URL（?model=NoobAI-XL-v1.1.safetensors）
  const modelFilter: GalleryModel = modelParam ?? ''
  // 提交来源过滤走 URL（?job_source=ai|web|resume|none）；非法值由下方 effect 清理
  const submitSourceFilter: GallerySubmitSource =
    jobSourceParam === 'ai' || jobSourceParam === 'web' || jobSourceParam === 'resume'
      || jobSourceParam === 'none'
      ? jobSourceParam
      : ''

  const [view, setView] = useState<'flat' | 'group'>('flat')
  // 0024：系列下拉的候选（来自 /api/v1/images/series，随新任务产生自动更新）
  const [seriesOptions, setSeriesOptions] = useState<{ series: string; count: number }[]>([])
  // 底模下拉候选（来自 /api/v1/images/models，按任务快照统计）
  const [modelOptions, setModelOptions] = useState<{ model: string; count: number }[]>([])
  // 提交来源下拉候选（来自 /api/v1/images/job-sources，含四分类计数）
  const [submitSourceOptions, setSubmitSourceOptions] = useState<{ value: string; count: number }[]>([])

  useEffect(() => {
    // 兼容尚未提供系列清单端点的旧前端 API / 测试桩；系列只是增强筛选，
    // 缺失时保持空候选，不应阻断图库主体。
    if (typeof imageApi.series !== 'function') return
    let alive = true
    imageApi.series()
      .then((res) => { if (alive) setSeriesOptions(res.items ?? []) })
      .catch(() => { /* 后端未迁移/无系列时保持空列表，不影响图库主体 */ })
    return () => { alive = false }
  }, [])

  useEffect(() => {
    if (typeof imageApi.models !== 'function') return
    let alive = true
    imageApi.models()
      .then((res) => { if (alive) setModelOptions(res.items ?? []) })
      .catch(() => { /* 旧后端/无底模记录时保持空候选，不影响图库主体 */ })
    return () => { alive = false }
  }, [])

  useEffect(() => {
    // 旧后端 / 测试桩可能没有 jobSources：保持固定四项无计数，不阻断图库主体。
    if (typeof imageApi.jobSources !== 'function') return
    let alive = true
    imageApi.jobSources()
      .then((res) => { if (alive) setSubmitSourceOptions(res.items ?? []) })
      .catch(() => { /* 旧后端未迁移时保持空候选 */ })
    return () => { alive = false }
  }, [])

  const tab = statusParam === 'NEW' || statusParam === 'ARCHIVED' || statusParam === 'FAVORITE' ? statusParam : 'ALL'
  const subStatus = statusParam === 'KEEP' || statusParam === 'REJECT' ? statusParam : ''
  const activeSidebar: GallerySidebarKey = subStatus || tab
  const galleryRef = useRef<HTMLElement>(null)
  const overlayOpenRef = useRef(false)
  const canPrepend = useCallback(() => {
    const scroller = galleryRef.current?.querySelector('.gal-results') ?? galleryRef.current?.closest('.app-shell__main')
    return !overlayOpenRef.current && (scroller?.scrollTop ?? window.scrollY ?? 0) <= 1
  }, [])
  const query = useGalleryQuery(
    jobFilter, sourceFilter, categoryFilter, seriesFilter, tab, subStatus, modelFilter,
    submitSourceFilter, searchParam, promptParam, promptVersionParam, canPrepend,
  )
  const selection = useGallerySelection()
  const prefs = useGalleryPrefs()
  // 筛选徽标需要可读的提示词名称与版本号；名称读取失败时退回显示 ID，不阻断图库。
  const promptFilterInfo = usePromptInfo(promptParam || null, promptVersionParam || null)
  const promptFilterLabel = promptLinkLabel(promptFilterInfo)

  const [detail, setDetail] = useState<ImageDTO | null>(null)
  const detailTimer = useRef<number | null>(null)

  const [selectingAll, setSelectingAll] = useState(false)
  const [batchBusy, setBatchBusy] = useState(false)
  const [pendingBatchReview, setPendingBatchReview] = useState<PendingBatchReview | null>(null)
  const [importProgress, setImportProgress] = useState<{ done: number; total: number } | null>(null)
  const importInputRef = useRef<HTMLInputElement | null>(null)
  const [notice, setNotice] = useState<{ text: string; undoable?: boolean } | null>(null)
  const [canUndo, setCanUndo] = useState(false)
  const undoStack = useRef<UndoEntry[]>([])
  const [groupPreview, setGroupPreview] = useState<{ ids: string[]; index: number } | null>(null)
  const [lightboxImage, setLightboxImage] = useState<ImageDTO | null>(null)
  const lightboxImages = lightboxImage && !query.items.some(image => image.id === lightboxImage.id)
    ? [lightboxImage, ...query.items] : query.items
  const lightboxIndex = lightboxImages.findIndex(image => image.id === lightboxImage?.id)

  // v0.37.4：点击「开始审核」若发现未完成批次，先让用户选「继续上次 / 新建一批」
  const [resumePrompt, setResumePrompt] = useState<ReviewSessionSummaryDTO | null>(null)
  const [reviewSession, setReviewSession] = useState<{
    loader: ReviewPageLoader
    adapter?: ReviewSessionAdapter
    title?: string
    total?: number
    statsParams?: ImageStatsParams
  } | null>(null)
  const autoReviewTriggeredRef = useRef(false)
  const [cleanupPreview, setCleanupPreview] = useState<CleanupRejectedResult | null>(null)
  const [cleanupImageIds, setCleanupImageIds] = useState<string[] | null>(null)
  // v0.37.2：「删除淘汰图」点击后立即开弹窗并显示"统计中"，避免后台统计耗时期间毫无反馈
  const [cleanupLoading, setCleanupLoading] = useState(false)
  const [cleanupDeleting, setCleanupDeleting] = useState(false)
  // v0.37.3：按批删除的可视进度（done/total），避免单个长请求让用户以为卡死
  const [cleanupProgress, setCleanupProgress] = useState<{ done: number; total: number } | null>(null)
  const cleanupRequestRef = useRef(0)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  // 覆盖层打开时，搜索框已被遮住：快捷键必须让位给弹层/抽屉自身的按键处理。
  const overlayOpen = detail !== null || lightboxImage !== null || groupPreview !== null || resumePrompt !== null ||
    reviewSession !== null || pendingBatchReview !== null || cleanupPreview !== null ||
    cleanupImageIds !== null || cleanupLoading
  overlayOpenRef.current = overlayOpen

  // “/” 快速聚焦图库搜索；输入框/下拉聚焦或覆盖层打开时不抢占按键。
  useEffect(() => {
    if (overlayOpen) return
    function onKey(event: KeyboardEvent): void {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target instanceof HTMLElement ? event.target : null
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return
      event.preventDefault()
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [overlayOpen])

  useEffect(() => {
    if (sourceParam === null || sourceFilter !== '') return
    const next = new URLSearchParams(searchParams)
    next.delete('source')
    setSearchParams(next, { replace: true })
  }, [searchParams, setSearchParams, sourceFilter, sourceParam])

  useEffect(() => {
    if (categoryParam === null || categoryFilter !== '') return
    const next = new URLSearchParams(searchParams)
    next.delete('category')
    setSearchParams(next, { replace: true })
  }, [searchParams, setSearchParams, categoryFilter, categoryParam])

  useEffect(() => {
    // 清理非法提交来源参数（如 ?job_source=foo），避免 URL 与 UI 长期不一致
    if (jobSourceParam === null || submitSourceFilter !== '') return
    const next = new URLSearchParams(searchParams)
    next.delete('job_source')
    setSearchParams(next, { replace: true })
  }, [searchParams, setSearchParams, submitSourceFilter, jobSourceParam])

  useEffect(() => {
    // 版本筛选必须依附提示词；手改 URL 只留 prompt_version 时清理，避免静默失效。
    if (!promptVersionParam || promptParam) return
    const next = new URLSearchParams(searchParams)
    next.delete('prompt_version')
    setSearchParams(next, { replace: true })
  }, [searchParams, setSearchParams, promptParam, promptVersionParam])

  // 按任务分组：进入 group 视图且无 jobFilter 时加载第一页
  useEffect(() => {
    if (view !== 'group' || jobFilter) return
    query.resetGroups()
    query.loadGroups(1)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, jobFilter, query.loadGroups])

  function applyJobFilter(jobId: string | null): void {
    const next = new URLSearchParams(searchParams)
    if (jobId) next.set('job', jobId)
    else next.delete('job')
    setSearchParams(next)
  }

  function applySourceFilter(source: GallerySource): void {
    const next = new URLSearchParams(searchParams)
    if (source) next.set('source', source)
    else next.delete('source')
    setSearchParams(next)
  }

  function applyCategoryFilter(category: GalleryCategory): void {
    const next = new URLSearchParams(searchParams)
    if (category) next.set('category', category)
    else next.delete('category')
    setSearchParams(next)
  }

  function applySeriesFilter(series: GallerySeries): void {
    const next = new URLSearchParams(searchParams)
    if (series) next.set('series', series)
    else next.delete('series')
    setSearchParams(next)
  }

  function applyModelFilter(model: GalleryModel): void {
    const next = new URLSearchParams(searchParams)
    if (model) next.set('model', model)
    else next.delete('model')
    setSearchParams(next)
  }

  function applySubmitSourceFilter(jobSource: GallerySubmitSource): void {
    const next = new URLSearchParams(searchParams)
    if (jobSource) next.set('job_source', jobSource)
    else next.delete('job_source')
    setSearchParams(next)
  }

  function applyPromptVersionFilter(promptId: string | null, versionId: string | null): void {
    const next = new URLSearchParams(searchParams)
    if (promptId) {
      next.set('prompt', promptId)
      if (versionId) next.set('prompt_version', versionId)
      else next.delete('prompt_version')
    } else {
      next.delete('prompt')
      next.delete('prompt_version')
    }
    setSearchParams(next)
  }

  function applySearch(value: string): void {
    const next = new URLSearchParams(searchParams)
    const term = value.trim()
    if (term) next.set('q', term)
    else next.delete('q')
    if (next.toString() !== searchParams.toString()) setSearchParams(next)
  }

  function applyStatusFilter(key: GallerySidebarKey): void {
    const next = new URLSearchParams(searchParams)
    if (key === 'ALL') next.delete('status')
    else next.set('status', key)
    if (next.toString() !== searchParams.toString()) setSearchParams(next)
  }

  /** 清空图库筛选（保留排序与布局）：用于筛选无结果时的空态出口。 */
  function clearAllFilters(): void {
    const next = new URLSearchParams(searchParams)
    for (const key of ['job', 'source', 'category', 'series', 'model', 'job_source', 'status', 'q', 'prompt', 'prompt_version']) {
      next.delete(key)
    }
    if (next.toString() !== searchParams.toString()) setSearchParams(next)
  }

  function handleUpdated(updated: ImageDTO): void {
    query.applyItemUpdated(updated)
    setDetail((current) => (current && current.id === updated.id ? updated : current))
  }

  /** Phase 0.18 C：卡片 hover 操作层的收藏切换（失败回写到页面错误条）。 */
  async function handleToggleFavorite(image: ImageDTO): Promise<void> {
    try {
      handleUpdated(await imageApi.favorite(image.id, !image.favorite))
    } catch (err) {
      query.setError(err instanceof ApiRequestError ? err.message : '收藏操作失败')
    }
  }

  useEffect(() => {
    return () => {
      if (detailTimer.current !== null) window.clearTimeout(detailTimer.current)
    }
  }, [])

  function handleCardClick(image: ImageDTO): void {
    if (selection.selectMode) {
      selection.toggleSelect(image.id)
      return
    }
    if (detailTimer.current !== null) window.clearTimeout(detailTimer.current)
    detailTimer.current = window.setTimeout(() => {
      detailTimer.current = null
      setDetail(image)
    }, 220)
  }

  function handleCardDoubleClick(image: ImageDTO): void {
    if (detailTimer.current !== null) {
      window.clearTimeout(detailTimer.current)
      detailTimer.current = null
    }
    if (selection.selectMode) return
    setLightboxImage(image)
  }

  function openLightboxAt(image: ImageDTO): void {
    setLightboxImage(image)
  }

  async function selectCurrentFilter(): Promise<void> {
    setSelectingAll(true)
    query.setError(null)
    setNotice(null)
    try {
      const { page: _page, page_size: _pageSize, ...filters } = query.listQuery()
      const result = await imageApi.ids(filters)
      selection.setSelectedIds(result.ids)
      if (result.truncated || result.total > result.ids.length) {
        setNotice({ text: `仅选中前 ${result.ids.length} 张（当前筛选共 ${result.total} 张）` })
      }
    } catch (err) {
      query.setError(err instanceof ApiRequestError ? err.message : '全选当前筛选失败')
    } finally {
      setSelectingAll(false)
    }
  }

  /** 批量审核按后端上限顺序分块；失败时保留选择，便于用户判断后续动作。 */
  async function batchReview(status: BatchReviewStatus, ids: string[]): Promise<void> {
    if (ids.length === 0) return
    const action = batchActionLabel(status)
    let processed = 0
    let updated = 0
    setBatchBusy(true)
    query.setError(null)
    setNotice({ text: `${action}中 0/${ids.length}` })
    try {
      for (let start = 0; start < ids.length; start += BATCH_STATUS_LIMIT) {
        const chunk = ids.slice(start, start + BATCH_STATUS_LIMIT)
        // 后端限制每次最多 500 个 ID，必须保持顺序逐块提交。
        // eslint-disable-next-line no-await-in-loop
        const result = await imageApi.batchStatus({ image_ids: chunk, status })
        processed += chunk.length
        updated += result.updated ?? chunk.length
        setNotice({ text: `${action}中 ${processed}/${ids.length}` })
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : '批量操作失败'
      query.setError(`${action}失败：已成功 ${updated}/${ids.length} 张；${message}`)
      setNotice(null)
      return
    } finally {
      setBatchBusy(false)
    }
    setNotice({ text: `已${action} ${updated} 张` })
    query.loadFirst()
    selection.exitSelect()
  }

  function requestBatchReview(status: BatchReviewStatus): void {
    const ids = [...selection.selectedIds]
    if (ids.length === 0) return
    if ((status === 'REJECT' || status === 'ARCHIVED') && ids.length > 100) {
      setPendingBatchReview({ status, ids })
      return
    }
    void batchReview(status, ids)
  }

  async function batchFavorite(): Promise<void> {
    const ids = selection.selectedIds
    if (ids.length === 0) return
    setNotice(null)
    try {
      for (const id of ids) {
        // eslint-disable-next-line no-await-in-loop
        handleUpdated(await imageApi.favorite(id, true))
      }
      setNotice({ text: `已收藏 ${ids.length} 张` })
      selection.exitSelect()
    } catch (err) {
      query.setError(err instanceof ApiRequestError ? err.message : '批量收藏失败')
    }
  }

  async function handleImport(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (files.length === 0 || importProgress) return
    query.setError(null)
    setNotice(null)
    setImportProgress({ done: 0, total: files.length })
    let imported = 0
    let duplicates = 0
    let failed = 0
    const failureMessages: string[] = []
    for (let index = 0; index < files.length; index += 1) {
      try {
        const result = await imageApi.importFiles([files[index]])
        imported += result.imported_count
        duplicates += result.duplicate_count
        failed += result.failed_count
        if (result.failed.length > 0) {
          failureMessages.push(`${result.failed[0].filename}：${result.failed[0].message}`)
        }
      } catch (err) {
        failed += 1
        failureMessages.push(`${files[index].name}：${err instanceof ApiRequestError ? err.message : '导入失败'}`)
      }
      setImportProgress({ done: index + 1, total: files.length })
    }
    setImportProgress(null)
    setNotice({
      text: `导入完成：成功 ${imported} · 已存在 ${duplicates} · 失败 ${failed}${
        failureMessages.length > 0 ? `（${failureMessages.slice(0, 3).join('；')}）` : ''
      }`,
    })
    query.loadFirst()
  }

  function recordUndo(entry: UndoEntry): void {
    undoStack.current.push(entry)
    if (undoStack.current.length > 20) undoStack.current.shift()
    setCanUndo(true)
  }

  async function undoLast(): Promise<void> {
    const entry = undoStack.current.pop()
    setCanUndo(undoStack.current.length > 0)
    if (!entry) return
    try {
      if (entry.status !== undefined) {
        handleUpdated(await imageApi.setStatus(entry.imageId, { status: entry.status }))
      }
      if (entry.favorite !== undefined) {
        handleUpdated(await imageApi.favorite(entry.imageId, entry.favorite))
      }
      setNotice({ text: `已撤销${entry.label}` })
    } catch (err) {
      query.setError(err instanceof ApiRequestError ? err.message : '撤销失败')
    }
  }

  async function quickReview(status: 'KEEP' | 'REJECT'): Promise<void> {
    if (!detail) return
    const prev = normalizeImageStatus(detail)
    recordUndo({ imageId: detail.id, status: prev, label: status === 'KEEP' ? '保留' : '淘汰' })
    try {
      handleUpdated(await imageApi.setStatus(detail.id, { status }))
      setNotice({ text: `已${status === 'KEEP' ? '保留' : '淘汰'}`, undoable: true })
    } catch (err) {
      query.setError(err instanceof ApiRequestError ? err.message : '操作失败')
    }
  }

  async function quickFavorite(): Promise<void> {
    if (!detail) return
    const next = !detail.favorite
    recordUndo({ imageId: detail.id, favorite: detail.favorite, label: next ? '收藏' : '取消收藏' })
    try {
      handleUpdated(await imageApi.favorite(detail.id, next))
      setNotice({ text: next ? '已收藏' : '已取消收藏', undoable: true })
    } catch (err) {
      query.setError(err instanceof ApiRequestError ? err.message : '操作失败')
    }
  }

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return
      }
      if (lightboxImage !== null || groupPreview !== null || reviewSession !== null) return
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault()
        void undoLast()
        return
      }
      if (!detail) return
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        const index = query.items.findIndex((item) => item.id === detail.id)
        if (index < 0) return
        const next = event.key === 'ArrowLeft' ? index - 1 : index + 1
        if (next >= 0 && next < query.items.length) setDetail(query.items[next])
        return
      }
      if (event.key === 'k' || event.key === 'K') void quickReview('KEEP')
      if (event.key === 'r' || event.key === 'R') void quickReview('REJECT')
      if (event.key === 'f' || event.key === 'F') void quickFavorite()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  })

  function useAsInput(image: ImageDTO): void {
    const snapshot = emptyWorkbenchSnapshot()
    snapshot.input_images = [{ role: 'source', image_id: image.id }]
    snapshot.generation_mode = 'image'
    setDetail(null)
    navigate('/generate', { state: { workbench: snapshot, replace: false } })
  }

  /** 打开审核模式：resume=指定会话断点续看；否则按 only_new 新建批次。 */
  function openReviewSession(options: {
    resume?: ReviewSessionSummaryDTO | null
    abandonSessionId?: string | null
  }): void {
    const adapter = createReviewSessionAdapter(
      { status: 'NEW', sort: 'created_desc' },
      options.resume
        ? { resume: options.resume }
        : { newBatch: { mode: 'only_new', abandonSessionId: options.abandonSessionId ?? null } },
    )
    setReviewSession({
      title: '图库审核',
      statsParams: { status: 'NEW' },
      adapter,
      loader: {
        loadPage: (page) => adapter.loadPage(page),
      },
    })
  }

  /** Phase 0.13：开始审核 → 冻结式审核会话（/api/v1/review/*，与手机桥共用 ImageReviewSessionService）。
   *  v0.37.4：先查最近 ACTIVE 批次；有未完成进度则弹窗让用户决定继续还是新建，避免"点开却是空白/旧批次"。 */
  async function startReview(): Promise<void> {
    const filter = { status: 'NEW', sort: 'created_desc' }
    try {
      const latest = await reviewSessionApi.latestSession()
      const remaining = latest.total_count - latest.seen_count
      if (latest.status === 'ACTIVE' && remaining > 0 && sameReviewScope(latest.filter, filter)) {
        setResumePrompt(latest)
        return
      }
    } catch {
      // 404=从未建过会话；其他错误（如后端重启）也不阻断开始审核，直接开新批
    }
    openReviewSession({})
  }

  // 首页“继续审核”只读深链：打开审核容器后由适配器只读查询 latest；
  // 没有可恢复批次时显示空/结束态，不自动创建或放弃会话。
  useEffect(() => {
    if (searchParams.get('review') !== '1') {
      autoReviewTriggeredRef.current = false
      return
    }
    if (autoReviewTriggeredRef.current) return
    autoReviewTriggeredRef.current = true
    const adapter = createReviewSessionAdapter({ status: 'NEW', sort: 'created_desc' })
    setReviewSession({
      title: '图库审核',
      statsParams: { status: 'NEW' },
      adapter,
      loader: { loadPage: (page) => adapter.loadPage(page) },
    })
    const next = new URLSearchParams(searchParams)
    next.delete('review')
    setSearchParams(next, { replace: true })
  }, [searchParams, setSearchParams])

  /** 当前是否有可带入审核的筛选（任务/提示词版本/提交来源/底模/系列/分类/来源/状态）。 */
  const reviewScopeActive = Boolean(
    jobFilter || promptParam || submitSourceFilter || modelFilter || seriesFilter
    || categoryFilter || sourceFilter || subStatus || searchParam.trim(),
  ) || tab !== 'ALL'

  /** 按当前图库筛选直接审核：不新建冻结会话，分页 loader + 同口径统计，
   *  打标走 imageApi.setStatus（与静态集合模式一致），适合“先筛 AI/底模再逐张过”。 */
  function startFilteredReview(): void {
    const { page: _page, page_size: pageSize, ...filters } = query.listQuery()
    const statsParams = query.buildStatsParams()
    setReviewSession({
      title: '审核当前筛选',
      statsParams,
      loader: {
        loadPage: (page) =>
          imageApi
            .list({ ...filters, sort: 'created_asc', page, page_size: pageSize })
            .then((p) => ({ items: p.items, has_next: p.has_next, total: p.total })),
      },
    })
  }

  /** Phase 0.11.1：按 Job 打开 Review Mode——取消 page_size=100 上限，分页拉全直到 has_next=false */
  function startReviewJob(jobId: string): void {
    setReviewSession({
      title: `任务 ${shortJobId(jobId)}`,
      statsParams: { job_id: jobId },
      loader: {
        loadPage: (page) =>
          imageApi
            .list({ job_id: jobId, sort: 'created_asc', page, page_size: query.listQuery().page_size })
            .then((p) => ({ items: p.items, has_next: p.has_next, total: p.total })),
      },
    })
  }

  /** 废片清理——全局入口不传 image_ids，多选入口冻结当前选择并复用同一确认对话框。 */
  async function openCleanup(imageIds?: string[]): Promise<void> {
    const targetIds = imageIds ? [...imageIds] : null
    const requestId = ++cleanupRequestRef.current
    setCleanupImageIds(targetIds)
    setCleanupPreview(null)
    setCleanupLoading(true)  // 立即反馈：弹窗先出现，统计完成后再填充数字
    query.setError(null)
    try {
      const result = await imageApi.cleanupRejected({
        ...(targetIds ? { image_ids: targetIds } : {}),
        confirm: false,
      })
      if (cleanupRequestRef.current === requestId) setCleanupPreview(result)
    } catch (err) {
      if (cleanupRequestRef.current === requestId) {
        setCleanupImageIds(null)
        query.setError(err instanceof ApiRequestError ? err.message : '无法预览废片清理')
      }
    } finally {
      if (cleanupRequestRef.current === requestId) setCleanupLoading(false)
    }
  }

  function cancelCleanup(): void {
    cleanupRequestRef.current += 1  // 取消后忽略仍在途的预览结果，避免弹窗又弹出
    setCleanupPreview(null)
    setCleanupImageIds(null)
    setCleanupLoading(false)
    setCleanupDeleting(false)
    setCleanupProgress(null)
  }

  async function confirmCleanup(): Promise<void> {
    if (!cleanupPreview) return
    const hadSelection = cleanupImageIds !== null
    const deletableIds = cleanupPreview.deletable_ids ?? []
    let deleted = 0
    let bytes = 0
    let protectedCount = cleanupPreview.protected_count ?? 0
    let failedCount = 0
    let firstFailure: string | null = null
    let failure: string | null = null
    setCleanupDeleting(true)
    setCleanupProgress(deletableIds.length > 0 ? { done: 0, total: deletableIds.length } : null)
    query.setError(null)
    try {
      if (deletableIds.length === 0) {
        // 旧后端未返回 deletable_ids：回退为一次性确认（行为与改造前一致）
        const result = await imageApi.cleanupRejected({
          ...(cleanupImageIds ? { image_ids: cleanupImageIds } : {}),
          confirm: true,
        })
        deleted = result.deleted_count ?? 0
        bytes = result.deleted_bytes ?? 0
        protectedCount = Math.max(protectedCount, result.protected_count ?? 0)
        failedCount = result.failed?.length ?? 0
        firstFailure = result.failed?.[0]?.message ?? result.failed?.[0]?.error ?? null
      } else {
        // 每批 50 张顺序提交：后端始终快速返回，前端能显示真实进度
        for (let start = 0; start < deletableIds.length; start += CLEANUP_BATCH_SIZE) {
          const chunk = deletableIds.slice(start, start + CLEANUP_BATCH_SIZE)
          // eslint-disable-next-line no-await-in-loop
          const result = await imageApi.cleanupRejected({ image_ids: chunk, confirm: true })
          deleted += result.deleted_count ?? 0
          bytes += result.deleted_bytes ?? 0
          protectedCount += result.protected_count ?? 0
          failedCount += result.failed?.length ?? 0
          if (!firstFailure) {
            firstFailure = result.failed?.[0]?.message ?? result.failed?.[0]?.error ?? null
          }
          setCleanupProgress({
            done: Math.min(start + chunk.length, deletableIds.length),
            total: deletableIds.length,
          })
        }
      }
    } catch (err) {
      failure = err instanceof ApiRequestError ? err.message : '清理失败'
    }
    setCleanupDeleting(false)
    setCleanupProgress(null)
    setCleanupPreview(null)
    setCleanupImageIds(null)
    const released = bytes < 1024 ? `${bytes} B`
      : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB`
      : bytes < 1024 * 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
      : `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
    if (deleted === 0 && failedCount > 0) {
      // 全失败必须显式报错：只显示“清理完成：已删除 0 张”会让用户误以为已经删完
      setNotice({ text: `清理未完成：0 张删除，${failedCount} 张失败` })
      query.setError(`删除失败：${firstFailure ?? '未知原因'}`)
    } else {
      setNotice({
        text: `清理完成：已删除 ${deleted} 张，释放 ${released}；受保护未删 ${protectedCount} 张${
          failedCount > 0 ? `；失败 ${failedCount} 张` : ''
        }`,
      })
      if (failure) {
        // 已完成的批次已落库：明确提示可重试剩余，避免用户误以为全部失败
        query.setError(`清理中断：${failure}（已删除 ${deleted} 张，可再次清理剩余）`)
      } else if (failedCount > 0) {
        query.setError(`部分删除失败（${failedCount} 张）：${firstFailure ?? '未知原因'}`)
      }
    }
    query.loadFirst()
    if (hadSelection) selection.exitSelect()
    try {
      await imageApi.stats(query.buildStatsParams())
    } catch (err) {
      query.setError(err instanceof ApiRequestError ? err.message : '统计刷新失败')
    }
  }

  // 当前筛选一览：所有生效条件（含详情/灯箱跳转带入的底模与来源）都能单独移除。
  const activeFilterChips: GalleryFilterChip[] = []
  if (searchParam.trim()) {
    activeFilterChips.push({
      key: 'q', label: `搜索「${searchParam.trim()}」`, onRemove: () => applySearch(''),
    })
  }
  if (subStatus || tab !== 'ALL') {
    const statusLabel = subStatus
      ? IMAGE_STATUS_LABEL[subStatus]
      : tab === 'FAVORITE' ? '收藏' : tab === 'NEW' || tab === 'ARCHIVED' ? IMAGE_STATUS_LABEL[tab] : '全部'
    activeFilterChips.push({
      key: 'status', label: `状态：${statusLabel}`, onRemove: () => applyStatusFilter('ALL'),
    })
  }
  if (jobFilter) {
    activeFilterChips.push({
      key: 'job', label: `任务：${shortJobId(jobFilter)}`, onRemove: () => applyJobFilter(null),
    })
  }
  if (promptParam) {
    activeFilterChips.push({
      key: 'prompt',
      label: `${promptVersionParam ? '提示词版本' : '提示词'}：${promptFilterLabel ?? promptParam}`,
      onRemove: () => applyPromptVersionFilter(null, null),
    })
  }
  if (modelFilter) {
    const label = modelFilter === '__none__' ? '未记录' : modelLabel(modelFilter) ?? modelFilter
    activeFilterChips.push({
      key: 'model', label: `底模：${label}`, onRemove: () => applyModelFilter(''),
    })
  }
  if (submitSourceFilter) {
    activeFilterChips.push({
      key: 'job_source',
      label: `提交：${SUBMIT_SOURCE_FILTER_LABEL[submitSourceFilter] ?? submitSourceFilter}`,
      onRemove: () => applySubmitSourceFilter(''),
    })
  }
  if (sourceFilter) {
    activeFilterChips.push({
      key: 'source',
      label: `来源：${SOURCE_FILTER_LABEL[sourceFilter] ?? sourceFilter}`,
      onRemove: () => applySourceFilter(''),
    })
  }
  if (categoryFilter) {
    activeFilterChips.push({
      key: 'category',
      label: `分类：${CATEGORY_FILTER_LABEL[categoryFilter] ?? categoryFilter}`,
      onRemove: () => applyCategoryFilter(''),
    })
  }
  if (seriesFilter) {
    activeFilterChips.push({
      key: 'series',
      label: `系列：${seriesFilter === '__none__' ? '未归属系列' : seriesFilter}`,
      onRemove: () => applySeriesFilter(''),
    })
  }

  return (
    <>
      <section ref={galleryRef} className="gal-page" aria-labelledby="gallery-title">
        <header className="gal-page__header">
          <h1 id="gallery-title">图库</h1>
        </header>
        <div className="gal-workspace">
          <GallerySidebar active={activeSidebar} total={query.total} onChange={applyStatusFilter} />
          <main className="gal-workspace__main gal-workspace__canvas">
      <GalleryToolbar
        reviewActions={<div className="gal-page__actions">
            {reviewScopeActive && (
              <Button
                size="sm"
                variant="secondary"
                onClick={startFilteredReview}
                title="只审核当前筛选命中的图片"
              >
                审核筛选
              </Button>
            )}
            <Button size="sm" variant="primary" onClick={() => void startReview()}>审核</Button>
          </div>}
        view={view}
        onToggleView={() => setView(view === 'group' ? 'flat' : 'group')}
        search={searchParam}
        onSearchChange={applySearch}
        searchInputRef={searchInputRef}
        source={sourceFilter}
        onSourceChange={applySourceFilter}
        category={categoryFilter}
        onCategoryChange={applyCategoryFilter}
        series={seriesFilter}
        onSeriesChange={applySeriesFilter}
        seriesOptions={seriesOptions}
        model={modelFilter}
        onModelChange={applyModelFilter}
        modelOptions={modelOptions}
        submitSource={submitSourceFilter}
        onSubmitSourceChange={applySubmitSourceFilter}
        submitSourceOptions={submitSourceOptions}
        sort={query.sort}
        onSortChange={query.setSort}
        density={prefs.density}
        onDensityChange={prefs.setDensity}
        layout={prefs.layout}
        onLayoutChange={prefs.setLayout}
        fit={prefs.fit}
        onFitChange={prefs.setFit}
        selectMode={selection.selectMode}
        onToggleSelect={selection.toggleSelectMode}
        cleanupBusy={cleanupLoading || cleanupDeleting}
        onOpenCleanup={() => void openCleanup()}
        importProgress={importProgress}
        importInputRef={importInputRef}
        onImportChange={(event) => void handleImport(event)}
      />

      <GalleryActiveFilters chips={activeFilterChips} onClearAll={clearAllFilters} />

      {selection.selectMode && (
        <GallerySelectionBar
          count={selection.selectedIds.length}
          selectingAll={selectingAll}
          busy={batchBusy}
          onSelectAll={() => void selectCurrentFilter()}
          onBatchKeep={() => requestBatchReview('KEEP')}
          onBatchReject={() => requestBatchReview('REJECT')}
          onBatchArchive={() => requestBatchReview('ARCHIVED')}
          onDelete={() => void openCleanup(selection.selectedIds)}
          onBatchFavorite={() => void batchFavorite()}
          onExitSelect={selection.exitSelect}
        />
      )}

      {notice && (
        <p className="ds-notice ds-notice--success" role="status">
          {notice.text}
          {notice.undoable && canUndo && (
            <Button size="xs" variant="ghost" className="gal-undo-btn" onClick={() => void undoLast()}>
              撤销 (Ctrl+Z)
            </Button>
          )}
        </p>
      )}

      {query.error && <p className="ds-notice ds-notice--error">{query.error}</p>}

      {/* v0.37 P1-B：深页浏览时新图只提示，不把已加载列表压回第一页。 */}
      {query.newCount > 0 && (
        <p className="ds-notice ds-notice--success" role="status">
          有 {query.newCount} 张新图，
          <Button size="xs" variant="ghost" onClick={query.applyNewImages}>
            点击刷新
          </Button>
        </p>
      )}

      <div className="gal-results" data-overlay-scroll-root tabIndex={0}>
      {view === 'group' && !jobFilter && (
        <GalleryGroupView
          groups={query.groups}
          loading={query.groupsLoading}
          hasNext={query.groupsHasNext}
          page={query.groupsPage}
          onApplyJobFilter={applyJobFilter}
          onPreview={(ids, index) => setGroupPreview({ ids, index })}
          onReviewJob={startReviewJob}
          onLoadMore={query.loadGroups}
        />
      )}

      {/* ===== 图片 Grid ===== */}
      {(view === 'flat' || jobFilter) && (query.firstPageError ? (
        <div className="ds-notice ds-notice--error" role="alert">
          图库加载失败 · {query.firstPageError}{' '}
          <Button size="sm" variant="secondary" onClick={query.loadFirst}>重试加载图库</Button>
        </div>
      ) : (
        <GalleryGrid
          items={query.items}
          total={query.total}
          hasNext={query.hasNext}
          loading={query.loading}
          loadingMore={query.loadingMore}
          selectedIds={selection.selectedIds}
          selectMode={selection.selectMode}
          density={prefs.density}
          fit={prefs.fit}
          layout={prefs.layout}
          onCardClick={handleCardClick}
          onCardDoubleClick={handleCardDoubleClick}
          onToggleFavorite={handleToggleFavorite}
          sentinelRef={query.sentinelRef}
          filtered={reviewScopeActive}
          onClearFilters={clearAllFilters}
        />
      ))}
            </div>
          </main>
        </div>
      </section>

      {detail && (
        <GalleryDetailDrawer
          image={detail}
          onClose={() => setDetail(null)}
          onUpdated={handleUpdated}
          onSelectImage={(image) => {
            setDetail(image)
            query.applyItemUpdated(image)
          }}
          onUseAsInput={useAsInput}
          onReviewStart={(prev) => recordUndo({ imageId: detail.id, status: prev, label: '审核修改' })}
          onFavoriteStart={(prev) => recordUndo({ imageId: detail.id, favorite: prev, label: '收藏修改' })}
          onPreviewLightbox={() => openLightboxAt(detail)}
          onFilterModel={(model) => { setDetail(null); applyModelFilter(model) }}
          onFilterJob={(jobId) => { setDetail(null); applyJobFilter(jobId) }}
          onFilterSubmitSource={(source) => { setDetail(null); applySubmitSourceFilter(source) }}
          onFilterPromptVersion={(promptId, versionId) => { setDetail(null); applyPromptVersionFilter(promptId, versionId) }}
          onDeleted={() => { setDetail(null); query.loadFirst() }}
        />
      )}

      {groupPreview && <ImageLightbox images={groupPreview.ids.map(id => ({ id }))} index={groupPreview.index}
        onClose={() => setGroupPreview(null)}
        onNavigate={index => setGroupPreview({ ...groupPreview, index })} />}
      {lightboxImage !== null && (
        <ImageLightbox
          images={lightboxImages}
          index={lightboxIndex}
          hasMore={query.hasNext}
          onLoadMore={() => query.loadNext()}
          loadingMore={query.loadingMore}
          onClose={() => setLightboxImage(null)}
          onNavigate={(next) => setLightboxImage(lightboxImages[next] ?? null)}
          renderSidePanel={(img) => (
            <LightboxInfoPanel
              image={img}
              onUpdated={(u) => query.applyItemUpdated(u)}
              onFilterModel={(model) => { setLightboxImage(null); applyModelFilter(model) }}
              onFilterJob={(jobId) => { setLightboxImage(null); applyJobFilter(jobId) }}
              onFilterSubmitSource={(source) => { setLightboxImage(null); applySubmitSourceFilter(source) }}
              onFilterPromptVersion={(promptId, versionId) => { setLightboxImage(null); applyPromptVersionFilter(promptId, versionId) }}
              onDeleted={(deletedId) => {
                query.removeItem(deletedId)
                setLightboxImage(null)
              }}
            />
          )}
        />
      )}

      {reviewSession !== null && (
        <ReviewMode
          loader={reviewSession.loader}
          total={reviewSession.total}
          statsParams={reviewSession.statsParams}
          sessionAdapter={reviewSession.adapter}
          title={reviewSession.title}
          onClose={() => setReviewSession(null)}
          onChanged={handleUpdated}
        />
      )}

      <ResumeReviewDialog
        session={resumePrompt}
        onResume={() => {
          const latest = resumePrompt
          setResumePrompt(null)
          if (latest) openReviewSession({ resume: latest })
        }}
        onStartNew={() => {
          const latest = resumePrompt
          setResumePrompt(null)
          openReviewSession({ abandonSessionId: latest?.id ?? null })
        }}
        onCancel={() => setResumePrompt(null)}
      />

      <CleanupRejectedDialog
        preview={cleanupPreview}
        busy={cleanupDeleting}
        loading={cleanupLoading}
        progress={cleanupProgress}
        onCancel={cancelCleanup}
        onConfirm={() => void confirmCleanup()}
      />

      <ConfirmModal
        open={pendingBatchReview !== null}
        title={pendingBatchReview
          ? `确认${batchActionLabel(pendingBatchReview.status)} ${pendingBatchReview.ids.length} 张图片？`
          : '确认批量操作？'}
        message={pendingBatchReview
          ? `将${batchActionLabel(pendingBatchReview.status)}已选的 ${pendingBatchReview.ids.length} 张图片。此操作将分批执行。`
          : ''}
        confirmText={pendingBatchReview ? `确认${batchActionLabel(pendingBatchReview.status)}` : '确认'}
        cancelText="取消"
        danger={pendingBatchReview?.status === 'REJECT'}
        onCancel={() => setPendingBatchReview(null)}
        onConfirm={() => {
          if (!pendingBatchReview) return
          const pending = pendingBatchReview
          setPendingBatchReview(null)
          void batchReview(pending.status, pending.ids)
        }}
      />
    </>
  )
}
