import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { jobApi } from '../../../api/client'
import { refreshJobs } from '../../../stores/jobStore'
import type { ResumeInterruptedResult } from '../../../types/workbench'
import { QueuePanel } from './QueuePanel'

vi.mock('../../../api/client', () => ({
  ApiRequestError: class extends Error {},
  jobApi: { queue: vi.fn(), engineStatus: vi.fn(), resumeInterrupted: vi.fn() },
}))

const empty: ResumeInterruptedResult = {
  requeued: [], resumed: [], skipped: [], errors: [],
  requeued_count: 0, resumed_count: 0, remaining_images: 0,
}
const stale = { job_id: 'job_old', reason: 'WORKFLOW_CHANGED' }
const restored = {
  requeued: ['job_ready'], requeued_count: 1,
  resumed: [{ parent_job_id: 'job_parent', child_job_id: 'job_child' }], resumed_count: 1,
}

beforeEach(async () => {
  vi.resetAllMocks()
  vi.mocked(jobApi.queue).mockResolvedValue({
    worker: { running: false, queue_paused: true }, running: null, queued: [], paused: [],
  })
  vi.mocked(jobApi.engineStatus).mockResolvedValue({
    online: false, detail: '', engine_name: 'mock', engine_version: '',
  })
  await refreshJobs()
})

describe('工作台队列恢复中断任务', () => {
  it.each([
    [empty, '没有可恢复的中断任务'],
    [{ ...empty, ...restored }, '已恢复 2 个中断任务'],
    [{ ...empty, skipped: [stale] }, '1 个旧任务因工作流改版已跳过，可清理后重新生成'],
    [{ ...empty, ...restored, skipped: [stale] }, '已恢复 2 个中断任务；1 个旧任务因工作流改版已跳过，可清理后重新生成'],
    [{ ...empty, skipped: [{ job_id: 'job_example', reason: 'TEST_REASON' }] }, '另有 1 个任务已跳过（TEST_REASON）'],
    [{ ...empty, errors: [{ job_id: 'job_example', message: '模拟失败' }] }, '1 个任务恢复失败'],
  ] satisfies [ResumeInterruptedResult, string][])('展示恢复结果：%s', async (result, message) => {
    vi.mocked(jobApi.resumeInterrupted).mockResolvedValue(result)
    render(<QueuePanel />)
    fireEvent.click(screen.getByRole('button', { name: '恢复中断任务' }))
    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(jobApi.resumeInterrupted).toHaveBeenCalledTimes(1)
  })

  it('第二次请求失败时用错误提示替换先前的空结果', async () => {
    vi.mocked(jobApi.resumeInterrupted).mockResolvedValueOnce(empty).mockRejectedValueOnce(new Error('offline'))
    render(<QueuePanel />)
    const button = screen.getByRole('button', { name: '恢复中断任务' })
    fireEvent.click(button)
    await screen.findByText('没有可恢复的中断任务')
    fireEvent.click(button)
    expect(await screen.findByText('恢复中断任务失败')).toHaveAttribute('role', 'alert')
    expect(screen.queryByText('没有可恢复的中断任务')).toBeNull()
  })
})
