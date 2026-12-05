import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { imageThumbUrl, shortJobId, type ImageJobGroupDTO } from '../../../types/workbench'
import { formatDateTime } from '../../../utils/format'
import { GalleryGroupView } from './GalleryGroupView'

const group = {
  job_id: 'job_12345678abcdef',
  module_id: 'anime_generate',
  created_at: '2026-10-20T02:30:00Z',
  total: 9,
  unreviewed: 3,
  kept: 2,
  rejected: 1,
  favorites: 4,
  preview_image_ids: ['img_1', 'img_2', 'img_3', 'img_4', 'img_5'],
  model: 'NoobAI-XL-v1.1.safetensors',
} as ImageJobGroupDTO

function renderView(overrides: Partial<React.ComponentProps<typeof GalleryGroupView>> = {}) {
  const props: React.ComponentProps<typeof GalleryGroupView> = {
    groups: [group],
    loading: false,
    hasNext: false,
    page: 1,
    onApplyJobFilter: vi.fn(),
    onPreview: vi.fn(),
    onReviewJob: vi.fn(),
    onLoadMore: vi.fn(),
    ...overrides,
  }
  return { ...render(<GalleryGroupView {...props} />), props }
}

describe('GalleryGroupView', () => {
  it('展示任务摘要、四类计数和最多四张缩略图', () => {
    const { container } = renderView()

    expect(screen.getByText(shortJobId(group.job_id))).toBeInTheDocument()
    expect(container).toHaveTextContent(formatDateTime(group.created_at))
    expect(screen.getByText('动漫生成')).toBeInTheDocument()
    expect(screen.getByText('NoobAI-XL-v1.1')).toHaveAttribute('title', 'NoobAI-XL-v1.1.safetensors')
    expect(screen.getByText(/未审核\s*3/)).toBeInTheDocument()
    expect(screen.getByText(/保留\s*2/)).toBeInTheDocument()
    expect(screen.getByText(/收藏\s*4/)).toBeInTheDocument()
    expect(screen.getByText(/淘汰\s*1/)).toBeInTheDocument()

    const thumbnails = container.querySelectorAll<HTMLImageElement>('.gal-group__thumb')
    expect(thumbnails).toHaveLength(4)
    expect([...thumbnails].map((image) => image.src)).toEqual(
      group.preview_image_ids!.slice(0, 4).map((id) => new URL(imageThumbUrl(id), window.location.href).href),
    )
    expect([...thumbnails].every((image) => image.getAttribute('loading') === 'lazy')).toBe(true)
    expect(screen.getByText('+5')).toBeInTheDocument()
  })

  it('旧任务没有底模/未知模块时回退原始 ID 且不占位', () => {
    renderView({ groups: [{ ...group, module_id: 'legacy_module', model: null }] })

    expect(screen.getByText('legacy_module')).toBeInTheDocument()
    expect(screen.queryByText('NoobAI-XL-v1.1')).not.toBeInTheDocument()
  })

  it('点击卡片时应用任务筛选', () => {
    const onApplyJobFilter = vi.fn()
    renderView({ onApplyJobFilter })

    fireEvent.click(screen.getByText(shortJobId(group.job_id)).closest('.gal-group')!)

    expect(onApplyJobFilter).toHaveBeenCalledOnce()
    expect(onApplyJobFilter).toHaveBeenCalledWith(group.job_id)
  })

  it('没有预览图片时展示占位', () => {
    renderView({ groups: [{ ...group, preview_image_ids: undefined }] })

    expect(screen.getByText('暂无预览')).toBeInTheDocument()
  })

  it('点击开始审核只触发审核操作且不冒泡到卡片', () => {
    const onApplyJobFilter = vi.fn()
    const onReviewJob = vi.fn()
    renderView({ onApplyJobFilter, onReviewJob })

    fireEvent.click(screen.getByRole('button', { name: '开始审核' }))

    expect(onReviewJob).toHaveBeenCalledOnce()
    expect(onReviewJob).toHaveBeenCalledWith(group.job_id)
    expect(onApplyJobFilter).not.toHaveBeenCalled()
  })

  it('任务卡片可键盘聚焦，Enter/Space 应用筛选且内部按钮不误触', () => {
    const onApplyJobFilter = vi.fn()
    const onReviewJob = vi.fn()
    renderView({ onApplyJobFilter, onReviewJob })

    const card = screen.getByRole('button', { name: /按 Enter 查看该任务/ })
    expect(card).toHaveAttribute('tabindex', '0')

    fireEvent.keyDown(card, { key: 'Enter' })
    expect(onApplyJobFilter).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(card, { key: ' ' })
    expect(onApplyJobFilter).toHaveBeenCalledTimes(2)

    fireEvent.keyDown(screen.getByRole('button', { name: '开始审核' }), { key: 'Enter' })
    expect(onApplyJobFilter).toHaveBeenCalledTimes(2)
    expect(onReviewJob).not.toHaveBeenCalled()
  })
})

it('opens the clicked batch thumbnail without changing the batch filter', () => {
  const { props } = renderView()
  fireEvent.click(screen.getByRole('button', { name: '查看批次大图 2' }))
  expect(props.onPreview).toHaveBeenCalledWith(group.preview_image_ids!.slice(0, 4), 1)
  expect(props.onApplyJobFilter).not.toHaveBeenCalled()
})
