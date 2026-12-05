import { describe, expect, it, vi, beforeEach } from 'vitest'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { imageApi, jobApi } from '../../api/client'
import type { ImageDTO } from '../../types/workbench'
import GalleryPage from './GalleryPage'
import { PAGE_SIZE, useGalleryQuery } from './hooks/useGalleryQuery'

vi.mock('../../api/client', () => ({
  ApiRequestError: class extends Error {},
  imageApi: {
    list: vi.fn(),
    stats: vi.fn(),
    versions: vi.fn(),
    provenance: vi.fn(),
    review: vi.fn(),
    favorite: vi.fn(),
    workbench: vi.fn(),
    importFiles: vi.fn(),
    jobSummary: vi.fn(),
    jobGroups: vi.fn(),
    setStatus: vi.fn(),
    cleanupRejected: vi.fn(),
  },
  jobApi: { list: vi.fn(), get: vi.fn() },
  assetApi: { create: vi.fn() },
  promptApi: { list: vi.fn() },
}))

function setVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(imageApi.list).mockResolvedValue({ items: [], total: 0, page: 1, page_size: 40, has_next: false } as never)
  vi.mocked(imageApi.stats).mockResolvedValue({ total: 0, new: 0, keep: 0, reject: 0, archived: 0, favorites: 0 } as never)
  vi.mocked(imageApi.versions).mockRejectedValue(new Error('none'))
  vi.mocked(imageApi.provenance).mockRejectedValue(new Error('none'))
  vi.mocked(imageApi.jobGroups).mockResolvedValue({ items: [], total: 0, page: 1, page_size: 20, has_next: false } as never)
  vi.mocked(jobApi.get).mockRejectedValue(new Error('fixture has no job details'))
  vi.mocked(imageApi.workbench).mockRejectedValue(new Error('fixture has no workbench'))
  vi.mocked(jobApi.list).mockResolvedValue({ items: [] } as never)
})

function image(id: string): ImageDTO {
  return {
    id,
    job_id: 'job_1',
    job_item_id: null,
    parent_image_id: null,
    kind: 'original',
    file_path: `images/${id}.png`,
    width: 512,
    height: 512,
    seed: 1,
    review_status: 'UNREVIEWED',
    favorite: false,
    status: 'NEW',
    source: 'comfyui',
    metadata: {},
    created_at: '2026-10-20T00:00:00Z',
    updated_at: '2026-10-20T00:00:00Z',
  }
}

