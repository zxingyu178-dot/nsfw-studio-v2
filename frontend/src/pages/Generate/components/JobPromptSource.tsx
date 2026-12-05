import { Link } from 'react-router-dom'

/** 队列摘要 / 当前任务共用的提示词溯源字段（均可缺省）。 */
export interface JobPromptSourceFields {
  prompt_name?: string | null
  prompt_version_no?: number | null
  prompt_id?: string | null
  prompt_version_id?: string | null
}

/** “名称 · 第 N 版”；只有名称时退化为名称，无来源返回 null。 */
export function jobPromptSourceLabel(job: JobPromptSourceFields): string | null {
  const name = job.prompt_name?.trim()
  if (!name) return null
  return job.prompt_version_no != null ? `${name} · 第 ${job.prompt_version_no} 版` : name
}

/** 仅在版本精确属于该 Prompt 时生成图库跳转；其余情况不猜。 */
export function jobPromptSourceLink(job: JobPromptSourceFields): string | null {
  if (!job.prompt_id || !job.prompt_version_id) return null
  return `/gallery?prompt=${encodeURIComponent(job.prompt_id)}&prompt_version=${encodeURIComponent(job.prompt_version_id)}`
}

/**
 * 提示词溯源行：精确有效时链接到图库版本筛选，只有名称时保持纯文本。
 * 队列行与当前任务卡片共用同一展示口径。
 */
export function JobPromptSource({
  job,
  className = 'wb-queue-item__prompt',
}: {
  job: JobPromptSourceFields
  className?: string
}) {
  const label = jobPromptSourceLabel(job)
  if (!label) return null
  const to = jobPromptSourceLink(job)
  if (to) {
    return (
      <Link className={className} to={to} title={`在图库中查看 ${label} 的全部产出`}>
        提示词 {label}
      </Link>
    )
  }
  return (
    <div className={className} title={label}>
      提示词 {label}
    </div>
  )
}
