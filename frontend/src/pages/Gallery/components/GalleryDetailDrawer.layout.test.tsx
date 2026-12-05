import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { imageApi, jobApi, promptApi } from '../../../api/client'
import { formatDateTime } from '../../../utils/format'
import type { ImageDTO } from '../../../types/workbench'
import { GalleryDetailDrawer, type GalleryDetailDrawerProps } from './GalleryDetailDrawer'

vi.mock('../../../api/client', () => ({
  ApiRequestError: class extends Error {},
  imageApi: {
    versions: vi.fn(),
    provenance: vi.fn(),
    setStatus: vi.fn(),
    favorite: vi.fn(),
    workbench: vi.fn(),
    cleanupRejected: vi.fn(),
  },
  jobApi: { get: vi.fn() },
  assetApi: { create: vi.fn() },
  promptApi: { list: vi.fn(), get: vi.fn(), listVersions: vi.fn(), setPreviewImage: vi.fn() },
}))

const image: ImageDTO = {
  id: 'img_layout',
  job_id: 'job_layout',
  job_item_id: 'item_layout',
  parent_image_id: null,
  kind: 'original',
  file_path: 'images/layout.png',
  width: 1024,
  height: 768,
  seed: 777,
  review_status: 'UNREVIEWED',
  favorite: false,
  source: 'comfyui',
  metadata: {},
  created_at: '2026-10-20T08:00:00Z',
  updated_at: '2026-10-20T08:00:00Z',
}

function renderDrawer(props: Partial<GalleryDetailDrawerProps> = {}) {
  return render(
    <MemoryRouter>
      <GalleryDetailDrawer
        image={image}
        onClose={vi.fn()}
        onUpdated={vi.fn()}
        onSelectImage={vi.fn()}
        onUseAsInput={vi.fn()}
        onReviewStart={vi.fn()}
        onFavoriteStart={vi.fn()}
        onPreviewLightbox={vi.fn()}
        onDeleted={vi.fn()}
        {...props}
      />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(jobApi.get).mockResolvedValue({
    id: 'job_layout',
    positive_prompt_snapshot: 'layout prompt',
    negative_prompt_snapshot: 'layout negative',
  } as never)
  vi.mocked(imageApi.versions).mockResolvedValue({
    image,
    parent: null,
    children: [{ ...image, id: 'img_layout_child', kind: 'upscaled', width: 2048, height: 1536 }],
  })
  vi.mocked(imageApi.provenance).mockResolvedValue({
    image_id: image.id,
    kind: image.kind,
    parent_image_id: null,
    root_image_id: image.id,
    scale: null,
    job_id: image.job_id,
    job_item_id: image.job_item_id,
    stage_id: 'stage_layout',
    stage_index: 0,
    stage_item_id: 'stage_item_layout',
    module_id: 'basic_generate',
    module_version: '1.0.0',
    provider: 'comfyui',
    binding_version: 'v1',
    workflow_hash: 'workflow-layout',
    binding_hash: 'binding-layout',
    seed: 777,
  })
})

