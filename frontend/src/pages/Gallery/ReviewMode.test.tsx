import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, createEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { imageApi } from '../../api/client'
import { ReviewMode } from './ReviewMode'
import type { ImageDTO } from '../../types/workbench'

vi.mock('../../api/client', () => ({
  ApiRequestError: class extends Error {},
  imageApi: {
    setStatus: vi.fn(),
    favorite: vi.fn(),
  },
}))

function makeImage(id: string, status: ImageDTO['status'] = 'NEW', favorite = false): ImageDTO {
  return {
    id,
    job_id: 'job_1',
    job_item_id: null,
    parent_image_id: null,
    kind: 'original',
    file_path: `originals/${id}.png`,
    width: 800,
    height: 600,
    seed: 1,
    review_status: 'UNREVIEWED',
    favorite,
    status,
    source: 'comfyui',
    metadata: {},
    created_at: '2026-01-01T00:00:00',
    updated_at: '2026-01-01T00:00:00',
  }
}

const images = [makeImage('img_a'), makeImage('img_b'), makeImage('img_c')]

function renderMode() {
  return render(
    <MemoryRouter>
      <ReviewMode images={images} onClose={() => {}} onChanged={() => {}} />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  // setStatus 返回打标后的图（只改 status，不动 favorite）
  vi.mocked(imageApi.setStatus).mockImplementation((id, body) =>
    Promise.resolve({ ...images.find((i) => i.id === id)!, status: body.status } as ImageDTO),
  )
  // favorite 独立切换
  vi.mocked(imageApi.favorite).mockImplementation((id, fav) =>
    Promise.resolve({ ...images.find((i) => i.id === id)!, favorite: fav } as ImageDTO),
  )
})

describe('ReviewMode 审核选片', () => {
  it('显示进度与统计，大图默认载 preview（Space 放大才载 original）', () => {
    const { container } = renderMode()
    expect(screen.getByText('1 / 3')).toBeInTheDocument()
    const img = container.querySelector('.rv-img') as HTMLImageElement
    expect(img.getAttribute('src')).toBe('/api/v1/images/img_a/preview')

    // Space 放大 → 切到 original
    fireEvent.keyDown(document, { key: ' ' })
    expect((container.querySelector('.rv-img') as HTMLImageElement).getAttribute('src')).toBe(
      '/api/v1/images/img_a/content',
    )
  })

  it('点「保留」调用 setStatus(KEEP) 并自动跳到下一张', async () => {
    renderMode()
    fireEvent.click(screen.getByRole('button', { name: /保留/ }))
    await waitFor(() => expect(imageApi.setStatus).toHaveBeenCalledWith('img_a', { status: 'KEEP' }))
    // 自动前进
    expect(await screen.findByText('2 / 3')).toBeInTheDocument()
  })

  it('「淘汰」调 setStatus(REJECT)；「收藏」调 favorite 独立切换（不改审核状态）', async () => {
    renderMode()
    fireEvent.click(screen.getByRole('button', { name: /淘汰/ }))
    await waitFor(() => expect(imageApi.setStatus).toHaveBeenCalledWith('img_a', { status: 'REJECT' }))
    // 收藏走 favorite，而不是 setStatus('FAVORITE')
    fireEvent.click(screen.getByRole('button', { name: /收藏/ }))
    await waitFor(() => expect(imageApi.favorite).toHaveBeenCalledWith('img_b', true))
    expect(imageApi.setStatus).not.toHaveBeenCalledWith('img_b', expect.objectContaining({ status: 'FAVORITE' }))
  })
})

describe('KeyboardReview 快捷键', () => {  it('方向键切换；A 保留 / D 淘汰 / F 收藏(favorite)；Space 放大', async () => {
    const { container } = renderMode()
    expect(screen.getByText('1 / 3')).toBeInTheDocument()

    // → 下一张
    fireEvent.keyDown(document, { key: 'ArrowRight' })
    expect(screen.getByText('2 / 3')).toBeInTheDocument()
    // ← 上一张
    fireEvent.keyDown(document, { key: 'ArrowLeft' })
    expect(screen.getByText('1 / 3')).toBeInTheDocument()

    // A = 保留
    fireEvent.keyDown(document, { key: 'a' })
    await waitFor(() => expect(imageApi.setStatus).toHaveBeenCalledWith('img_a', { status: 'KEEP' }))

    // D = 淘汰（当前已前进到 img_b）
    fireEvent.keyDown(document, { key: 'd' })
    await waitFor(() => expect(imageApi.setStatus).toHaveBeenCalledWith('img_b', { status: 'REJECT' }))

    // F = 收藏（前进到 img_c）：走 favorite，不再 setStatus('FAVORITE')
    fireEvent.keyDown(document, { key: 'f' })
    await waitFor(() => expect(imageApi.favorite).toHaveBeenCalledWith('img_c', true))

    // Space 放大：img 进入 zoomed 态
    fireEvent.keyDown(document, { key: ' ' })
    expect(container.querySelector('.rv-img--zoomed')).toBeTruthy()
  })
})

describe('ReviewMode 模态焦点', () => {
  it('打开时焦点进入弹层，关闭后回到触发按钮', () => {
    const trigger = document.createElement('button')
    trigger.textContent = '打开审核'
    document.body.appendChild(trigger)
    trigger.focus()

    const view = renderMode()
    expect(screen.getByRole('dialog', { name: '审核模式' })).toHaveFocus()

    view.unmount()
    expect(trigger).toHaveFocus()
    trigger.remove()
  })

  it('Tab 在弹层内循环，不逃到背景', () => {
    renderMode()
    const dialog = screen.getByRole('dialog', { name: '审核模式' })
    const focusables = Array.from(dialog.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ))
    expect(focusables.length).toBeGreaterThan(1)

    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    // 从弹层容器本身出发：Tab 进入第一个控件，Shift+Tab 落到最后一个。
    dialog.focus()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(first).toHaveFocus()
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(last).toHaveFocus()

    last.focus()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(first).toHaveFocus()

    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(last).toHaveFocus()
  })

  it('焦点在按钮上时 Space 留给原生激活，不触发放大', () => {
    renderMode()
    const close = screen.getByRole('button', { name: '退出审核' })
    close.focus()

    const event = createEvent.keyDown(close, { key: ' ', code: 'Space' })
    fireEvent(close, event)
    expect(event.defaultPrevented).toBe(false)
  })
})
