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
  vi.mocked(imageApi.jobSources).mockResolvedValue({
    items: [
      { value: 'ai', count: 12 },
      { value: 'web', count: 5 },
      { value: 'resume', count: 2 },
      { value: 'none', count: 7 },
    ],
  } as never)
  vi.mocked(imageApi.jobGroups).mockResolvedValue({
    items: [], total: 0, page: 1, page_size: 20, has_next: false,
  } as never)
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

describe('图库提交来源筛选', () => {
  it('下拉展示四分类计数，选择 AI 提交后列表带 job_source=ai', async () => {
    renderPage()

    const select = await screen.findByLabelText('提交')
    expect(await screen.findByRole('option', { name: 'AI 提交（12）' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: '网页提交（5）' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: '续跑（2）' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: '未记录（7）' })).toBeInTheDocument()

    fireEvent.change(select, { target: { value: 'ai' } })

    await waitFor(() => expect(imageApi.list).toHaveBeenCalledWith(
      expect.objectContaining({ job_source: 'ai' }),
    ))
    expect(select).toHaveValue('ai')
  })

  it('URL 带 job_source=web 时首屏即按网页提交过滤', async () => {
    renderPage('/gallery?job_source=web')

    await waitFor(() => expect(imageApi.list).toHaveBeenCalledWith(
      expect.objectContaining({ job_source: 'web' }),
    ))
    expect(await screen.findByLabelText('提交')).toHaveValue('web')
  })

  it('非法 job_source 不参与查询', async () => {
    renderPage('/gallery?job_source=bogus')

    await waitFor(() => expect(imageApi.list).toHaveBeenCalled())
    const params = vi.mocked(imageApi.list).mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(params.job_source).toBeUndefined()
    expect(await screen.findByLabelText('提交')).toHaveValue('')
  })

  it('按任务查看同样带上提交来源过滤', async () => {
    renderPage('/gallery?job_source=resume')

    fireEvent.click(await screen.findByRole('button', { name: '按任务查看' }))

    await waitFor(() => expect(imageApi.jobGroups).toHaveBeenCalledWith(
      expect.objectContaining({ job_source: 'resume' }),
    ))
  })
})
