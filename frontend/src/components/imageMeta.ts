/** 图片详情/灯箱共用的展示口径：时间与提示词归属。 */
import { useEffect, useState } from 'react'

import { promptApi } from '../api/client'
import type { JobDTO } from '../types/workbench'

export interface ImageTimeFields {
  label: string
  value: string
}

/**
 * 生成时间以原任务完成时间为准；任务未完成时回退入库时间。
 * 外部导入没有任务，明确显示“入库时间”，不用入库时间冒充生成时间。
 */
export function resolveImageTime(
  image: { job_id: string | null; created_at: string },
  job: { finished_at?: string | null } | null,
): ImageTimeFields {
  if (!image.job_id) return { label: '入库时间', value: image.created_at }
  return { label: '生成时间', value: job?.finished_at || image.created_at }
}

export interface PromptLinkInfo {
  promptId: string
  versionId: string | null
  name: string
  versionNo: number | null
}

/** 提示词可读标签：名称 · 第 N 版；版本未知时只显示名称。 */
export function promptLinkLabel(info: PromptLinkInfo | null): string | null {
  if (!info) return null
  if (!info.versionNo || info.versionNo <= 0) return info.name
  return `${info.name} · 第 ${info.versionNo} 版`
}

/**
 * 按显式 prompt / version ID 读取提示词名称与版本号。
 * 图库筛选徽标与图片详情共用；版本不匹配或读取失败返回 null。
 */
export function usePromptInfo(
  promptId: string | null | undefined,
  versionId: string | null | undefined,
): PromptLinkInfo | null {
  const [info, setInfo] = useState<PromptLinkInfo | null>(null)

  useEffect(() => {
    if (!promptId) {
      setInfo(null)
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const prompt = await promptApi.get(promptId)
        let versionNo: number | null = null
        if (versionId) {
          versionNo = prompt.current_version?.id === versionId
            ? prompt.current_version.version_no
            : null
          if (versionNo == null) {
            const versions = await promptApi.listVersions(promptId)
            versionNo = versions.find((item) => item.id === versionId)?.version_no ?? null
          }
        }
        if (!cancelled) setInfo({ promptId, versionId: versionId ?? null, name: prompt.name, versionNo })
      } catch {
        if (!cancelled) setInfo(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [promptId, versionId])

  return info
}

/**
 * 读取原任务快照里的提示词归属（source_prompt_id / version_id）。
 * 只有存在显式版本时才查询版本号，避免把“当前版本”误当生成版本。
 */
export function usePromptLink(job: JobDTO | null): PromptLinkInfo | null {
  return usePromptInfo(
    job?.workbench_snapshot?.source_prompt_id ?? null,
    job?.workbench_snapshot?.source_prompt_version_id ?? null,
  )
}
