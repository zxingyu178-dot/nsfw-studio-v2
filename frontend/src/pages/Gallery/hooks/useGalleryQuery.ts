import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiRequestError, imageApi, type ImageStatsParams } from '../../../api/client'
import { subscribeJobOutput } from '../../../stores/jobStore'
import type {
  ImageDTO,
  ImageJobGroupDTO,
  ImageReviewStatus,
  ImageSort,
  ImageStatsResponse,
} from '../../../types/workbench'

/**
 * Phase 0.12 Task9：图库列表查询 hook（从 GalleryPage 抽取，行为不变）。
 *
 * 负责：tab / subStatus / sort 过滤状态、分页 list（无限滚动 + requestSeq 竞态守卫）、
 * 按任务分组聚合分页。ViewMode（flat/group）与 jobFilter 由父组件持有并传入。
 */

export type TabKey = 'ALL' | 'NEW' | 'FAVORITE' | 'ARCHIVED'
export type GallerySource = '' | 'comfyui' | 'import'
export type GalleryCategory = '' | 'anime' | 'imported'
/** 0024：创作系列（Job.series 的自由文本；'' = 全部） */
export type GallerySeries = '' | '__none__' | (string & {})
/** 底模筛选（任务快照 model；'' = 全部，'__none__' = 未记录底模） */
export type GalleryModel = '' | '__none__' | (string & {})
/** 提交来源筛选：ai = AI/Agent 直提，web = 网页，resume = 续跑，none = 无 Job/未记录 */
export type GallerySubmitSource = '' | 'ai' | 'web' | 'resume' | 'none'

export const PAGE_SIZE = 40

export interface GalleryListQuery {
  job_id: string | null | undefined
  sort: ImageSort
  page: number
  page_size: number
  status?: ImageReviewStatus | null
  favorite?: boolean
  source?: Exclude<GallerySource, ''>
  category?: Exclude<GalleryCategory, ''>
  series?: string
  model?: string
  job_source?: Exclude<GallerySubmitSource, ''>
  /** 提示词归属筛选：只保留该提示词产出的图片（与手机图库同口径） */
  prompt_id?: string
  /** 提示词版本筛选；必须与 prompt_id 同时使用 */
  prompt_version_id?: string
  search?: string
}

function atWindowTop(): boolean {
  return (window.scrollY ?? 0) <= 1
}

