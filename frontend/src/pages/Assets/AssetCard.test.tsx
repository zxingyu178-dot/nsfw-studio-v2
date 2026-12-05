import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { AssetDTO } from '../../types/workbench'
import { AssetCard } from './AssetCard'

const asset: AssetDTO = {
  id: 'as_1',
  type: 'face',
  name: '角色脸型',
  favorite: true,
  archived: false,
  source_image_id: null,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-02T00:00:00Z',
  current_version: null,
}

describe('AssetCard', () => {
  it('展示名称与收藏标记', () => {
    render(<AssetCard asset={asset} onOpen={vi.fn()} />)

    expect(screen.getByText(/角色脸型/)).toBeInTheDocument()
    expect(screen.getByText('人脸')).toBeInTheDocument()
  })

  it('卡片可键盘聚焦，Enter/Space 打开详情', () => {
    const onOpen = vi.fn()
    render(<AssetCard asset={asset} onOpen={onOpen} />)

    const card = screen.getByRole('button', { name: /按 Enter 查看详情/ })
    expect(card).toHaveAttribute('tabindex', '0')

    fireEvent.keyDown(card, { key: 'Enter' })
    expect(onOpen).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(card, { key: ' ' })
    expect(onOpen).toHaveBeenCalledTimes(2)
    fireEvent.click(card)
    expect(onOpen).toHaveBeenCalledTimes(3)
    expect(onOpen).toHaveBeenCalledWith('as_1')
  })
})
