import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { imageApi, jobApi, promptApi } from '../../api/client'
import GalleryPage from './GalleryPage'

vi.mock('../../api/client', () => ({
  ApiRequestError: class extends Error {},
  imageApi: {
    list: vi.fn(),
    stats: vi.fn(),
    series: vi.fn(),
    models: vi.fn(),
    jobSources: vi.fn(),
    versions: vi.fn(),
    provenance: vi.fn(),
    review: vi.fn(),
    favorite: vi.fn(),
    setStatus: vi.fn(),
    workbench: vi.fn(),
    importFiles: vi.fn(),
    jobSummary: vi.fn(),
    jobGroups: vi.fn(),
    cleanupRejected: vi.fn(),
  },
  jobApi: { list: vi.fn(), get: vi.fn() },
  assetApi: { create: vi.fn() },
  promptApi: { list: vi.fn(), setPreviewImage: vi.fn() },
  reviewSessionApi: { latestSession: vi.fn() },
}))

const MODEL = 'NoobAI-XL-v1.1.safetensors'

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(imageApi.list).mockResolvedValue({
    items: [], total: 0, page: 1, page_size: 40, has_next: false,
  } as never)
  vi.mocked(imageApi.stats).mockResolvedValue({
    total: 0, new: 0, keep: 0, reject: 0, archived: 0, favorites: 0,
  } as never)
  vi.mocked(imageApi.series).mockResolvedValue({ items: [] } as never)
  vi.mocked(imageApi.models).mockResolvedValue({ items: [] } as never)
  vi.mocked(imageApi.jobSources).mockResolvedValue({ items: [] } as never)
  vi.mocked(imageApi.versions).mockRejectedValue(new Error('none'))
  vi.mocked(imageApi.provenance).mockRejectedValue(new Error('none'))
  vi.mocked(jobApi.list).mockResolvedValue({ items: [] } as never)
  vi.mocked(jobApi.get).mockResolvedValue({} as never)
  vi.mocked(promptApi.list).mockResolvedValue({ items: [] } as never)
})

function renderPage(entry = '/gallery') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <GalleryPage />
    </MemoryRouter>,
  )
}

describe('图库按当前筛选审核', () => {
  it('有筛选时显示「审核筛选」，并用当前提交来源/底模加载审核页', async () => {
    renderPage(`/gallery?job_source=ai&model=${encodeURIComponent(MODEL)}`)

    const button = await screen.findByRole('button', { name: '审核筛选' })
    fireEvent.click(button)

    await waitFor(() => expect(imageApi.list).toHaveBeenCalledWith(
      expect.objectContaining({
        job_source: 'ai',
        model: MODEL,
        sort: 'created_asc',
        page: 1,
        page_size: 40,
      }),
    ))
    expect(await screen.findByRole('dialog', { name: '审核模式' })).toBeInTheDocument()
    // 审核顶部统计沿用同一筛选口径（不静默退回全库）。
    await waitFor(() => expect(imageApi.stats).toHaveBeenCalledWith(
      expect.objectContaining({ job_source: 'ai', model: MODEL }),
    ))
  })

  it('无筛选时不显示「审核筛选」，保持全局审核入口', async () => {
    renderPage('/gallery')

    await waitFor(() => expect(imageApi.list).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: '审核筛选' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '审核' })).toBeInTheDocument()
  })

  it('筛选无结果时说明是筛选为空，并提供清除筛选出口', async () => {
    renderPage(`/gallery?job_source=ai&model=${encodeURIComponent(MODEL)}`)

    expect(await screen.findByText('没有符合筛选的图片')).toBeInTheDocument()
    expect(screen.getByText('试试清除部分筛选条件，或换一个分类 / 底模。')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }))

    await waitFor(() => {
      const last = vi.mocked(imageApi.list).mock.calls.at(-1)?.[0] as Record<string, unknown>
      expect(last).not.toHaveProperty('job_source')
      expect(last).not.toHaveProperty('model')
    })
    expect(await screen.findByText('还没有图片')).toBeInTheDocument()
  })

  it('筛选无结果时说明当前筛选为空，不提供换批入口', async () => {
    renderPage(`/gallery?job_source=ai&model=${encodeURIComponent(MODEL)}`)

    fireEvent.click(await screen.findByRole('button', { name: '审核筛选' }))
    const dialog = await screen.findByRole('dialog', { name: '审核模式' })

    expect(await within(dialog).findByText('当前筛选没有图片')).toBeInTheDocument()
    expect(within(dialog).getByText('当前筛选下没有图片，返回图库调整筛选后再试')).toBeInTheDocument()
    // 静态筛选集合没有「新图批次」，不能出现会重新加载同筛选的换批按钮。
    expect(within(dialog).queryByRole('button', { name: /开始审核新图|审新图/ })).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: '审核全部未审核' })).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: '检查新图' })).not.toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: '返回图库' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '审核模式' })).not.toBeInTheDocument())
  })
})
