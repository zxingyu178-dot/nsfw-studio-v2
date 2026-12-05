import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { imageApi, jobApi, promptApi } from '../../api/client'
import GalleryPage from './GalleryPage'

vi.mock('../../api/client', () => ({
  ApiRequestError: class extends Error {},
  imageApi: {
    list: vi.fn(),
    versions: vi.fn(),
    provenance: vi.fn(),
    favorite: vi.fn(),
    workbench: vi.fn(),
    importFiles: vi.fn(),
    jobGroups: vi.fn(),
  },
  jobApi: { list: vi.fn(), get: vi.fn() },
  assetApi: { create: vi.fn() },
  promptApi: { get: vi.fn(), listVersions: vi.fn() },
}))

function LocationProbe() {
  const location = useLocation()
  return <output aria-label="当前查询参数">{location.search}</output>
}

function renderPage(initialEntry = '/gallery') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <GalleryPage />
      <LocationProbe />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(imageApi.list).mockResolvedValue({
    items: [], total: 0, page: 1, page_size: 40, has_next: false,
  } as never)
  vi.mocked(imageApi.versions).mockRejectedValue(new Error('none'))
  vi.mocked(imageApi.provenance).mockRejectedValue(new Error('none'))
  vi.mocked(imageApi.jobGroups).mockResolvedValue({
    items: [], total: 0, page: 1, page_size: 20, has_next: false,
  } as never)
  vi.mocked(jobApi.list).mockResolvedValue({ items: [] } as never)
  vi.mocked(promptApi.get).mockResolvedValue({
    id: 'prm_1', name: '赛博少女',
    current_version: { id: 'prmv_2', version_no: 2 },
  } as never)
})

describe('Gallery 提示词版本筛选', () => {
  it('从 URL 恢复提示词版本筛选，列表按 prompt/version 查询并显示可读徽标', async () => {
    renderPage('/gallery?prompt=prm_1&prompt_version=prmv_2')

    await waitFor(() => expect(imageApi.list).toHaveBeenCalledWith(
      expect.objectContaining({ prompt_id: 'prm_1', prompt_version_id: 'prmv_2', page: 1 }),
    ))
    expect(await screen.findByText(/提示词版本：/)).toBeInTheDocument()
    const label = await screen.findByText(/赛博少女 · 第 2 版/)

    fireEvent.click(within(label.closest('.gal-active-filters') as HTMLElement)
      .getByRole('button', { name: '清除全部' }))

    await waitFor(() => {
      expect(screen.getByLabelText('当前查询参数')).toHaveTextContent('')
      expect(imageApi.list).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ prompt_id: expect.anything() }),
      )
    })
    expect(screen.queryByText(/赛博少女 · 第 2 版/)).not.toBeInTheDocument()
  })

  it('只有版本没有提示词的 URL 会被清理，不发起无效筛选', async () => {
    renderPage('/gallery?prompt_version=prmv_2')

    await waitFor(() => expect(screen.getByLabelText('当前查询参数')).toHaveTextContent(''))
    expect(imageApi.list).toHaveBeenCalledWith(
      expect.not.objectContaining({ prompt_version_id: expect.anything() }),
    )
    expect(promptApi.get).not.toHaveBeenCalled()
  })
})