describe('GalleryDetailDrawer 布局契约', () => {
  it('按概览、操作、版本、高级信息和危险区分区，并保留核心参数与危险操作语义', async () => {
    renderDrawer()

    await screen.findByText('workflow-layout')
    expect.soft(screen.queryByRole('heading', { name: '概览' })).toBeInTheDocument()
    expect.soft(screen.queryByRole('heading', { name: '操作' })).toBeInTheDocument()
    expect.soft(screen.queryByRole('heading', { name: '版本' })).toBeInTheDocument()
    expect.soft(screen.queryByRole('heading', { name: '高级信息' })).toBeInTheDocument()
    expect.soft(screen.queryByRole('heading', { name: '危险区' })).toBeInTheDocument()

    expect(screen.getByText('1024 × 768')).toBeInTheDocument()
    expect(screen.getAllByText('777').length).toBeGreaterThan(0)

    const rejectButton = screen.getByRole('button', { name: '淘汰此图' })
    expect(rejectButton).toBeInTheDocument()
    expect(rejectButton).toHaveClass('ds-btn--danger')
  })

  it('概览显示原任务底模短名，缺少快照时显示占位', async () => {
    vi.mocked(jobApi.get).mockResolvedValue({
      id: 'job_layout',
      positive_prompt_snapshot: 'layout prompt',
      negative_prompt_snapshot: '',
      workflow_snapshot: {
        modules: [{ module_id: 'anime_generate', config: { model: 'NoobAI-XL-v1.1.safetensors' } }],
      },
    } as never)
    renderDrawer()
    expect(await screen.findByText('底模')).toBeInTheDocument()
    expect(await screen.findByText('NoobAI-XL-v1.1')).toBeInTheDocument()
  })

  it('概览显示任务提交来源并对 AI 直提加徽标', async () => {
    vi.mocked(jobApi.get).mockResolvedValue({
      id: 'job_layout', source: 'agent',
      positive_prompt_snapshot: 'layout prompt',
      negative_prompt_snapshot: '',
    } as never)
    renderDrawer()
    expect(await screen.findByText('提交来源')).toBeInTheDocument()
    expect(await screen.findByText('AI 提交')).toBeInTheDocument()
    expect(screen.getByText('AI')).toBeInTheDocument()
  })

  it('提交来源旁可一键只看同来源，AI 与网页分别映射到 job_source 值', async () => {
    const onFilterSubmitSource = vi.fn()
    vi.mocked(jobApi.get).mockResolvedValue({
      id: 'job_layout', source: 'agent',
      positive_prompt_snapshot: 'layout prompt', negative_prompt_snapshot: '',
    } as never)
    const first = renderDrawer({ onFilterSubmitSource })
    fireEvent.click(await screen.findByRole('button', { name: '只看「AI 提交」' }))
    expect(onFilterSubmitSource).toHaveBeenCalledWith('ai')
    first.unmount()

    vi.mocked(jobApi.get).mockResolvedValue({
      id: 'job_layout', source: 'web',
      positive_prompt_snapshot: 'layout prompt', negative_prompt_snapshot: '',
    } as never)
    renderDrawer({ onFilterSubmitSource })
    fireEvent.click(await screen.findByRole('button', { name: '只看「网页提交」' }))
    expect(onFilterSubmitSource).toHaveBeenLastCalledWith('web')
  })

  it('来源任务旁可一键只看此任务', async () => {
    const onFilterJob = vi.fn()
    renderDrawer({ onFilterJob })
    fireEvent.click(await screen.findByRole('button', { name: '只看此任务' }))
    expect(onFilterJob).toHaveBeenCalledWith('job_layout')
  })

  it('底模旁可一键只看此底模，并向筛选传递原始文件名', async () => {
    vi.mocked(jobApi.get).mockResolvedValue({
      id: 'job_layout',
      positive_prompt_snapshot: 'layout prompt',
      negative_prompt_snapshot: '',
      workflow_snapshot: {
        modules: [{ module_id: 'anime_generate', config: { model: ' NoobAI-XL-v1.1.safetensors ' } }],
      },
    } as never)
    const onFilterModel = vi.fn()
    renderDrawer({ onFilterModel })
    fireEvent.click(await screen.findByRole('button', { name: '只看此底模' }))
    expect(onFilterModel).toHaveBeenCalledWith('NoobAI-XL-v1.1.safetensors')
  })

  it('生成时间使用任务完成时间，并显示原任务提示词名称与版本', async () => {
    vi.mocked(jobApi.get).mockResolvedValue({
      id: 'job_layout', source: 'agent',
      positive_prompt_snapshot: 'layout prompt', negative_prompt_snapshot: '',
      finished_at: '2026-10-20T09:30:00Z',
      workbench_snapshot: {
        source_prompt_id: 'prm_1', source_prompt_version_id: 'prmv_2',
      },
    } as never)
    vi.mocked(promptApi.get).mockResolvedValue({
      id: 'prm_1', name: '赛博少女', current_version: { id: 'prmv_9', version_no: 9 },
    } as never)
    vi.mocked(promptApi.listVersions).mockResolvedValue([
      { id: 'prmv_2', version_no: 2 },
    ] as never)

    renderDrawer()
    expect(await screen.findByText('赛博少女 · 第 2 版')).toBeInTheDocument()
    expect(await screen.findByText(formatDateTime('2026-10-20T09:30:00Z'))).toBeInTheDocument()
  })

  it('提示词版本旁可一键只看此版本，传递提示词与显式版本 ID', async () => {
    vi.mocked(jobApi.get).mockResolvedValue({
      id: 'job_layout', source: 'agent',
      positive_prompt_snapshot: 'layout prompt', negative_prompt_snapshot: '',
      workbench_snapshot: {
        source_prompt_id: 'prm_1', source_prompt_version_id: 'prmv_2',
      },
    } as never)
    vi.mocked(promptApi.get).mockResolvedValue({
      id: 'prm_1', name: '赛博少女', current_version: { id: 'prmv_9', version_no: 9 },
    } as never)
    vi.mocked(promptApi.listVersions).mockResolvedValue([
      { id: 'prmv_2', version_no: 2 },
    ] as never)
    const onFilterPromptVersion = vi.fn()

    renderDrawer({ onFilterPromptVersion })
    fireEvent.click(await screen.findByRole('button', { name: '只看此版本' }))
    expect(onFilterPromptVersion).toHaveBeenCalledWith('prm_1', 'prmv_2')
  })

  it('导入图片显示入库时间，不冒充生成时间', async () => {
    renderDrawer({ image: { ...image, job_id: null, source: 'import' } })
    expect(await screen.findByText('入库时间')).toBeInTheDocument()
    expect(screen.queryByText('生成时间')).not.toBeInTheDocument()
  })
})
