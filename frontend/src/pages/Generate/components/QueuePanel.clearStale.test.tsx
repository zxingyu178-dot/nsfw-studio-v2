import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

// ===== Mock jobStore =====
const mockUseJobStore = vi.fn()
const mockClearStale = vi.fn()

vi.mock('../../../stores/jobStore', () => ({
  useJobStore: (...args: unknown[]) => mockUseJobStore(...args),
  cancelJob: vi.fn(),
  pauseJob: vi.fn(),
  pauseQueue: vi.fn(),
  reorderQueue: vi.fn(),
  resumeJob: vi.fn(),
  resumeQueue: vi.fn(),
  clearStaleJobs: (...args: unknown[]) => mockClearStale(...args),
}))

import { QueuePanel } from './QueuePanel'

function emptyStore() {
  return {
    engine: null,
    engineLoaded: true,
    queue: {
      worker: { running: false, queue_paused: false, queue_paused_reason: null },
      running: null,
      queued: [],
      paused: [],
    },
    trackedJob: null,
    submitting: false,
    busyJobId: null,
    sseConnected: false,
    lastError: null,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockUseJobStore.mockReturnValue(emptyStore())
})

describe('QueuePanel AI 来源标识', () => {
  it('Agent 提交显示“AI 提交”，Web 任务不显示', () => {
    const queueJob = (id: string, source: string, model: string | null = null,
      prompt: { name?: string; versionNo?: number; promptId?: string; versionId?: string } = {}) => ({
      id,
      status: 'QUEUED',
      job_kind: 'generate',
      source,
      positive_prompt_snapshot: `prompt-${id}`,
      requested_count: 1,
      completed_count: 0,
      queue_position: 1,
      pause_requested: false,
      cancel_requested: false,
      error_type: null,
      error_message: null,
      module_id: 'anime_generate',
      model,
      prompt_name: prompt.name ?? null,
      prompt_version_no: prompt.versionNo ?? null,
      prompt_id: prompt.promptId ?? null,
      prompt_version_id: prompt.versionId ?? null,
      created_at: '',
      started_at: null,
      updated_at: '',
      stages: [],
    })
    mockUseJobStore.mockReturnValue({
      ...emptyStore(),
      queue: {
        worker: { running: false, queue_paused: false, queue_paused_reason: null },
        running: null,
        queued: [
          queueJob('job_agent', 'agent', 'NoobAI-XL-v1.1.safetensors',
            { name: 'sunflower field', versionNo: 1, promptId: 'prm_1', versionId: 'prmv_1' }),
          queueJob('job_web', 'web'),
          queueJob('job_name_only', 'agent', null, { name: 'legacy name' }),
        ],
        paused: [],
      },
    })
    render(<MemoryRouter><QueuePanel /></MemoryRouter>)
    expect(screen.getAllByText('AI 提交')).toHaveLength(2)
    expect(screen.getByText('prompt-job_agent')).toBeInTheDocument()
    expect(screen.getByText('prompt-job_web')).toBeInTheDocument()
    // 引用提示词库版本的任务显示可读溯源；精确有效时链接到该版本图库。
    expect(screen.getByText('提示词 sunflower field · 第 1 版')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '提示词 sunflower field · 第 1 版' }))
      .toHaveAttribute('href', '/gallery?prompt=prm_1&prompt_version=prmv_1')
    // 只有名称（无有效版本 ID）时保持纯文本，不做不可靠跳转。
    expect(screen.getByText('提示词 legacy name')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '提示词 legacy name' })).toBeNull()
    expect(screen.queryByText(/提示词 undefined|提示词 null/)).toBeNull()
    // 队列行显示底模短名与中文工作流名；没有模型的任务不出现 null / undefined。
    expect(screen.getByText(/NoobAI-XL-v1\.1 · 1 张/)).toBeInTheDocument()
    expect(screen.getAllByText(/动漫生成/)).toHaveLength(3)
    expect(screen.queryByText(/undefined|null/)).toBeNull()
  })
})

describe('QueuePanel 清理陈旧任务（v0.13.2）', () => {
  it('点击按钮先弹二次确认（说明不删图），确认前不调 clearStaleJobs', () => {
    render(<QueuePanel />)
    fireEvent.click(screen.getByRole('button', { name: '清理陈旧任务' }))
    // 确认框出现，文案明确"不会删除已生成的图片"
    expect(screen.getByText(/把上次未正常结束的排队中.*标记为已中断.*不会删除已生成的图片/s)).toBeInTheDocument()
    expect(mockClearStale).not.toHaveBeenCalled()
  })

  it('确认后调用 clearStaleJobs 并显示"已清理 N 个陈旧任务"', async () => {
    mockClearStale.mockResolvedValue(3)
    render(<QueuePanel />)
    fireEvent.click(screen.getByRole('button', { name: '清理陈旧任务' }))
    fireEvent.click(screen.getByRole('button', { name: '清理' }))
    await waitFor(() => expect(mockClearStale).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('已清理 3 个陈旧任务')).toBeInTheDocument()
  })

  it('取消确认：不调用 clearStaleJobs', () => {
    render(<QueuePanel />)
    fireEvent.click(screen.getByRole('button', { name: '清理陈旧任务' }))
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(mockClearStale).not.toHaveBeenCalled()
  })
})
