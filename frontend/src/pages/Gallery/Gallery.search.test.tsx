import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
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
  vi.mocked(imageApi.jobGroups).mockResolvedValue({
    items: [], total: 0, page: 1, page_size: 20, has_next: false,
  } as never)
})

function renderPage(entry = '/gallery') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <GalleryPage />
    </MemoryRouter>,
  )
}

describe('图库文本搜索', () => {
  it('URL q 作为首屏搜索条件，并可带入审核统计', async () => {
    renderPage('/gallery?q=sunflower')

    await waitFor(() => expect(imageApi.list).toHaveBeenCalledWith(
      expect.objectContaining({ search: 'sunflower' }),
    ))
    expect(await screen.findByLabelText('搜索图库')).toHaveValue('sunflower')

    // 搜索属于筛选条件：审核筛选沿用同一搜索口径的统计。
    fireEvent.click(await screen.findByRole('button', { name: '审核筛选' }))
    await waitFor(() => expect(imageApi.stats).toHaveBeenCalledWith(
      expect.objectContaining({ search: 'sunflower' }),
    ))
  })

  it('提交搜索后按关键词查询，清除后移除搜索条件', async () => {
    renderPage('/gallery')

    const input = await screen.findByLabelText('搜索图库')
    fireEvent.change(input, { target: { value: '  lighthouse  ' } })
    fireEvent.click(screen.getByRole('button', { name: '搜索' }))

    await waitFor(() => expect(imageApi.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: 'lighthouse' }),
    ))

    fireEvent.click(screen.getByRole('button', { name: '清除' }))
    await waitFor(() => {
      const last = vi.mocked(imageApi.list).mock.calls.at(-1)?.[0] as Record<string, unknown>
      expect(last).not.toHaveProperty('search')
    })
    expect(screen.queryByRole('button', { name: '清除' })).not.toBeInTheDocument()
  })

  it('按任务查看时搜索透传给任务分组', async () => {
    renderPage('/gallery?q=sunflower')
    fireEvent.click(await screen.findByRole('button', { name: '按任务查看' }))

    await waitFor(() => expect(imageApi.jobGroups).toHaveBeenCalledWith(
      expect.objectContaining({ search: 'sunflower' }),
    ))
  })

  it('/ 快速聚焦搜索，Escape 清空关键词并恢复全库', async () => {
    renderPage('/gallery?q=quiet')

    const input = await screen.findByLabelText('搜索图库')
    expect(input).toHaveValue('quiet')
    ;(input as HTMLElement).blur()

    fireEvent.keyDown(document, { key: '/' })
    expect(input).toHaveFocus()

    fireEvent.keyDown(input, { key: 'Escape' })
    await waitFor(() => {
      const last = vi.mocked(imageApi.list).mock.calls.at(-1)?.[0] as Record<string, unknown>
      expect(last).not.toHaveProperty('search')
    })
    expect(input).toHaveValue('')
  })

  it('审核弹层打开时 / 不抢占背后已遮住的搜索框', async () => {
    renderPage('/gallery?q=quiet')

    const input = await screen.findByLabelText('搜索图库')
    fireEvent.click(await screen.findByRole('button', { name: '审核筛选' }))
    expect(await screen.findByRole('dialog', { name: '审核模式' })).toBeInTheDocument()

    ;(input as HTMLElement).blur()
    fireEvent.keyDown(document, { key: '/' })
    expect(input).not.toHaveFocus()
  })
})