export function useGalleryQuery(
  jobFilter: string | null | undefined,
  sourceFilter: GallerySource = '',
  categoryFilter: GalleryCategory = '',
  seriesFilter: GallerySeries = '',
  tab: TabKey = 'ALL',
  subStatus: '' | ImageReviewStatus = '',
  modelFilter: GalleryModel = '',
  submitSourceFilter: GallerySubmitSource = '',
  searchFilter = '',
  promptFilter = '',
  promptVersionFilter = '',
  canPrepend = atWindowTop,
) {
  const [sort, setSort] = useState<ImageSort>('created_desc')

  // —— 分页状态 ——
  const [items, setItems] = useState<ImageDTO[]>([])
  const [total, setTotal] = useState(0)
  const [hasNext, setHasNext] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [firstPageError, setFirstPageError] = useState<string | null>(null)

  // Phase 0.11.1：按任务分组后端聚合分页
  const [groups, setGroups] = useState<ImageJobGroupDTO[]>([])
  const [groupsLoading, setGroupsLoading] = useState(false)
  const [groupsPage, setGroupsPage] = useState(1)
  const [groupsHasNext, setGroupsHasNext] = useState(false)

  // T18 联合刷新：静默重拉后的全局统计（与 list 同过滤口径）
  const [serverStats, setServerStats] = useState<ImageStatsResponse | null>(null)

  // v0.37 P1-B：窗口回焦时只探测新图数量；深页浏览不被压回第一页。
  const [newCount, setNewCount] = useState(0)
  const itemsRef = useRef<ImageDTO[]>([])
  itemsRef.current = items

  const requestSeq = useRef(0)
  const refreshSeq = useRef(0)
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const lastVisibleRefresh = useRef(0)

  // Phase 0.11.1：收藏是独立 boolean。「收藏」Tab 用 favorite=true；其余按 status。
  function listQuery(page: number = 1): GalleryListQuery {
    const query: GalleryListQuery = { job_id: jobFilter, sort, page, page_size: PAGE_SIZE }
    if (subStatus) query.status = subStatus
    else if (tab === 'NEW') query.status = 'NEW'
    else if (tab === 'ARCHIVED') query.status = 'ARCHIVED'
    else if (tab === 'FAVORITE') query.favorite = true
    if (sourceFilter) query.source = sourceFilter
    if (categoryFilter) query.category = categoryFilter
    if (seriesFilter) query.series = seriesFilter
    if (modelFilter) query.model = modelFilter
    if (submitSourceFilter) query.job_source = submitSourceFilter
    if (promptFilter) {
      query.prompt_id = promptFilter
      if (promptVersionFilter) query.prompt_version_id = promptVersionFilter
    }
    if (searchFilter.trim()) query.search = searchFilter.trim()
    return query
  }

  // 第一页 / 切筛选或排序 → 重置列表
  const loadFirst = useCallback(() => {
    const seq = ++requestSeq.current
    ++refreshSeq.current
    setLoadingMore(false)
    setLoading(true)
    setNewCount(0)
    setError(null)
    setFirstPageError(null)
    imageApi
      .list(listQuery())
      .then((page) => {
        if (seq !== requestSeq.current) return
        setItems(page.items)
        setTotal(page.total)
        setHasNext(page.has_next)
      })
      .catch((err: unknown) => {
        if (seq === requestSeq.current) setFirstPageError(err instanceof ApiRequestError ? err.message : '加载失败')
      })
      .finally(() => {
        if (seq === requestSeq.current) setLoading(false)
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, subStatus, sort, jobFilter, sourceFilter, categoryFilter, seriesFilter, modelFilter, submitSourceFilter, searchFilter, promptFilter, promptVersionFilter])

  useEffect(() => {
    loadFirst()
  }, [loadFirst])

  // T18 联合刷新：不做 SSE / 高频轮询；仅 window focus / visibilitychange→visible 时
  // 静默重拉首页（page 1）+ stats。Gallery tab re-enter = 路由重挂载，已由上面的 loadFirst 覆盖。
  // 2s 防抖：focus 与 visibilitychange 在同一次切回时会双触发。
  const refreshOnVisible = useCallback(() => {
    const now = Date.now()
    if (now - lastVisibleRefresh.current < 2000) return
    lastVisibleRefresh.current = now
    const seq = ++refreshSeq.current
    imageApi
      .list(listQuery())
      .then((page) => {
        if (seq !== refreshSeq.current) return
        // v0.37.4：手机端审核过的图会把 status/favorite 写回同一数据库；
        // 这里除并入新增图外，还要用第一页的权威数据**原地更新已加载项**，
        // 否则切回电脑端看到的仍是旧的审核角标。
        const freshById = new Map(page.items.map((img) => [img.id, img]))
        const prev = itemsRef.current
        const known = new Set(prev.map((img) => img.id))
        const added = page.items.filter((img) => !known.has(img.id))
        const atTop = canPrepend()
        // Pagination can append in the same React batch as this refresh.
        setItems((current) => {
          const updated = current.map((img) => freshById.get(img.id) ?? img)
          if (!atTop || added.length === 0) return updated
          const currentIds = new Set(current.map((img) => img.id))
          return [...added.filter((img) => !currentIds.has(img.id)), ...updated]
        })
        setTotal(page.total)
        if (added.length > 0 && atTop) {
          setHasNext(page.has_next || prev.length + added.length < page.total)
          setNewCount(0)
        } else {
          setNewCount(added.length)
        }
      })
      .catch(() => {})
    imageApi
      .stats(buildStatsParams())
      .then((s) => {
        if (seq === refreshSeq.current) setServerStats(s)
      })
      .catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, subStatus, sort, jobFilter, sourceFilter, categoryFilter, seriesFilter, modelFilter, submitSourceFilter, searchFilter, promptFilter, promptVersionFilter, canPrepend])

  /** 用户显式点击「有新图」提示：拉取第一页并只并入新增项，保留已加载多页。 */
  const applyNewImages = useCallback(() => {
    const seq = ++refreshSeq.current
    imageApi
      .list(listQuery())
      .then((page) => {
        if (seq !== refreshSeq.current) return
        const known = new Set(itemsRef.current.map((img) => img.id))
        const fresh = page.items.filter((img) => !known.has(img.id))
        setItems((prev) => {
          const prevKnown = new Set(prev.map((img) => img.id))
          return [...fresh.filter((img) => !prevKnown.has(img.id)), ...prev]
        })
        setTotal(page.total)
        setHasNext(itemsRef.current.length + fresh.length < page.total)
        setNewCount(0)
      })
      .catch((err: unknown) => {
        if (seq === refreshSeq.current) setError(err instanceof ApiRequestError ? err.message : '刷新新图失败')
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, subStatus, sort, jobFilter, sourceFilter, categoryFilter, seriesFilter, modelFilter, submitSourceFilter, searchFilter, promptFilter, promptVersionFilter])

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refreshOnVisible()
    }
    let outputTimer: number | undefined
    const unsubscribe = subscribeJobOutput(() => {
      window.clearTimeout(outputTimer)
      outputTimer = window.setTimeout(onVisibility, 2100)
    })
    window.addEventListener('focus', refreshOnVisible)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      unsubscribe()
      window.clearTimeout(outputTimer)
      window.removeEventListener('focus', refreshOnVisible)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [refreshOnVisible])

  // 追加下一页（无限滚动）。带请求序号：切 tab/sort/job 后旧 loadNext 响应不得 append；
  // append 前按 image.id 去重。
  const loadNext = useCallback(() => {
    if (loadingMore || loading || !hasNext) return
    const seq = requestSeq.current
    setLoadingMore(true)
    imageApi
      .list(listQuery(Math.floor(items.length / PAGE_SIZE) + 1))
      .then((page) => {
        if (seq !== requestSeq.current) return
        setItems((prev) => {
          const known = new Set(prev.map((img) => img.id))
          const fresh = page.items.filter((img) => !known.has(img.id))
          return [...prev, ...fresh]
        })
        setHasNext(page.has_next)
        setTotal(page.total)
      })
      .catch((err: unknown) => {
        if (seq === requestSeq.current) setError(err instanceof ApiRequestError ? err.message : '加载更多失败')
      })
      .finally(() => {
        if (seq === requestSeq.current) setLoadingMore(false)
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadingMore, loading, hasNext, items.length, tab, subStatus, sort, jobFilter, sourceFilter, categoryFilter, seriesFilter, modelFilter, submitSourceFilter, searchFilter, promptFilter, promptVersionFilter])

  // 哨兵进入视口 → 加载下一页
  useEffect(() => {
    const el = sentinelRef.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) void loadNext()
      },
      { rootMargin: '600px' },
    )
    obs.observe(el)
    return () => obs.disconnect()
  }, [loadNext])

  const loadGroups = useCallback((page: number) => {
    setGroupsLoading(true)
    imageApi
      .jobGroups({
        page, page_size: 20,
        ...(seriesFilter ? { series: seriesFilter } : {}),
        ...(modelFilter ? { model: modelFilter } : {}),
        ...(submitSourceFilter ? { job_source: submitSourceFilter } : {}),
        ...(searchFilter.trim() ? { search: searchFilter.trim() } : {}),
        ...(promptFilter ? { prompt_id: promptFilter } : {}),
        ...(promptFilter && promptVersionFilter ? { prompt_version_id: promptVersionFilter } : {}),
      })
      .then((result) => {
        setGroups((prev) => (page === 1 ? result.items : [...prev, ...result.items]))
        setGroupsPage(page)
        setGroupsHasNext(result.has_next)
      })
      .catch((err: unknown) => setError(err instanceof ApiRequestError ? err.message : '无法加载任务分组'))
      .finally(() => setGroupsLoading(false))
  }, [seriesFilter, modelFilter, submitSourceFilter, searchFilter, promptFilter, promptVersionFilter])

  const resetGroups = useCallback(() => setGroups([]), [])

  // Phase 0.12：与 list 同口径的全局统计过滤参数（供 ReviewMode / Gallery 顶部 stats）。
  function buildStatsParams(): ImageStatsParams {
    const params: ImageStatsParams = { job_id: jobFilter ?? null }
    if (subStatus) params.status = subStatus
    else if (tab === 'NEW') params.status = 'NEW'
    else if (tab === 'ARCHIVED') params.status = 'ARCHIVED'
    else if (tab === 'FAVORITE') params.favorite = true
    if (sourceFilter) params.source = sourceFilter
    if (categoryFilter) params.category = categoryFilter
    if (seriesFilter) params.series = seriesFilter
    if (modelFilter) params.model = modelFilter
    if (submitSourceFilter) params.job_source = submitSourceFilter
    if (promptFilter) {
      params.prompt_id = promptFilter
      if (promptVersionFilter) params.prompt_version_id = promptVersionFilter
    }
    if (searchFilter.trim()) params.search = searchFilter.trim()
    return params
  }

  // 单张打标/收藏后，同步更新列表中对应图（保持徽标一致）
  const applyItemUpdated = useCallback((updated: ImageDTO) => {
    setItems((previous) => previous.map((item) => (item.id === updated.id ? updated : item)))
  }, [])

  const removeItem = useCallback((imageId: string) => {
    setItems((previous) => previous.filter((item) => item.id !== imageId))
  }, [])

  return {
    // 过滤状态
    sort, setSort,
    // 列表
    items, setItems,
    total, hasNext, loading, loadingMore,
    error, setError, firstPageError,
    loadFirst, loadNext,
    sentinelRef, listQuery, buildStatsParams,
    applyItemUpdated, removeItem,
    // v0.37 P1-B：新图提示 + 显式并入
    newCount, applyNewImages,
    // T18
    serverStats,
    // 分组
    groups, groupsLoading, groupsPage, groupsHasNext,
    loadGroups, resetGroups,
  }
}
