import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { CurrentJobCard } from './CurrentJobCard'
import type { JobDTO } from '../../../types/workbench'

vi.mock('../../../components/ui', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../../components/ui')
  return {
    ...actual,
    ElapsedTimer: () => <span data-testid="elapsed" />,
    ProgressBar: ({ ariaLabel }: { ariaLabel: string }) => <div role="progressbar" aria-label={ariaLabel} />,
  }
})

function runningJob(overrides: Partial<JobDTO> = {}): JobDTO {
  return {
    id: 'job_ai_model',
    source: 'agent',
    status: 'RUNNING',
    positive_prompt_snapshot: 'a cat',
    requested_count: 2,
    completed_count: 0,
    module_id: 'anime_generate',
    workflow_snapshot: {
      modules: [{ module_id: 'anime_generate', config: { model: 'NoobAI-XL-v1.1.safetensors' } }],
    },
    items: [],
    stages: [],
    error_type: null,
    error_message: null,
    created_at: '',
    updated_at: '',
    started_at: '',
    finished_at: '',
    cancel_requested: false,
    pause_requested: false,
    ...overrides,
  } as unknown as JobDTO
}

describe('CurrentJobCard 底模与来源', () => {
  it('Agent 任务显示底模短名、AI 提交与中文工作流名', () => {
    render(<CurrentJobCard job={runningJob()} busy={false} />)
    expect(screen.getByText('底模 NoobAI-XL-v1.1')).toBeInTheDocument()
    expect(screen.getByText('AI 提交')).toBeInTheDocument()
    expect(screen.getByText('动漫生成')).toBeInTheDocument()
  })

  it('Web / 无快照任务不显示底模与 AI 标识', () => {
    render(<CurrentJobCard job={runningJob({ source: 'web', workflow_snapshot: undefined })} busy={false} />)
    expect(screen.queryByText(/底模/)).toBeNull()
    expect(screen.queryByText('AI 提交')).toBeNull()
  })

  it('running 摘要带回提示词版本时显示可跳转溯源', () => {
    render(
      <MemoryRouter>
        <CurrentJobCard
          job={runningJob({
            prompt_name: 'sunflower field',
            prompt_version_no: 2,
            prompt_id: 'prm_1',
            prompt_version_id: 'prmv_2',
          })}
          busy={false}
        />
      </MemoryRouter>,
    )
    const link = screen.getByRole('link', { name: '提示词 sunflower field · 第 2 版' })
    expect(link).toHaveAttribute('href', '/gallery?prompt=prm_1&prompt_version=prmv_2')
  })

  it('只有名称时不链接，无来源不占位', () => {
    const { rerender } = render(
      <MemoryRouter>
        <CurrentJobCard job={runningJob({ prompt_name: '只有名称' })} busy={false} />
      </MemoryRouter>,
    )
    expect(screen.getByText('提示词 只有名称')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '提示词 只有名称' })).toBeNull()

    rerender(
      <MemoryRouter>
        <CurrentJobCard job={runningJob()} busy={false} />
      </MemoryRouter>,
    )
    expect(screen.queryByText(/提示词/)).toBeNull()
  })
})
