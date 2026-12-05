import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueueStatusPill, queueStatusSummary } from '../TopNav'
import type { QueueDTO } from '../../types/workbench'

function queue(overrides: Partial<QueueDTO> = {}): QueueDTO {
  return {
    worker: { running: false, queue_paused: false, queue_paused_reason: null },
    running: null,
    queued: [],
    paused: [],
    ...overrides,
  } as QueueDTO
}

const job = (id: string, count: number) => ({ id, requested_count: count } as never)

describe('顶栏创作队列胶囊', () => {
  it('空闲 / 未加载时不占位', () => {
    expect(queueStatusSummary(null)).toBeNull()
    expect(queueStatusSummary(queue())).toBeNull()
  })

  it('生成中、排队、暂停与张数聚合', () => {
    const summary = queueStatusSummary(queue({
      running: { id: 'job_running' } as never,
      queued: [job('job_1', 2), job('job_2', 4)],
      paused: [job('job_paused', 1)],
    }))
    expect(summary).toEqual({
      label: '生成中 1 · 排队 2 · 暂停 1 · 6 张',
      tone: 'conflict',
      ariaLabel: '创作队列：生成中 1，排队 2，暂停 1，6 张',
    })
  })

  it('队列暂停优先提示并使用警示色', () => {
    const summary = queueStatusSummary(queue({
      worker: { running: false, queue_paused: true, queue_paused_reason: 'USER_REQUEST' },
      queued: [job('job_1', 3)],
    }))
    expect(summary?.label).toBe('队列暂停 · 排队 1 · 3 张')
    expect(summary?.tone).toBe('conflict')
  })

  it('运行中带入总进度百分比，越界自动收敛', () => {
    const runningQueue = queue({ running: { id: 'job_running' } as never })
    expect(queueStatusSummary(runningQueue, 42)).toEqual({
      label: '生成中 42%',
      tone: 'online',
      ariaLabel: '创作队列：生成中 42%',
    })
    expect(queueStatusSummary(runningQueue, 0)?.label).toBe('生成中 0%')
    expect(queueStatusSummary(runningQueue, 140)?.label).toBe('生成中 100%')
    expect(queueStatusSummary(runningQueue, -5)?.label).toBe('生成中 0%')
    // 未提供进度时保持原计数文案。
    expect(queueStatusSummary(runningQueue)?.label).toBe('生成中 1')
  })

  it('运行中胶囊显示百分比并可回到生产队列', () => {
    render(
      <MemoryRouter>
        <QueueStatusPill
          queue={queue({ running: { id: 'job_running' } as never, queued: [job('job_1', 2)] })}
          progressPercent={37}
        />
      </MemoryRouter>,
    )
    const link = screen.getByRole('link', { name: '创作队列：生成中 37%，排队 1，2 张' })
    expect(link).toHaveAttribute('href', '/#production-queue')
    expect(screen.getByText('生成中 37% · 排队 1 · 2 张')).toBeInTheDocument()
  })

  it('只有排队时使用等待色，胶囊链接到生产队列', () => {
    render(
      <MemoryRouter>
        <QueueStatusPill queue={queue({ queued: [job('job_1', 2)] })} />
      </MemoryRouter>,
    )
    const link = screen.getByRole('link', { name: '创作队列：排队 1，2 张' })
    expect(link).toHaveAttribute('href', '/#production-queue')
    expect(screen.getByText('排队 1 · 2 张')).toBeInTheDocument()
    expect(queueStatusSummary(queue({ queued: [job('job_1', 2)] }))?.tone).toBe('starting')
  })
})
