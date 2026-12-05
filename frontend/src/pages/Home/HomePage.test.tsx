import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { imageApi, mobileReviewApi } from '../../api/client'
import type { ImageDTO, QueueDTO } from '../../types/workbench'
import HomePage from './HomePage'

const state = vi.hoisted(() => ({ queue: null as QueueDTO | null, snapshotFailed: false, output: undefined as (() => void) | undefined }))
vi.mock('../../api/client', () => ({ imageApi: { list: vi.fn(), recentProduction: vi.fn(), executionTiming: vi.fn(), setStatus: vi.fn(), favorite: vi.fn() }, mobileReviewApi: { runtime: vi.fn() } }))
vi.mock('../../stores/jobStore', () => ({ useJobStore: () => state, subscribeJobOutput: (fn: () => void) => { state.output = fn; return () => { state.output = undefined } } }))
vi.mock('../Generate/components/QueuePanel', () => ({ QueuePanel: () => <button>暂停队列</button> }))

function openHome() {
  render(<MemoryRouter initialEntries={['/']}><HomePage /></MemoryRouter>)
}

beforeEach(() => {
  vi.mocked(imageApi.recentProduction).mockResolvedValue({ total: 0 })
  vi.mocked(mobileReviewApi.runtime).mockRejectedValue(new Error("unknown"))
  state.snapshotFailed = false
  state.queue = {
    running: { id: 'batch', requested_count: 12, completed_count: 8, items: [
      { image_id: 'image-1' }, { image_id: 'image-1' }, { image_id: null },
    ], stages: [{ module_id: 'sample-stage', status: 'RUNNING' }] },
    worker: { running: true, queue_paused: false }, queued: [{}], paused: [],
  } as unknown as QueueDTO
  vi.mocked(imageApi.list).mockImplementation(async ({ status } = {}) => ({
    items: status === 'NEW' ? [{ id: 'image-1', job_id: 'batch', created_at: '2026-01-01' } as ImageDTO] : [],
    total: 0, page: 1, page_size: 6, has_next: false,
  }))
})

it('以入库图 ID 计数，展示队列控制和图库、手动入口', async () => {
  openHome()
  expect(screen.getByText(/计划 12 张/)).toHaveTextContent('已出 1 / 计划 12 张')
  expect(screen.getByText(/sample-stage/)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '暂停队列' })).toBeInTheDocument()
  expect(await screen.findByRole('button', { name: '快审入库作品 1' })).toBeInTheDocument()
  fireEvent.click(screen.getByText('手动补单'))
  expect(screen.getByRole('link', { name: '打开手动工作台' })).toHaveAttribute('href', '/generate')
})

it('队列获取失败时隐藏陈旧批次与操作，并允许重读入库结果', async () => {
  state.snapshotFailed = true
  vi.mocked(imageApi.list).mockRejectedValueOnce(new Error('offline'))
  openHome()
  expect(screen.getByRole('status')).toHaveTextContent('队列状态暂不可用')
  expect(screen.queryByRole('button', { name: '暂停队列' })).not.toBeInTheDocument()
  expect(await screen.findByRole('alert')).toHaveTextContent('最近入库读取失败')
  fireEvent.click(screen.getByRole('button', { name: '刷新' }))
  expect(await screen.findByRole('button', { name: '快审入库作品 1' })).toBeInTheDocument()
})

it('shows a confirmed zero and keeps independent services unknown without a probe', async () => {
  openHome()
  expect(await screen.findByText('0 张成品入库')).toBeInTheDocument()
  expect(screen.getByText('0.0')).toBeInTheDocument()
  expect(screen.getByText('队列 Worker · 在线')).toBeInTheDocument()
  expect(screen.getByText('手机审核桥 · 未知')).toBeInTheDocument()
  expect(screen.getByText('过滤口 · 未接入')).toBeInTheDocument()
})

it(' keeps the current image mounted and advances only after a successful review action', async () => {
  const image = (id: string, created_at: string) => ({ id, created_at }) as ImageDTO
  const a = image('a', '2026-01-02')
  const b = image('b', '2026-01-01')
  const latest = image('latest', '2026-01-03')
  let rows = [b, a]
  vi.mocked(imageApi.list).mockImplementation(async ({ status } = {}) => ({
    items: status === 'NEW' ? rows : [], total: rows.length, page: 1, page_size: 6, has_next: false,
  }))
  vi.mocked(imageApi.executionTiming).mockImplementation(async id =>
    id === 'a' ? { duration_ms: 2350, kind: 'stage' } : null)
  vi.mocked(imageApi.favorite).mockResolvedValue(a)
  vi.mocked(imageApi.setStatus).mockRejectedValueOnce(new Error('failed')).mockResolvedValue(b)

  openHome()
  fireEvent.click(await screen.findByRole('button', { name: '快审入库作品 1' }))
  const dialog = screen.getByRole('dialog')
  const current = dialog.querySelector('.lb-img')!
  expect(current).toHaveAttribute('src', expect.stringContaining('/a/'))
  expect(await within(dialog).findByText('产出阶段执行用时 · 2.4 秒')).toBeInTheDocument()

  rows = [b, latest, latest, a]
  act(() => state.output?.())
  await screen.findByRole('button', { name: '快审入库作品 3' })
  expect(screen.queryByRole('button', { name: '快审入库作品 4' })).toBeNull()
  expect(dialog.querySelector('.lb-img')).toBe(current)

  fireEvent.click(within(dialog).getByRole('button', { name: '收藏' }))
  expect(imageApi.favorite).toHaveBeenCalledWith('a', true)
  expect(imageApi.setStatus).not.toHaveBeenCalled()
  await within(dialog).findByText('执行用时 · 未记录')
  expect(dialog.querySelector('.lb-img')).toHaveAttribute('src', expect.stringContaining('/b/'))

  fireEvent.click(within(dialog).getByRole('button', { name: '淘汰' }))
  await within(dialog).findByRole('alert')
  expect(dialog.querySelector('.lb-img')).toHaveAttribute('src', expect.stringContaining('/b/'))
  fireEvent.click(within(dialog).getByRole('button', { name: '淘汰' }))
  expect(imageApi.setStatus).toHaveBeenCalledWith('b', { status: 'REJECT' })
  await screen.findByText(/没有更早的待快审作品/)

  rows = [b, latest, a, image('new-arrival', '2026-01-04')]
  act(() => state.output?.())
  await waitFor(() => expect(document.querySelector('.lb-img')).toHaveAttribute('src', expect.stringContaining('/new-arrival/')))
})

it('桌面上的最近入库读取失败后可在原位重试', async () => {
  vi.stubGlobal('matchMedia', () => ({
    matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }))
  try {
    vi.mocked(imageApi.list).mockRejectedValueOnce(new Error('offline'))
    openHome()
    const recent = screen.getByRole('region', { name: '最近入库' })
    expect(await within(recent).findByRole('alert')).toHaveTextContent('最近入库读取失败')
    fireEvent.click(within(recent).getByRole('button', { name: '重试读取最近入库' }))
    expect(await within(recent).findByRole('button', { name: '快审入库作品 1' })).toBeInTheDocument()
    expect(within(recent).queryByRole('alert')).not.toBeInTheDocument()
  } finally {
    vi.unstubAllGlobals()
  }
})
