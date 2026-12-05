import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { imageApi, promptApi } from '../../api/client'
import { shortJobId } from '../../types/workbench'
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

function renderPage(initialEntry: string) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <GalleryPage />
      <LocationProbe />
    </MemoryRouter>,
  )
}

const ALL_FILTERS = '/gallery?q=sunflower&status=KEEP&job=job_abcdef1234567890'
  + '&prompt=prm_1&prompt_version=prmv_1&model=NoobAI-XL-v1.1.safetensors'
  + '&job_source=ai&source=comfyui&category=anime&series=%E6%9C%AB%E4%B8%96%E5%90%8E%E5%AE%AB'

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
  vi.mocked(promptApi.get).mockResolvedValue({
    id: 'prm_1', name: '赛博少女',
    current_version: { id: 'prmv_1', version_no: 1 },
  } as never)
})

describe('Gallery 当前筛选一览', () => {
  it('展示所有生效条件，并可单独移除其中一个', async () => {
    renderPage(ALL_FILTERS)

    await waitFor(() => expect(imageApi.list).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt_id: 'prm_1', prompt_version_id: 'prmv_1',
        model: 'NoobAI-XL-v1.1.safetensors', job_source: 'ai',
        source: 'comfyui', category: 'anime', series: '末世后宫',
        status: 'KEEP', search: 'sunflower',
      }),
    ))
    expect(await screen.findByText('搜索「sunflower」')).toBeInTheDocument()
    expect(screen.getByText('状态：保留')).toBeInTheDocument()
    expect(screen.getByText(`任务：${shortJobId('job_abcdef1234567890')}`)).toBeInTheDocument()
    expect(screen.getByText(/提示词版本：赛博少女 · 第 1 版/)).toBeInTheDocument()
    expect(screen.getByText('底模：NoobAI-XL-v1.1')).toBeInTheDocument()
    expect(screen.getByText('提交：AI 提交')).toBeInTheDocument()
    expect(screen.getByText('来源：生成')).toBeInTheDocument()
    expect(screen.getByText('分类：动漫')).toBeInTheDocument()
    expect(screen.getByText('系列：末世后宫')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '移除筛选：底模：NoobAI-XL-v1.1' }))

    await waitFor(() => {
      const search = screen.getByLabelText('当前查询参数').textContent ?? ''
      expect(search).not.toContain('model=')
      expect(search).toContain('prompt=prm_1') // 其余筛选保持不变
      expect(search).toContain('job_source=ai')
      expect(imageApi.list).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ model: expect.anything() }),
      )
    })
    expect(screen.queryByText('底模：NoobAI-XL-v1.1')).not.toBeInTheDocument()
  })

  it('清除全部会移除所有筛选并隐藏筛选条', async () => {
    renderPage(ALL_FILTERS)
    await screen.findByText('搜索「sunflower」')

    fireEvent.click(screen.getByRole('button', { name: '清除全部' }))

    await waitFor(() => {
      expect(screen.getByLabelText('当前查询参数')).toHaveTextContent('')
      expect(imageApi.list).toHaveBeenLastCalledWith(
        expect.not.objectContaining({
          search: expect.anything(),
          model: expect.anything(),
          job_source: expect.anything(),
          prompt_id: expect.anything(),
        }),
      )
    })
    await waitFor(() => expect(screen.queryByText('搜索「sunflower」')).not.toBeInTheDocument())
    expect(screen.queryByLabelText('当前筛选')).not.toBeInTheDocument()
  })
})