describe('GalleryFocusRefresh（T18 联合刷新：无 SSE / 无高频轮询）', () => {
  it('window focus → 静默重拉首页 page=1 + stats', async () => {
    render(
      <MemoryRouter>
        <GalleryPage />
      </MemoryRouter>,
    )
    await screen.findByText('共 0 张')
    const callsAfterMount = vi.mocked(imageApi.list).mock.calls.length
    const statsAfterMount = vi.mocked(imageApi.stats).mock.calls.length

    window.dispatchEvent(new Event('focus'))
    await waitFor(() =>
      expect(vi.mocked(imageApi.list).mock.calls.length).toBeGreaterThan(callsAfterMount),
    )
    // 重拉的是首页（page 1），不是追加页
    expect(vi.mocked(imageApi.list).mock.lastCall?.[0]).toMatchObject({ page: 1 })
    // stats 同步刷新
    expect(vi.mocked(imageApi.stats).mock.calls.length).toBeGreaterThan(statsAfterMount)
  })

  it('visibilitychange→visible → 重拉首页 + stats；hidden → 不触发', async () => {
    render(
      <MemoryRouter>
        <GalleryPage />
      </MemoryRouter>,
    )
    await screen.findByText('共 0 张')

    // hidden：不触发重拉
    setVisibility('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    await new Promise((r) => setTimeout(r, 300))
    const hiddenCalls = vi.mocked(imageApi.list).mock.calls.length

    // visible：触发重拉
    setVisibility('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() =>
      expect(vi.mocked(imageApi.list).mock.calls.length).toBeGreaterThan(hiddenCalls),
    )
    expect(vi.mocked(imageApi.list).mock.lastCall?.[0]).toMatchObject({ page: 1 })
  })

  it.each(['inner-scroll', 'lightbox', 'top'])('回焦不打断图库浏览 (%s)', async (mode) => {
    vi.mocked(imageApi.list)
      .mockResolvedValueOnce({ items: [image('a'), image('b')], total: 2, page: 1, page_size: 40, has_next: false } as never)
      .mockResolvedValue({ items: [image('n'), image('a'), image('b')], total: 3, page: 1, page_size: 40, has_next: false } as never)

    Object.defineProperty(window, 'scrollY', { value: 0, configurable: true })
    const { container } = render(
      <MemoryRouter>
        <main className="app-shell__main"><GalleryPage /></main>
      </MemoryRouter>,
    )
    await screen.findByText('共 2 张')

    const scroller = container.querySelector<HTMLElement>('.gal-results')!
    if (mode === 'inner-scroll') scroller.scrollTop = 900
    if (mode === 'lightbox') fireEvent.doubleClick(container.querySelector('[data-image-id="a"]')!)
    const preview = container.querySelector('.lb-img')
    const previewSrc = preview?.getAttribute('src')
    window.dispatchEvent(new Event('focus'))
    if (mode === 'top') {
      await waitFor(() => expect(container.querySelector('[data-image-id="n"]')).toBeTruthy())
      expect(scroller.scrollTop).toBe(0)
      return
    }
    await screen.findByText(/有 1 张新图/)

    // 已加载卡片未被重置，也没有被静默重排
    expect(container.querySelectorAll('[data-image-id]')).toHaveLength(2)

    if (mode === 'lightbox') {
      expect(previewSrc).toContain('/a/')
      expect(container.querySelector('.lb-img')).toBe(preview)
      expect(preview?.getAttribute('src')).toBe(previewSrc)
      return
    }
    expect(scroller.scrollTop).toBe(900)
    fireEvent.click(screen.getByRole('button', { name: '点击刷新' }))
    await waitFor(() =>
      expect(container.querySelectorAll('[data-image-id]')).toHaveLength(3),
    )
    expect(screen.queryByText(/有 1 张新图/)).toBeNull()
    expect(container.querySelector('[data-image-id="n"]')).toBeTruthy()
  })
})

type Page = Awaited<ReturnType<typeof imageApi.list>>

function deferredPage() {
  let resolve!: (page: Page) => void
  let reject!: (error: Error) => void
  const promise = new Promise<Page>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function galleryPage(page: number, prefix: string, hasNext = true): Page {
  const items = Array.from({ length: PAGE_SIZE }, (_, i) => image(`${prefix}-${page}-${i}`))
  return { items, total: PAGE_SIZE * 3, page, page_size: PAGE_SIZE, has_next: hasNext }
}

describe('图库分页与首页刷新竞态', () => {
  it.each(['focus-first', 'page-first'])('回焦与分页同时完成，保留深页并可继续翻页 (%s)', async (order) => {
    const next = deferredPage()
    const refresh = deferredPage()
    const first = galleryPage(1, 'initial')
    const second = galleryPage(2, 'initial')
    vi.mocked(imageApi.list)
      .mockResolvedValueOnce(first)
      .mockReturnValueOnce(next.promise)
      .mockReturnValueOnce(refresh.promise)
      .mockResolvedValueOnce(galleryPage(3, 'initial', false))
    const { result } = renderHook(() => useGalleryQuery(null))
    await waitFor(() => expect(result.current.loading).toBe(false))
    act(() => result.current.loadNext())
    expect(result.current.loadingMore).toBe(true)
    act(() => window.dispatchEvent(new Event('focus')))
    await act(async () => {
      if (order === 'focus-first') refresh.resolve(first)
      next.resolve(second)
      if (order === 'page-first') refresh.resolve(first)
    })
    expect(result.current.items).toEqual([...first.items, ...second.items])
    expect(result.current.loadingMore).toBe(false)
    act(() => result.current.loadNext())
    await waitFor(() => expect(result.current.hasNext).toBe(false))
    expect(imageApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ page: 3 }))
  })

  it.each(['success', 'failure'])('筛选切换隔离旧分页和回焦响应 (%s)', async (outcome) => {
    const oldNext = deferredPage()
    const oldRefresh = deferredPage()
    const newNext = deferredPage()
    const fresh = galleryPage(1, 'fresh')
    vi.mocked(imageApi.list)
      .mockResolvedValueOnce(galleryPage(1, 'old'))
      .mockReturnValueOnce(oldNext.promise)
      .mockReturnValueOnce(oldRefresh.promise)
      .mockResolvedValueOnce(fresh)
      .mockReturnValueOnce(newNext.promise)
    const { result, rerender } = renderHook(({ job }) => useGalleryQuery(job), { initialProps: { job: 'old' } })
    await waitFor(() => expect(result.current.loading).toBe(false))
    act(() => result.current.loadNext())
    act(() => window.dispatchEvent(new Event('focus')))
    rerender({ job: 'fresh' })
    await waitFor(() => expect(result.current.items).toEqual(fresh.items))
    expect(result.current.loadingMore).toBe(false)
    act(() => result.current.loadNext())
    await act(async () => {
      oldRefresh.resolve(galleryPage(1, 'stale'))
      if (outcome === 'success') oldNext.resolve(galleryPage(2, 'stale'))
      else oldNext.reject(new Error('old page failed'))
    })
    expect(result.current.items).toEqual(fresh.items)
    expect(result.current.error).toBeNull()
    expect(result.current.loadingMore).toBe(true)
    await act(async () => newNext.resolve(galleryPage(2, 'fresh', false)))
    expect(result.current.loadingMore).toBe(false)
    expect(result.current.items.at(-1)?.id).toBe(`fresh-2-${PAGE_SIZE - 1}`)
  })
})

it('图库首页请求失败时显示原位重试，成功后才显示空库', async () => {
  vi.mocked(imageApi.list).mockRejectedValueOnce(new Error('synthetic offline'))
  render(<MemoryRouter><GalleryPage /></MemoryRouter>)
  expect(await screen.findByRole('alert')).toHaveTextContent('加载失败')
  expect(screen.queryByRole('heading', { name: '还没有图片' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '重试加载图库' }))
  expect(await screen.findByRole('heading', { name: '还没有图片' })).toBeInTheDocument()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})
